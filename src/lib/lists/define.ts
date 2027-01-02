/** 业务列表的定义：页面、列设置与 CSV 导出共用同一份列、筛选和查询。 */
import type { DbClient } from "@/lib/db";
import type { ScopeSubject } from "@/lib/auth/data-scope";
import { formatDate, formatMoney, formatNumber } from "@/lib/format";
import { hasPermission, type Permission } from "@/lib/permissions";
import type { SearchParamsRecord } from "@/lib/search-params";

export type ListViewer = ScopeSubject & { permissions: readonly string[] };
export type ListId = "crm.customers" | "erp.sales" | "finance.invoices" | "wms.inventory";
export type ColumnKind = "text" | "number" | "money" | "date";
export type ListValue = string | number | Date | null | undefined;

// 方法写法（而不是函数属性）让具体列表能放进 ListDef[]，不必用 any
export interface ListColumn<Row = unknown> {
  id: string;
  name: string;
  kind: ColumnKind;
  value(row: Row): ListValue;
  /** 主列：可以移动，不能隐藏 */
  locked?: boolean;
  defaultHidden?: boolean;
  /** 缺这个权限时整列不存在：页面、列设置和导出都看不到 */
  requires?: Permission;
}

export interface ListDef<Row = unknown, Filter = unknown> {
  id: ListId;
  /** 导出的文件名与审计里的名称 */
  title: string;
  /** 查看要 <app>:view，导出另要 <app>:export */
  app: "crm" | "erp" | "finance" | "wms";
  columns: readonly ListColumn<Row>[];
  /** 列名随筛选变化的部分，如发票的「客户 / 供应商」 */
  rename?(filter: Filter): Record<string, string>;
  parse(params: SearchParamsRecord): Filter;
  /** 按数据范围与筛选取行；看不到的敏感值由查询置空 */
  load(client: DbClient, user: ListViewer, filter: Filter, take?: number): Promise<Row[]>;
}

/** 传给页面与列设置按钮的列，可以序列化 */
export interface ColumnState {
  id: string;
  name: string;
  kind: ColumnKind;
  locked: boolean;
  defaultHidden: boolean;
  visible: boolean;
}

export function permittedColumns<Row, Filter>(def: ListDef<Row, Filter>, user: { permissions: readonly string[] }, filter?: Filter): ListColumn<Row>[] {
  const names = filter === undefined ? {} : (def.rename?.(filter) ?? {});
  return def.columns.filter((c) => !c.requires || hasPermission(user.permissions, c.requires)).map((c) => ({ ...c, name: names[c.id] ?? c.name }));
}

export const isNumeric = (kind: ColumnKind) => kind === "number" || kind === "money";

/** 没有专门渲染的列在页面上的文字 */
export function displayValue(kind: ColumnKind, v: ListValue): string {
  if (v === null || v === undefined || v === "") return "—";
  if (kind === "money") return formatMoney(Number(v));
  if (kind === "number") return formatNumber(Number(v));
  return kind === "date" ? formatDate(v) : String(v);
}
