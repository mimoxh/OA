/**
 * Base 表视图：模板预置视图（preset_<key>，共享、不可改）+ BaseView 表里保存的共享 / 个人视图。
 * 个人视图只对本人返回；共享视图需要表级 canManage 才能创建与修改。
 * 不依赖 next/*，HTTP 层与测试直接调用。
 */
import { VIEW_TYPES, type TableRef, type ViewDefinition, type ViewType } from "@/lib/base/core/types";
import { getTableTemplate } from "@/lib/base/templates";
import { DATABASE_LIMITS, isFilterGroup, type ViewFilterEntry, type ViewSort } from "@/lib/docs/database/types";
import { BaseError, type BaseContext } from "./source";
import { emptyViewPrefs, normalizeViewPrefs, readViewPrefs, type ViewPrefs } from "@/lib/base/core/view-prefs";

export const PRESET_VIEW_PREFIX = "preset_";

const CONFIG_KEYS = ["groupPropertyId", "datePropertyId", "endDatePropertyId", "aggregates"] as const;

function emptyView(id: string, name: string, type: ViewType): ViewDefinition {
  return { id, name, type, filters: [], sorts: [], hiddenPropertyIds: [], propertyOrder: [], widths: {} };
}

/** 模板里的预置视图：id 为 preset_<key>，共享，对所有人可见 */
export function presetViews(tableRef: string): ViewDefinition[] {
  const template = getTableTemplate(tableRef);
  if (!template?.views) return [];
  return template.views.map((v) => {
    const view = emptyView(`${PRESET_VIEW_PREFIX}${v.key}`, v.name, v.type);
    view.scope = "shared";
    view.preset = true;
    const c = v.config ?? {};
    if (Array.isArray(c.filters)) view.filters = c.filters as ViewFilterEntry[];
    if (Array.isArray(c.sorts)) view.sorts = c.sorts as ViewSort[];
    if (Array.isArray(c.hiddenPropertyIds)) view.hiddenPropertyIds = c.hiddenPropertyIds as string[];
    if (Array.isArray(c.propertyOrder)) view.propertyOrder = c.propertyOrder as string[];
    if (c.widths && typeof c.widths === "object") view.widths = c.widths as Record<string, number>;
    if (typeof c.groupPropertyId === "string") view.groupPropertyId = c.groupPropertyId;
    if (typeof c.datePropertyId === "string") view.datePropertyId = c.datePropertyId;
    if (typeof c.endDatePropertyId === "string") view.endDatePropertyId = c.endDatePropertyId;
    return view;
  });
}

function rowToView(row: { id: string; name: string; type: string; scope: string; ownerId: string | null; sortOrder: number; config: string }): ViewDefinition {
  let config: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.config);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) config = parsed;
  } catch {}
  const view = emptyView(row.id, row.name, row.type as ViewType);
  view.scope = row.scope === "shared" ? "shared" : "personal";
  view.ownerId = row.ownerId;
  view.sortOrder = row.sortOrder;
  if (Array.isArray(config.filters)) view.filters = config.filters as ViewFilterEntry[];
  if (Array.isArray(config.sorts)) view.sorts = config.sorts as ViewSort[];
  if (Array.isArray(config.hiddenPropertyIds)) view.hiddenPropertyIds = config.hiddenPropertyIds as string[];
  if (Array.isArray(config.propertyOrder)) view.propertyOrder = config.propertyOrder as string[];
  if (config.widths && typeof config.widths === "object") view.widths = config.widths as Record<string, number>;
  for (const key of CONFIG_KEYS) {
    const v = config[key];
    if (typeof v === "string") (view as unknown as Record<string, unknown>)[key] = v;
  }
  if (config.aggregates && typeof config.aggregates === "object") view.aggregates = config.aggregates as ViewDefinition["aggregates"];
  return view;
}

/** 预置视图 + 共享视图 + 本人的个人视图（各自按 sortOrder、创建时间排序） */
export async function listViews(ctx: BaseContext, table: TableRef): Promise<ViewDefinition[]> {
  const presets = presetViews(table.tableRef);
  const rows = await ctx.client.baseView.findMany({
    where: { tableKind: table.tableKind, tableRef: table.tableRef, OR: [{ scope: "shared" }, { scope: "personal", ownerId: ctx.user.id }] },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  const shared = rows.filter((r) => r.scope === "shared").map(rowToView);
  const personal = rows.filter((r) => r.scope !== "shared").map(rowToView);
  return [...presets, ...shared, ...personal];
}

const VIEW_LIMIT = 50;

function countConditions(entries: readonly ViewFilterEntry[]): number {
  return entries.reduce((n, e) => n + (isFilterGroup(e) ? e.any.length : 1), 0);
}

function sanitizeViewInput(input: Partial<ViewDefinition> & { name?: unknown; type?: unknown }): ViewDefinition {
  const name = typeof input.name === "string" ? input.name.trim() : "";
  if (!name || name.length > DATABASE_LIMITS.name) throw new BaseError(422, "视图名称必填且不能超过 100 字");
  if (typeof input.type !== "string" || !(VIEW_TYPES as readonly string[]).includes(input.type)) throw new BaseError(422, "视图类型不合法");
  const view = emptyView("", name, input.type as ViewType);
  if (input.filters !== undefined) {
    if (!Array.isArray(input.filters) || countConditions(input.filters) > DATABASE_LIMITS.conditions) throw new BaseError(422, `筛选条件不能超过 ${DATABASE_LIMITS.conditions} 条`);
    view.filters = input.filters;
  }
  if (input.sorts !== undefined) {
    if (!Array.isArray(input.sorts) || input.sorts.length > 10) throw new BaseError(422, "排序不能超过 10 条");
    view.sorts = input.sorts;
  }
  if (Array.isArray(input.hiddenPropertyIds)) view.hiddenPropertyIds = input.hiddenPropertyIds.filter((x): x is string => typeof x === "string");
  if (Array.isArray(input.propertyOrder)) view.propertyOrder = input.propertyOrder.filter((x): x is string => typeof x === "string");
  if (input.widths && typeof input.widths === "object") view.widths = input.widths;
  for (const key of CONFIG_KEYS) {
    const v = input[key];
    if (typeof v === "string") (view as unknown as Record<string, unknown>)[key] = v;
  }
  if (input.aggregates && typeof input.aggregates === "object") view.aggregates = input.aggregates;
  return view;
}

function viewConfigOf(view: ViewDefinition): string {
  const config: Record<string, unknown> = {
    filters: view.filters,
    sorts: view.sorts,
    hiddenPropertyIds: view.hiddenPropertyIds,
    propertyOrder: view.propertyOrder,
    widths: view.widths,
  };
  for (const key of CONFIG_KEYS) {
    const v = view[key as keyof ViewDefinition];
    if (v !== undefined) config[key] = v;
  }
  return JSON.stringify(config);
}

export type SaveViewInput = Partial<ViewDefinition> & { name: string; type: string };

/**
 * 新建（opts.create）或更新视图。共享视图需要 canManage；个人视图归本人。
 * 预置视图不能修改（提示另存为个人视图）；更新时找不到可写的视图按 404 处理。
 */
export async function saveView(
  ctx: BaseContext,
  table: TableRef & { canManage: boolean },
  input: SaveViewInput,
  opts: { create: boolean; id?: string },
): Promise<ViewDefinition> {
  const view = sanitizeViewInput(input);
  const scope = input.scope === "shared" ? "shared" : "personal";
  if (scope === "shared" && !table.canManage) throw new BaseError(403, "只有表管理员可以维护共享视图");

  if (opts.create) {
    const where = { tableKind: table.tableKind, tableRef: table.tableRef };
    const count = await ctx.client.baseView.count({ where: scope === "shared" ? { ...where, scope: "shared" } : { ...where, scope: "personal", ownerId: ctx.user.id } });
    if (count >= VIEW_LIMIT) throw new BaseError(422, `每张表最多保存 ${VIEW_LIMIT} 个${scope === "shared" ? "共享" : "个人"}视图`);
    const max = await ctx.client.baseView.aggregate({ where: { ...where, scope }, _max: { sortOrder: true } });
    const row = await ctx.client.baseView.create({
      data: {
        tableKind: table.tableKind,
        tableRef: table.tableRef,
        name: view.name,
        type: view.type,
        scope,
        ownerId: scope === "personal" ? ctx.user.id : null,
        config: viewConfigOf(view),
        sortOrder: (max._max.sortOrder ?? 0) + 1000,
      },
    });
    return rowToView(row);
  }

  const id = opts.id ?? input.id;
  if (!id) throw new BaseError(422, "缺少视图 id");
  if (id.startsWith(PRESET_VIEW_PREFIX)) throw new BaseError(403, "预置视图不能修改，可另存为个人视图");
  const row = await ctx.client.baseView.findFirst({ where: { id, tableKind: table.tableKind, tableRef: table.tableRef } });
  const writable = row && (row.scope === "shared" ? table.canManage : row.ownerId === ctx.user.id);
  if (!row || row.scope === "prefs" || !writable) throw new BaseError(404, "视图不存在");
  const updated = await ctx.client.baseView.update({ where: { id: row.id }, data: { name: view.name, type: view.type, config: viewConfigOf(view) } });
  return rowToView(updated);
}

export async function removeView(ctx: BaseContext, table: TableRef & { canManage: boolean }, viewId: string): Promise<void> {
  if (viewId.startsWith(PRESET_VIEW_PREFIX)) throw new BaseError(403, "预置视图不能修改，可另存为个人视图");
  const row = await ctx.client.baseView.findFirst({ where: { id: viewId, tableKind: table.tableKind, tableRef: table.tableRef } });
  const writable = row && (row.scope === "shared" ? table.canManage : row.ownerId === ctx.user.id);
  if (!row || row.scope === "prefs" || !writable) throw new BaseError(404, "视图不存在");
  await ctx.client.baseView.delete({ where: { id: row.id } });
}


// ── 用户 × 表的视图偏好 ──
// 复用 BaseView 的一行 scope="prefs" 存偏好（id  deterministic、config 存 ViewPrefs JSON），
// 这样桌面老库无需迁移 / schema 变更；它不是视图，views 端点与 50 个个人视图上限都必须排除它。

export function viewPrefsRowId(table: TableRef, userId: string): string {
  return `prefs:${table.tableKind}:${table.tableRef}:${userId}`;
}

function storedPrefs(row: { config: string } | null, views: readonly ViewDefinition[]): ViewPrefs {
  if (!row) return emptyViewPrefs();
  try {
    return readViewPrefs(JSON.parse(row.config) as unknown, views);
  } catch {
    return emptyViewPrefs();
  }
}

/** 读取并宽松规范化偏好；从未设置过的用户得到的就是 EMPTY。 */
export async function loadViewPrefs(ctx: BaseContext, table: TableRef, views: readonly ViewDefinition[]): Promise<ViewPrefs> {
  const row = await ctx.client.baseView.findUnique({ where: { id: viewPrefsRowId(table, ctx.user.id) }, select: { config: true } });
  return storedPrefs(row, views);
}

export async function saveViewPrefs(ctx: BaseContext, table: TableRef, views: readonly ViewDefinition[], raw: unknown): Promise<ViewPrefs> {
  let prefs: ViewPrefs;
  try {
    prefs = normalizeViewPrefs(raw, views);
  } catch (e) {
    throw new BaseError(422, e instanceof Error ? e.message : "视图偏好格式不正确");
  }
  const id = viewPrefsRowId(table, ctx.user.id);
  const data = {
    tableKind: table.tableKind,
    tableRef: table.tableRef,
    name: "视图偏好",
    type: "table",
    scope: "prefs",
    ownerId: ctx.user.id,
    config: JSON.stringify(prefs),
    sortOrder: 0,
  };
  try {
    await ctx.client.baseView.upsert({ where: { id }, create: { id, ...data }, update: { config: data.config, ownerId: ctx.user.id } });
  } catch {
    // 并发首次保存可能撞同一个 deterministic id；第二次按更新重试，仍只留一行
    await ctx.client.baseView.update({ where: { id }, data: { config: data.config, ownerId: ctx.user.id } });
  }
  return prefs;
}

export async function resetViewPrefs(ctx: BaseContext, table: TableRef): Promise<ViewPrefs> {
  await ctx.client.baseView.deleteMany({ where: { id: viewPrefsRowId(table, ctx.user.id), scope: "prefs" } });
  return emptyViewPrefs();
}
