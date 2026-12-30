/**
 * 任务的统一可见性与编辑权：项目内任务按项目数据范围与成员角色；独立任务（projectId 为空）默认私密，
 * 只有创建人、负责人、协作人以及（允许可见时）来源会话成员可见，子任务跟随父任务的参与人。
 * 独立任务对超级管理员与「全部数据」范围同样不可见——不做任何管理员放宽。
 * 不依赖 next/*，页面、Server Action、AI 与实时服务共用。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { projectScopeWhere, type ScopeSubject } from "@/lib/auth/data-scope";
import { canEditProjectTasks, type PmsActor } from "@/lib/pms/access";

export type TaskActor = PmsActor;

export type TaskRef = { id: string; projectId: string | null; reporterId: string; assigneeId: string | null; parentId: string | null };

/** where 片段：用户是任务的参与人（创建人 / 负责人 / 协作人 / 允许可见的来源会话成员）；不含 projectId 条件 */
export function standaloneParticipantWhere(userId: string, conversationIds: readonly string[]): Prisma.TaskWhereInput {
  const or: Prisma.TaskWhereInput[] = [{ reporterId: userId }, { assigneeId: userId }, { collaborators: { some: { userId } } }];
  if (conversationIds.length) or.push({ sourceVisible: true, sourceConversationId: { in: [...conversationIds] } });
  return { OR: or };
}

async function conversationIdsOf(client: DbClient, userId: string): Promise<string[]> {
  const rows = await client.conversationMember.findMany({ where: { userId }, select: { conversationId: true } });
  return rows.map((r) => r.conversationId);
}

/** 任务可见范围：项目内任务按项目数据范围；独立任务仅参与人（或父任务的参与人）可见 */
export async function taskVisibleWhere(client: DbClient, user: ScopeSubject): Promise<Prisma.TaskWhereInput> {
  const [project, conversationIds] = await Promise.all([projectScopeWhere(client, user), conversationIdsOf(client, user.id)]);
  const participant = standaloneParticipantWhere(user.id, conversationIds);
  return {
    OR: [
      { projectId: { not: null }, project },
      { projectId: null, OR: [participant, { parent: { is: { projectId: null, ...participant } } }] },
    ],
  };
}

export async function canViewTask(client: DbClient, user: ScopeSubject, taskId: string): Promise<boolean> {
  return (await client.task.count({ where: { AND: [{ id: taskId }, await taskVisibleWhere(client, user)] } })) > 0;
}

/** 编辑权：项目内任务按项目成员角色；独立任务为创建人 / 负责人 / 协作人（或父任务的这三类人），来源会话成员只读 */
export async function canEditTask(client: DbClient, user: TaskActor, task: TaskRef): Promise<boolean> {
  if (task.projectId) return canEditProjectTasks(user, task.projectId, client);
  if (task.reporterId === user.id || task.assigneeId === user.id) return true;
  if (await client.taskCollaborator.count({ where: { taskId: task.id, userId: user.id } })) return true;
  if (task.parentId) {
    const parent = await client.task.findUnique({ where: { id: task.parentId }, select: { reporterId: true, assigneeId: true } });
    if (parent && (parent.reporterId === user.id || parent.assigneeId === user.id)) return true;
    if (await client.taskCollaborator.count({ where: { taskId: task.parentId, userId: user.id } })) return true;
  }
  return false;
}

export async function assertEditTask(client: DbClient, user: TaskActor, task: TaskRef): Promise<void> {
  if (task.projectId) {
    if (!(await canEditProjectTasks(user, task.projectId, client))) throw new Error("只有项目成员可以编辑该项目的任务");
    return;
  }
  if (await canEditTask(client, user, task)) return;
  if (!(await canViewTask(client, user, task.id))) throw new Error("任务不存在");
  throw new Error("只有任务的创建人、负责人或协作人可以编辑该任务");
}

/** 删除权：项目内任务同编辑权；独立任务只有创建人 */
export async function canDeleteTask(client: DbClient, user: TaskActor, task: TaskRef): Promise<boolean> {
  if (task.projectId) return canEditProjectTasks(user, task.projectId, client);
  return task.reporterId === user.id;
}

/** 所有独立任务的参与人与可见的来源会话成员：独立任务共用一套顺序值，整体重编号后要通知他们刷新 */
export async function standaloneAudienceIds(client: DbClient): Promise<string[]> {
  const tasks = await client.task.findMany({
    where: { projectId: null },
    select: { reporterId: true, assigneeId: true, sourceVisible: true, sourceConversationId: true, collaborators: { select: { userId: true } } },
  });
  const ids = new Set<string>();
  const conversations = new Set<string>();
  for (const t of tasks) {
    ids.add(t.reporterId);
    if (t.assigneeId) ids.add(t.assigneeId);
    for (const c of t.collaborators) ids.add(c.userId);
    if (t.sourceVisible && t.sourceConversationId) conversations.add(t.sourceConversationId);
  }
  if (conversations.size) {
    const members = await client.conversationMember.findMany({ where: { conversationId: { in: [...conversations] } }, select: { userId: true }, distinct: ["userId"] });
    for (const m of members) ids.add(m.userId);
  }
  return [...ids];
}

/** 一定能看到该任务的用户 id（实时推送的受众）：项目内为项目负责人 + 成员 + 负责人 + 创建人 + 协作人；独立任务为参与人 + 允许可见的来源会话成员 */
export async function taskAudienceIds(client: DbClient, taskId: string): Promise<string[]> {
  const t = await client.task.findUnique({
    where: { id: taskId },
    select: {
      reporterId: true,
      assigneeId: true,
      sourceVisible: true,
      sourceConversationId: true,
      collaborators: { select: { userId: true } },
      project: { select: { ownerId: true, members: { select: { userId: true } } } },
    },
  });
  if (!t) return [];
  const ids = new Set<string>([t.reporterId, ...t.collaborators.map((c) => c.userId)]);
  if (t.assigneeId) ids.add(t.assigneeId);
  if (t.project) {
    ids.add(t.project.ownerId);
    for (const m of t.project.members) ids.add(m.userId);
  } else if (t.sourceVisible && t.sourceConversationId) {
    const members = await client.conversationMember.findMany({ where: { conversationId: t.sourceConversationId }, select: { userId: true } });
    for (const m of members) ids.add(m.userId);
  }
  return [...ids];
}
