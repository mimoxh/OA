import "server-only";
import { cache } from "react";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import { db } from "@/lib/db";
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import { USER_ACCESS_INCLUDE, collectUserRoles, mergeRoleAccess, type RoleSummary } from "./access";
import type { DataScopeMap } from "./data-scope";
import { moduleOfPermission } from "@/lib/apps";
import { getEnabledAppKeys } from "@/lib/apps-store";
import { parseRailOrder, parseRailPins } from "@/lib/nav";
import { SESSION_COOKIE, verifySessionToken } from "./token";

export type CurrentUser = {
  id: string;
  name: string;
  email: string;
  avatarColor: string;
  title: string | null;
  /** 主角色 */
  roleKey: string;
  roleName: string;
  /** 全部角色（主角色在前） */
  roles: RoleSummary[];
  departmentId: string | null;
  departmentName: string | null;
  /** 多角色合并后的有效细粒度权限（超级管理员为 ["admin"]） */
  permissions: string[];
  dataScopes: DataScopeMap;
  superAdmin: boolean;
  railPins: string[];
  railOrder: string[];
};

export const getCurrentUser = cache(async (): Promise<CurrentUser | null> => {
  const token = (await cookies()).get(SESSION_COOKIE)?.value;
  const session = await verifySessionToken(token);
  if (!session) return null;
  const user = await db.user.findUnique({
    where: { id: session.userId },
    include: { ...USER_ACCESS_INCLUDE, department: true },
  });
  if (!user || !user.active || user.isBot) return null;
  const access = mergeRoleAccess(collectUserRoles(user));
  return {
    id: user.id,
    name: user.name,
    email: user.email,
    avatarColor: user.avatarColor,
    title: user.title,
    roleKey: user.role.key,
    roleName: user.role.name,
    roles: access.roles,
    departmentId: user.departmentId,
    departmentName: user.department?.name ?? null,
    permissions: access.permissions,
    dataScopes: access.dataScopes,
    superAdmin: access.superAdmin,
    railPins: parseRailPins(user.railPins),
    railOrder: parseRailOrder(user.railOrder),
  };
});

/** 当前启用的应用集合（同一请求内缓存） */
export const getEnabledApps = cache(async (): Promise<Set<ModuleKey>> => getEnabledAppKeys());

export async function isAppEnabled(key: ModuleKey): Promise<boolean> {
  return (await getEnabledApps()).has(key);
}

/** 页面 / 布局中使用：未登录跳转登录页 */
export async function requireUser(): Promise<CurrentUser> {
  const user = await getCurrentUser();
  if (!user) redirect("/login");
  return user;
}

/** 页面 / 布局中使用：应用停用跳转提示页，无权限跳转到无权限页 */
export async function requirePermission(p: Permission): Promise<CurrentUser> {
  const user = await requireUser();
  const app = moduleOfPermission(p);
  if (app && !(await isAppEnabled(app))) redirect(`/app-disabled?app=${app}`);
  if (!hasPermission(user.permissions, p)) redirect(`/forbidden?p=${encodeURIComponent(p)}`);
  return user;
}

export function can(user: Pick<CurrentUser, "permissions">, p: Permission) {
  return hasPermission(user.permissions, p);
}
