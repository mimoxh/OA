import "./setup-db";
const serverOnly = require.resolve("server-only");
require.cache[serverOnly] = { id: serverOnly, filename: serverOnly, loaded: true, exports: {} } as NodeJS.Module;
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import {
  LAST_SUPER_ADMIN_ERROR,
  assertSuperAdminRemains,
  countActiveSuperAdmins,
  loadUserAccess,
  usersWithRoleKeyWhere,
} from "@/lib/auth/access";
import { MANAGE_SUPER_ADMIN_ERROR, assertCanManageUser, setUserRoles, userRoleIds } from "@/lib/auth/admin-guard";
import { assertWarehouseWritable, scopeUserIds, type ScopeSubject } from "@/lib/auth/data-scope";
import {
  OUT_OF_SCOPE_ERROR,
  assertOwnerInScope,
  canAccessCustomer,
  canAccessProject,
  canAccessTransport,
} from "@/lib/auth/scope-guard";
import { canViewApprovalInstance } from "@/lib/oa/visibility";
import { canPurgeTrash, spaceAccess, visibleSpaceWhere } from "@/lib/docs/access";

type Ids = Record<string, string>;
const u: Ids = {};
const r: Ids = {};
const d: Ids = {};

async function mkRole(key: string, permissions: string[], dataScopes: Record<string, string> = {}, extra: { system?: boolean } = {}) {
  const role = await db.role.create({
    data: { key, name: key, permissions: JSON.stringify(permissions), permVersion: 2, dataScopes: JSON.stringify(dataScopes), ...extra },
  });
  r[key] = role.id;
  return role;
}

async function mkUser(key: string, roleKey: string, departmentId: string | null, extraRoles: string[] = []) {
  const user = await db.user.create({ data: { email: `${key}@rbac.test`, name: key, passwordHash: "x", roleId: r[roleKey], departmentId } });
  await setUserRoles(db, user.id, [r[roleKey], ...extraRoles.map((k) => r[k])]);
  u[key] = user.id;
  return user;
}

async function subject(key: string): Promise<ScopeSubject & { permissions: string[]; superAdmin: boolean }> {
  const user = await db.user.findUniqueOrThrow({ where: { id: u[key] } });
  const access = (await loadUserAccess(db, user.id))!;
  return { id: user.id, departmentId: user.departmentId, dataScopes: access.dataScopes, permissions: access.permissions, superAdmin: access.superAdmin };
}

before(async () => {
  // 部门树：总部 > 销售部 > 华东组；运营部
  d.hq = (await db.department.create({ data: { name: "总部" } })).id;
  d.sales = (await db.department.create({ data: { name: "销售部", parentId: d.hq } })).id;
  d.east = (await db.department.create({ data: { name: "华东组", parentId: d.sales } })).id;
  d.ops = (await db.department.create({ data: { name: "运营部", parentId: d.hq } })).id;

  await mkRole("admin", ["admin"], {}, { system: true });
  await mkRole("subadmin", ["settings:members", "settings:roles"]);
  await mkRole("rep", ["crm:write", "pms:view", "tms:view", "wms:write", "oa:view", "docs:edit"], { crm: "SELF", pms: "SELF", tms: "SELF", wms: "SELF", oa: "SELF" });
  await mkRole("manager", ["crm:write", "oa:view"], { crm: "DEPT_AND_CHILDREN", oa: "DEPT_AND_CHILDREN" });
  await mkRole("deptonly", ["crm:view"], { crm: "DEPT" });
  await mkRole("pmsonly", ["pms:view"], { crm: "ALL", pms: "SELF" });
  await mkRole("all", ["crm:view", "pms:view", "tms:view"], { crm: "ALL", pms: "ALL", tms: "ALL" });

  await mkUser("root", "admin", d.hq);
  await mkUser("sub", "subadmin", d.hq);
  await mkUser("mgr", "manager", d.sales);
  await mkUser("rep1", "rep", d.east);
  await mkUser("rep2", "rep", d.sales);
  await mkUser("ops", "all", d.ops);
  await mkUser("nodept", "deptonly", null);
  await mkUser("deptmgr", "deptonly", d.sales);
});

describe("数据范围：按部门树计算可见成员", () => {
  it("SELF 仅本人；ALL 不限制", async () => {
    assert.deepEqual(await scopeUserIds(db, await subject("rep1"), "crm"), [u.rep1]);
    assert.equal(await scopeUserIds(db, await subject("ops"), "crm"), null);
  });

  it("DEPT_AND_CHILDREN 含下级部门；DEPT 不含下级", async () => {
    const wide = await scopeUserIds(db, await subject("mgr"), "crm");
    assert.deepEqual(new Set(wide), new Set([u.mgr, u.rep2, u.deptmgr, u.rep1]));
    const narrow = await scopeUserIds(db, await subject("deptmgr"), "crm");
    assert.deepEqual(new Set(narrow), new Set([u.mgr, u.rep2, u.deptmgr]));
  });

  it("未分配部门的成员在部门档位下退化为仅本人", async () => {
    assert.deepEqual(await scopeUserIds(db, await subject("nodept"), "crm"), [u.nodept]);
  });
});

describe("CRM / PMS / TMS / WMS / OA 记录级范围", () => {
  it("CRM 客户按负责人限定", async () => {
    const c1 = await db.customer.create({ data: { code: "C-R1", name: "rep1 的客户", ownerId: u.rep1 } });
    const c2 = await db.customer.create({ data: { code: "C-R2", name: "rep2 的客户", ownerId: u.rep2 } });
    const c3 = await db.customer.create({ data: { code: "C-OPS", name: "运营的客户", ownerId: u.ops } });
    const rep1 = await subject("rep1");
    assert.equal(await canAccessCustomer(db, rep1, c1.id), true);
    assert.equal(await canAccessCustomer(db, rep1, c2.id), false);
    const mgr = await subject("mgr");
    assert.equal(await canAccessCustomer(db, mgr, c1.id), true);
    assert.equal(await canAccessCustomer(db, mgr, c2.id), true);
    assert.equal(await canAccessCustomer(db, mgr, c3.id), false);
    assert.equal(await canAccessCustomer(db, await subject("ops"), c1.id), true);
  });

  it("指派负责人只能选范围内成员", async () => {
    const rep1 = await subject("rep1");
    await assert.doesNotReject(assertOwnerInScope(db, rep1, "crm", u.rep1));
    await assert.rejects(assertOwnerInScope(db, rep1, "crm", u.rep2), /数据范围内/);
    await assert.doesNotReject(assertOwnerInScope(db, await subject("ops"), "crm", u.rep2));
  });

  it("PMS：非「全部」时可见公开项目、参与的项目与范围内成员负责的项目", async () => {
    const priv = await db.project.create({ data: { code: "P-PRIV", name: "私有", ownerId: u.ops } });
    const pub = await db.project.create({ data: { code: "P-PUB", name: "公开", ownerId: u.ops, visibility: "PUBLIC" } });
    const joined = await db.project.create({ data: { code: "P-JOIN", name: "参与", ownerId: u.ops, members: { create: { userId: u.rep1 } } } });
    const own = await db.project.create({ data: { code: "P-OWN", name: "负责", ownerId: u.rep1 } });
    const rep1 = await subject("rep1");
    assert.equal(await canAccessProject(db, rep1, priv.id), false);
    assert.equal(await canAccessProject(db, rep1, pub.id), true);
    assert.equal(await canAccessProject(db, rep1, joined.id), true);
    assert.equal(await canAccessProject(db, rep1, own.id), true);
    assert.equal(await canAccessProject(db, await subject("ops"), own.id), true);
  });

  it("TMS：司机（SELF）只能看到指派给自己的运单", async () => {
    const driver = await db.driver.create({ data: { name: "司机 rep1", phone: "1", userId: u.rep1 } });
    const mine = await db.transportOrder.create({ data: { no: "T-1", origin: "A", destination: "B", driverId: driver.id } });
    const other = await db.transportOrder.create({ data: { no: "T-2", origin: "A", destination: "B" } });
    const rep1 = await subject("rep1");
    assert.equal(await canAccessTransport(db, rep1, mine.id), true);
    assert.equal(await canAccessTransport(db, rep1, other.id), false);
    assert.equal(await canAccessTransport(db, await subject("rep2"), mine.id), false);
    assert.equal(await canAccessTransport(db, await subject("ops"), other.id), true);
  });

  it("WMS：SELF 只能操作自己负责的仓库", async () => {
    const mine = await db.warehouse.create({ data: { code: "W-1", name: "rep1 仓", managerId: u.rep1 } });
    const other = await db.warehouse.create({ data: { code: "W-2", name: "他人仓", managerId: u.ops } });
    const rep1 = await subject("rep1");
    await assert.doesNotReject(assertWarehouseWritable(db, rep1, [mine.id, null]));
    await assert.rejects(assertWarehouseWritable(db, rep1, [mine.id, other.id]), /负责/);
  });

  it("OA：申请人 / 审批人 / 表单引用始终可见，主管按部门范围可见，全员查看权限不受限", async () => {
    const target = (applicantId: string, approvers: string[] = [], formData = "{}", formSchema = "[]") => ({
      applicantId,
      formData,
      tasks: approvers.map((approverId) => ({ approverId })),
      flow: { formSchema },
    });
    const rep1 = await subject("rep1");
    const mgr = await subject("mgr");
    assert.equal(await canViewApprovalInstance(db, rep1, target(u.rep1)), true);
    assert.equal(await canViewApprovalInstance(db, rep1, target(u.rep2)), false);
    assert.equal(await canViewApprovalInstance(db, rep1, target(u.rep2, [u.rep1])), true);
    const schema = JSON.stringify([{ type: "user", name: "cc" }]);
    assert.equal(await canViewApprovalInstance(db, rep1, target(u.rep2, [], JSON.stringify({ cc: u.rep1 }), schema)), true);
    assert.equal(await canViewApprovalInstance(db, mgr, target(u.rep1)), true);
    assert.equal(await canViewApprovalInstance(db, mgr, target(u.ops)), false);
    assert.equal(await canViewApprovalInstance(db, { ...rep1, permissions: ["oa:approval_all"] }, target(u.ops)), true);
  });

  it("越权错误文案统一", () => {
    assert.equal(OUT_OF_SCOPE_ERROR, "该数据不在你的数据范围内");
  });
});

describe("多角色：存储与合并", () => {
  it("附加角色写入 UserRole，主角色 User.roleId 保持不变，数据范围取最宽", async () => {
    await setUserRoles(db, u.rep1, [r.rep, r.manager]);
    const user = await db.user.findUniqueOrThrow({ where: { id: u.rep1 } });
    assert.equal(user.roleId, r.rep);
    assert.deepEqual(await userRoleIds(db, u.rep1), [r.rep, r.manager]);
    const access = (await loadUserAccess(db, u.rep1))!;
    assert.equal(access.dataScopes.crm, "DEPT_AND_CHILDREN");
    assert.equal(access.dataScopes.pms, "SELF");
    await setUserRoles(db, u.rep1, [r.rep]);
    assert.equal((await loadUserAccess(db, u.rep1))!.dataScopes.crm, "SELF");
  });

  it("没有模块查看权限的附加角色不会放宽该模块范围", async () => {
    await setUserRoles(db, u.rep1, [r.rep, r.pmsonly]);
    assert.equal((await loadUserAccess(db, u.rep1))!.dataScopes.crm, "SELF");
    await setUserRoles(db, u.rep1, [r.rep]);
  });

  it("按 roleKey 查人（审批流「指定角色」）同时匹配附加角色", async () => {
    await setUserRoles(db, u.rep2, [r.rep, r.manager]);
    const ids = (await db.user.findMany({ where: usersWithRoleKeyWhere("manager"), select: { id: true } })).map((x) => x.id);
    assert.deepEqual(new Set(ids), new Set([u.mgr, u.rep2]));
    await setUserRoles(db, u.rep2, [r.rep]);
  });

  it("没有 UserRole 记录的存量成员仍按主角色生效", async () => {
    const legacy = await db.user.create({ data: { email: "legacy@rbac.test", name: "legacy", passwordHash: "x", roleId: r.manager } });
    const access = (await loadUserAccess(db, legacy.id))!;
    assert.equal(access.roles[0].id, r.manager);
    assert.ok(access.permissions.includes("crm:write"));
  });

  it("成员至少需要一个角色", async () => {
    await assert.rejects(setUserRoles(db, u.rep1, []), /至少需要一个角色/);
  });
});

describe("超级管理员保护", () => {
  it("分级管理员不能管理超级管理员账号", async () => {
    const sub = await subject("sub");
    await assert.rejects(assertCanManageUser(db, sub, u.root), { message: MANAGE_SUPER_ADMIN_ERROR });
    await assert.doesNotReject(assertCanManageUser(db, sub, u.rep1));
    await assert.doesNotReject(assertCanManageUser(db, await subject("root"), u.root));
  });

  it("移除最后一位超级管理员的角色会在事务内回滚", async () => {
    assert.equal(await countActiveSuperAdmins(db), 1);
    await assert.rejects(
      db.$transaction(async (tx) => {
        await setUserRoles(tx, u.root, [r.manager]);
        await assertSuperAdminRemains(tx);
      }),
      { message: LAST_SUPER_ADMIN_ERROR },
    );
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: u.root } })).roleId, r.admin);
    assert.deepEqual(await userRoleIds(db, u.root), [r.admin]);
  });

  it("停用最后一位超级管理员会回滚", async () => {
    await assert.rejects(
      db.$transaction(async (tx) => {
        await tx.user.update({ where: { id: u.root }, data: { active: false } });
        await assertSuperAdminRemains(tx);
      }),
      { message: LAST_SUPER_ADMIN_ERROR },
    );
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: u.root } })).active, true);
  });

  it("有第二位超级管理员（附加角色）时可以降级其中一位", async () => {
    await setUserRoles(db, u.sub, [r.subadmin, r.admin]);
    assert.equal(await countActiveSuperAdmins(db), 2);
    await db.$transaction(async (tx) => {
      await setUserRoles(tx, u.root, [r.manager]);
      await assertSuperAdminRemains(tx);
    });
    assert.equal(await countActiveSuperAdmins(db), 1);
    await setUserRoles(db, u.root, [r.admin]);
    await setUserRoles(db, u.sub, [r.subadmin]);
    assert.equal(await countActiveSuperAdmins(db), 1);
  });

  it("机器人账号与停用账号不计入在职超级管理员", async () => {
    await db.user.create({ data: { email: "bot@rbac.test", name: "bot", passwordHash: "x", roleId: r.admin, isBot: true } });
    await db.user.create({ data: { email: "gone@rbac.test", name: "gone", passwordHash: "x", roleId: r.admin, active: false } });
    assert.equal(await countActiveSuperAdmins(db), 1);
  });
});

describe("文档：公开只读空间与回收站保护", () => {
  const editor = { id: "e", permissions: ["docs:view", "docs:edit"] };
  const purger = { id: "p", permissions: ["docs:view", "docs:edit", "docs:trash_empty"] };
  const base = { visibility: "PUBLIC" as const, createdById: "creator", ownerId: null, members: [] as { userId: string; role: string }[] };

  it("公开只读空间：非成员只能阅读，空间编辑者可以编辑", () => {
    const space = { ...base, publicReadOnly: true };
    assert.deepEqual(
      { v: spaceAccess(space, editor).canView, e: spaceAccess(space, editor).canEdit },
      { v: true, e: false },
    );
    assert.equal(spaceAccess({ ...space, members: [{ userId: "e", role: "editor" }] }, editor).canEdit, true);
    assert.equal(spaceAccess({ ...space, publicReadOnly: false }, editor).canEdit, true);
  });

  it("清空回收站需要 docs:trash_empty 且对空间有管理权；个人空间主人始终可以", () => {
    const owned = { ...base, members: [{ userId: "e", role: "owner" }, { userId: "p", role: "owner" }] };
    assert.equal(canPurgeTrash(owned, editor), false);
    assert.equal(canPurgeTrash(owned, purger), true);
    assert.equal(canPurgeTrash(base, purger), false);
    assert.equal(canPurgeTrash({ ...base, ownerId: "e" }, editor), true);
  });

  it("没有 docs:view 时不可见任何空间", () => {
    assert.deepEqual(visibleSpaceWhere({ id: "x", permissions: ["crm:view"] }), { id: "__none__" });
  });
});
