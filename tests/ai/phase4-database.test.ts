/* eslint-disable @typescript-eslint/no-explicit-any -- 断言工具返回的任意 JSON */
// #66 Phase 4：多维表格结构化动作（读取结构 / 条件查询 / 批量新增 / 修改 / 删除，L1 撤销与乐观锁）
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createPersonalSpace } from "@/lib/docs/personal";
import { createDatabaseRow, updateDatabaseRow } from "@/lib/docs/database/server";
import { normalizeArgs } from "@/lib/ai/actions/registry";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { confirmDraft } from "@/lib/ai/drafts";
import { loadToolContext } from "@/lib/ai/tools/context";
import { resolvePageContext } from "@/lib/ai/studio/page-context";
import { studioSuggestions } from "@/lib/ai/studio/shared";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};

const PROPS = [
  { id: "t", name: "名称", type: "title" },
  { id: "s", name: "状态", type: "select", options: [{ id: "o1", name: "待开始", color: "gray" }, { id: "o2", name: "进行中", color: "blue" }, { id: "o3", name: "已完成", color: "green" }] },
  { id: "p", name: "负责人", type: "person" },
  { id: "d", name: "日期", type: "date" },
  { id: "n", name: "数量", type: "number" },
  { id: "c", name: "已验收", type: "checkbox" },
  { id: "m", name: "标签", type: "multi_select", options: [{ id: "tA", name: "前端", color: "blue" }, { id: "tB", name: "后端", color: "green" }] },
  { id: "ct", name: "创建时间", type: "created_time" },
];
const VIEWS = [{ id: "v1", name: "进行中", type: "table", filters: [{ propertyId: "s", operator: "equals", value: "o2" }], sorts: [], hiddenPropertyIds: [], propertyOrder: [], widths: {} }];

async function mkDatabase(spaceId: string, title: string) {
  const d = await db.document.create({ data: { spaceId, kind: "database", title, createdById: ids.admin } });
  await db.databaseSchema.create({ data: { documentId: d.id, properties: JSON.stringify(PROPS), views: JSON.stringify(VIEWS) } });
  return d.id;
}

async function mkRow(dbId: string, spaceId: string, title: string, properties: Record<string, unknown>, sortOrder: number) {
  return (await db.document.create({ data: { spaceId, parentId: dbId, kind: "row", title, properties: JSON.stringify(properties), sortOrder, createdById: ids.admin } })).id;
}

const rowsOf = (dbId: string) => db.document.findMany({ where: { parentId: dbId, kind: "row", deletedAt: null }, orderBy: { sortOrder: "asc" } });

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: ["docs:view", "docs:edit", "ai:use"] },
    { key: "bob", perms: ["docs:view", "docs:edit", "ai:use"] },
    { key: "vic", perms: ["docs:view", "ai:use"] },
  ]);
  Object.assign(ids, f.ids);
  ids.personal = await createPersonalSpace(db, ids.alice);
  ids.team = (await db.space.create({ data: { name: "研发空间", visibility: "PUBLIC", createdById: ids.admin, members: { create: [{ userId: ids.alice, role: "editor" }] } } })).id;
  ids.secret = (await db.space.create({ data: { name: "机密空间", visibility: "PRIVATE", createdById: ids.admin, members: { create: [{ userId: ids.bob, role: "owner" }] } } })).id;
  ids.myDb = await mkDatabase(ids.personal, "我的需求池");
  ids.teamDb = await mkDatabase(ids.team, "迭代看板");
  ids.secretDb = await mkDatabase(ids.secret, "机密名单");
  ids.r1 = await mkRow(ids.teamDb, ids.team, "登录页改版", { s: "o2", n: 5, m: ["tA"], d: "2026-12-01" }, 0);
  ids.r2 = await mkRow(ids.teamDb, ids.team, "支付接口", { s: "o2", n: 8, m: ["tB"], p: ids.alice }, 1);
  ids.r3 = await mkRow(ids.teamDb, ids.team, "埋点上报", { s: "o3", n: 2 }, 2);
});

after(() => f.close());

describe("多维表格：读取结构与条件查询（L0）", () => {
  it("docs_get_database_schema 返回字段类型、选项名称、可写标记、视图与记录数；机密空间的表格不可见", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_get_database_schema", { databaseId: "迭代看板" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.id, ids.teamDb);
    assert.equal(r.result.rowCount, 3);
    const status = r.result.fields.find((x: any) => x.name === "状态");
    assert.deepEqual(status.options, ["待开始", "进行中", "已完成"]);
    assert.equal(r.result.fields.find((x: any) => x.name === "创建时间").writable, false);
    assert.equal(r.result.views[0].filters, 1);
    const denied = await f.call(await f.ctx("alice"), "docs_get_database_schema", { databaseId: ids.secretDb });
    assert.equal(denied.ok, false);
    assert.match(denied.result.error, /不存在或当前用户无权查看/);
  });

  it("docs_query_database_rows 按选项名称筛选、排序、分页，套用已保存视图；未知字段给出可用字段", async () => {
    const ctx = await f.ctx("vic");
    const r = await f.call(ctx, "docs_query_database_rows", { databaseId: ids.teamDb, filters: [{ field: "状态", op: "equals", value: "进行中" }], sort: { field: "数量", direction: "desc" }, limit: 1 });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.matched, 2);
    assert.equal(r.result.rows[0].title, "支付接口");
    assert.equal(r.result.rows[0].values["状态"], "进行中");
    assert.equal(r.result.nextOffset, 1);
    const view = await f.call(ctx, "docs_query_database_rows", { databaseId: ids.teamDb, view: "进行中" });
    assert.equal(view.result.matched, 2);
    const any = await f.call(ctx, "docs_query_database_rows", { databaseId: ids.teamDb, filters: [{ field: "标签", op: "contains", value: "后端" }, { field: "数量", op: "lt", value: 3 }], match: "any" });
    assert.deepEqual(any.result.rows.map((x: any) => x.title).sort(), ["埋点上报", "支付接口"]);
    const kw = await f.call(ctx, "docs_query_database_rows", { databaseId: ids.teamDb, keyword: "登录" });
    assert.deepEqual(kw.result.rows.map((x: any) => x.id), [ids.r1]);
    const bad = await f.call(ctx, "docs_query_database_rows", { databaseId: ids.teamDb, filters: [{ field: "优先级", value: "高" }] });
    assert.equal(bad.ok, false);
    assert.match(bad.result.error, /没有字段「优先级」.*可用字段：名称、状态/);
  });
});

describe("多维表格：批量新增记录", () => {
  it("个人空间判 L1：类型化录入直接执行（选项名称换成 id、人员「我」、数字字符串、复选框「是」），一键撤回新增的行", async () => {
    const ctx = await f.ctx("alice");
    const r = await f.call(ctx, "docs_insert_database_rows", {
      databaseId: "我的需求池",
      rows: [
        { 名称: "需求 A", 状态: "进行中", 负责人: "我", 日期: "2026-12-08", 数量: "12", 已验收: "是", 标签: ["前端", "后端"] },
        { 名称: "需求 B", 状态: "待开始" },
        { title: "需求 C" },
      ],
    });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.status, "executed");
    assert.equal(r.result.risk, "L1");
    assert.equal(r.result.data.count, "3");
    const rows = await rowsOf(ids.myDb);
    assert.deepEqual(rows.map((x) => x.title), ["需求 A", "需求 B", "需求 C"]);
    assert.deepEqual(JSON.parse(rows[0].properties), { s: "o2", p: ids.alice, d: "2026-12-08", n: 12, c: true, m: ["tA", "tB"] });
    assert.match(rows[0].text, /进行中/);
    const draft = await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.result.draftId } });
    assert.deepEqual([draft.contextEntityType, draft.contextEntityId], ["document", ids.myDb], "画布刷新事件指向该表格");
    const card = await f.card(r.result.draftId);
    assert.ok(card.draft!.action!.undoUntil);
    assert.match(card.fields!.map((x) => x.value).join("\n"), /需求 A｜状态：进行中｜负责人：alice/);
    const u = await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal(u.message, "新增的 3 条记录已移入回收站");
    assert.equal((await rowsOf(ids.myDb)).length, 0, "撤销后新行回滚移除");
  });

  it("字段值校验：不存在的选项列出可选项、只读字段拒绝、人员必须是能查看该空间的同事、单次最多 20 条", async () => {
    const ctx = await f.ctx("alice");
    const opt = await f.call(ctx, "docs_insert_database_rows", { databaseId: ids.myDb, rows: [{ 名称: "x" }, { 名称: "y", 状态: "搁置" }] });
    assert.equal(opt.ok, false);
    assert.match(opt.result.error, /第 2 条：字段「状态」没有选项「搁置」，可选：待开始、进行中、已完成/);
    const ro = await f.call(ctx, "docs_insert_database_rows", { databaseId: ids.myDb, rows: [{ 名称: "x", 创建时间: "2026-01-01" }] });
    assert.match(ro.result.error, /只读或关联字段/);
    const person = await f.call(ctx, "docs_insert_database_rows", { databaseId: ids.myDb, rows: [{ 名称: "x", 负责人: "bob" }] });
    assert.match(person.result.error, /找不到可选成员「bob」/, "个人空间只能选本人");
    const date = await f.call(ctx, "docs_insert_database_rows", { databaseId: ids.myDb, rows: [{ 名称: "x", 日期: "12月8日" }] });
    assert.match(date.result.error, /YYYY-MM-DD/);
    const many = await f.call(ctx, "docs_insert_database_rows", { databaseId: ids.myDb, rows: Array.from({ length: 21 }, (_, i) => ({ 名称: `r${i}` })) });
    assert.equal(many.ok, false);
    assert.equal((await rowsOf(ids.myDb)).length, 0, "整批拒绝，不落库");
  });

  it("团队空间判 L2：生成待确认卡，确认后写入；只读成员拿不到写动作", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_insert_database_rows", { databaseId: ids.teamDb, rows: [{ 名称: "导出报表", 状态: "待开始", 负责人: "bob", 数量: 3 }] });
    assert.equal(r.result.status, "pending_confirmation", JSON.stringify(r.result));
    assert.equal(r.result.risk, "L2");
    assert.equal((await rowsOf(ids.teamDb)).length, 3, "确认前不落库");
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice)).status, "CONFIRMED");
    const added = (await rowsOf(ids.teamDb)).find((x) => x.title === "导出报表")!;
    assert.deepEqual(JSON.parse(added.properties), { s: "o1", p: ids.bob, n: 3 });
    ids.r4 = added.id;
    const vic = await f.call(await f.ctx("vic"), "docs_insert_database_rows", { databaseId: ids.teamDb, rows: [{ 名称: "x" }] });
    assert.equal(vic.ok, false);
  });

  it("Gemini 把每行记录写成 JSON 字符串时规整回对象", () => {
    const n = normalizeArgs("docs_insert_database_rows", { databaseId: "d", rows: ['{"名称":"a","数量":1}', { 名称: "b" }] });
    assert.deepEqual(n.rows, [{ 名称: "a", 数量: 1 }, { 名称: "b" }]);
  });
});

describe("多维表格：修改与删除记录", () => {
  it("个人空间修改判 L1：字段 Diff + 撤销恢复原值；执行后又被改动过则拒绝撤销", async () => {
    const id = await mkRow(ids.myDb, ids.personal, "周报整理", { s: "o1", n: 1 }, 10);
    const ctx = await f.ctx("alice");
    const r = await f.call(ctx, "docs_update_database_row", { databaseId: ids.myDb, row: "周报整理", values: { 状态: "已完成", 数量: 4, 日期: "" } });
    assert.equal(r.result.status, "executed", JSON.stringify(r.result));
    const card = await f.card(r.result.draftId);
    assert.deepEqual(card.draft!.action!.diff!.map((d) => [d.label, d.before, d.after]), [["状态", "待开始", "已完成"], ["数量", "1", "4"]], "未变化 / 原本为空的字段不进 Diff");
    assert.deepEqual(JSON.parse((await db.document.findUniqueOrThrow({ where: { id } })).properties), { s: "o3", n: 4 });
    await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.deepEqual(JSON.parse((await db.document.findUniqueOrThrow({ where: { id } })).properties), { s: "o1", n: 1 });

    const r2 = await f.call(ctx, "docs_update_database_row", { databaseId: ids.myDb, row: id, values: { 数量: 9 } });
    await updateDatabaseRow({ id: ids.alice, permissions: ["docs:view", "docs:edit"] }, ids.myDb, id, { properties: { n: 10 } });
    await assert.rejects(undoActionDraft(db, r2.result.draftId, ids.alice), /又被改动过/);
  });

  it("团队空间修改判 L2；卡片生成后记录被他人修改则确认失败（乐观锁）；记录重名时要求指定 id", async () => {
    const r = await f.call(await f.ctx("alice"), "docs_update_database_row", { databaseId: ids.teamDb, row: ids.r2, values: { 状态: "已完成", 已验收: true } });
    assert.equal(r.result.risk, "L2");
    await createDatabaseRow({ id: ids.bob, permissions: ["docs:view", "docs:edit"] }, ids.teamDb, { title: "支付接口", properties: { s: "o1" } });
    const dup = await f.call(await f.ctx("alice"), "docs_update_database_row", { databaseId: ids.teamDb, row: "支付", values: { 数量: 1 } });
    assert.match(dup.result.error, /匹配到多条记录/);
    await db.document.update({ where: { id: ids.r2 }, data: { properties: JSON.stringify({ s: "o1", n: 8 }) } });
    const out = await confirmDraft(db, r.result.draftId, ids.alice);
    assert.equal(out.status, "FAILED");
    assert.match(out.error!, /已被修改/);
  });

  it("删除记录一律 L2（个人空间也要确认），确认后移入回收站；非成员不能删除他人空间的记录", async () => {
    const id = await mkRow(ids.myDb, ids.personal, "待删除", {}, 20);
    const r = await f.call(await f.ctx("alice"), "docs_delete_database_row", { databaseId: ids.myDb, rows: ["待删除"] });
    assert.equal(r.result.risk, "L2");
    assert.equal(r.result.status, "pending_confirmation");
    assert.equal((await confirmDraft(db, r.result.draftId, ids.alice)).status, "CONFIRMED");
    assert.ok((await db.document.findUniqueOrThrow({ where: { id } })).deletedAt);
    const bob = await f.call(await f.ctx("bob"), "docs_delete_database_row", { databaseId: ids.myDb, rows: [id] });
    assert.equal(bob.ok, false);
  });
});

describe("多维表格：AI Studio 情境感知", () => {
  it("打开多维表格时情境摘要包含字段、选项与结构化操作提示；快捷建议提供「批量录入记录」「按条件筛选分析」", async () => {
    const ctx = (await loadToolContext(db, ids.alice))!;
    const r = await resolvePageContext(ctx, { route: `/docs/${ids.teamDb}`, entityType: "doc", entityId: ids.teamDb });
    assert.equal(r?.docKind, "database");
    assert.match(r!.summary, /选项：状态 = 待开始 \/ 进行中 \/ 已完成/);
    assert.match(r!.summary, /docs_insert_database_rows 批量录入/);
    const labels = studioSuggestions({ entityType: "doc", docKind: "database" }).map((s) => s.label);
    assert.ok(labels.includes("批量录入记录") && labels.includes("按条件筛选分析") && labels.includes("汇总这张表"));
  });
});
