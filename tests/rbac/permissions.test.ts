import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ALL_PERMISSIONS,
  LEGACY_PERMISSIONS,
  PERMISSION_LABELS,
  expandRolePermissions,
  firstAdminPage,
  hasPermission,
  normalizePermissions,
} from "@/lib/permissions";
import { mergeRoleAccess, roleIsSuperAdmin, type RoleRecord } from "@/lib/auth/access";
import {
  GRANT_SUPER_ADMIN_ERROR,
  assertRoleChangeAllowed,
  assertRolesGrantable,
  type AdminActor,
} from "@/lib/auth/admin-guard";
import { ALL_DATA_SCOPES, DEFAULT_DATA_SCOPES, expandDepartmentIds, parseDataScopes, widerScope } from "@/lib/auth/data-scope";
import { meLinks } from "@/app/(app)/me/me-links";

let seq = 0;
function role(permissions: string[], opts: Partial<RoleRecord> & { scopes?: Record<string, string> } = {}): RoleRecord {
  seq += 1;
  return {
    id: opts.id ?? `r${seq}`,
    key: opts.key ?? `role${seq}`,
    name: opts.name ?? `角色${seq}`,
    permissions: JSON.stringify(permissions),
    permVersion: opts.permVersion ?? 2,
    dataScopes: JSON.stringify(opts.scopes ?? {}),
    system: opts.system ?? false,
  };
}

describe("权限点兼容层：旧版 17 点展开", () => {
  it("旧版共 17 个权限点，均可展开为目录中的细粒度权限点", () => {
    assert.equal(LEGACY_PERMISSIONS.length, 17);
    for (const p of LEGACY_PERMISSIONS) {
      const out = expandRolePermissions([p], 1);
      assert.ok(out.length > 0, p);
      for (const x of out) assert.ok(ALL_PERMISSIONS.includes(x), `${p} → ${x}`);
    }
  });

  it("<m>:view 保持只读语义，<m>:edit 展开为模块全部动作，并附带 webhook:use 与 ai:use", () => {
    const view = expandRolePermissions(["crm:view"], 1);
    assert.deepEqual(view.sort(), ["crm:view", "webhook:use", "ai:use"].sort());
    const edit = expandRolePermissions(["crm:edit"], 1);
    for (const p of ["crm:view", "crm:write", "crm:manage", "webhook:use", "ai:use"]) assert.ok(edit.includes(p as never), p);
    assert.ok(!edit.includes("settings:ai" as never));
    assert.ok(!edit.includes("settings:members" as never));
  });

  it("旧版 erp:view 仍可看成本价；旧版 docs:edit 含新建空间与清空回收站", () => {
    assert.ok(expandRolePermissions(["erp:view"], 1).includes("erp:cost_view"));
    const docs = expandRolePermissions(["docs:edit"], 1);
    assert.ok(docs.includes("docs:space_create") && docs.includes("docs:trash_empty"));
  });

  it("旧版 admin 仍为超级管理员；空的旧角色不会获得任何权限", () => {
    assert.deepEqual(expandRolePermissions(["admin", "crm:view"], 1), ["admin"]);
    assert.deepEqual(expandRolePermissions([], 1), []);
  });

  it("version 2 只认细粒度权限点（旧版 :edit 不再隐式展开），并补齐隐含的 :view", () => {
    assert.deepEqual(expandRolePermissions(["crm:edit"], 2), []);
    assert.deepEqual(expandRolePermissions(["crm:manage"], 2), ["crm:view", "crm:manage"]);
    assert.ok(!expandRolePermissions(["crm:view"], 2).includes("webhook:use"));
    assert.ok(!expandRolePermissions(["crm:view"], 2).includes("ai:use"));
  });

  it("normalizePermissions 去重、丢弃未知点、admin 独占", () => {
    assert.deepEqual(normalizePermissions(["pms:write", "pms:write", "bogus"]), ["pms:view", "pms:write"]);
    assert.deepEqual(normalizePermissions(["admin", "crm:view"]), ["admin"]);
  });

  it("docs:edit 既是细粒度权限点也是旧版点：标签使用细粒度名称", () => {
    assert.equal(PERMISSION_LABELS["docs:edit"], "云文档 · 编辑文档");
    assert.match(PERMISSION_LABELS["crm:edit"], /旧版/);
  });

  it("hasPermission：admin 拥有全部权限", () => {
    assert.ok(hasPermission(["admin"], "settings:audit"));
    assert.ok(!hasPermission(["crm:view"], "crm:write"));
  });

  it("firstAdminPage 按后台子模块顺序返回第一个可进入的页面", () => {
    assert.equal(firstAdminPage(["admin"]), "/settings/members");
    assert.equal(firstAdminPage(["settings:audit"]), "/settings/audit");
    assert.equal(firstAdminPage(["crm:view"]), null);
  });

  it("手机「我的」：后台入口按有效权限显示", () => {
    const hrefs = (perms: string[]) => meLinks({ permissions: perms, bots: false }).map((l) => l.href);
    assert.ok(hrefs(["settings:roles"]).some((h) => h.startsWith("/settings/roles")));
    assert.ok(!hrefs(["crm:view"]).some((h) => h.startsWith("/settings/roles") || h.startsWith("/settings/members")));
  });
});

describe("多角色合并：权限取并集，数据范围取最宽", () => {
  it("功能权限取并集", () => {
    const a = mergeRoleAccess([role(["crm:view"]), role(["pms:write"])]);
    for (const p of ["crm:view", "pms:view", "pms:write"]) assert.ok(a.permissions.includes(p as never), p);
    assert.equal(a.superAdmin, false);
  });

  it("同一模块取最宽档位", () => {
    const a = mergeRoleAccess([role(["crm:view"], { scopes: { crm: "SELF" } }), role(["crm:view"], { scopes: { crm: "DEPT_AND_CHILDREN" } })]);
    assert.equal(a.dataScopes.crm, "DEPT_AND_CHILDREN");
  });

  it("没有该模块查看权限的角色不会放宽该模块的数据范围", () => {
    const a = mergeRoleAccess([role(["crm:view"], { scopes: { crm: "SELF" } }), role(["pms:view"], { scopes: { crm: "ALL" } })]);
    assert.equal(a.dataScopes.crm, "SELF");
  });

  it("未配置时使用模块默认档位（OA 默认仅本人，其他默认全部）", () => {
    const a = mergeRoleAccess([role(["crm:view", "oa:view"])]);
    assert.equal(a.dataScopes.crm, DEFAULT_DATA_SCOPES.crm);
    assert.equal(a.dataScopes.oa, "SELF");
  });

  it("旧版角色（permVersion=1）合并后按原语义工作", () => {
    const a = mergeRoleAccess([role(["crm:edit", "oa:view"], { permVersion: 1 })]);
    assert.ok(a.permissions.includes("crm:manage"));
    assert.ok(a.permissions.includes("webhook:use"));
    assert.ok(a.permissions.includes("ai:use"));
  });

  it("任一角色含 admin 即为超级管理员，数据范围全部", () => {
    const a = mergeRoleAccess([role(["crm:view"], { scopes: { crm: "SELF" } }), role(["admin"], { key: "admin", system: true })]);
    assert.equal(a.superAdmin, true);
    assert.deepEqual(a.permissions, ["admin"]);
    assert.deepEqual(a.dataScopes, ALL_DATA_SCOPES);
  });

  it("同一角色重复出现只计一次", () => {
    const r = role(["crm:view"]);
    assert.equal(mergeRoleAccess([r, r]).roles.length, 1);
  });
});

describe("数据范围工具函数", () => {
  it("widerScope 与 parseDataScopes 丢弃非法值", () => {
    assert.equal(widerScope("SELF", "DEPT"), "DEPT");
    assert.equal(widerScope("ALL", "DEPT"), "ALL");
    assert.deepEqual(parseDataScopes('{"crm":"SELF","oa":"NOPE","x":"ALL"}'), { crm: "SELF" });
    assert.deepEqual(parseDataScopes("not json"), {});
  });

  it("expandDepartmentIds 展开下级部门且对环形数据安全", () => {
    const depts = [
      { id: "a", parentId: null },
      { id: "b", parentId: "a" },
      { id: "c", parentId: "b" },
      { id: "d", parentId: null },
      { id: "x", parentId: "y" },
      { id: "y", parentId: "x" },
    ];
    assert.deepEqual(expandDepartmentIds(depts, "a").sort(), ["a", "b", "c"]);
    assert.deepEqual(expandDepartmentIds(depts, "a", false), ["a"]);
    assert.deepEqual(expandDepartmentIds(depts, "x").sort(), ["x", "y"]);
  });
});

describe("分级管理员防越权", () => {
  const sub: AdminActor = {
    id: "sub",
    permissions: normalizePermissions(["settings:members", "settings:roles", "crm:write"]),
    dataScopes: { ...ALL_DATA_SCOPES, crm: "DEPT" },
    superAdmin: false,
  };
  const superActor: AdminActor = { id: "root", permissions: ["admin"], dataScopes: ALL_DATA_SCOPES, superAdmin: true };
  const adminRole = role(["admin"], { key: "admin", system: true });

  it("分级管理员不能授予超级管理员角色（含 admin 权限的自定义角色也不行）", () => {
    assert.throws(() => assertRolesGrantable(sub, [adminRole]), { message: GRANT_SUPER_ADMIN_ERROR });
    assert.throws(() => assertRolesGrantable(sub, [role(["admin"], { permVersion: 1 })]), { message: GRANT_SUPER_ADMIN_ERROR });
    assert.doesNotThrow(() => assertRolesGrantable(superActor, [adminRole]));
  });

  it("分级管理员不能授予包含自己没有的后台权限的角色", () => {
    assert.throws(() => assertRolesGrantable(sub, [role(["settings:apps"])]), /后台权限/);
    assert.doesNotThrow(() => assertRolesGrantable(sub, [role(["settings:members", "crm:view"])]));
  });

  it("编辑角色：不能加入 admin 或自己没有的权限点", () => {
    assert.throws(() => assertRoleChangeAllowed(sub, null, { permissions: ["admin"], dataScopes: {} }), { message: GRANT_SUPER_ADMIN_ERROR });
    assert.throws(() => assertRoleChangeAllowed(sub, null, { permissions: ["crm:manage"], dataScopes: { crm: "SELF" } }), /没有的权限/);
    assert.doesNotThrow(() => assertRoleChangeAllowed(sub, null, { permissions: ["crm:write"], dataScopes: { crm: "SELF" } }));
  });

  it("编辑角色：保留已有的权限点不受限制（只校验新增）", () => {
    const before = { permissions: ["crm:manage"], dataScopes: { crm: "SELF" as const } };
    assert.doesNotThrow(() => assertRoleChangeAllowed(sub, before, { permissions: ["crm:manage", "crm:write"], dataScopes: { crm: "SELF" } }));
  });

  it("编辑角色：数据范围不能放宽到超出自己的档位，收紧总是允许", () => {
    assert.throws(
      () => assertRoleChangeAllowed(sub, { permissions: [], dataScopes: { crm: "SELF" } }, { permissions: [], dataScopes: { crm: "ALL" } }),
      /数据范围不能放宽/,
    );
    assert.doesNotThrow(() =>
      assertRoleChangeAllowed(sub, { permissions: [], dataScopes: { crm: "SELF" } }, { permissions: [], dataScopes: { crm: "DEPT" } }),
    );
    assert.doesNotThrow(() =>
      assertRoleChangeAllowed(sub, { permissions: [], dataScopes: { crm: "ALL" } }, { permissions: [], dataScopes: { crm: "SELF" } }),
    );
  });

  it("内置 admin 角色判定", () => {
    assert.ok(roleIsSuperAdmin(adminRole));
    assert.ok(!roleIsSuperAdmin(role(["settings:roles"])));
  });
});
