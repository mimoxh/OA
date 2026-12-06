// 多维表格引擎（Base）的公共契约：表引用、字段 / 视图类型、内置应用模板、实时事件、单元格注册表与任务链接。纯函数，不连数据库
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BUILTIN_APP_TEMPLATES, isBuiltinAppKey, PMS_APP_TEMPLATE } from "@/lib/base/core/builtin-apps";
import {
  BASE_EXTRA_FIELD_TYPES,
  baseTableRef,
  FIELD_TYPE_LABEL,
  FIELD_TYPES,
  isBaseKey,
  isDocPropertyType,
  isReadonlyFieldType,
  parseBaseTableRef,
  TABLE_KINDS,
  VIEW_TYPES,
  type DeliverableSummary,
  type FieldDefinition,
  type RowDTO,
  type TableRef,
} from "@/lib/base/core/types";
import { PROPERTY_TYPES } from "@/lib/docs/database/types";
import { getTaskHref } from "@/lib/pms/links";
import { IN_PROJECT, isProjectTask, requireProjectTask } from "@/lib/pms/task-project";
import { BASE_CHANGED_EVENT, isBaseChangedEvent, isRefChangedEvent, REF_CHANGED_EVENT } from "@/lib/realtime/events";
import { BASE_CELLS, baseCellValue, hasBaseCell } from "@/components/base/cells/registry";

const TABLE: TableRef = { tableKind: "base", tableRef: "pms.task" };
const row = (extra: Partial<RowDTO> = {}): RowDTO => ({
  id: "row1",
  title: "行",
  icon: null,
  cover: null,
  sortOrder: 0,
  properties: {},
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  relations: {},
  computed: {},
  ...extra,
});
const field = (id: string, type: FieldDefinition["type"]): FieldDefinition => ({ id, name: id, type });
const DELIVERABLE: DeliverableSummary = {
  latestVersionId: "dv3",
  version: 3,
  versionLabel: "V3",
  fileName: "方案 <终稿>.pdf",
  ext: "pdf",
  family: "pdf",
  mediaType: "application/pdf",
  size: 2048,
  note: null,
  createdById: "u1",
  createdAt: "2026-01-02T00:00:00.000Z",
  totalVersions: 3,
};

describe("任务链接 getTaskHref 与项目内任务守卫", () => {
  it("项目内任务指向项目页的任务抽屉，独立任务指向独立任务页", () => {
    assert.equal(getTaskHref({ id: "t1", projectId: "p1" }), "/pms/projects/p1?task=t1");
    assert.equal(getTaskHref({ id: "t1", projectId: null }), "/pms/tasks/t1");
    assert.equal(getTaskHref({ id: "t1" }), "/pms/tasks/t1");
    assert.equal(getTaskHref({ id: "t1", projectId: "" }), "/pms/tasks/t1");
  });

  it("isProjectTask / requireProjectTask 把独立任务与不存在的任务一样对待；IN_PROJECT 只查项目内任务", () => {
    assert.equal(isProjectTask({ projectId: "p1" }), true);
    assert.equal(isProjectTask({ projectId: null }), false);
    assert.equal(isProjectTask({ projectId: "p1", project: { name: "项目" } }), true);
    assert.equal(isProjectTask({ project: null }), false);
    assert.equal(isProjectTask({ projectId: null, project: null }), false);
    const task = { id: "t1", projectId: "p1" as string | null, project: { name: "项目" } as { name: string } | null };
    const narrowed = requireProjectTask(task);
    const projectId: string = narrowed.projectId;
    assert.equal(projectId, "p1");
    assert.equal(narrowed.project.name, "项目");
    assert.throws(() => requireProjectTask({ ...task, projectId: null, project: null }), /任务不存在/);
    assert.throws(() => requireProjectTask(null), /任务不存在/);
    assert.throws(() => requireProjectTask(undefined), /任务不存在/);
    assert.deepEqual(IN_PROJECT, { projectId: { not: null } });
  });
});

describe("表引用与字段 / 视图类型", () => {
  it("Base 表引用是 <appKey>.<tableKey>，解析时拒绝不合法的写法", () => {
    assert.equal(baseTableRef("pms", "task"), "pms.task");
    assert.deepEqual(parseBaseTableRef("pms.task"), { appKey: "pms", tableKey: "task" });
    assert.deepEqual(parseBaseTableRef(baseTableRef("app_1a", "work_item2")), { appKey: "app_1a", tableKey: "work_item2" });
    for (const bad of ["", "pms", "pms.", ".task", "pms.task.extra", "PMS.task", "pms.Task", "1pms.task", "pms.ta-sk", "pms. task", "pms/task"]) {
      assert.equal(parseBaseTableRef(bad), null, bad);
    }
    assert.equal(isBaseKey("pms"), true);
    assert.equal(isBaseKey("a_1"), true);
    for (const bad of ["", "_a", "1a", "A", "a.b", "a-b"]) assert.equal(isBaseKey(bad), false, bad);
    assert.deepEqual([...TABLE_KINDS], ["doc", "base"]);
  });

  it("字段类型在云文档多维表格的基础上新增 5 种，每种都有中文名称；视图类型新增甘特图", () => {
    assert.deepEqual([...BASE_EXTRA_FIELD_TYPES], ["lookup", "autonumber", "deliverable", "created_by", "im_source"]);
    assert.deepEqual([...FIELD_TYPES], [...PROPERTY_TYPES, ...BASE_EXTRA_FIELD_TYPES]);
    assert.equal(new Set(FIELD_TYPES).size, FIELD_TYPES.length);
    for (const t of FIELD_TYPES) assert.match(FIELD_TYPE_LABEL[t], /[一-龥]/, t);
    assert.deepEqual(Object.keys(FIELD_TYPE_LABEL).sort(), [...FIELD_TYPES].sort());
    for (const t of PROPERTY_TYPES) assert.equal(isDocPropertyType(t), true, t);
    for (const t of BASE_EXTRA_FIELD_TYPES) assert.equal(isDocPropertyType(t), false, t);
    for (const t of ["lookup", "autonumber", "created_by", "im_source", "formula", "rollup", "created_time"] as const) assert.equal(isReadonlyFieldType(t), true, t);
    for (const t of ["text", "deliverable", "person", "relation"] as const) assert.equal(isReadonlyFieldType(t), false, t);
    assert.ok(VIEW_TYPES.includes("gantt"));
    assert.ok(VIEW_TYPES.includes("table"));
  });
});

describe("内置应用模板", () => {
  it("项目管理应用登记任务、项目、里程碑、工时四张实体表，表引用与实体键一致", () => {
    assert.equal(BUILTIN_APP_TEMPLATES.pms, PMS_APP_TEMPLATE);
    assert.equal(PMS_APP_TEMPLATE.key, "pms");
    assert.equal(PMS_APP_TEMPLATE.kind, "builtin");
    assert.equal(PMS_APP_TEMPLATE.moduleKey, "pms");
    assert.deepEqual(PMS_APP_TEMPLATE.tables.map((t) => t.key), ["task", "project", "milestone", "timelog"]);
    for (const t of PMS_APP_TEMPLATE.tables) {
      assert.equal(t.source, "entity");
      assert.equal(t.entityKey, baseTableRef(PMS_APP_TEMPLATE.key, t.key));
      assert.deepEqual(parseBaseTableRef(t.entityKey ?? ""), { appKey: "pms", tableKey: t.key });
    }
    for (const [key, template] of Object.entries(BUILTIN_APP_TEMPLATES)) {
      assert.equal(template.key, key);
      assert.equal(isBaseKey(key), true);
      assert.ok(template.version >= 1);
      assert.equal(new Set(template.tables.map((t) => t.key)).size, template.tables.length, "表 key 在应用内唯一");
      for (const t of template.tables) assert.equal(isBaseKey(t.key), true, t.key);
    }
  });

  it("isBuiltinAppKey 只认登记过的应用，不受对象原型上的属性影响", () => {
    assert.equal(isBuiltinAppKey("pms"), true);
    for (const key of ["crm", "", "toString", "constructor", "__proto__"]) assert.equal(isBuiltinAppKey(key), false, key);
  });
});

describe("实时事件 base.changed / ref.changed", () => {
  it("base.changed 带表引用与受影响的行 id；字段缺失或类型不对时不通过守卫", () => {
    assert.equal(BASE_CHANGED_EVENT, "base.changed");
    const ok = { type: "base.changed", tableKind: "base", tableRef: "pms.task", rowIds: ["t1", "t2"], at: "2026-01-01T00:00:00.000Z" };
    assert.equal(isBaseChangedEvent(ok), true);
    assert.equal(isBaseChangedEvent({ ...ok, tableKind: "doc", rowIds: [] }), true);
    assert.equal(isBaseChangedEvent({ ...ok, type: "ai.changed" }), false);
    assert.equal(isBaseChangedEvent({ ...ok, tableKind: "sheet" }), false);
    assert.equal(isBaseChangedEvent({ ...ok, tableRef: 1 }), false);
    assert.equal(isBaseChangedEvent({ ...ok, rowIds: "t1" }), false);
    assert.equal(isBaseChangedEvent({ ...ok, rowIds: ["t1", 2] }), false);
    assert.equal(isBaseChangedEvent({ type: "base.changed" }), false);
  });

  it("ref.changed 把被引用对象放在 ref 字段里（type 已是事件名）", () => {
    assert.equal(REF_CHANGED_EVENT, "ref.changed");
    assert.equal(isRefChangedEvent({ type: "ref.changed", ref: { type: "doc", id: "d1" } }), true);
    assert.equal(isRefChangedEvent({ type: "ref.changed", ref: { type: "doc" } }), false);
    assert.equal(isRefChangedEvent({ type: "ref.changed", ref: null }), false);
    assert.equal(isRefChangedEvent({ type: "ref.changed", id: "d1" }), false);
    assert.equal(isRefChangedEvent({ type: "base.changed", ref: { type: "doc", id: "d1" } }), false);
  });
});

describe("扩展单元格注册表", () => {
  it("链接与交付物字段由扩展单元格渲染，其余字段类型不在注册表里", () => {
    assert.deepEqual(Object.keys(BASE_CELLS).sort(), ["deliverable", "url"]);
    assert.equal(hasBaseCell("url"), true);
    assert.equal(hasBaseCell("deliverable"), true);
    for (const t of ["text", "relation", "lookup", "im_source"] as const) assert.equal(hasBaseCell(t), false, t);
  });

  it("baseCellValue 按字段类型从行数据里取值", () => {
    assert.equal(baseCellValue("url", field("link", "url"), row({ properties: { link: "/docs/abc" } })), "/docs/abc");
    assert.equal(baseCellValue("url", field("link", "url"), row({ properties: { link: "" } })), null);
    assert.equal(baseCellValue("url", field("link", "url"), row({ properties: { link: 12 } })), null);
    assert.equal(baseCellValue("url", field("link", "url"), row()), null);
    assert.equal(baseCellValue("deliverable", field("file", "deliverable"), row({ deliverables: { file: DELIVERABLE } })), DELIVERABLE);
    assert.equal(baseCellValue("deliverable", field("file", "deliverable"), row({ deliverables: { other: DELIVERABLE } })), null);
    assert.equal(baseCellValue("deliverable", field("file", "deliverable"), row()), null);
  });

  it("链接单元格只把安全的地址渲染成链接：站内链接不开新窗口，站外链接带 noopener，危险地址当普通文字", () => {
    const render = (value: string | null) =>
      renderToStaticMarkup(createElement(BASE_CELLS.url, { table: TABLE, field: field("link", "url"), row: row(), value, editable: false }));
    assert.equal(render(null), "");
    assert.equal(render("   "), "");
    const internal = render("/docs/abc");
    assert.match(internal, /<a href="\/docs\/abc"/);
    assert.doesNotMatch(internal, /target=/);
    const external = render("https://example.com/a?b=1");
    assert.match(external, /<a href="https:\/\/example\.com\/a\?b=1"/);
    assert.match(external, /target="_blank"/);
    assert.match(external, /rel="noopener noreferrer"/);
    for (const bad of ["javascript:alert(1)", "//evil.example.com", "data:text/html,<b>x</b>"]) {
      const html = render(bad);
      assert.doesNotMatch(html, /<a /, bad);
      assert.doesNotMatch(html, /<b>/, bad);
    }
  });

  it("交付物单元格展示最新版本的文件名与版本号，文件名按文字转义", () => {
    // W4 交付物列落地后单元格不再是占位实现：空值时可编辑态渲染「+ 提交交付物」按钮，只读态渲染 —
    const render = (value: DeliverableSummary | null, editable = true) =>
      renderToStaticMarkup(createElement(BASE_CELLS.deliverable, { table: TABLE, field: field("file", "deliverable"), row: row(), value, editable }));
    assert.match(render(null), /提交交付物/);
    assert.match(render(null, false), /—/);
    const html = render(DELIVERABLE);
    assert.match(html, /方案 &lt;终稿&gt;\.pdf/);
    assert.match(html, />V3</);
    assert.doesNotMatch(html, /<终稿>/);
  });
});
