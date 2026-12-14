/**
 * v5 验收测试的「当前登录用户」替身（只替换会话层）：
 * - @/lib/auth/dal：cookie → userId 换成测试指定的 userId；按 id 读用户、多角色合并权限、停用 / 虚拟账号视为未登录，与生产 getCurrentUser 逐项一致；
 * - Next 请求上下文垫片：测试进程没有 Next 请求，revalidatePath / revalidateTag 置为空操作，after() 回调排队到动作返回后由 drainAfterTasks 执行（与生产「响应结束后执行」同序）。
 * 必须先于任何导入 @/lib/auth/dal 的模块加载：v5-harness 的第一行导入本文件，测试文件在 "./setup-db" 之后紧接着导入 v5-harness。
 */
import "next/server";
import "next/cache";
import { db } from "@/lib/db";
import { getEnabledAppKeys } from "@/lib/apps-store";
import { USER_ACCESS_INCLUDE, collectUserRoles, mergeRoleAccess } from "@/lib/auth/access";
import { parseRailOrder, parseRailPins } from "@/lib/nav";
import { hasPermission, type ModuleKey, type Permission } from "@/lib/permissions";
import type { CurrentUser } from "@/lib/auth/dal";

let sessionUserId: string | null = null;

/** 切换当前登录用户（null = 未登录） */
export function setSessionUser(userId: string | null): void {
  sessionUserId = userId;
}

/** 与生产 getCurrentUser 相同的用户装配（不读 cookie）：不存在 / 已停用 / 虚拟账号一律 null */
export async function loadCurrentUser(userId: string): Promise<CurrentUser | null> {
  const user = await db.user.findUnique({ where: { id: userId }, include: { ...USER_ACCESS_INCLUDE, department: true } });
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
}

const currentUser = async (): Promise<CurrentUser | null> => (sessionUserId ? loadCurrentUser(sessionUserId) : null);

const dalPath = require.resolve("@/lib/auth/dal");
const loaded = require.cache[dalPath] as (NodeJS.Module & { exports: { __v5Session?: boolean } }) | undefined;
if (loaded && !loaded.exports.__v5Session) {
  throw new Error("v5-session 必须在任何导入 @/lib/auth/dal 的模块之前加载（测试文件：先 ./setup-db，再 ./v5-harness）");
}
require.cache[dalPath] = {
  id: dalPath,
  filename: dalPath,
  loaded: true,
  exports: {
    __v5Session: true,
    getCurrentUser: currentUser,
    getEnabledApps: async () => getEnabledAppKeys(db),
    isAppEnabled: async (key: ModuleKey) => (await getEnabledAppKeys(db)).has(key),
    requireUser: async () => {
      const user = await currentUser();
      if (!user) throw new Error("未登录");
      return user;
    },
    requirePermission: async (permission: Permission) => {
      const user = await currentUser();
      if (!user || !hasPermission(user.permissions, permission)) throw new Error("没有权限");
      return user;
    },
    can: (user: Pick<CurrentUser, "permissions">, permission: Permission) => hasPermission(user.permissions, permission),
  },
} as unknown as NodeJS.Module;

type AfterTask = (() => unknown) | Promise<unknown>;
const pendingAfterTasks: AfterTask[] = [];

const nextServerExports = require.cache[require.resolve("next/server")]!.exports as { after: (task: AfterTask) => void };
nextServerExports.after = (task: AfterTask) => {
  pendingAfterTasks.push(task);
};

const nextCacheExports = require.cache[require.resolve("next/cache")]!.exports as Record<string, unknown>;
for (const key of ["revalidatePath", "revalidateTag", "updateTag", "refresh"]) nextCacheExports[key] = () => {};

/** 执行 Server Action 期间登记的 after() 回调（含回调里再登记的），全部结束后返回 */
export async function drainAfterTasks(): Promise<void> {
  while (pendingAfterTasks.length) {
    const batch = pendingAfterTasks.splice(0, pendingAfterTasks.length);
    await Promise.allSettled(batch.map((task) => (typeof task === "function" ? Promise.resolve().then(task) : task)));
  }
}
