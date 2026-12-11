import { db, type DbClient } from "@/lib/db";
import { canAccessProject, OUT_OF_SCOPE_ERROR } from "@/lib/auth/scope-guard";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { hasPermission } from "@/lib/permissions";

export type PmsActor = ScopeSubject & { permissions: readonly string[] };

/** 项目可见：PMS 数据范围内（全部 / 参与 / 公开 / 范围内成员负责） */
export async function canViewProject(user: PmsActor, projectId: string, client: DbClient = db) {
  return canAccessProject(client, user, projectId);
}

export async function assertViewProject(user: PmsActor, projectId: string, client: DbClient = db) {
  if (!(await canViewProject(user, projectId, client))) throw new Error(OUT_OF_SCOPE_ERROR);
}

/** 项目级管理（项目属性、成员、里程碑）：pms:manage 且项目在数据范围内，或项目负责人 */
export async function canManageProject(user: PmsActor, projectId: string, client: DbClient = db) {
  if (hasPermission(user.permissions, "pms:manage") && (await canViewProject(user, projectId, client))) return true;
  const p = await client.project.findUnique({ where: { id: projectId }, select: { ownerId: true } });
  if (p?.ownerId === user.id) return true;
  const m = await client.projectMember.findUnique({ where: { projectId_userId: { projectId, userId: user.id } } });
  return m?.role === "owner";
}

/** 任务级编辑：可管理项目，或项目成员（viewer 除外） */
export async function canEditProjectTasks(user: PmsActor, projectId: string, client: DbClient = db) {
  if (await canManageProject(user, projectId, client)) return true;
  const m = await client.projectMember.findUnique({ where: { projectId_userId: { projectId, userId: user.id } } });
  return !!m && m.role !== "viewer";
}

export async function assertManageProject(user: PmsActor, projectId: string, client: DbClient = db) {
  if (!(await canManageProject(user, projectId, client))) throw new Error("只有项目负责人或项目管理员可以执行该操作");
}

export async function assertEditTasks(user: PmsActor, projectId: string, client: DbClient = db) {
  if (!(await canEditProjectTasks(user, projectId, client))) throw new Error("只有项目成员可以编辑该项目的任务");
}

/** 任务指派越权错误：携带越权审计信息，由调用方在事务外落审计（事务内写入会随回滚丢失） */
export class PmsForbiddenError extends Error {
  status = 403;
  code = "forbidden";
  deniedAudit: { entityId: string; detail: string };
  constructor(message: string, deniedAudit: { entityId: string; detail: string }) {
    super(message);
    this.name = "PmsForbiddenError";
    this.deniedAudit = deniedAudit;
  }
}

/** 任务负责人指派权：仅项目管理者（项目任务）；独立任务走既有参与人规则 */
export async function canAssignTaskAssignee(user: PmsActor, projectId: string, client: DbClient = db) {
  return canManageProject(user, projectId, client);
}

/** 协作者管理权：项目任务为任务负责人或项目管理者；独立任务保持既有规则（此处放行，由参与人规则兜底） */
export async function canManageTaskCollaborators(
  user: PmsActor,
  task: { projectId: string | null; assigneeId: string | null },
  client: DbClient = db,
) {
  if (!task.projectId) return true;
  if (task.assigneeId && task.assigneeId === user.id) return true;
  return canManageProject(user, task.projectId, client);
}
