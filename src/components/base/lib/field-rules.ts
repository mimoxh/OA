/**
 * 字段锁定规则、列菜单构建、@me 令牌与视图查询序列化：纯函数，不依赖 React。
 */
import type { ReactNode } from "react";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { filterOperatorsFor } from "@/lib/docs/database/engine";
import {
  isFilterGroup,
  type FilterOperator,
  type ViewFilterEntry,
} from "@/lib/docs/database/types";
import { buildColumnMenuItems } from "@/components/docs/database/db-menu-helpers";
import type { FieldDefinition, ViewDefinition, ViewQuery } from "@/lib/base/core/types";
import { effectiveFieldType, toEngineField } from "./engine-bridge";

/** 人员类筛选值里的「当前登录人」令牌；服务端 / 本地求值时替换成用户 id */
export const ME_TOKEN = "@me";

export interface FieldLockRules {
  locked: boolean;
  canRename: boolean;
  canHide: boolean;
  canDelete: boolean;
  canChangeType: boolean;
  canEditOptions: boolean;
  canEditConfig: boolean;
}

export function fieldLockRules(field: FieldDefinition): FieldLockRules {
  const isTitle = field.type === "title";
  const base: FieldLockRules = {
    locked: false,
    canRename: true,
    canHide: !isTitle,
    canDelete: !isTitle,
    canChangeType: !isTitle && field.type !== "relation",
    canEditOptions: true,
    canEditConfig: true,
  };
  const lock = field.system?.lock;
  if (!lock) return base;
  if (lock === "schema") {
    return { ...base, locked: true, canDelete: false, canChangeType: false };
  }
  // full：名称与配置都冻结，只剩隐藏列（标题列不可隐藏）
  return {
    locked: true,
    canRename: false,
    canHide: !isTitle,
    canDelete: false,
    canChangeType: false,
    canEditOptions: false,
    canEditConfig: false,
  };
}

export function buildFieldMenuItems(
  field: FieldDefinition,
  opts: { canManage: boolean; canTweakView: boolean },
  handlers: {
    onEdit?: () => void;
    onSortAsc?: () => void;
    onSortDesc?: () => void;
    onFilter?: () => void;
    onHide?: () => void;
    onDelete?: () => void;
    onCopyName: () => void;
  },
  icons: {
    edit?: ReactNode;
    sortAsc?: ReactNode;
    sortDesc?: ReactNode;
    filter?: ReactNode;
    copy?: ReactNode;
    hide?: ReactNode;
    delete?: ReactNode;
  } = {},
): ActionMenuItem[] {
  if (opts.canManage) {
    const items = buildColumnMenuItems(toEngineField(field), { canWrite: true }, handlers, icons);
    const lock = field.system?.lock;
    if (!lock) return items;
    return items.map((item) => {
      if (!("key" in item)) return item;
      if (lock === "full" && (item.key === "edit-prop" || item.key === "delete-prop")) {
        return { ...item, disabled: true };
      }
      if (lock === "schema" && item.key === "delete-prop") {
        return { ...item, disabled: true };
      }
      return item;
    });
  }
  if (opts.canTweakView) {
    // 只有视图级调整权限的成员：排序 / 筛选 / 复制列名 / 隐藏列
    const isTitle = field.type === "title";
    return [
      { key: "sort-asc", label: "升序排列", icon: icons.sortAsc, onSelect: handlers.onSortAsc },
      { key: "sort-desc", label: "降序排列", icon: icons.sortDesc, onSelect: handlers.onSortDesc },
      { key: "filter-col", label: "按此列筛选", icon: icons.filter, onSelect: handlers.onFilter },
      { key: "copy-col-name", label: "复制列名", icon: icons.copy, onSelect: handlers.onCopyName },
      { key: "hide-col", label: "隐藏列", icon: icons.hide, hidden: isTitle, onSelect: handlers.onHide },
    ];
  }
  return buildColumnMenuItems(toEngineField(field), { canWrite: false }, handlers, icons);
}

export function isPersonLikeField(field: FieldDefinition): boolean {
  return field.type === "person" || field.type === "created_by";
}

export function isMultiPersonField(field: FieldDefinition): boolean {
  return field.type === "person" && field.person?.multiple === true;
}

export function personIds(raw: unknown): string[] {
  if (typeof raw === "string") return raw ? [raw] : [];
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const v of raw) {
      if (typeof v === "string" && v && !out.includes(v)) out.push(v);
    }
    return out;
  }
  return [];
}

const TEXT_OPERATORS: readonly FilterOperator[] = ["contains", "not_contains", "equals", "not_equals", "is_empty", "is_not_empty"];
const MULTI_PERSON_OPERATORS: readonly FilterOperator[] = ["contains", "not_contains", "is_empty", "is_not_empty"];
const EMPTY_ONLY_OPERATORS: readonly FilterOperator[] = ["is_empty", "is_not_empty"];

export function fieldFilterOperators(field: FieldDefinition): readonly FilterOperator[] {
  if (field.type === "person" && isMultiPersonField(field)) return MULTI_PERSON_OPERATORS;
  if (field.type === "created_by") return filterOperatorsFor("person");
  if (field.type === "deliverable" || field.type === "im_source" || field.id === "sys_attachments") return EMPTY_ONLY_OPERATORS;
  if (field.type === "autonumber" || field.type === "lookup") return TEXT_OPERATORS;
  return filterOperatorsFor(effectiveFieldType(field));
}

/** 把人员类字段筛选值里的 @me 替换成当前用户 id；userId 为 null 时原样保留（由服务端解析）。不改传入数组 */
export function resolveMeFilters(
  filters: readonly ViewFilterEntry[],
  fields: readonly FieldDefinition[],
  userId: string | null,
): ViewFilterEntry[] {
  if (userId == null) return filters.map((e) => ("any" in e ? { any: e.any.map((f) => ({ ...f })) } : { ...e }));
  const personLike = new Set(fields.filter(isPersonLikeField).map((f) => f.id));
  const resolve = (f: { propertyId: string; operator: FilterOperator; value?: string | number | null }) =>
    f.value === ME_TOKEN && personLike.has(f.propertyId) ? { ...f, value: userId } : { ...f };
  return filters.map((entry) => (isFilterGroup(entry) ? { any: entry.any.map(resolve) } : resolve(entry)));
}

/** 视图配置 → 服务端查询参数；不输出 viewId，不写 undefined 键，保证 JSON 稳定可比 */
export function serializeViewQuery(
  view: ViewDefinition,
  opts: {
    fields: readonly FieldDefinition[];
    userId: string | null;
    search?: string;
    extraFilters?: ViewFilterEntry[];
    groupPropertyId?: string;
    groupKey?: string | null;
    cursor?: string | null;
    limit?: number;
  },
): ViewQuery {
  const query: ViewQuery = {};
  const filters = resolveMeFilters([...view.filters, ...(opts.extraFilters ?? [])], opts.fields, opts.userId);
  if (filters.length) query.filters = filters;
  if (view.sorts.length) query.sorts = view.sorts;
  const search = opts.search?.trim();
  if (search) query.search = search;
  if (opts.groupPropertyId) query.groupPropertyId = opts.groupPropertyId;
  if (opts.groupKey !== undefined) query.groupKey = opts.groupKey;
  if (opts.cursor != null) query.cursor = opts.cursor;
  if (opts.limit != null) query.limit = opts.limit;
  return query;
}
