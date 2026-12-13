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
import { getProjectOrcaDispatchOptions, orcaBotAvatarColor, orcaBotDisplayName } from "@/lib/orca/virtual-user";
import { accessibleBotWhere } from "@/lib/orca/ownership";
import { botIdentityNames, HIDDEN_ORCA_BOT_NAME, loadTaskActivityRedaction, redactBotIdentityText } from "@/lib/orca/bot-identity";
import { introducerDisplayName, loadBotIntroducers, type IntroducerProjection } from "@/lib/orca/introducer";
import { listProjectBotMembers } from "@/lib/orca/project-bot-members";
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
      assignee: { select: { id: true, name: true } },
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

  // 他人私有 Orca Bot（负责人 / 协作人 / 评论作者 / 动态里的名字）对无权查看者一律投影为引入人 +「由 AI 协助」（v5 #6），Bot 的 id 与名称不出现。
  // 只收集与本任务实际关联过的 Bot（当前 / 历史负责人、评论作者、研发运行与事件），改派、卸载后仍在；绝不拿无关 Bot 名去扫评论。
  // 真人写的评论正文不做任何名称替换（只脱敏作者身份）；Bot 名称替换只作用于系统生成的指派动态与无权 Bot 自己发出的评论。
  const { hidden: hiddenList, redact: redactActivity } = await loadTaskActivityRedaction(db, user, {
    taskIds: [t.id, ...t.subtasks.map((s) => s.id)],
    userIds: [t.assigneeId, ...t.subtasks.map((s) => s.assigneeId), ...t.collaborators.map((c) => c.userId), ...comments.map((c) => c.authorId), ...activity.map((a) => a.userId)],
    details: activity.map((a) => a.detail),
  });
  const hiddenUsers = new Map(hiddenList.filter((h) => h.virtualUserId).map((h) => [h.virtualUserId!, h]));
  const introByBot = await loadBotIntroducers(db, hiddenList.map((h) => h.botId), t.projectId);
  const projectionOf = (id: string | null): IntroducerProjection | undefined => (id && hiddenUsers.has(id) ? introByBot.get(hiddenUsers.get(id)!.botId) : undefined);
  // 动态里的 Bot 名槽位换成对应 Bot 的引入人姓名；认不出是哪只 Bot 时（旧留痕）退回本任务唯一的引入人，否则通用占位
  const introByName = new Map(hiddenList.flatMap((h) => (introByBot.has(h.botId) ? botIdentityNames(h).map((n) => [n.trim().toLowerCase(), introByBot.get(h.botId)!] as const) : [])));
  const distinctIntros = [...new Map([...introByBot.values()].map((p) => [p.id, p])).values()];
  const slotReplacement = (slot: string) => {
    const p = introByName.get(slot.trim().toLowerCase()) ?? (distinctIntros.length === 1 ? distinctIntros[0] : undefined);
    return p ? introducerDisplayName(p) : HIDDEN_ORCA_BOT_NAME;
  };
  const maskId = (id: string | null): string | null => (id && hiddenUsers.has(id) ? (projectionOf(id)?.id ?? null) : id);
  const maskPerson = <P extends { name: string; avatarColor: string } | null>(id: string | null, p: P): P => {
    if (!p || !id || !hiddenUsers.has(id)) return p;
    const intro = projectionOf(id);
    return (intro ? { name: intro.name, avatarColor: intro.avatarColor, id: intro.id, aiAssisted: true } : { ...p, name: HIDDEN_ORCA_BOT_NAME }) as P;
  };
  const collaboratorIds = [...new Set(t.collaborators.map((c) => maskId(c.userId)).filter((id): id is string => !!id))];
  const aiAssistedIds = [...new Set([t.assigneeId, ...t.collaborators.map((c) => c.userId)].map((id) => projectionOf(id)?.id).filter((id): id is string => !!id))];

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
    // 查看者可见的 Orca Bot 项目成员（含虚拟用户）并入成员字典：协作人 / 负责人选择器可挑选，无权查看者零追加
    const botMembers = await listProjectBotMembers(db, user, t.projectId);
    for (const b of botMembers) {
      if (b.virtualUserId) members.push({ id: b.virtualUserId, name: b.name, avatarColor: b.avatarColor, orcaBot: true });
    }
    // 任务当前引用（负责人 / 协作人）但已不再是项目成员的可见 Bot 也要入字典，否则 chip / 负责人标签没有名字；
    // 一条查询按 accessibleBotWhere 过滤，无权查看者零追加
    if (await isOrcaPluginEnabled(db)) {
      const memberIds = new Set(members.map((m) => m.id));
      const refIds = [...new Set([t.assigneeId, ...t.collaborators.map((c) => c.userId)].filter((x): x is string => !!x && !memberIds.has(x) && !hiddenUsers.has(x)))];
      if (refIds.length) {
        const referenced = await db.orcaBotVirtualUser.findMany({
          where: { userId: { in: refIds }, bot: accessibleBotWhere(user.id) },
          select: { userId: true, bot: { select: { name: true, roleTag: true } } },
        });
        for (const r of referenced) {
          members.push({ id: r.userId, name: orcaBotDisplayName(r.bot.name), avatarColor: orcaBotAvatarColor(r.bot.roleTag), orcaBot: true });
        }
      }
    }
    // 引入人投影：引入人不在成员字典里（例如已离开项目）时补进去，chip / 负责人标签才有名字
    const memberIdSet = new Set(members.map((m) => m.id));
    for (const p of distinctIntros) if (!memberIdSet.has(p.id)) members.push({ id: p.id, name: p.name, avatarColor: p.avatarColor });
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
    orcaDispatchOptions = dispatchOpts?.bound || dispatchOpts?.bots.length ? dispatchOpts : null;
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
      assignee: (() => {
        if (!t.assigneeId) return null;
        const intro = projectionOf(t.assigneeId);
        if (intro) return { id: intro.id, name: intro.name, aiAssisted: true };
        if (hiddenUsers.has(t.assigneeId)) return null;
        return t.assignee ? { id: t.assignee.id, name: t.assignee.name, aiAssisted: false } : null;
      })(),
      aiAssistedIds,
      reporterId: t.reporterId,
      reporter: t.reporter,
      collaboratorIds,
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
      comments: comments.map((c) => ({
        id: c.id,
        content: c.authorId && hiddenUsers.has(c.authorId) ? redactBotIdentityText(c.content, [hiddenUsers.get(c.authorId)!]) : c.content,
        createdAt: c.createdAt,
        authorId: maskId(c.authorId) ?? "",
        author: maskPerson(c.authorId, c.author),
      })),
      activity: activity.map((a) => ({ id: a.id, detail: a.detail ? redactActivity(a.detail, { taskId: t.id, id: a.id }, slotReplacement) : a.detail, createdAt: a.createdAt, user: maskPerson(a.userId, a.user) })),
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
