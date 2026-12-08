/**
 * 分级管理员防越权校验：成员 / 角色后台的写操作共用。不依赖 next/*，可在单元测试中直接调用。
 *
 * - 超级管理员账号只能由超级管理员修改（编辑、停用、重置密码、调整角色）；
 * - 只有超级管理员可以授予超级管理员角色；
 * - 分级管理员授予角色时，不能借此授予自己没有的后台管理权限（settings:*）；
 * - 分级管理员编辑角色时，新增的权限点必须是自己拥有的，数据范围不能放宽到超出自己的档位。
 */
import type { DbClient } from "@/lib/db";
import { PERMISSION_LABELS, hasPermission, type Permission } from "@/lib/permissions";
import { ROLE_RECORD_SELECT, SUPER_ADMIN_ROLE_KEY, isUserSuperAdmin, rolePermissions, roleIsSuperAdmin, type RoleRecord } from "./access";
import { DATA_SCOPE_LABELS, SCOPE_MODULES, roleScope, scopeRank, type DataScopeMap } from "./data-scope";

export type AdminActor = { id: string; permissions: readonly string[]; dataScopes: DataScopeMap; superAdmin: boolean };

export const MANAGE_SUPER_ADMIN_ERROR = "只有超级管理员可以管理超级管理员账号";
export const GRANT_SUPER_ADMIN_ERROR = "只有超级管理员可以授予或移除超级管理员角色";
export const SUPER_ADMIN_ROLE_LOCKED_ERROR = "超级管理员角色为系统内置，权限与数据范围不能修改";
/** 系统内置机器人影子账号专用角色（严禁手动分配给人类成员） */
export const SYSTEM_BOT_ROLE_KEYS = ["webhook_bot", "ai_bot", "orca_bot"] as const;
const SYSTEM_BOT_ROLE_KEY_SET = new Set<string>(SYSTEM_BOT_ROLE_KEYS);

const label = (p: string) => PERMISSION_LABELS[p] ?? p;

export async function assertCanManageUser(client: DbClient, actor: AdminActor, targetUserId: string) {
  if (actor.superAdmin) return;
  if (await isUserSuperAdmin(client, targetUserId)) throw new Error(MANAGE_SUPER_ADMIN_ERROR);
}

/** 授予角色前校验：系统机器人角色禁止授予人类成员；超级管理员角色仅超级管理员可授予；分级管理员不能授予自己没有的后台权限 */
export function assertRolesGrantable(actor: AdminActor, roles: readonly RoleRecord[]) {
  for (const r of roles) {
    if (SYSTEM_BOT_ROLE_KEY_SET.has(r.key)) {
      throw new Error(`角色「${r.name}」为系统机器人影子账号专用，不能分配给普通成员`);
    }
  }
  if (actor.superAdmin) return;
  for (const r of roles) {
    if (r.key === SUPER_ADMIN_ROLE_KEY || roleIsSuperAdmin(r)) throw new Error(GRANT_SUPER_ADMIN_ERROR);
    const missing = rolePermissions(r).filter((p) => (p.startsWith("settings:") || p === "orca:admin") && !hasPermission(actor.permissions, p));
    if (missing.length) throw new Error(`不能授予角色「${r.name}」：它包含你没有的后台权限（${missing.map(label).join("、")}）`);
  }
}

export async function loadRoles(client: DbClient, roleIds: readonly string[]): Promise<RoleRecord[]> {
  const ids = [...new Set(roleIds)];
  const roles = await client.role.findMany({ where: { id: { in: ids } }, select: ROLE_RECORD_SELECT });
  if (roles.length !== ids.length) throw new Error("角色不存在");
  return ids.map((id) => roles.find((r) => r.id === id)!);
}

/**
 * 角色编辑的防越权校验（分级管理员）：
 * 不能授予 admin；新增权限点必须是自己拥有的；数据范围只能收紧，或放宽到不超过自己的档位。
 */
export function assertRoleChangeAllowed(
  actor: AdminActor,
  before: { permissions: readonly string[]; dataScopes: Partial<DataScopeMap> } | null,
  next: { permissions: readonly string[]; dataScopes: Partial<DataScopeMap> },
) {
  if (actor.superAdmin) return;
  if (next.permissions.includes("admin")) throw new Error(GRANT_SUPER_ADMIN_ERROR);
  const prev = new Set(before?.permissions ?? []);
  const added = next.permissions.filter((p) => !prev.has(p) && !hasPermission(actor.permissions, p as Permission));
  if (added.length) throw new Error(`不能授予你自己没有的权限：${added.map(label).join("、")}`);
  for (const m of SCOPE_MODULES) {
    const to = roleScope(next.dataScopes, m.key);
    const from = before ? roleScope(before.dataScopes, m.key) : null;
    if (from && scopeRank(to) <= scopeRank(from)) continue;
    if (scopeRank(to) > scopeRank(actor.dataScopes[m.key])) {
      throw new Error(`「${m.label}」的数据范围不能放宽到超出你自己的档位（${DATA_SCOPE_LABELS[actor.dataScopes[m.key]].label}）`);
    }
  }
}

/**
 * 设置用户的全部角色（第一个为主角色，同步写入 User.roleId），在事务内调用。
 * 返回新增与移除的角色 id。
 */
export async function setUserRoles(client: DbClient, userId: string, roleIds: readonly string[]) {
  const ids = [...new Set(roleIds)];
  if (!ids.length) throw new Error("成员至少需要一个角色");
  const current = await client.userRole.findMany({ where: { userId }, select: { roleId: true } });
  const u = await client.user.findUniqueOrThrow({ where: { id: userId }, select: { roleId: true } });
  const before = new Set([u.roleId, ...current.map((c) => c.roleId)]);
  const removed = [...before].filter((id) => !ids.includes(id));
  const added = ids.filter((id) => !before.has(id));
  if (removed.length) await client.userRole.deleteMany({ where: { userId, roleId: { in: removed } } });
  const existing = new Set(current.map((c) => c.roleId));
  for (const roleId of ids) if (!existing.has(roleId)) await client.userRole.create({ data: { userId, roleId } });
  if (u.roleId !== ids[0]) await client.user.update({ where: { id: userId }, data: { roleId: ids[0] } });
  return { added, removed };
}

/** 用户当前全部角色 id（主角色在前） */
export async function userRoleIds(client: DbClient, userId: string): Promise<string[]> {
  const u = await client.user.findUniqueOrThrow({
    where: { id: userId },
    select: { roleId: true, userRoles: { select: { roleId: true }, orderBy: { createdAt: "asc" } } },
  });
  return [...new Set([u.roleId, ...u.userRoles.map((r) => r.roleId)])];
}
