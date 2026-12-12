import "server-only";
import { db } from "@/lib/db";
import type { CurrentUser } from "@/lib/auth/dal";
import { getActiveUsers } from "@/lib/crm/queries";
import { canManageProject } from "@/lib/pms/access";
import { canDeleteTask, canEditTask, canViewTask, taskVisibleWhere } from "@/lib/pms/task-access";
import { taskCode } from "@/lib/pms/task-project";
import { listTaskAttachments } from "@/lib/pms/task-attachments";
import { resolveTaskSources } from "@/lib/im/task-cards";
import { hasAnyOrcaTaskPermission, hasOrcaAdmin, isOrcaPluginEnabled } from "@/lib/orca/guard";
import { getTaskOrcaRun } from "@/lib/orca/task-loop";
import { listOrcaLinksForTask } from "@/lib/orca/v3/task-links";
import { getProjectOrcaDispatchOptions } from "@/lib/orca/virtual-user";
import { HIDDEN_ORCA_ASSIGNEE_ID, HIDDEN_ORCA_BOT_NAME, loadHiddenOrcaVirtualUsers, redactBotIdentityText } from "@/lib/orca/bot-identity";
import type { TaskDetailData } from "@/components/pms/task-detail-types";

const person = { select: { name: true, avatarColor: true } } as const;

/**
 * 统一任务详情（项目任务与独立任务）：先按统一可见性校验，看不到或不存在一律返回 null，调用方给出同一个「不存在或无权查看」，
 * 不泄露私密独立任务的标题。项目任务带项目成员 / 里程碑 / 类型；独立任务的负责人候选为全体在职成员。
 */
export async function loadTaskDetail(user: CurrentUser, taskId: string): Promise<TaskDetailData | null> {
  if (!taskId || taskId.length > 64 || !(await canViewTask(db, user, taskId))) return null;
  const t = await db.task.findUnique({
    where: { id: taskId },
    include: {
      project: { select: { id: true, code: true, name: true, icon: true } },
      reporter: person,
      parent: { select: { id: true, title: true } },
      collaborators: { select: { userId: true }, orderBy: { createdAt: "asc" } },
      subtasks: { orderBy: [{ sortOrder: "asc" }, { no: "asc" }], include: { assignee: person } },
      timeLogs: { orderBy: [{ date: "desc" }, { createdAt: "desc" }], include: { user: person } },
    },
  });
  if (!t) return null;

  const [comments, activity, people, canEdit, canDelete, sources, attachments] = await Promise.all([
    db.comment.findMany({ where: { targetType: "task", targetId: t.id }, orderBy: { createdAt: "asc" }, include: { author: person } }),
    db.auditLog.findMany({ where: { entityType: "task", entityId: t.id }, orderBy: { createdAt: "desc" }, take: 30, include: { user: person } }),
    getActiveUsers(),
    canEditTask(db, user, t),
    canDeleteTask(db, user, t),
    resolveTaskSources(db, user, [t.id]),
    listTaskAttachments(db, user, t.id, { scope: "ATTACHMENT" }),
  ]);

  // 他人私有 Orca Bot（负责人 / 评论作者 / 动态里的名字）对无权查看者统一脱敏为通用占位
  const hiddenUsers = await loadHiddenOrcaVirtualUsers(db, user, [
    t.assigneeId,
    ...t.subtasks.map((s) => s.assigneeId),
    ...comments.map((c) => c.authorId),
    ...activity.map((a) => a.userId),
    // 「将任务指派给 X」类动态只存名字：按项目已挂载 Bot 一并擦除
    ...(t.projectId
      ? (await db.projectOrcaBot.findMany({ where: { projectId: t.projectId }, select: { bot: { select: { virtualUser: { select: { userId: true } } } } } })).map((pb) => pb.bot.virtualUser?.userId)
      : []),
  ]);
  const hiddenList = [...hiddenUsers.values()];
  const maskId = <T extends string | null>(id: T): T => (id && hiddenUsers.has(id) ? (HIDDEN_ORCA_ASSIGNEE_ID as T) : id);
  const maskPerson = <P extends { name: string; avatarColor: string } | null>(id: string | null, p: P): P => (p && id && hiddenUsers.has(id) ? ({ ...p, name: HIDDEN_ORCA_BOT_NAME } as P) : p);

  let members = people;
  let milestones: TaskDetailData["milestones"] = [];
  let types: TaskDetailData["types"] = [];
  let parentOptions: TaskDetailData["parentOptions"];
  let canManage: boolean;
  if (t.projectId) {
    const [project, parents, manage] = await Promise.all([
      db.project.findUnique({
        where: { id: t.projectId },
        select: {
          members: { orderBy: { id: "asc" }, select: { user: { select: { id: true, name: true, avatarColor: true } } } },
          milestones: { orderBy: [{ dueDate: "asc" }, { createdAt: "asc" }], select: { id: true, name: true } },
          taskTypes: { orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }], select: { id: true, name: true, color: true } },
        },
      }),
      db.task.findMany({ where: { projectId: t.projectId, parentId: null, id: { not: t.id } }, orderBy: [{ sortOrder: "asc" }, { no: "asc" }], take: 500, select: { id: true, title: true } }),
      canManageProject(user, t.projectId),
    ]);
    members = project?.members.map((m) => m.user) ?? [];
    milestones = project?.milestones ?? [];
    types = project?.taskTypes ?? [];
    parentOptions = parents;
    canManage = manage;
  } else {
    parentOptions = await db.task.findMany({
      where: { AND: [await taskVisibleWhere(db, user), { projectId: null, parentId: null, id: { not: t.id } }] },
      orderBy: { updatedAt: "desc" },
      take: 200,
      select: { id: true, title: true },
    });
    canManage = t.reporterId === user.id;
  }

  let orcaRun: TaskDetailData["orcaRun"] = null;
  let orcaDispatchOptions: TaskDetailData["orcaDispatchOptions"] = null;
  let orcaLinks: TaskDetailData["orcaLinks"] = [];
  let canOrcaHandoff = false;
  if (await isOrcaPluginEnabled(db)) {
    canOrcaHandoff = hasOrcaAdmin(user);
    const [run, dispatchOpts, links] = await Promise.all([
      t.projectId ? getTaskOrcaRun(db, user, t.id) : Promise.resolve(null),
      t.projectId ? getProjectOrcaDispatchOptions(db, user, t.projectId) : Promise.resolve(null),
      hasAnyOrcaTaskPermission(user) ? listOrcaLinksForTask(db, user, t.id) : Promise.resolve([]),
    ]);
    orcaRun = run;
    orcaDispatchOptions = dispatchOpts?.bound ? dispatchOpts : null;
    orcaLinks = links;
  }

  return {
    task: {
      id: t.id,
      no: t.no,
      code: taskCode(t),
      projectId: t.projectId,
      title: t.title,
      typeId: t.typeId,
      description: t.description,
      status: t.status,
      priority: t.priority,
      assigneeId: maskId(t.assigneeId),
      reporterId: t.reporterId,
      reporter: t.reporter,
      collaboratorIds: t.collaborators.map((c) => c.userId),
      startDate: t.startDate,
      dueDate: t.dueDate,
      estimateHours: t.estimateHours,
      milestoneId: t.milestoneId,
      parent: t.parent,
      createdAt: t.createdAt,
      completedAt: t.completedAt,
      sourceVisible: t.sourceVisible,
      subtasks: t.subtasks.map((s) => ({
        id: s.id,
        no: s.no,
        title: s.title,
        status: s.status,
        priority: s.priority,
        assigneeId: maskId(s.assigneeId),
        dueDate: s.dueDate,
        typeId: s.typeId,
        milestoneId: s.milestoneId,
        assignee: maskPerson(s.assigneeId, s.assignee),
      })),
      timeLogs: t.timeLogs.map((l) => ({ id: l.id, hours: l.hours, date: l.date, note: l.note, userId: l.userId, user: l.user })),
      comments: comments.map((c) => ({ id: c.id, content: redactBotIdentityText(c.content, hiddenList), createdAt: c.createdAt, authorId: maskId(c.authorId), author: maskPerson(c.authorId, c.author) })),
      activity: activity.map((a) => ({ id: a.id, detail: a.detail ? redactBotIdentityText(a.detail, hiddenList) : a.detail, createdAt: a.createdAt, user: maskPerson(a.userId, a.user) })),
    },
    project: t.project,
    members,
    people,
    milestones,
    types,
    parentOptions,
    canEdit,
    canManage,
    canAssign: t.projectId ? canManage : true,
    canManageCollaborators: t.projectId ? canManage || t.assigneeId === user.id : true,
    canDelete,
    source: sources[t.id] ?? { state: "none" },
    attachments,
    orcaRun,
    orcaDispatchOptions,
    orcaLinks,
    canOrcaHandoff,
  };
}
