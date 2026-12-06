// W1~W5 合流后的跨模块接缝：
// 接缝 D：W4 交付物 ↔ W5 实体行源——不导入 service / sources/entity、不手工登记，直接对 pms.task 提交版本；任务行带最新版摘要（第N版），删除任务清除交付物
// 接缝 A：W2 table-client ↔ W5 /api/base/[app]/[table]/** 真实路由（只替换登录态）：表结构、查询、行读写、rows/bulk、视图、字段、scope 默认值
// 交付物检索按独立任务行级 ACL 命中最新一版，对无关成员与超级管理员零泄露
// 接缝 B：W2 引擎桥 ↔ W1 core（多选成员、@me、自动编号、查找引用、系统字段锁）；接缝 C：W2 BaseCell ↔ W3 DocLinkCell / TextWithDocLinks、W4 DeliverableCell
import "./setup-db";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

process.env.ATTACHMENT_DIR = mkdtempSync(path.join(tmpdir(), "oa-base-seam-"));

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ALL_DATA_SCOPES, DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import { checkSystemFieldLocks, validatePropertyValue } from "@/lib/base/core/fields";
import { normalizeLinkInput } from "@/lib/base/core/doc-link";
import type { DeliverableSummary, FieldDefinition, RowDTO, ViewDefinition } from "@/lib/base/core/types";
import { deliverableFilePath, listDeliverableVersions, submitDeliverableVersion } from "@/lib/base/server/deliverables";
import { searchDeliverables } from "@/lib/base/server/deliverable-search";
import type { BaseUser } from "@/lib/base/server/source";
import { getTableTemplate } from "@/lib/base/templates";
import * as pms from "@/lib/pms/service";
import { BaseCell } from "@/components/base/cells/base-cell";
import { deliverableHistoryLabel } from "@/components/base/deliverable-panel";
import { createBaseTableClient, TableClientError, type WorkspaceClient } from "@/components/base/lib/table-client";
import { aggregateFieldColumn, evaluateRows, fieldCellValue, fieldLookupTexts, groupRowsBy } from "@/components/base/lib/engine-bridge";

const TASK = { tableKind: "base" as const, tableRef: "pms.task" };
const ORIGIN = "https://oa.example.com";
const ids: Record<string, string> = {};
const md = (text: string) => new TextEncoder().encode(text);
const user = (key: string, permissions: string[], dataScopes = DEFAULT_DATA_SCOPES): BaseUser => ({ id: ids[key], name: key, departmentId: null, dataScopes, permissions });
const alice = () => user("alice", ["pms:view", "ai:use"]);
const bob = () => user("bob", ["pms:view", "ai:use"]);
const carol = () => user("carol", ["pms:view", "ai:use"]);
const mgr = () => user("mgr", ["pms:view", "pms:manage", "ai:use"], ALL_DATA_SCOPES);
const admin = () => user("admin", ["admin"], ALL_DATA_SCOPES);
const submit = (u: BaseUser, rowId: string, name: string, text: string, note?: string) =>
  submitDeliverableVersion({ client: db, user: u, ...TASK, rowId, fieldId: "sys_deliverable", file: { name, bytes: md(text) }, note });

/** 实体行源模块是否已被加载（证明是解析时按需加载，而不是测试或交付物模块提前导入） */
const entityModuleLoaded = () => Object.keys(require.cache).some((file) => /[\\/]base[\\/]server[\\/]sources[\\/]entity\.ts$/.test(file));

// ── 真实路由：只把登录态（getCurrentUser）换成当前测试用户，guardBaseApi → service → 行源照常执行 ──
let routeUser: BaseUser | null = null;
const dalFile = require.resolve("@/lib/auth/dal");
require.cache[dalFile] = { id: dalFile, filename: dalFile, loaded: true, exports: { getCurrentUser: async () => routeUser } } as NodeJS.Module;

type RouteHandler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
type RouteModule = Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE", RouteHandler>>;

async function loadBaseRoutes() {
  const mods = await Promise.all([
    import("@/app/api/base/[app]/[table]/route"),
    import("@/app/api/base/[app]/[table]/query/route"),
    import("@/app/api/base/[app]/[table]/rows/route"),
    import("@/app/api/base/[app]/[table]/rows/bulk/route"),
    import("@/app/api/base/[app]/[table]/rows/[rowId]/route"),
    import("@/app/api/base/[app]/[table]/views/route"),
    import("@/app/api/base/[app]/[table]/fields/route"),
    import("@/app/api/base/[app]/[table]/relation-targets/route"),
  ]);
  const [table, query, rows, bulk, row, views, fields, targets] = mods as unknown as RouteModule[];
  return { table, query, rows, bulk, row, views, fields, targets };
}

/** table-client 用的 fetch：按 Next 的路由规则（静态段优先于 [rowId]）把请求分发给真实的路由处理函数 */
function routeFetch(routes: Awaited<ReturnType<typeof loadBaseRoutes>>): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://oa.test");
    const method = (init?.method ?? "GET").toUpperCase() as keyof RouteModule;
    const m = /^\/api\/base\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
    if (!m) throw new Error(`未知接口 ${url.pathname}`);
    const [, app, table, rest = ""] = m;
    const params: Record<string, string> = { app, table };
    let mod: RouteModule | undefined;
    if (rest === "") mod = routes.table;
    else if (rest === "query") mod = routes.query;
    else if (rest === "rows") mod = routes.rows;
    else if (rest === "rows/bulk") mod = routes.bulk;
    else if (/^rows\/[^/]+$/.test(rest)) {
      mod = routes.row;
      params.rowId = rest.slice("rows/".length);
    } else if (rest === "views") mod = routes.views;
    else if (rest === "fields") mod = routes.fields;
    else if (rest === "relation-targets") mod = routes.targets;
    const handler = mod?.[method];
    if (!handler) return new Response(JSON.stringify({ error: `${method} ${url.pathname} 不存在` }), { status: 405 });
    return handler(new Request(url, { method, headers: init?.headers, body: init?.body }), { params: Promise.resolve(params) });
  }) as typeof fetch;
}

const realFetch = globalThis.fetch;
let task1 = "";

before(async () => {
  // 实时推送打到假的 realtime 服务
  globalThis.fetch = (async () => new Response("{}")) as typeof fetch;
  const member = await db.role.create({ data: { key: "seam-member", name: "成员", permissions: JSON.stringify(["pms:view", "ai:use"]), permVersion: 2 } });
  const manager = await db.role.create({ data: { key: "seam-mgr", name: "项目管理员", permissions: JSON.stringify(["pms:view", "pms:manage", "ai:use"]), permVersion: 2 } });
  const superRole = await db.role.create({ data: { key: "admin", name: "超级管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  for (const key of ["alice", "bob", "carol"]) ids[key] = (await db.user.create({ data: { email: `${key}@seam.test`, name: key, passwordHash: "x", roleId: member.id } })).id;
  ids.mgr = (await db.user.create({ data: { email: "mgr@seam.test", name: "mgr", passwordHash: "x", roleId: manager.id } })).id;
  ids.admin = (await db.user.create({ data: { email: "admin@seam.test", name: "admin", passwordHash: "x", roleId: superRole.id } })).id;
});

after(async () => {
  globalThis.fetch = realFetch;
  await db.$disconnect();
  rmSync(process.env.ATTACHMENT_DIR!, { recursive: true, force: true });
});

describe("接缝 D：实体行源自动注册，交付物直接作用于 pms.task", () => {
  it("未导入 service / sources/entity、未手工登记行源或内置应用：对独立任务提交第一版、第二版", async () => {
    assert.equal(entityModuleLoaded(), false, "测试与交付物模块都不应提前加载实体行源");
    assert.equal(await db.baseTable.count(), 0, "内置应用尚未登记");
    const t = await pms.createTask(db, alice(), null, { title: "独立任务（交付物）", collaboratorIds: [ids.bob] });
    task1 = t.id;

    const v1 = await submit(alice(), task1, "合流方案.md", "SEAMKEY 初稿 OLDSEAM 只在第一版", "初稿");
    assert.equal(v1.version.versionLabel, "第一版");
    assert.equal(entityModuleLoaded(), true, "解析到 entity:pms.task 时按需加载了实体行源");
    assert.ok(await db.baseTable.count({ where: { key: "task", app: { key: "pms" } } }), "内置应用按需幂等建档");

    const v2 = await submit(alice(), task1, "合流方案-终稿.md", "SEAMKEY 终稿", "终稿");
    assert.equal(v2.version.versionLabel, "第二版");
    assert.equal(v2.summary.version, 2);
    assert.equal(v2.summary.totalVersions, 2);

    // 协作人可以提交下一版；无关成员按「不存在」处理
    const listed = await listDeliverableVersions({ client: db, user: bob(), ...TASK, rowId: task1, fieldId: "sys_deliverable" });
    assert.deepEqual(listed.versions.map((v) => v.versionLabel), ["第二版", "第一版"]);
    assert.equal(listed.canEdit, true);
    assert.equal(listed.nextVersionLabel, "第三版");
    await assert.rejects(listDeliverableVersions({ client: db, user: carol(), ...TASK, rowId: task1, fieldId: "sys_deliverable" }), (e: { status?: number }) => e.status === 404);
    await assert.rejects(submit(admin(), task1, "越权.md", "SEAMKEY"), (e: { status?: number }) => e.status === 404, "独立任务对超级管理员同样不可见");
  });
});

describe("接缝 A：table-client ↔ /api/base/pms/task 真实路由", () => {
  let routes: Awaited<ReturnType<typeof loadBaseRoutes>>;
  let client: WorkspaceClient;
  let task2 = "";

  before(async () => {
    routes = await loadBaseRoutes();
    client = createBaseTableClient("pms", "task", {}, { fetch: routeFetch(routes) });
  });

  const as = <T>(u: BaseUser, fn: () => Promise<T>) => {
    routeUser = u;
    return fn();
  };

  it("GET 表结构：系统字段含交付物列，预置视图带 preset，返回 currentUserId；未登录 401", async () => {
    const payload = await as(alice(), () => client.load());
    const deliverable = payload.table.fields.find((f) => f.id === "sys_deliverable");
    assert.equal(deliverable?.type, "deliverable");
    assert.equal(deliverable?.system?.lock, "schema");
    assert.equal(payload.currentUserId, ids.alice);
    assert.ok(payload.views.length >= 7);
    assert.ok(payload.views.every((v) => v.preset === v.id.startsWith("preset_")));
    await assert.rejects(
      as(null as unknown as BaseUser, () => client.load()),
      (e: unknown) => e instanceof TableClientError && e.status === 401,
    );
  });

  it("POST /rows 创建独立任务（TSK-*），提交两版后查询行列表直接带最新「第二版」摘要，BaseCell 交付物单元格据此渲染", async () => {
    const created = await as(alice(), () => client.createRow({ title: "合流接缝任务", properties: { sys_priority: "HIGH" } }));
    task2 = created.id;
    assert.match(String(created.code), /^TSK-\d+$/);
    assert.equal(created.properties.sys_code, created.code);
    assert.deepEqual(created.relations?.sys_project?.items, []);
    assert.equal(created.deliverables?.sys_deliverable, null);
    assert.deepEqual(created.perms, { canEdit: true, canDelete: true });

    await submit(alice(), task2, "接缝方案.md", "SEAMKEY 接缝初稿");
    await submit(alice(), task2, "接缝方案-终稿.md", "SEAMKEY 接缝终稿");

    const page = await as(alice(), () => client.query({ filters: [{ propertyId: "sys_title", operator: "contains", value: "合流接缝" }], limit: 50 }));
    assert.equal(page.total, 1);
    const row = page.rows[0];
    const summary = row.deliverables?.sys_deliverable as DeliverableSummary;
    assert.equal(summary.version, 2);
    assert.equal(summary.versionLabel, "第二版");
    assert.equal(summary.fileName, "接缝方案-终稿.md");
    assert.equal(summary.totalVersions, 2);

    // 交付物列的「不为空 / 为空」筛选（内存评估时按最新版本判断，返回的行里不带评估用的值）
    const withFile = await as(alice(), () => client.query({ filters: [{ propertyId: "sys_deliverable", operator: "is_not_empty" }] }));
    assert.deepEqual(new Set(withFile.rows.map((r) => r.id)), new Set([task1, task2]));
    assert.ok(withFile.rows.every((r) => r.properties.sys_deliverable === undefined));
    assert.equal((await as(alice(), () => client.query({ filters: [{ propertyId: "sys_deliverable", operator: "is_empty" }] }))).total, 0);

    // rows/bulk get：单行回读（交付物面板提交后 onRowChanged 走这里）
    const [fresh] = await as(alice(), () => client.getRows([task1]));
    assert.equal(fresh.deliverables?.sys_deliverable?.versionLabel, "第二版");
    assert.equal(fresh.deliverables?.sys_deliverable?.fileName, "合流方案-终稿.md");
    assert.deepEqual(await as(carol(), () => client.getRows([task1, task2])), [], "行级 ACL：无关成员读不到");

    const payload = await as(alice(), () => client.load());
    const field = payload.table.fields.find((f) => f.id === "sys_deliverable")!;
    const html = renderToStaticMarkup(
      createElement(BaseCell, { row, def: field, table: client.table, members: payload.members, relatedDatabases: payload.relatedTables, canWrite: true, onUpdateProperty: () => {}, onUpdateRelation: () => {} }),
    );
    assert.match(html, /接缝方案-终稿\.md/);
    assert.match(html, /第二版/);
    // 表格底部统计：交付物列的「已填写 / 未填写」按行上的最新版本摘要计数
    const empty = { ...row, id: "blank", deliverables: { sys_deliverable: null } };
    assert.equal(aggregateFieldColumn([row, empty], field, "count_values"), 1);
    assert.equal(aggregateFieldColumn([row, empty], field, "count_empty"), 1);
  });

  it("空标题建行用占位名；固定 scope 作为新行默认值（parentId → 父任务关联）；PATCH 单行", async () => {
    const blank = await as(alice(), () => client.createRow({ title: "", properties: {} }));
    assert.equal(blank.title, "未命名任务");
    const sub = createBaseTableClient("pms", "task", { parentId: task2 }, { fetch: routeFetch(routes) });
    const child = await as(alice(), () => sub.createRow({ title: "接缝子任务" }));
    assert.deepEqual(child.relations?.sys_parent?.items.map((i) => i.id), [task2]);
    const scoped = await as(alice(), () => sub.query({}));
    assert.deepEqual(scoped.rows.map((r) => r.id), [child.id], "查询同样按固定 scope 过滤");
    const renamed = await as(alice(), () => client.updateRow(blank.id, { title: "补上标题" }));
    assert.equal(renamed.title, "补上标题");
  });

  it("视图：新建个人视图（POST，服务端分配 id）→ 修改（PUT）→ 删除（DELETE ?id=）；预置视图不可覆盖", async () => {
    const draft: ViewDefinition = { id: "view_local", name: "我的高优", type: "table", scope: "personal", ownerId: ids.alice, filters: [{ propertyId: "sys_priority", operator: "equals", value: "HIGH" }], sorts: [], hiddenPropertyIds: [], propertyOrder: [], widths: {} };
    const created = await as(alice(), () => client.saveView(draft, "personal"));
    assert.notEqual(created.id, "view_local");
    assert.equal(created.ownerId, ids.alice);
    assert.equal(created.preset, false);
    const renamed = await as(alice(), () => client.saveView({ ...created, name: "我的高优（改）" }));
    assert.equal(renamed.id, created.id);
    assert.equal(renamed.name, "我的高优（改）");
    const views = (await as(alice(), () => client.load())).views;
    assert.equal(views.filter((v) => v.id === created.id).length, 1, "修改不会另建一份");
    assert.ok(!(await as(bob(), () => client.load())).views.some((v) => v.id === created.id), "个人视图只对本人下发");
    await assert.rejects(
      as(mgr(), () => client.saveView(views.find((v) => v.id === "preset_mine")!, "shared")),
      (e: unknown) => e instanceof TableClientError && e.status === 403,
    );
    await as(alice(), () => client.removeView(created.id));
    assert.ok(!(await as(alice(), () => client.load())).views.some((v) => v.id === created.id));
  });

  it("字段：PATCH /fields 带 revision 新增扩展列，deletedAt 软删除 / 恢复；版本冲突 409", async () => {
    const mgrClient = createBaseTableClient("pms", "task", {}, { fetch: routeFetch(routes) });
    const loaded = await as(mgr(), () => mgrClient.load());
    const added = await as(mgr(), () => mgrClient.saveFields([...loaded.table.fields, { id: "c_note", name: "备注", type: "text" }]));
    assert.equal(added.revision, loaded.table.revision + 1);
    assert.ok(added.fields.some((f) => f.id === "c_note" && !f.deletedAt));
    const trashed = await as(mgr(), () => mgrClient.saveFields(added.fields.map((f) => (f.id === "c_note" ? { ...f, deletedAt: new Date().toISOString() } : f))));
    assert.ok(trashed.fields.find((f) => f.id === "c_note")?.deletedAt, "带 deletedAt 的扩展列保持软删除");
    const restored = await as(mgr(), () => mgrClient.saveFields(trashed.fields.map((f) => (f.id === "c_note" ? { ...f, deletedAt: null } : f))));
    assert.equal(restored.fields.find((f) => f.id === "c_note")?.deletedAt, undefined, "deletedAt 为空即恢复");
    // 另一个客户端仍持有旧版本号
    await assert.rejects(
      as(mgr(), () => client.saveFields(loaded.table.fields)),
      (e: unknown) => e instanceof TableClientError && e.status === 409 && e.code === "REVISION_CONFLICT",
    );
  });

  it("交付物检索：按独立任务行级 ACL 只命中最新一版，对无关成员与超级管理员隐藏", async () => {
    const hitsOf = async (u: BaseUser, q: string) => (await searchDeliverables(db, u, q, { semantic: false })).hits;
    const forAlice = await hitsOf(alice(), "SEAMKEY");
    assert.deepEqual(new Set(forAlice.map((h) => h.rowId)), new Set([task1, task2]));
    for (const h of forAlice) {
      assert.equal(h.version, 2);
      assert.equal(h.versionLabel, "第二版");
      assert.equal(h.isLatest, true);
      assert.equal(h.href, `/pms/tasks/${h.rowId}?deliverable=${h.versionId}`);
    }
    assert.deepEqual((await hitsOf(bob(), "SEAMKEY")).map((h) => [h.rowId, h.versionLabel]), [[task1, "第二版"]], "协作人只看到自己参与的任务");
    assert.deepEqual(await hitsOf(carol(), "SEAMKEY"), []);
    assert.deepEqual(await hitsOf(admin(), "SEAMKEY"), [], "独立任务不对超级管理员放宽");
    const old = await hitsOf(bob(), "OLDSEAM");
    assert.deepEqual(old.map((h) => [h.rowId, h.subtitle]), [[task1, "第一版（历史版本）"]]);
    assert.deepEqual(await hitsOf(admin(), "OLDSEAM"), []);
  });

  it("rows/bulk delete 删除任务：连同子任务一起清除交付物版本与文件，检索不再命中", async () => {
    const versions = await db.baseDeliverableVersion.findMany({ where: { ...TASK, rowId: task2 }, select: { id: true } });
    assert.equal(versions.length, 2);
    assert.ok(versions.every((v) => existsSync(deliverableFilePath(v.id))));
    await assert.rejects(as(bob(), () => client.removeRows([task1])), (e: unknown) => e instanceof TableClientError && e.status === 403, "协作人不能删除独立任务");
    assert.deepEqual(await as(bob(), () => client.removeRows([task2])), [], "看不到的任务按不存在处理");
    assert.deepEqual(await as(alice(), () => client.removeRows([task2])), [task2]);
    assert.equal(await db.task.count({ where: { OR: [{ id: task2 }, { parentId: task2 }] } }), 0, "子任务随父任务删除");
    assert.equal(await db.baseDeliverableVersion.count({ where: { ...TASK, rowId: task2 } }), 0);
    assert.ok(versions.every((v) => !existsSync(deliverableFilePath(v.id))), "磁盘文件一并清除");
    const hits = (await searchDeliverables(db, alice(), "SEAMKEY", { semantic: false })).hits;
    assert.deepEqual(hits.map((h) => h.rowId), [task1]);
  });
});

describe("接缝 B：引擎桥 × core（客户端模式求值）", () => {
  const fields: FieldDefinition[] = [
    { id: "t", name: "标题", type: "title" },
    { id: "owners", name: "负责人", type: "person", person: { multiple: true } },
    { id: "code", name: "编号", type: "autonumber" },
    { id: "lk", name: "引用", type: "lookup", lookup: { relationPropertyId: "rel", targetPropertyId: "done" } },
  ];
  const mk = (id: string, extra: Partial<RowDTO>): RowDTO => ({ id, title: id, icon: null, cover: null, sortOrder: 0, properties: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", relations: {}, computed: {}, ...extra });
  const rows = [
    mk("r1", { properties: { owners: ["u1", "u2"], code: "TSK-10" }, lookups: { lk: { type: "checkbox", values: [true] } } }),
    mk("r2", { properties: { owners: ["u2"], code: "TSK-2" }, lookups: { lk: { type: "number", values: [3, 4] } } }),
    mk("r3", { code: "TSK-1" }),
  ];
  const view = (extra: Partial<ViewDefinition>): ViewDefinition => ({ id: "v", name: "v", type: "table", filters: [], sorts: [], hiddenPropertyIds: [], propertyOrder: [], widths: {}, ...extra });
  const idsOf = (list: RowDTO[]) => list.map((r) => r.id);

  it("多选成员 + @me：按当前查看者动态解析；查看者未知时「包含」不命中、「不包含」视为满足", () => {
    const me = view({ filters: [{ propertyId: "owners", operator: "contains", value: "@me" }] });
    assert.deepEqual(idsOf(evaluateRows(rows, fields, me, { userId: "u1" })), ["r1"]);
    assert.deepEqual(idsOf(evaluateRows(rows, fields, me, { userId: "u2" })), ["r1", "r2"]);
    assert.deepEqual(idsOf(evaluateRows(rows, fields, me, { userId: null })), []);
    const notMe = view({ filters: [{ propertyId: "owners", operator: "not_contains", value: "@me" }] });
    assert.deepEqual(idsOf(evaluateRows(rows, fields, notMe, { userId: null })), ["r1", "r2", "r3"]);
    const members = [{ id: "u1", name: "张三" }, { id: "u2", name: "李四" }] as never;
    const groups = groupRowsBy(rows, fields[1], members);
    assert.deepEqual(groups.map((g) => [g.key, idsOf(g.rows)]), [["u1", ["r1"]], ["u2", ["r1", "r2"]], [null, ["r3"]]]);
    assert.equal(aggregateFieldColumn(rows, fields[1], "count_values"), 2);
  });

  it("自动编号按数字排序且缺属性值时回落到行编号；查找引用读取 core 计算的 row.lookups", () => {
    const sorted = evaluateRows(rows, fields, view({ sorts: [{ propertyId: "code", direction: "asc" }] }));
    assert.deepEqual(idsOf(sorted), ["r2", "r1", "r3"], "TSK-2 排在 TSK-10 前；没有属性值的排最后");
    assert.equal(fieldCellValue(rows[2], fields[2]), "TSK-1");
    assert.equal(fieldCellValue(rows[0], fields[3]), true);
    assert.deepEqual(fieldLookupTexts(rows[0], fields[3]), ["是"]);
    assert.deepEqual(fieldLookupTexts(rows[1], fields[3]), ["3", "4"]);
    assert.deepEqual(fieldLookupTexts(rows[2], fields[3]), []);
  });

  it("系统字段保护锁：用 W5 任务模板的系统字段校验（full 不能改名，schema 可改名，都不能删除）", () => {
    const taskFields = getTableTemplate("pms.task")!.fields;
    const rename = (id: string, name: string) => taskFields.map((f) => (f.id === id ? { ...f, name } : f));
    assert.match(checkSystemFieldLocks(taskFields, rename("sys_status", "阶段")) ?? "", /不能重命名/);
    assert.equal(checkSystemFieldLocks(taskFields, rename("sys_assignee", "执行人")), null);
    const trashed = taskFields.map((f) => (f.id === "sys_deliverable" ? { ...f, deletedAt: "2026-01-01T00:00:00.000Z" } : f));
    assert.match(checkSystemFieldLocks(taskFields, trashed) ?? "", /不能删除/);
  });
});

describe("接缝 C：BaseCell 委托 DocLinkCell / TextWithDocLinks / DeliverableCell", () => {
  const table = { tableKind: "doc" as const, tableRef: "db1" };
  const row = (properties: RowDTO["properties"], extra: Partial<RowDTO> = {}): RowDTO => ({ id: "r1", title: "行", icon: null, cover: null, sortOrder: 0, properties, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", relations: {}, computed: {}, ...extra });
  const render = (def: FieldDefinition, r: RowDTO, canWrite: boolean) =>
    renderToStaticMarkup(createElement(BaseCell, { row: r, def, table, members: [], relatedDatabases: {}, canWrite, onUpdateProperty: () => {}, onUpdateRelation: () => {} }));
  const link: FieldDefinition = { id: "link", name: "链接", type: "url" };
  const text: FieldDefinition = { id: "txt", name: "说明", type: "text" };
  const file: FieldDefinition = { id: "file", name: "交付物", type: "deliverable" };

  it("链接列：站内文档渲染成智能胶囊；可编辑的空单元格给出选择器入口而不是旧的内联输入框", () => {
    const chip = render(link, row({ link: "/docs/abc" }), false);
    assert.match(chip, /data-doc-chip=/);
    assert.match(chip, /href="\/docs\/abc"/);
    const external = render(link, row({ link: "https://example.com/a" }), false);
    assert.match(external, /target="_blank"/);
    const empty = render(link, row({}), true);
    assert.match(empty, /添加文档或链接/);
    assert.doesNotMatch(empty, /<input/);
    assert.match(render(link, row({}), false), /—/);
  });

  it("文本列只读态：含 /docs/<id> 时渲染文档胶囊，其余文字原样保留", () => {
    const html = render(text, row({ txt: "参考 /docs/abc 的方案" }), true);
    assert.match(html, /data-doc-chip=/);
    assert.match(html, /参考/);
    assert.match(html, /的方案/);
    const plain = render(text, row({ txt: "普通文本" }), false);
    assert.match(plain, /普通文本/);
    assert.doesNotMatch(plain, /data-doc-chip/);
  });

  it("交付物列：空值可编辑时直接给出「提交交付物」，只读为 —；有值时渲染文件名与中文版本号", () => {
    assert.match(render(file, row({}), true), /提交交付物/);
    assert.match(render(file, row({}), false), /—/);
    const summary: DeliverableSummary = { latestVersionId: "dv3", version: 3, versionLabel: "第三版", fileName: "方案.pdf", ext: "pdf", family: "pdf", mediaType: "application/pdf", size: 1, note: null, createdById: "u1", createdAt: "2026-01-02T00:00:00.000Z", totalVersions: 3 };
    const html = render(file, row({}, { deliverables: { file: summary } }), true);
    assert.match(html, /方案\.pdf/);
    assert.match(html, /第三版/);
    // W7 浏览器验收：最新版本号以强调色徽标醒目展示（列宽不够时先截断文件名，徽标不收缩）
    assert.match(html, /<button[^>]*data-deliverable-version="3"[^>]*class="[^"]*shrink-0[^"]*bg-accent-soft[^"]*text-accent[^"]*"[^>]*>第三版<\/button>/);
  });

  it("交付物面板的历史版本标题：只有一个历史版本时不写成「第一版 ~ 第一版」", () => {
    assert.equal(deliverableHistoryLabel([]), "");
    assert.equal(deliverableHistoryLabel([{ versionLabel: "第一版" }]), "历史版本（第一版）");
    assert.equal(deliverableHistoryLabel([{ versionLabel: "第二版" }, { versionLabel: "第一版" }]), "历史版本（第一版 ~ 第二版）");
  });

  it("链接选择器（W3 normalizeLinkInput）产出的值都能通过网址字段的服务端校验（W1 validatePropertyValue）", () => {
    for (const input of ["/docs/abc", `${ORIGIN}/docs/abc?from=share`, "https://example.com/a?b=1", "example.com/x", "mailto:a@example.com", "tel:+8613800000000", "/pms/tasks/t1"]) {
      const value = normalizeLinkInput(input, ORIGIN);
      assert.ok(value, input);
      assert.equal(validatePropertyValue(link, value), null, `${input} → ${value}`);
    }
    for (const bad of ["/etc/passwd", "//evil.example.com", "javascript:alert(1)"]) {
      assert.equal(normalizeLinkInput(bad, ORIGIN), null, bad);
      assert.notEqual(validatePropertyValue(link, bad), null, bad);
    }
  });
});
