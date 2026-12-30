// BaseWorkspace 的静态渲染：小表与今天一致、大表窗口化、服务端模式的新字段类型与个人视图
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { BaseWorkspace } from "@/components/base/base-workspace";
import type { WorkspaceClient, WorkspacePayload } from "@/components/base/lib/table-client";
import type { FieldDefinition, RowDTO, ViewDefinition, ViewType } from "@/lib/base/core/types";
import { formatDate } from "@/lib/format";

const tableView = {
  id: "v1",
  name: "表格",
  type: "table" as const,
  filters: [],
  sorts: [],
  hiddenPropertyIds: [],
  propertyOrder: [] as string[],
  widths: {},
};

const row = (id: string, extra: Partial<RowDTO> = {}): RowDTO => ({
  id,
  title: `行${id}`,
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

function payload(rows: RowDTO[], fields: FieldDefinition[], views: WorkspacePayload["views"], mode: "doc" | "base"): WorkspacePayload {
  return {
    table: {
      tableKind: mode,
      tableRef: mode === "doc" ? "doc1" : "pms.task",
      name: "测试表",
      icon: null,
      source: mode === "doc" ? "doc" : "entity",
      entityKey: null,
      appKey: mode === "base" ? "pms" : null,
      fields,
      revision: 1,
      rowAcl: {},
      canWrite: true,
      canManage: true,
    },
    views,
    members: [
      { id: "u1", name: "张三", avatar: null },
      { id: "u2", name: "李四", avatar: null },
    ] as unknown as WorkspacePayload["members"],
    relatedTables: {},
    page: { rows, total: rows.length, nextCursor: null },
    currentUserId: "u1",
  };
}

function fakeClient(mode: "client" | "server"): WorkspaceClient {
  return {
    mode,
    features: {
      personalViews: mode === "server",
      viewTypes: ["table", "board", "calendar", "gallery"] as readonly ViewType[],
      fieldTypes: ["text"],
      multiPerson: mode === "server",
      trashRows: mode === "client",
    },
    table: { tableKind: mode === "client" ? "doc" : "base", tableRef: "t" },
    load: () => Promise.reject(new Error("not needed")),
    query: () => Promise.reject(new Error("not needed")),
    getRows: () => Promise.resolve([]),
    createRow: () => Promise.reject(new Error("not needed")),
    updateRow: () => Promise.reject(new Error("not needed")),
    removeRows: () => Promise.resolve([]),
    saveView: (v: ViewDefinition) => Promise.resolve(v),
    removeView: () => Promise.resolve(),
    saveFields: () => Promise.reject(new Error("not needed")),
  } as unknown as WorkspaceClient;
}

const count = (html: string, needle: string) => html.split(needle).length - 1;

describe("BaseWorkspace 渲染", () => {
  it("云文档形态（client 模式 3 行）：行、视图页签齐全，不启用窗口化，无草稿条", () => {
    const fields: FieldDefinition[] = [
      { id: "title", name: "标题", type: "title" },
      { id: "t1", name: "文本", type: "text" },
    ];
    const pl = payload([row("r1"), row("r2"), row("r3")], fields, [{ ...tableView }], "doc");
    const html = renderToStaticMarkup(
      createElement(BaseWorkspace, { client: fakeClient("client"), initialPayload: pl }),
    );
    assert.equal(count(html, "data-db-row="), 3);
    assert.ok(html.includes("data-view-tab=\"v1\""), "有视图页签");
    assert.ok(!html.includes("data-db-virtual"), "小表不窗口化");
    assert.ok(!html.includes("data-view-draft-bar"), "干净视图无草稿条");
  });

  it("2 万行（client 模式）：启用窗口化，DOM 里只有几十行，底部垫片存在", () => {
    const fields: FieldDefinition[] = [{ id: "title", name: "标题", type: "title" }];
    const rows = Array.from({ length: 20_000 }, (_, i) => row(`r${i}`));
    const pl = payload(rows, fields, [{ ...tableView }], "doc");
    const html = renderToStaticMarkup(
      createElement(BaseWorkspace, { client: fakeClient("client"), initialPayload: pl }),
    );
    assert.ok(html.includes('data-db-virtual="true"'), "启用窗口化");
    assert.ok(count(html, "data-db-row=") < 80, `渲染行数=${count(html, "data-db-row=")}`);
    assert.ok(html.includes('data-db-spacer="bottom"'), "底部垫片");
  });

  it("服务端模式：系统锁 / 自动编号 / 多位人员 / 消息来源 / 预置与个人视图", () => {
    const fields: FieldDefinition[] = [
      { id: "title", name: "标题", type: "title" },
      { id: "status", name: "状态", type: "select", system: { key: "status", lock: "full" }, options: [] },
      { id: "code", name: "编号", type: "autonumber" },
      { id: "owners", name: "负责人", type: "person", person: { multiple: true } },
      { id: "src", name: "来源", type: "im_source" },
    ];
    const rows = [
      row("r1", {
        code: "TSK-12",
        properties: { owners: ["u1", "u2"] },
        imSource: { conversationId: "conv1", messageId: null, visible: true },
      }),
    ];
    const views: WorkspacePayload["views"] = [
      { ...tableView, preset: true },
      { ...tableView, id: "v2", name: "我的", scope: "personal", ownerId: "u1" },
    ];
    const pl = payload(rows, fields, views, "base");
    const html = renderToStaticMarkup(
      createElement(BaseWorkspace, {
        client: fakeClient("server"),
        initialPayload: pl,
        rowHref: () => null,
      }),
    );
    assert.ok(html.includes("data-db-col-lock=\"status\""), "系统字段锁标记");
    assert.ok(html.includes("TSK-12"), "自动编号");
    assert.ok(html.includes("张三") && html.includes("李四"), "多位人员都渲染");
    assert.ok(html.includes("查看来源对话"), "消息来源链接");
    assert.ok(html.includes('data-view-scope="personal"'), "个人视图页签标记");
  });

  it("宿主限定行范围且范围内没有行：用宿主的说明代替加载提示和空表格，页签和工具栏还在；不受限的视图照常显示", () => {
    const fields: FieldDefinition[] = [
      { id: "title", name: "标题", type: "title" },
      { id: "status", name: "状态", type: "select", options: [{ id: "DOING", name: "进行中", color: "blue" }] },
    ];
    const views: WorkspacePayload["views"] = [{ ...tableView }, { ...tableView, id: "v2", name: "看板", type: "board", groupPropertyId: "status" }];
    const render = (rows: RowDTO[] | null, initialViewId = "v1") =>
      renderToStaticMarkup(
        createElement(BaseWorkspace, {
          client: rows ? fakeClient("server") : { ...fakeClient("server"), load: () => new Promise<never>(() => {}) },
          initialPayload: rows ? payload(rows, fields, views, "base") : undefined,
          initialViewId,
          rowFilters: (v) => (v.type === "board" ? [] : [{ propertyId: "status", operator: "equals", value: "DOING" }]),
          emptyState: "当前没有进行中的任务",
        }),
      );
    const empty = render([]);
    assert.equal(count(empty, "当前没有进行中的任务"), 1);
    assert.ok(!empty.includes("暂无匹配的记录"));
    assert.ok(empty.includes('data-view-tab="v2"') && empty.includes("搜索记录"), "还能切视图、搜索");
    const loading = render(null);
    assert.ok(loading.includes("当前没有进行中的任务") && !loading.includes("正在加载"));
    for (const html of [render([row("r1", { properties: { status: "DOING" } })]), render([], "v2")]) assert.ok(!html.includes("当前没有进行中的任务"));
    assert.ok(render([], "v2").includes('data-board-col="DOING"'));
  });

  it("新建入口由宿主决定：缺省工具栏和视图里都有；inline 只留视图里的；none 一个都没有，表格和看板照常显示", () => {
    const fields: FieldDefinition[] = [
      { id: "title", name: "标题", type: "title" },
      { id: "status", name: "状态", type: "select", options: [{ id: "DOING", name: "进行中", color: "blue" }] },
    ];
    const views: WorkspacePayload["views"] = [{ ...tableView }, { ...tableView, id: "v2", name: "看板", type: "board", groupPropertyId: "status" }];
    const entries = (createEntry: "all" | "inline" | "none" | undefined) => {
      const [table, board] = ["v1", "v2"].map((initialViewId) =>
        renderToStaticMarkup(
          createElement(BaseWorkspace, {
            client: fakeClient("server"),
            initialPayload: payload([row("r1", { properties: { status: "DOING" } })], fields, views, "base"),
            initialViewId,
            createEntry,
          }),
        ),
      );
      assert.ok(table.includes('data-db-row="r1"') && board.includes('data-board-card="r1"'));
      return {
        toolbar: count(table, "新建</button>"),
        table: count(table, "新建记录</button>"),
        board: count(board, 'title="在此列新建记录"'),
      };
    };
    assert.deepEqual(entries(undefined), { toolbar: 1, table: 1, board: 2 });
    assert.deepEqual(entries("inline"), { toolbar: 0, table: 1, board: 2 });
    assert.deepEqual(entries("none"), { toolbar: 0, table: 0, board: 0 });
  });

  describe("拖拽排序与拖动改日期", () => {
    const fields: FieldDefinition[] = [
      { id: "title", name: "标题", type: "title" },
      { id: "status", name: "状态", type: "select", options: [{ id: "DOING", name: "进行中", color: "blue" }] },
      { id: "start", name: "开始日期", type: "date" },
      { id: "due", name: "截止日期", type: "date" },
    ];
    const today = formatDate(new Date());
    const dated = { properties: { status: "DOING", start: today, due: today } };
    const readonly = { canEdit: false } as RowDTO["perms"];
    const render = (rows: RowDTO[], view: Partial<ViewDefinition> = {}, client: Partial<WorkspaceClient> = { moveRow: () => Promise.reject(new Error("not needed")) }) =>
      renderToStaticMarkup(
        createElement(BaseWorkspace, {
          client: { ...fakeClient("server"), ...client, features: { ...fakeClient("server").features, viewTypes: ["table", "board", "calendar", "gallery", "gantt"] } } as WorkspaceClient,
          initialPayload: payload(rows, fields, [{ ...tableView, ...view } as WorkspacePayload["views"][number]], "base"),
        }),
      );
    const handles = (html: string) => [...html.matchAll(/<span[^>]*data-db-row-handle="[^>]*>/g)].map((m) => m[0]);

    it("手柄：只有可编辑的行有，只有手柄可拖，手机上不显示", () => {
      const html = render([row("r1"), row("r2", { perms: readonly })]);
      const [handle, ...rest] = handles(html);
      assert.equal(rest.length, 0);
      assert.ok(handle.includes('data-db-row-handle="r1"') && handle.includes('draggable="true"') && handle.includes("max-md:hidden"));
      assert.ok(handle.includes('aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"'));
      assert.ok(!/<tr[^>]*draggable/.test(html), "整行不可拖，单元格里还能选中文字");
    });

    it("数据源不支持手动排序时没有手柄", () => {
      assert.equal(handles(render([row("r1")], {}, {})).length, 0);
    });

    it("视图有排序：手柄禁用并说明原因，给出「清除排序」", () => {
      const html = render([row("r1")], { sorts: [{ propertyId: "due", direction: "asc" }] });
      const [handle] = handles(html);
      assert.ok(handle.includes('draggable="false"') && handle.includes('aria-disabled="true"'));
      assert.ok(handle.includes("当前按「截止日期」排序，清除排序后可手动调整"));
      assert.ok(html.includes("data-reorder-hint") && html.includes("清除排序</button>"));
      assert.ok(!render([row("r1")]).includes("data-reorder-hint"));
    });

    it("大表窗口化时手柄数与渲染的行数一致", () => {
      const html = render(Array.from({ length: 2_000 }, (_, i) => row(`r${i}`)));
      assert.ok(html.includes('data-db-virtual="true"'));
      assert.equal(handles(html).length, count(html, "data-db-row="));
    });

    it("看板、日历、甘特：只读的行不能拖", () => {
      const rows = [row("r1", dated), row("r2", { ...dated, perms: readonly })];
      const board = render(rows, { type: "board", groupPropertyId: "status" });
      assert.deepEqual([...board.matchAll(/data-board-card="(\w+)"[^>]*draggable="(\w+)"/g)].map((m) => [m[1], m[2]]), [["r1", "true"], ["r2", "false"]]);
      const calendar = render(rows, { type: "calendar", datePropertyId: "due" });
      assert.equal(count(calendar, 'draggable="true"'), 1);
      const gantt = render(rows, { type: "gantt", datePropertyId: "start", endDatePropertyId: "due" });
      assert.deepEqual([count(gantt, 'data-gantt-edge="start"'), count(gantt, 'data-gantt-edge="end"')], [1, 1]);
    });
  });
});
