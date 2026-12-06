/**
 * 字段层的纯逻辑：字段值的校验、规整与读取，表结构校验（含系统字段保护锁），行的检索文本。
 * 客户端与服务端共用，不依赖 next/* 与数据库；云文档多维表格与 Base 表共用同一份实现。
 */
import { randomId } from "@/lib/client-id";
import { SITE_ROUTES } from "@/lib/simple-markdown";
import {
  COMPUTED_RESULT_TYPES,
  DATABASE_LIMITS,
  DATABASE_VIEW_TYPES,
  FILTER_OPERATORS,
  OPTION_COLORS,
  PROPERTY_TYPES,
  ROLLUP_FUNCTIONS,
  STORED_PROPERTY_TYPES,
  flatFilters,
  type DatabaseRow,
  type DatabaseView,
  type LookupCell,
  type PersonOption,
  type PropertyDefinition,
  type PropertyValue,
  type RowProperties,
} from "@/lib/docs/database/types";
import { displayDateCell, isDateValue, localDay } from "./date-cells";
import { extractFormulaDependencies, validateFormulaSyntax } from "./formula";
import type { FieldDefinition, FieldType } from "./types";

export function makeId(prefix: string): string {
  return `${prefix}_${randomId().replace(/-/g, "").slice(0, 12)}`;
}

export function defaultDatabaseSchema(): { properties: PropertyDefinition[]; views: DatabaseView[] } {
  const titleId = makeId("prop");
  const statusId = makeId("prop");
  const ownerId = makeId("prop");
  const dateId = makeId("prop");
  const viewId = makeId("view");
  const boardId = makeId("view");

  const properties: PropertyDefinition[] = [
    { id: titleId, name: "名称", type: "title" },
    {
      id: statusId,
      name: "状态",
      type: "select",
      options: [
        { id: makeId("opt"), name: "待开始", color: "gray" },
        { id: makeId("opt"), name: "进行中", color: "blue" },
        { id: makeId("opt"), name: "已完成", color: "green" },
      ],
    },
    { id: ownerId, name: "负责人", type: "person" },
    { id: dateId, name: "日期", type: "date" },
  ];

  const views: DatabaseView[] = [
    {
      id: viewId,
      name: "全部记录",
      type: "table",
      filters: [],
      sorts: [],
      hiddenPropertyIds: [],
      propertyOrder: [statusId, ownerId, dateId],
      widths: { [titleId]: 240, [statusId]: 130, [ownerId]: 140, [dateId]: 160 },
      aggregates: { [titleId]: "count" },
    },
    {
      id: boardId,
      name: "状态看板",
      type: "board",
      groupPropertyId: statusId,
      filters: [],
      sorts: [],
      hiddenPropertyIds: [],
      propertyOrder: [ownerId, dateId],
      widths: {},
    },
  ];

  return { properties, views };
}

// ── 字段类型 ──

/** 云文档多维表格可以建的字段类型：基础类型加上查找引用与自动编号 */
export const DOC_FIELD_TYPES: readonly FieldType[] = [...PROPERTY_TYPES, "lookup", "autonumber"];

/** 值由其他字段算出来的字段 */
export function isComputedField(def: Pick<FieldDefinition, "type">): boolean {
  return def.type === "formula" || def.type === "rollup" || def.type === "lookup";
}

/** 值直接存放在行属性里、可以由用户填写的字段类型 */
export function isStoredFieldType(type: FieldType): boolean {
  return (STORED_PROPERTY_TYPES as readonly string[]).includes(type);
}

/** 字段用于筛选、排序、聚合时的类型：公式与汇总按结果类型 */
export function effectiveFieldType(def: FieldDefinition): FieldType {
  if (def.type === "formula") return def.formula?.resultType ?? "text";
  if (def.type === "rollup") return def.rollup?.resultType ?? "number";
  return def.type;
}

export function activeProperties<T extends Pick<FieldDefinition, "deletedAt">>(properties: readonly T[]): T[] {
  return properties.filter((p) => !p.deletedAt);
}

// ── 网址 ──

const INTERNAL_DOC_PATH = /^\/docs\/[A-Za-z0-9_-]+(?:[?#][^\s]*)?$/;

/** 站内文档链接，形如 /docs/<id>（可带查询串与锚点） */
export function isInternalDocPath(value: string): boolean {
  return INTERNAL_DOC_PATH.test(value);
}

const INTERNAL_SITE_PATH = /^\/([a-z][a-z0-9-]*)(?:[/?#][^\s]*)?$/;

/** 站内其他页面，形如 /pms/tasks/<id>：第一段必须是已知的站内路由（与聊天里的站内链接识别同一份 SITE_ROUTES） */
export function isInternalSitePath(value: string): boolean {
  const route = INTERNAL_SITE_PATH.exec(value)?.[1];
  return !!route && SITE_ROUTES.has(route);
}

function sameOrigin(url: URL, origins: readonly string[] | undefined): boolean {
  if (!origins?.length) return false;
  return origins.some((raw) => {
    try {
      return new URL(raw).origin === url.origin;
    } catch {
      return false;
    }
  });
}

/**
 * 规范化网址字段的值，不合法时返回 null。
 * 站内文档链接 /docs/<id> 与站内页面路径（/pms/tasks/<id> 等）原样保留；本站同源的 https://<本站>/docs/<id> 转成 /docs/<id>；
 * 其余只接受 http(s) / mailto / tel，以及省略协议的域名（example.com/a）。与链接单元格选择器的 normalizeLinkInput 口径一致。
 */
export function normalizeUrlValue(value: unknown, opts: { origins?: readonly string[] } = {}): string | null {
  if (typeof value !== "string") return null;
  const s = value.trim();
  if (!s || s.length > DATABASE_LIMITS.urlValue || /[\u0000-\u0020\u007f]/.test(s)) return null;
  if (s.startsWith("/") || s.startsWith("\\")) return isInternalDocPath(s) || isInternalSitePath(s) ? s : null;
  if (/^tel:\S/i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:/i.test(s) && !/^[^/:]+:\d/.test(s)) {
    let u: URL;
    try {
      u = new URL(s);
    } catch {
      return null;
    }
    if (u.protocol === "mailto:") return s;
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (!u.hostname) return null;
    const path = `${u.pathname}${u.search}${u.hash}`;
    return sameOrigin(u, opts.origins) && isInternalDocPath(path) ? path : s;
  }
  try {
    const u = new URL(`https://${s}`);
    // 省略协议时必须像一个域名，否则 "docs/abc" 会被当成主机名为 docs 的网址
    return u.hostname.includes(".") || u.hostname === "localhost" ? s : null;
  } catch {
    return null;
  }
}

export function isUrlValue(value: unknown): value is string {
  return normalizeUrlValue(value) !== null;
}

/** 网址字段的跳转地址：站内文档链接是站内路径，省略协议的域名补上 https:// */
export function urlHref(value: string): string | null {
  const s = normalizeUrlValue(value);
  if (s === null) return null;
  if (s.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(s)) return s;
  return `https://${s}`;
}

// ── 成员 ──

/** 筛选值里代表「当前登录用户」的占位符 */
export const ME_TOKEN = "@me";

/** 成员字段的存储值 → 成员 id 列表（单选是字符串，多选是数组，两种写法都接受） */
export function personIds(raw: unknown): string[] {
  if (typeof raw === "string") return raw ? [raw] : [];
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((x): x is string => typeof x === "string" && x !== ""))];
}

export function isMultiPerson(def: FieldDefinition): boolean {
  return def.type === "person" && def.person?.multiple === true;
}

// ── 关联 ──

/**
 * 一次关联修改之后这个单元格里应有的目标行：先移除再追加，保持原有顺序。
 * limit = "one" 时最多保留一条，新加入的替换原来的。
 */
export function resolveRelationChange(
  limit: "one" | "many" | undefined,
  current: readonly string[],
  change: { add?: readonly string[]; remove?: readonly string[] },
): { ids: string[]; added: string[]; removed: string[] } {
  const remove = new Set(change.remove ?? []);
  const add = [...new Set(change.add ?? [])];
  let ids = current.filter((id) => !remove.has(id));
  for (const id of add) if (!ids.includes(id)) ids.push(id);
  if (limit === "one") ids = add.length ? [add[add.length - 1]] : ids.slice(0, 1);
  const before = new Set(current);
  const after = new Set(ids);
  return { ids, added: ids.filter((id) => !before.has(id)), removed: current.filter((id) => !after.has(id)) };
}

// ── 字段值校验与规整 ──

export function validatePropertyValue(def: FieldDefinition, value: unknown): string | null {
  if (value === null || value === undefined) return null;
  // 自动编号由系统生成：写入时被忽略（见 normalizeRowValues），不算错误
  if (def.type === "autonumber") return null;
  if (!isStoredFieldType(def.type)) {
    return `字段「${def.name}」为只读或关联字段，不能直接写入属性值`;
  }
  switch (def.type) {
    case "text":
      if (typeof value !== "string") return `字段「${def.name}」必须为文本`;
      if (value.length > DATABASE_LIMITS.textValue) return `字段「${def.name}」文本超过 ${DATABASE_LIMITS.textValue} 字`;
      return null;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return `字段「${def.name}」必须为有效数字`;
      return null;
    case "checkbox":
      if (typeof value !== "boolean") return `字段「${def.name}」必须为布尔值`;
      return null;
    case "url":
      if (typeof value !== "string") return `字段「${def.name}」必须为网址`;
      if (value.trim() !== "" && !isUrlValue(value)) return `字段「${def.name}」网址格式无效`;
      return null;
    case "date":
      if (typeof value !== "string" || !isDateValue(value)) return `字段「${def.name}」日期格式无效（应为 YYYY-MM-DD）`;
      return null;
    case "select":
      if (typeof value !== "string") return `字段「${def.name}」选项值无效`;
      return null;
    case "multi_select":
      if (!Array.isArray(value) || value.some((x) => typeof x !== "string")) return `字段「${def.name}」必须为选项数组`;
      if (value.length > DATABASE_LIMITS.multiSelect) return `字段「${def.name}」最多选择 ${DATABASE_LIMITS.multiSelect} 项`;
      return null;
    case "person":
      if (isMultiPerson(def)) {
        if (typeof value === "string") return null;
        if (!Array.isArray(value) || value.some((x) => typeof x !== "string")) return `字段「${def.name}」必须为成员 ID 数组`;
        if (value.length > DATABASE_LIMITS.multiSelect) return `字段「${def.name}」最多选择 ${DATABASE_LIMITS.multiSelect} 位成员`;
        return null;
      }
      if (typeof value !== "string") return `字段「${def.name}」必须为成员 ID`;
      return null;
    default:
      return null;
  }
}

/**
 * 写库前规整一组字段值（已通过 validatePropertyValue）：自动编号的写入被丢弃，网址规范化，
 * 多选成员统一成去重后的数组。不认识的字段 id 原样保留。
 */
export function normalizeRowValues(
  properties: readonly FieldDefinition[],
  values: Record<string, PropertyValue | null | undefined>,
  opts: { origins?: readonly string[] } = {},
): Record<string, PropertyValue | null | undefined> {
  const byId = new Map(properties.map((p) => [p.id, p]));
  const out: Record<string, PropertyValue | null | undefined> = {};
  for (const [id, value] of Object.entries(values)) {
    const def = byId.get(id);
    if (def?.type === "autonumber") continue;
    if (def && !def.deletedAt && value !== null && value !== undefined) {
      if (def.type === "url" && typeof value === "string") {
        out[id] = value.trim() === "" ? null : (normalizeUrlValue(value, opts) ?? value);
        continue;
      }
      if (isMultiPerson(def)) {
        out[id] = personIds(value);
        continue;
      }
    }
    out[id] = value;
  }
  return out;
}

export function applyRowPatch(
  current: RowProperties,
  patch: Record<string, PropertyValue | null | undefined>,
): RowProperties {
  const next: RowProperties = { ...current };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined || v === "" || (Array.isArray(v) && v.length === 0)) {
      delete next[k];
    } else {
      next[k] = v;
    }
  }
  return next;
}

// ── 表结构校验 ──

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);

const LOCKED_CONFIG_KEYS = ["relation", "formula", "rollup", "lookup", "autonumber", "person", "deliverable"] as const;

/**
 * 系统字段保护锁：带 system 标记的字段不能删除、不能改类型，系统标记本身也不能增删改。
 * lock = "full" 时还不能改名、不能增删选项或更换选项 ID、不能改字段配置；
 * lock = "schema" 时可以改显示名与选项（列宽、显隐、顺序属于视图，不受限制）。
 */
export function checkSystemFieldLocks(previous: readonly FieldDefinition[], next: readonly FieldDefinition[]): string | null {
  const prevById = new Map(previous.map((p) => [p.id, p]));
  const nextById = new Map(next.map((p) => [p.id, p]));
  for (const prev of previous) {
    const cur = nextById.get(prev.id);
    if (!prev.system) {
      if (cur?.system) return `字段「${cur.name}」不能改成系统字段`;
      continue;
    }
    if (!cur || (!prev.deletedAt && cur.deletedAt)) return `系统字段「${prev.name}」不能删除`;
    if (!sameJson(prev.system, cur.system)) return `系统字段「${prev.name}」的系统标记不能修改`;
    if (cur.type !== prev.type) return `系统字段「${prev.name}」不能更改类型`;
    if (prev.system.lock !== "full") continue;
    if (typeof cur.name !== "string" || cur.name.trim() !== prev.name.trim()) return `系统字段「${prev.name}」不能重命名`;
    const prevOptionIds = (prev.options ?? []).map((o) => o.id);
    const curOptionIds = (cur.options ?? []).map((o) => o?.id);
    if (prevOptionIds.length !== curOptionIds.length || prevOptionIds.some((id) => !curOptionIds.includes(id))) {
      return `系统字段「${prev.name}」不能增删选项或更换选项 ID`;
    }
    for (const key of LOCKED_CONFIG_KEYS) {
      if (!sameJson(prev[key], cur[key])) return `系统字段「${prev.name}」的配置不能修改`;
    }
  }
  for (const p of next) {
    if (p.system && !prevById.has(p.id)) return `不能新增系统字段「${p.name}」`;
  }
  return null;
}

function validateFieldConfig(p: FieldDefinition): string | null {
  if (p.system !== undefined) {
    const s = p.system as Partial<NonNullable<FieldDefinition["system"]>> | null;
    if (!s || typeof s.key !== "string" || !s.key || (s.lock !== "full" && s.lock !== "schema")) {
      return `字段「${p.name}」的系统标记无效`;
    }
  }
  if (p.person !== undefined) {
    const cfg = p.person as Partial<NonNullable<FieldDefinition["person"]>> | null;
    if (!cfg || typeof cfg !== "object") return `成员字段「${p.name}」配置无效`;
    if (cfg.multiple !== undefined && typeof cfg.multiple !== "boolean") return `成员字段「${p.name}」配置无效`;
    if (cfg.scope !== undefined && cfg.scope !== "space" && cfg.scope !== "org") return `成员字段「${p.name}」配置无效`;
  }
  if (p.relation?.limit !== undefined && p.relation.limit !== "one" && p.relation.limit !== "many") {
    return `关联字段「${p.name}」的数量上限无效`;
  }
  if (p.deletedAt) return null;
  if (p.type === "formula") {
    if (!p.formula || typeof p.formula.expression !== "string") return `公式字段「${p.name}」缺少表达式`;
    if (!(COMPUTED_RESULT_TYPES as readonly string[]).includes(p.formula.resultType)) {
      return `公式字段「${p.name}」返回类型无效`;
    }
    const synErr = validateFormulaSyntax(p.formula.expression);
    if (synErr) return `公式字段「${p.name}」语法错误：${synErr}`;
  }
  if (p.type === "rollup") {
    if (!p.rollup) return `汇总字段「${p.name}」缺少配置`;
    if (!(ROLLUP_FUNCTIONS as readonly string[]).includes(p.rollup.fn)) {
      return `汇总字段「${p.name}」汇总函数无效`;
    }
    if (!(COMPUTED_RESULT_TYPES as readonly string[]).includes(p.rollup.resultType)) {
      return `汇总字段「${p.name}」返回类型无效`;
    }
  }
  if (p.type === "lookup") {
    const cfg = p.lookup as Partial<NonNullable<FieldDefinition["lookup"]>> | undefined;
    if (!cfg || typeof cfg.relationPropertyId !== "string" || !cfg.relationPropertyId || typeof cfg.targetPropertyId !== "string" || !cfg.targetPropertyId) {
      return `查找引用字段「${p.name}」缺少配置`;
    }
  }
  if (p.type === "autonumber" && p.autonumber !== undefined) {
    const cfg = p.autonumber as Partial<NonNullable<FieldDefinition["autonumber"]>> | null;
    if (!cfg || typeof cfg !== "object") return `自动编号字段「${p.name}」配置无效`;
    if (cfg.prefix !== undefined && (typeof cfg.prefix !== "string" || cfg.prefix.length > 24 || /[\u0000-\u001f]/.test(cfg.prefix))) {
      return `自动编号字段「${p.name}」前缀无效或超过 24 个字符`;
    }
    if (cfg.width !== undefined && (!Number.isInteger(cfg.width) || cfg.width < 0 || cfg.width > 12)) {
      return `自动编号字段「${p.name}」补零位数应为 0–12`;
    }
    if (cfg.scope !== undefined) {
      const sc = cfg.scope as Partial<NonNullable<NonNullable<FieldDefinition["autonumber"]>["scope"]>> | null;
      if (!sc || typeof sc.relationPropertyId !== "string" || !sc.relationPropertyId || typeof sc.prefixField !== "string" || !sc.prefixField || typeof sc.emptyPrefix !== "string" || sc.emptyPrefix.length > 24) {
        return `自动编号字段「${p.name}」的分段配置无效`;
      }
    }
  }
  return null;
}

export interface SchemaValidationOptions {
  /** 允许的字段类型，缺省为云文档多维表格支持的类型（DOC_FIELD_TYPES） */
  fieldTypes?: readonly string[];
  /** 允许的视图类型，缺省为云文档多维表格的四种视图 */
  viewTypes?: readonly string[];
  /** 跳过系统字段保护锁（应用模板升级等由系统发起的结构变更） */
  allowSystemChanges?: boolean;
}

/** Validate local database schema (does not perform cross-DB rollup cycle checks; server handles cross-DB) */
export function validateDatabaseSchema(
  properties: unknown,
  views: unknown,
  previousProperties?: readonly FieldDefinition[],
  opts: SchemaValidationOptions = {},
): string | null {
  if (!Array.isArray(properties) || properties.length === 0) return "字段列表不能为空";
  if (properties.length > DATABASE_LIMITS.properties) return `字段数量不能超过 ${DATABASE_LIMITS.properties} 个`;
  if (!Array.isArray(views) || views.length === 0) return "至少需要保留一个视图";
  if (views.length > DATABASE_LIMITS.views) return `视图数量不能超过 ${DATABASE_LIMITS.views} 个`;

  const fieldTypes = opts.fieldTypes ?? DOC_FIELD_TYPES;
  const viewTypes = opts.viewTypes ?? DATABASE_VIEW_TYPES;
  const propIds = new Set<string>();
  let titleCount = 0;

  for (const raw of properties) {
    if (!raw || typeof raw !== "object") return "字段定义格式无效";
    const p = raw as FieldDefinition;
    if (typeof p.id !== "string" || !p.id.trim()) return "字段 ID 无效";
    if (propIds.has(p.id)) return `存在重复的字段 ID：${p.id}`;
    propIds.add(p.id);
    if (typeof p.name !== "string" || !p.name.trim() || p.name.length > DATABASE_LIMITS.name) {
      return `字段名称不能为空且不超过 ${DATABASE_LIMITS.name} 字符`;
    }
    if (!fieldTypes.includes(p.type)) return `不支持的字段类型：${String(p.type)}`;
    if (p.type === "title") {
      if (p.deletedAt) return "标题字段不能删除";
      titleCount++;
    }
    if (p.options !== undefined) {
      if (!Array.isArray(p.options) || p.options.length > DATABASE_LIMITS.options) {
        return `字段「${p.name}」选项数量无效或超过 ${DATABASE_LIMITS.options}`;
      }
      const optIds = new Set<string>();
      for (const o of p.options) {
        if (!o || typeof o.id !== "string" || !o.id || optIds.has(o.id)) return `字段「${p.name}」选项 ID 无效或重复`;
        optIds.add(o.id);
        if (typeof o.name !== "string" || !o.name.trim() || o.name.length > DATABASE_LIMITS.name) {
          return `字段「${p.name}」存在空选项名`;
        }
        if (!(OPTION_COLORS as readonly string[]).includes(o.color)) return `字段「${p.name}」选项颜色无效`;
      }
    }
    const configErr = validateFieldConfig(p);
    if (configErr) return configErr;
  }

  if (titleCount !== 1) return "多维表格必须有且仅有一个标题字段";

  const propsForLookup = properties as FieldDefinition[];
  for (const p of propsForLookup) {
    if (p.deletedAt || p.type !== "lookup" || !p.lookup) continue;
    const rel = propsForLookup.find((x) => x.id === p.lookup!.relationPropertyId && !x.deletedAt);
    if (!rel || rel.type !== "relation") return `查找引用字段「${p.name}」引用的关联字段不存在`;
  }

  // Soft-delete enforcement: never hard-remove existing fields or change title field identity
  if (previousProperties) {
    const prevTitle = previousProperties.find((p) => p.type === "title");
    const nextTitle = (properties as FieldDefinition[]).find((p) => p.type === "title");
    if (prevTitle && nextTitle && prevTitle.id !== nextTitle.id) {
      return "不能更改标题字段的身份";
    }
    if (!opts.allowSystemChanges) {
      const lockErr = checkSystemFieldLocks(previousProperties, properties as FieldDefinition[]);
      if (lockErr) return lockErr;
    }
    for (const prev of previousProperties) {
      if (!propIds.has(prev.id)) {
        return `字段「${prev.name}」不允许硬删除，请使用软删除`;
      }
    }
  }

  // Local formula cycle check
  const propsTyped = properties as FieldDefinition[];
  const byId = new Map(propsTyped.map((p) => [p.id, p]));
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const checkCycle = (id: string, stack: string[]): string | null => {
    if (visited.has(id)) return null;
    if (visiting.has(id)) {
      const path = [...stack.slice(stack.indexOf(id)), id].map((k) => byId.get(k)?.name ?? k).join(" → ");
      return `公式存在循环依赖：${path}`;
    }
    const def = byId.get(id);
    if (!def || def.deletedAt || def.type !== "formula" || !def.formula) {
      visited.add(id);
      return null;
    }
    if (stack.length >= DATABASE_LIMITS.formulaDepth) {
      return `公式依赖深度超过上限（${DATABASE_LIMITS.formulaDepth} 层）`;
    }
    visiting.add(id);
    for (const dep of extractFormulaDependencies(def.formula.expression)) {
      if (byId.has(dep)) {
        const err = checkCycle(dep, [...stack, id]);
        if (err) return err;
      }
    }
    visiting.delete(id);
    visited.add(id);
    return null;
  };
  for (const p of propsTyped) {
    if (p.type === "formula" && !p.deletedAt) {
      const err = checkCycle(p.id, []);
      if (err) return err;
    }
  }

  const viewIds = new Set<string>();
  for (const raw of views) {
    if (!raw || typeof raw !== "object") return "视图定义格式无效";
    const v = raw as DatabaseView;
    if (typeof v.id !== "string" || !v.id.trim() || viewIds.has(v.id)) return "视图 ID 无效或重复";
    viewIds.add(v.id);
    if (typeof v.name !== "string" || !v.name.trim() || v.name.length > DATABASE_LIMITS.name) {
      return `视图名称不能为空且不超过 ${DATABASE_LIMITS.name} 字符`;
    }
    if (!viewTypes.includes(v.type)) return `不支持的视图类型：${String(v.type)}`;
    if (!Array.isArray(v.filters) || !Array.isArray(v.sorts)) return "视图筛选或排序格式无效";
    if (flatFilters(v.filters).length > DATABASE_LIMITS.conditions) {
      return `单个视图的筛选条件不能超过 ${DATABASE_LIMITS.conditions} 个`;
    }
    for (const f of flatFilters(v.filters)) {
      if (!(FILTER_OPERATORS as readonly string[]).includes(f.operator)) return `不支持的筛选操作符：${String(f.operator)}`;
    }
  }

  return null;
}

// ── 单元格取值 ──

function lookupText(cell: LookupCell, value: string | number | boolean): string {
  if (typeof value === "boolean") return value ? "是" : "否";
  if (cell.type === "date") return displayDateCell(value) || String(value);
  return String(value);
}

/** 查找引用单元格的显示文本（每个值一项） */
export function lookupTexts(cell: LookupCell | undefined): string[] {
  return cell ? cell.values.map((v) => lookupText(cell, v)) : [];
}

/** Extract typed runtime value for a cell (returns undefined if value does not match current field type) */
export function cellValue(row: DatabaseRow, def: FieldDefinition): PropertyValue | undefined {
  switch (def.type) {
    case "title":
      return row.title;
    case "created_time":
      return row.createdAt;
    case "updated_time":
      return row.updatedAt;
    case "formula":
    case "rollup":
      return row.computed?.[def.id];
    case "lookup": {
      const cell = row.lookups?.[def.id];
      if (!cell || cell.values.length === 0) return undefined;
      return cell.values.length === 1 ? cell.values[0] : lookupTexts(cell);
    }
    case "relation": {
      const cell = row.relations?.[def.id];
      return cell && cell.items.length > 0 ? cell.items.map((x) => x.id) : undefined;
    }
    default: {
      const raw = row.properties[def.id];
      if (raw === undefined || raw === null) return undefined;
      switch (def.type) {
        case "text":
        case "url":
        case "autonumber":
        case "created_by":
          return typeof raw === "string" && raw !== "" ? raw : undefined;
        case "person": {
          const ids = personIds(raw);
          if (ids.length === 0) return undefined;
          return isMultiPerson(def) ? ids : ids[0];
        }
        case "number":
          return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
        case "checkbox":
          return typeof raw === "boolean" ? raw : false;
        case "date":
          return typeof raw === "string" && isDateValue(raw) ? raw : undefined;
        case "select": {
          if (typeof raw !== "string") return undefined;
          const valid = def.options?.some((o) => o.id === raw);
          return valid ? raw : undefined;
        }
        case "multi_select": {
          if (!Array.isArray(raw)) return undefined;
          const validSet = new Set((def.options ?? []).map((o) => o.id));
          const filtered = raw.filter((id) => typeof id === "string" && validSet.has(id));
          return filtered.length ? filtered : undefined;
        }
        default:
          return undefined;
      }
    }
  }
}

export function cellText(
  row: DatabaseRow,
  def: FieldDefinition,
  membersById?: ReadonlyMap<string, PersonOption>,
): string {
  if (def.type === "relation") {
    const cell = row.relations?.[def.id];
    if (!cell || cell.items.length === 0) return "";
    return cell.items.map((x) => x.title || "无标题").join(", ");
  }
  if (def.type === "lookup") return lookupTexts(row.lookups?.[def.id]).join(", ");
  const v = cellValue(row, def);
  if (v === undefined) return "";
  switch (def.type) {
    case "select": {
      return def.options?.find((o) => o.id === v)?.name ?? "";
    }
    case "multi_select": {
      const names = (v as string[])
        .map((id) => def.options?.find((o) => o.id === id)?.name)
        .filter((s): s is string => !!s);
      return names.join(", ");
    }
    case "person":
    case "created_by": {
      return personIds(v)
        .map((id) => membersById?.get(id)?.name ?? id)
        .join(", ");
    }
    case "checkbox":
      return v ? "是" : "否";
    case "date":
      return displayDateCell(v);
    case "created_time":
    case "updated_time":
      return localDay(new Date(String(v)));
    case "formula":
    case "rollup": {
      const eff = effectiveFieldType(def);
      if (eff === "checkbox") return v ? "是" : "否";
      if (eff === "date") return displayDateCell(v);
      return String(v);
    }
    default:
      return String(v);
  }
}

// ── 检索文本 ──

/** 行属性里参与全文检索的文本：文本、网址、自动编号、选项名称与成员姓名 */
export function rowSearchText(
  properties: readonly FieldDefinition[],
  values: RowProperties,
  membersById?: ReadonlyMap<string, PersonOption>,
): string {
  const parts: string[] = [];
  for (const def of activeProperties(properties)) {
    const raw = values[def.id];
    if (raw === undefined || raw === null) continue;
    if (def.type === "text" || def.type === "url" || def.type === "autonumber") {
      if (typeof raw === "string" && raw.trim()) parts.push(raw.trim());
    } else if (def.type === "select" && typeof raw === "string") {
      const opt = def.options?.find((o) => o.id === raw);
      if (opt) parts.push(opt.name);
    } else if (def.type === "multi_select" && Array.isArray(raw)) {
      for (const id of raw) {
        const opt = def.options?.find((o) => o.id === id);
        if (opt) parts.push(opt.name);
      }
    } else if (def.type === "person") {
      for (const id of personIds(raw)) {
        const m = membersById?.get(id);
        if (m) parts.push(m.name);
      }
    }
  }
  return parts.join(" ");
}

const SEARCH_TEXT_TYPES: readonly FieldType[] = ["text", "url", "autonumber", "select", "multi_select", "person"];

function searchSignature(def: FieldDefinition | undefined): string | null {
  if (!def || def.deletedAt || !SEARCH_TEXT_TYPES.includes(def.type)) return null;
  return def.type;
}

/**
 * 表结构从 previous 改成 next 之后，哪些字段在行检索文本里的内容可能变了：
 * 字段被删除 / 恢复 / 改类型，或者已有选项被改名、移除。只改字段名、新增选项、调整视图都不算。
 */
export function searchTextAffectedFieldIds(
  previous: readonly FieldDefinition[],
  next: readonly FieldDefinition[],
): Set<string> {
  const affected = new Set<string>();
  const nextById = new Map(next.map((p) => [p.id, p]));
  for (const prev of previous) {
    const cur = nextById.get(prev.id);
    const before = searchSignature(prev);
    const after = searchSignature(cur);
    if (before === null && after === null) continue;
    if (before !== after) {
      affected.add(prev.id);
      continue;
    }
    if (prev.type === "select" || prev.type === "multi_select") {
      const names = new Map((cur?.options ?? []).map((o) => [o.id, o.name]));
      if ((prev.options ?? []).some((o) => names.get(o.id) !== o.name)) affected.add(prev.id);
    }
  }
  return affected;
}
