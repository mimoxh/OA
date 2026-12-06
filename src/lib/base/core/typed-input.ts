/**
 * 多维表格的「人类可读值 ↔ 存储值」转换（纯函数，客户端 / 服务端共用，不依赖数据库与 next/*）：
 * AI 动作按字段名录入 / 筛选记录时使用。单选 / 多选按选项名称（或选项 id）、人员按姓名（或成员 id，「我」为本人）、
 * 复选框接受 是 / 否 / true / false、数字接受数字字符串、日期为 YYYY-MM-DD 或 YYYY-MM-DD/YYYY-MM-DD；
 * 标题之外的只读字段（创建 / 更新时间、关联、公式、汇总、查找引用、自动编号）不能直接写入。
 */
import {
  DATABASE_LIMITS,
  FILTER_OPERATORS,
  type DatabaseRow,
  type FilterOperator,
  type PersonOption,
  type PropertyValue,
  type ViewFilter,
} from "@/lib/docs/database/types";
import { formatDateCell, parseDateCell, RELATIVE_DATE_LABEL, RELATIVE_DATE_TOKENS } from "./date-cells";
import { activeProperties, cellText, effectiveFieldType, isMultiPerson, isStoredFieldType, ME_TOKEN, normalizeUrlValue } from "./fields";
import { filterOperatorsFor, operatorNeedsValue } from "./query";
import { FIELD_TYPE_LABEL, type FieldDefinition } from "./types";

export type CellInput = string | number | boolean | string[] | null | undefined;

/** 输入值不合法：原因直接展示给用户 / 模型 */
export class CellInputError extends Error {}

export type CellContext = { members: readonly PersonOption[]; meId?: string | null };

/** 行标题的通用别名：没有按名称命中字段时，这些键写入标题字段 */
const TITLE_ALIASES = ["title", "标题", "名称"];
const SELF = ["我", "自己", "本人", "me", "@me"];
const TRUE = ["true", "是", "yes", "y", "1", "√", "✓", "已勾选", "勾选", "checked", "完成", "已完成"];
const FALSE = ["false", "否", "no", "n", "0", "×", "未勾选", "不勾选", "unchecked", "未完成"];

const norm = (s: string) => s.trim().toLowerCase();

/** 字段可写（标题之外的存储型字段） */
export function isWritableProperty(def: FieldDefinition): boolean {
  return !def.deletedAt && (def.type === "title" || isStoredFieldType(def.type));
}

/** 按字段 id / 名称（精确优先，再忽略大小写）找字段；已删除的字段不参与 */
export function findProperty<T extends FieldDefinition>(properties: readonly T[], key: string): T | null {
  const k = key.trim();
  if (!k) return null;
  const active = activeProperties(properties);
  const hit = active.find((p) => p.id === k) ?? active.find((p) => p.name === k) ?? active.find((p) => norm(p.name) === norm(k));
  if (hit) return hit;
  return TITLE_ALIASES.includes(norm(k)) ? (active.find((p) => p.type === "title") ?? null) : null;
}

function requireProperty<T extends FieldDefinition>(properties: readonly T[], key: string): T {
  const def = findProperty(properties, key);
  if (!def) throw new CellInputError(`没有字段「${key.trim()}」，可用字段：${activeProperties(properties).map((p) => p.name).join("、") || "（无）"}`);
  return def;
}

function optionId(def: FieldDefinition, raw: string): string {
  const opts = def.options ?? [];
  const t = raw.trim();
  const hit = opts.find((o) => o.id === t) ?? opts.find((o) => o.name === t) ?? opts.find((o) => norm(o.name) === norm(t));
  if (!hit) throw new CellInputError(`字段「${def.name}」没有选项「${t}」，可选：${opts.map((o) => o.name).join("、") || "（暂无选项）"}`);
  return hit.id;
}

function isSelfWord(raw: string): boolean {
  return SELF.includes(norm(raw));
}

function memberId(def: FieldDefinition, raw: string, ctx: CellContext): string {
  const t = raw.trim();
  if (isSelfWord(t) && ctx.meId) {
    if (!ctx.members.some((m) => m.id === ctx.meId)) throw new CellInputError(`字段「${def.name}」不能选择你自己（你不在该空间的可选成员中）`);
    return ctx.meId;
  }
  const exact = ctx.members.filter((m) => m.id === t || m.name === t);
  if (exact.length === 1) return exact[0].id;
  const fuzzy = exact.length ? exact : ctx.members.filter((m) => m.name.includes(t));
  if (fuzzy.length === 1) return fuzzy[0].id;
  if (fuzzy.length > 1) throw new CellInputError(`字段「${def.name}」的成员「${t}」匹配到多位：${fuzzy.slice(0, 6).map((m) => m.name).join("、")}，请写全名`);
  throw new CellInputError(`字段「${def.name}」找不到可选成员「${t}」（只能选择能查看该空间的同事）`);
}

const splitList = (raw: CellInput): string[] =>
  (Array.isArray(raw) ? raw.map(String) : String(raw).split(/[,，、;；\n]+/)).map((s) => s.trim()).filter(Boolean);

function fieldLabel(def: FieldDefinition): string {
  return FIELD_TYPE_LABEL[def.type] ?? def.type;
}

/**
 * 单元格输入 → 存储值；null / 空字符串（复选框除外）表示清空。
 * 返回值仍会经 validatePropertyValue 二次校验（服务端写库前）。
 */
export function coerceCellInput(def: FieldDefinition, raw: CellInput, ctx: CellContext): PropertyValue | null {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === "string" && !raw.trim() && def.type !== "checkbox") return null;
  if (Array.isArray(raw) && !raw.length) return null;
  switch (def.type) {
    case "title":
    case "text": {
      const s = (Array.isArray(raw) ? raw.join("、") : String(raw)).trim();
      const max = def.type === "title" ? 200 : DATABASE_LIMITS.textValue;
      if (s.length > max) throw new CellInputError(`字段「${def.name}」不能超过 ${max} 个字`);
      return s;
    }
    case "url": {
      const s = normalizeUrlValue(String(raw).trim());
      if (s === null) throw new CellInputError(`字段「${def.name}」不是有效的网址`);
      return s;
    }
    case "number": {
      const n = typeof raw === "number" ? raw : Number(String(raw).replace(/[,，\s¥￥$元]/g, ""));
      if (typeof raw === "boolean" || Array.isArray(raw) || !Number.isFinite(n)) throw new CellInputError(`字段「${def.name}」必须是数字`);
      return n;
    }
    case "checkbox": {
      if (typeof raw === "boolean") return raw;
      const t = norm(String(raw));
      if (TRUE.includes(t)) return true;
      if (FALSE.includes(t) || !t) return false;
      throw new CellInputError(`字段「${def.name}」是复选框，请填 是 / 否`);
    }
    case "date": {
      const p = parseDateCell(String(raw).replace(/\s*(至|到|~|～)\s*/, "/"));
      if (!p) throw new CellInputError(`字段「${def.name}」日期格式应为 YYYY-MM-DD（区间写 YYYY-MM-DD/YYYY-MM-DD）`);
      return formatDateCell(p.start, p.end);
    }
    case "select": {
      const list = splitList(raw);
      if (list.length > 1) throw new CellInputError(`字段「${def.name}」是单选，只能填一个选项`);
      return optionId(def, list[0] ?? "");
    }
    case "multi_select": {
      const ids = [...new Set(splitList(raw).map((x) => optionId(def, x)))];
      if (ids.length > DATABASE_LIMITS.multiSelect) throw new CellInputError(`字段「${def.name}」最多选择 ${DATABASE_LIMITS.multiSelect} 项`);
      return ids;
    }
    case "person": {
      const list = splitList(raw);
      if (isMultiPerson(def)) {
        const ids = [...new Set(list.map((x) => memberId(def, x, ctx)))];
        if (ids.length > DATABASE_LIMITS.multiSelect) throw new CellInputError(`字段「${def.name}」最多选择 ${DATABASE_LIMITS.multiSelect} 位成员`);
        return ids;
      }
      if (list.length > 1) throw new CellInputError(`字段「${def.name}」只能填一位成员`);
      return memberId(def, list[0] ?? "", ctx);
    }
    default:
      throw new CellInputError(`字段「${def.name}」（${fieldLabel(def)}）为只读或关联字段，不能直接写入`);
  }
}

export type CoercedRowInput = { title?: string; properties: Record<string, PropertyValue | null> };

/** 一条记录：{ 字段名: 值 } → 行标题 + 按字段 id 的存储值（标题字段写入行标题） */
export function coerceRowInput(properties: readonly FieldDefinition[], values: Record<string, CellInput>, ctx: CellContext): CoercedRowInput {
  const out: CoercedRowInput = { properties: {} };
  for (const [key, raw] of Object.entries(values)) {
    const def = requireProperty(properties, key);
    if (def.type === "title") {
      const v = coerceCellInput(def, raw, ctx);
      out.title = typeof v === "string" ? v : "";
      continue;
    }
    if (!isWritableProperty(def)) throw new CellInputError(`字段「${def.name}」（${fieldLabel(def)}）为只读或关联字段，不能直接写入`);
    out.properties[def.id] = coerceCellInput(def, raw, ctx);
  }
  return out;
}

/** 存储值的展示文本（预览、Diff 与查询结果） */
export function storedCellText(def: FieldDefinition, value: PropertyValue | null | undefined, members: readonly PersonOption[]): string {
  if (value === null || value === undefined) return "";
  const row: DatabaseRow = { id: "", title: def.type === "title" ? String(value) : "", icon: null, cover: null, sortOrder: 0, properties: { [def.id]: value }, createdAt: "", updatedAt: "" };
  return cellText(row, def, new Map(members.map((m) => [m.id, m])));
}

export type FilterInput = { field: string; op?: string | null; value?: CellInput };

const OP_ALIASES: Record<string, FilterOperator> = {
  "=": "equals",
  "==": "equals",
  eq: "equals",
  "!=": "not_equals",
  ne: "not_equals",
  ">": "gt",
  ">=": "gte",
  "<": "lt",
  "<=": "lte",
  like: "contains",
  does_not_contain: "not_contains",
  empty: "is_empty",
  not_empty: "is_not_empty",
  checked: "is_checked",
  unchecked: "is_not_checked",
};

function relativeDate(raw: string): string | null {
  const t = norm(raw).replace(/^@/, "");
  const token = RELATIVE_DATE_TOKENS.find((k) => k === t) ?? RELATIVE_DATE_TOKENS.find((k) => RELATIVE_DATE_LABEL[k] === raw.trim());
  return token ? `@${token}` : null;
}

/** 按字段名的筛选条件 → 视图筛选（选项 / 成员换成 id；日期支持 today / 本周 等相对时间） */
export function coerceFilter(properties: readonly FieldDefinition[], f: FilterInput, ctx: CellContext): ViewFilter {
  const def = requireProperty(properties, f.field);
  const eff = effectiveFieldType(def);
  const allowed = filterOperatorsFor(eff);
  const rawOp = norm(f.op ?? "");
  const unchecked = f.value === false || (typeof f.value === "string" && FALSE.includes(norm(f.value)));
  const fallback = eff === "checkbox" ? (unchecked ? "is_not_checked" : "is_checked") : allowed[0];
  const op = (FILTER_OPERATORS as readonly string[]).includes(rawOp) ? (rawOp as FilterOperator) : (OP_ALIASES[rawOp] ?? fallback);
  if (!allowed.includes(op)) throw new CellInputError(`字段「${def.name}」不支持条件「${f.op}」，可用：${allowed.join(" / ")}`);
  if (!operatorNeedsValue(op)) return { propertyId: def.id, operator: op };
  const v = f.value;
  if (v === null || v === undefined || (typeof v === "string" && !v.trim())) throw new CellInputError(`字段「${def.name}」的条件「${op}」需要提供 value`);
  if (def.type === "select" || def.type === "multi_select") return { propertyId: def.id, operator: op, value: optionId(def, splitList(v)[0] ?? "") };
  if (def.type === "person" || def.type === "created_by") {
    const first = splitList(v)[0] ?? "";
    if (isSelfWord(first) && !ctx.meId) return { propertyId: def.id, operator: op, value: ME_TOKEN };
    return { propertyId: def.id, operator: op, value: memberId(def, first, ctx) };
  }
  if (eff === "number") {
    const n = typeof v === "number" ? v : Number(String(v).replace(/[,，\s¥￥$元]/g, ""));
    if (!Number.isFinite(n)) throw new CellInputError(`字段「${def.name}」的筛选值必须是数字`);
    return { propertyId: def.id, operator: op, value: n };
  }
  if (eff === "date" || eff === "created_time" || eff === "updated_time") {
    const rel = relativeDate(String(v));
    if (rel) return { propertyId: def.id, operator: op, value: rel };
    const p = parseDateCell(String(v));
    if (!p) throw new CellInputError(`字段「${def.name}」的筛选日期应为 YYYY-MM-DD 或 today / this_week 等相对时间`);
    return { propertyId: def.id, operator: op, value: formatDateCell(p.start, p.end) };
  }
  return { propertyId: def.id, operator: op, value: Array.isArray(v) ? v.join(" ") : String(v) };
}
