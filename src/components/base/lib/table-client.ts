/**
 * WorkspaceClient：BaseWorkspace 访问一张表的统一入口。
 * createDocTableClient 逐请求包装今天的云文档多维表格接口（本地筛选排序）；
 * createBaseTableClient 访问 Base 服务端分页接口（URL 与响应形状的假设集中在 baseTableUrls / normalize* 一节）。
 * 纯逻辑，不依赖 React。
 */
import {
  DATABASE_VIEW_TYPES,
  type DatabasePayload,
  type TargetDatabaseSummary,
} from "@/lib/docs/database/types";
import {
  VIEW_TYPES,
  type FieldDefinition,
  type FieldType,
  type RowDTO,
  type RowInput,
  type RowPage,
  type RowPatch,
  type TableClient,
  type TablePayload,
  type TableRef,
  type ViewDefinition,
  type ViewQuery,
  type ViewScope,
  type ViewType,
} from "@/lib/base/core/types";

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
  relatedTables: Record<string, TargetDatabaseSummary>;
  currentUserId: string | null;
}

export interface SchemaSaveResult {
  fields: FieldDefinition[];
  views: WorkspaceView[];
  revision: number;
}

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
  saveView(view: ViewDefinition, scope?: ViewScope, opts?: { afterViewId?: string }): Promise<WorkspaceView>;
  saveFields(fields: FieldDefinition[], views?: ViewDefinition[]): Promise<SchemaSaveResult>;
  duplicateRows?(rowIds: string[]): Promise<string[]>;
  reorderRows?(orderedRowIds: string[]): Promise<void>;
  updateRelation?(rowId: string, fieldId: string, add: string[], remove: string[]): Promise<void>;
  createRelation?(targetTableId: string, name: string, pairedName: string): Promise<void>;
  listRelationTargets?(): Promise<{ id: string; title: string; icon: string | null; spaceName: string }[]>;
}

type FetchLike = typeof fetch;

/** 云文档多维表格可创建的字段类型（今天属性对话框里的 13 种） */
const DOC_CREATABLE_TYPES: readonly FieldType[] = [
  "text",
  "number",
  "select",
  "multi_select",
  "date",
  "checkbox",
  "url",
  "person",
  "created_time",
  "updated_time",
  "relation",
  "formula",
  "rollup",
];

const BASE_CREATABLE_TYPES: readonly FieldType[] = [
  "text",
  "number",
  "select",
  "multi_select",
  "date",
  "checkbox",
  "url",
  "person",
  "created_time",
  "updated_time",
  "lookup",
  "deliverable",
];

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
    currentUserId: null,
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
      multiPerson: false,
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
// HTTP 路由由并行 worker 实现中；所有 URL 与响应形状的假设集中在下面这一节，联调时只改这里。

function baseTableUrls(appKey: string, tableKey: string) {
  const base = `/api/base/${appKey}/${tableKey}`;
  return {
    base,
    query: `${base}/query`,
    rows: `${base}/rows`,
    row: (rowId: string) => `${base}/rows/${rowId}`,
    rowsBulk: `${base}/rows/bulk`,
    views: `${base}/views`,
    view: (viewId: string) => `${base}/views/${viewId}`,
  };
}

type Raw = Record<string, unknown>;

/** 包装（{row} / {view} / {page} / {payload}）与裸响应都接受 */
function unwrap<T>(json: Raw, key: string): T {
  const inner = json[key];
  return (inner && typeof inner === "object" ? inner : json) as T;
}

function normalizeView(raw: Raw): WorkspaceView {
  const view = raw as unknown as WorkspaceView;
  view.preset = Boolean(raw.preset ?? raw.locked ?? raw.system ?? raw.templateKey);
  return view;
}

function normalizePage(raw: Raw): RowPage {
  const page = unwrap<Raw>(raw, "page");
  const nextCursor = (page.nextCursor as string | null) ?? (page.nextOffset != null ? String(page.nextOffset) : null);
  const groups = Array.isArray(page.groups)
    ? (page.groups as Raw[]).map((g) => ({
        key: (g.key as string | null) ?? null,
        label: (g.label as string) ?? "",
        total: (g.total as number) ?? 0,
        rows: (g.rows as RowPage["rows"]) ?? [],
        nextCursor: (g.nextCursor as string | null) ?? (g.nextOffset != null ? String(g.nextOffset) : null),
      }))
    : undefined;
  return {
    rows: (page.rows as RowPage["rows"]) ?? [],
    total: (page.total as number) ?? ((page.rows as unknown[])?.length ?? 0),
    nextCursor: nextCursor ?? null,
    ...(groups ? { groups } : {}),
  };
}

function normalizePayload(raw: Raw): WorkspacePayload {
  const payload = unwrap<Raw>(raw, "payload");
  const table = payload.table as TablePayload["table"];
  const views = ((payload.views as Raw[]) ?? []).map(normalizeView);
  return {
    table,
    views,
    members: (payload.members as WorkspacePayload["members"]) ?? [],
    relatedTables: (payload.relatedTables as WorkspacePayload["relatedTables"]) ?? {},
    page: payload.page ? normalizePage(payload.page as Raw) : undefined,
    currentUserId: (payload.currentUserId as string | null) ?? null,
  };
}

export function createBaseTableClient(
  appKey: string,
  tableKey: string,
  fixedScope: Record<string, string> = {},
  opts: { fetch?: FetchLike } = {},
): WorkspaceClient {
  const doFetch: FetchLike = opts.fetch ?? fetch;
  const urls = baseTableUrls(appKey, tableKey);
  const jsonHeaders = { "Content-Type": "application/json" };
  let revision = 0;

  const hasScope = Object.keys(fixedScope).length > 0;

  async function fail(res: Response, fallback: string): Promise<never> {
    const json = await readJson(res);
    throw new TableClientError(res.status, (json.error as string) ?? fallback, json.code as string | undefined);
  }

  async function post(url: string, body: unknown, fallback: string): Promise<Raw> {
    const res = await doFetch(url, { method: "POST", headers: jsonHeaders, body: JSON.stringify(body) });
    const json = await readJson(res);
    if (!res.ok) return fail(res, fallback);
    return json;
  }

  const client: WorkspaceClient = {
    mode: "server",
    features: {
      personalViews: true,
      viewTypes: VIEW_TYPES,
      fieldTypes: BASE_CREATABLE_TYPES,
      multiPerson: true,
      trashRows: false,
    },
    table: { tableKind: "base", tableRef: `${appKey}.${tableKey}` },

    async load(): Promise<WorkspacePayload> {
      const url = hasScope ? `${urls.base}?scope=${encodeURIComponent(JSON.stringify(fixedScope))}` : urls.base;
      const res = await doFetch(url, { cache: "no-store" } as RequestInit);
      const json = await readJson(res);
      if (!res.ok) return fail(res, "加载表格失败");
      const payload = normalizePayload(json);
      revision = payload.table.revision;
      return payload;
    },

    async query(q: ViewQuery): Promise<RowPage> {
      const scope = { ...fixedScope, ...q.scope };
      const body: Raw = { ...q };
      delete body.scope;
      if (Object.keys(scope).length > 0) body.scope = scope;
      if (typeof q.cursor === "string" && /^\d+$/.test(q.cursor)) body.offset = Number(q.cursor);
      const json = await post(urls.query, body, "查询记录失败");
      return normalizePage(json);
    },

    async getRows(rowIds) {
      const json = await post(urls.rowsBulk, { action: "get", rowIds }, "读取记录失败");
      return (json.rows as RowDTO[]) ?? [];
    },

    async createRow(input: RowInput): Promise<RowDTO> {
      const body: Raw = { ...input };
      if (hasScope) body.scope = fixedScope;
      const json = await post(urls.rows, body, "新建记录失败");
      return unwrap<RowDTO>(json, "row");
    },

    async updateRow(rowId, patch): Promise<RowDTO> {
      const res = await doFetch(urls.row(rowId), {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify(patch),
      });
      const json = await readJson(res);
      if (!res.ok) return fail(res, "更新记录失败");
      return unwrap<RowDTO>(json, "row");
    },

    async removeRows(rowIds) {
      const json = await post(urls.rowsBulk, { action: "delete", rowIds }, "删除失败");
      return (json.rowIds as string[]) ?? (json.deletedIds as string[]) ?? rowIds;
    },

    async saveView(view, scope): Promise<WorkspaceView> {
      const json = await post(urls.views, { view, scope: scope ?? view.scope ?? "shared" }, "保存视图失败");
      return normalizeView(unwrap<Raw>(json, "view"));
    },

    async removeView(viewId) {
      const res = await doFetch(urls.view(viewId), { method: "DELETE" });
      if (!res.ok) return fail(res, "删除视图失败");
    },

    async saveFields(fields): Promise<SchemaSaveResult> {
      const res = await doFetch(urls.base, {
        method: "PATCH",
        headers: jsonHeaders,
        body: JSON.stringify({ fields, expectedRevision: revision }),
      });
      const json = await readJson(res);
      if (!res.ok) return fail(res, "保存结构失败");
      const result: SchemaSaveResult = {
        fields: (json.fields as FieldDefinition[]) ?? fields,
        views: ((json.views as Raw[]) ?? []).map(normalizeView),
        revision: (json.revision as number) ?? revision + 1,
      };
      revision = result.revision;
      return result;
    },
  };
  return client;
}

// 引用 TableRef 类型避免未使用告警（WorkspaceClient 继承自 TableClient）
export type { TableRef };
