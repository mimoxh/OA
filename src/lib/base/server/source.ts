/**
 * 行源（RowSource）：一张表的行从哪里读写。云文档多维表格、映射到业务实体的表（如任务）、
 * Base 自己的原生行表各有一个实现，上层（HTTP 接口、AI 动作、交付物鉴权）只面向这里的接口。
 * 不依赖 next/*，可以在数据库事务、协同服务与测试里直接使用。
 */
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { isBuiltinAppKey } from "@/lib/base/core/builtin-apps";
import { parseBaseTableRef, type RowDTO, type RowInput, type RowPage, type RowPatch, type RowRef, type TablePayload, type TableRef, type ViewQuery } from "@/lib/base/core/types";
import type { DbClient } from "@/lib/db";
import { ensureBuiltinApp, findBaseTable } from "./apps";

export type BaseUser = ScopeSubject & { name: string; permissions: readonly string[] };

export interface BaseContext {
  client: DbClient;
  user: BaseUser;
  /** 写一行时连带改了其他行的顺序值：行源报告受影响的用户，调用方据此推送整表刷新 */
  onReordered?: (userIds: string[]) => void;
}

export class BaseError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly code?: string,
  ) {
    super(message);
    this.name = "BaseError";
  }
}

/** 行源尚未提供的能力 */
export class BaseNotImplementedError extends BaseError {
  constructor(capability: string) {
    super(501, `暂不支持：${capability}`, "NOT_IMPLEMENTED");
    this.name = "BaseNotImplementedError";
  }
}

/** doc：云文档多维表格；native：Base 原生行表；entity:<entityKey>：业务实体表，如 "entity:pms.task" */
export type RowSourceKind = "doc" | "native" | `entity:${string}`;

export type RowHrefInput = Pick<RowDTO, "id"> & Partial<Pick<RowDTO, "properties">>;

/**
 * 所有方法都以当前用户的权限执行：无权查看的表与行按「不存在」处理，无权修改时抛出 BaseError(403)。
 * tableRef 的含义见 TableRef。
 */
export interface RowSource {
  readonly kind: RowSourceKind;
  /** 表结构、视图与人员字段可选成员；表不存在或无权查看时返回 null */
  loadTable(ctx: BaseContext, tableRef: string): Promise<TablePayload | null>;
  /** 按视图筛选、排序、分组分页取行 */
  query(ctx: BaseContext, tableRef: string, query: ViewQuery): Promise<RowPage>;
  /** 按 id 取行：只返回可见的行，顺序与 rowIds 一致 */
  getRows(ctx: BaseContext, tableRef: string, rowIds: string[]): Promise<RowDTO[]>;
  /** 从 rowIds 中筛出当前用户可见的行 id（去重，保持传入顺序） */
  filterVisibleRowIds(ctx: BaseContext, tableRef: string, rowIds: string[]): Promise<string[]>;
  create(ctx: BaseContext, tableRef: string, input: RowInput): Promise<RowDTO>;
  update(ctx: BaseContext, tableRef: string, rowId: string, patch: RowPatch): Promise<RowDTO>;
  /** 删除行，返回实际删除的行 id */
  remove(ctx: BaseContext, tableRef: string, rowIds: string[]): Promise<string[]>;
  /** 行详情的站内链接 */
  rowHref(tableRef: string, row: RowHrefInput): string;
}

const sources = new Map<RowSourceKind, RowSource>();
const loaders = new Map<RowSourceKind, () => Promise<RowSource>>();

export function registerRowSource(source: RowSource): void {
  sources.set(source.kind, source);
}

/** 登记按需加载的行源：第一次解析到该 kind 时才导入实现模块 */
export function registerRowSourceLoader(kind: RowSourceKind, loader: () => Promise<RowSource>): void {
  loaders.set(kind, loader);
}

export async function getRowSource(kind: RowSourceKind): Promise<RowSource | null> {
  const registered = sources.get(kind);
  if (registered) return registered;
  const loader = loaders.get(kind);
  if (loader) {
    const source = await loader();
    if (!sources.has(kind)) sources.set(kind, source);
    return sources.get(kind) ?? source;
  }
  if (kind.startsWith("entity:")) {
    // 实体行源（entity:pms.task 等）由 sources/entity 在模块加载时统一登记；交付物、检索、AI 等调用方不必先导入它，
    // 第一次解析到任一实体表时按需导入（动态 import，避免与本模块形成静态循环依赖）
    await import("./sources/entity");
    return sources.get(kind) ?? null;
  }
  return null;
}

/** 一张表由哪个行源负责；Base 表未登记或所属应用已停用时返回 null */
export async function rowSourceKindOf(client: DbClient, table: TableRef): Promise<RowSourceKind | null> {
  if (table.tableKind === "doc") return "doc";
  let row = await findBaseTable(client, table.tableRef);
  const parsed = row ? null : parseBaseTableRef(table.tableRef);
  if (parsed && isBuiltinAppKey(parsed.appKey)) {
    // 内置应用（如 pms）可能先被交付物、检索等入口访问，此时还没有经过 Base 接口建档：幂等补建后再查
    await ensureBuiltinApp(client, parsed.appKey);
    row = await findBaseTable(client, table.tableRef);
  }
  if (!row || !row.app.enabled) return null;
  if (row.source === "native") return "native";
  return row.entityKey ? `entity:${row.entityKey}` : null;
}

export async function resolveRowSource(client: DbClient, table: TableRef): Promise<RowSource | null> {
  const kind = await rowSourceKindOf(client, table);
  return kind ? getRowSource(kind) : null;
}

/** 跨多张表批量筛出当前用户可见的行（保持传入顺序）；解析不到行源的表视为不可见 */
export async function filterVisibleRows<T extends RowRef>(ctx: BaseContext, refs: readonly T[]): Promise<T[]> {
  const byTable = new Map<string, { table: TableRef; rowIds: string[] }>();
  const tableKey = (r: TableRef) => `${r.tableKind}\n${r.tableRef}`;
  for (const ref of refs) {
    const key = tableKey(ref);
    const group = byTable.get(key) ?? { table: { tableKind: ref.tableKind, tableRef: ref.tableRef }, rowIds: [] };
    group.rowIds.push(ref.rowId);
    byTable.set(key, group);
  }
  const visible = new Map<string, Set<string>>();
  for (const [key, group] of byTable) {
    const source = await resolveRowSource(ctx.client, group.table);
    const ids = source ? await source.filterVisibleRowIds(ctx, group.table.tableRef, group.rowIds) : [];
    visible.set(key, new Set(ids));
  }
  return refs.filter((ref) => visible.get(tableKey(ref))?.has(ref.rowId));
}

registerRowSourceLoader("doc", async () => (await import("./sources/doc")).docRowSource);
