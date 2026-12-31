/**
 * WorkspaceClient：BaseWorkspace 访问一张表的统一入口。
 * createDocTableClient 逐请求包装今天的云文档多维表格接口（本地筛选排序）；
 * createBaseTableClient 访问 Base 服务端分页接口，URL 与请求 / 响应形状和 src/app/api/base/[app]/[table]/** 一一对应（见 baseTableUrls）。
 * 纯逻辑，不依赖 React。
 */
import {
  DATABASE_VIEW_TYPES,
  isFilterGroup,
  type DatabasePayload,
  type TargetDatabaseSummary,
} from "@/lib/docs/database/types";
import { DOC_FIELD_TYPES } from "@/lib/base/core/fields";
import {
  BASE_CUSTOM_FIELD_TYPES,
  baseTableRef,
  VIEW_TYPES,
  type FieldDefinition,
  type FieldType,
  type GroupPage,
  type RowDTO,
  type RowInput,
  type RowPage,
  type RowPatch,
  type RowPosition,
  type RowWriteDTO,
  type TableClient,
  type TablePayload,
  type TableRef,
  type ViewDefinition,
  type ViewQuery,
  type ViewScope,
  type ViewType,
} from "@/lib/base/core/types";
import { emptyViewPrefs, readViewPrefs, type ViewPrefs } from "@/lib/base/core/view-prefs";

export type TableMode = "client" | "server";

export interface TableClientFeatures {
  personalViews: boolean;
  viewTypes: readonly ViewType[];
  fieldTypes: readonly FieldType[];
  multiPerson: boolean;
  trashRows: boolean;
}

export interface WorkspaceView extends ViewDefinition {
  /** 应用模板自带的预置视图，永远不可删除 / 改名 */
  preset?: boolean;
}

export interface WorkspacePayload extends Omit<TablePayload, "views"> {
  views: WorkspaceView[];
  /** Base 表的用户视图偏好；云文档客户端不下发也不支持 */
  viewPrefs?: ViewPrefs;
  relatedTables: Record<string, TargetDatabaseSummary>;
  currentUserId: string | null;
}

export interface SchemaSaveResult {
  fields: FieldDefinition[];
  views: WorkspaceView[];
  revision: number;
}

/** 关联字段可选的目标行 */
export interface RelationTarget {
  id: string;
  title: string;
  icon: string | null;
}

/** 服务端分页查询的结果：行源支持时另带按视图统计设置算出的整表聚合值 */
export type WorkspaceRowPage = RowPage & { aggregates?: Record<string, number | string | null> };

export class TableClientError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "TableClientError";
  }
}

export interface WorkspaceClient extends TableClient {
  readonly mode: TableMode;
  readonly features: TableClientFeatures;
  load(query?: ViewQuery): Promise<WorkspacePayload>;
  query(query: ViewQuery): Promise<WorkspaceRowPage>;
  saveView(view: ViewDefinition, scope?: ViewScope, opts?: { afterViewId?: string }): Promise<WorkspaceView>;
  saveFields(fields: FieldDefinition[], views?: ViewDefinition[]): Promise<SchemaSaveResult>;
  duplicateRows?(rowIds: string[]): Promise<string[]>;
  /** 提交整张表的完整顺序（云文档）；漏掉的行会被服务端排到最后，不能只传筛选后的行 */
  reorderRows?(orderedRowIds: string[]): Promise<void>;
  /** 把一行排到另一行紧前 / 紧后，可同时改字段（任务表） */
  moveRow?(rowId: string, position: RowPosition, patch?: RowPatch): Promise<RowWriteDTO>;
  updateRelation?(rowId: string, fieldId: string, add: string[], remove: string[]): Promise<void>;
  createRelation?(targetTableId: string, name: string, pairedName: string): Promise<void>;
  listRelationTargets?(): Promise<{ id: string; title: string; icon: string | null; spaceName: string }[]>;
  /** 按关键字搜索某个关联字段可选的目标行（Base 表的关联目标不随表结构下发，按需查询） */
  searchRelationTargets?(fieldId: string, q?: string, scope?: Record<string, string>): Promise<RelationTarget[]>;
  saveViewPrefs?(prefs: ViewPrefs): Promise<ViewPrefs>;
  resetViewPrefs?(): Promise<ViewPrefs>;
}

type FetchLike = typeof fetch;

/** 云文档多维表格可创建的字段类型：基础类型加上查找引用与自动编号（与 core 的 DOC_FIELD_TYPES 一致，标题列除外） */
const DOC_CREATABLE_TYPES: readonly FieldType[] = DOC_FIELD_TYPES.filter((t) => t !== "title");

async function readJson(res: Response): Promise<Record<string, unknown>> {
  try {
    return (await res.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}

// ── 云文档负载 → 通用负载 ──

export function docPayloadToWorkspace(payload: DatabasePayload): WorkspacePayload {
  return {
    table: {
      tableKind: "doc",
      tableRef: payload.id,
      name: payload.title,
      icon: payload.icon,
      source: "doc",
      entityKey: null,
      appKey: null,
      fields: payload.properties as FieldDefinition[],
      revision: payload.revision,
      rowAcl: {},
      canWrite: payload.canWrite,
      canManage: payload.canWrite,
    },
    views: payload.views as WorkspaceView[],
    members: payload.members,
    relatedTables: payload.relatedDatabases,
    page: { rows: payload.rows as RowDTO[], total: payload.rows.length, nextCursor: null },
    currentUserId: payload.viewerId ?? null,
  };
}

// ── 云文档客户端（本地求值，结构与今天 database-workspace.tsx 的请求一一对应）──

export function createDocTableClient(
  documentId: string,
  opts: { fetch?: FetchLike; initialData?: DatabasePayload } = {},
): WorkspaceClient {
  const doFetch: FetchLike = opts.fetch ?? fetch;
  const base = `/api/docs/databases/${documentId}`;
  let schema: { fields: FieldDefinition[]; views: WorkspaceView[]; revision: number } | null = opts.initialData
    ? {
        fields: opts.initialData.properties as FieldDefinition[],
        views: opts.initialData.views as WorkspaceView[],
        revision: opts.initialData.revision,
      }
    : null;
  // 所有结构写入串行经过同一个 promise 队列，避免并发 PATCH 的 revision 冲突
  let queue: Promise<unknown> = Promise.resolve();

  const jsonHeaders = { "Content-Type": "application/json" };

  async function load(): Promise<WorkspacePayload> {
    const res = await doFetch(base, { cache: "no-store" } as RequestInit);
    const json = await readJson(res);
    if (!res.ok) throw new TableClientError(res.status, (json.error as string) ?? "加载多维表格失败");
    const payload = docPayloadToWorkspace(json as unknown as DatabasePayload);
    schema = { fields: payload.table.fields, views: payload.views, revision: payload.table.revision };
    return payload;
  }

  async function patchSchema(fields: FieldDefinition[], views: WorkspaceView[]): Promise<SchemaSaveResult> {
    if (!schema) await load();
    const state = schema!;
    const res = await doFetch(base, {
      method: "PATCH",
      headers: jsonHeaders,
      body: JSON.stringify({ properties: fields, views, expectedRevision: state.revision }),
    });
    const json = await readJson(res);
    if (!res.ok) throw new TableClientError(res.status, (json.error as string) ?? "保存结构失败");
    const result: SchemaSaveResult = {
      revision: (json.revision as number) ?? state.revision + 1,
      fields: (json.properties as FieldDefinition[]) ?? fields,
      views: (json.views as WorkspaceView[]) ?? views,
    };
    schema = { fields: result.fields, views: result.views, revision: result.revision };
    return result;
  }

  /** 串行化结构写入；失败后队列仍然可用 */
  function enqueueSchemaWrite<T>(fn: () => Promise<T>): Promise<T> {
    const run = queue.then(fn, fn);
    queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function writeRows(action: Record<string, unknown>): Promise<Record<string, unknown>> {
    const res = await doFetch(`${base}/rows/bulk`, {
      method: "POST",
      headers: jsonHeaders,
      body: JSON.stringify(action),
    });
    const json = await readJson(res);
    return { ...json, __status: res.status, __ok: res.ok };
  }

  const client: WorkspaceClient = {
    mode: "client",
    features: {
      personalViews: false,
      viewTypes: DATABASE_VIEW_TYPES,
      fieldTypes: DOC_CREATABLE_TYPES,
      multiPerson: true,
      trashRows: true,
    },
    table: { tableKind: "doc", tableRef: documentId },

    load,

    async query(): Promise<RowPage> {
      throw new TableClientError(501, "云文档多维表格在本地筛选排序");
    },

    async getRows(rowIds) {
      const payload = await load();
      const want = new Set(rowIds);
      return (payload.page?.rows ?? []).filter((r) => want.has(r.id));
    },

    async createRow(input: RowInput): Promise<RowDTO> {
      const res = await doFetch(`${base}/rows`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ title: input.title ?? "", properties: input.properties ?? {} }),
      });
      const json = await readJson(res);
      if (!res.ok || !json.row) throw new TableClientError(res.status, (json.error as string) ?? "新建记录失败");
      return json.row as RowDTO;
    },

    async updateRow(rowId: string, patch: RowPatch): Promise<RowDTO> {
      const res = await doFetch(`${base}/rows/${rowId}`, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify(patch),
      });
      const json = await readJson(res);
      if (!res.ok || !json.row) throw new TableClientError(res.status, (json.error as string) ?? "更新记录失败");
      return json.row as RowDTO;
    },

    async removeRows(rowIds) {
      const json = await writeRows({ action: "delete", rowIds });
      if (!json.__ok) throw new TableClientError(json.__status as number, (json.error as string) ?? "删除失败");
      return rowIds;
    },

    async duplicateRows(rowIds) {
      const json = await writeRows({ action: "duplicate", rowIds });
      if (!json.__ok) throw new TableClientError(json.__status as number, (json.error as string) ?? "复制失败");
      return (json.createdIds as string[]) ?? [];
    },

    async reorderRows(orderedRowIds) {
      // 拖拽排序失败静默（与今天一致）
      await writeRows({ action: "reorder", orderedRowIds }).catch(() => {});
    },

    async updateRelation(rowId, fieldId, add, remove) {
      const res = await doFetch(`${base}/rows/${rowId}/relations/${fieldId}`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ add, remove }),
      });
      const json = await readJson(res);
      if (!res.ok) throw new TableClientError(res.status, (json.error as string) ?? "更新关联失败");
    },

    async createRelation(targetTableId, name, pairedName) {
      const res = await doFetch(`${base}/relations`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({ targetDatabaseId: targetTableId, name, pairedName }),
      });
      const json = await readJson(res);
      if (!res.ok) throw new TableClientError(res.status, (json.error as string) ?? "创建关联失败");
    },

    async listRelationTargets() {
      const res = await doFetch(`/api/docs/databases`);
      const json = await readJson(res);
      return (json.databases as { id: string; title: string; icon: string | null; spaceName: string }[]) ?? [];
    },

    saveView(view, _scope, saveOpts) {
      return enqueueSchemaWrite(async () => {
        if (!schema) await load();
        const state = schema!;
        const next = [...state.views];
        const idx = next.findIndex((v) => v.id === view.id);
        if (idx >= 0) {
          next[idx] = view as WorkspaceView;
        } else {
          const afterIdx = saveOpts?.afterViewId ? next.findIndex((v) => v.id === saveOpts.afterViewId) : -1;
          next.splice(afterIdx >= 0 ? afterIdx + 1 : next.length, 0, view as WorkspaceView);
        }
        await patchSchema(state.fields, next);
        return view as WorkspaceView;
      });
    },

    removeView(viewId) {
      return enqueueSchemaWrite(async () => {
        if (!schema) await load();
        const state = schema!;
        await patchSchema(
          state.fields,
          state.views.filter((v) => v.id !== viewId),
        );
      });
    },

    saveFields(fields, views) {
      return enqueueSchemaWrite(async () => {
        if (!schema) await load();
        const state = schema!;
        return patchSchema(fields, (views as WorkspaceView[] | undefined) ?? state.views);
      });
    },
  };
  return client;
}

// ── Base 服务端客户端 ──
// 每个方法对应 src/app/api/base/[app]/[table]/** 里的一个路由（业务实现在 src/lib/base/server/{service,views}.ts）：
//   load               GET    /api/base/:app/:table                  → 表结构 + 视图 + 成员 + currentUserId（不含行）
//   query              POST   /api/base/:app/:table/query            → RowPage（nextCursor 为字符串偏移；可带 aggregates）
//   getRows            POST   /api/base/:app/:table/rows/bulk        { action: "get", rowIds } → { rows }
//   removeRows         POST   /api/base/:app/:table/rows/bulk        { action: "delete", rowIds } → { deleted }
//   createRow          POST   /api/base/:app/:table/rows             RowInput + scope → { row }
//   updateRow          PATCH  /api/base/:app/:table/rows/:rowId      RowPatch → { row }
//   moveRow            PATCH  /api/base/:app/:table/rows/:rowId      RowPatch + position → { row }（仅任务表）
//   saveView（新建）    POST   /api/base/:app/:table/views            视图配置 + scope → { view }（id 由服务端分配）
//   saveView（修改）    PUT    /api/base/:app/:table/views            视图配置 + scope + id → { view }
//   removeView         DELETE /api/base/:app/:table/views?id=        → { ok }
//   saveFields         PATCH  /api/base/:app/:table/fields           { fields, revision } → 表结构负载（409 为版本冲突）
//   searchRelationTargets GET /api/base/:app/:table/relation-targets?fieldId=&q=&<scope> → { items }
// 预置视图带 preset: true（id 为 preset_<key>），只读。

export function baseTableUrls(appKey: string, tableKey: string) {
  const base = `/api/base/${encodeURIComponent(appKey)}/${encodeURIComponent(tableKey)}`;
  return {
    base,
    query: `${base}/query`,
    rows: `${base}/rows`,
    row: (rowId: string) => `${base}/rows/${encodeURIComponent(rowId)}`,
    rowsBulk: `${base}/rows/bulk`,
    views: `${base}/views`,
    view: (viewId: string) => `${base}/views?id=${encodeURIComponent(viewId)}`,
    fields: `${base}/fields`,
    relationTargets: `${base}/relation-targets`,
    viewPrefs: `${base}/view-prefs`,
  };
}

type Raw = Record<string, unknown>;

function normalizeView(raw: Raw): WorkspaceView {
  return { ...(raw as unknown as WorkspaceView), preset: raw.preset === true };
}

function normalizeGroup(raw: Raw): GroupPage {
  return {
    key: typeof raw.key === "string" ? raw.key : null,
    label: typeof raw.label === "string" ? raw.label : "",
    total: typeof raw.total === "number" ? raw.total : 0,
    rows: Array.isArray(raw.rows) ? (raw.rows as RowDTO[]) : [],
    nextCursor: typeof raw.nextCursor === "string" ? raw.nextCursor : null,
  };
}

function normalizePage(raw: Raw): WorkspaceRowPage {
  const rows = Array.isArray(raw.rows) ? (raw.rows as RowDTO[]) : [];
  return {
    rows,
    total: typeof raw.total === "number" ? raw.total : rows.length,
    nextCursor: typeof raw.nextCursor === "string" ? raw.nextCursor : null,
    ...(Array.isArray(raw.groups) ? { groups: (raw.groups as Raw[]).map(normalizeGroup) } : {}),
    ...(raw.aggregates && typeof raw.aggregates === "object" ? { aggregates: raw.aggregates as WorkspaceRowPage["aggregates"] } : {}),
  };
}

function normalizePayload(raw: Raw): WorkspacePayload {
  const views = Array.isArray(raw.views) ? (raw.views as Raw[]).map(normalizeView) : [];
  let viewPrefs = emptyViewPrefs();
  if (raw.viewPrefs !== undefined) viewPrefs = readViewPrefs(raw.viewPrefs, views);
  return {
    table: raw.table as TablePayload["table"],
    views,
    viewPrefs,
    members: (raw.members as WorkspacePayload["members"]) ?? [],
    // Base 表的关联目标不随表结构下发，按需走 searchRelationTargets
    relatedTables: {},
    page: raw.page && typeof raw.page === "object" ? normalizePage(raw.page as Raw) : undefined,
    currentUserId: typeof raw.currentUserId === "string" ? raw.currentUserId : null,
  };
}

/** 视图请求体：视图配置 + scope，去掉服务端决定的 id / 所有者 / 排序与只读标记 */
function viewBody(view: ViewDefinition, scope: ViewScope): Raw {
  const body: Raw = { ...view, scope };
  delete body.id;
  delete body.ownerId;
  delete body.sortOrder;
  delete body.preset;
  return body;
}

/** 行写入响应 { row, orcaTakeover? } → 行，自动接手结果并在行上交给调用方提示 */
function rowWrite(json: Raw): RowWriteDTO {
  const row = json.row as RowDTO;
  return Array.isArray(json.orcaTakeover) ? { ...row, orcaTakeover: json.orcaTakeover as RowWriteDTO["orcaTakeover"] } : row;
}

export function createBaseTableClient(
  appKey: string,
  tableKey: string,
  fixedScope: Record<string, string> = {},
  opts: { fetch?: FetchLike; initialPayload?: WorkspacePayload } = {},
): WorkspaceClient {
  const doFetch: FetchLike = opts.fetch ?? fetch;
  const urls = baseTableUrls(appKey, tableKey);
  const jsonHeaders = { "Content-Type": "application/json" };
  const hasScope = Object.keys(fixedScope).length > 0;
  let revision = 0;
  // 服务端下发过的视图（含预置视图）：saveView 据此区分新建（POST，服务端分配 id）与修改（PUT；预置视图由服务端拒绝）
  const serverViewIds = new Set<string>();

  function remember(payload: Pick<WorkspacePayload, "table" | "views">) {
    revision = payload.table.revision;
    for (const v of payload.views) serverViewIds.add(v.id);
  }
  if (opts.initialPayload) remember(opts.initialPayload);

  /** 表结构响应 → 负载。固定范围已经给了值的字段，要求它为空的预置视图必然没有行（限定到一个项目时的「独立任务」），不返回 */
  function receive(raw: Raw): WorkspacePayload {
    const payload = normalizePayload(raw);
    remember(payload);
    const scoped = new Set(payload.table.fields.filter((f) => f.system && fixedScope[f.system.key]).map((f) => f.id));
    const alwaysEmpty = (v: WorkspaceView) => v.preset && v.filters.some((f) => !isFilterGroup(f) && f.operator === "is_empty" && scoped.has(f.propertyId));
    return { ...payload, views: payload.views.filter((v) => !alwaysEmpty(v)) };
  }

  async function request(url: string, init: RequestInit, fallback: string): Promise<Raw> {
    const res = await doFetch(url, init);
    const json = await readJson(res);
    if (!res.ok) throw new TableClientError(res.status, (json.error as string) ?? fallback, json.code as string | undefined);
    return json;
  }

  const send = (method: string, url: string, body: unknown, fallback: string) =>
    request(url, { method, headers: jsonHeaders, body: JSON.stringify(body) }, fallback);

  const client: WorkspaceClient = {
    mode: "server",
    features: {
      personalViews: true,
      viewTypes: VIEW_TYPES,
      fieldTypes: BASE_CUSTOM_FIELD_TYPES,
      multiPerson: true,
      trashRows: false,
    },
    table: { tableKind: "base", tableRef: baseTableRef(appKey, tableKey) },

    async load(): Promise<WorkspacePayload> {
      return receive(await request(urls.base, { cache: "no-store" }, "加载表格失败"));
    },

    async query(q: ViewQuery): Promise<WorkspaceRowPage> {
      const scope = { ...fixedScope, ...q.scope };
      const body: Raw = { ...q };
      delete body.scope;
      if (Object.keys(scope).length > 0) body.scope = scope;
      return normalizePage(await send("POST", urls.query, body, "查询记录失败"));
    },

    async getRows(rowIds) {
      if (!rowIds.length) return [];
      const json = await send("POST", urls.rowsBulk, { action: "get", rowIds }, "读取记录失败");
      return Array.isArray(json.rows) ? (json.rows as RowDTO[]) : [];
    },

    async createRow(input: RowInput): Promise<RowWriteDTO> {
      return rowWrite(await send("POST", urls.rows, hasScope ? { ...input, scope: fixedScope } : input, "新建记录失败"));
    },

    async updateRow(rowId, patch): Promise<RowWriteDTO> {
      return rowWrite(await send("PATCH", urls.row(rowId), patch, "更新记录失败"));
    },

    ...(appKey === "pms" && tableKey === "task"
      ? {
          async moveRow(rowId: string, position: RowPosition, patch: RowPatch = {}): Promise<RowWriteDTO> {
            return rowWrite(await send("PATCH", urls.row(rowId), { ...patch, position }, "调整顺序失败"));
          },
        }
      : {}),

    async removeRows(rowIds) {
      const json = await send("POST", urls.rowsBulk, { action: "delete", rowIds }, "删除失败");
      return Array.isArray(json.deleted) ? (json.deleted as string[]) : [];
    },

    async saveView(view, scope): Promise<WorkspaceView> {
      const body = viewBody(view, scope ?? view.scope ?? "shared");
      const json = serverViewIds.has(view.id)
        ? await send("PUT", urls.views, { ...body, id: view.id }, "保存视图失败")
        : await send("POST", urls.views, body, "保存视图失败");
      const saved = normalizeView(json.view as Raw);
      serverViewIds.add(saved.id);
      return saved;
    },

    async removeView(viewId) {
      await request(urls.view(viewId), { method: "DELETE" }, "删除视图失败");
      serverViewIds.delete(viewId);
    },

    async saveViewPrefs(prefs: ViewPrefs): Promise<ViewPrefs> {
      const json = await request(
        urls.viewPrefs,
        { method: "PUT", headers: jsonHeaders, body: JSON.stringify(prefs), keepalive: true },
        "保存视图偏好失败",
      );
      return readViewPrefs(json.viewPrefs);
    },

    async resetViewPrefs(): Promise<ViewPrefs> {
      const json = await request(urls.viewPrefs, { method: "DELETE", keepalive: true }, "恢复视图偏好失败");
      return readViewPrefs(json.viewPrefs);
    },

    async saveFields(fields): Promise<SchemaSaveResult> {
      const payload = receive(await send("PATCH", urls.fields, { fields, revision }, "保存结构失败"));
      return { fields: payload.table.fields, views: payload.views, revision: payload.table.revision };
    },

    async searchRelationTargets(fieldId, q = "", scope = {}) {
      const params = new URLSearchParams({ fieldId, q });
      for (const [key, value] of Object.entries({ ...fixedScope, ...scope })) if (value) params.set(key, value);
      const json = await request(`${urls.relationTargets}?${params}`, { cache: "no-store" }, "加载关联目标失败");
      return Array.isArray(json.items) ? (json.items as RelationTarget[]) : [];
    },
  };
  return client;
}

// 引用 TableRef 类型避免未使用告警（WorkspaceClient 继承自 TableClient）
export type { TableRef };
