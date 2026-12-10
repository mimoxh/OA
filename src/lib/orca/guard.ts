/**
 * Orca 插件开关守卫与细粒度 RBAC 权限校验（不依赖 next/*，API / RSC / Server Actions / 测试共用）。
 */
import type { DbClient } from "@/lib/db";
import { getDisabledApps } from "@/lib/apps-store";
import { projectScopeWhere, type ScopeSubject } from "@/lib/auth/data-scope";
import { canManageProject } from "@/lib/pms/access";
import { hasPermission, isSuperAdminPermissions, type ModuleKey } from "@/lib/permissions";
import { audit } from "@/lib/services/notify";

export type OrcaActor = ScopeSubject & {
  name?: string;
  permissions: readonly string[];
};

export class OrcaPluginError extends Error {
  status: number;
  code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export async function isOrcaPluginEnabled(client: DbClient): Promise<boolean> {
  return !(await getDisabledApps(client)).has("orca");
}

export async function isPmsAppEnabled(client: DbClient, enabledApps?: ReadonlySet<ModuleKey>): Promise<boolean> {
  return enabledApps ? enabledApps.has("pms") : !(await getDisabledApps(client)).has("pms");
}

export function hasPmsView(user: Pick<OrcaActor, "permissions">): boolean {
  return hasPermission(user.permissions, "pms:view");
}

export function isOrcaSuperAdmin(user: Pick<OrcaActor, "permissions">): boolean {
  return isSuperAdminPermissions(user.permissions);
}

export async function assertOrcaPluginEnabled(client: DbClient): Promise<void> {
  if (!(await isOrcaPluginEnabled(client))) {
    throw new OrcaPluginError(403, "plugin_disabled", "「Orca 研发协同」扩展插件尚未启用，请联系管理员在「设置 · 应用管理」中开启");
  }
}

export function hasOrcaAdmin(user: Pick<OrcaActor, "permissions">): boolean {
  return hasPermission(user.permissions, "orca:admin");
}

export function hasOrcaView(user: Pick<OrcaActor, "permissions">): boolean {
  return hasPermission(user.permissions, "orca:view");
}

export function hasOrcaDispatch(user: Pick<OrcaActor, "permissions">): boolean {
  return hasPermission(user.permissions, "orca:dispatch");
}

export async function recordOrcaDeniedAudit(
  client: DbClient,
  user: Pick<OrcaActor, "id"> | null,
  entityType: string,
  entityId: string,
  detail: string,
): Promise<void> {
  try {
    await audit(client, {
      entityType,
      entityId,
      action: "denied",
      detail,
      userId: user?.id ?? null,
    });
  } catch {
    // 审计失败不覆盖原始拒绝异常
  }
}

export async function assertOrcaAdmin(client: DbClient, user: OrcaActor, resourceDesc?: string): Promise<void> {
  if (!hasOrcaAdmin(user)) {
    await recordOrcaDeniedAudit(client, user, "orca_bridge", resourceDesc ?? "orca:admin", `越权访问被拦截：缺少 orca:admin（${resourceDesc ?? "管理操作"}）`);
    throw new OrcaPluginError(403, "forbidden", "仅具备「Orca 研发协同 · 插件管理」权限的管理员可执行此操作");
  }
}

export async function assertOrcaView(client: DbClient, user: OrcaActor, resourceDesc?: string): Promise<void> {
  if (!hasOrcaView(user)) {
    await recordOrcaDeniedAudit(client, user, "orca_session", resourceDesc ?? "orca:view", `越权访问被拦截：缺少 orca:view（${resourceDesc ?? "查看操作"}）`);
    throw new OrcaPluginError(403, "forbidden", "没有查看 Orca 研发信息的权限（需要 orca:view）");
  }
}

export async function assertOrcaDispatch(client: DbClient, user: OrcaActor, resourceDesc?: string): Promise<void> {
  if (!hasOrcaDispatch(user)) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_task_run",
      resourceDesc ?? "orca:dispatch",
      `越权访问被拦截：缺少 orca:dispatch（${resourceDesc ?? "派单操作"}）`,
    );
    throw new OrcaPluginError(403, "forbidden", "没有调用与派单 Orca 研发 Bot 的权限（需要 orca:dispatch）");
  }
}

/**
 * 拍板与合并高危权限铁律：
 * 仅「超级管理员 || 该项目的项目管理员（canManageProject）|| 该任务创建人（task.reporterId === user.id）」允许执行。
 */
export async function canApproveOrMergeOrcaTask(
  client: DbClient,
  user: OrcaActor,
  task: { projectId: string | null; reporterId: string },
): Promise<boolean> {
  if (!task.projectId) return false;
  if (isOrcaSuperAdmin(user)) return true;
  if (task.reporterId === user.id) return true;
  if (!hasPmsView(user)) return false;
  return canManageProject(user, task.projectId, client);
}

export async function assertCanApproveOrMergeOrcaTask(
  client: DbClient,
  user: OrcaActor,
  task: { id: string; projectId: string | null; reporterId: string },
  actionName: string,
): Promise<void> {
  const allowed = await canApproveOrMergeOrcaTask(client, user, task);
  if (!allowed) {
    await recordOrcaDeniedAudit(
      client,
      user,
      "orca_task_run",
      task.id,
      `越权拦截：非项目管理员且非任务创建人尝试执行 ${actionName}（taskId: ${task.id}, projectId: ${task.projectId ?? "none"}）`,
    );
    throw new OrcaPluginError(403, "forbidden", "仅项目管理员（或超级管理员）及该任务创建人可执行方案拍板、修改意见、打回修改、合并 PR 或中止操作");
  }
}

/**
 * 是否在左侧导航、工作台应用网格与全局命令面板中显示「Orca 研发」入口：
 * - 插件未启用：一律 false（100% 零侵入）；
 * - 插件已启用 + 拥有 orca:admin：true；
 * - 插件已启用 + 拥有 orca:view + 参与/可见至少 1 个已绑定 Orca 的 OA 项目：true；
 * - 其余情况：false。
 */
export async function canShowOrcaNavEntry(
  client: DbClient,
  user: OrcaActor,
  enabledApps?: ReadonlySet<ModuleKey>,
): Promise<boolean> {
  const on = enabledApps ? enabledApps.has("orca") : await isOrcaPluginEnabled(client);
  if (!on) return false;
  if (hasOrcaAdmin(user)) return true;
  if (!hasOrcaView(user)) return false;
  if (!hasPmsView(user)) return false;
  if (!(await isPmsAppEnabled(client, enabledApps))) return false;
  const scope = await projectScopeWhere(client, user);
  const count = await client.project.count({
    where: {
      AND: [scope, { orcaBindings: { some: {} } }],
    },
  });
  return count > 0;
}

export async function assertOrcaMemberView(client: DbClient, user: OrcaActor, resourceDesc: string): Promise<void> {
  await assertOrcaView(client, user, resourceDesc);
  if (!hasOrcaAdmin(user)) {
    if (!hasPmsView(user) || !(await isPmsAppEnabled(client))) {
      await recordOrcaDeniedAudit(client, user, "orca_project", resourceDesc, "越权访问被拦截：缺少 pms:view 或 PMS 应用已停用");
      throw new OrcaPluginError(403, "forbidden", "需要 PMS 项目查看权限且 PMS 应用处于启用状态");
    }
  }
}

/** 把 OrcaPluginError 转为标准 HTTP JSON 响应（始终带 no-store） */
export function orcaErrorResponse(err: unknown): Response {
  if (err instanceof OrcaPluginError) {
    return Response.json({ error: err.message, code: err.code }, { status: err.status, headers: { "Cache-Control": "no-store" } });
  }
  console.error("[orca] 未处理的服务端错误", err);
  return Response.json({ error: "服务器内部错误", code: "internal_error" }, { status: 500, headers: { "Cache-Control": "no-store" } });
}
