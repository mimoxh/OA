/**
 * 实体行源的通用框架：把业务实体表（任务 / 项目 / 里程碑 / 工时）映射成 Base 表。
 * 查询分两步：能下推的筛选与排序编译成 Prisma where / orderBy（快路径，数据库分页）；
 * 其余（扩展列、选项顺序与枚举顺序不一致的排序等）退化为内存评估（慢路径，用云文档多维表格引擎）。
 * 四个 PMS 行源在模块加载时登记（见文件末尾），service.ts import 本文件即生效。
 */
import { getDisabledApps } from "@/lib/apps-store";
import type {
  FieldDefinition,
  GroupPage,
  RowDTO,
  RowInput,
  RowPage,
  RowPatch,
  TablePayload,
  ViewQuery,
} from "@/lib/base/core/types";
import { BASE_PAGE_SIZE } from "@/lib/base/core/types";
import { ME_TOKEN, getTableTemplate, isSystemFieldId } from "@/lib/base/templates";
import type { DbClient } from "@/lib/db";
import { localDay, resolveRelativeDate, dateCellRange } from "@/lib/docs/database/date-cells";
import { aggregateColumn, evaluateView, matchesFilterEntries } from "@/lib/docs/database/engine";
import {
  DATABASE_LIMITS,
  isFilterGroup,
  type AggregateFunction,
  type PersonOption,
  type PropertyDefinition,

  type ViewFilter,
  type ViewFilterEntry,
  type ViewSort,
} from "@/lib/docs/database/types";
import { hasPermission, type Permission } from "@/lib/permissions";
import { findBaseTable } from "../apps";
import { loadLatestDeliverableSummaries } from "../deliverables";
import { listViews } from "../views";
import { BaseError, BaseNotImplementedError, registerRowSource, type BaseContext, type RowSource } from "../source";
import { pmsMilestoneAdapter } from "../entities/pms-milestone";
import { pmsProjectAdapter } from "../entities/pms-project";
import { pmsTaskAdapter } from "../entities/pms-task";
import { pmsTimelogAdapter } from "../entities/pms-timelog";

type Where = Record<string, unknown>;

// ── 字段合并：模板系统字段（应用改名覆盖）+ 库存扩展列 ──

export type StoredFieldEntry = FieldDefinition | { id: string; name: string };

/**
 * 合并表字段：模板系统字段按模板顺序在前（lock = schema 的可被库存 { id, name } 覆盖改名），
 * 用户扩展列在后（含带 deletedAt 的软删除列）。
 */
export function mergeFields(templateFields: FieldDefinition[], stored: unknown): FieldDefinition[] {
  const storedRows = Array.isArray(stored) ? (stored as StoredFieldEntry[]) : [];
  const overrides = new Map<string, string>();
  const custom: FieldDefinition[] = [];
  for (const row of storedRows) {
    if (row && typeof row.id === "string" && isSystemFieldId(row.id)) {
      if (typeof row.name === "string" && row.name.trim()) overrides.set(row.id, row.name.trim());
    } else if (row && typeof row.id === "string" && typeof (row as FieldDefinition).type === "string") {
      custom.push(row as FieldDefinition);
    }
  }
  const system = templateFields.map((f) => {
    const name = f.system?.lock === "schema" ? overrides.get(f.id) : undefined;
    return name ? { ...f, name } : f;
  });
  return [...system, ...custom];
}

/** 逆向拆分：把完整字段列表分成「系统字段改名覆盖 + 自定义列」的存储形态 */
export function splitFields(templateFields: FieldDefinition[], fields: FieldDefinition[]): StoredFieldEntry[] {
  const templateById = new Map(templateFields.map((f) => [f.id, f]));
  const out: StoredFieldEntry[] = [];
  for (const f of fields) {
    if (isSystemFieldId(f.id)) {
      const t = templateById.get(f.id);
      if (t && t.system?.lock === "schema" && f.name !== t.name) out.push({ id: f.id, name: f.name });
    } else {
      out.push(f);
    }
  }
  return out;
}

/** 库存储 JSON 解析 */
export function parseStoredFields(json: string): StoredFieldEntry[] {
  try {
    const parsed = JSON.parse(json);
    return Array.isArray(parsed) ? (parsed as StoredFieldEntry[]) : [];
  } catch {
    return [];
  }
}

// ── 适配器契约 ──

export interface EntityAdapter {
  entityKey: string;
  /** 读权限点（如 "pms:view"）；没有它时表按不存在处理、查询为空 */
  requiredPermission: Permission;
  /** 写权限点（行的新增 / 修改 / 删除门槛；行级权限另算） */
  writePermission: Permission;
  /** 表结构与共享视图的管理权限点 */
  managePermission: Permission;
  /** 应用模块 key：模块停用时表按不存在处理 */
  moduleKey: string;

  visibleWhere(ctx: BaseContext): Promise<Where>;
  /** 编译单条系统字段筛选为 where 片段；不能下推时返回 null */
  compileFilter(ctx: BaseContext, f: ViewFilter, field: FieldDefinition): Where | null;
  /** 编译排序为 Prisma orderBy；不能下推时返回 null */
  compileSort(s: ViewSort, field: FieldDefinition): object[] | null;
  compileSearch(ctx: BaseContext, text: string): Where;
  compileScope?(ctx: BaseContext, scope: Record<string, string>): Where;
  count(ctx: BaseContext, where: Where): Promise<number>;
  /** 数据库分页取 id：按 orderBy 顺序 */
  findIds(ctx: BaseContext, where: Where, orderBy: object[], skip: number, take: number): Promise<string[]>;
  /** 一页行的完整 hydration（关联标题、交付物、行级权限等），按 ids 顺序返回 */
  loadRows(ctx: BaseContext, tableRef: string, ids: string[], fields: FieldDefinition[]): Promise<RowDTO[]>;
  /** 内存评估用的精简行：全部可筛选 / 排序值（含扩展列），关联字段以 id 数组形式放在 properties 里 */
  loadSlim(ctx: BaseContext, where: Where, cap: number): Promise<RowDTO[]>;
  /** 可分组的系统字段用数据库 groupBy 统计；不支持的字段返回 null */
  groupCounts?(ctx: BaseContext, where: Where, fieldId: string): Promise<{ key: string | null; count: number }[] | null>;
  /**
   * 值域固定为选项、但选项顺序与存储值字典序不同的单选系统列（如任务状态 / 优先级）：返回 Prisma 列名，
   * 该列排序按选项顺序「分桶」下推（各桶计数 + 只在覆盖当前页的桶里数据库分页），不退化为内存评估；不支持时返回 null
   */
  rankColumn?(field: FieldDefinition): string | null;
  /** 按若干列分组计数（分桶排序用），key 与 columns 一一对应 */
  countBy?(ctx: BaseContext, where: Where, columns: string[]): Promise<{ key: (string | null)[]; count: number }[]>;

  create(ctx: BaseContext, tableRef: string, input: RowInput, fields: FieldDefinition[]): Promise<string>;
  update(ctx: BaseContext, tableRef: string, rowId: string, patch: RowPatch, fields: FieldDefinition[]): Promise<void>;
  remove(ctx: BaseContext, tableRef: string, rowIds: string[]): Promise<string[]>;
  rowHref(row: { id: string; properties?: Record<string, unknown> }): string;
  /** 默认排序（无视图排序时），如任务的 sortOrder */
  defaultOrder?: object[];
  /** 关联字段的可选目标 */
  relationTargets(ctx: BaseContext, tableRef: string, fieldId: string, q: string, scope: Record<string, string>): Promise<{ id: string; title: string; icon: string | null }[]>;
  /** remove 前计算实时推送的受众（任务：参与者）；缺省时只推给操作者 */
  audience?(ctx: BaseContext, rowIds: string[]): Promise<string[]>;
  /** 可选扩展成员字典（如已启用 Orca 插件且可见绑定项目的受控虚拟执行者） */
  extraMembers?(ctx: BaseContext): Promise<PersonOption[]>;
}

// ── 查询编译 ──

/** 按选项顺序分桶的排序键：rank 为选项 id → 序号，direction 1 升序 / -1 降序 */
export interface RankSort {
  column: string;
  rank: ReadonlyMap<string, number>;
  direction: 1 | -1;
}

export interface EntityQueryPlan {
  pushedDown: boolean;
  /** 下推后的 where（含可见性、scope、搜索） */
  where: Where;
  /** 分桶排序键：总是排在 orderBy 之前生效（只识别排序列表最前面的连续单选列） */
  rankSorts: RankSort[];
  orderBy: object[];
  residualFilters: ViewFilterEntry[];
  residualSorts: ViewSort[];
  effectiveFilters: ViewFilterEntry[];
  effectiveSorts: ViewSort[];
}

const FILTER_OPS = new Set(["contains", "not_contains", "equals", "not_equals", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty", "is_checked", "is_not_checked"]);

function sanitizeFilter(raw: unknown): ViewFilter | null {
  if (!raw || typeof raw !== "object") return null;
  const f = raw as Partial<ViewFilter>;
  if (typeof f.propertyId !== "string" || typeof f.operator !== "string" || !FILTER_OPS.has(f.operator)) return null;
  const out: ViewFilter = { propertyId: f.propertyId, operator: f.operator as ViewFilter["operator"] };
  if (typeof f.value === "string" || typeof f.value === "number") out.value = f.value;
  if (f.value === null) out.value = null;
  return out;
}

export function sanitizeFilterEntries(raw: unknown): ViewFilterEntry[] {
  if (!Array.isArray(raw)) return [];
  const out: ViewFilterEntry[] = [];
  for (const entry of raw) {
    if (isFilterGroup(entry)) {
      const any = entry.any.map(sanitizeFilter).filter((f): f is ViewFilter => !!f);
      if (any.length) out.push({ any });
    } else {
      const f = sanitizeFilter(entry);
      if (f) out.push(f);
    }
  }
  return out;
}

function sanitizeSorts(raw: unknown): ViewSort[] {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s): s is ViewSort => !!s && typeof s === "object" && typeof (s as ViewSort).propertyId === "string" && ((s as ViewSort).direction === "asc" || (s as ViewSort).direction === "desc"))
    .slice(0, 10);
}

/** 人员类字段的 "@me" 替换为当前用户 id */
function replaceMe(entries: readonly ViewFilterEntry[], userId: string, personFieldIds: ReadonlySet<string>): ViewFilterEntry[] {
  const fix = (f: ViewFilter): ViewFilter => (f.value === ME_TOKEN && personFieldIds.has(f.propertyId) ? { ...f, value: userId } : f);
  return entries.map((entry) => (isFilterGroup(entry) ? { any: entry.any.map(fix) } : fix(entry)));
}

function isPersonLike(field: FieldDefinition): boolean {
  return field.type === "person" || field.type === "created_by";
}

/**
 * 编译一次查询：视图的筛选排序与请求自带的合并后逐条尝试下推。
 * any 组只有全部成员可下推时才编译为 OR，否则整组进入内存评估。
 */
export async function planEntityQuery(ctx: BaseContext, adapter: EntityAdapter, tableRef: string, q: ViewQuery, fields: FieldDefinition[]): Promise<EntityQueryPlan> {
  let viewFilters: ViewFilterEntry[] = [];
  let viewSorts: ViewSort[] = [];
  if (q.viewId) {
    const views = await listViews(ctx, { tableKind: "base", tableRef });
    const view = views.find((v) => v.id === q.viewId);
    if (!view) throw new BaseError(404, "视图不存在");
    viewFilters = view.filters;
    viewSorts = view.sorts;
  }
  const personFieldIds = new Set(fields.filter(isPersonLike).map((f) => f.id));
  const effectiveFilters = replaceMe([...sanitizeFilterEntries(viewFilters), ...sanitizeFilterEntries(q.filters)], ctx.user.id, personFieldIds);
  const effectiveSorts = q.sorts !== undefined ? sanitizeSorts(q.sorts) : sanitizeSorts(viewSorts);

  const byId = new Map(fields.map((f) => [f.id, f]));
  const live = (id: string): FieldDefinition | null => {
    const f = byId.get(id);
    return f && !f.deletedAt ? f : null;
  };

  const pushed: Where[] = [];
  const residualFilters: ViewFilterEntry[] = [];
  for (const entry of effectiveFilters) {
    if (isFilterGroup(entry)) {
      const parts = entry.any.map((f) => {
        const field = live(f.propertyId);
        return field ? adapter.compileFilter(ctx, f, field) : null;
      });
      if (entry.any.length && parts.every((p): p is Where => !!p)) {
        pushed.push(parts.length === 1 ? parts[0] : { OR: parts });
      } else if (entry.any.some((f) => live(f.propertyId))) {
        residualFilters.push(entry);
      }
      continue;
    }
    const field = live(entry.propertyId);
    if (!field) continue; // 引用未知 / 已删除字段的筛选忽略
    const compiled = adapter.compileFilter(ctx, entry, field);
    if (compiled) pushed.push(compiled);
    else residualFilters.push(entry);
  }

  const orderBy: object[] = [];
  const rankSorts: RankSort[] = [];
  const residualSorts: ViewSort[] = [];
  for (const s of effectiveSorts) {
    const field = live(s.propertyId);
    // 分桶只能作为最前面的排序键：前面已有普通排序或内存排序时，后面的单选列也交给内存评估
    const rankColumn = field && adapter.countBy && !orderBy.length && !residualSorts.length ? (adapter.rankColumn?.(field) ?? null) : null;
    if (field && rankColumn) {
      // 同一列重复排序时，第一条已决定该列的顺序
      if (!rankSorts.some((r) => r.column === rankColumn)) {
        rankSorts.push({ column: rankColumn, rank: new Map((field.options ?? []).map((o, i) => [o.id, i])), direction: s.direction === "asc" ? 1 : -1 });
      }
      continue;
    }
    const compiled = field ? adapter.compileSort(s, field) : null;
    if (compiled) orderBy.push(...compiled);
    else residualSorts.push(s);
  }

  const whereParts: Where[] = [await adapter.visibleWhere(ctx)];
  if (q.scope && adapter.compileScope) whereParts.push(adapter.compileScope(ctx, q.scope));
  if (q.search?.trim()) whereParts.push(adapter.compileSearch(ctx, q.search.trim()));
  whereParts.push(...pushed);
  const where: Where = whereParts.length === 1 ? whereParts[0] : { AND: whereParts };

  return {
    pushedDown: residualFilters.length === 0 && residualSorts.length === 0,
    where,
    rankSorts,
    orderBy,
    residualFilters,
    residualSorts,
    effectiveFilters,
    effectiveSorts,
  };
}

// ── 内存评估：把 Base 字段映射成云文档多维表格的 PropertyDefinition ──

function engineDef(field: FieldDefinition, presentIds: readonly string[]): PropertyDefinition | null {
  const base = { id: field.id, name: field.name, deletedAt: field.deletedAt ?? undefined };
  switch (field.type) {
    case "title":
    case "text":
    case "number":
    case "date":
    case "checkbox":
    case "url":
    case "created_time":
    case "updated_time":
      return { ...base, type: field.type };
    case "select":
      return { ...base, type: "select", options: field.options };
    case "multi_select":
      return { ...base, type: "multi_select", options: field.options };
    case "person":
      if (field.person?.multiple) {
        return { ...base, type: "multi_select", options: presentIds.map((id) => ({ id, name: id, color: "default" as const })) };
      }
      return { ...base, type: "person" };
    case "created_by":
      return { ...base, type: "person" };
    case "relation":
      return { ...base, type: "multi_select", options: presentIds.map((id) => ({ id, name: id, color: "default" as const })) };
    case "autonumber":
      return { ...base, type: "text" };
    default:
      // deliverable / im_source / lookup 等不可筛选字段：按文本处理（值恒为空）
      return { ...base, type: "text" };
  }
}

function collectArrayIds(rows: readonly RowDTO[], fieldId: string): string[] {
  const ids = new Set<string>();
  for (const row of rows) {
    const v = row.properties[fieldId];
    if (Array.isArray(v)) for (const x of v) ids.add(String(x));
    else if (typeof v === "string" && v) ids.add(v);
  }
  return [...ids];
}

/**
 * 交付物列的值不在实体上：内存评估的筛选（为空 / 不为空）或排序用到交付物列时，
 * 把各行最新版本的文件名放进精简行的属性里，引擎按文本判断。只用于评估，不出现在返回的行里。
 */
async function withDeliverableValues(ctx: BaseContext, tableRef: string, fields: FieldDefinition[], plan: EntityQueryPlan, rows: RowDTO[]): Promise<RowDTO[]> {
  const deliverableIds = new Set(fields.filter((f) => f.type === "deliverable" && !f.deletedAt).map((f) => f.id));
  if (!deliverableIds.size || !rows.length) return rows;
  const referenced = new Set<string>();
  for (const entry of plan.residualFilters) for (const f of isFilterGroup(entry) ? entry.any : [entry]) if (deliverableIds.has(f.propertyId)) referenced.add(f.propertyId);
  for (const s of plan.residualSorts) if (deliverableIds.has(s.propertyId)) referenced.add(s.propertyId);
  if (!referenced.size) return rows;
  const summaries = await loadLatestDeliverableSummaries(ctx.client, "base", tableRef, rows.map((r) => r.id));
  return rows.map((row) => {
    const latest = summaries.get(row.id);
    if (!latest) return row;
    const properties = { ...row.properties };
    for (const fieldId of referenced) if (latest[fieldId]) properties[fieldId] = latest[fieldId].fileName;
    return { ...row, properties };
  });
}

const SLIM_CAP = 5000;

// ── 行源工厂 ──

interface EntitySourceExtras {
  queryWithAggregates(ctx: BaseContext, tableRef: string, q: ViewQuery & { aggregates?: Record<string, AggregateFunction> }): Promise<RowPage & { aggregates?: Record<string, number | string | null> }>;
  planOf(ctx: BaseContext, tableRef: string, q: ViewQuery): Promise<EntityQueryPlan>;
  mergedFieldsOf(ctx: BaseContext, tableRef: string): Promise<FieldDefinition[]>;
}

export type EntityRowSource = RowSource & EntitySourceExtras;

async function mergedFields(ctx: BaseContext, tableRef: string): Promise<FieldDefinition[]> {
  const template = getTableTemplate(tableRef);
  if (!template) throw new BaseError(404, "表不存在");
  const row = await findBaseTable(ctx.client, tableRef);
  return mergeFields(template.fields, parseStoredFields(row?.fields ?? "[]"));
}

async function loadOrgMembers(client: DbClient): Promise<PersonOption[]> {
  const rows = await client.user.findMany({
    where: { active: true, isBot: false },
    orderBy: { name: "asc" },
    take: 1000,
    select: { id: true, name: true, avatarColor: true, title: true },
  });
  return rows;
}

function clampLimit(limit: number | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit) || limit <= 0) return BASE_PAGE_SIZE.default;
  return Math.min(Math.floor(limit), BASE_PAGE_SIZE.max);
}

function parseCursor(cursor: string | null | undefined): number {
  const n = Number(cursor ?? "0");
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** 数据库排序：视图排序之后接默认顺序（如任务的手动顺序 sortOrder）、创建时间与 id，与内存评估的平局规则一致 */
function defaultOrder(orderBy: object[], fallback: object[]): object[] {
  return [...orderBy, ...fallback, { createdAt: "asc" }, { id: "asc" }];
}

/** 分桶键的先后：逐列按选项顺序（降序取反），空值总在最后（与引擎的单选排序一致） */
function compareRankKeys(sorts: readonly RankSort[], a: readonly (string | null)[], b: readonly (string | null)[]): number {
  for (let i = 0; i < sorts.length; i++) {
    const av = a[i];
    const bv = b[i];
    const aEmpty = av === null || av === "";
    const bEmpty = bv === null || bv === "";
    if (aEmpty || bEmpty) {
      if (aEmpty !== bEmpty) return aEmpty ? 1 : -1;
      continue;
    }
    const { rank, direction } = sorts[i];
    const d = ((rank.get(av) ?? Number.MAX_SAFE_INTEGER) - (rank.get(bv) ?? Number.MAX_SAFE_INTEGER)) * direction;
    if (d) return d;
    if (av !== bv) return av < bv ? -1 : 1;
  }
  return 0;
}

export function defineEntitySource(adapter: EntityAdapter): EntityRowSource {
  async function gate(ctx: BaseContext): Promise<boolean> {
    if (!hasPermission(ctx.user.permissions, adapter.requiredPermission)) return false;
    if ((await getDisabledApps(ctx.client)).has(adapter.moduleKey as never)) return false;
    return true;
  }

  async function loadAllMembers(ctx: BaseContext): Promise<PersonOption[]> {
    const base = await loadOrgMembers(ctx.client);
    if (!adapter.extraMembers) return base;
    const extras = await adapter.extraMembers(ctx);
    if (!extras.length) return base;
    const seen = new Set(base.map((m) => m.id));
    return [...base, ...extras.filter((e) => !seen.has(e.id))];
  }

  async function membersById(ctx: BaseContext): Promise<ReadonlyMap<string, PersonOption>> {
    const members = await loadAllMembers(ctx);
    return new Map(members.map((m) => [m.id, m]));
  }

  async function evaluateRows(
    ctx: BaseContext,
    tableRef: string,
    fields: FieldDefinition[],
    plan: EntityQueryPlan,
  ): Promise<{ rows: RowDTO[]; engineProps: PropertyDefinition[]; members: ReadonlyMap<string, PersonOption> }> {
    const slim = await withDeliverableValues(ctx, tableRef, fields, plan, await adapter.loadSlim(ctx, plan.where, SLIM_CAP));
    const arrayFieldIds = fields.filter((f) => f.type === "relation" || (f.type === "person" && f.person?.multiple)).map((f) => f.id);
    const presentIds = arrayFieldIds.flatMap((id) => collectArrayIds(slim, id));
    const engineProps = fields.map((f) => engineDef(f, presentIds)).filter((d): d is PropertyDefinition => !!d);
    const byId = new Map(engineProps.map((p) => [p.id, p]));
    const members = await membersById(ctx);
    const today = localDay(new Date());
    let rows = slim.filter((row) => matchesFilterEntries(row, plan.residualFilters, byId, today, undefined, members));
    // 内存评估的行按默认顺序读出：只要视图有排序就整体按全部排序键重排（可下推的排序也在内，否则会被丢掉）
    if (plan.effectiveSorts.length) {
      const view = {
        id: "v",
        name: "",
        type: "table" as const,
        filters: [],
        sorts: plan.effectiveSorts,
        hiddenPropertyIds: [],
        propertyOrder: [],
        widths: {},
      };
      rows = evaluateView(rows, engineProps, { ...view, filters: [] }, { membersById: members, today });
    }
    return { rows, engineProps, members };
  }

  async function hydratePage(ctx: BaseContext, tableRef: string, ids: string[]): Promise<RowDTO[]> {
    if (!ids.length) return [];
    return adapter.loadRows(ctx, tableRef, ids, await mergedFields(ctx, tableRef));
  }

  /**
   * 下推查询的一页 id 与总数。普通排序直接数据库分页；有分桶排序（如按状态 / 优先级）时一次 groupBy 得到各桶行数，
   * 按选项顺序排好桶后只在覆盖 [offset, offset + limit) 的桶里分页取 id——总数精确，耗时与总行数基本无关。
   */
  async function pushedPage(ctx: BaseContext, where: Where, plan: EntityQueryPlan, offset: number, limit: number, knownTotal?: number): Promise<{ total: number; ids: string[] }> {
    const order = defaultOrder(plan.orderBy, adapter.defaultOrder ?? []);
    if (!plan.rankSorts.length || !adapter.countBy) {
      const [total, ids] = await Promise.all([knownTotal ?? adapter.count(ctx, where), adapter.findIds(ctx, where, order, offset, limit)]);
      return { total, ids };
    }
    const columns = plan.rankSorts.map((r) => r.column);
    const buckets = (await adapter.countBy(ctx, where, columns)).sort((a, b) => compareRankKeys(plan.rankSorts, a.key, b.key));
    const total = buckets.reduce((n, b) => n + b.count, 0);
    const ids: string[] = [];
    let skip = offset;
    for (const bucket of buckets) {
      if (ids.length >= limit) break;
      if (skip >= bucket.count) {
        skip -= bucket.count;
        continue;
      }
      const take = Math.min(limit - ids.length, bucket.count - skip);
      const constraint: Where = Object.fromEntries(columns.map((c, i) => [c, bucket.key[i]]));
      ids.push(...(await adapter.findIds(ctx, { AND: [where, constraint] }, order, skip, take)));
      skip = 0;
    }
    return { total, ids };
  }

  async function queryRows(ctx: BaseContext, tableRef: string, q: ViewQuery & { aggregates?: Record<string, AggregateFunction> }): Promise<RowPage & { aggregates?: Record<string, number | string | null> }> {
    if (!(await gate(ctx))) return { rows: [], total: 0, nextCursor: null };
    const fields = await mergedFields(ctx, tableRef);
    const plan = await planEntityQuery(ctx, adapter, tableRef, q, fields);
    const limit = clampLimit(q.limit);
    const offset = parseCursor(q.cursor);

    // 分组查询
    if (q.groupPropertyId) {
      return groupedQuery(ctx, tableRef, q, fields, plan);
    }

    let total: number;
    let pageIds: string[];
    let filteredSlim: RowDTO[] | null = null;
    if (plan.pushedDown) {
      ({ total, ids: pageIds } = await pushedPage(ctx, plan.where, plan, offset, limit));
    } else {
      const evaluated = await evaluateRows(ctx, tableRef, fields, plan);
      filteredSlim = evaluated.rows;
      total = evaluated.rows.length;
      pageIds = evaluated.rows.slice(offset, offset + limit).map((r) => r.id);
    }
    const rows = await hydratePage(ctx, tableRef, pageIds);
    const page: RowPage & { aggregates?: Record<string, number | string | null> } = {
      rows,
      total,
      nextCursor: offset + rows.length < total ? String(offset + rows.length) : null,
    };

    if (q.aggregates && Object.keys(q.aggregates).length) {
      page.aggregates = await computeAggregates(ctx, tableRef, fields, plan, q.aggregates, filteredSlim);
    }
    return page;
  }

  async function computeAggregates(
    ctx: BaseContext,
    tableRef: string,
    fields: FieldDefinition[],
    plan: EntityQueryPlan,
    requested: Record<string, AggregateFunction>,
    filteredSlim: RowDTO[] | null,
  ): Promise<Record<string, number | string | null>> {
    let rows = filteredSlim;
    if (!rows) {
      rows = (await evaluateRows(ctx, tableRef, fields, { ...plan, residualFilters: [], residualSorts: [], effectiveSorts: [] })).rows;
    }
    const engineProps = rowsEngineProps(fields, rows);
    const byId = new Map(engineProps.map((p) => [p.id, p]));
    const out: Record<string, number | string | null> = {};
    for (const [fieldId, fn] of Object.entries(requested)) {
      const def = byId.get(fieldId);
      if (!def) continue;
      out[fieldId] = aggregateColumn(rows, def, fn);
    }
    return out;
  }

  function rowsEngineProps(fields: FieldDefinition[], rows: readonly RowDTO[]): PropertyDefinition[] {
    const arrayFieldIds = fields.filter((f) => f.type === "relation" || (f.type === "person" && f.person?.multiple)).map((f) => f.id);
    const presentIds = arrayFieldIds.flatMap((id) => collectArrayIds(rows, id));
    return fields.map((f) => engineDef(f, presentIds)).filter((d): d is PropertyDefinition => !!d);
  }

  function groupableField(fields: FieldDefinition[], fieldId: string): FieldDefinition | null {
    const f = fields.find((x) => x.id === fieldId && !x.deletedAt);
    if (!f) return null;
    if (f.type === "select") return f;
    if (f.type === "person" && !f.person?.multiple) return f;
    if (f.type === "created_by") return f;
    if (f.type === "relation" && f.relation?.limit !== "many") return f;
    return null;
  }

  function groupKeyOf(row: RowDTO, field: FieldDefinition): string | null {
    const v = row.properties[field.id];
    if (field.type === "relation") {
      const arr = Array.isArray(v) ? v : [];
      return arr.length ? String(arr[0]) : null;
    }
    if (typeof v === "string" && v) return v;
    return null;
  }

  function groupFilter(field: FieldDefinition, key: string | null): ViewFilter {
    if (key === null) return { propertyId: field.id, operator: "is_empty" };
    if (field.type === "relation") return { propertyId: field.id, operator: "contains", value: key };
    return { propertyId: field.id, operator: "equals", value: key };
  }

  async function groupedQuery(
    ctx: BaseContext,
    tableRef: string,
    q: ViewQuery,
    fields: FieldDefinition[],
    plan: EntityQueryPlan,
  ): Promise<RowPage> {
    const field = groupableField(fields, q.groupPropertyId!);
    if (!field) throw new BaseError(422, "该字段不支持分组");

    // 只取一组：把分组约束作为附加筛选走普通查询管线
    if (q.groupKey !== undefined) {
      const key = q.groupKey === null || q.groupKey === "" ? null : String(q.groupKey);
      const inner = await queryRows(ctx, tableRef, { ...q, groupPropertyId: undefined, groupKey: undefined, filters: [...(q.filters ?? []), groupFilter(field, key)] });
      const label = key === null ? "未分配" : await groupLabel(ctx, tableRef, field, key, inner.rows);
      return { rows: inner.rows, total: inner.total, nextCursor: inner.nextCursor, groups: [{ key, label, total: inner.total, rows: inner.rows, nextCursor: inner.nextCursor }] };
    }

    const perGroup = q.limit !== undefined ? clampLimit(q.limit) : 50;
    const fastGroupable = plan.pushedDown && adapter.groupCounts && isSystemFieldId(field.id);
    const groups: GroupPage[] = [];
    let overall = 0;

    if (fastGroupable) {
      const counts = await adapter.groupCounts!(ctx, plan.where, field.id);
      if (counts) {
        overall = counts.reduce((n, c) => n + c.count, 0);
        const byKey = new Map(counts.map((c) => [c.key, c.count]));
        const orderedKeys: (string | null)[] = [];
        if (field.type === "select") {
          for (const opt of field.options ?? []) orderedKeys.push(opt.id);
          if ((byKey.get(null) ?? 0) > 0) orderedKeys.push(null);
        } else {
          for (const c of counts) if (c.key !== null) orderedKeys.push(c.key);
          if (byKey.has(null) && (byKey.get(null) ?? 0) > 0) orderedKeys.push(null);
        }
        const members = await membersById(ctx);
        for (const key of orderedKeys) {
          const constraint = adapter.compileFilter(ctx, groupFilter(field, key), field);
          if (!constraint) continue;
          const where: Where = { AND: [plan.where, constraint] };
          const total = byKey.get(key) ?? 0;
          const { ids } = total ? await pushedPage(ctx, where, plan, 0, perGroup, total) : { ids: [] };
          const rows = await hydratePage(ctx, tableRef, ids);
          const label = key === null ? "未分配" : (field.options?.find((o) => o.id === key)?.name ?? members.get(key)?.name ?? (await groupLabel(ctx, tableRef, field, key, rows)));
          groups.push({ key, label, total, rows, nextCursor: rows.length < total ? String(rows.length) : null });
        }
        return { rows: [], total: overall, nextCursor: null, groups };
      }
    }

    // 慢路径：内存分组
    const { rows: slim, members } = await evaluateRows(ctx, tableRef, fields, plan);
    overall = slim.length;
    const buckets = new Map<string | null, RowDTO[]>();
    for (const row of slim) {
      const key = groupKeyOf(row, field);
      const list = buckets.get(key) ?? [];
      list.push(row);
      buckets.set(key, list);
    }
    const orderedKeys: (string | null)[] = [];
    if (field.type === "select") {
      for (const opt of field.options ?? []) orderedKeys.push(opt.id);
      if (buckets.has(null)) orderedKeys.push(null);
    } else {
      for (const key of buckets.keys()) if (key !== null) orderedKeys.push(key);
      if (buckets.has(null)) orderedKeys.push(null);
    }
    for (const key of orderedKeys) {
      const list = buckets.get(key) ?? [];
      if (!list.length && field.type !== "select") continue;
      const pageIds = list.slice(0, perGroup).map((r) => r.id);
      const rows = await hydratePage(ctx, tableRef, pageIds);
      const label = key === null ? "未分配" : (field.options?.find((o) => o.id === key)?.name ?? members.get(key)?.name ?? (rows.length ? await groupLabel(ctx, tableRef, field, key, rows) : key));
      groups.push({ key, label, total: list.length, rows, nextCursor: rows.length < list.length ? String(rows.length) : null });
    }
    return { rows: [], total: overall, nextCursor: null, groups };
  }

  async function groupLabel(ctx: BaseContext, tableRef: string, field: FieldDefinition, key: string, rows: RowDTO[]): Promise<string> {
    if (field.type === "relation") {
      for (const row of rows) {
        const cell = row.relations?.[field.id];
        const hit = cell?.items.find((x) => x.id === key);
        if (hit) return hit.title;
      }
      const targets = await adapter.relationTargets(ctx, tableRef, field.id, "", {});
      return targets.find((t) => t.id === key)?.title ?? key;
    }
    return key;
  }

  const source: EntityRowSource = {
    kind: `entity:${adapter.entityKey}`,

    async loadTable(ctx, tableRef) {
      if (!(await gate(ctx))) return null;
      const template = getTableTemplate(tableRef);
      const row = await findBaseTable(ctx.client, tableRef);
      if (!template || !row) return null;
      const fields = mergeFields(template.fields, parseStoredFields(row.fields));
      let rowAcl: TablePayload["table"]["rowAcl"] = {};
      try {
        const parsed = JSON.parse(row.rowAcl);
        if (parsed && typeof parsed === "object") rowAcl = parsed;
      } catch {}
      return {
        table: {
          tableKind: "base",
          tableRef,
          name: row.name,
          icon: row.icon,
          source: "entity",
          entityKey: adapter.entityKey,
          appKey: tableRef.split(".")[0],
          fields,
          revision: row.revision,
          rowAcl,
          canWrite: hasPermission(ctx.user.permissions, adapter.writePermission),
          canManage: hasPermission(ctx.user.permissions, adapter.managePermission),
        },
        views: await listViews(ctx, { tableKind: "base", tableRef }),
        members: await loadAllMembers(ctx),
      };
    },

    query: (ctx, tableRef, q) => queryRows(ctx, tableRef, q),
    queryWithAggregates: queryRows,
    planOf: async (ctx, tableRef, q) => planEntityQuery(ctx, adapter, tableRef, q, await mergedFields(ctx, tableRef)),
    mergedFieldsOf: mergedFields,

    async getRows(ctx, tableRef, rowIds) {
      if (!(await gate(ctx))) return [];
      const visible = await source.filterVisibleRowIds(ctx, tableRef, rowIds);
      return hydratePage(ctx, tableRef, visible);
    },

    async filterVisibleRowIds(ctx, tableRef, rowIds) {
      if (!(await gate(ctx))) return [];
      const unique = [...new Set(rowIds)];
      if (!unique.length) return [];
      const where: Where = { AND: [await adapter.visibleWhere(ctx), { id: { in: unique } }] };
      const found = await adapter.findIds(ctx, where, [], 0, unique.length);
      const set = new Set(found);
      return unique.filter((id) => set.has(id));
    },

    async create(ctx, tableRef, input) {
      if (!(await gate(ctx))) throw new BaseError(404, "表不存在");
      if (!hasPermission(ctx.user.permissions, adapter.writePermission)) throw new BaseError(403, "没有写入权限");
      const id = await adapter.create(ctx, tableRef, input, await mergedFields(ctx, tableRef));
      const [row] = await source.getRows(ctx, tableRef, [id]);
      if (!row) throw new BaseError(404, "记录不存在");
      return row;
    },

    async update(ctx, tableRef, rowId, patch) {
      if (!(await gate(ctx))) throw new BaseError(404, "表不存在");
      if (!hasPermission(ctx.user.permissions, adapter.writePermission)) throw new BaseError(403, "没有写入权限");
      await adapter.update(ctx, tableRef, rowId, patch, await mergedFields(ctx, tableRef));
      const [row] = await source.getRows(ctx, tableRef, [rowId]);
      if (!row) throw new BaseError(404, "记录不存在");
      return row;
    },

    async remove(ctx, tableRef, rowIds) {
      if (!(await gate(ctx))) throw new BaseError(404, "表不存在");
      if (!hasPermission(ctx.user.permissions, adapter.writePermission)) throw new BaseError(403, "没有写入权限");
      if (rowIds.length > DATABASE_LIMITS.bulk) throw new BaseError(422, `单次最多删除 ${DATABASE_LIMITS.bulk} 行`);
      return adapter.remove(ctx, tableRef, rowIds);
    },

    rowHref: (_tableRef, row) => adapter.rowHref(row),
  };
  return source;
}

// ── 日期筛选的下推：YYYY-MM-DD / 区间 / @相对令牌 → 服务器本地日界 ──

export function dayStartOf(day: string): Date {
  return new Date(`${day}T00:00:00`);
}

export function dayEndExclusive(day: string): Date {
  const start = dayStartOf(day);
  return new Date(start.getTime() + 86_400_000);
}

export function resolveDateRange(value: unknown): { start: string; end: string } | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const v = value.trim();
  if (v.startsWith("@")) return resolveRelativeDate(v, localDay(new Date()), 1);
  return dateCellRange(v);
}

/** 日期字段的 where 片段：column 为 Prisma 列名；行值是单个 DateTime */
export function dateFilterWhere(column: string, operator: ViewFilter["operator"], value: unknown): Where | null {
  if (operator === "is_empty") return { [column]: null };
  if (operator === "is_not_empty") return { [column]: { not: null } };
  const range = resolveDateRange(value);
  if (!range) return null;
  const start = dayStartOf(range.start);
  const endExclusive = dayEndExclusive(range.end);
  switch (operator) {
    case "equals":
      return { [column]: { gte: start, lt: endExclusive } };
    case "not_equals":
      return { OR: [{ [column]: null }, { [column]: { lt: start } }, { [column]: { gte: endExclusive } }] };
    case "gt":
      return { [column]: { gte: endExclusive } };
    case "gte":
      return { [column]: { gte: start } };
    case "lt":
      return { [column]: { lt: start } };
    case "lte":
      return { [column]: { lt: endExclusive } };
    default:
      return null;
  }
}

/** 文本字段的 where 片段 */
export function textFilterWhere(column: string, operator: ViewFilter["operator"], value: unknown): Where | null {
  const v = typeof value === "string" ? value : "";
  switch (operator) {
    case "contains":
      return v ? { [column]: { contains: v } } : null;
    case "not_contains":
      return v ? { NOT: { [column]: { contains: v } } } : null;
    case "equals":
      return { [column]: v };
    case "not_equals":
      return { NOT: { [column]: v } };
    case "is_empty":
      return { OR: [{ [column]: null }, { [column]: "" }] };
    case "is_not_empty":
      return { AND: [{ [column]: { not: null } }, { NOT: { [column]: "" } }] };
    default:
      return null;
  }
}

/** 数值字段的 where 片段 */
export function numberFilterWhere(column: string, operator: ViewFilter["operator"], value: unknown): Where | null {
  if (operator === "is_empty") return { [column]: null };
  if (operator === "is_not_empty") return { [column]: { not: null } };
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  switch (operator) {
    case "equals":
      return { [column]: n };
    case "not_equals":
      return { NOT: { [column]: n } };
    case "gt":
      return { [column]: { gt: n } };
    case "gte":
      return { [column]: { gte: n } };
    case "lt":
      return { [column]: { lt: n } };
    case "lte":
      return { [column]: { lte: n } };
    default:
      return null;
  }
}

/** 单值 id 字段（负责人 / 创建人 / 关联）的 where 片段 */
export function idFilterWhere(column: string, operator: ViewFilter["operator"], value: unknown): Where | null {
  const v = typeof value === "string" ? value : "";
  switch (operator) {
    case "equals":
    case "contains":
      return v ? { [column]: v } : null;
    case "not_equals":
    case "not_contains":
      return v ? { NOT: { [column]: v } } : null;
    case "is_empty":
      return { [column]: null };
    case "is_not_empty":
      return { [column]: { not: null } };
    default:
      return null;
  }
}

export function asUnimplemented(capability: string): never {
  throw new BaseNotImplementedError(capability);
}

// ── 登记四个 PMS 行源 ──

for (const adapter of [pmsTaskAdapter, pmsProjectAdapter, pmsMilestoneAdapter, pmsTimelogAdapter]) {
  registerRowSource(defineEntitySource(adapter));
}

// ── 适配器注册表（关联目标查询用） ──

const adaptersByEntityKey = new Map<string, EntityAdapter>();
for (const adapter of [pmsTaskAdapter, pmsProjectAdapter, pmsMilestoneAdapter, pmsTimelogAdapter]) adaptersByEntityKey.set(adapter.entityKey, adapter);

export async function relationTargetsFor(ctx: BaseContext, tableRef: string, fieldId: string, q: string, scope: Record<string, string>): Promise<{ id: string; title: string; icon: string | null }[]> {
  const template = getTableTemplate(tableRef);
  const adapter = template ? adaptersByEntityKey.get(template.entityKey ?? "") : undefined;
  if (!adapter) return [];
  return adapter.relationTargets(ctx, tableRef, fieldId, q, scope);
}
