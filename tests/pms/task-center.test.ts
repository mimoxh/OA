// 统一任务中心前端接缝：Base 关联选择器（所属项目下拉 / 清空即独立任务）的增删逻辑与 searchRelationTargets 对接、
// 关联胶囊跳转、消息来源胶囊的宿主渲染钩子，以及 /pms/tasks、/pms/tasks/[id] 的手机端返回层级
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BaseCell } from "@/components/base/cells/base-cell";
import { BaseCellHostProvider, type BaseCellHost } from "@/components/base/cells/cell-host";
import { defaultRelationHref, isNoopChange, relationClear, relationToggle } from "@/components/base/lib/relation-picker";
import { createBaseTableClient } from "@/components/base/lib/table-client";
import { parentRoute, parentRoutes, resolveBack, routeKey } from "@/components/mobile/route-parent";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";

const PROJECT_FIELD: FieldDefinition = {
  id: "sys_project",
  name: "所属项目",
  type: "relation",
  system: { key: "projectId", lock: "schema" },
  relation: { databaseId: "pms.project", tableKind: "base", limit: "one", pairedPropertyId: "", owner: true },
};
const MULTI_FIELD: FieldDefinition = { id: "rel", name: "关联文档", type: "relation", relation: { databaseId: "db1", pairedPropertyId: "", owner: true } };
const SOURCE_FIELD: FieldDefinition = { id: "sys_imSource", name: "消息来源", type: "im_source", system: { key: "imSource", lock: "full" } };

const row = (extra: Partial<RowDTO> = {}): RowDTO => ({
  id: "t1",
  title: "任务",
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

function render(def: FieldDefinition, r: RowDTO, host: BaseCellHost = {}) {
  const cell = createElement(BaseCell, {
    row: r,
    def,
    table: { tableKind: "base", tableRef: "pms.task" },
    members: [],
    relatedDatabases: {},
    canWrite: true,
    onUpdateProperty: () => {},
    onUpdateRelation: () => {},
  });
  return renderToStaticMarkup(createElement(BaseCellHostProvider, { value: host }, cell));
}

describe("关联选择器的增删", () => {
  it("单值关联（所属项目）：选新项目即替换，重复点选当前项目不做任何事，清空即移出", () => {
    assert.deepEqual(relationToggle(PROJECT_FIELD, ["p1"], "p2"), { add: ["p2"], remove: ["p1"] });
    assert.deepEqual(relationToggle(PROJECT_FIELD, [], "p2"), { add: ["p2"], remove: [] });
    const noop = relationToggle(PROJECT_FIELD, ["p1"], "p1");
    assert.equal(isNoopChange(noop), true, "避免误触把任务移出项目");
    assert.deepEqual(relationClear(["p1"]), { add: [], remove: ["p1"] });
  });

  it("多值关联逐个勾选 / 取消", () => {
    assert.deepEqual(relationToggle(MULTI_FIELD, ["a"], "b"), { add: ["b"], remove: [] });
    assert.deepEqual(relationToggle(MULTI_FIELD, ["a", "b"], "a"), { add: [], remove: ["a"] });
  });

  it("关联胶囊默认跳转：Base 项目 / 任务打开业务页，云文档关联打开文档，未知的 Base 表不可点", () => {
    assert.equal(defaultRelationHref(PROJECT_FIELD, "p1"), "/pms/projects/p1");
    assert.equal(defaultRelationHref({ relation: { ...PROJECT_FIELD.relation!, databaseId: "pms.task" } }, "t9"), "/pms/tasks/t9");
    assert.equal(defaultRelationHref({ relation: { ...PROJECT_FIELD.relation!, databaseId: "pms.milestone" } }, "m1"), null);
    assert.equal(defaultRelationHref(MULTI_FIELD, "d1"), "/docs/d1");
  });

  it("searchRelationTargets 按字段 / 关键字 / 行范围请求 relation-targets，表的固定范围一并带上", async () => {
    const urls: string[] = [];
    const fetchStub = (async (input: RequestInfo | URL) => {
      urls.push(String(input));
      return new Response(JSON.stringify({ items: [{ id: "p1", title: "官网改版", icon: "🚀" }] }), { status: 200 });
    }) as typeof fetch;
    const client = createBaseTableClient("pms", "task", { projectId: "p0" }, { fetch: fetchStub });
    const items = await client.searchRelationTargets!("sys_milestone", "一期", { standalone: "1" });
    assert.deepEqual(items, [{ id: "p1", title: "官网改版", icon: "🚀" }]);
    const url = new URL(urls[0], "http://x.test");
    assert.equal(url.pathname, "/api/base/pms/task/relation-targets");
    assert.deepEqual(Object.fromEntries(url.searchParams), { fieldId: "sys_milestone", q: "一期", projectId: "p0", standalone: "1" });
  });
});

describe("BaseCell 宿主接缝", () => {
  it("所属项目：有项目时渲染可点击的项目胶囊，为空时显示宿主给的「独立任务」占位", () => {
    const linked = render(PROJECT_FIELD, row({ relations: { sys_project: { items: [{ id: "p1", title: "官网改版", icon: "🚀" }], total: 1 } } }));
    assert.match(linked, /href="\/pms\/projects\/p1"/);
    assert.match(linked, /官网改版/);
    const empty = render(PROJECT_FIELD, row({ relations: { sys_project: { items: [], total: 0 } } }), { relationEmptyLabel: (f) => (f.id === "sys_project" ? "独立任务" : null) });
    assert.match(empty, /独立任务/);
  });

  it("消息来源：宿主提供 renderImSource 时交给宿主渲染（任务中心按查看者解析会话名 · 发送人）", () => {
    const r = row({ imSource: { conversationId: "c1", messageId: "m1", visible: true } });
    assert.match(render(SOURCE_FIELD, r), /href="\/messages\/c1"/, "缺省仍是回到会话的链接");
    const hosted = render(SOURCE_FIELD, r, { renderImSource: (x) => createElement("span", { "data-hosted": x.id }, "💬 交付群 · bob") });
    assert.match(hosted, /data-hosted="t1"/);
    assert.doesNotMatch(hosted, /\/messages\/c1/);
  });

  it("开启「双击标题打开」后标题按钮带提示，并保留「打开」按钮", () => {
    const html = renderToStaticMarkup(
      createElement(
        BaseCellHostProvider,
        { value: { openRowOnTitleDoubleClick: true } },
        createElement(BaseCell, {
          row: row(),
          def: { id: "sys_title", name: "标题", type: "title" },
          table: { tableKind: "base", tableRef: "pms.task" },
          members: [],
          relatedDatabases: {},
          canWrite: true,
          onUpdateTitle: () => {},
          onUpdateProperty: () => {},
          onUpdateRelation: () => {},
          onOpenRow: () => {},
        }),
      ),
    );
    assert.match(html, /单击编辑标题，双击打开详情/);
    assert.match(html, /data-row-open="t1"/);
  });
});

describe("手机端返回层级", () => {
  it("任务中心 → PMS 首页；任务永久链接 → 任务中心，也接受退回「我的任务」", () => {
    assert.deepEqual(parentRoutes("/pms/tasks"), ["/pms", "/work"]);
    assert.equal(parentRoute("/pms/tasks/t1"), "/pms/tasks");
    assert.equal(parentRoute("/pms/tasks/t1?deliverable=v2"), "/pms/tasks");
    assert.deepEqual(resolveBack("/pms/tasks/t1", ["/pms/my-tasks", "/pms/tasks/t1"]), { kind: "history" });
    assert.deepEqual(resolveBack("/pms/tasks/t1", ["/pms/tasks/t1"]), { kind: "replace", href: "/pms/tasks" });
  });

  it("任务中心 / 我的任务上的任务抽屉（?task=）退回同一页并保留视图参数", () => {
    assert.equal(parentRoute("/pms/tasks?view=preset_all&task=t1&deliverable=v1"), "/pms/tasks?view=preset_all");
    assert.equal(parentRoute("/pms/my-tasks?task=t1"), "/pms/my-tasks");
    assert.equal(routeKey("/pms/tasks?view=x&task=t1"), "/pms/tasks?task=t1");
    assert.equal(parentRoute("/pms/projects/p1?task=t1&view=base"), "/pms/projects/p1?view=base");
  });
});
