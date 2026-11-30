/**
 * 有效权限加载层：一人多角色（User.roleId 主角色 + UserRole）合并为有效权限与数据范围，
 * 并提供「至少保留 1 位在职超级管理员」的原子校验。不依赖 next/*，供 Next、协同服务与测试共用。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { expandRolePermissions, parsePermissions, type Permission } from "@/lib/permissions";
import {
  ALL_DATA_SCOPES,
  SCOPE_MODULE_KEYS,
  parseDataScopes,
  roleScope,
  widerScope,
  type DataScope,
  type DataScopeMap,
} from "./data-scope";

export const SUPER_ADMIN_ROLE_KEY = "admin";

export type RoleRecord = {
  id: string;
  key: string;
  name: string;
  permissions: string;
  permVersion: number;
  dataScopes: string;
  system: boolean;
};

export const ROLE_RECORD_SELECT = {
  id: true,
  key: true,
  name: true,
  permissions: true,
  permVersion: true,
  dataScopes: true,
  system: true,
} as const satisfies Prisma.RoleSelect;

export type RoleSummary = { id: string; key: string; name: string; system: boolean };

export type EffectiveAccess = {
  /** 主角色在前 */
  roles: RoleSummary[];
  permissions: Permission[];
  dataScopes: DataScopeMap;
  superAdmin: boolean;
};

export function rolePermissions(role: Pick<RoleRecord, "permissions" | "permVersion">): Permission[] {
  return expandRolePermissions(parsePermissions(role.permissions), role.permVersion);
}

export function roleIsSuperAdmin(role: Pick<RoleRecord, "permissions" | "permVersion">): boolean {
  return rolePermissions(role).includes("admin");
}

/** 合并多个角色：功能权限取并集；各模块数据范围只在授予该模块查看权限的角色之间取最宽档位 */
export function mergeRoleAccess(roles: readonly RoleRecord[]): EffectiveAccess {
  const unique = [...new Map(roles.map((r) => [r.id, r])).values()];
  const perms = new Set<Permission>();
  const perRole = unique.map((r) => ({ r, perms: rolePermissions(r), scopes: parseDataScopes(r.dataScopes) }));
  for (const x of perRole) for (const p of x.perms) perms.add(p);
  const superAdmin = perms.has("admin");
  let dataScopes: DataScopeMap;
  if (superAdmin) dataScopes = { ...ALL_DATA_SCOPES };
  else {
    dataScopes = {} as DataScopeMap;
    for (const m of SCOPE_MODULE_KEYS) {
      let best: DataScope | null = null;
      for (const x of perRole) {
        if (!x.perms.includes(`${m}:view` as Permission)) continue;
        const s = roleScope(x.scopes, m);
        best = best ? widerScope(best, s) : s;
      }
      dataScopes[m] = best ?? "SELF";
    }
  }
  return {
    roles: unique.map((r) => ({ id: r.id, key: r.key, name: r.name, system: r.system })),
    permissions: superAdmin ? ["admin"] : [...perms],
    dataScopes,
    superAdmin,
  };
}

/** 用户的全部角色（主角色在前，兼容尚未回填 UserRole 的存量数据） */
export function collectUserRoles(user: { role: RoleRecord | null; userRoles: { role: RoleRecord }[] }): RoleRecord[] {
  const list = [...(user.role ? [user.role] : []), ...user.userRoles.map((ur) => ur.role)];
  return [...new Map(list.map((r) => [r.id, r])).values()];
}

export const USER_ACCESS_INCLUDE = {
  role: { select: ROLE_RECORD_SELECT },
  userRoles: { select: { role: { select: ROLE_RECORD_SELECT } }, orderBy: { createdAt: "asc" } },
} as const satisfies Prisma.UserInclude;

/** 与 USER_ACCESS_INCLUDE 相同，用于 select 查询中批量计算成员的有效权限 */
export const USER_ACCESS_SELECT = USER_ACCESS_INCLUDE;

export function userAccessOf(u: { role: RoleRecord | null; userRoles: { role: RoleRecord }[] }): EffectiveAccess {
  return mergeRoleAccess(collectUserRoles(u));
}

export async function loadUserAccess(client: DbClient, userId: string): Promise<EffectiveAccess | null> {
  const u = await client.user.findUnique({ where: { id: userId }, include: USER_ACCESS_INCLUDE });
  if (!u) return null;
  return mergeRoleAccess(collectUserRoles(u));
}

/** 拥有某角色（主角色或附加角色）的用户条件，审批流「指定角色」等按 roleKey 查人时使用 */
export function usersWithRoleKeyWhere(roleKey: string): Prisma.UserWhereInput {
  return { OR: [{ role: { key: roleKey } }, { userRoles: { some: { role: { key: roleKey } } } }] };
}

export function usersWithRoleIdWhere(roleId: string): Prisma.UserWhereInput {
  return { OR: [{ roleId }, { userRoles: { some: { roleId } } }] };
}

/** 含超级管理员权限（admin）的角色 id */
export async function superAdminRoleIds(client: DbClient): Promise<string[]> {
  const roles = await client.role.findMany({ select: ROLE_RECORD_SELECT });
  return roles.filter(roleIsSuperAdmin).map((r) => r.id);
}

export async function countActiveSuperAdmins(client: DbClient, excludeUserId?: string): Promise<number> {
  const ids = await superAdminRoleIds(client);
  if (!ids.length) return 0;
  return client.user.count({
    where: {
      active: true,
      isBot: false,
      ...(excludeUserId ? { id: { not: excludeUserId } } : {}),
      OR: [{ roleId: { in: ids } }, { userRoles: { some: { roleId: { in: ids } } } }],
    },
  });
}

export const LAST_SUPER_ADMIN_ERROR = "系统至少需要保留 1 位在职的超级管理员";

/** 在写操作所在事务内调用：变更之后若已没有在职超级管理员则抛错回滚 */
export async function assertSuperAdminRemains(client: DbClient) {
  if ((await countActiveSuperAdmins(client)) < 1) throw new Error(LAST_SUPER_ADMIN_ERROR);
}

export async function isUserSuperAdmin(client: DbClient, userId: string): Promise<boolean> {
  return (await loadUserAccess(client, userId))?.superAdmin ?? false;
}
