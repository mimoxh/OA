/**
 * /api/orca/** 写路由的统一前置守卫：插件开关 → 登录态 → RBAC（→ 任务可见性），全部通过后才允许读取请求体。
 * 这样未授权 / 越权请求永远先拿到 401/403/404，畸形 JSON 只会对有权用户返回 400 invalid_json，绝不会 500。
 */
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import {
  assertOrcaAdmin,
  assertOrcaDispatch,
  assertOrcaPluginEnabled,
  assertOrcaTaskAccess,
  assertOrcaTaskMember,
  assertOrcaView,
  OrcaPluginError,
} from "@/lib/orca/guard";

export { readOrcaJsonBody } from "@/lib/orca/guard";

export type OrcaRouteAccess = "admin" | "view" | "dispatch" | "member" | "user";

export async function requireOrcaRouteUser(access: OrcaRouteAccess, action: string, opts: { taskId?: string } = {}) {
  await assertOrcaPluginEnabled(db);
  const user = await getCurrentUser();
  if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
  // "user"：仅登录态 + 插件开关 —— 资产所有权 / 任务 ACL 由服务层逐一强制（v5 严格按用户所有权）
  if (access === "admin") await assertOrcaAdmin(db, user, action);
  else if (access === "user") { /* 服务层强制所有权 */ }
  else if (access === "dispatch") await assertOrcaDispatch(db, user, action);
  else if (access === "view") await assertOrcaView(db, user, action);
  else if (access === "member") await assertOrcaTaskMember(db, user, opts.taskId ?? action, action);
  if (opts.taskId) await assertOrcaTaskAccess(db, user, opts.taskId, action);
  return user;
}
