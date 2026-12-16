/**
 * Orca 插件开关守卫与细粒度 RBAC 权限校验（不依赖 next/*，API / RSC / Server Actions / 测试共用）。
 */
import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { DbClient } from "@/lib/db";
import { getDisabledApps } from "@/lib/apps-store";
import { projectScopeWhere, type ScopeSubject } from "@/lib/auth/data-scope";
import { collectUserRoles, mergeRoleAccess, USER_ACCESS_INCLUDE } from "@/lib/auth/access";
import { canManageProject } from "@/lib/pms/access";
import { canViewTask } from "@/lib/pms/task-access";
import { hasPermission, isSuperAdminPermissions, type ModuleKey } from "@/lib/permissions";
import { audit } from "@/lib/services/notify";
import { isInsideOrcaTransaction, runSqliteImmediateTx } from "./v3/tx";

export type OrcaActor = ScopeSubject & {
  name?: string;
  permissions: readonly string[];
};

export class OrcaPluginError extends Error {
  status: number;
  code: string;
  /** 事务内抛出的越权拒绝：回滚后由外层在根客户端上补写 denied 审计 */
  deniedAudit?: { entityType: string; entityId: string; detail: string; userId: string | null };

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

export function hasAnyOrcaTaskPermission(user: Pick<OrcaActor, "permissions">): boolean {
  return hasOrcaView(user) || hasOrcaDispatch(user) || hasOrcaAdmin(user);
}

type DeniedAuditEntry = { entityType: string; entityId: string; detail: string; userId: string | null };
const deniedAuditStorage = new AsyncLocalStorage<DeniedAuditEntry[]>();

const DENIED_AUDIT_TX_OPTIONS = { timeout: 30_000, maxWait: 30_000 };

async function persistDeniedAudits(client: DbClient, entries: readonly DeniedAuditEntry[]): Promise<void> {
  if (!entries.length) return;
  const write = async (c: DbClient) => { for (const entry of entries) await audit(c, { ...entry, action: "denied" }); };
  try {
    // 调用方自己的写事务尚未结束：只能随该事务落库（再开事务会与自身互锁）
    if (isInsideOrcaTransaction()) await write(client);
    else await runSqliteImmediateTx(client, write, DENIED_AUDIT_TX_OPTIONS);
  } catch {
    // 审计失败不覆盖原始拒绝异常
  }
}

export async function recordOrcaDeniedAudit(
  client: DbClient,
  user: Pick<OrcaActor, "id"> | null,
  entityType: string,
  entityId: string,
  detail: string,
): Promise<void> {
  const entry = { entityType, entityId, detail, userId: user?.id ?? null };
  const store = deniedAuditStorage.getStore();
  if (store) {
    store.push(entry);
    return;
  }
  await persistDeniedAudits(client, [entry]);
}

/** 在可能回滚的写事务外层运行 fn：其间产生的拒绝审计先缓冲，fn 结束（成功或失败）后补写，不随回滚丢失。补写与 runSqliteImmediateTx 走同一串行写事务入口，在自己的事务中提交，绝不会落进其它请求尚未提交的事务。已处于缓冲中时直接复用外层缓冲。 */
export async function withDeferredDeniedAudits<T>(rootClient: DbClient, fn: () => Promise<T>): Promise<T> {
  if (deniedAuditStorage.getStore()) return fn();
  const store: DeniedAuditEntry[] = [];
  try {
    return await deniedAuditStorage.run(store, fn);
  } finally {
    await persistDeniedAudits(rootClient, store);
  }
}


/** 写事务内重新加载用户有效权限：绝不复用请求开始时的 permissions/dataScopes。 */
export async function reloadFreshUserForTx(tx: DbClient, user: OrcaActor): Promise<OrcaActor> {
  const row = await tx.user.findUnique({ where: { id: user.id }, include: USER_ACCESS_INCLUDE });
  if (!row || !row.active || row.isBot) {
    throw new OrcaPluginError(403, "forbidden", "账号已停用或不存在，无法执行该操作");
  }
  const access = mergeRoleAccess(collectUserRoles(row));
  return {
    ...user,
    id: row.id,
    name: row.name,
    departmentId: row.departmentId,
    permissions: access.permissions,
    dataScopes: access.dataScopes,
  };
}

export async function assertOrcaAdmin(client: DbClient, user: OrcaActor, resourceDesc?: string): Promise<void> {
  if (!hasOrcaAdmin(user)) {
    const detail = `越权访问被拦截：缺少 orca:admin（${resourceDesc ?? "管理操作"}）`;
    await recordOrcaDeniedAudit(client, user, "orca_bridge", resourceDesc ?? "orca:admin", detail);
    const err = new OrcaPluginError(403, "forbidden", "仅具备「Orca 研发协同 · 插件管理」权限的管理员可执行此操作");
    err.deniedAudit = { entityType: "orca_bridge", entityId: resourceDesc ?? "orca:admin", detail, userId: user.id ?? null };
    throw err;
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
 * - 项目任务：仅「超级管理员 || 该项目的项目管理员（canManageProject）|| 该任务创建人（task.reporterId === user.id）」；
 * - 独立任务（projectId === null）：在满足任务可见前提下，允许「超级管理员 || 任务创建人（reporterId）|| 任务负责人（assigneeId）」；
 * - 以上均需满足 Orca 插件启用、PMS 应用启用、具备 pms:view 与 Orca 任务权限且任务对当前用户可见。
 */
export async function canApproveOrMergeOrcaTask(
  client: DbClient,
  user: OrcaActor,
  task: { id?: string; projectId: string | null; reporterId: string; assigneeId?: string | null },
): Promise<boolean> {
  // 插件停用、PMS 应用停用或任务对当前用户不可见时，任何身份（含超管 / 创建人）都不得拍板
  if (!(await isOrcaPluginEnabled(client))) return false;
  if (!(await isPmsAppEnabled(client))) return false;
  if (!hasPmsView(user) || !hasAnyOrcaTaskPermission(user)) return false;
  if (task.id && !(await canViewTask(client, user, task.id))) return false;

  if (!task.projectId) {
    if (isOrcaSuperAdmin(user)) return true;
    if (task.reporterId === user.id) return true;
    if (task.assigneeId && task.assigneeId === user.id) return true;
    if (task.id && task.assigneeId === undefined) {
      const row = await client.task.findUnique({ where: { id: task.id }, select: { assigneeId: true } });
      if (row?.assigneeId === user.id) return true;
    }
    return false;
  }

  if (isOrcaSuperAdmin(user)) return true;
  if (task.reporterId === user.id) return true;
  return canManageProject(user, task.projectId, client);
}

export async function assertCanApproveOrMergeOrcaTask(
  client: DbClient,
  user: OrcaActor,
  task: { id: string; projectId: string | null; reporterId: string; assigneeId?: string | null },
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

/** 任务级 member 写路由统一鉴权：Orca 查看/管理 + PMS 查看 + PMS 应用启用。 */
export async function assertOrcaTaskMember(client: DbClient, user: OrcaActor, entityId: string, actionName: string): Promise<void> {
  if ((!hasOrcaView(user) && !hasOrcaAdmin(user)) || !hasPmsView(user) || !(await isPmsAppEnabled(client))) {
    await recordOrcaDeniedAudit(client, user, "orca_task_run", entityId, `越权拦截：member 路由缺少 orca:view/orca:admin、pms:view 或 PMS 应用已停用（${actionName}）`);
    throw new OrcaPluginError(403, "forbidden", "需要 Orca 研发查看权限与 PMS 项目查看权限，且 PMS 应用处于启用状态");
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
  // v5：拥有桥节点 / Bot（含被授权）即可见入口，无需 orca:view
  const ownedNodes = await client.orcaBridgeNode.count({ where: { createdById: user.id } });
  if (ownedNodes > 0) return true;
  const { accessibleBotWhere } = await import("./ownership");
  const anyBot = await client.orcaBot.count({ where: accessibleBotWhere(user.id) });
  if (anyBot > 0) return true;
  // orca:admin 持有者始终可见入口（即便暂无资产 —— 用于配对接入与管理空态）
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

/**
 * 任务级写路由的统一前置鉴权：PMS 应用启用 + pms:view / Orca 任务权限 + 任务对当前用户可见。
 * 不可见一律 404（不泄露任务是否存在），PMS 停用为 403。
 */
export async function assertOrcaTaskAccess(client: DbClient, user: OrcaActor, taskId: string, actionName: string): Promise<void> {
  const denial = await findOrcaTaskAccessDenial(client, user, taskId, actionName);
  if (!denial) return;
  await recordOrcaDeniedAudit(client, user, "orca_task_run", taskId, denial.auditDetail);
  throw denial.error;
}

/**
 * assertOrcaTaskAccess 的无副作用版本：只判定，不写审计、不抛错；通过时返回 null。
 * 写锁事务内的入口权限复查用它（传入 reloadFreshUserForTx 重新加载的用户）：事务内写的拒绝审计会随回滚丢失，
 * 调用方应在事务回滚后用 auditDetail 补写。
 */
export async function findOrcaTaskAccessDenial(
  client: DbClient,
  user: OrcaActor,
  taskId: string,
  actionName: string,
): Promise<{ error: OrcaPluginError; auditDetail: string } | null> {
  if (!(await isPmsAppEnabled(client))) {
    return {
      error: new OrcaPluginError(403, "forbidden", "PMS 应用已停用，无法操作任务研发流程"),
      auditDetail: `越权拦截：PMS 应用已停用时尝试执行 ${actionName}`,
    };
  }
  if (!hasPmsView(user) || !hasAnyOrcaTaskPermission(user)) {
    return {
      error: new OrcaPluginError(403, "forbidden", "需要 PMS 项目查看权限及 Orca 研发查看/派单/管理权限"),
      auditDetail: `越权拦截：缺少 pms:view 或 Orca 任务权限时尝试执行 ${actionName}`,
    };
  }
  if (!(await canViewTask(client, user, taskId))) {
    return {
      error: new OrcaPluginError(404, "not_found", "任务不存在或无权访问"),
      auditDetail: `越权拦截：尝试对不可见任务执行 ${actionName}`,
    };
  }
  return null;
}

/**
 * 安全解析写路由 JSON 请求体：必须在插件开关与 RBAC 鉴权之后调用。
 * 畸形 JSON 统一 400 invalid_json；allowEmpty 时空请求体视为 {}；非对象（数组 / 标量 / null）同样 400。
 */
export async function readOrcaJsonBody(req: { text(): Promise<string> }, opts: { allowEmpty?: boolean } = {}): Promise<Record<string, unknown>> {
  let text = "";
  try {
    text = await req.text();
  } catch {
    throw new OrcaPluginError(400, "invalid_json", "请求体不是合法的 JSON");
  }
  if (!text.trim()) {
    if (opts.allowEmpty) return {};
    throw new OrcaPluginError(400, "invalid_json", "请求体不是合法的 JSON");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new OrcaPluginError(400, "invalid_json", "请求体不是合法的 JSON");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new OrcaPluginError(400, "invalid_json", "请求体必须是 JSON 对象");
  }
  return parsed as Record<string, unknown>;
}

/** 把 OrcaPluginError 转为标准 HTTP JSON 响应（始终带 no-store） */
export function orcaErrorResponse(err: unknown): Response {
  if (err instanceof OrcaPluginError) {
    return Response.json({ error: err.message, code: err.code }, { status: err.status, headers: { "Cache-Control": "no-store" } });
  }
  if (
    err instanceof Error
    && typeof (err as { status?: unknown }).status === "number"
    && typeof (err as { code?: unknown }).code === "string"
  ) {
    return Response.json(
      { error: err.message, code: (err as unknown as { code: string }).code },
      { status: (err as unknown as { status: number }).status, headers: { "Cache-Control": "no-store" } },
    );
  }
  console.error("[orca] 未处理的服务端错误", err);
  return Response.json({ error: "服务器内部错误", code: "internal_error" }, { status: 500, headers: { "Cache-Control": "no-store" } });
}
