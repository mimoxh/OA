// 顶部常驻搜索栏（Web 顶栏与桌面顶栏共用一份范围和关键词）与 /messages 卡片宽度。
// 静态标记和范围规则在这里验；输入、回车、切页签和像素宽度在真实浏览器里走查。
import "../oa-5tasks/setup-db";
import { drainAfterTasks, renderNode, renderPage, setSessionUser } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, afterEach, before, describe, it } from "node:test";
import { createElement, type ReactNode } from "react";
import ProjectPage from "@/app/(app)/pms/projects/[id]/page";
import { BaseWorkspace } from "@/components/base/base-workspace";
import { DesktopTopBar } from "@/components/desktop/desktop-topbar";
import { CardView } from "@/components/im/card-view";
import { RefPreviewCard, setRefPreview, TaskRefCard } from "@/components/im/ref-preview";
import { RealtimeProvider } from "@/components/realtime/provider";
import { TopBar } from "@/components/ui/page";
import type { Card, RefPreview } from "@/lib/im/types";
import { db } from "@/lib/db";
import { all, byAttr, classesOf, loadModule, shownOn, textOf, type El } from "../oa-5tasks/support";

type Scope = { id: string; label: string; placeholder: string; filterable: boolean };
type State = { query: string; global: boolean; scope: Scope | null };
type Store = {
  registerSearchScope: (scope: Scope) => () => void;
  setSearchQuery: (query: string) => void;
  setSearchGlobal: (global: boolean) => void;
  resetSearch: () => void;
  getSearchState: () => State;
  searchesPage: (state: State) => boolean;
  scopedQuery: (state: State, id: string) => string;
};
type Bar = { DesktopShell: (props: { desktop: boolean; children: ReactNode }) => ReactNode };
const loadStore = () =>
  loadModule<Store>("@/components/shell/topbar-search-store", ["registerSearchScope", "setSearchQuery", "setSearchGlobal", "resetSearch", "getSearchState", "searchesPage", "scopedQuery"]);
const loadBar = () => loadModule<Bar>("@/components/shell/topbar-search", ["DesktopShell"]);

let userId = "";
let projectId = "";
before(async () => {
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  const role = await db.role.create({ data: { key: "tb-pm", name: "tb-pm", permissions: JSON.stringify(["pms:view", "pms:write", "pms:manage"]), permVersion: 2, dataScopes: JSON.stringify({ pms: "ALL" }) } });
  userId = (await db.user.create({ data: { email: "tb@oa.test", name: "负责人", passwordHash: "x", roleId: role.id } })).id;
  projectId = (await db.project.create({ data: { code: "TBS", name: "搜索栏项目", ownerId: userId, status: "ACTIVE", members: { create: [{ userId, role: "owner" }] } } })).id;
});
after(async () => {
  setSessionUser(null);
  await drainAfterTasks();
  await db.$disconnect();
});

const input = (root: El) => all(root, (e) => e.tag === "input")[0];
const bars = (root: El) => byAttr(root, "data-topbar-search");

describe("Web 顶栏的常驻搜索栏", () => {
  it("每个页面都是输入框，不再是「搜索 ⌘K」按钮；没有页级范围就不显示范围胶囊", () => {
    for (const pathname of ["/work", "/workflows", "/settings/profile", "/pms", "/pms/tasks"]) {
      const root = renderNode(createElement(TopBar, { crumbs: [{ label: "测试" }] }), pathname);
      assert.equal(bars(root).length, 1, pathname);
      const [bar] = bars(root);
      assert.notEqual(bar.tag, "button", pathname);
      assert.equal(input(bar)?.attrs.role, "searchbox", pathname);
      assert.ok(shownOn(input(bar), "desktop"), pathname);
      assert.ok(!shownOn(input(bar), "mobile"), "手机顶栏放不下，收起");
      assert.ok(all(bar, (e) => classesOf(e).includes("oa-input")).length === 1, "用玻璃输入框样式");
      assert.match(textOf(bar), /⌘K/);
      assert.equal(byAttr(bar, "data-search-scope").length, 0, pathname);
    }
  });

  it("桌面客户端里 TopBar 不再渲染第二条，窗口顶栏那条是同一个输入框", async () => {
    const { DesktopShell } = await loadBar();
    const page = renderNode(createElement(DesktopShell as (props: { desktop: boolean; children?: ReactNode }) => ReactNode, { desktop: true }, createElement(TopBar, { crumbs: [{ label: "测试" }] })));
    assert.equal(bars(page).length, 0);
    const chrome = renderNode(createElement(RealtimeProvider as (props: { meId: string; children?: ReactNode }) => ReactNode, { meId: "u" }, createElement(DesktopTopBar)));
    assert.equal(bars(chrome).length, 1);
    assert.equal(input(bars(chrome)[0])?.attrs.role, "searchbox");
  });
});

describe("搜索栏在顶栏正中", () => {
  const load = () => loadModule<{ fitSearchWidth: (bar: number, title: number, actions: number) => number }>("@/components/shell/topbar-search-width", ["fitSearchWidth"]);

  it("左右两列等宽，搜索栏在中间一列；桌面客户端没有搜索栏时不分三列", async () => {
    const root = renderNode(createElement(TopBar, { crumbs: [{ label: "测试" }] }));
    const [bar] = bars(root);
    const kids = bar.parent!.children.filter((c): c is El => typeof c !== "string");
    assert.equal(kids.indexOf(bar), 1);
    assert.equal(kids.length, 3);
    const cls = classesOf(bar.parent!);
    assert.ok(cls.includes("md:has-data-topbar-search:grid"), cls.join(" "));
    assert.ok(cls.includes("md:has-data-topbar-search:grid-cols-[minmax(0,1fr)_auto_minmax(max-content,1fr)]"), cls.join(" "));
  });

  it("空间够时 400，被一侧挤到时两侧对称地收窄，标题过长时先收到 220 再截标题", async () => {
    const { fitSearchWidth } = await load();
    assert.equal(fitSearchWidth(1300, 90, 130), 400);
    assert.equal(fitSearchWidth(1030, 250, 325), 364);
    assert.equal(fitSearchWidth(1030, 330, 130), 354);
    assert.equal(fitSearchWidth(1030, 900, 130), 220);
  });

  it("收窄后仍不会压到右侧按钮；放不下 220 就收成图标", async () => {
    const { fitSearchWidth } = await load();
    for (let bar = 300; bar <= 1600; bar += 10)
      for (const actions of [40, 130, 221, 325, 500]) {
        const width = fitSearchWidth(bar, 200, actions);
        assert.ok(width === 34 || (width >= 220 && width <= 400 && (bar - width) / 2 >= actions + 8), `${bar}/${actions}: ${width}`);
      }
    assert.equal(fitSearchWidth(620, 250, 221), 34);
  });
});

describe("项目页", () => {
  const render = (search: Record<string, string> = {}) => renderPage(userId, ProjectPage, { pathname: `/pms/projects/${projectId}`, params: { id: projectId }, search });

  it("任务页签：默认「当前项目」范围，桌面只有顶部这一个搜索框", async () => {
    const page = await render();
    assert.equal(bars(page).length, 1);
    assert.match(textOf(byAttr(page, "data-search-scope")[0]), /当前项目/);
    assert.equal(all(page, (e) => e.tag === "input" && e.attrs.role === "searchbox" && shownOn(e, "desktop")).length, 1);
  });

  it("其他页签：搜索栏还在，范围标为「全局」", async () => {
    for (const view of ["milestones", "members", "overview"]) {
      const page = await render({ view });
      assert.equal(bars(page).length, 1, view);
      assert.match(textOf(byAttr(page, "data-search-scope")[0]), /全局/, view);
    }
  });

  it("BaseWorkspace 由宿主给关键词时不画自己的搜索框，不给时照旧", () => {
    const view = { id: "v", name: "全部", type: "table", preset: true, scope: "shared", filters: [], sorts: [], hiddenPropertyIds: [], propertyOrder: [], widths: {} };
    const row = (id: string, title: string) => ({ id, title, icon: null, cover: null, sortOrder: 0, properties: {}, createdAt: "", updatedAt: "", relations: {}, computed: {} });
    const props = {
      client: { mode: "client", features: { personalViews: false, viewTypes: ["table"], fieldTypes: ["text"], multiPerson: true, trashRows: false }, table: { tableKind: "base", tableRef: "t" } },
      initialPayload: {
        table: { tableKind: "base", tableRef: "t", name: "任务", icon: null, source: "entity", fields: [{ id: "title", name: "标题", type: "title" }], revision: 1, rowAcl: {}, canWrite: false, canManage: false },
        views: [view],
        members: [],
        relatedTables: {},
        page: { rows: [row("1", "断线重连"), row("2", "接口限流")], total: 2, nextCursor: null },
        currentUserId: "u",
      },
    };
    const draw = (extra: object) => renderNode(createElement(BaseWorkspace as unknown as (p: object) => ReactNode, { ...props, ...extra }));
    const hosted = draw({ search: "重连" });
    assert.equal(all(hosted, (e) => e.tag === "input" && /搜索/.test(e.attrs.placeholder ?? "")).length, 0);
    assert.match(textOf(hosted), /断线重连/);
    assert.doesNotMatch(textOf(hosted), /接口限流/);
    assert.equal(all(draw({}), (e) => e.attrs.placeholder === "搜索记录...").length, 1);
  });
});

describe("范围和关键词", () => {
  const scope: Scope = { id: "project:1", label: "当前项目", placeholder: "搜索当前项目任务", filterable: true };
  let off: (() => void) | null = null;
  afterEach(async () => {
    off?.();
    off = null;
    (await loadStore()).resetSearch();
  });

  it("页面范围内关键词交给页面过滤，切到全局就不再过滤，切回来恢复", async () => {
    const s = await loadStore();
    off = s.registerSearchScope(scope);
    s.setSearchQuery(" 重连 ");
    assert.equal(s.scopedQuery(s.getSearchState(), scope.id), "重连");
    assert.equal(s.scopedQuery(s.getSearchState(), "project:2"), "", "别的项目不受影响");
    s.setSearchGlobal(true);
    assert.equal(s.scopedQuery(s.getSearchState(), scope.id), "");
    s.setSearchGlobal(false);
    assert.equal(s.scopedQuery(s.getSearchState(), scope.id), "重连");
    s.setSearchQuery("");
    assert.equal(s.scopedQuery(s.getSearchState(), scope.id), "");
  });

  it("页签不能过滤时回到全局，关键词留着；换到可过滤的页签又生效", async () => {
    const s = await loadStore();
    off = s.registerSearchScope(scope);
    s.setSearchQuery("重连");
    off();
    off = s.registerSearchScope({ ...scope, filterable: false });
    assert.equal(s.searchesPage(s.getSearchState()), false);
    assert.equal(s.getSearchState().query, "重连");
    off();
    off = s.registerSearchScope(scope);
    assert.equal(s.scopedQuery(s.getSearchState(), scope.id), "重连");
  });

  it("旧页面晚一步注销，不会冲掉新页面的范围", async () => {
    const s = await loadStore();
    const offOld = s.registerSearchScope(scope);
    off = s.registerSearchScope({ ...scope, id: "project:2" });
    offOld();
    assert.equal(s.getSearchState().scope?.id, "project:2");
  });
});

describe("聊天卡片与文字气泡同宽", () => {
  const draft = { id: "d", kind: "create_task", kindLabel: "创建任务", ownerId: "u", ownerName: "张伟", status: "PENDING" };
  const cards: Record<string, Card> = {
    ActionCard: { template: "ai_draft", title: "创建任务", draft: { ...draft, action: { name: "pms_create_task", risk: "L2", mode: "confirm" } } },
    PlanCard: { template: "ai_plan", title: "计划", plan: { id: "p", title: "计划", status: "PENDING", ownerId: "u", ownerName: "张伟", steps: [] } },
    DraftCard: { template: "ai_draft", title: "草稿", draft },
    BizCard: { template: "generic", title: "审批已通过" },
  };
  const LIMIT = "max-w-[min(760px,100%)]";
  const wide = (el: El, why: string) => {
    assert.ok(classesOf(el).includes("w-[760px]") && classesOf(el).includes(LIMIT), `${why}: ${el.attrs.class}`);
    assert.ok(!classesOf(el).some((c) => /vw\]/.test(c)), why);
  };
  const fluid = (el: El, why: string) => assert.ok(classesOf(el).includes("w-full") && !classesOf(el).includes("w-[760px]"), `${why}: ${el.attrs.class}`);
  const first = (node: ReactNode) => all(renderNode(node), (e) => "class" in e.attrs)[0];

  it("AI 动作、计划、草稿和业务卡片", () => {
    for (const [name, card] of Object.entries(cards)) {
      wide(first(createElement(CardView, { messageId: "m", card, meId: "u" })), name);
      fluid(first(createElement(CardView, { messageId: "m", card, meId: "u", fluid: true })), name);
    }
  });

  it("任务卡片、业务引用、加载占位和无权限提示", () => {
    const refs: [string, RefPreview][] = [
      ["ok", { type: "customer", id: "ok", ok: true, title: "客户", href: "/crm" }],
      ["forbidden", { type: "customer", id: "no", ok: false, reason: "forbidden" }],
      ["task", { type: "task", id: "t", ok: true, title: "任务", href: "/pms" }],
      ["task-forbidden", { type: "task", id: "tf", ok: false, reason: "forbidden" }],
      ["task-gone", { type: "task", id: "tg", ok: false, reason: "not_found" }],
    ];
    for (const [name, preview] of refs) {
      setRefPreview(preview);
      wide(first(createElement(RefPreviewCard, { r: { type: preview.type, id: preview.id } })), name);
      if (preview.type === "task") fluid(first(createElement(TaskRefCard, { taskId: preview.id, fluid: true })), name);
    }
  });
});
