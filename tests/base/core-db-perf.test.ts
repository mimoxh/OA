// W1 服务端集成：结构保存的行写入 / 历史合并、单行返回路径、协同行检索文本、自动编号、关联上限、查找引用与权限
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { TiptapTransformer } from "@hocuspocus/transformer";
import { db } from "@/lib/db";
import { autonumberSequenceKey } from "@/lib/base/core/autonumber";
import type { FieldDefinition } from "@/lib/base/core/types";
import type { DocUser } from "@/lib/docs/access";
import {
  changeRowRelations,
  createDatabaseRecord,
  createDatabaseRow,
  createRelationPair,
  DatabaseError,
  duplicateDatabaseRows,
  getDatabasePayload,
  getDatabaseRow,
  parseSchemaJson,
  saveDatabaseSchema,
  searchRelationTargets,
  trashDatabaseRows,
  updateDatabaseRow,
} from "@/lib/docs/database/server";
import type { DatabaseView, PropertyDefinition } from "@/lib/docs/database/types";
import { COLLAB_FIELD, createSchemaExtensions } from "@/lib/docs/schema";
import { persistCollabDocument } from "../../server/collab-server";

const ids: Record<string, string> = {};
const realFetch = globalThis.fetch;
let alice: DocUser;
let bob: DocUser;

const DELETED = "2026-01-01T00:00:00.000Z";
const baseView = (patch: Partial<DatabaseView> = {}): DatabaseView => ({
  id: "v1",
  name: "全部",
  type: "table",
  filters: [],
  sorts: [],
  hiddenPropertyIds: [],
  propertyOrder: [],
  widths: {},
  ...patch,
});
const asProps = (fields: FieldDefinition[]) => fields as unknown as PropertyDefinition[];

async function schemaState(databaseId: string) {
  const row = await db.databaseSchema.findUniqueOrThrow({ where: { documentId: databaseId } });
  const parsed = parseSchemaJson(row.properties, row.views);
  return { ...parsed, revision: row.revision, raw: row };
}

async function saveProps(user: DocUser, databaseId: string, properties: FieldDefinition[], views: DatabaseView[]) {
  return saveDatabaseSchema(user, databaseId, { properties: asProps(properties), views });
}

/** createDatabaseRecord 的默认字段保留标题列，其余软删，再追加测试所需字段 */
async function createTable(title: string, fields: FieldDefinition[] = [], spaceId?: string, user?: DocUser) {
  const actor = user ?? alice;
  const rec = await createDatabaseRecord(actor, { spaceId: spaceId ?? ids.team, title });
  const cur = await schemaState(rec.id);
  const base = (cur.properties as unknown as FieldDefinition[]).map((p) => (p.type === "title" ? p : { ...p, deletedAt: DELETED }));
  await saveProps(actor, rec.id, [...base, ...fields], [baseView()]);
  return rec.id;
}

async function appendFields(databaseId: string, fields: FieldDefinition[], user?: DocUser) {
  const cur = await schemaState(databaseId);
  await saveProps(user ?? alice, databaseId, [...(cur.properties as unknown as FieldDefinition[]), ...fields], cur.views);
}

async function rowsIn(databaseId: string) {
  return db.document.findMany({
    where: { parentId: databaseId, kind: "row", deletedAt: null },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
}

async function expectDatabaseError(promise: Promise<unknown>, status: number, code?: string) {
  await assert.rejects(promise, (err: unknown) => {
    assert.ok(err instanceof DatabaseError, String(err));
    assert.equal(err.status, status);
    if (code) assert.equal(err.code, code);
    return true;
  });
}

const textField = (id = "x", name = "文本"): FieldDefinition => ({ id, name, type: "text" });
const numberField = (id = "n", name = "数量"): FieldDefinition => ({ id, name, type: "number" });
const selectField = (id = "s"): FieldDefinition => ({
  id,
  name: "状态",
  type: "select",
  options: [
    { id: "o1", name: "进行中", color: "blue" },
    { id: "o2", name: "已完成", color: "green" },
  ],
});

before(async () => {
  globalThis.fetch = (async () => new Response("{}")) as typeof fetch;
  const role = await db.role.create({ data: { key: "member", name: "成员", permissions: JSON.stringify(["docs:view", "docs:edit"]), permVersion: 2 } });
  for (const key of ["alice", "bob"]) {
    ids[key] = (await db.user.create({ data: { email: `${key}@w1.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  ids.team = (await db.space.create({
    data: {
      name: "W1 空间",
      visibility: "PUBLIC",
      createdById: ids.alice,
      members: { create: [{ userId: ids.alice, role: "editor" }, { userId: ids.bob, role: "editor" }] },
    },
  })).id;
  ids.secret = (await db.space.create({
    data: { name: "W1 机密", visibility: "PRIVATE", createdById: ids.bob, members: { create: [{ userId: ids.bob, role: "owner" }] } },
  })).id;
  alice = { id: ids.alice, permissions: ["docs:view", "docs:edit"] };
  bob = { id: ids.bob, permissions: ["docs:view", "docs:edit"] };
});

after(async () => {
  globalThis.fetch = realFetch;
  await db.$disconnect();
});

describe("G2 结构保存：行文本重写与历史合并", () => {
  it("只改视图不读写任何行；连续视图保存合并为一个版本行", async () => {
    const table = await createTable("G2 视图保存", [selectField(), textField()]);
    await createDatabaseRow(alice, table, { title: "r1", properties: { s: "o1", x: "alpha" } });
    await createDatabaseRow(alice, table, { title: "r2", properties: { s: "o2" } });
    const beforeRows = await rowsIn(table);
    const beforeSnapshot = new Map(beforeRows.map((r) => [r.id, { text: r.text, updatedAt: r.updatedAt.getTime() }]));
    const beforeVersions = await db.databaseSchemaVersion.count({ where: { databaseId: table } });
    const rev0 = (await schemaState(table)).revision;

    const cur0 = await schemaState(table);
    const views1 = [{ ...cur0.views[0], widths: { s: 180 } }];
    await saveProps(alice, table, cur0.properties as unknown as FieldDefinition[], views1);
    const cur1 = await schemaState(table);
    const views2 = [{ ...cur1.views[0], hiddenPropertyIds: ["x"], filters: [{ propertyId: "s", operator: "equals" as const, value: "o1" }] }];
    await saveProps(alice, table, cur1.properties as unknown as FieldDefinition[], views2);

    const afterRows = await rowsIn(table);
    assert.equal(afterRows.length, beforeRows.length);
    for (const r of afterRows) {
      const snap = beforeSnapshot.get(r.id)!;
      assert.equal(r.text, snap.text);
      assert.equal(r.updatedAt.getTime(), snap.updatedAt, "视图保存不能让行看起来被编辑");
    }
    assert.equal(await db.databaseSchemaVersion.count({ where: { databaseId: table } }), beforeVersions + 1, "两次视图保存只新增一个版本行");
    const schema = await db.databaseSchema.findUniqueOrThrow({ where: { documentId: table } });
    assert.equal(schema.revision, rev0 + 2);
    const latest = await db.databaseSchemaVersion.findFirstOrThrow({ where: { databaseId: table }, orderBy: { revision: "desc" } });
    assert.equal(latest.revision, rev0 + 2);
    assert.equal(latest.views, JSON.stringify(views2));

    const withNumber = [...(cur1.properties as unknown as FieldDefinition[]), numberField("n2", "数量2")];
    await saveProps(alice, table, withNumber, cur1.views);
    const afterPropCount = await db.databaseSchemaVersion.count({ where: { databaseId: table } });
    assert.equal(afterPropCount, beforeVersions + 2, "字段变化新增版本");
    const cur2 = await schemaState(table);
    await saveProps(alice, table, cur2.properties as unknown as FieldDefinition[], [{ ...cur2.views[0], widths: { s: 200 } }]);
    await saveProps(alice, table, cur2.properties as unknown as FieldDefinition[], [{ ...cur2.views[0], widths: { s: 220 } }]);
    assert.equal(await db.databaseSchemaVersion.count({ where: { databaseId: table } }), afterPropCount + 1, "字段变化后的第一次视图保存新建，第二次合并");
  });

  it("选项改名只重写持有该选项的行；软删文本字段只去掉持有该值行里的词", async () => {
    const table = await createTable("G2 行文本", [selectField(), textField()]);
    const r1 = await createDatabaseRow(alice, table, { title: "r1", properties: { s: "o1", x: "alphakeyword" } });
    const r2 = await createDatabaseRow(alice, table, { title: "r2", properties: { s: "o2" } });
    const r3 = await createDatabaseRow(alice, table, { title: "r3" });
    const beforeRows = await rowsIn(table);
    const snap = new Map(beforeRows.map((r) => [r.id, { text: r.text, updatedAt: r.updatedAt.getTime() }]));

    const cur = await schemaState(table);
    const renamed = (cur.properties as unknown as FieldDefinition[]).map((p) =>
      p.id === "s" ? { ...p, options: p.options?.map((o) => (o.id === "o1" ? { ...o, name: "已进行" } : o)) } : p,
    );
    await saveProps(alice, table, renamed, cur.views);
    let rows = await rowsIn(table);
    const byId = new Map(rows.map((r) => [r.id, r]));
    assert.match(byId.get(r1.id)!.text, /已进行/);
    assert.doesNotMatch(byId.get(r1.id)!.text, /进行中/);
    assert.equal(byId.get(r2.id)!.text, snap.get(r2.id)!.text, "不持有被改名选项的行文本逐字节不变");
    assert.equal(byId.get(r3.id)!.text, snap.get(r3.id)!.text);
    for (const r of rows) assert.equal(r.updatedAt.getTime(), snap.get(r.id)!.updatedAt);

    const cur2 = await schemaState(table);
    const withoutText = (cur2.properties as unknown as FieldDefinition[]).map((p) => (p.id === "x" ? { ...p, deletedAt: DELETED } : p));
    await saveProps(alice, table, withoutText, cur2.views);
    rows = await rowsIn(table);
    const after = new Map(rows.map((r) => [r.id, r]));
    assert.doesNotMatch(after.get(r1.id)!.text, /alphakeyword/);
    assert.equal(after.get(r2.id)!.text, byId.get(r2.id)!.text);
    assert.equal(after.get(r3.id)!.text, byId.get(r3.id)!.text);
    for (const r of rows) assert.equal(r.updatedAt.getTime(), snap.get(r.id)!.updatedAt);
  });
});

describe("G1 单行返回路径", () => {
  it("更新 / 新建 / 改关联只按 id 加载行，返回值与全量载荷逐字段一致", async () => {
    const bTable = await createTable("G1 目标表", [numberField("n", "数量"), selectField()]);
    const bIds: string[] = [];
    for (let i = 0; i < 30; i++) {
      bIds.push((await createDatabaseRow(alice, bTable, { title: `B${i}`, properties: { n: i + 1, s: i % 2 ? "o1" : "o2" } })).id);
    }
    const aTable = await createTable("G1 主表", [numberField("an", "基数")]);
    const pair = await createRelationPair(alice, aTable, { targetDatabaseId: bTable, name: "目标" });
    await appendFields(aTable, [
      { id: "fa", name: "基数回显", type: "formula", formula: { expression: 'prop("an")', resultType: "number" } },
      { id: "ru", name: "数量汇总", type: "rollup", rollup: { relationPropertyId: pair.ownerProperty.id, targetPropertyId: "n", fn: "sum", resultType: "number" } },
      { id: "lk", name: "目标状态", type: "lookup", lookup: { relationPropertyId: pair.ownerProperty.id, targetPropertyId: "s" } },
    ]);
    const aIds: string[] = [];
    for (let i = 0; i < 30; i++) {
      const created = await createDatabaseRow(alice, aTable, { title: `A${i}`, properties: { an: i + 1 } });
      aIds.push(created.id);
      await changeRowRelations(alice, aTable, created.id, pair.ownerProperty.id, { add: [bIds[i]] });
    }

    const mutable = db.document as unknown as { findMany: typeof db.document.findMany };
    const original = db.document.findMany;
    const calls: unknown[] = [];
    mutable.findMany = (async (args?: Parameters<typeof db.document.findMany>[0]) => {
      calls.push(args);
      return original.call(db.document, args);
    }) as typeof db.document.findMany;

    let updated: Awaited<ReturnType<typeof updateDatabaseRow>>;
    let created: Awaited<ReturnType<typeof createDatabaseRow>>;
    let relChanged: Awaited<ReturnType<typeof changeRowRelations>>;
    let plainUpdated: Awaited<ReturnType<typeof updateDatabaseRow>>;
    let plainTable = "";
    try {
      updated = await updateDatabaseRow(alice, aTable, aIds[2], { properties: { an: 12 } });
      created = await createDatabaseRow(alice, aTable, { title: "A-new", properties: { an: 31 } });
      relChanged = await changeRowRelations(alice, aTable, aIds[0], pair.ownerProperty.id, { add: [bIds[1]] });
      plainTable = await createTable("G1 普通表", [textField()]);
      const plain = await createDatabaseRow(alice, plainTable, { title: "p", properties: { x: "v" } });
      plainUpdated = await updateDatabaseRow(alice, plainTable, plain.id, { properties: { x: "v2" } });
    } finally {
      mutable.findMany = original;
    }

    assert.ok(calls.length > 0, "应捕获到行加载查询");
    for (const call of calls) {
      const where = (call as { where?: Record<string, unknown> } | undefined)?.where;
      assert.ok(where && "id" in where, `存在未按 id 约束的行查询：${JSON.stringify(call)}`);
    }

    const payload = await getDatabasePayload(alice, aTable);
    assert.deepEqual(updated, payload.rows.find((r) => r.id === updated.id));
    assert.deepEqual(relChanged, payload.rows.find((r) => r.id === relChanged.id));
    assert.deepEqual(created, payload.rows.find((r) => r.id === created.id));
    const plainPayload = await getDatabasePayload(alice, plainTable);
    assert.deepEqual(plainUpdated, plainPayload.rows.find((r) => r.id === plainUpdated.id));
  });
});

describe("G12 协同持久化行检索文本", () => {
  it("row 文档持久化后正文、文本属性与选项名都进入 Document.text", async () => {
    const table = await createTable("G12 表", [selectField(), textField()]);
    const r = await createDatabaseRow(alice, table, { title: "协同行", properties: { s: "o1", x: "alphakeyword" } });
    const json = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "正文内容" }] }] };
    const ydoc = TiptapTransformer.toYdoc(json, COLLAB_FIELD, createSchemaExtensions());
    try {
      await persistCollabDocument(ydoc, r.id, alice.id);
    } finally {
      ydoc.destroy();
    }
    const stored = await db.document.findUniqueOrThrow({ where: { id: r.id } });
    assert.match(stored.text, /正文内容/);
    assert.match(stored.text, /alphakeyword/);
    assert.match(stored.text, /进行中/);
    const found = await db.document.findMany({ where: { text: { contains: "alphakeyword" } }, select: { id: true } });
    assert.ok(found.some((x) => x.id === r.id));
  });
});

describe("自动编号", () => {
  it("启用时按 createdAt 补号，新增 / 复制 / 回收站 / 序列重建都永不重号，写入被忽略", async () => {
    const table = await createTable("编号表", [textField()]);
    const first: string[] = [];
    for (let i = 0; i < 3; i++) first.push((await createDatabaseRow(alice, table, { title: `n${i}` })).id);
    for (const [i, id] of first.entries()) {
      await db.document.update({ where: { id }, data: { createdAt: new Date(Date.UTC(2025, 0, i + 1)) } });
    }
    await appendFields(table, [{ id: "au", name: "编号", type: "autonumber", autonumber: { prefix: "TSK-" } }]);
    let rows = await db.document.findMany({ where: { parentId: table, kind: "row" }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
    assert.deepEqual(rows.map((r) => (JSON.parse(r.properties) as Record<string, unknown>).au), ["TSK-1", "TSK-2", "TSK-3"]);
    assert.ok(rows.every((r) => r.text.includes(String((JSON.parse(r.properties) as Record<string, unknown>).au))));

    const r4 = await createDatabaseRow(alice, table, { title: "n3" });
    assert.equal(r4.properties.au, "TSK-4");
    const hacked = await updateDatabaseRow(alice, table, r4.id, { properties: { au: "HACK" } });
    assert.equal(hacked.properties.au, "TSK-4");
    const dup = await duplicateDatabaseRows(alice, table, [r4.id]);
    const dupRow = await getDatabaseRow(alice, table, dup.createdIds[0]);
    assert.equal(dupRow?.properties.au, "TSK-5");
    assert.notEqual(dupRow?.properties.au, r4.properties.au);
    await trashDatabaseRows(alice, table, dup.createdIds);
    const r6 = await createDatabaseRow(alice, table, { title: "n4" });
    assert.equal(r6.properties.au, "TSK-6", "回收站行不占回编号");
    await db.sequence.delete({ where: { key: autonumberSequenceKey(`doc:${table}`, "au") } });
    const r7 = await createDatabaseRow(alice, table, { title: "n5" });
    assert.equal(r7.properties.au, "TSK-7", "序列行丢失后从全表含回收站的最大号补种子");
    rows = await db.document.findMany({ where: { parentId: table, kind: "row" } });
    assert.ok(rows.some((r) => r.deletedAt && r.text.includes("TSK-5")));
  });

  it("按首个关联行分段：空分段 TASK，挂上前缀为 PRJ 的目标行后重新取号", async () => {
    const bTable = await createTable("项目前缀表", [textField("bp", "项目前缀")]);
    const project = await createDatabaseRow(alice, bTable, { title: "项目一", properties: { bp: "PRJ" } });
    const aTable = await createTable("分段编号表");
    const pair = await createRelationPair(alice, aTable, { targetDatabaseId: bTable, name: "项目" });
    await appendFields(aTable, [{
      id: "sa",
      name: "分段编号",
      type: "autonumber",
      autonumber: { scope: { relationPropertyId: pair.ownerProperty.id, prefixField: "bp", emptyPrefix: "TASK" } },
    }]);

    const r1 = await createDatabaseRow(alice, aTable, { title: "t1" });
    assert.equal(r1.properties.sa, "TASK-1");
    const linked1 = await changeRowRelations(alice, aTable, r1.id, pair.ownerProperty.id, { add: [project.id] });
    assert.equal(linked1.properties.sa, "PRJ-1");
    const r2 = await createDatabaseRow(alice, aTable, { title: "t2" });
    assert.equal(r2.properties.sa, "TASK-2");
    const linked2 = await changeRowRelations(alice, aTable, r2.id, pair.ownerProperty.id, { add: [project.id] });
    assert.equal(linked2.properties.sa, "PRJ-2");
    const stored = await db.document.findUniqueOrThrow({ where: { id: r1.id } });
    assert.match(stored.text, /PRJ-1/);
    assert.doesNotMatch(stored.text, /TASK-1/);
  });
});

describe("关联数量上限", () => {
  it("owner limit one 新增即替换；pairedLimit one 会把目标行从其他来源行移走", async () => {
    const bTable = await createTable("关联目标");
    const aTable = await createTable("关联来源");
    const pair = await createRelationPair(alice, aTable, { targetDatabaseId: bTable, name: "单个目标", limit: "one" });
    const b1 = await createDatabaseRow(alice, bTable, { title: "b1" });
    const b2 = await createDatabaseRow(alice, bTable, { title: "b2" });
    const a1 = await createDatabaseRow(alice, aTable, { title: "a1" });
    await changeRowRelations(alice, aTable, a1.id, pair.ownerProperty.id, { add: [b1.id] });
    const replaced = await changeRowRelations(alice, aTable, a1.id, pair.ownerProperty.id, { add: [b2.id] });
    assert.deepEqual(replaced.relations?.[pair.ownerProperty.id].items.map((x) => x.id), [b2.id]);

    const pair2 = await createRelationPair(alice, aTable, { targetDatabaseId: bTable, name: "独占目标", pairedLimit: "one" });
    const a2 = await createDatabaseRow(alice, aTable, { title: "a2" });
    await changeRowRelations(alice, aTable, a1.id, pair2.ownerProperty.id, { add: [b1.id] });
    await changeRowRelations(alice, aTable, a2.id, pair2.ownerProperty.id, { add: [b1.id] });
    const a1After = await getDatabaseRow(alice, aTable, a1.id);
    const a2After = await getDatabaseRow(alice, aTable, a2.id);
    assert.deepEqual(a1After?.relations?.[pair2.ownerProperty.id].items ?? [], []);
    assert.deepEqual(a2After?.relations?.[pair2.ownerProperty.id].items.map((x) => x.id), [b1.id]);
  });
});

describe("查找引用", () => {
  it("求值、公式引用与跨表循环检测", async () => {
    const bTable = await createTable("查找目标", [selectField()]);
    const target = await createDatabaseRow(alice, bTable, { title: "bt", properties: { s: "o1" } });
    const aTable = await createTable("查找来源");
    const pair = await createRelationPair(alice, aTable, { targetDatabaseId: bTable, name: "目标" });
    await appendFields(aTable, [
      { id: "lk", name: "目标状态", type: "lookup", lookup: { relationPropertyId: pair.ownerProperty.id, targetPropertyId: "s" } },
      { id: "echo", name: "状态回显", type: "formula", formula: { expression: 'prop("lk")', resultType: "text" } },
    ]);
    const row = await createDatabaseRow(alice, aTable, { title: "at" });
    const linked = await changeRowRelations(alice, aTable, row.id, pair.ownerProperty.id, { add: [target.id] });
    assert.deepEqual(linked.lookups?.lk, { type: "select", values: ["进行中"] });
    assert.equal(linked.computed?.echo, "进行中");

    const bState = await schemaState(bTable);
    const bLookup: FieldDefinition = {
      id: "bl",
      name: "回查",
      type: "lookup",
      lookup: { relationPropertyId: pair.inverseProperty.id, targetPropertyId: "lk" },
    };
    await saveProps(alice, bTable, [...(bState.properties as unknown as FieldDefinition[]), bLookup], bState.views);
    const aState = await schemaState(aTable);
    const cyclic = (aState.properties as unknown as FieldDefinition[]).map((p) =>
      p.id === "lk" ? { ...p, lookup: { relationPropertyId: pair.ownerProperty.id, targetPropertyId: "bl" } } : p,
    );
    await expectDatabaseError(saveProps(alice, aTable, cyclic, aState.views), 422, "DATABASE_FORMULA_CYCLE");
  });
});

describe("系统字段锁、目标搜索与网址", () => {
  it("full 系统字段不能软删；纯视图保存仍可通过", async () => {
    const table = await createTable("系统锁表", [selectField()]);
    const cur = await schemaState(table);
    const locked = (cur.properties as unknown as FieldDefinition[]).map((p) => (p.id === "s" ? { ...p, system: { key: "status", lock: "full" as const } } : p));
    await db.databaseSchema.update({ where: { documentId: table }, data: { properties: JSON.stringify(locked) } });
    const softDeleted = locked.map((p) => (p.id === "s" ? { ...p, deletedAt: DELETED } : p));
    await expectDatabaseError(saveProps(alice, table, softDeleted, cur.views), 422, "SCHEMA_INVALID");
    await saveProps(alice, table, locked, [{ ...cur.views[0], widths: { s: 240 } }]);
  });

  it("searchRelationTargets 支持标题过滤、limit/hasMore、不可见目标与未知字段", async () => {
    const targetTable = await createTable("搜索目标");
    for (let i = 0; i < 4; i++) await createDatabaseRow(alice, targetTable, { title: `Alpha ${i}` });
    await createDatabaseRow(alice, targetTable, { title: "Beta" });
    const source = await createTable("搜索来源");
    const pair = await createRelationPair(alice, source, { targetDatabaseId: targetTable, name: "目标" });
    const filtered = await searchRelationTargets(alice, source, { propertyId: pair.ownerProperty.id, q: "alpha", limit: 3 });
    assert.equal(filtered.accessible, true);
    assert.equal(filtered.items.length, 3);
    assert.equal(filtered.hasMore, true);
    assert.ok(filtered.items.every((x) => x.title.startsWith("Alpha")));
    await expectDatabaseError(searchRelationTargets(alice, source, { propertyId: "missing" }), 404);

    const secretTarget = await createTable("机密目标", [], ids.secret, bob);
    await createDatabaseRow(bob, secretTarget, { title: "secret" });
    const publicSource = await createTable("跨权限来源", [], ids.team, bob);
    const secretPair = await createRelationPair(bob, publicSource, { targetDatabaseId: secretTarget, name: "机密目标" });
    const denied = await searchRelationTargets(alice, publicSource, { propertyId: secretPair.ownerProperty.id });
    assert.deepEqual(denied, { items: [], hasMore: false, accessible: false });
  });

  it("本站绝对链接落成 /docs/<id>；相对文档路径接受，缺斜杠的 docs/ 拒绝", async () => {
    const table = await createTable("网址表", [{ id: "u", name: "链接", type: "url" }]);
    const row = await createDatabaseRow(alice, table, { title: "u" });
    const updated = await updateDatabaseRow(alice, table, row.id, { properties: { u: "https://oa.example.com/docs/abc" } }, { origins: ["https://oa.example.com"] });
    assert.equal(updated.properties.u, "/docs/abc");
    const direct = await updateDatabaseRow(alice, table, row.id, { properties: { u: "/docs/abc" } }, { origins: ["https://oa.example.com"] });
    assert.equal(direct.properties.u, "/docs/abc");
    await expectDatabaseError(updateDatabaseRow(alice, table, row.id, { properties: { u: "docs/abc" } }, { origins: ["https://oa.example.com"] }), 422, "PROPERTY_INVALID");
  });
});
