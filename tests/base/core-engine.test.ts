import assert from "node:assert/strict";
import { describe, it } from "node:test";
import * as core from "@/lib/base/core";
import * as csvCompat from "@/lib/docs/database/csv";
import * as dateCellsCompat from "@/lib/docs/database/date-cells";
import * as engine from "@/lib/docs/database/engine";
import * as formulaCompat from "@/lib/docs/database/formula";
import * as typedInputCompat from "@/lib/docs/database/typed-input";
import type { DatabaseRow, DatabaseView, PersonOption } from "@/lib/docs/database/types";
import type { FieldDefinition } from "@/lib/base/core/types";

const member = (id: string, name = id): PersonOption => ({ id, name, avatarColor: "blue", title: null });
const members = [member("u1", "Alice"), member("u2", "Bob"), member("u3", "Carol")];
const title: FieldDefinition = { id: "t", name: "名称", type: "title" };
const text: FieldDefinition = { id: "x", name: "文本", type: "text" };
const multiPerson: FieldDefinition = { id: "pm", name: "协作人", type: "person", person: { multiple: true } };
const singlePerson: FieldDefinition = { id: "ps", name: "负责人", type: "person" };
const lookupField: FieldDefinition = { id: "lk", name: "查找", type: "lookup", lookup: { relationPropertyId: "rel", targetPropertyId: "s" } };
const relationField: FieldDefinition = { id: "rel", name: "关联", type: "relation", relation: { databaseId: "db2", pairedPropertyId: "back", owner: true } };
const autoField: FieldDefinition = { id: "au", name: "编号", type: "autonumber", autonumber: { prefix: "TSK-" } };

const view = (filters: DatabaseView["filters"] = [], sorts: DatabaseView["sorts"] = []): DatabaseView => ({
  id: "v",
  name: "视图",
  type: "table",
  filters,
  sorts,
  hiddenPropertyIds: [],
  propertyOrder: [],
  widths: {},
});

function row(id: string, properties: DatabaseRow["properties"] = {}, extra: Partial<DatabaseRow> = {}): DatabaseRow {
  return {
    id,
    title: id,
    icon: null,
    cover: null,
    sortOrder: Number(id.replace(/\D/g, "")) || 0,
    properties,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

describe("核心字段：多选人员", () => {
  it("校验、规整、取值与 @me 筛选", () => {
    assert.equal(core.validatePropertyValue(multiPerson, ["u1", "u2"]), null);
    assert.match(core.validatePropertyValue(singlePerson, ["u1"]) ?? "", /必须为成员 ID/);
    assert.deepEqual(core.normalizeRowValues([multiPerson], { pm: ["u1", "u1", "u2"] }), { pm: ["u1", "u2"] });
    assert.deepEqual(core.cellValue(row("r1", { pm: ["u1", "u2"] }), multiPerson), ["u1", "u2"]);
    assert.equal(core.cellValue(row("r1", { ps: "u1" }), singlePerson), "u1");

    const rows = [
      row("r1", { pm: ["u1", "u2"] }),
      row("r2", { pm: ["u2"] }),
      row("r3", { pm: [] }),
      row("r4", { ps: "u1" }),
    ];
    const props = [title, multiPerson, singlePerson];
    const run = (operator: string, viewerUserId?: string, field = "pm") =>
      core.evaluateView(rows, props, view([{ propertyId: field, operator: operator as never, value: "@me" }]), { viewerUserId }).map((r) => r.id);
    assert.deepEqual(run("contains", "u1"), ["r1"]);
    assert.deepEqual(run("not_contains", "u1"), ["r2", "r3", "r4"]);
    assert.deepEqual(run("equals", "u1"), []);
    assert.deepEqual(run("is_empty", "u1"), ["r3", "r4"]);
    assert.deepEqual(run("is_not_empty", "u1"), ["r1", "r2"]);
    assert.deepEqual(run("contains"), []);
    assert.deepEqual(run("not_contains"), ["r1", "r2", "r3", "r4"]);
    assert.deepEqual(run("equals", "u1", "ps"), ["r4"]);
  });

  it("分组进入多个人员桶；拖动值按多选处理", () => {
    const rows = [row("r1", { pm: ["u1", "u2"] }), row("r2", { pm: [] })];
    const groups = core.groupRows(rows, multiPerson, members);
    assert.deepEqual(groups.find((g) => g.key === "u1")?.rows.map((r) => r.id), ["r1"]);
    assert.deepEqual(groups.find((g) => g.key === "u2")?.rows.map((r) => r.id), ["r1"]);
    assert.deepEqual(groups.find((g) => g.key === null)?.rows.map((r) => r.id), ["r2"]);
    assert.deepEqual(core.groupMoveValue(multiPerson, ["u1", "u2"], "u1", "u3"), ["u2", "u3"]);
    assert.equal(core.groupMoveValue(multiPerson, ["u1"], "u1", null), null);
  });
});

describe("核心字段：类型化输入", () => {
  const ctx = { members, meId: "u1" };

  it("多选人员接受数组和分隔字符串，单选仍只接受一人", () => {
    assert.deepEqual(core.coerceCellInput(multiPerson, ["我", "Bob"], ctx), ["u1", "u2"]);
    assert.deepEqual(core.coerceCellInput(multiPerson, "我、Bob", ctx), ["u1", "u2"]);
    assert.equal(core.coerceCellInput(singlePerson, "@me", ctx), "u1");
    assert.throws(() => core.coerceCellInput(singlePerson, "Alice、Bob", ctx), core.CellInputError);
  });

  it("人员筛选的「我」有 meId 时换成成员 id，没有时保留动态 @me；兼容别名", () => {
    assert.deepEqual(core.coerceFilter([singlePerson], { field: "负责人", op: "equals", value: "我" }, ctx), { propertyId: "ps", operator: "equals", value: "u1" });
    assert.deepEqual(core.coerceFilter([singlePerson], { field: "负责人", op: "equals", value: "我" }, { members }), { propertyId: "ps", operator: "equals", value: "@me" });
    assert.deepEqual(core.coerceFilter([text], { field: "文本", op: "does_not_contain", value: "abc" }, ctx), { propertyId: "x", operator: "not_contains", value: "abc" });
  });

  it("查找引用与自动编号不可写", () => {
    assert.equal(core.isWritableProperty(lookupField), false);
    assert.equal(core.isWritableProperty(autoField), false);
    assert.throws(() => core.coerceRowInput([title, lookupField], { 查找: "x" }, ctx), /只读或关联字段/);
    assert.throws(() => core.coerceRowInput([title, autoField], { 编号: "x" }, ctx), /只读或关联字段/);
  });
});

describe("核心字段：关联数量上限", () => {
  it("one 替换、many 累积", () => {
    assert.deepEqual(core.resolveRelationChange("one", ["a"], { add: ["b"] }), { ids: ["b"], added: ["b"], removed: ["a"] });
    assert.deepEqual(core.resolveRelationChange("one", ["a"], { add: ["b", "c"] }).ids, ["c"]);
    assert.deepEqual(core.resolveRelationChange("one", ["a"], { remove: ["a"] }).ids, []);
    assert.deepEqual(core.resolveRelationChange("many", ["a"], { add: ["b"] }).ids, ["a", "b"]);
    assert.deepEqual(core.resolveRelationChange(undefined, ["a"], { add: ["b"] }).ids, ["a", "b"]);
  });
});

describe("核心字段：查找引用", () => {
  const props = [title, text, relationField, lookupField];
  const rows = [
    row("r1", {}, { lookups: { lk: { type: "select", values: ["进行中"] } } }),
    row("r2", {}, { lookups: { lk: { type: "select", values: ["alpha", "beta"] } } }),
  ];

  it("单元格取值、筛选、搜索与 CSV 都使用查找文本", () => {
    assert.equal(core.cellValue(rows[0], lookupField), "进行中");
    assert.deepEqual(core.cellValue(rows[1], lookupField), ["alpha", "beta"]);
    assert.equal(core.cellText(rows[1], lookupField), "alpha, beta");
    assert.deepEqual(core.evaluateView(rows, props, view([{ propertyId: "lk", operator: "contains", value: "进行" }])).map((r) => r.id), ["r1"]);
    assert.deepEqual(core.evaluateView(rows, props, view(), { search: "beta" }).map((r) => r.id), ["r2"]);
    const csv = core.serializeDatabaseCsv(props, rows, members);
    assert.match(csv, /进行中/);
    assert.match(csv, /alpha, beta/);
  });

  it("表结构校验拒绝缺配置与关联字段不存在；查找不能直接写入", () => {
    const vs = [view()];
    assert.match(core.validateDatabaseSchema([title, { ...lookupField, lookup: undefined }], vs) ?? "", /缺少配置/);
    assert.match(core.validateDatabaseSchema([title, lookupField], vs) ?? "", /引用的关联字段不存在/);
    assert.match(core.validatePropertyValue(lookupField, "x") ?? "", /不能直接写入/);
    const fa: FieldDefinition = { id: "fa", name: "A", type: "formula", formula: { expression: 'prop("fb")', resultType: "text" } };
    const fb: FieldDefinition = { id: "fb", name: "B", type: "formula", formula: { expression: 'prop("fa")', resultType: "text" } };
    assert.match(core.validateDatabaseSchema([title, fa, fb], vs) ?? "", /循环依赖/);
  });
});

describe("核心字段：自动编号", () => {
  it("格式化、解析、最大值与序列键", () => {
    assert.equal(core.formatAutonumber({ prefix: "TSK-" }, 1), "TSK-1");
    assert.equal(core.formatAutonumber({ prefix: "TSK-", width: 3 }, 7), "TSK-007");
    assert.equal(core.formatAutonumber({ scope: { relationPropertyId: "r", prefixField: "p", emptyPrefix: "TASK" } }, 12, "PRJ-001"), "PRJ-001-12");
    assert.equal(core.formatAutonumber({ scope: { relationPropertyId: "r", prefixField: "p", emptyPrefix: "TASK" } }, 12), "TASK-12");
    assert.equal(core.parseAutonumber("TSK-007", "TSK-"), 7);
    assert.equal(core.parseAutonumber("TSK-7a", "TSK-"), null);
    assert.equal(core.parseAutonumber("PRJ-001-12", "PRJ-"), null);
    assert.equal(core.maxAutonumber(["TSK-2", "x", "TSK-10"], "TSK-"), 10);
    assert.equal(core.autonumberSequenceKey("doc:d", "f"), "base:autonumber:doc:d:f");
    assert.equal(core.autonumberSequenceKey("doc:d", "f", "PRJ-"), "base:autonumber:doc:d:f:PRJ-");
  });

  it("allocateAutonumbers 连续分配并用已有最大值做种子", async () => {
    const store = new Map<string, number>();
    const client = {
      sequence: {
        findUnique: async ({ where }: { where: { key: string } }) => {
          const value = store.get(where.key);
          return value === undefined ? null : { key: where.key, value };
        },
        upsert: async ({ where, create, update }: { where: { key: string }; create: { key: string; value: number }; update: { value: { increment: number } } }) => {
          const value = store.has(where.key) ? store.get(where.key)! + update.value.increment : create.value;
          store.set(where.key, value);
          return { key: where.key, value };
        },
      },
    } as unknown as Parameters<typeof core.allocateAutonumbers>[0];
    assert.equal(await core.allocateAutonumbers(client, "k1", 1), 1);
    assert.equal(await core.allocateAutonumbers(client, "k2", 3, async () => 41), 42);
    assert.equal(await core.allocateAutonumbers(client, "k2", 1), 45);
    assert.equal(core.validatePropertyValue(autoField, "HACK"), null);
    assert.deepEqual(core.normalizeRowValues([autoField], { au: "HACK" }), {});
  });
});

describe("核心字段：系统字段保护锁", () => {
  const locked: FieldDefinition = {
    id: "st",
    name: "状态",
    type: "select",
    options: [{ id: "o1", name: "待开始", color: "gray" }],
    system: { key: "status", lock: "full" },
  };
  const vs = [view()];
  const withTitle = (fields: FieldDefinition[]) => [title, ...fields];
  const check = (prev: FieldDefinition[], next: FieldDefinition[], allow = false) => core.validateDatabaseSchema(next, vs, prev, { allowSystemChanges: allow });

  it("full 禁止删除、改类型、改名与更换选项 id；选项改名保留 id 可以通过", () => {
    const prev = withTitle([locked]);
    assert.match(check(prev, withTitle([{ ...locked, deletedAt: "2026-01-01" }])) ?? "", /不能删除/);
    assert.match(check(prev, [title]) ?? "", /不能删除/);
    assert.match(check(prev, withTitle([{ ...locked, type: "text" }])) ?? "", /不能更改类型/);
    assert.match(check(prev, withTitle([{ ...locked, name: "新状态" }])) ?? "", /不能重命名/);
    assert.match(check(prev, withTitle([{ ...locked, options: [{ id: "o2", name: "待开始", color: "gray" }] }])) ?? "", /不能增删选项或更换选项 ID/);
    assert.equal(check(prev, withTitle([{ ...locked, options: [{ id: "o1", name: "进行中", color: "blue" }] }])), null);
  });

  it("schema 允许改名和选项编辑但禁止删除 / 改类型；system 标记不能增删改", () => {
    const schemaLock: FieldDefinition = { ...locked, system: { key: "status", lock: "schema" } };
    const prev = withTitle([schemaLock]);
    assert.equal(check(prev, withTitle([{ ...schemaLock, name: "流程状态" }])), null);
    assert.equal(check(prev, withTitle([{ ...schemaLock, options: [...(schemaLock.options ?? []), { id: "o2", name: "完成", color: "green" }] }])), null);
    assert.match(check(prev, withTitle([{ ...schemaLock, deletedAt: "2026-01-01" }])) ?? "", /不能删除/);
    assert.match(check(prev, withTitle([{ ...schemaLock, type: "text" }])) ?? "", /不能更改类型/);
    const noSystem: FieldDefinition = { ...schemaLock, system: undefined };
    assert.match(check(prev, withTitle([noSystem])) ?? "", /系统标记不能修改/);
    assert.match(check(withTitle([text]), withTitle([{ ...text, system: { key: "x", lock: "full" } }])) ?? "", /不能改成系统字段/);
    assert.equal(check(prev, withTitle([{ ...schemaLock, deletedAt: "2026-01-01" }]), true), null);
    assert.equal(core.validateDatabaseSchema(withTitle([schemaLock]), [{ ...view(), widths: { st: 200 } }], prev), null);
  });
});

describe("核心字段：网址", () => {
  it("规范化站内文档链接、外部网址与危险输入", () => {
    assert.equal(core.normalizeUrlValue("/docs/abc123"), "/docs/abc123");
    assert.equal(core.normalizeUrlValue("https://oa.example.com/docs/abc?x=1#h", { origins: ["https://oa.example.com"] }), "/docs/abc?x=1#h");
    assert.equal(core.normalizeUrlValue("https://other.example.com/docs/abc", { origins: ["https://oa.example.com"] }), "https://other.example.com/docs/abc");
    assert.equal(core.normalizeUrlValue("docs/abc"), null);
    assert.equal(core.normalizeUrlValue("example.com/a"), "example.com/a");
    assert.equal(core.normalizeUrlValue("/etc/passwd"), null);
    assert.equal(core.normalizeUrlValue("//evil.com"), null);
    assert.equal(core.normalizeUrlValue("javascript:alert(1)"), null);
    assert.equal(core.urlHref("/docs/abc"), "/docs/abc");
    assert.equal(core.urlHref("example.com"), "https://example.com");
    assert.equal(core.isUrlValue("/docs/abc"), true);
    assert.equal(core.validatePropertyValue({ id: "u", name: "链接", type: "url" }, "/docs/abc"), null);
  });
});

describe("兼容层", () => {
  it("旧路径导出的就是核心模块里的同一批函数对象", () => {
    assert.equal(engine.evaluateView, core.evaluateView);
    assert.equal(engine.validateDatabaseSchema, core.validateDatabaseSchema);
    assert.equal(engine.viewColumns, core.viewColumns);
    assert.equal(typedInputCompat.coerceRowInput, core.coerceRowInput);
    assert.equal(csvCompat.parseCsv, core.parseCsv);
    assert.equal(csvCompat.serializeDatabaseCsv, core.serializeDatabaseCsv);
    assert.equal(formulaCompat.evaluateFormula, core.evaluateFormula);
    assert.equal(dateCellsCompat.parseDateCell, core.parseDateCell);
    assert.ok(core.allocateAutonumbers);
  });
});
