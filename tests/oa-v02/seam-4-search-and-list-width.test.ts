// Seam 4 / T08 + T09：项目应用统一的搜索框（SearchBox）与 /messages 会话列表宽度拖拽。
// T08：每个搜索位都是同一个常驻搜索框（清空按钮 + 键盘），/pms* 顶栏不再出现全局搜索触发器；
// T09：会话行去掉悬停「…」按钮，ContextPanel 按 opt-in 的 resize 规格渲染分隔条（role=separator）。
// 组件 / 纯模块还不存在，按 loadModule 动态引入让每个用例独立红；像素与拖拽效果在 cdp/search-and-list-width.mjs 里验。
import "../oa-5tasks/setup-db";
import { drainAfterTasks, renderNode, renderPage, setSessionUser } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import ProjectsPage from "@/app/(app)/pms/page";
import ProjectPage from "@/app/(app)/pms/projects/[id]/page";
import TasksPage from "@/app/(app)/pms/tasks/page";
import MyTasksPage from "@/app/(app)/pms/my-tasks/page";
import TaskPage from "@/app/(app)/pms/tasks/[id]/page";
import MessagesLayout from "@/app/(app)/messages/layout";
import ContactsPage from "@/app/(app)/contacts/page";
import { BaseWorkspace } from "@/components/base/base-workspace";
import { ContextPanel } from "@/components/shell/context-panel";
import { TopBar } from "@/components/ui/page";
import { ConversationList } from "@/components/im/conversation-list";
import { buildConversationMenuItems } from "@/components/im/im-menu-items";
import { normalizeActionItems, toSheetActions } from "@/components/ui/action-menu";
import { seedConversation } from "@/components/im/store";
import type { WorkspaceClient, WorkspacePayload, WorkspaceView } from "@/components/base/lib/table-client";
import type { FieldDefinition, RowDTO, ViewDefinition, ViewType } from "@/lib/base/core/types";
import type { ConversationDTO } from "@/lib/im/types";
import { db } from "@/lib/db";
import { all, byAttr, classesOf, loadModule, shownOn, textOf, type El } from "../oa-5tasks/support";

type User = { id: string; name: string };

// ── 尚未存在的模块的类型面（与规格一致；实现出来之前 loadModule 先红） ──
type SearchBoxModule = {
  SearchBox: (props: { value: string; onChange: (value: string) => void; onSubmit?: () => void; placeholder: string; className?: string }) => ReactNode;
};
type PanelResize = { storageKey: string; label: string; defaultWidth: number; minWidth: number; maxWidth: number; minContentWidth: number };
type PanelResizeModule = {
  panelWidthRange: (spec: PanelResize, available: number | null) => { min: number; max: number };
  fitPanelWidth: (width: number, range: { min: number; max: number }) => number;
  parsePanelWidth: (raw: string | null, spec: PanelResize) => number | null;
  panelWidthForKey: (key: string, shift: boolean, width: number, range: { min: number; max: number }) => number | null;
};
type ListPanelModule = { MESSAGE_LIST_PANEL: PanelResize };

const LIST_PANEL: PanelResize = { storageKey: "oa.im.listWidth", label: "调整会话列表宽度", defaultWidth: 256, minWidth: 220, maxWidth: 480, minContentWidth: 400 };

let pm: User;
let projectId = "";
let taskId = "";

const noop = () => {};

async function makeRole(key: string, permissions: string[]) {
  return db.role.create({ data: { key, name: key, permissions: JSON.stringify(permissions), permVersion: 2, dataScopes: JSON.stringify({ pms: "ALL" }) } });
}
async function makeUser(key: string, roleId: string): Promise<User> {
  const row = await db.user.create({ data: { email: `${key}@s4sl.test`, name: key, passwordHash: "x", roleId } });
  return { id: row.id, name: row.name };
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  const role = await makeRole("t08-pm", ["pms:view", "pms:write", "pms:manage"]);
  pm = await makeUser("搜索验收负责人", role.id);
  projectId = (
    await db.project.create({
      data: {
        code: "T08ALP",
        name: "Alpha 搜索目标项目",
        ownerId: pm.id,
        status: "ACTIVE",
        members: { create: [{ userId: pm.id, role: "owner" }] },
      },
    })
  ).id;
  await db.project.create({
    data: { code: "T08BET", name: "Beta 无关项目", ownerId: pm.id, status: "ACTIVE", members: { create: [{ userId: pm.id, role: "owner" }] } },
  });
  taskId = (
    await db.task.create({
      data: { no: 1, projectId, title: "搜索验收任务", status: "TODO", priority: "MEDIUM", reporterId: pm.id, assigneeId: pm.id },
    })
  ).id;
});

after(async () => {
  setSessionUser(null);
  await drainAfterTasks();
  await db.$disconnect();
});

// ── T08a：SearchBox 本身的静态结构 ──

describe("T08a SearchBox 组件", () => {
  const load = () => loadModule<SearchBoxModule>("@/components/ui/search-box", ["SearchBox"]);

  it("空值：输入框 role=searchbox、aria-label 取 placeholder、enterKeyHint=search，没有清空按钮", async () => {
    const { SearchBox } = await load();
    const root = renderNode(createElement(SearchBox, { value: "", onChange: noop, placeholder: "搜索任务" }));
    const boxes = byAttr(root, "data-search-box");
    assert.equal(boxes.length, 1, "根元素应带 data-search-box");
    const input = all(boxes[0], (e) => e.tag === "input")[0];
    assert.ok(input, "应有输入框");
    assert.equal(input.attrs.type, "text");
    assert.equal(input.attrs.role, "searchbox");
    assert.equal(input.attrs["aria-label"], "搜索任务");
    assert.equal(input.attrs.placeholder, "搜索任务");
    assert.equal(input.attrs.enterkeyhint, "search");
    assert.equal(all(root, (e) => e.attrs["aria-label"] === "清空搜索").length, 0, "空值不应渲染清空按钮");
  });

  it("有值：渲染 aria-label「清空搜索」的按钮", async () => {
    const { SearchBox } = await load();
    const root = renderNode(createElement(SearchBox, { value: "报表", onChange: noop, placeholder: "搜索任务" }));
    const clears = all(root, (e) => e.tag === "button" && e.attrs["aria-label"] === "清空搜索");
    assert.equal(clears.length, 1);
    const input = all(root, (e) => e.tag === "input")[0];
    assert.equal(input.attrs.value, "报表");
  });
});

// ── T08b：BaseWorkspace 的 searchPlaceholder ──

const field: FieldDefinition = { id: "title", name: "标题", type: "title" };
const wsRow = (id: string): RowDTO => ({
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
});
const wsView = (id: string, name: string, type: ViewType = "table"): WorkspaceView => ({
  id,
  name,
  type,
  preset: true,
  scope: "shared",
  filters: [],
  sorts: [],
  hiddenPropertyIds: [],
  propertyOrder: [],
  widths: {},
});

function workspacePayload(): WorkspacePayload {
  return {
    table: { tableKind: "base", tableRef: "pms.task", name: "任务", icon: null, source: "entity", entityKey: "pms.task", appKey: "pms", fields: [field], revision: 1, rowAcl: {}, canWrite: true, canManage: true },
    views: [wsView("preset_all", "全部任务")],
    members: [],
    relatedTables: {},
    page: { rows: [wsRow("r1")], total: 1, nextCursor: null },
    currentUserId: "u1",
  };
}

function workspaceClient(): WorkspaceClient {
  return {
    mode: "server",
    features: { personalViews: true, viewTypes: ["table", "board"] as const, fieldTypes: ["text"], multiPerson: true, trashRows: false },
    table: { tableKind: "base", tableRef: "t" },
    load: () => Promise.reject(new Error("not needed")),
    query: () => Promise.reject(new Error("not needed")),
    getRows: () => Promise.resolve([]),
    createRow: () => Promise.reject(new Error("not needed")),
    updateRow: () => Promise.reject(new Error("not needed")),
    removeRows: () => Promise.resolve([]),
    saveView: (view: ViewDefinition) => Promise.resolve(view),
    removeView: () => Promise.resolve(),
    saveFields: () => Promise.reject(new Error("not needed")),
  } as unknown as WorkspaceClient;
}

function renderWorkspace(extraProps: Record<string, unknown> = {}): El {
  const component = BaseWorkspace as unknown as (props: Record<string, unknown>) => ReactNode;
  return renderNode(createElement(component, { client: workspaceClient(), initialPayload: workspacePayload(), ...extraProps }));
}

describe("T08b BaseWorkspace 搜索框", () => {
  it("传 searchPlaceholder：恰好一个 [data-search-box]，桌面与手机都可见、不在弹层或隐藏容器里", () => {
    const root = renderWorkspace({ searchPlaceholder: "搜索任务" });
    const boxes = byAttr(root, "data-search-box");
    assert.equal(boxes.length, 1, "工具栏应只有一个搜索框");
    assert.ok(shownOn(boxes[0], "desktop"), "桌面应可见");
    assert.ok(shownOn(boxes[0], "mobile"), "手机应可见");
    const input = all(boxes[0], (e) => e.tag === "input")[0];
    assert.equal(input?.attrs.placeholder, "搜索任务");
  });

  it("不传 searchPlaceholder（云文档数据库）：仍是今天的「搜索记录...」输入框，没有 data-search-box", () => {
    const root = renderWorkspace();
    assert.equal(byAttr(root, "data-search-box").length, 0);
    const legacy = all(root, (e) => e.tag === "input" && e.attrs.placeholder === "搜索记录...");
    assert.equal(legacy.length, 1, "无 searchPlaceholder 时标记必须保持原样");
  });
});

// ── T08c/d/e：/pms 各页面的真实渲染 ──

describe("T08c /pms 项目列表搜索", () => {
  it("一个 [data-search-box] 双端可见；?q=Alp 时输入框值是 Alp，列表只剩匹配项目", async () => {
    const page = await renderPage(pm.id, ProjectsPage, { pathname: "/pms", search: { q: "Alp" } });
    const boxes = byAttr(page, "data-search-box");
    assert.equal(boxes.length, 1, "/pms 应只有一个搜索框");
    assert.ok(shownOn(boxes[0], "desktop") && shownOn(boxes[0], "mobile"), "双端都应可见");
    const input = all(boxes[0], (e) => e.tag === "input")[0];
    assert.equal(input?.attrs.value, "Alp", "URL 里的 q 应回填进输入框");
    assert.equal(input?.attrs.placeholder, "搜索项目名称或编码");
    const text = textOf(page);
    assert.ok(text.includes("Alpha 搜索目标项目"), "匹配项目应在列表里");
    assert.ok(!text.includes("Beta 无关项目"), "不匹配项目应被过滤");
  });
});

describe("T08d 项目页手机任务列表搜索", () => {
  it("手机任务列表的搜索框 placeholder 是「搜索任务标题」，手机可见", async () => {
    const page = await renderPage(pm.id, ProjectPage, { pathname: `/pms/projects/${projectId}`, params: { id: projectId } });
    const boxes = byAttr(page, "data-search-box").filter((box) => all(box, (e) => e.tag === "input" && e.attrs.placeholder === "搜索任务标题").length > 0);
    assert.ok(boxes.length >= 1, "手机任务列表应有「搜索任务标题」搜索框");
    assert.ok(shownOn(boxes[0], "mobile"), "手机布局下应可见");
  });
});

describe("T08e 项目应用里没有顶栏全局搜索触发器", () => {
  it("/pms、项目页、/pms/tasks、/pms/my-tasks、/pms/tasks/<id> 都没有 [data-topbar-search]", async () => {
    const pages: [string, El][] = [
      ["/pms", await renderPage(pm.id, ProjectsPage, { pathname: "/pms" })],
      ["项目页", await renderPage(pm.id, ProjectPage, { pathname: `/pms/projects/${projectId}`, params: { id: projectId } })],
      ["/pms/tasks", await renderPage(pm.id, TasksPage, { pathname: "/pms/tasks" })],
      ["/pms/my-tasks", await renderPage(pm.id, MyTasksPage, { pathname: "/pms/my-tasks" })],
      ["/pms/tasks/<id>", await renderPage(pm.id, TaskPage, { pathname: `/pms/tasks/${taskId}`, params: { id: taskId } })],
    ];
    for (const [name, page] of pages) assert.equal(byAttr(page, "data-topbar-search").length, 0, `${name} 不应有顶栏搜索触发器`);
  });

  it("项目应用之外（含撞脸的 /pmsx）触发器照常在、桌面可见", () => {
    for (const pathname of ["/work", "/crm/customers", "/messages", "/pmsx"]) {
      const root = renderNode(createElement(TopBar, { crumbs: [{ label: "测试" }] }), pathname);
      const triggers = byAttr(root, "data-topbar-search");
      assert.equal(triggers.length, 1, `${pathname} 应恰好一个触发器`);
      assert.ok(shownOn(triggers[0], "desktop"), `${pathname} 桌面应可见`);
    }
  });
});

// ── T09f/g：会话行没有「…」按钮，菜单内容不变 ──

function mkConv(overrides: Partial<ConversationDTO> = {}): ConversationDTO {
  return {
    id: "conv-1",
    type: "DIRECT",
    name: "李娜",
    peerRemark: null,
    avatarColor: "#2383e2",
    botKey: null,
    bizType: null,
    bizId: null,
    bizHref: null,
    bizLabel: null,
    peerId: "u-peer",
    peerLastReadSeq: 0,
    peerIsBot: false,
    peerBotKind: null,
    memberCount: 2,
    role: "MEMBER",
    lastSeq: 5,
    lastReadSeq: 5,
    unread: 0,
    pinned: false,
    muted: false,
    lastMessage: null,
    lastMessageAt: "2026-12-05T10:00:00.000Z",
    createdAt: "2026-12-05T09:00:00.000Z",
    ...overrides,
  };
}

describe("T09f 会话列表行结构", () => {
  it("三行会话：行内没有任何 <button>、没有 aria-haspopup=menu / 「会话操作」，链接与未读角标还在", () => {
    seedConversation(mkConv({ id: "t09-conv-direct", name: "直连会话" }));
    seedConversation(mkConv({ id: "t09-conv-group", type: "GROUP", name: "群聊会话", peerId: null, memberCount: 5 }));
    seedConversation(mkConv({ id: "t09-conv-unread", type: "GROUP", name: "置顶未读群", peerId: null, memberCount: 4, pinned: true, muted: true, unread: 3, lastSeq: 9, lastReadSeq: 6 }));
    const root = renderNode(createElement(ConversationList), "/messages");
    const rows = byAttr(root, "data-conv-row");
    assert.equal(rows.length, 3, "应渲染三行会话");
    for (const row of rows) {
      assert.equal(all(row, (e) => e.tag === "button").length, 0, `行 ${row.attrs["data-conv-row"]} 内不应有任何按钮`);
      assert.equal(all(row, (e) => e.attrs["aria-haspopup"] === "menu" || e.attrs["aria-label"] === "会话操作").length, 0, "行内不应有菜单触发器");
      const link = all(row, (e) => e.tag === "a")[0];
      assert.ok(link?.attrs.href?.startsWith("/messages/"), "行链接还在");
    }
    const unreadRow = rows.find((r) => r.attrs["data-conv-row"] === "t09-conv-unread")!;
    assert.equal(byAttr(unreadRow, "data-conv-unread").length, 1, "未读角标还在");
  });
});

describe("T09g 会话菜单内容（右键与长按同源）", () => {
  const labelsOf = (items: ReturnType<typeof normalizeActionItems>) =>
    items.filter((i): i is Extract<(typeof items)[number], { kind?: "item" }> => i.kind === undefined || i.kind === "item").map((i) => i.label);

  it("未读群聊：置顶会话 / 免打扰 / 标记为已读 / 从列表移除 / 退出群聊；ActionSheet 同一组动作", () => {
    const conv = mkConv({ type: "GROUP", name: "菜单验收群", peerId: null, memberCount: 6, unread: 2, lastSeq: 9, lastReadSeq: 7 });
    const items = normalizeActionItems(
      buildConversationMenuItems({
        conv,
        canUseAi: true,
        onTogglePin: noop,
        onToggleMute: noop,
        onMarkRead: noop,
        onMarkUnread: noop,
        onHide: noop,
        onLeaveGroup: noop,
      }),
    );
    assert.deepEqual(labelsOf(items), ["置顶会话", "免打扰", "标记为已读", "从列表移除", "退出群聊"]);
    const sheet = toSheetActions(items, noop);
    assert.deepEqual(sheet.actions.map((a) => a.label), ["置顶会话", "免打扰", "标记为已读", "从列表移除", "退出群聊"]);
  });
});

// ── T09h：ContextPanel 的 resize 分隔条 ──

function renderPanel(extraProps: Record<string, unknown> = {}): El {
  const component = ContextPanel as unknown as (props: Record<string, unknown>) => ReactNode;
  return renderNode(createElement(component, { title: "消息", ...extraProps }, createElement("div", null, "内容")));
}

describe("T09h ContextPanel resize", () => {
  it("传 resize=MESSAGE_LIST_PANEL：一个分隔条，aria 齐全、tabindex 0、桌面可见手机隐藏、aria-controls 指向 aside 的 id", async () => {
    const { MESSAGE_LIST_PANEL } = await loadModule<ListPanelModule>("@/components/im/list-panel", ["MESSAGE_LIST_PANEL"]);
    assert.deepEqual(MESSAGE_LIST_PANEL, LIST_PANEL);
    const root = renderPanel({ resize: MESSAGE_LIST_PANEL });
    const separators = byAttr(root, "data-panel-resize");
    assert.equal(separators.length, 1, "应恰好一个分隔条");
    const sep = separators[0];
    assert.equal(sep.attrs.role, "separator");
    assert.equal(sep.attrs["aria-orientation"], "vertical");
    assert.equal(sep.attrs["aria-label"], "调整会话列表宽度");
    assert.equal(sep.attrs["aria-valuenow"], "256", "服务端首帧应是默认宽度");
    assert.equal(sep.attrs["aria-valuemin"], "220");
    assert.equal(sep.attrs["aria-valuemax"], "480");
    assert.equal(sep.attrs.tabindex, "0");
    assert.ok(shownOn(sep, "desktop"), "桌面应可见");
    assert.ok(!shownOn(sep, "mobile"), "手机应隐藏");
    const aside = all(root, (e) => e.tag === "aside")[0];
    assert.ok(aside?.attrs.id, "aside 应有 id");
    assert.equal(sep.attrs["aria-controls"], aside.attrs.id, "aria-controls 应指向 aside");
  });

  it("不传 resize：没有分隔条，面板类名仍含 w-[256px]（既有页面不变）", () => {
    const root = renderPanel();
    assert.equal(byAttr(root, "data-panel-resize").length, 0);
    const aside = all(root, (e) => e.tag === "aside")[0];
    assert.ok(classesOf(aside).includes("w-[256px]"), "不传 resize 时宽度类名保持原样");
  });
});

// ── T09i：只有 /messages 布局接线 resize ──

describe("T09i 页面接线", () => {
  it("MessagesLayout 服务端渲染：会话列表面板带出分隔条（resize 已接线）", async () => {
    setSessionUser(pm.id);
    let node: ReactNode;
    try {
      node = await MessagesLayout({ children: createElement("div", null, "会话内容") } as never);
    } finally {
      setSessionUser(null);
    }
    const root = renderNode(node, "/messages");
    const separators = byAttr(root, "data-panel-resize");
    assert.equal(separators.length, 1, "/messages 布局应渲染出宽度分隔条");
    assert.equal(separators[0].attrs["aria-label"], "调整会话列表宽度");
  });

  it("通讯录页：没有分隔条", async () => {
    const page = await renderPage(pm.id, ContactsPage, { pathname: "/contacts" });
    assert.equal(byAttr(page, "data-panel-resize").length, 0, "通讯录不应有分隔条");
  });
});

// ── T09j：panel-resize 纯函数 ──

describe("T09j panel-resize 纯函数", () => {
  const load = () => loadModule<PanelResizeModule>("@/components/shell/panel-resize", ["panelWidthRange", "fitPanelWidth", "parsePanelWidth", "panelWidthForKey"]);

  it("panelWidthRange：available 为 null 取 maxWidth；否则 available - minContentWidth 夹进 [minWidth, maxWidth]", async () => {
    const { panelWidthRange } = await load();
    assert.deepEqual(panelWidthRange(LIST_PANEL, null), { min: 220, max: 480 });
    assert.deepEqual(panelWidthRange(LIST_PANEL, 1368), { min: 220, max: 480 });
    assert.deepEqual(panelWidthRange(LIST_PANEL, 696), { min: 220, max: 296 });
    assert.deepEqual(panelWidthRange(LIST_PANEL, 500), { min: 220, max: 220 });
  });

  it("fitPanelWidth：取整并夹进区间", async () => {
    const { fitPanelWidth } = await load();
    const range = { min: 220, max: 480 };
    assert.equal(fitPanelWidth(219.6, range), 220);
    assert.equal(fitPanelWidth(300.4, range), 300);
    assert.equal(fitPanelWidth(900, range), 480);
  });

  it("parsePanelWidth：缺失 / 垃圾 / 非有限 / 非正数都是 null；否则取整并夹进 [minWidth, maxWidth]", async () => {
    const { parsePanelWidth } = await load();
    for (const raw of [null, "", "abc", "NaN", "-5", "0"] as const) assert.equal(parsePanelWidth(raw, LIST_PANEL), null, JSON.stringify(raw));
    assert.equal(parsePanelWidth("9999", LIST_PANEL), 480);
    assert.equal(parsePanelWidth("10", LIST_PANEL), 220);
    assert.equal(parsePanelWidth("333.4", LIST_PANEL), 333);
  });

  it("panelWidthForKey：方向键 ±16（Shift ±48）、Home/End 到端点、其它键 null，始终夹紧", async () => {
    const { panelWidthForKey } = await load();
    const range = { min: 220, max: 480 };
    assert.equal(panelWidthForKey("ArrowRight", false, 256, range), 272);
    assert.equal(panelWidthForKey("ArrowLeft", false, 256, range), 240);
    assert.equal(panelWidthForKey("ArrowRight", true, 256, range), 304);
    assert.equal(panelWidthForKey("ArrowLeft", false, 224, range), 220);
    assert.equal(panelWidthForKey("Home", false, 256, range), 220);
    assert.equal(panelWidthForKey("End", false, 256, range), 480);
    assert.equal(panelWidthForKey("a", false, 256, range), null);
  });
});
