// 多维表格引擎（Base）服务端底座：内置应用登记、行源解析、云文档行源的可见性过滤与读写、实时事件
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";
import { db } from "@/lib/db";
import { PMS_APP_TEMPLATE } from "@/lib/base/core/builtin-apps";
import type { RowRef } from "@/lib/base/core/types";
import { ensureBuiltinApp, findBaseTable } from "@/lib/base/server/apps";
import { publishBaseChanged, publishRefChanged } from "@/lib/base/server/events";
import {
  BaseError,
  BaseNotImplementedError,
  filterVisibleRows,
  getRowSource,
  registerRowSource,
  resolveRowSource,
  rowSourceKindOf,
  type BaseContext,
  type BaseUser,
  type RowSource,
} from "@/lib/base/server/source";
import { docRowSource } from "@/lib/base/server/sources/doc";
import { isBaseChangedEvent, isRefChangedEvent } from "@/lib/realtime/events";

const ids: Record<string, string> = {};
const sent: { userIds: string[]; event: { type: string } & Record<string, unknown> }[] = [];
const realFetch = globalThis.fetch;

const PROPS = [
  { id: "t", name: "名称", type: "title" },
  { id: "n", name: "数量", type: "number" },
  { id: "u", name: "链接", type: "url" },
];
const VIEWS = [{ id: "v1", name: "全部", type: "table", filters: [], sorts: [], hiddenPropertyIds: [], propertyOrder: [], widths: {} }];

const actor = (key: string, permissions: string[]): BaseUser => ({ id: ids[key], name: key, departmentId: null, dataScopes: DEFAULT_DATA_SCOPES, permissions });
const ctxOf = (key: string, permissions = ["docs:view", "docs:edit"]): BaseContext => ({ client: db, user: actor(key, permissions) });

async function mkDatabase(spaceId: string, title: string) {
  const d = await db.document.create({ data: { spaceId, kind: "database", title, createdById: ids.alice } });
  await db.databaseSchema.create({ data: { documentId: d.id, properties: JSON.stringify(PROPS), views: JSON.stringify(VIEWS) } });
  return d.id;
}

async function mkRow(dbId: string, spaceId: string, title: string, properties: Record<string, unknown> = {}, sortOrder = 0) {
  return (await db.document.create({ data: { spaceId, parentId: dbId, kind: "row", title, properties: JSON.stringify(properties), sortOrder, createdById: ids.alice } })).id;
}

/** 测试用的实体行源：只认 id 以 "ok" 开头的行 */
const widgetSource: RowSource = {
  kind: "entity:test.widget",
  loadTable: async () => null,
  query: async () => ({ rows: [], total: 0, nextCursor: null }),
  getRows: async () => [],
  filterVisibleRowIds: async (_ctx, _tableRef, rowIds) => [...new Set(rowIds)].filter((id) => id.startsWith("ok")),
  create: async () => {
    throw new BaseError(403, "只读");
  },
  update: async () => {
    throw new BaseError(403, "只读");
  },
  remove: async () => [],
  rowHref: (_tableRef, row) => `/widgets/${row.id}`,
};

before(async () => {
  globalThis.fetch = (async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { batch?: typeof sent };
    sent.push(...(body.batch ?? []));
    return new Response("{}");
  }) as typeof fetch;

  const role = await db.role.create({ data: { key: "member", name: "成员", permissions: JSON.stringify(["docs:view", "docs:edit"]), permVersion: 2 } });
  for (const key of ["alice", "bob", "guest"]) ids[key] = (await db.user.create({ data: { email: `${key}@base.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  ids.team = (await db.space.create({ data: { name: "研发空间", visibility: "PUBLIC", createdById: ids.alice, members: { create: [{ userId: ids.alice, role: "editor" }] } } })).id;
  ids.secret = (await db.space.create({ data: { name: "机密空间", visibility: "PRIVATE", createdById: ids.bob, members: { create: [{ userId: ids.bob, role: "owner" }] } } })).id;
  ids.teamDb = await mkDatabase(ids.team, "迭代看板");
  ids.otherDb = await mkDatabase(ids.team, "需求池");
  ids.goneDb = await mkDatabase(ids.team, "已删除的表");
  ids.secretDb = await mkDatabase(ids.secret, "机密名单");
  ids.r1 = await mkRow(ids.teamDb, ids.team, "登录页改版", { n: 5, u: "/docs/abc" }, 0);
  ids.r2 = await mkRow(ids.teamDb, ids.team, "支付接口", { n: 8 }, 1);
  ids.trashed = await mkRow(ids.teamDb, ids.team, "已删除的行", {}, 2);
  await db.document.update({ where: { id: ids.trashed }, data: { deletedAt: new Date() } });
  ids.o1 = await mkRow(ids.otherDb, ids.team, "别的表的行");
  ids.g1 = await mkRow(ids.goneDb, ids.team, "表已删除");
  await db.document.update({ where: { id: ids.goneDb }, data: { deletedAt: new Date() } });
  ids.s1 = await mkRow(ids.secretDb, ids.secret, "机密行");
  ids.page = (await db.document.create({ data: { spaceId: ids.team, parentId: ids.teamDb, title: "普通子页面", createdById: ids.alice } })).id;
});

after(async () => {
  globalThis.fetch = realFetch;
  await db.$disconnect();
});

describe("内置应用登记 ensureBuiltinApp", () => {
  it("第一次调用建出项目管理应用与四张实体表；表里只留空的扩展列", async () => {
    assert.equal(await db.baseApp.count(), 0);
    const app = await ensureBuiltinApp(db, "pms");
    assert.deepEqual(
      { key: app.key, name: app.name, kind: app.kind, moduleKey: app.moduleKey, templateKey: app.templateKey, templateVersion: app.templateVersion, enabled: app.enabled },
      { key: "pms", name: "项目管理", kind: "builtin", moduleKey: "pms", templateKey: "pms", templateVersion: PMS_APP_TEMPLATE.version, enabled: true },
    );
    assert.deepEqual(
      app.tables.map((t) => [t.key, t.source, t.entityKey, t.fields, t.rowAcl, t.sortOrder, t.revision]),
      ["task", "project", "milestone", "timelog"].map((key, i) => [key, "entity", `pms.${key}`, "[]", "{}", i, 1]),
    );
  });

  it("重复调用与并发调用都只有一份应用与四张表", async () => {
    const first = await ensureBuiltinApp(db, "pms");
    const again = await Promise.all([ensureBuiltinApp(db, "pms"), ensureBuiltinApp(db, "pms"), ensureBuiltinApp(db, "pms")]);
    for (const app of again) {
      assert.equal(app.id, first.id);
      assert.deepEqual(app.tables.map((t) => t.id), first.tables.map((t) => t.id));
    }
    assert.equal(await db.baseApp.count(), 1);
    assert.equal(await db.baseTable.count(), 4);
  });

  it("不覆盖已有的名称、启用状态与扩展列；只补建缺少的表", async () => {
    const before = await ensureBuiltinApp(db, "pms");
    const task = before.tables.find((t) => t.key === "task")!;
    const milestone = before.tables.find((t) => t.key === "milestone")!;
    const fields = JSON.stringify([{ id: "f_risk", name: "风险等级", type: "select" }]);
    await db.baseApp.update({ where: { id: before.id }, data: { name: "研发项目", enabled: false } });
    await db.baseTable.update({ where: { id: task.id }, data: { name: "工作项", fields, revision: 7 } });
    await db.baseTable.delete({ where: { id: milestone.id } });

    const after = await ensureBuiltinApp(db, "pms");
    assert.equal(after.id, before.id);
    assert.equal(after.name, "研发项目");
    assert.equal(after.enabled, false);
    assert.deepEqual(after.tables.map((t) => t.key), ["task", "project", "milestone", "timelog"]);
    const kept = after.tables.find((t) => t.key === "task")!;
    assert.deepEqual([kept.id, kept.name, kept.fields, kept.revision], [task.id, "工作项", fields, 7]);
    const rebuilt = after.tables.find((t) => t.key === "milestone")!;
    assert.notEqual(rebuilt.id, milestone.id);
    assert.equal(rebuilt.entityKey, "pms.milestone");
    assert.equal(await db.baseTable.count(), 4);
    await db.baseApp.update({ where: { id: before.id }, data: { enabled: true } });
  });

  it("模板版本落后时补到当前版本；未知的应用 key 直接报错", async () => {
    await db.baseApp.update({ where: { key: "pms" }, data: { templateVersion: 0 } });
    assert.equal((await ensureBuiltinApp(db, "pms")).templateVersion, PMS_APP_TEMPLATE.version);
    await assert.rejects(ensureBuiltinApp(db, "crm" as "pms"), /未知的内置应用/);
    assert.equal(await db.baseApp.count(), 1);
  });

  it("findBaseTable 按 <appKey>.<tableKey> 查表并带出所属应用", async () => {
    const table = await findBaseTable(db, "pms.task");
    assert.equal(table?.key, "task");
    assert.equal(table?.app.key, "pms");
    for (const bad of ["pms.nope", "nope.task", "pms", "pms.task.x", "PMS.task", ""]) assert.equal(await findBaseTable(db, bad), null, bad);
  });
});

describe("行源解析", () => {
  before(async () => {
    const app = await db.baseApp.create({ data: { key: "app_demo", name: "演示应用" } });
    await db.baseTable.createMany({
      data: [
        { appId: app.id, key: "items", name: "原生表", source: "native" },
        { appId: app.id, key: "widget", name: "部件", source: "entity", entityKey: "test.widget" },
        { appId: app.id, key: "broken", name: "缺少实体键", source: "entity" },
      ],
    });
    registerRowSource(widgetSource);
  });

  it("云文档表固定走 doc 行源；Base 表按登记的 source / entityKey 决定", async () => {
    assert.equal(await rowSourceKindOf(db, { tableKind: "doc", tableRef: ids.teamDb }), "doc");
    assert.equal(await rowSourceKindOf(db, { tableKind: "base", tableRef: "pms.task" }), "entity:pms.task");
    assert.equal(await rowSourceKindOf(db, { tableKind: "base", tableRef: "app_demo.items" }), "native");
    assert.equal(await rowSourceKindOf(db, { tableKind: "base", tableRef: "app_demo.widget" }), "entity:test.widget");
    assert.equal(await rowSourceKindOf(db, { tableKind: "base", tableRef: "app_demo.broken" }), null);
    assert.equal(await rowSourceKindOf(db, { tableKind: "base", tableRef: "app_demo.nope" }), null);
    assert.equal(await rowSourceKindOf(db, { tableKind: "base", tableRef: ids.teamDb }), null, "文档 id 不是合法的 Base 表引用");
  });

  it("应用停用后它的表解析不到行源", async () => {
    await db.baseApp.update({ where: { key: "app_demo" }, data: { enabled: false } });
    assert.equal(await rowSourceKindOf(db, { tableKind: "base", tableRef: "app_demo.widget" }), null);
    assert.equal(await resolveRowSource(db, { tableKind: "base", tableRef: "app_demo.widget" }), null);
    await db.baseApp.update({ where: { key: "app_demo" }, data: { enabled: true } });
    assert.equal(await resolveRowSource(db, { tableKind: "base", tableRef: "app_demo.widget" }), widgetSource);
  });

  it("doc 行源按需加载；没有登记实现的行源返回 null", async () => {
    assert.equal(await getRowSource("doc"), docRowSource);
    assert.equal(await resolveRowSource(db, { tableKind: "doc", tableRef: ids.teamDb }), docRowSource);
    assert.equal(await getRowSource("entity:test.unknown"), null);
    assert.equal((await getRowSource("entity:test.widget"))?.rowHref("app_demo.widget", { id: "ok1" }), "/widgets/ok1");
  });
});

describe("云文档行源：可见性", () => {
  it("只返回这张表里未删除、所在空间可见的行，去重并保持传入顺序", async () => {
    const asked = [ids.r2, ids.r1, ids.r2, ids.trashed, ids.o1, ids.s1, ids.page, ids.teamDb, "missing"];
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("alice"), ids.teamDb, asked), [ids.r2, ids.r1]);
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("alice"), ids.otherDb, asked), [ids.o1]);
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("alice"), ids.teamDb, []), []);
  });

  it("私有空间的行只有空间成员能看到；表被删除后它的行不可见", async () => {
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("bob"), ids.secretDb, [ids.s1]), [ids.s1]);
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("alice"), ids.secretDb, [ids.s1]), []);
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("guest"), ids.secretDb, [ids.s1]), []);
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("alice"), ids.goneDb, [ids.g1]), []);
  });

  it("没有云文档查看权限，或云文档应用被停用时，一行都看不到", async () => {
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("guest", []), ids.teamDb, [ids.r1]), []);
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("guest", ["docs:view"]), ids.teamDb, [ids.r1]), [ids.r1]);
    await db.appSetting.create({ data: { key: "docs", enabled: false } });
    try {
      assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("alice"), ids.teamDb, [ids.r1, ids.r2]), []);
      assert.deepEqual(await docRowSource.getRows(ctxOf("alice"), ids.teamDb, [ids.r1]), []);
    } finally {
      await db.appSetting.delete({ where: { key: "docs" } });
    }
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("alice"), ids.teamDb, [ids.r1]), [ids.r1]);
  });

  it("一次传入超过单批上限的 id 时分批查询，结果不丢", async () => {
    const many = [...Array.from({ length: 1200 }, (_, i) => `missing-${i}`), ids.r1, ids.s1, ids.r2];
    assert.deepEqual(await docRowSource.filterVisibleRowIds(ctxOf("alice"), ids.teamDb, many), [ids.r1, ids.r2]);
  });

  it("filterVisibleRows 跨多张表批量过滤，保持传入顺序并原样返回引用对象", async () => {
    const refs: (RowRef & { tag: string })[] = [
      { tableKind: "base", tableRef: "app_demo.widget", rowId: "ok2", tag: "a" },
      { tableKind: "doc", tableRef: ids.teamDb, rowId: ids.r1, tag: "b" },
      { tableKind: "doc", tableRef: ids.secretDb, rowId: ids.s1, tag: "c" },
      { tableKind: "base", tableRef: "app_demo.widget", rowId: "hidden", tag: "d" },
      { tableKind: "base", tableRef: "app_demo.nope", rowId: "ok3", tag: "e" },
      { tableKind: "base", tableRef: "pms.milestone", rowId: "ok4", tag: "f" },
      { tableKind: "doc", tableRef: ids.teamDb, rowId: ids.trashed, tag: "g" },
      { tableKind: "doc", tableRef: ids.otherDb, rowId: ids.o1, tag: "h" },
      { tableKind: "base", tableRef: "app_demo.widget", rowId: "ok1", tag: "i" },
    ];
    const visible = await filterVisibleRows(ctxOf("alice"), refs);
    assert.deepEqual(visible.map((r) => r.tag), ["a", "b", "h", "i"]);
    assert.equal(visible[1], refs[1]);
    assert.deepEqual((await filterVisibleRows(ctxOf("bob"), refs)).map((r) => r.tag), ["a", "b", "c", "h", "i"]);
    assert.deepEqual(await filterVisibleRows(ctxOf("alice"), []), []);
  });
});

describe("云文档行源：读写", () => {
  it("rowHref 指向文档页；loadTable 返回表结构、视图与权限，看不到的表返回 null", async () => {
    assert.equal(docRowSource.rowHref(ids.teamDb, { id: ids.r1 }), `/docs/${ids.r1}`);
    const payload = await docRowSource.loadTable(ctxOf("alice"), ids.teamDb);
    assert.ok(payload);
    assert.deepEqual(
      { tableKind: payload.table.tableKind, tableRef: payload.table.tableRef, name: payload.table.name, source: payload.table.source, appKey: payload.table.appKey, entityKey: payload.table.entityKey },
      { tableKind: "doc", tableRef: ids.teamDb, name: "迭代看板", source: "doc", appKey: null, entityKey: null },
    );
    assert.deepEqual(payload.table.fields.map((f) => [f.id, f.type]), [["t", "title"], ["n", "number"], ["u", "url"]]);
    assert.equal(payload.table.canWrite, true);
    assert.deepEqual(payload.views.map((v) => v.id), ["v1"]);
    assert.equal(payload.page, undefined);
    assert.equal((await docRowSource.loadTable(ctxOf("guest", ["docs:view"]), ids.teamDb))?.table.canWrite, false, "只有查看权限的成员只读");
    assert.equal(await docRowSource.loadTable(ctxOf("guest", []), ids.teamDb), null);
    assert.equal(await docRowSource.loadTable(ctxOf("alice"), ids.secretDb), null);
    assert.equal(await docRowSource.loadTable(ctxOf("alice"), ids.goneDb), null);
    assert.equal(await docRowSource.loadTable(ctxOf("alice"), ids.r1), null, "行不是表");
    assert.equal(await docRowSource.loadTable(ctxOf("alice"), "missing"), null);
  });

  it("getRows 只返回可见的行，顺序与传入一致，带存储值", async () => {
    const rows = await docRowSource.getRows(ctxOf("alice"), ids.teamDb, [ids.r2, ids.s1, ids.trashed, ids.r1]);
    assert.deepEqual(rows.map((r) => r.id), [ids.r2, ids.r1]);
    assert.deepEqual([rows[1].title, rows[1].properties, rows[1].sortOrder], ["登录页改版", { n: 5, u: "/docs/abc" }, 0]);
    assert.match(rows[1].createdAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.deepEqual([rows[1].relations, rows[1].computed], [{}, {}]);
  });

  it("新增、修改、删除行沿用多维表格记录服务的校验与权限", async () => {
    const alice = ctxOf("alice");
    const created = await docRowSource.create(alice, ids.teamDb, { title: "新需求", properties: { n: 3 } });
    assert.deepEqual([created.title, created.properties.n], ["新需求", 3]);
    assert.deepEqual(await docRowSource.filterVisibleRowIds(alice, ids.teamDb, [created.id]), [created.id]);

    const updated = await docRowSource.update(alice, ids.teamDb, created.id, { title: "新需求（改）", properties: { n: 4 } });
    assert.deepEqual([updated.id, updated.title, updated.properties.n], [created.id, "新需求（改）", 4]);
    await assert.rejects(docRowSource.update(alice, ids.teamDb, created.id, { properties: { n: "不是数字" as unknown as number } }));
    await assert.rejects(docRowSource.update(alice, ids.otherDb, created.id, { title: "串表" }), /记录不存在/);

    await assert.rejects(docRowSource.create(ctxOf("alice"), ids.secretDb, { title: "越权" }), /不存在或没有访问权限/);
    await assert.rejects(docRowSource.create(ctxOf("guest", []), ids.teamDb, { title: "无权限" }));
    await assert.rejects(docRowSource.remove(ctxOf("alice"), ids.secretDb, [ids.s1]), /不存在或没有访问权限/);
    assert.equal(await db.document.count({ where: { title: { in: ["越权", "无权限", "串表"] } } }), 0);

    assert.deepEqual(await docRowSource.remove(alice, ids.teamDb, [created.id, ids.o1, "missing", created.id]), [created.id], "只删除这张表里的行");
    assert.deepEqual(await docRowSource.filterVisibleRowIds(alice, ids.teamDb, [created.id]), []);
    assert.deepEqual(await docRowSource.filterVisibleRowIds(alice, ids.otherDb, [ids.o1]), [ids.o1]);
    assert.deepEqual(await docRowSource.remove(alice, ids.teamDb, [created.id]), [], "已删除的行不重复删除");
  });

  it("尚未提供的能力抛出 BaseNotImplementedError（501）", async () => {
    const alice = ctxOf("alice");
    for (const p of [
      docRowSource.query(alice, ids.teamDb, {}),
      docRowSource.create(alice, ids.teamDb, { title: "带关联", relations: { rel: [ids.r1] } }),
      docRowSource.update(alice, ids.teamDb, ids.r1, { relations: { rel: [ids.r2] } }),
    ]) {
      await assert.rejects(p, (e: unknown) => e instanceof BaseNotImplementedError && e instanceof BaseError && e.status === 501 && e.code === "NOT_IMPLEMENTED");
    }
    assert.equal(await db.document.count({ where: { title: "带关联" } }), 0);
  });
});

describe("实时事件投递", () => {
  it("publishBaseChanged / publishRefChanged 只发给指定用户，事件能通过对应的类型守卫，不携带行内容", async () => {
    sent.length = 0;
    await publishBaseChanged([ids.alice, ids.bob], { tableKind: "base", tableRef: "pms.task", rowIds: ["t1"] });
    await publishRefChanged([ids.alice], { type: "doc", id: ids.r1 });
    await publishBaseChanged([], { tableKind: "doc", tableRef: ids.teamDb, rowIds: [] });
    await publishRefChanged([], { type: "doc", id: ids.r1 });
    assert.equal(sent.length, 2);
    const [base, ref] = sent;
    assert.deepEqual(base.userIds, [ids.alice, ids.bob]);
    assert.ok(isBaseChangedEvent(base.event));
    assert.deepEqual(Object.keys(base.event).sort(), ["at", "rowIds", "tableKind", "tableRef", "type"]);
    assert.deepEqual([base.event.tableKind, base.event.tableRef, base.event.rowIds], ["base", "pms.task", ["t1"]]);
    assert.deepEqual(ref.userIds, [ids.alice]);
    assert.ok(isRefChangedEvent(ref.event));
    assert.deepEqual(ref.event.ref, { type: "doc", id: ids.r1 });
    assert.deepEqual(Object.keys(ref.event).sort(), ["at", "ref", "type"]);
  });
});
