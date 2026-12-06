/**
 * 视图层的纯逻辑：列顺序、筛选、排序、分组与聚合。
 * 客户端与服务端共用，不依赖 next/* 与数据库。
 */
import {
  AGGREGATE_FUNCTIONS,
  isFilterGroup,
  type AggregateFunction,
  type DatabaseRow,
  type DatabaseView,
  type FilterOperator,
  type PersonOption,
  type PropertyValue,
  type ViewFilter,
  type ViewFilterEntry,
} from "@/lib/docs/database/types";
import { dateCellRange, localDay, rangesOverlap, resolveRelativeDate, type DayRange } from "./date-cells";
import {
  activeProperties,
  cellText,
  cellValue,
  effectiveFieldType,
  isMultiPerson,
  ME_TOKEN,
  personIds,
} from "./fields";
import type { FieldDefinition, FieldType } from "./types";

type ViewColumnsShape = Pick<DatabaseView, "hiddenPropertyIds" | "propertyOrder">;
type ViewEvalShape = Pick<DatabaseView, "filters" | "sorts">;

export function viewColumns<T extends FieldDefinition>(properties: readonly T[], view: ViewColumnsShape): T[] {
  const active = activeProperties(properties);
  const title = active.find((p) => p.type === "title");
  const hidden = new Set(view.hiddenPropertyIds);
  const byId = new Map(active.map((p) => [p.id, p]));
  const ordered: T[] = [];
  const seen = new Set<string>();

  if (title) {
    ordered.push(title);
    seen.add(title.id);
  }
  for (const id of view.propertyOrder) {
    const def = byId.get(id);
    if (def && !seen.has(def.id) && !hidden.has(def.id)) {
      ordered.push(def);
      seen.add(def.id);
    }
  }
  for (const def of active) {
    if (!seen.has(def.id) && !hidden.has(def.id)) {
      ordered.push(def);
      seen.add(def.id);
    }
  }
  return ordered;
}

export function filterOperatorsFor(type: FieldType): readonly FilterOperator[] {
  switch (type) {
    case "checkbox":
      return ["is_checked", "is_not_checked"];
    case "number":
      return ["equals", "not_equals", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"];
    case "date":
    case "created_time":
    case "updated_time":
      return ["equals", "not_equals", "gt", "gte", "lt", "lte", "is_empty", "is_not_empty"];
    case "select":
      return ["equals", "not_equals", "is_empty", "is_not_empty"];
    case "person":
    case "created_by":
      return ["equals", "not_equals", "contains", "not_contains", "is_empty", "is_not_empty"];
    case "multi_select":
    case "relation":
      return ["contains", "not_contains", "is_empty", "is_not_empty"];
    case "title":
    case "text":
    case "url":
    case "lookup":
    case "autonumber":
    default:
      return ["contains", "not_contains", "equals", "not_equals", "is_empty", "is_not_empty"];
  }
}

export function operatorNeedsValue(op: FilterOperator): boolean {
  return op !== "is_empty" && op !== "is_not_empty" && op !== "is_checked" && op !== "is_not_checked";
}

export function aggregatesFor(type: FieldType): readonly AggregateFunction[] {
  if (type === "number") return AGGREGATE_FUNCTIONS;
  if (type === "date" || type === "created_time" || type === "updated_time") {
    return ["count", "count_values", "count_empty", "min", "max"];
  }
  return ["count", "count_values", "count_empty"];
}

export function isGroupableProperty(def: FieldDefinition): boolean {
  if (def.deletedAt) return false;
  return def.type === "select" || def.type === "multi_select" || def.type === "checkbox" || def.type === "person";
}

export function isCalendarProperty(def: FieldDefinition): boolean {
  if (def.deletedAt) return false;
  const eff = effectiveFieldType(def);
  return eff === "date" || eff === "created_time" || eff === "updated_time";
}

function rowDayRange(row: DatabaseRow, def: FieldDefinition, timeZone?: string): DayRange | null {
  const v = cellValue(row, def);
  if (v === undefined) return null;
  const eff = effectiveFieldType(def);
  if (eff === "created_time" || eff === "updated_time") {
    const d = new Date(String(v));
    if (Number.isNaN(d.getTime())) return null;
    const day = localDay(d, timeZone);
    return { start: day, end: day };
  }
  return dateCellRange(v);
}

function personTarget(filterValue: unknown, viewerUserId?: string): { token: boolean; id: string | null } {
  if (filterValue !== ME_TOKEN) return { token: false, id: String(filterValue) };
  return { token: true, id: viewerUserId ?? null };
}

function matchesPersonFilter(
  row: DatabaseRow,
  def: FieldDefinition,
  filter: ViewFilter,
  viewerUserId?: string,
): boolean {
  const ids = personIds(row.properties[def.id]);
  if (filter.operator === "is_empty") return ids.length === 0;
  if (filter.operator === "is_not_empty") return ids.length > 0;

  const raw = filter.value;
  if (raw === undefined || raw === null || raw === "") return true;
  const target = personTarget(raw, viewerUserId);
  if (!target.id) {
    if (filter.operator === "not_equals" || filter.operator === "not_contains") return true;
    return false;
  }
  const has = ids.includes(target.id);
  const exact = ids.length === 1 && ids[0] === target.id;
  switch (filter.operator) {
    case "contains":
      return has;
    case "not_contains":
      return !has;
    case "equals":
      return exact;
    case "not_equals":
      return !exact;
    default:
      return true;
  }
}

export function matchesFilter(
  row: DatabaseRow,
  filter: ViewFilter,
  byId: ReadonlyMap<string, FieldDefinition>,
  today: string,
  timeZone?: string,
  membersById?: ReadonlyMap<string, PersonOption>,
  viewerUserId?: string,
): boolean {
  const def = byId.get(filter.propertyId);
  if (!def || def.deletedAt) return true;
  const eff = effectiveFieldType(def);
  const val = cellValue(row, def);

  if (filter.operator === "is_checked") return val === true;
  if (filter.operator === "is_not_checked") return val !== true;

  if (def.type === "person" || def.type === "created_by") {
    return matchesPersonFilter(row, def, filter, viewerUserId);
  }

  if (filter.operator === "is_empty") {
    if (eff === "checkbox") return val !== true;
    return val === undefined || val === "" || (Array.isArray(val) && val.length === 0);
  }
  if (filter.operator === "is_not_empty") {
    if (eff === "checkbox") return val === true;
    return val !== undefined && val !== "" && (!Array.isArray(val) || val.length > 0);
  }

  const target = filter.value;
  if (target === undefined || target === null || target === "") return true;

  if (eff === "number") {
    if (typeof val !== "number") return false;
    const t = Number(target);
    if (!Number.isFinite(t)) return true;
    switch (filter.operator) {
      case "equals":
        return val === t;
      case "not_equals":
        return val !== t;
      case "gt":
        return val > t;
      case "gte":
        return val >= t;
      case "lt":
        return val < t;
      case "lte":
        return val <= t;
      default:
        return true;
    }
  }

  if (eff === "date" || eff === "created_time" || eff === "updated_time") {
    const rowRange = rowDayRange(row, def, timeZone);
    if (!rowRange) return filter.operator === "not_equals";
    const tStr = String(target);
    const targetRange = tStr.startsWith("@") ? resolveRelativeDate(tStr, today, 1) : dateCellRange(tStr);
    if (!targetRange) return true;
    switch (filter.operator) {
      case "equals":
        return rangesOverlap(rowRange, targetRange);
      case "not_equals":
        return !rangesOverlap(rowRange, targetRange);
      case "gt":
        return rowRange.start > targetRange.end;
      case "gte":
        return rowRange.end >= targetRange.start;
      case "lt":
        return rowRange.end < targetRange.start;
      case "lte":
        return rowRange.start <= targetRange.end;
      default:
        return true;
    }
  }

  if (def.type === "select") {
    const t = String(target);
    if (filter.operator === "equals") return val === t;
    if (filter.operator === "not_equals") return val !== t;
    return true;
  }

  if (def.type === "multi_select" || def.type === "relation") {
    const arr = Array.isArray(val) ? val : [];
    const t = String(target);
    if (filter.operator === "contains") return arr.includes(t);
    if (filter.operator === "not_contains") return !arr.includes(t);
    return true;
  }

  const text = cellText(row, def, membersById).toLowerCase();
  const needle = String(target).toLowerCase();
  switch (filter.operator) {
    case "contains":
      return text.includes(needle);
    case "not_contains":
      return !text.includes(needle);
    case "equals":
      return text === needle;
    case "not_equals":
      return text !== needle;
    default:
      return true;
  }
}

export function matchesFilterEntries(
  row: DatabaseRow,
  entries: readonly ViewFilterEntry[],
  byId: ReadonlyMap<string, FieldDefinition>,
  today: string,
  timeZone?: string,
  membersById?: ReadonlyMap<string, PersonOption>,
  viewerUserId?: string,
): boolean {
  for (const entry of entries) {
    if (isFilterGroup(entry)) {
      if (entry.any.length === 0) continue;
      if (!entry.any.some((f) => matchesFilter(row, f, byId, today, timeZone, membersById, viewerUserId))) return false;
    } else if (!matchesFilter(row, entry, byId, today, timeZone, membersById, viewerUserId)) {
      return false;
    }
  }
  return true;
}

function compareRowsByProperty(
  a: DatabaseRow,
  b: DatabaseRow,
  def: FieldDefinition,
  direction: "asc" | "desc",
  membersById?: ReadonlyMap<string, PersonOption>,
): number {
  const mul = direction === "asc" ? 1 : -1;
  const eff = effectiveFieldType(def);

  if (eff === "checkbox") {
    const av = cellValue(a, def) === true ? 1 : 0;
    const bv = cellValue(b, def) === true ? 1 : 0;
    return (av - bv) * mul;
  }

  const av = cellValue(a, def);
  const bv = cellValue(b, def);
  const aEmpty = av === undefined || av === "" || (Array.isArray(av) && av.length === 0);
  const bEmpty = bv === undefined || bv === "" || (Array.isArray(bv) && bv.length === 0);
  if (aEmpty && bEmpty) return 0;
  if (aEmpty) return 1;
  if (bEmpty) return -1;

  if (eff === "number") return ((av as number) - (bv as number)) * mul;
  if (eff === "date" || eff === "created_time" || eff === "updated_time") return String(av).localeCompare(String(bv)) * mul;
  if (def.type === "select") {
    const order = new Map((def.options ?? []).map((o, idx) => [o.id, idx]));
    const ai = order.get(String(av)) ?? Number.MAX_SAFE_INTEGER;
    const bi = order.get(String(bv)) ?? Number.MAX_SAFE_INTEGER;
    return (ai - bi) * mul;
  }
  const at = cellText(a, def, membersById);
  const bt = cellText(b, def, membersById);
  return def.type === "autonumber" ? at.localeCompare(bt, "zh-CN", { numeric: true }) * mul : at.localeCompare(bt, "zh-CN") * mul;
}

export function evaluateView<T extends FieldDefinition>(
  rows: readonly DatabaseRow[],
  properties: readonly T[],
  view: ViewEvalShape,
  opts: {
    search?: string;
    membersById?: ReadonlyMap<string, PersonOption>;
    timeZone?: string;
    today?: string;
    viewerUserId?: string;
  } = {},
): DatabaseRow[] {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const active = activeProperties(properties);
  const today = opts.today ?? localDay(new Date(), opts.timeZone);
  const needle = opts.search?.trim().toLowerCase() ?? "";

  const filtered = rows.filter((row) => {
    if (!matchesFilterEntries(row, view.filters, byId, today, opts.timeZone, opts.membersById, opts.viewerUserId)) return false;
    if (needle) {
      if (row.title.toLowerCase().includes(needle)) return true;
      for (const def of active) {
        if (def.type === "title") continue;
        if (cellText(row, def, opts.membersById).toLowerCase().includes(needle)) return true;
      }
      return false;
    }
    return true;
  });

  const validSorts = view.sorts
    .map((s) => ({ def: byId.get(s.propertyId), direction: s.direction }))
    .filter((x): x is { def: T; direction: "asc" | "desc" } => !!x.def && !x.def.deletedAt);

  return [...filtered].sort((a, b) => {
    for (const s of validSorts) {
      const cmp = compareRowsByProperty(a, b, s.def, s.direction, opts.membersById);
      if (cmp !== 0) return cmp;
    }
    if (a.sortOrder !== b.sortOrder) return a.sortOrder - b.sortOrder;
    return a.createdAt.localeCompare(b.createdAt);
  });
}

export interface RowGroup {
  key: string | null;
  label: string;
  color?: string;
  rows: DatabaseRow[];
}

export function groupRows(
  rows: readonly DatabaseRow[],
  def: FieldDefinition,
  members: readonly PersonOption[] = [],
): RowGroup[] {
  const buckets = new Map<string | null, DatabaseRow[]>();
  const orderedKeys: { key: string | null; label: string; color?: string }[] = [];

  if (def.type === "select" || def.type === "multi_select") {
    for (const opt of def.options ?? []) {
      orderedKeys.push({ key: opt.id, label: opt.name, color: opt.color });
      buckets.set(opt.id, []);
    }
    orderedKeys.push({ key: null, label: "无选项" });
    buckets.set(null, []);

    for (const row of rows) {
      const v = cellValue(row, def);
      if (def.type === "select") {
        const k = typeof v === "string" && buckets.has(v) ? v : null;
        buckets.get(k)!.push(row);
      } else {
        const arr = Array.isArray(v) ? v.filter((id) => buckets.has(id)) : [];
        if (arr.length === 0) buckets.get(null)!.push(row);
        else for (const k of arr) buckets.get(k)!.push(row);
      }
    }
  } else if (def.type === "checkbox") {
    orderedKeys.push({ key: "true", label: "已勾选", color: "green" });
    orderedKeys.push({ key: "false", label: "未勾选", color: "gray" });
    buckets.set("true", []);
    buckets.set("false", []);
    for (const row of rows) buckets.get(cellValue(row, def) === true ? "true" : "false")!.push(row);
  } else if (def.type === "person") {
    for (const m of members) {
      orderedKeys.push({ key: m.id, label: m.name });
      buckets.set(m.id, []);
    }
    orderedKeys.push({ key: null, label: "未分配" });
    buckets.set(null, []);
    for (const row of rows) {
      const ids = personIds(row.properties[def.id]).filter((id) => buckets.has(id));
      if (ids.length === 0) buckets.get(null)!.push(row);
      else for (const id of ids) buckets.get(id)!.push(row);
    }
  } else {
    orderedKeys.push({ key: null, label: "全部" });
    buckets.set(null, [...rows]);
  }

  return orderedKeys.map((g) => ({ ...g, rows: buckets.get(g.key) ?? [] }));
}

export function groupMoveValue(
  def: FieldDefinition,
  current: PropertyValue | undefined,
  fromKey: string | null,
  toKey: string | null,
): PropertyValue | null {
  if (def.type === "select" || (def.type === "person" && !isMultiPerson(def))) return toKey;
  if (def.type === "checkbox") return toKey === "true";
  if (def.type === "multi_select" || isMultiPerson(def)) {
    if (toKey === null) return null;
    const valid = def.type === "multi_select" ? new Set((def.options ?? []).map((o) => o.id)) : null;
    const arr = Array.isArray(current) ? current.filter((id) => !valid || valid.has(id)) : [];
    const next = arr.filter((id) => id !== fromKey);
    if (!next.includes(toKey)) next.push(toKey);
    return next.length ? next : null;
  }
  return null;
}

export function aggregateColumn(
  rows: readonly DatabaseRow[],
  def: FieldDefinition,
  fn: AggregateFunction,
): number | string | null {
  if (fn === "count") return rows.length;
  const eff = effectiveFieldType(def);
  const values = rows
    .map((r) => cellValue(r, def))
    .filter((v): v is PropertyValue => {
      if (v === undefined || v === "") return false;
      if (Array.isArray(v)) return v.length > 0;
      return true;
    });

  if (fn === "count_values") return values.length;
  if (fn === "count_empty") return rows.length - values.length;

  if (eff === "number") {
    const nums = values.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (nums.length === 0) return null;
    if (fn === "sum") return Math.round(nums.reduce((a, b) => a + b, 0) * 1_000_000) / 1_000_000;
    if (fn === "avg") return Math.round((nums.reduce((a, b) => a + b, 0) / nums.length) * 1_000_000) / 1_000_000;
    if (fn === "min") return Math.min(...nums);
    if (fn === "max") return Math.max(...nums);
  }

  if (eff === "date" || eff === "created_time" || eff === "updated_time") {
    const days = values
      .map((v) => {
        if (eff === "created_time" || eff === "updated_time") return localDay(new Date(String(v)));
        return dateCellRange(v)?.start ?? null;
      })
      .filter((d): d is string => !!d)
      .sort();
    if (days.length === 0) return null;
    if (fn === "min") return days[0];
    if (fn === "max") return days[days.length - 1];
  }

  return null;
}
