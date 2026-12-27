// Seam 4 / T07：按「用户 × 表」保存的视图顺序、默认视图与预置视图隐藏。
// 纯函数、真实 API、table-client 请求形状与 BaseWorkspace 静态渲染分层验收；view-prefs 路由尚不存在，按运行时动态导入让每个用例独立红。
import "../oa-5tasks/setup-db";
import { drainAfterTasks, renderNode, setSessionUser } from "../oa-5tasks/render";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createElement } from "react";
import { GET as tableRoute } from "@/app/api/base/[app]/[table]/route";
import { POST as queryRoute } from "@/app/api/base/[app]/[table]/query/route";
import { DELETE as deleteViewRoute, POST as postViewRoute, PUT as putViewRoute } from "@/app/api/base/[app]/[table]/views/route";
import { BaseWorkspace } from "@/components/base/base-workspace";
import { createBaseTableClient, type WorkspaceClient, type WorkspacePayload, type WorkspaceView } from "@/components/base/lib/table-client";
import type { FieldDefinition, RowDTO, ViewDefinition, ViewType } from "@/lib/base/core/types";
import { db } from "@/lib/db";
import { all, byAttr, loadModule, type El } from "../oa-5tasks/support";

type User = { id: string; name: string };
type ViewPrefs = { order: string[]; hiddenPresetIds: string[]; defaultViewId: string | null };
type BareView = { id: string; preset?: boolean };
type ViewPrefsModule = {
  EMPTY_VIEW_PREFS: ViewPrefs;
  orderViews: <T extends BareView>(views: readonly T[], order: readonly string[]) => T[];
  resolveViews: <T extends BareView>(views: readonly T[], prefs: ViewPrefs) => { visible: T[]; hidden: T[]; defaultViewId: string | null; fellBack: boolean };
  moveView: (views: readonly BareView[], prefs: ViewPrefs, viewId: string, targetId: string, place: "before" | "after") => ViewPrefs;
  hidePreset: (views: readonly BareView[], prefs: ViewPrefs, viewId: string) => { prefs: ViewPrefs; fellBack: boolean };
  showPreset: (prefs: ViewPrefs, viewId: string) => ViewPrefs;
  setDefaultView: (prefs: ViewPrefs, viewId: string) => ViewPrefs;
  normalizeViewPrefs: (raw: unknown, views: readonly BareView[]) => ViewPrefs;
};
type RouteHandler = (req: Request, ctx: { params: Promise<Record<string, string>> }) => Promise<Response>;
type RouteModule = Partial<Record<"GET" | "POST" | "PUT" | "PATCH" | "DELETE", RouteHandler>>;
type PrefsClient = WorkspaceClient & {
  saveViewPrefs?: (prefs: ViewPrefs) => Promise<ViewPrefs>;
  resetViewPrefs?: () => Promise<ViewPrefs>;
};

const EMPTY: ViewPrefs = { order: [], hiddenPresetIds: [], defaultViewId: null };
const NATURAL_IDS = ["preset_mine", "preset_created", "preset_collab", "preset_standalone", "preset_all", "preset_board", "preset_gantt"];
const REVERSED_IDS = [...NATURAL_IDS].reverse();
const validBody = () => ({ order: REVERSED_IDS, hiddenPresetIds: ["preset_mine"], defaultViewId: "preset_gantt" });
const v = (id: string, preset = id.startsWith("preset_")): BareView => ({ id, preset });

let userA: User;
let userB: User;
let noPms: User;
let limitUser: User;

const clonePrefs = (prefs: ViewPrefs): ViewPrefs => ({ order: [...prefs.order], hiddenPresetIds: [...prefs.hiddenPresetIds], defaultViewId: prefs.defaultViewId });
const prefs = (order: string[], hiddenPresetIds: string[] = [], defaultViewId: string | null = null): ViewPrefs => ({ order, hiddenPresetIds, defaultViewId });

async function as<T>(user: User | null, fn: () => Promise<T>): Promise<T> {
  setSessionUser(user?.id ?? null);
  try {
    return await fn();
  } finally {
    setSessionUser(null);
    await drainAfterTasks();
  }
}

async function callRoute(handler: RouteHandler, user: User | null, method: string, path: string, body?: unknown, table = "task"): Promise<Response> {
  const init: RequestInit = { method };
  if (body !== undefined) {
    init.headers = { "Content-Type": "application/json" };
    init.body = JSON.stringify(body);
  }
  return as(user, () => handler(new Request(`http://oa.test${path}`, init), { params: Promise.resolve({ app: "pms", table }) }));
}
const json = async (res: Response) => (await res.json()) as Record<string, unknown>;

function viewPrefsRoutePath(): string {
  return ["../../src/app/api/base/[app]/[table]/view-prefs", "route"].join("/");
}
async function viewPrefsHandler(method: "PUT" | "DELETE"): Promise<RouteHandler> {
  const mod = (await import(viewPrefsRoutePath())) as RouteModule;
  const handler = mod[method];
  assert.equal(typeof handler, "function", `view-prefs 路由应导出 ${method}`);
  return handler as RouteHandler;
}
async function putPrefs(user: User | null, body: unknown, table = "task") {
  return callRoute(await viewPrefsHandler("PUT"), user, "PUT", `/api/base/pms/${table}/view-prefs`, body, table);
}
async function deletePrefs(user: User | null, table = "task") {
  return callRoute(await viewPrefsHandler("DELETE"), user, "DELETE", `/api/base/pms/${table}/view-prefs`, undefined, table);
}
async function getTable(user: User | null, table = "task") {
  return callRoute(tableRoute as unknown as RouteHandler, user, "GET", `/api/base/pms/${table}`, undefined, table);
}

async function makeRole(key: string, permissions: string[]) {
  return db.role.create({ data: { key, name: key, permissions: JSON.stringify(permissions), permVersion: 2, dataScopes: JSON.stringify({ pms: "ALL" }) } });
}
async function makeUser(key: string, roleId: string): Promise<User> {
  const row = await db.user.create({ data: { email: `${key}@s4vp.test`, name: key, passwordHash: "x", roleId } });
  return { id: row.id, name: row.name };
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  const pmsRole = await makeRole("t07-pms", ["pms:view", "pms:write", "pms:manage"]);
  const noneRole = await makeRole("t07-none", []);
  userA = await makeUser("视图用户甲", pmsRole.id);
  userB = await makeUser("视图用户乙", pmsRole.id);
  noPms = await makeUser("无PMS用户", noneRole.id);
  limitUser = await makeUser("视图上限用户", pmsRole.id);
});

after(async () => {
  await db.$disconnect();
});

describe("view-prefs 纯模块", () => {
  const natural = NATURAL_IDS.map((id) => v(id));
  const load = () =>
    loadModule<ViewPrefsModule>("@/lib/base/core/view-prefs", [
      "EMPTY_VIEW_PREFS",
      "orderViews",
      "resolveViews",
      "moveView",
      "hidePreset",
      "showPreset",
      "setDefaultView",
      "normalizeViewPrefs",
    ]);

  it("orderViews：给定 id 按给定相对顺序锚定；缺席视图紧贴自然前驱，未知 id 忽略", async () => {
    const { orderViews, EMPTY_VIEW_PREFS } = await load();
    assert.deepEqual(EMPTY_VIEW_PREFS, EMPTY);
    assert.deepEqual(orderViews(natural, []).map((x) => x.id), NATURAL_IDS);
    assert.deepEqual(orderViews(natural, ["preset_all", "preset_mine"]).map((x) => x.id), [
      "preset_all",
      "preset_board",
      "preset_gantt",
      "preset_mine",
      "preset_created",
      "preset_collab",
      "preset_standalone",
    ]);
    assert.deepEqual(orderViews(natural, ["ghost", "preset_all"]).map((x) => x.id), orderViews(natural, ["preset_all"]).map((x) => x.id));
  });

  it("moveView：拖到目标前/后；项目页缺席的 preset_standalone 等旧 id 保持在原有相对位置", async () => {
    const { moveView } = await load();
    const projectViews = NATURAL_IDS.filter((id) => id !== "preset_standalone").map((id) => v(id));
    const before = prefs(["preset_mine", "preset_created", "preset_collab", "preset_standalone", "preset_all", "preset_board", "preset_gantt"]);
    const after = moveView(projectViews, before, "preset_all", "preset_mine", "after");
    assert.deepEqual(after.order, ["preset_mine", "preset_all", "preset_created", "preset_collab", "preset_standalone", "preset_board", "preset_gantt"]);
    assert.deepEqual(after.hiddenPresetIds, []);
    const forward = moveView(projectViews, before, "preset_mine", "preset_board", "before");
    assert.deepEqual(forward.order, ["preset_created", "preset_collab", "preset_standalone", "preset_all", "preset_mine", "preset_board", "preset_gantt"]);
    const withMeta = { ...before, hiddenPresetIds: ["preset_created"], defaultViewId: "preset_board" };
    const movedMeta = moveView(projectViews, withMeta, "preset_all", "preset_mine", "after");
    assert.deepEqual(movedMeta.hiddenPresetIds, ["preset_created"]);
    assert.equal(movedMeta.defaultViewId, "preset_board");
  });

  it("新个人视图缺席于旧 order 时落在它的自然前驱之后", async () => {
    const { orderViews } = await load();
    const withPersonal = [...natural, v("view_personal", false)];
    const ordered = orderViews(withPersonal, ["preset_gantt", "preset_mine", "preset_created", "preset_collab", "preset_standalone", "preset_all", "preset_board"]).map((x) => x.id);
    assert.deepEqual(ordered, ["preset_gantt", "view_personal", "preset_mine", "preset_created", "preset_collab", "preset_standalone", "preset_all", "preset_board"]);
  });

  it("resolveViews：只隐藏预置视图，默认视图必须在可见集合里；全部隐藏时回退到 preset_all", async () => {
    const { resolveViews } = await load();
    const views = [v("preset_mine"), v("preset_created"), v("preset_all"), v("view_personal", false)];
    const resolved = resolveViews(views, prefs(["preset_all", "preset_created", "preset_mine", "view_personal"], ["preset_created", "view_personal"], "preset_all"));
    assert.deepEqual(resolved.visible.map((x) => x.id), ["preset_all", "preset_mine", "view_personal"]);
    assert.deepEqual(resolved.hidden.map((x) => x.id), ["preset_created"]);
    assert.equal(resolved.defaultViewId, "preset_all");
    assert.equal(resolved.fellBack, false);

    const hiddenDefault = resolveViews(views, prefs(["preset_mine", "preset_created", "preset_all", "view_personal"], ["preset_mine"], "preset_mine"));
    assert.equal(hiddenDefault.defaultViewId, "preset_created");
    const allHidden = resolveViews([v("preset_all"), v("preset_mine")], prefs(["preset_all", "preset_mine"], ["preset_all", "preset_mine"]));
    assert.deepEqual(allHidden.visible.map((x) => x.id), ["preset_all"]);
    assert.equal(allHidden.fellBack, true);
    assert.equal(allHidden.defaultViewId, "preset_all");
    const noAll = resolveViews([v("preset_mine"), v("preset_created")], prefs(["preset_mine", "preset_created"], ["preset_mine", "preset_created"]));
    assert.deepEqual(noAll.visible.map((x) => x.id), ["preset_mine"], "没有 preset_all 时回退到第一个预置视图");
    assert.equal(noAll.fellBack, true);
  });

  it("hide/show/default：隐藏默认会清默认；藏到最后一个可见预置时请回 preset_all；preset_all 自身不能再藏", async () => {
    const { hidePreset, showPreset, setDefaultView } = await load();
    const views = [v("preset_all"), v("preset_mine"), v("preset_created")];
    const withDefault = setDefaultView(EMPTY, "preset_mine");
    assert.equal(withDefault.defaultViewId, "preset_mine");
    const hiddenDefault = hidePreset(views, withDefault, "preset_mine");
    assert.deepEqual(hiddenDefault.prefs.hiddenPresetIds, ["preset_mine"]);
    assert.equal(hiddenDefault.prefs.defaultViewId, null);
    assert.equal(hiddenDefault.fellBack, false);

    const almost = prefs(["preset_all", "preset_mine"], ["preset_all"]);
    const last = hidePreset([v("preset_all"), v("preset_mine")], almost, "preset_mine");
    assert.deepEqual(last.prefs.hiddenPresetIds, ["preset_mine"]);
    assert.equal(last.fellBack, true);
    const hideAllEarly = hidePreset([v("preset_all"), v("preset_mine")], EMPTY, "preset_all");
    assert.deepEqual(hideAllEarly.prefs.hiddenPresetIds, ["preset_all"]);
    assert.equal(hideAllEarly.fellBack, false);
    const allItself = hidePreset([v("preset_all"), v("preset_mine")], prefs([], ["preset_mine"]), "preset_all");
    assert.deepEqual(allItself.prefs, prefs([], ["preset_mine"]));
    assert.equal(allItself.fellBack, true);
    assert.deepEqual(showPreset(prefs([], ["preset_mine"]), "preset_mine"), EMPTY);
  });

  it("normalizeViewPrefs：去重、丢未知 id、只保留真实预置、补全 order、默认值必须可见、不能全部隐藏", async () => {
    const { normalizeViewPrefs } = await load();
    const views = [v("preset_mine"), v("preset_created"), v("preset_all"), v("view_personal", false)];
    const normalized = normalizeViewPrefs(
      { order: ["preset_created", "ghost", "preset_created", "preset_mine"], hiddenPresetIds: ["preset_mine", "view_personal", "ghost", "preset_mine"], defaultViewId: "preset_mine" },
      views,
    );
    assert.deepEqual(normalized, {
      order: ["preset_created", "preset_all", "view_personal", "preset_mine"],
      hiddenPresetIds: ["preset_mine"],
      defaultViewId: null,
    });
    const allHidden = normalizeViewPrefs({ order: ["preset_all", "preset_mine"], hiddenPresetIds: ["preset_all", "preset_mine"], defaultViewId: null }, [v("preset_all"), v("preset_mine")]);
    assert.deepEqual(allHidden.hiddenPresetIds, ["preset_mine"]);
    for (const raw of [null, [], {}, { order: "preset_all" }, { order: [], hiddenPresetIds: [], defaultViewId: 1 }]) {
      assert.throws(() => normalizeViewPrefs(raw, views), JSON.stringify(raw));
    }
  });
});

describe("view-prefs API", () => {
  const rowId = () => `prefs:base:pms.task:${userA.id}`;

  it("GET 表结构默认带 EMPTY viewPrefs；views 仍是完整自然顺序，隐藏项也在里面", async () => {
    const res = await getTable(userA);
    assert.equal(res.status, 200);
    const body = await json(res);
    assert.deepEqual(body.viewPrefs, EMPTY);
    assert.deepEqual((body.views as { id: string }[]).map((x) => x.id), NATURAL_IDS);
  });

  it("PUT 规范化保存、GET 回读、DELETE 复位；存储是 deterministic id 的 scope=prefs 单行", async () => {
    const put = await putPrefs(userA, validBody());
    assert.equal(put.status, 200);
    assert.deepEqual((await json(put)).viewPrefs, validBody());
    const get = await getTable(userA);
    assert.deepEqual((await json(get)).viewPrefs, validBody());
    const row = await db.baseView.findUnique({ where: { id: rowId() } });
    assert.equal(row?.scope, "prefs");
    assert.equal(row?.ownerId, userA.id);
    const del = await deletePrefs(userA);
    assert.equal(del.status, 200);
    assert.deepEqual((await json(del)).viewPrefs, EMPTY);
  });

  it("偏好不进 views、不被 views 端点读改删，也不算进每张表 50 个个人视图的上限", async () => {
    const put = await putPrefs(userA, validBody());
    assert.equal(put.status, 200);
    const table = await json(await getTable(userA));
    assert.ok(!(table.views as { id: string }[]).some((x) => x.id === rowId()));
    const viewBody = { id: rowId(), name: "伪装视图", type: "table", scope: "personal", filters: [], sorts: [], hiddenPropertyIds: [], propertyOrder: [], widths: {} };
    const edit = await callRoute(putViewRoute as unknown as RouteHandler, userA, "PUT", "/api/base/pms/task/views", viewBody);
    assert.equal(edit.status, 404);
    const remove = await callRoute(deleteViewRoute as unknown as RouteHandler, userA, "DELETE", `/api/base/pms/task/views?id=${encodeURIComponent(rowId())}`);
    assert.equal(remove.status, 404);
    assert.equal(await db.baseView.count({ where: { id: rowId() } }), 1);

    await db.baseView.createMany({
      data: Array.from({ length: 50 }, (_, i) => ({
        id: `limit-personal-${i}`,
        tableKind: "base",
        tableRef: "pms.task",
        name: `上限 ${i}`,
        type: "table",
        scope: "personal",
        ownerId: limitUser.id,
        config: "{}",
        sortOrder: i,
      })),
    });
    const stillSaved = await putPrefs(limitUser, validBody());
    assert.equal(stillSaved.status, 200, "prefs 行不计入 50 个个人视图");
  });

  it("用户与表隔离；deleted personal view 的 stale id 在保存时被丢弃", async () => {
    await putPrefs(userA, validBody());
    assert.deepEqual((await json(await getTable(userB))).viewPrefs, EMPTY);
    assert.deepEqual((await json(await getTable(userA, "milestone"))).viewPrefs, EMPTY);
    const otherTableBody = { order: ["preset_all"], hiddenPresetIds: [], defaultViewId: "preset_all" };
    assert.equal((await putPrefs(userA, otherTableBody, "milestone")).status, 200);
    assert.deepEqual((await json(await getTable(userA, "milestone"))).viewPrefs, otherTableBody);
    assert.deepEqual((await json(await getTable(userA))).viewPrefs, validBody());

    const draft: ViewDefinition = { id: "local", name: "将被删除", type: "table", scope: "personal", ownerId: userA.id, filters: [], sorts: [], hiddenPropertyIds: [], propertyOrder: [], widths: {} };
    const createdRes = await callRoute(postViewRoute as unknown as RouteHandler, userA, "POST", "/api/base/pms/task/views", draft);
    assert.equal(createdRes.status, 201);
    const staleId = ((await createdRes.json()) as { view: { id: string } }).view.id;
    assert.equal((await callRoute(deleteViewRoute as unknown as RouteHandler, userA, "DELETE", `/api/base/pms/task/views?id=${staleId}`)).status, 200);
    const stale = await putPrefs(userA, { order: [staleId, ...REVERSED_IDS], hiddenPresetIds: [staleId, "preset_mine"], defaultViewId: staleId });
    assert.equal(stale.status, 200);
    assert.deepEqual((await json(stale)).viewPrefs, { order: REVERSED_IDS, hiddenPresetIds: ["preset_mine"], defaultViewId: null });
  });

  it("隐藏的预置视图仍可按 viewId 查询；请求体形状错误与超过 200 个 id 都是 422", async () => {
    await putPrefs(userA, validBody());
    const table = await json(await getTable(userA));
    assert.ok((table.views as { id: string }[]).some((x) => x.id === "preset_mine"), "hidden 不等于从 views 删除");
    const query = await callRoute(queryRoute as unknown as RouteHandler, userA, "POST", "/api/base/pms/task/query", { viewId: "preset_mine", limit: 1 });
    assert.equal(query.status, 200);

    for (const body of [
      {},
      { order: "preset_all", hiddenPresetIds: [], defaultViewId: null },
      { order: Array.from({ length: 201 }, (_, i) => `x${i}`), hiddenPresetIds: [], defaultViewId: null },
      { order: [], hiddenPresetIds: Array.from({ length: 201 }, (_, i) => `x${i}`), defaultViewId: null },
    ]) {
      const res = await putPrefs(userA, body);
      assert.equal(res.status, 422, JSON.stringify(body).slice(0, 80));
    }
  });

  it("未登录 401；没有 pms:view 时与 GET 一样 404；两个并发 PUT 只留下一行", async () => {
    assert.equal((await putPrefs(null, validBody())).status, 401);
    assert.equal((await deletePrefs(null)).status, 401);
    const inaccessibleGet = await getTable(noPms);
    const inaccessiblePut = await putPrefs(noPms, validBody());
    assert.equal(inaccessibleGet.status, 404);
    assert.equal(inaccessiblePut.status, 404);

    const [a, b] = await Promise.all([putPrefs(userB, validBody()), putPrefs(userB, { ...validBody(), defaultViewId: "preset_board" })]);
    assert.deepEqual([a.status, b.status], [200, 200]);
    assert.equal(await db.baseView.count({ where: { id: `prefs:base:pms.task:${userB.id}` } }), 1);
  });
});

describe("createBaseTableClient 的 view-prefs 方法", () => {
  function routeFetch(prefsRoutes: RouteModule): typeof fetch {
    return (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input), "http://oa.test");
      const method = (init?.method ?? "GET").toUpperCase() as keyof RouteModule;
      const params = { app: "pms", table: "task" };
      if (url.pathname === "/api/base/pms/task") return tableRoute(new Request(url, init), { params: Promise.resolve(params) } as never);
      if (url.pathname === "/api/base/pms/task/view-prefs") {
        const handler = prefsRoutes[method];
        if (!handler) return new Response(JSON.stringify({ error: "method" }), { status: 405 });
        return handler(new Request(url, init), { params: Promise.resolve(params) });
      }
      return new Response(JSON.stringify({ error: `未知接口 ${url.pathname}` }), { status: 404 });
    }) as typeof fetch;
  }

  it("saveViewPrefs / resetViewPrefs 走真实 PUT/DELETE 路由并返回规范化 prefs", async () => {
    const mod = (await import(viewPrefsRoutePath())) as RouteModule;
    const client = createBaseTableClient("pms", "task", {}, { fetch: routeFetch(mod) }) as PrefsClient;
    assert.equal(typeof client.saveViewPrefs, "function");
    assert.equal(typeof client.resetViewPrefs, "function");
    await as(userA, async () => {
      const saved = await client.saveViewPrefs!(validBody());
      assert.deepEqual(saved, validBody());
      const reset = await client.resetViewPrefs!();
      assert.deepEqual(reset, EMPTY);
    });
  });
});

// ── BaseWorkspace 静态渲染：初始负载中的 prefs 决定页签顺序 / 隐藏 / 默认，doc 客户端没有管理入口 ──

type TestWorkspacePayload = WorkspacePayload & { viewPrefs?: ViewPrefs };

const field: FieldDefinition = { id: "title", name: "标题", type: "title" };
const row = (id: string): RowDTO => ({ id, title: `行${id}`, icon: null, cover: null, sortOrder: 0, properties: {}, createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z", relations: {}, computed: {} });
const wsView = (id: string, name: string, type: ViewType = "table", preset = id.startsWith("preset_")): WorkspaceView => ({
  id,
  name,
  type,
  preset,
  scope: "shared",
  filters: [],
  sorts: [],
  hiddenPropertyIds: [],
  propertyOrder: [],
  widths: {},
});

function workspacePayload(views: WorkspaceView[]): TestWorkspacePayload {
  return {
    table: { tableKind: "base", tableRef: "pms.task", name: "任务", icon: null, source: "entity", entityKey: "pms.task", appKey: "pms", fields: [field], revision: 1, rowAcl: {}, canWrite: true, canManage: true },
    views,
    members: [],
    relatedTables: {},
    page: { rows: [row("r1")], total: 1, nextCursor: null },
    currentUserId: "u1",
  };
}

function workspaceClient(mode: "client" | "server", withPrefs: boolean): PrefsClient {
  const client: PrefsClient = {
    mode,
    features: { personalViews: mode === "server", viewTypes: ["table", "board"] as const, fieldTypes: ["text"], multiPerson: true, trashRows: mode === "client" },
    table: { tableKind: mode === "client" ? "doc" : "base", tableRef: "t" },
    load: () => Promise.reject(new Error("not needed")),
    query: () => Promise.reject(new Error("not needed")),
    getRows: () => Promise.resolve([]),
    createRow: () => Promise.reject(new Error("not needed")),
    updateRow: () => Promise.reject(new Error("not needed")),
    removeRows: () => Promise.resolve([]),
    saveView: (view: ViewDefinition) => Promise.resolve(view),
    removeView: () => Promise.resolve(),
    saveFields: () => Promise.reject(new Error("not needed")),
  } as unknown as PrefsClient;
  if (withPrefs) {
    client.saveViewPrefs = (input) => Promise.resolve(clonePrefs(input));
    client.resetViewPrefs = () => Promise.resolve(EMPTY);
  }
  return client;
}

function renderWorkspace(initialPayload: TestWorkspacePayload, initialViewId?: string | null, client = workspaceClient("server", true)): El {
  return renderNode(createElement(BaseWorkspace, { client, initialPayload, initialViewId }));
}
function tabIds(root: El): string[] {
  return byAttr(root, "data-view-tab").map((e) => e.attrs["data-view-tab"]);
}
function activeTabId(root: El): string | undefined {
  return byAttr(root, "data-view-tab").find((e) => (e.attrs.class ?? "").split(/\s+/).includes("text-ink") && !(e.attrs.class ?? "").split(/\s+/).includes("text-ink-3"))?.attrs["data-view-tab"];
}

describe("BaseWorkspace 初始 viewPrefs", () => {
  const views = [wsView("preset_mine", "我的任务"), wsView("preset_created", "我创建的"), wsView("preset_all", "全部任务"), wsView("preset_board", "状态看板", "board")];
  const reordered = prefs(["preset_board", "preset_all", "preset_mine", "preset_created"], ["preset_created"], "preset_all");

  it("按 prefs 排页签、隐藏预置视图、默认视图成为活动页签；管理视图按钮只在支持 prefs 的客户端出现", () => {
    const payload = workspacePayload(views);
    payload.viewPrefs = clonePrefs(reordered);
    const root = renderWorkspace(payload);
    assert.deepEqual(tabIds(root), ["preset_board", "preset_all", "preset_mine"]);
    assert.equal(activeTabId(root), "preset_all");
    assert.equal(byAttr(root, "data-view-manager").length, 1);
    assert.ok(all(root, (e) => e.attrs["aria-label"] === "管理视图").length >= 1);
  });

  it("initialViewId 是被隐藏的预置视图：本次访问仍显示并激活它，但不改 prefs；doc 客户端没有管理按钮", () => {
    const payload = workspacePayload(views);
    payload.viewPrefs = clonePrefs(reordered);
    const root = renderWorkspace(payload, "preset_created");
    const ids = tabIds(root);
    assert.ok(ids.includes("preset_created"));
    assert.deepEqual(ids.filter((id) => id !== "preset_created"), ["preset_board", "preset_all", "preset_mine"], "本次显示隐藏视图不能打乱其它页的偏好顺序");
    assert.equal(activeTabId(root), "preset_created");
    assert.deepEqual(payload.viewPrefs, reordered, "initialPayload 不能被本次访问改写");

    const docRoot = renderWorkspace(payload, null, workspaceClient("client", false));
    assert.equal(byAttr(docRoot, "data-view-manager").length, 0);
  });
});
