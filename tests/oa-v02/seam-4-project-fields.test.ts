// Seam 4 / T06：项目「客户」权限与 scope、「预算」共享解析规则、项目页内联编辑的静态验收。
// 客户列表在静态标记里看不到（关闭的弹层不 SSR），这里直接走查服务端组件返回的 React 元素树上的 customers prop。
import "../oa-5tasks/setup-db";
import { drainAfterTasks, renderPage, setSessionUser } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { ReactNode } from "react";
import ProjectsPage from "@/app/(app)/pms/page";
import ProjectPage from "@/app/(app)/pms/projects/[id]/page";
import { createProject, updateProject } from "@/app/(app)/pms/actions";
import { db } from "@/lib/db";
import { all, byAttr, loadModule, textOf, type El } from "../oa-5tasks/support";

type User = { id: string; name: string };
type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string; code?: string };
type BudgetModule = { parseBudget: (input: unknown) => { ok: true; value: number } | { ok: false; error: string } };

let ownerCrm: User;
let ownerNoCrm: User;
let member: User;
let viewer: User;
let outsider: User;
let ownCustomer: { id: string; name: string };
let foreignCustomer: { id: string; name: string };
let ownCustomer2: { id: string; name: string };
let projectId = "";
let nullProjectId = "";
let foreignProjectId = "";

const CRM_DENIED = "你没有 CRM 查看权限，不能关联客户";
const CRM_OFF = "「CRM 客户」应用已停用，不能修改关联客户";
const CUSTOMER_OUTSIDE = "客户不存在或不在你的数据范围内";
const MANAGE_DENIED = "只有项目负责人或项目管理员可以执行该操作";

async function makeRole(key: string, permissions: string[], dataScopes: Record<string, string>) {
  return db.role.create({ data: { key, name: key, permissions: JSON.stringify(permissions), permVersion: 2, dataScopes: JSON.stringify(dataScopes) } });
}
async function makeUser(key: string, roleId: string): Promise<User> {
  const row = await db.user.create({ data: { email: `${key}@s4.test`, name: key, passwordHash: "x", roleId } });
  return { id: row.id, name: row.name };
}

async function as<T>(user: User | null, fn: () => Promise<T>): Promise<T> {
  setSessionUser(user?.id ?? null);
  try {
    return await fn();
  } finally {
    setSessionUser(null);
    await drainAfterTasks();
  }
}

function createInput(ownerId: string, overrides: Record<string, unknown> = {}): Parameters<typeof createProject>[0] {
  return {
    name: `T06 项目 ${Math.random().toString(36).slice(2, 8)}`,
    description: "",
    icon: "🚀",
    color: "#2383e2",
    status: "PLANNING",
    ownerId,
    customerId: null,
    startDate: null,
    endDate: null,
    budget: 0,
    visibility: "PRIVATE",
    ...overrides,
  } as Parameters<typeof createProject>[0];
}

async function projectRow(id = projectId) {
  return db.project.findUniqueOrThrow({ where: { id }, select: { customerId: true, budget: true } });
}

function customersProps(node: unknown, found: { id: string; name: string }[][] = [], seen = new Set<object>()): { id: string; name: string }[][] {
  if (!node || typeof node !== "object") return found;
  if (Array.isArray(node)) {
    for (const child of node) customersProps(child, found, seen);
    return found;
  }
  if (seen.has(node)) return found;
  seen.add(node);
  const props = (node as { props?: unknown }).props;
  if (!props || typeof props !== "object") return found;
  const bag = props as Record<string, unknown>;
  if (Array.isArray(bag.customers)) found.push(bag.customers as { id: string; name: string }[]);
  for (const value of Object.values(bag)) {
    if (value && typeof value === "object") customersProps(value, found, seen);
  }
  return found;
}

async function projectsPageNode(user: User): Promise<ReactNode> {
  setSessionUser(user.id);
  try {
    return await ProjectsPage({ searchParams: Promise.resolve({}) } as never);
  } finally {
    setSessionUser(null);
  }
}

async function projectPageNode(user: User, id = projectId): Promise<ReactNode> {
  setSessionUser(user.id);
  try {
    return await ProjectPage({ params: Promise.resolve({ id }), searchParams: Promise.resolve({}) } as never);
  } finally {
    setSessionUser(null);
  }
}

function propControl(page: El, key: "customer" | "budget"): El {
  const controls = byAttr(page, `data-project-${key}`);
  assert.equal(controls.length, 1, `${key} 应只有一个控件`);
  return controls[0];
}

before(async () => {
  for (const key of ["pms", "crm"]) await db.appSetting.upsert({ where: { key }, create: { key, enabled: true }, update: { enabled: true } });
  const pms = ["pms:view", "pms:write", "pms:manage"];
  const crmOwnerRole = await makeRole("t06-crm-owner", [...pms, "crm:view"], { pms: "ALL", crm: "SELF" });
  const noCrmRole = await makeRole("t06-no-crm", pms, { pms: "ALL", crm: "SELF" });
  const memberRole = await makeRole("t06-member", ["pms:view", "crm:view"], { pms: "SELF", crm: "ALL" });
  ownerCrm = await makeUser("有CRM的项目负责人", crmOwnerRole.id);
  ownerNoCrm = await makeUser("无CRM的项目负责人", noCrmRole.id);
  member = await makeUser("普通项目成员", memberRole.id);
  viewer = await makeUser("只读项目成员", memberRole.id);
  outsider = await makeUser("项目外人", memberRole.id);

  ownCustomer = await db.customer.create({ data: { code: "CUS-T06-OWN", name: "星澜客户", ownerId: ownerCrm.id }, select: { id: true, name: true } });
  foreignCustomer = await db.customer.create({ data: { code: "CUS-T06-FOREIGN", name: "旁人客户", ownerId: outsider.id }, select: { id: true, name: true } });
  ownCustomer2 = await db.customer.create({ data: { code: "CUS-T06-OWN2", name: "星澜二客户", ownerId: ownerCrm.id }, select: { id: true, name: true } });
  const base = {
    code: "T06P",
    name: "T06 验收项目",
    ownerId: ownerCrm.id,
    customerId: ownCustomer.id,
    budget: 88,
    status: "ACTIVE" as const,
    members: {
      create: [
        { userId: ownerCrm.id, role: "owner" },
        { userId: member.id, role: "member" },
        { userId: viewer.id, role: "viewer" },
      ],
    },
  };
  projectId = (await db.project.create({ data: base })).id;
  nullProjectId = (await db.project.create({ data: { code: "T06N", name: "T06 内部项目", ownerId: ownerCrm.id, customerId: null, members: { create: [{ userId: ownerCrm.id, role: "owner" }] } } })).id;
  foreignProjectId = (await db.project.create({ data: { code: "T06F", name: "T06 越界客户项目", ownerId: ownerCrm.id, customerId: foreignCustomer.id, members: { create: [{ userId: ownerCrm.id, role: "owner" }] } } })).id;
});

after(async () => {
  await db.$disconnect();
});

describe("共享预算解析器", () => {
  it("货币符号、半角/全角千分位与空格接受；空值清除；非法形态逐条给出固定中文原因", async () => {
    const { parseBudget } = await loadModule<BudgetModule>("@/lib/pms/budget", ["parseBudget"]);
    for (const [input, value] of [
      [1234.5, 1234.5],
      [999999999999.99, 999999999999.99],
      ["1234.50", 1234.5],
      ["¥1,234.50", 1234.5],
      ["￥1，234.50", 1234.5],
      ["1 234.5", 1234.5],
      ["", 0],
      [null, 0],
      ["   ", 0],
    ] as const) assert.deepEqual(parseBudget(input), { ok: true, value });
    for (const [input, error] of [
      ["abc", "预算必须是数字"],
      ["0x10", "预算必须是数字"],
      ["1e5", "预算必须是数字"],
      [-1, "预算不能为负数"],
      ["-2", "预算不能为负数"],
      ["1.234", "预算最多保留两位小数"],
      [999999999999.991, "预算最多保留两位小数"],
      [1000000000000, "预算超出范围"],
    ] as const) assert.deepEqual(parseBudget(input), { ok: false, error });
  });
});

describe("客户关联的服务端权限矩阵", () => {
  it("有 crm:view 的负责人：范围内客户可建项目；范围外与不存在的客户是同一句拒绝；null 始终可以", async () => {
    const created = await as(ownerCrm, () => createProject(createInput(ownerCrm.id, { customerId: ownCustomer.id, budget: 1234.5 })));
    assert.equal(created.ok, true);
    if (created.ok) {
      const row = await db.project.findUniqueOrThrow({ where: { id: created.data.id }, select: { customerId: true, budget: true } });
      assert.deepEqual(row, { customerId: ownCustomer.id, budget: 1234.5 });
    }
    for (const customerId of [foreignCustomer.id, "missing-customer"]) {
      const rejected = await as(ownerCrm, () => createProject(createInput(ownerCrm.id, { customerId })));
      assert.deepEqual(rejected, { ok: false, error: CUSTOMER_OUTSIDE });
    }
    const beforeUpdate = await projectRow();
    const changed = await as(ownerCrm, () => updateProject(projectId, { customerId: ownCustomer2.id }));
    assert.equal(changed.ok, true, "范围内客户也应能改到项目上");
    assert.equal((await projectRow()).customerId, ownCustomer2.id);
    await db.project.update({ where: { id: projectId }, data: { customerId: ownCustomer.id } });
    for (const customerId of [foreignCustomer.id, "missing-customer"]) {
      const rejected = await as(ownerCrm, () => updateProject(projectId, { customerId }));
      assert.deepEqual(rejected, { ok: false, error: CUSTOMER_OUTSIDE });
      assert.deepEqual(await projectRow(), beforeUpdate, "范围外客户更新不能写入");
    }
    const internal = await as(ownerCrm, () => createProject(createInput(ownerCrm.id, { customerId: null })));
    assert.equal(internal.ok, true);
  });

  it("没有 crm:view：新建带客户、把客户改掉、清空客户都拒绝；null 新建与「未变的 customerId」始终接受", async () => {
    const beforeRows = await projectRow();
    const createRejected = await as(ownerNoCrm, () => createProject(createInput(ownerNoCrm.id, { customerId: ownCustomer.id })));
    assert.deepEqual(createRejected, { ok: false, error: CRM_DENIED });
    const createInternal = await as(ownerNoCrm, () => createProject(createInput(ownerNoCrm.id, { customerId: null })));
    assert.equal(createInternal.ok, true);

    for (const customerId of [foreignCustomer.id, null] as const) {
      const rejected = await as(ownerNoCrm, () => updateProject(projectId, { customerId }));
      assert.deepEqual(rejected, { ok: false, error: CRM_DENIED });
      assert.deepEqual(await projectRow(), beforeRows, "拒绝后不能写入");
    }
    const unchanged = await as(ownerNoCrm, () => updateProject(projectId, { customerId: ownCustomer.id, name: "T06 验收项目（未变客户）" }));
    assert.equal(unchanged.ok, true);
    const unchangedNull = await as(ownerNoCrm, () => updateProject(nullProjectId, { customerId: null, name: "T06 内部项目（未变客户）" }));
    assert.equal(unchangedNull.ok, true);
    const unchangedForeign = await as(ownerNoCrm, () => updateProject(foreignProjectId, { customerId: foreignCustomer.id, name: "T06 越界客户项目（未变客户）" }));
    assert.equal(unchangedForeign.ok, true, "未变的 customerId 即使不在自己的 CRM 范围也必须接受");
  });

  it("CRM 应用停用：新建与修改客户都使用应用停用文案，且不写入", async () => {
    await db.appSetting.upsert({ where: { key: "crm" }, create: { key: "crm", enabled: false }, update: { enabled: false } });
    try {
      const beforeRows = await projectRow();
      const created = await as(ownerCrm, () => createProject(createInput(ownerCrm.id, { customerId: ownCustomer.id })));
      assert.deepEqual(created, { ok: false, error: CRM_OFF });
      const updated = await as(ownerCrm, () => updateProject(projectId, { customerId: null }));
      assert.deepEqual(updated, { ok: false, error: CRM_OFF });
      assert.deepEqual(await projectRow(), beforeRows);
    } finally {
      await db.appSetting.update({ where: { key: "crm" }, data: { enabled: true } });
    }
  });

  it("普通成员、只读成员与项目外人先被既有的项目管理权拦住，不进入 CRM 校验", async () => {
    for (const user of [member, viewer, outsider]) {
      const result = await as(user, () => updateProject(projectId, { customerId: null }));
      assert.deepEqual(result, { ok: false, error: MANAGE_DENIED }, user.name);
    }
  });
});

describe("预算服务端写入", () => {
  it("接受的数字、字符串、货币符号、千分位和空值都落成同一个数值语义", async () => {
    const parsedBudget = await as(ownerCrm, () => createProject(createInput(ownerCrm.id, { budget: "¥1,234.50" })));
    assert.equal(parsedBudget.ok, true, "createProject 也应走共享预算解析");
    if (parsedBudget.ok) assert.equal((await db.project.findUniqueOrThrow({ where: { id: parsedBudget.data.id }, select: { budget: true } })).budget, 1234.5);
    for (const [input, value] of [
      [1234.5, 1234.5],
      [999999999999.99, 999999999999.99],
      ["1234.50", 1234.5],
      ["¥1,234.50", 1234.5],
      ["￥1，234.50", 1234.5],
      ["1 234.5", 1234.5],
      ["", 0],
      [null, 0],
      ["   ", 0],
    ] as const) {
      const result = await as(ownerCrm, () => updateProject(projectId, { budget: input as never }));
      assert.equal(result.ok, true, JSON.stringify(input));
      assert.equal((await projectRow()).budget, value, JSON.stringify(input));
    }
  });

  it("拒绝非数字、十六进制、指数、负数、三位小数与超范围值；每一次拒绝都保持数据库原值", async () => {
    for (const [input, error] of [
      ["abc", "预算必须是数字"],
      ["0x10", "预算必须是数字"],
      ["1e5", "预算必须是数字"],
      [-1, "预算不能为负数"],
      ["-2", "预算不能为负数"],
      ["1.234", "预算最多保留两位小数"],
      [999999999999.991, "预算最多保留两位小数"],
      [1000000000000, "预算超出范围"],
    ] as const) {
      await db.project.update({ where: { id: projectId }, data: { budget: 88 } });
      const result: ActionResult<void> = await as(ownerCrm, () => updateProject(projectId, { budget: input as never }));
      assert.deepEqual(result, { ok: false, error });
      assert.equal((await projectRow()).budget, 88, JSON.stringify(input));
    }
  });
});

describe("项目页客户与预算控件", () => {
  const openProject = (user: User, id = projectId) => renderPage(user.id, ProjectPage, { pathname: `/pms/projects/${id}`, params: { id } });

  it("有管理权且有客户权限的人看到编辑控件；客户链接是独立的「打开客户」图标，预算是编辑控件", async () => {
    const page = await openProject(ownerCrm);
    const customer = propControl(page, "customer");
    assert.equal(customer.attrs["data-project-customer"], "edit");
    const open = all(customer, (e) => e.attrs["aria-label"] === "打开客户")[0];
    assert.equal(open?.attrs.href, `/crm/customers/${ownCustomer.id}`);
    assert.ok(textOf(customer).includes(ownCustomer.name));
    assert.equal(propControl(page, "budget").attrs["data-project-budget"], "edit");

    const emptyPage = await openProject(ownerCrm, nullProjectId);
    assert.ok(textOf(propControl(emptyPage, "budget")).includes("未设置"), "0 / 清空后的预算应显示为未设置");
  });

  it("普通项目成员只读；有客户范围时客户名本身是链接，没有 CRM 权限时是纯文本", async () => {
    const memberPage = await openProject(member);
    const memberCustomer = propControl(memberPage, "customer");
    assert.equal(memberCustomer.attrs["data-project-customer"], "readonly");
    const customerLink = all(memberCustomer, (e) => e.tag === "a" && textOf(e).includes(ownCustomer.name))[0];
    assert.equal(customerLink?.attrs.href, `/crm/customers/${ownCustomer.id}`);
    assert.equal(propControl(memberPage, "budget").attrs["data-project-budget"], "readonly");

    const noCrmPage = await openProject(ownerNoCrm);
    const noCrmCustomer = propControl(noCrmPage, "customer");
    assert.equal(noCrmCustomer.attrs["data-project-customer"], "readonly");
    assert.ok(textOf(noCrmCustomer).includes(ownCustomer.name));
    assert.equal(all(noCrmCustomer, (e) => e.tag === "a").length, 0, "无 CRM 权限不应给客户链接");
    assert.equal(propControl(noCrmPage, "budget").attrs["data-project-budget"], "edit");
  });

  it("客户不在查看者范围：即使能管理项目，也只能看纯文本，没有打开链接", async () => {
    const page = await openProject(ownerCrm, foreignProjectId);
    const customer = propControl(page, "customer");
    assert.equal(customer.attrs["data-project-customer"], "edit");
    assert.ok(textOf(customer).includes(foreignCustomer.name));
    assert.equal(all(customer, (e) => e.tag === "a" && e.attrs.href === `/crm/customers/${foreignCustomer.id}`).length, 0);
  });

  it("没有客户权限时，/pms 与项目页都不会把可选客户列表发给客户端；有权限时也只发数据范围内的客户", async () => {
    for (const makeNode of [projectsPageNode, projectPageNode] as const) {
      const allowed = customersProps(await makeNode(ownerCrm));
      assert.ok(allowed.length > 0, "页面应继续给有权限的人传客户列表");
      const flattened = allowed.flat();
      assert.ok(flattened.some((c) => c.id === ownCustomer.id), "范围内客户应存在");
      assert.ok(!flattened.some((c) => c.id === foreignCustomer.id), "范围外客户不能下发");
      const denied = customersProps(await makeNode(ownerNoCrm));
      assert.ok(denied.every((list) => list.length === 0), "无 crm:view 时 customers prop 必须为空或省略");
    }
  });

  it("无客户项目的静态 HTML 不出现范围外客户名（防止选项列表泄漏）", async () => {
    const page = await openProject(ownerNoCrm, nullProjectId);
    assert.ok(!textOf(page).includes(foreignCustomer.name));
  });
});
