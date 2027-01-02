"use server";

import bcrypt from "bcryptjs";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { db, type DbClient } from "@/lib/db";
import { runAction } from "@/lib/action";
import { audit } from "@/lib/services/notify";
import { MODULES, PERMISSION_LABELS, isAlwaysOnModule, normalizePermissions, type ModuleKey } from "@/lib/permissions";
import { appDependents, appName, missingRequirements } from "@/lib/apps";
import { getDisabledApps } from "@/lib/apps-store";
import { COMPANY_NAME_MAX, setCompanyName } from "@/lib/company";
import { parseInput } from "@/lib/oa/validate";
import { createPersonalSpace } from "@/lib/docs/personal";
import {
  ROLE_RECORD_SELECT,
  SUPER_ADMIN_ROLE_KEY,
  assertSuperAdminRemains,
  rolePermissions,
  roleIsSuperAdmin,
  usersWithRoleIdWhere,
  type RoleRecord,
} from "@/lib/auth/access";
import {
  SUPER_ADMIN_ROLE_LOCKED_ERROR,
  assertCanManageUser,
  assertRoleChangeAllowed,
  assertRolesGrantable,
  loadRoles,
  setUserRoles,
  setUsersActive,
  userRoleIds,
} from "@/lib/auth/admin-guard";
import { DATA_SCOPE_LABELS, SCOPE_MODULES, normalizeDataScopes, parseDataScopes, roleScope, type DataScopeMap } from "@/lib/auth/data-scope";

const id = z.string().min(1);
const optionalText = (max: number, label: string) => z.string().trim().max(max, `${label}不能超过 ${max} 字`).optional();
const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "颜色格式不正确");
const email = z
  .string()
  .trim()
  .toLowerCase()
  .regex(/^[^\s@]+@[^\s@]+\.[^\s@]+$/, "邮箱格式不正确");
const password = z.string().min(6, "密码至少 6 位").max(64, "密码不能超过 64 位");

const BOT_MANAGED = "机器人账号请在「设置 · 我的机器人」中管理";

async function assertNotBot(userId: string) {
  const u = await db.user.findUnique({ where: { id: userId }, select: { isBot: true } });
  if (u?.isBot) throw new Error(BOT_MANAGED);
}

function revalidateOrg() {
  revalidatePath("/settings", "layout");
}

// ───────────── 成员 ─────────────

const memberSchema = z.object({
  name: z.string().trim().min(1, "请填写姓名").max(30, "姓名不能超过 30 字"),
  email,
  departmentId: z.string().optional(),
  /** 全部角色，第一个为主角色 */
  roleIds: z.array(z.string().min(1)).min(1, "请至少选择一个角色").max(20, "角色过多"),
  title: optionalText(30, "职位"),
  phone: optionalText(20, "手机"),
  avatarColor: color,
});

async function checkDepartment(departmentId?: string) {
  if (departmentId && !(await db.department.findUnique({ where: { id: departmentId } }))) throw new Error("部门不存在");
}

const roleNames = (roles: readonly { name: string }[]) => roles.map((r) => r.name).join("、");

export async function createMember(input: z.input<typeof memberSchema> & { password: string }) {
  return runAction("settings:members", async (user) => {
    const v = parseInput(memberSchema.extend({ password }), input);
    await checkDepartment(v.departmentId);
    const roles = await loadRoles(db, v.roleIds);
    assertRolesGrantable(user, roles);
    if (await db.user.findUnique({ where: { email: v.email } })) throw new Error("该邮箱已被使用");
    const passwordHash = await bcrypt.hash(v.password, 10);
    const created = await db.$transaction(async (tx) => {
      const u = await tx.user.create({
        data: {
          name: v.name,
          email: v.email,
          passwordHash,
          departmentId: v.departmentId || null,
          roleId: roles[0].id,
          title: v.title || null,
          phone: v.phone || null,
          avatarColor: v.avatarColor,
          userRoles: { create: roles.map((r) => ({ roleId: r.id })) },
        },
      });
      await createPersonalSpace(tx, u.id);
      await audit(tx, { entityType: "user", entityId: u.id, action: "create", detail: `${u.name}，角色：${roleNames(roles)}`, userId: user.id });
      return u;
    });
    revalidateOrg();
    return { id: created.id };
  });
}

export async function updateMember(input: z.input<typeof memberSchema> & { id: string }) {
  return runAction("settings:members", async (user) => {
    const v = parseInput(memberSchema.extend({ id }), input);
    await checkDepartment(v.departmentId);
    const target = await db.user.findUnique({ where: { id: v.id } });
    if (!target) throw new Error("成员不存在");
    if (target.isBot) throw new Error(BOT_MANAGED);
    await assertCanManageUser(db, user, v.id);
    const dup = await db.user.findUnique({ where: { email: v.email } });
    if (dup && dup.id !== v.id) throw new Error("该邮箱已被使用");
    const roles = await loadRoles(db, v.roleIds);
    const prevIds = await userRoleIds(db, v.id);
    const added = roles.filter((r) => !prevIds.includes(r.id));
    assertRolesGrantable(user, added);
    if (v.id === user.id && user.superAdmin && !roles.some(roleIsSuperAdmin)) throw new Error("不能移除自己的超级管理员角色");
    await db.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: v.id },
        data: {
          name: v.name,
          email: v.email,
          departmentId: v.departmentId || null,
          title: v.title || null,
          phone: v.phone || null,
          avatarColor: v.avatarColor,
        },
      });
      const diff = await setUserRoles(tx, v.id, roles.map((r) => r.id));
      await assertSuperAdminRemains(tx);
      const profileChanged =
        target.name !== v.name ||
        target.email !== v.email ||
        (target.departmentId ?? null) !== (v.departmentId || null) ||
        (target.title ?? null) !== (v.title || null) ||
        (target.phone ?? null) !== (v.phone || null) ||
        target.avatarColor !== v.avatarColor;
      if (profileChanged) await audit(tx, { entityType: "user", entityId: v.id, action: "update", detail: target.name, userId: user.id });
      if (diff.added.length || diff.removed.length || prevIds[0] !== roles[0].id) {
        const prevRoles = await tx.role.findMany({ where: { id: { in: prevIds } }, select: { id: true, name: true } });
        const before = prevIds.map((id) => prevRoles.find((r) => r.id === id)?.name ?? id).join("、");
        await audit(tx, { entityType: "user", entityId: v.id, action: "roles", detail: `${target.name}：${before} → ${roleNames(roles)}`, userId: user.id });
      }
    });
    revalidatePath("/", "layout");
  });
}

export async function resetMemberPassword(input: { id: string; password: string }) {
  return runAction("settings:members", async (user) => {
    const v = parseInput(z.object({ id, password }), input);
    await assertNotBot(v.id);
    await assertCanManageUser(db, user, v.id);
    await db.user.update({ where: { id: v.id }, data: { passwordHash: await bcrypt.hash(v.password, 10) } });
    await audit(db, { entityType: "user", entityId: v.id, action: "reset_password", userId: user.id });
  });
}

export async function setMemberActive(memberId: string, active: boolean) {
  return runAction("settings:members", async (user) => {
    const uid = parseInput(id, memberId);
    await setUsersActive(db, user, [uid], !!active);
    revalidateOrg();
  });
}

// ───────────── 部门 ─────────────

const deptSchema = z.object({
  id: z.string().optional(),
  name: z.string().trim().min(1, "请填写部门名称").max(30, "部门名称不能超过 30 字"),
  parentId: z.string().optional(),
  managerId: z.string().optional(),
});

export async function saveDepartment(input: z.input<typeof deptSchema>) {
  return runAction("settings:departments", async (user) => {
    const v = parseInput(deptSchema, input);
    const parentId = v.parentId || null;
    const managerId = v.managerId || null;
    if (parentId && !(await db.department.findUnique({ where: { id: parentId } }))) throw new Error("上级部门不存在");
    if (managerId && !(await db.user.findUnique({ where: { id: managerId } }))) throw new Error("负责人不存在");
    if (v.id) {
      if (parentId) {
        const all = await db.department.findMany({ select: { id: true, parentId: true } });
        const parentOf = new Map(all.map((d) => [d.id, d.parentId]));
        let cur: string | null = parentId;
        while (cur) {
          if (cur === v.id) throw new Error("不能把部门移动到它自己或其下级部门下");
          cur = parentOf.get(cur) ?? null;
        }
      }
      await db.department.update({ where: { id: v.id }, data: { name: v.name, parentId, managerId } });
      await audit(db, { entityType: "department", entityId: v.id, action: "update", userId: user.id });
      revalidateOrg();
      return { id: v.id };
    }
    const max = await db.department.aggregate({ where: { parentId }, _max: { sortOrder: true } });
    const d = await db.department.create({ data: { name: v.name, parentId, managerId, sortOrder: (max._max.sortOrder ?? -1) + 1 } });
    await audit(db, { entityType: "department", entityId: d.id, action: "create", userId: user.id });
    revalidateOrg();
    return { id: d.id };
  });
}

export async function setDepartmentManager(deptId: string, managerId: string | null) {
  return runAction("settings:departments", async (user) => {
    const did = parseInput(id, deptId);
    await db.department.update({ where: { id: did }, data: { managerId: managerId || null } });
    await audit(db, { entityType: "department", entityId: did, action: "set_manager", userId: user.id });
    revalidateOrg();
  });
}

export async function deleteDepartment(deptId: string) {
  return runAction("settings:departments", async (user) => {
    const d = await db.department.findUnique({
      where: { id: parseInput(id, deptId) },
      include: { _count: { select: { members: true, children: true } } },
    });
    if (!d) throw new Error("部门不存在");
    if (d._count.children > 0) throw new Error(`「${d.name}」下还有 ${d._count.children} 个子部门，请先删除或移走子部门`);
    if (d._count.members > 0) throw new Error(`「${d.name}」下还有 ${d._count.members} 名成员，请先调整成员部门`);
    await db.department.delete({ where: { id: d.id } });
    await audit(db, { entityType: "department", entityId: d.id, action: "delete", detail: d.name, userId: user.id });
    revalidateOrg();
  });
}

// ───────────── 角色 ─────────────

const scopeInput = z.record(z.string(), z.string()).optional();

const roleSchema = z.object({
  name: z.string().trim().min(1, "请填写角色名称").max(30, "角色名称不能超过 30 字"),
  description: optionalText(100, "描述"),
  permissions: z.array(z.string()).max(200),
  dataScopes: scopeInput,
});

/** 非 admin 角色不能持有 admin（超级管理员只能由内置 admin 角色承担） */
function cleanPermissions(roleKey: string, list: readonly string[]) {
  if (roleKey === SUPER_ADMIN_ROLE_KEY) return ["admin"];
  return normalizePermissions(list.filter((p) => p !== "admin"));
}

function describePermDiff(before: readonly string[], after: readonly string[]) {
  const b = new Set(before);
  const a = new Set(after);
  const label = (p: string) => PERMISSION_LABELS[p] ?? p;
  const plus = after.filter((p) => !b.has(p)).map((p) => `+${label(p)}`);
  const minus = before.filter((p) => !a.has(p)).map((p) => `-${label(p)}`);
  return [...plus, ...minus].join("，");
}

function describeScopeDiff(before: Partial<DataScopeMap>, after: Partial<DataScopeMap>) {
  return SCOPE_MODULES.flatMap((m) => {
    const from = roleScope(before, m.key);
    const to = roleScope(after, m.key);
    return from === to ? [] : [`${m.label}：${DATA_SCOPE_LABELS[from].label} → ${DATA_SCOPE_LABELS[to].label}`];
  }).join("，");
}

function revalidateRoles() {
  revalidatePath("/", "layout");
}

const roleKeySchema = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{1,29}$/, "角色标识需以小写字母开头，只能包含小写字母、数字和下划线");

export async function createRole(input: z.input<typeof roleSchema> & { key: string; copyFromId?: string | null }) {
  return runAction("settings:roles", async (user) => {
    const v = parseInput(roleSchema.extend({ key: roleKeySchema, copyFromId: z.string().nullish() }), input);
    if (v.key === SUPER_ADMIN_ROLE_KEY || (await db.role.findUnique({ where: { key: v.key } }))) throw new Error(`角色标识「${v.key}」已被使用`);
    let perms = cleanPermissions(v.key, v.permissions);
    let scopes = normalizeDataScopes(v.dataScopes ?? {});
    let source: RoleRecord | null = null;
    if (v.copyFromId) {
      source = await db.role.findUnique({ where: { id: v.copyFromId }, select: ROLE_RECORD_SELECT });
      if (!source) throw new Error("要复制的角色不存在");
      if (roleIsSuperAdmin(source)) throw new Error("超级管理员角色不能复制");
      perms = cleanPermissions(v.key, rolePermissions(source));
      scopes = parseDataScopes(source.dataScopes);
    }
    assertRoleChangeAllowed(user, null, { permissions: perms, dataScopes: scopes });
    const r = await db.$transaction(async (tx) => {
      const r = await tx.role.create({
        data: {
          key: v.key,
          name: v.name,
          description: v.description || null,
          permissions: JSON.stringify(perms),
          permVersion: 2,
          dataScopes: JSON.stringify(scopes),
        },
      });
      await audit(tx, {
        entityType: "role",
        entityId: r.id,
        action: source ? "copy" : "create",
        detail: source ? `${r.name}（复制自「${source.name}」）` : `${r.name}：${describePermDiff([], perms) || "无权限"}`,
        userId: user.id,
      });
      return r;
    });
    revalidateRoles();
    return { id: r.id };
  });
}

export async function updateRole(input: z.input<typeof roleSchema> & { id: string }) {
  return runAction("settings:roles", async (user) => {
    const v = parseInput(roleSchema.extend({ id }), input);
    const role = await db.role.findUnique({ where: { id: v.id }, select: { ...ROLE_RECORD_SELECT, description: true } });
    if (!role) throw new Error("角色不存在");
    const superRole = role.key === SUPER_ADMIN_ROLE_KEY;
    if (superRole && !user.superAdmin) throw new Error(SUPER_ADMIN_ROLE_LOCKED_ERROR);
    const beforePerms = rolePermissions(role);
    const beforeScopes = parseDataScopes(role.dataScopes);
    const perms = superRole ? ["admin"] : cleanPermissions(role.key, v.permissions);
    const scopes = superRole ? {} : v.dataScopes ? normalizeDataScopes(v.dataScopes) : beforeScopes;
    assertRoleChangeAllowed(user, { permissions: beforePerms, dataScopes: beforeScopes }, { permissions: perms, dataScopes: scopes });
    await db.$transaction(async (tx) => {
      await tx.role.update({
        where: { id: role.id },
        data: {
          name: v.name,
          description: v.description || null,
          permissions: JSON.stringify(perms),
          permVersion: 2,
          dataScopes: JSON.stringify(scopes),
        },
      });
      await assertSuperAdminRemains(tx);
      const details = [
        role.name !== v.name ? `名称：${role.name} → ${v.name}` : "",
        (role.description ?? "") !== (v.description ?? "") ? "修改了描述" : "",
      ].filter(Boolean);
      if (details.length) await audit(tx, { entityType: "role", entityId: role.id, action: "update", detail: `${v.name}：${details.join("，")}`, userId: user.id });
      const permDiff = describePermDiff(beforePerms, perms);
      if (permDiff) await audit(tx, { entityType: "role", entityId: role.id, action: "permissions", detail: `${v.name}：${permDiff}`, userId: user.id });
      const scopeDiff = describeScopeDiff(beforeScopes, scopes);
      if (scopeDiff) await audit(tx, { entityType: "role", entityId: role.id, action: "data_scope", detail: `${v.name}：${scopeDiff}`, userId: user.id });
    });
    revalidateRoles();
  });
}

export async function deleteRole(roleId: string) {
  return runAction("settings:roles", async (user) => {
    const role = await db.role.findUnique({ where: { id: parseInput(id, roleId) } });
    if (!role) throw new Error("角色不存在");
    if (role.system || role.key === SUPER_ADMIN_ROLE_KEY) throw new Error("系统内置角色不能删除");
    const count = await db.user.count({ where: usersWithRoleIdWhere(role.id) });
    if (count > 0) throw new Error(`该角色下还有 ${count} 名成员，请先调整成员角色`);
    await db.$transaction(async (tx) => {
      await tx.role.delete({ where: { id: role.id } });
      await audit(tx, { entityType: "role", entityId: role.id, action: "delete", detail: role.name, userId: user.id });
    });
    revalidateRoles();
  });
}

async function assertRoleMemberChange(client: DbClient, user: Parameters<typeof assertRolesGrantable>[0], role: RoleRecord, targetId: string) {
  const target = await client.user.findUnique({ where: { id: targetId }, select: { id: true, name: true, isBot: true } });
  if (!target) throw new Error("成员不存在");
  if (target.isBot) throw new Error(BOT_MANAGED);
  await assertCanManageUser(client, user, targetId);
  assertRolesGrantable(user, [role]);
  return target;
}

/** 角色成员页：把成员加入角色（作为附加角色，主角色不变） */
export async function addRoleMembers(roleId: string, userIds: string[]) {
  return runAction("settings:roles", async (user) => {
    const rid = parseInput(id, roleId);
    const ids = parseInput(z.array(id).min(1, "请选择成员").max(200), userIds);
    const [role] = await loadRoles(db, [rid]);
    const targets: Awaited<ReturnType<typeof assertRoleMemberChange>>[] = [];
    for (const uid of ids) targets.push(await assertRoleMemberChange(db, user, role, uid));
    await db.$transaction(async (tx) => {
      for (const t of targets) {
        const current = await userRoleIds(tx, t.id);
        if (current.includes(role.id)) continue;
        await setUserRoles(tx, t.id, [...current, role.id]);
        await audit(tx, { entityType: "role", entityId: role.id, action: "member_add", detail: `${role.name}：+${t.name}`, userId: user.id });
      }
    });
    revalidateRoles();
  });
}

/** 角色成员页：把成员移出角色；成员至少保留一个角色，且至少保留 1 位在职超级管理员 */
export async function removeRoleMember(roleId: string, userId: string) {
  return runAction("settings:roles", async (user) => {
    const rid = parseInput(id, roleId);
    const uid = parseInput(id, userId);
    const [role] = await loadRoles(db, [rid]);
    const target = await assertRoleMemberChange(db, user, role, uid);
    if (uid === user.id && user.superAdmin && roleIsSuperAdmin(role)) throw new Error("不能移除自己的超级管理员角色");
    await db.$transaction(async (tx) => {
      const current = await userRoleIds(tx, uid);
      if (!current.includes(role.id)) return;
      const next = current.filter((x) => x !== role.id);
      if (!next.length) throw new Error(`「${target.name}」只有这一个角色，请先为其分配其他角色`);
      await setUserRoles(tx, uid, next);
      await assertSuperAdminRemains(tx);
      await audit(tx, { entityType: "role", entityId: role.id, action: "member_remove", detail: `${role.name}：-${target.name}`, userId: user.id });
    });
    revalidateRoles();
  });
}

// ───────────── 个人资料 ─────────────

const profileSchema = z.object({
  name: z.string().trim().min(1, "请填写姓名").max(30, "姓名不能超过 30 字"),
  title: optionalText(30, "职位"),
  phone: optionalText(20, "手机"),
  avatarColor: color,
});

export async function updateProfile(input: z.input<typeof profileSchema>) {
  return runAction(null, async (user) => {
    const v = parseInput(profileSchema, input);
    await db.user.update({
      where: { id: user.id },
      data: { name: v.name, title: v.title || null, phone: v.phone || null, avatarColor: v.avatarColor },
    });
    revalidatePath("/", "layout");
  });
}

export async function changePassword(input: { oldPassword: string; newPassword: string }) {
  return runAction(null, async (user) => {
    const v = parseInput(z.object({ oldPassword: z.string().min(1, "请输入当前密码"), newPassword: password }), input);
    const u = await db.user.findUniqueOrThrow({ where: { id: user.id } });
    if (!(await bcrypt.compare(v.oldPassword, u.passwordHash))) throw new Error("当前密码不正确");
    if (v.oldPassword === v.newPassword) throw new Error("新密码不能与当前密码相同");
    await db.user.update({ where: { id: user.id }, data: { passwordHash: await bcrypt.hash(v.newPassword, 10) } });
    await audit(db, { entityType: "user", entityId: user.id, action: "change_password", userId: user.id });
  });
}

// ───────────── 应用开关 ─────────────

const appKeySchema = z.custom<ModuleKey>((v) => typeof v === "string" && MODULES.some((m) => m.key === v), "应用不存在");

export async function setAppEnabled(key: string, enabled: boolean) {
  return runAction("settings:apps", async (user) => {
    const k = parseInput(appKeySchema, key);
    const name = appName(k);
    if (isAlwaysOnModule(k)) throw new Error(`「${name}」是常驻功能，不能启用或停用`);
    await db.$transaction(async (tx) => {
      const disabled = await getDisabledApps(tx);
      const enabledSet = new Set(MODULES.map((m) => m.key).filter((x) => !disabled.has(x)));
      if (!enabled) {
        const deps = appDependents(k, enabledSet);
        if (deps.length) {
          throw new Error(`无法停用「${name}」：${deps.map((d) => `「${appName(d)}」`).join("、")}依赖它，请先停用这些应用`);
        }
      } else {
        const missing = missingRequirements(k, enabledSet);
        if (missing.length) {
          throw new Error(`无法启用「${name}」：它依赖${missing.map((d) => `「${appName(d)}」`).join("、")}，请先启用这些应用`);
        }
      }
      await tx.appSetting.upsert({
        where: { key: k },
        create: { key: k, enabled, updatedById: user.id },
        update: { enabled, updatedById: user.id },
      });
      await audit(tx, { entityType: "app", entityId: k, action: enabled ? "enable" : "disable", detail: name, userId: user.id });
    });
    revalidatePath("/", "layout");
  });
}

// ───────────── 公司信息 ─────────────

const companyNameSchema = z
  .string()
  .trim()
  .max(COMPANY_NAME_MAX, `公司名称不能超过 ${COMPANY_NAME_MAX} 字`)
  .regex(/^[^\p{Cc}\u2028\u2029]*$/u, "公司名称不能换行");

/** 打印件抬头用的公司名称，留空即清除 */
export async function saveCompanyName(name: string) {
  return runAction("settings:apps", async (user) => {
    const value = parseInput(companyNameSchema, name);
    await db.$transaction((tx) => setCompanyName(tx, user.id, value));
    revalidatePath("/", "layout");
  });
}
