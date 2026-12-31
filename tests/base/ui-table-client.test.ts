// WorkspaceClient（云文档 / Base 双模式）、视图状态规则、字段锁定规则与 @me 筛选序列化
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createBaseTableClient,
  createDocTableClient,
  docPayloadToWorkspace,
  TableClientError,
  type WorkspacePayload,
} from "@/components/base/lib/table-client";
import {
  clearViewDraft,
  isViewDirty,
  newViewScope,
  partitionViews,
  sameViewConfig,
  setViewDraft,
  toPersonalView,
  viewPersistMode,
  viewSaveTargets,
  viewTabActions,
  type ViewAccess,
  type ViewDrafts,
} from "@/components/base/lib/view-state";
import {
  buildFieldMenuItems,
  fieldFilterOperators,
  fieldLockRules,
  ME_TOKEN,
  resolveMeFilters,
  serializeViewQuery,
} from "@/components/base/lib/field-rules";
import { buildColumnMenuItems } from "@/components/docs/database/db-menu-helpers";
import { insertRowAfter } from "@/components/base/lib/row-ops";
import type { DatabasePayload, DatabaseView, PropertyDefinition } from "@/lib/docs/database/types";
import type { FieldDefinition, RowDTO, ViewDefinition } from "@/lib/base/core/types";

// ── fake fetch 工具 ──
type Call = { url: string; method: string; body?: unknown };

function fakeResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

function makeFetch(handler: (call: Call) => { status: number; body: unknown }) {
  const calls: Call[] = [];
  const fn = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? "GET",
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const r = handler(call);
    return fakeResponse(r.status, r.body);
  };
  return { calls, fetch: fn as typeof globalThis.fetch };
}

const docView: DatabaseView = {
  id: "v1",
  name: "表格视图",
  type: "table",
  filters: [],
  sorts: [],
  hiddenPropertyIds: [],
  propertyOrder: [],
  widths: {},
};

const docPayload: DatabasePayload = {
  id: "doc1",
  spaceId: "sp1",
  spaceName: "空间",
  spaceIcon: "",
  parentId: null,
  title: "项目表",
  icon: null,
  revision: 3,
  canWrite: true,
  properties: [{ id: "p1", name: "标题", type: "title" }] as PropertyDefinition[],
  views: [{ ...docView }],
  rows: [],
  members: [],
  relatedDatabases: {},
};

// ── 云文档客户端 ──
describe("createDocTableClient", () => {
  it("load() 映射成 WorkspacePayload（table / views / page）", async () => {
    const { fetch } = makeFetch(() => ({ status: 200, body: docPayload }));
    const client = createDocTableClient("doc1", { fetch });
    const payload = await client.load();
    assert.equal(payload.table.tableKind, "doc");
    assert.equal(payload.table.tableRef, "doc1");
    assert.equal(payload.table.name, "项目表");
    assert.equal(payload.table.revision, 3);
    assert.equal(payload.table.canWrite, true);
    assert.equal(payload.table.canManage, true);
    assert.equal(payload.views.length, 1);
    assert.deepEqual(payload.page, { rows: [], total: 0, nextCursor: null });
    assert.equal(payload.currentUserId, null);
    assert.equal(client.mode, "client");
    assert.equal(client.features.trashRows, true);
    assert.equal(client.features.personalViews, false);
  });

  it("并发两次 saveView 串行化：第二个 PATCH 携带第一个返回的 revision", async () => {
    const { calls, fetch } = makeFetch((call) => {
      if (call.method === "PATCH") {
        const rev = ((call.body as { expectedRevision: number }).expectedRevision ?? 0) + 1;
        return { status: 200, body: { revision: rev } };
      }
      return { status: 200, body: docPayload };
    });
    const client = createDocTableClient("doc1", { fetch, initialData: docPayload });
    const v2 = { ...docView, id: "v2", name: "看板", type: "board" as const };
    // 故意不 await，考验 promise 队列
    const p1 = client.saveView({ ...docView, name: "改名一" });
    const p2 = client.saveView(v2 as ViewDefinition);
    await Promise.all([p1, p2]);
    const patches = calls.filter((c) => c.method === "PATCH");
    assert.equal(patches.length, 2);
    assert.equal((patches[0].body as { expectedRevision: number }).expectedRevision, 3);
    assert.equal((patches[1].body as { expectedRevision: number }).expectedRevision, 4);
  });

  it("409 抛 TableClientError(status=409)，且队列后续写入仍然可用", async () => {
    let first = true;
    const { fetch } = makeFetch((call) => {
      if (call.method === "PATCH" && first) {
        first = false;
        return { status: 409, body: { error: "结构冲突" } };
      }
      if (call.method === "PATCH") return { status: 200, body: { revision: 9, properties: docPayload.properties, views: docPayload.views } };
      return { status: 200, body: docPayload };
    });
    const client = createDocTableClient("doc1", { fetch, initialData: docPayload });
    await assert.rejects(client.saveView({ ...docView, name: "x" }), (e: unknown) => {
      assert.ok(e instanceof TableClientError);
      assert.equal((e as TableClientError).status, 409);
      return true;
    });
    // 队列没有被毒化：下一次写入照常成功
    await client.saveView({ ...docView, name: "y" });
  });

  it("removeRows / duplicateRows 的请求体与今天一致", async () => {
    const { calls, fetch } = makeFetch(() => ({ status: 200, body: { createdIds: ["c1", "c2"] } }));
    const client = createDocTableClient("doc1", { fetch, initialData: docPayload });
    await client.removeRows(["r1", "r2"]);
    await client.duplicateRows!(["r1", "r2"]);
    const [del, dup] = calls;
    assert.equal(del.url, "/api/docs/databases/doc1/rows/bulk");
    assert.deepEqual(del.body, { action: "delete", rowIds: ["r1", "r2"] });
    assert.deepEqual(dup.body, { action: "duplicate", rowIds: ["r1", "r2"] });
  });

  it("docPayloadToWorkspace 的 rows / total；查看者 id 映射成 currentUserId（本地求值解析 @me）", () => {
    const ws = docPayloadToWorkspace({ ...docPayload, rows: [{ id: "r1" } as never] });
    assert.equal(ws.page?.total, 1);
    assert.equal(docPayloadToWorkspace({ ...docPayload, viewerId: "u9" }).currentUserId, "u9");
  });
});

// ── Base 客户端：与 src/app/api/base/[app]/[table]/** 的请求 / 响应契约 ──
describe("createBaseTableClient", () => {
  const baseTable = {
    tableKind: "base" as const,
    tableRef: "pms.task",
    name: "任务",
    icon: null,
    source: "entity" as const,
    entityKey: "pms.task",
    appKey: "pms",
    fields: [] as FieldDefinition[],
    revision: 7,
    rowAcl: {},
    canWrite: true,
    canManage: false,
  };
  // GET /api/base/:app/:table 的响应（loadTablePayload）：表结构 + 视图 + 成员 + currentUserId，不含行
  const basePayload = {
    table: baseTable,
    views: [
      { ...docView, id: "preset_all", name: "全部任务", scope: "shared", preset: true },
      { ...docView, id: "v2", name: "个人", scope: "personal", ownerId: "u1", sortOrder: 1000 },
    ],
    members: [],
    currentUserId: "u1",
  };
  const seeded = (): WorkspacePayload => ({ ...(basePayload as unknown as WorkspacePayload), relatedTables: {} });

  it("load：GET /api/base/:app/:table，预置视图读 preset，currentUserId 原样带回，不含首屏行", async () => {
    const { calls, fetch } = makeFetch(() => ({ status: 200, body: basePayload }));
    const client = createBaseTableClient("pms", "task", { projectId: "pj1" }, { fetch });
    const payload = await client.load();
    assert.deepEqual(calls.map((c) => [c.method, c.url]), [["GET", "/api/base/pms/task"]]);
    assert.equal(payload.views[0].preset, true);
    assert.equal(payload.views[1].preset, false);
    assert.equal(payload.currentUserId, "u1");
    assert.equal(payload.page, undefined);
    assert.deepEqual(payload.relatedTables, {});
    assert.equal(payload.table.revision, 7);
    assert.equal(client.mode, "server");
    assert.deepEqual(client.table, { tableKind: "base", tableRef: "pms.task" });
    assert.ok(client.features.fieldTypes.includes("deliverable"));
    assert.ok(!client.features.fieldTypes.includes("lookup"), "服务端不支持的扩展列类型不提供");
  });

  it("固定 scope 下必然为空的预置视图不返回，保存结构之后也不会回来；用户自己建的视图、没有 scope 的表照旧", async () => {
    const project = { id: "sys_project", name: "所属项目", type: "relation" as const, system: { key: "projectId", lock: "schema" as const } };
    const noProject = { propertyId: "sys_project", operator: "is_empty" as const };
    const body = {
      ...basePayload,
      table: { ...baseTable, fields: [project] },
      views: [
        { ...docView, id: "preset_standalone", scope: "shared", preset: true, filters: [noProject] },
        { ...docView, id: "preset_either", scope: "shared", preset: true, filters: [{ any: [noProject, { propertyId: "sys_status", operator: "equals", value: "TODO" }] }] },
        { ...docView, id: "preset_all", scope: "shared", preset: true },
        { ...docView, id: "shared1", scope: "shared", filters: [noProject] },
        { ...docView, id: "own1", scope: "personal", ownerId: "u1", filters: [noProject] },
      ],
    };
    const { fetch } = makeFetch(() => ({ status: 200, body }));
    const ids = (r: { views: { id: string }[] }) => r.views.map((v) => v.id);
    const inProject = createBaseTableClient("pms", "task", { projectId: "pj1" }, { fetch });
    assert.deepEqual(ids(await inProject.load()), ["preset_either", "preset_all", "shared1", "own1"]);
    assert.deepEqual(ids(await inProject.saveFields([project])), ["preset_either", "preset_all", "shared1", "own1"]);
    for (const scope of [{}, { standalone: "1" }] as Record<string, string>[]) {
      assert.deepEqual(ids(await createBaseTableClient("pms", "task", scope, { fetch }).load()), ["preset_standalone", "preset_either", "preset_all", "shared1", "own1"]);
    }
  });

  it("query：POST /query 合并固定 scope；nextCursor 是服务端给的字符串偏移；分组与整表聚合原样带回", async () => {
    const { calls, fetch } = makeFetch((call) =>
      (call.body as { groupPropertyId?: string }).groupPropertyId
        ? { status: 200, body: { rows: [], total: 3, nextCursor: null, groups: [{ key: "TODO", label: "待办", total: 3, rows: [{ id: "t1" }], nextCursor: "1" }] } }
        : { status: 200, body: { rows: [], total: 230, nextCursor: "200", aggregates: { sys_estimateHours: 12 } } },
    );
    const client = createBaseTableClient("pms", "task", { projectId: "pj1" }, { fetch });
    const page = await client.query({ cursor: "100", limit: 100, scope: { parentId: "t0" } });
    assert.deepEqual(calls[0], { url: "/api/base/pms/task/query", method: "POST", body: { cursor: "100", limit: 100, scope: { projectId: "pj1", parentId: "t0" } } });
    assert.equal(page.nextCursor, "200");
    assert.equal(page.total, 230);
    assert.deepEqual(page.aggregates, { sys_estimateHours: 12 });
    const grouped = await client.query({ groupPropertyId: "sys_status" });
    assert.deepEqual(grouped.groups, [{ key: "TODO", label: "待办", total: 3, rows: [{ id: "t1" }], nextCursor: "1" }]);
    assert.equal(grouped.nextCursor, null);
  });

  it("行：POST /rows 带固定 scope、PATCH /rows/:id，rows/bulk 的 get → rows、delete → deleted", async () => {
    const row = { id: "t1", title: "任务" };
    const { calls, fetch } = makeFetch((call) => {
      if (call.url.endsWith("/rows/bulk")) {
        return (call.body as { action: string }).action === "get" ? { status: 200, body: { rows: [row] } } : { status: 200, body: { deleted: ["t1"] } };
      }
      return { status: call.method === "POST" ? 201 : 200, body: { row } };
    });
    const client = createBaseTableClient("pms", "task", { projectId: "pj1" }, { fetch });
    assert.deepEqual(await client.createRow({ title: "新任务" }), row);
    assert.deepEqual(calls[0], { url: "/api/base/pms/task/rows", method: "POST", body: { title: "新任务", scope: { projectId: "pj1" } } });
    await client.updateRow("t1", { title: "改名" });
    assert.deepEqual(calls[1], { url: "/api/base/pms/task/rows/t1", method: "PATCH", body: { title: "改名" } });
    assert.deepEqual(await client.getRows(["t1"]), [row]);
    assert.deepEqual(calls[2], { url: "/api/base/pms/task/rows/bulk", method: "POST", body: { action: "get", rowIds: ["t1"] } });
    assert.deepEqual(await client.removeRows(["t1", "t2"]), ["t1"], "返回服务端实际删除的行");
    assert.deepEqual(calls[3], { url: "/api/base/pms/task/rows/bulk", method: "POST", body: { action: "delete", rowIds: ["t1", "t2"] } });
    assert.deepEqual(await client.getRows([]), []);
    assert.equal(calls.length, 4, "空 id 列表不发请求");
  });

  it("moveRow：任务表 PATCH 带 position 与同时改动的字段；其他表和云文档没有 moveRow", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const doFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ row: { id: "t1" } }));
    }) as unknown as typeof fetch;
    const position = { anchorId: "t2", place: "after" } as const;
    for (const scope of [undefined, { projectId: "p1" }]) await createBaseTableClient("pms", "task", scope, { fetch: doFetch }).moveRow!("t1", position, { properties: { sys_status: "DONE" } });
    for (const { url, init } of calls) {
      assert.equal(url, "/api/base/pms/task/rows/t1");
      assert.equal(init.method, "PATCH");
      assert.deepEqual(JSON.parse(String(init.body)), { properties: { sys_status: "DONE" }, position });
    }
    assert.equal(createBaseTableClient("pms", "project").moveRow, undefined);
    assert.equal(createDocTableClient("d1").moveRow, undefined);
  });

  it("行写入响应带 orcaTakeover 时随行交给调用方", async () => {
    const row = { id: "t1", title: "任务" };
    const orcaTakeover = [{ status: "skipped", reason: "bot_host_no_checkout" }];
    const { fetch } = makeFetch(() => ({ status: 200, body: { row, orcaTakeover } }));
    const client = createBaseTableClient("pms", "task", {}, { fetch });
    assert.deepEqual(await client.createRow({ title: "任务" }), { ...row, orcaTakeover });
    assert.deepEqual(await client.updateRow("t1", { title: "任务" }), { ...row, orcaTakeover });
  });

  it("视图：新视图 POST（id 由服务端分配），已下发的视图 PUT 带 id，删除走 DELETE ?id=；请求体不带 id / ownerId / sortOrder / preset", async () => {
    let seq = 0;
    const { calls, fetch } = makeFetch((call) => {
      if (call.method === "DELETE") return { status: 200, body: { ok: true } };
      const body = call.body as Record<string, unknown>;
      if (body.id === "preset_all") return { status: 403, body: { error: "预置视图不能修改，可另存为个人视图" } };
      const id = call.method === "POST" ? `srv${++seq}` : body.id;
      return { status: call.method === "POST" ? 201 : 200, body: { view: { ...body, id, ownerId: "u1", sortOrder: 2000 } } };
    });
    const client = createBaseTableClient("pms", "task", {}, { fetch, initialPayload: seeded() });

    const draft = { ...docView, id: "view_local", name: "我的视图", scope: "personal" as const, ownerId: "u1" };
    const created = await client.saveView(draft as ViewDefinition, "personal");
    assert.equal(calls[0].method, "POST");
    assert.equal(calls[0].url, "/api/base/pms/task/views");
    const createBody = calls[0].body as Record<string, unknown>;
    for (const key of ["id", "ownerId", "sortOrder", "preset"]) assert.equal(key in createBody, false, key);
    assert.equal(createBody.scope, "personal");
    assert.equal(createBody.name, "我的视图");
    assert.equal(created.id, "srv1");
    assert.equal(created.preset, false);

    await client.saveView({ ...created, name: "改名" }, "personal");
    assert.deepEqual([calls[1].method, (calls[1].body as { id: string }).id, (calls[1].body as { name: string }).name], ["PUT", "srv1", "改名"]);

    await client.saveView({ ...docView, id: "v2", name: "个人", scope: "personal", ownerId: "u1" } as ViewDefinition);
    assert.deepEqual([calls[2].method, (calls[2].body as { id: string }).id, (calls[2].body as { scope: string }).scope], ["PUT", "v2", "personal"]);

    await assert.rejects(client.saveView({ ...docView, id: "preset_all", scope: "shared", preset: true } as ViewDefinition, "shared"), (e: unknown) => {
      assert.ok(e instanceof TableClientError);
      assert.equal((e as TableClientError).status, 403);
      return true;
    });
    assert.equal(calls[3].method, "PUT", "预置视图交给服务端拒绝，不会被当成新视图另建一份");

    await client.removeView("srv1");
    assert.deepEqual([calls[4].method, calls[4].url], ["DELETE", "/api/base/pms/task/views?id=srv1"]);
  });

  it("结构：PATCH /fields 带 revision，响应是表结构负载（字段 / 视图 / 新版本号）；409 抛 TableClientError 并带 code", async () => {
    const field = { id: "c1", name: "备注", type: "text" as const };
    let conflict = false;
    const { calls, fetch } = makeFetch((call) => {
      if (conflict) return { status: 409, body: { error: "表结构已被他人修改，请刷新后重试", code: "REVISION_CONFLICT" } };
      const body = call.body as { fields: FieldDefinition[]; revision: number };
      return { status: 200, body: { ...basePayload, table: { ...baseTable, fields: body.fields, revision: body.revision + 1 } } };
    });
    const client = createBaseTableClient("pms", "task", {}, { fetch, initialPayload: seeded() });
    const saved = await client.saveFields([field]);
    assert.deepEqual(calls[0], { url: "/api/base/pms/task/fields", method: "PATCH", body: { fields: [field], revision: 7 } });
    assert.deepEqual(saved.fields, [field]);
    assert.equal(saved.revision, 8);
    assert.deepEqual(saved.views.map((v) => [v.id, v.preset]), [["preset_all", true], ["v2", false]]);
    await client.saveFields([field]);
    assert.equal((calls[1].body as { revision: number }).revision, 8, "下一次保存带上新版本号");
    conflict = true;
    await assert.rejects(client.saveFields([field]), (e: unknown) => {
      assert.ok(e instanceof TableClientError);
      assert.equal((e as TableClientError).status, 409);
      assert.equal((e as TableClientError).code, "REVISION_CONFLICT");
      return true;
    });
  });

  it("关联目标：GET /relation-targets 带 fieldId、关键字与固定 scope，返回 items", async () => {
    const items = [{ id: "m1", title: "里程碑一", icon: null }];
    const { calls, fetch } = makeFetch(() => ({ status: 200, body: { items } }));
    const client = createBaseTableClient("pms", "task", { projectId: "pj1" }, { fetch });
    assert.deepEqual(await client.searchRelationTargets!("sys_milestone", "里程碑"), items);
    assert.equal(calls[0].method, "GET");
    assert.equal(calls[0].url, `/api/base/pms/task/relation-targets?${new URLSearchParams({ fieldId: "sys_milestone", q: "里程碑", projectId: "pj1" })}`);
  });
});

// ── view-state ──
const sharedView = { ...docView, id: "v1" } as ViewDefinition;
const presetView = { ...docView, id: "v2", preset: true } as ViewDefinition & { preset: boolean };
const ownPersonal = { ...docView, id: "v3", scope: "personal" as const, ownerId: "u1" } as ViewDefinition;

const docWriter: ViewAccess = { mode: "client", personalViews: false, canWrite: true, canManage: true, userId: null };
const docReader: ViewAccess = { mode: "client", personalViews: false, canWrite: false, canManage: false, userId: null };
const baseMember: ViewAccess = { mode: "server", personalViews: true, canWrite: true, canManage: false, userId: "u1" };
const baseAdmin: ViewAccess = { mode: "server", personalViews: true, canWrite: true, canManage: true, userId: "u1" };

describe("view-state 规则矩阵", () => {
  it("viewPersistMode：个人视图 auto；云文档可写 auto / 只读 draft；服务端共享视图 draft", () => {
    assert.equal(viewPersistMode(ownPersonal, baseMember), "auto");
    assert.equal(viewPersistMode(sharedView, docWriter), "auto");
    assert.equal(viewPersistMode(sharedView, docReader), "draft");
    assert.equal(viewPersistMode(sharedView, baseMember), "draft");
    assert.equal(viewPersistMode(sharedView, baseAdmin), "draft");
    assert.equal(viewPersistMode(presetView, baseAdmin), "draft");
  });

  it("viewSaveTargets：云文档读者没有任何保存目标（与今天一致）", () => {
    assert.deepEqual(viewSaveTargets(sharedView, docWriter), { personal: false, shared: true });
    assert.deepEqual(viewSaveTargets(sharedView, docReader), { personal: false, shared: false });
    assert.deepEqual(viewSaveTargets(sharedView, baseMember), { personal: true, shared: false });
    assert.deepEqual(viewSaveTargets(sharedView, baseAdmin), { personal: true, shared: true });
    assert.deepEqual(viewSaveTargets(ownPersonal, baseMember), { personal: true, shared: false });
    // 预置视图只读：管理员也只能另存
    assert.deepEqual(viewSaveTargets(presetView, baseAdmin), { personal: true, shared: false });
  });

  it("viewTabActions：预置视图不可删 / 不可改名；个人视图全开；共享视图只剩一个时不可删", () => {
    assert.deepEqual(viewTabActions(ownPersonal, baseMember, 2), { rename: true, duplicate: true, remove: true });
    assert.deepEqual(viewTabActions(presetView, baseAdmin, 2), { rename: false, duplicate: true, remove: false });
    assert.deepEqual(viewTabActions(sharedView, baseAdmin, 1), { rename: true, duplicate: true, remove: false });
    assert.deepEqual(viewTabActions(sharedView, baseAdmin, 2), { rename: true, duplicate: true, remove: true });
    assert.deepEqual(viewTabActions(sharedView, baseMember, 2), { rename: false, duplicate: true, remove: false });
    // 云文档读者：没有任何动作（与今天 canWrite=false 时菜单为空一致）
    assert.deepEqual(viewTabActions(sharedView, docReader, 2), { rename: false, duplicate: false, remove: false });
    // 云文档作者：全部允许（与 buildViewTabMenuItems 一致）
    assert.deepEqual(viewTabActions(sharedView, docWriter, 2), { rename: true, duplicate: true, remove: true });
  });

  it("newViewScope：可管 → shared；否则有个人视图 → personal；读者 null", () => {
    assert.equal(newViewScope(docWriter), "shared");
    assert.equal(newViewScope(docReader), null);
    assert.equal(newViewScope(baseMember), "personal");
    assert.equal(newViewScope(baseAdmin), "shared");
  });

  it("草稿：set / dirty / 改回即清除 / clear", () => {
    const tweaked = { ...sharedView, sorts: [{ propertyId: "p1", direction: "asc" as const }] };
    let drafts: ViewDrafts = {};
    drafts = setViewDraft(drafts, sharedView, tweaked);
    assert.equal(isViewDirty(sharedView, drafts), true);
    drafts = setViewDraft(drafts, sharedView, { ...sharedView });
    assert.equal(isViewDirty(sharedView, drafts), false);
    drafts = setViewDraft(drafts, sharedView, tweaked);
    drafts = clearViewDraft(drafts, sharedView.id);
    assert.equal(isViewDirty(sharedView, drafts), false);
    // sameViewConfig 忽略 id / name / scope
    assert.equal(sameViewConfig(sharedView, { ...sharedView, id: "other", name: "别的", scope: "personal" }), true);
  });

  it("toPersonalView：深拷贝 + personal 标记，不带 preset", () => {
    const personal = toPersonalView(presetView, { id: "v9", userId: "u1" });
    assert.equal(personal.scope, "personal");
    assert.equal(personal.ownerId, "u1");
    assert.equal(personal.name, `${presetView.name}（我的）`);
    assert.equal("preset" in personal, false);
    assert.notEqual(personal.filters, presetView.filters);
  });

  it("partitionViews：其他人的个人视图被丢弃，保持输入顺序", () => {
    const others = { ...docView, id: "v4", scope: "personal" as const, ownerId: "u2" } as ViewDefinition;
    const { shared, personal } = partitionViews([sharedView, ownPersonal, others], "u1");
    assert.deepEqual(shared.map((v) => v.id), ["v1"]);
    assert.deepEqual(personal.map((v) => v.id), ["v3"]);
  });
});

// ── field-rules ──
const fld = (id: string, type: FieldDefinition["type"], extra: Partial<FieldDefinition> = {}): FieldDefinition => ({
  id,
  name: id,
  type,
  ...extra,
});

describe("fieldLockRules", () => {
  it("普通字段全开；标题列不可删 / 不可隐藏 / 不可改类型", () => {
    const normal = fieldLockRules(fld("a", "text"));
    assert.equal(normal.canDelete, true);
    assert.equal(normal.locked, false);
    const title = fieldLockRules(fld("t", "title"));
    assert.equal(title.canDelete, false);
    assert.equal(title.canHide, false);
    assert.equal(title.canChangeType, false);
    const relation = fieldLockRules(fld("r", "relation"));
    assert.equal(relation.canChangeType, false);
  });

  it("schema 锁：不可删 / 不可改类型，可以改名；full 锁：只剩隐藏", () => {
    const schema = fieldLockRules(fld("s", "text", { system: { key: "status", lock: "schema" } }));
    assert.equal(schema.canDelete, false);
    assert.equal(schema.canChangeType, false);
    assert.equal(schema.canRename, true);
    const full = fieldLockRules(fld("f", "select", { system: { key: "status", lock: "full" } }));
    assert.equal(full.canRename, false);
    assert.equal(full.canDelete, false);
    assert.equal(full.canEditOptions, false);
    assert.equal(full.canHide, true);
  });
});

describe("buildFieldMenuItems", () => {
  const handlers = { onCopyName: () => {} };
  const field = fld("a", "text");

  it("未锁定字段与 buildColumnMenuItems(canWrite:true) 深度一致", () => {
    const mine = buildFieldMenuItems(field, { canManage: true, canTweakView: false }, handlers);
    const reference = buildColumnMenuItems(field as unknown as PropertyDefinition, { canWrite: true }, handlers);
    assert.deepEqual(mine, reference);
  });

  it("full 锁禁用编辑与删除；schema 锁禁用删除", () => {
    const full = fld("f", "text", { system: { key: "x", lock: "full" } });
    const items = buildFieldMenuItems(full, { canManage: true, canTweakView: false }, handlers);
    const byKey = new Map(items.filter((i) => "key" in i).map((i) => [(i as { key: string }).key, i]));
    assert.equal((byKey.get("edit-prop") as { disabled?: boolean }).disabled, true);
    assert.equal((byKey.get("delete-prop") as { disabled?: boolean }).disabled, true);

    const schema = fld("s", "text", { system: { key: "x", lock: "schema" } });
    const items2 = buildFieldMenuItems(schema, { canManage: true, canTweakView: false }, handlers);
    const byKey2 = new Map(items2.filter((i) => "key" in i).map((i) => [(i as { key: string }).key, i]));
    assert.equal((byKey2.get("delete-prop") as { disabled?: boolean }).disabled, true);
    assert.equal((byKey2.get("edit-prop") as { disabled?: boolean }).disabled, undefined);
  });

  it("只能调整视图的成员：排序 / 筛选 / 复制列名 / 隐藏列；标题列无隐藏", () => {
    const items = buildFieldMenuItems(field, { canManage: false, canTweakView: true }, handlers);
    const keys = items.filter((i) => "key" in i).map((i) => (i as { key: string }).key);
    assert.deepEqual(keys, ["sort-asc", "sort-desc", "filter-col", "copy-col-name", "hide-col"]);
    const titleItems = buildFieldMenuItems(fld("t", "title"), { canManage: false, canTweakView: true }, handlers);
    const hide = titleItems.find((i) => "key" in i && i.key === "hide-col");
    assert.equal((hide as { hidden?: boolean }).hidden, true);
  });

  it("只读成员只剩复制列名", () => {
    const items = buildFieldMenuItems(field, { canManage: false, canTweakView: false }, handlers);
    const keys = items.filter((i) => "key" in i).map((i) => (i as { key: string }).key);
    assert.deepEqual(keys, ["copy-col-name"]);
  });
});

describe("fieldFilterOperators", () => {
  it("多位人员用包含类；创建人按人员；deliverable/im_source 只有空值判断；autonumber/lookup 按文本", () => {
    assert.deepEqual(fieldFilterOperators(fld("p", "person", { person: { multiple: true } })), [
      "contains",
      "not_contains",
      "is_empty",
      "is_not_empty",
    ]);
    assert.ok(fieldFilterOperators(fld("c", "created_by")).includes("equals"));
    assert.deepEqual(fieldFilterOperators(fld("d", "deliverable")), ["is_empty", "is_not_empty"]);
    assert.deepEqual(fieldFilterOperators(fld("i", "im_source")), ["is_empty", "is_not_empty"]);
    assert.ok(fieldFilterOperators(fld("a", "autonumber")).includes("not_contains"));
    assert.ok(fieldFilterOperators(fld("l", "lookup")).includes("equals"));
    assert.deepEqual(fieldFilterOperators(fld("cb", "checkbox")), ["is_checked", "is_not_checked"]);
  });
});

describe("resolveMeFilters / serializeViewQuery", () => {
  const fields = [fld("assignee", "person"), fld("title", "title")];
  const filters = [
    { propertyId: "assignee", operator: "equals" as const, value: ME_TOKEN },
    { any: [{ propertyId: "assignee", operator: "equals" as const, value: ME_TOKEN }] },
    { propertyId: "title", operator: "contains" as const, value: ME_TOKEN },
  ];

  it("已知用户：@me 在人员字段（含 any 组）里被替换，非人员字段不动，输入不被修改", () => {
    const before = JSON.stringify(filters);
    const out = resolveMeFilters(filters, fields, "u1");
    assert.equal((out[0] as { value: string }).value, "u1");
    assert.equal((out[1] as { any: { value: string }[] }).any[0].value, "u1");
    assert.equal((out[2] as { value: string }).value, ME_TOKEN);
    assert.equal(JSON.stringify(filters), before);
  });

  it("未知用户：令牌原样保留（交给服务端解析）", () => {
    const out = resolveMeFilters(filters, fields, null);
    assert.equal((out[0] as { value: string }).value, ME_TOKEN);
  });

  it("serializeViewQuery：无 viewId、无 undefined 键、search 去空白", () => {
    const view = {
      ...docView,
      filters: [{ propertyId: "assignee", operator: "equals" as const, value: ME_TOKEN }],
      sorts: [{ propertyId: "p1", direction: "desc" as const }],
    } as ViewDefinition;
    const q = serializeViewQuery(view, { fields, userId: "u1", search: "  你好  " });
    assert.equal("viewId" in q, false);
    assert.equal(q.search, "你好");
    assert.equal(JSON.stringify(q).includes("undefined"), false);
    assert.deepEqual(q.sorts, view.sorts);
    const f = (q.filters?.[0] as { value: string }).value;
    assert.equal(f, "u1");
    const empty = serializeViewQuery({ ...docView } as ViewDefinition, { fields, userId: null, search: "   " });
    assert.equal("search" in empty, false);
    assert.equal("filters" in empty, false);
    assert.equal("sorts" in empty, false);
  });
});

// ── insertRowAfter 纯函数 ──
describe("insertRowAfter（在下方新建记录）", () => {
  const mkRow = (id: string, sortOrder: number): RowDTO =>
    ({
      id,
      title: id,
      icon: null,
      cover: null,
      sortOrder,
      properties: {},
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      relations: {},
      computed: {},
    }) as RowDTO;

  it("插到目标行之后，sortOrder 重排为下标，id 列表含新行", () => {
    const rows = [mkRow("a", 0), mkRow("b", 1), mkRow("c", 2)];
    const created = mkRow("new", 99);
    const result = insertRowAfter(rows, created, "a");
    assert.ok(result);
    assert.deepEqual(result.rows.map((r) => r.id), ["a", "new", "b", "c"]);
    assert.deepEqual(result.rows.map((r) => r.sortOrder), [0, 1, 2, 3]);
    assert.deepEqual(result.orderedIds, ["a", "new", "b", "c"]);
    // 未变动的行保持对象身份（React memo 友好）
    assert.equal(result.rows[0], rows[0]);
  });

  it("插入末尾行之后 / afterRowId 不存在返回 null / 输入不被修改", () => {
    const rows = [mkRow("a", 0), mkRow("b", 1)];
    const created = mkRow("new", 99);
    const tail = insertRowAfter(rows, created, "b");
    assert.deepEqual(tail?.rows.map((r) => r.id), ["a", "b", "new"]);
    assert.equal(insertRowAfter(rows, created, "missing"), null);
    assert.deepEqual(rows.map((r) => r.sortOrder), [0, 1], "原数组未变");
    assert.equal(rows.length, 2);
  });
});
