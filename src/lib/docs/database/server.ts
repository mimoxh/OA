import "server-only";
import { db, type DbClient } from "@/lib/db";
import { getDocAccess, getSpaceAccess, visibleSpaceWhere, type DocUser } from "@/lib/docs/access";
import { extractText, parseContent } from "@/lib/docs/content";
import { getMentionableUsers } from "@/lib/docs/queries";
import { autonumberPrefix, parseAutonumber } from "@/lib/base/core/autonumber";
import type { FieldDefinition } from "@/lib/base/core/types";
import { dateCellRange, localDay } from "./date-cells";
import {
  applyRowPatch,
  cellText,
  cellValue,
  defaultDatabaseSchema,
  effectiveFieldType,
  lookupTexts,
  makeId,
  normalizeRowValues,
  personIds,
  resolveRelationChange,
  rowSearchText,
  searchTextAffectedFieldIds,
  validateDatabaseSchema,
  validatePropertyValue,
} from "./engine";
import { coerceComputedResult, evaluateFormula, extractFormulaDependencies, type FormulaValue } from "./formula";
import { diffDatabaseSchemas, planSchemaRestore } from "./history";
import {
  DATABASE_LIMITS,
  type DatabasePayload,
  type DatabaseRow,
  type DatabaseView,
  type LookupCell,
  type PersonOption,
  type PropertyDefinition,
  type PropertyValue,
  type RelationCell,
  type RollupFunction,
  type RowProperties,
  type SchemaHistoryDetail,
  type SchemaHistorySummary,
  type TargetDatabaseSummary,
} from "./types";
import { assignAutonumbers, insertRows, mergeRowText, NEW_ROW_CONTENT, requireDatabase, trashRows, updateRow } from "./rows";
import { DatabaseError, parseRowPropsJson, parseSchemaJson } from "./schema-json";

export { DatabaseError, parseRowPropsJson, parseSchemaJson };

/** 访问校验与结构解析：与 AI 动作网关共用 ./rows 的同一实现 */
const requireDatabaseAccess = (user: DocUser, databaseId: string, needWrite: boolean) => requireDatabase(db, user, databaseId, needWrite);

/** 分段自动编号取第一行关联行上的前缀值；没有关联行或字段为空时返回 null（由核心配置回退 emptyPrefix） */
async function relationScopePrefix(
  client: DbClient,
  databaseId: string,
  properties: readonly FieldDefinition[],
  rowId: string,
  field: FieldDefinition,
): Promise<string | null> {
  const scope = field.autonumber?.scope;
  if (!scope) return null;
  const rel = properties.find((p) => p.id === scope.relationPropertyId && !p.deletedAt);
  if (rel?.type !== "relation" || !rel.relation) return null;
  const link = rel.relation.owner
    ? await client.databaseRowLink.findFirst({
        where: { sourceDatabaseId: databaseId, propertyId: rel.id, sourceRowId: rowId },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      })
    : await client.databaseRowLink.findFirst({
        where: { targetDatabaseId: databaseId, propertyId: rel.relation.pairedPropertyId, targetRowId: rowId },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      });
  const targetRowId = rel.relation.owner ? link?.targetRowId : link?.sourceRowId;
  if (!targetRowId) return null;
  const targetDbId = rel.relation.databaseId;
  const [targetRow, targetSchema] = await Promise.all([
    client.document.findFirst({
      where: { id: targetRowId, parentId: targetDbId, kind: "row", deletedAt: null },
      select: { title: true, properties: true },
    }),
    client.databaseSchema.findUnique({ where: { documentId: targetDbId }, select: { properties: true, views: true } }),
  ]);
  if (!targetRow || !targetSchema) return null;
  const targetProps = parseSchemaJson(targetSchema.properties, targetSchema.views).properties as unknown as FieldDefinition[];
  const titleField = targetProps.find((p) => p.type === "title" && !p.deletedAt);
  if (scope.prefixField === "title" || scope.prefixField === titleField?.id) return targetRow.title.trim() || null;
  const targetDef = targetProps.find((p) => p.id === scope.prefixField && !p.deletedAt);
  if (!targetDef) return null;
  const raw = parseRowPropsJson(targetRow.properties)[targetDef.id];
  if ((targetDef.type === "text" || targetDef.type === "url" || targetDef.type === "autonumber") && typeof raw === "string") {
    return raw.trim() || null;
  }
  if (targetDef.type === "select" && typeof raw === "string") {
    return targetDef.options?.find((o) => o.id === raw)?.name.trim() || null;
  }
  return null;
}

/**
 * Cross-database dependency graph checker for formulas & rollups.
 * Enforces acyclic dependencies and max depth <= DATABASE_LIMITS.formulaDepth (10).
 */
async function checkCrossDbComputedDependencies(
  databaseId: string,
  databaseTitle: string,
  candidateProperties: readonly FieldDefinition[],
): Promise<void> {
  const schemaCache = new Map<string, { title: string; properties: FieldDefinition[] }>();
  schemaCache.set(databaseId, { title: databaseTitle || "当前表格", properties: [...candidateProperties] });

  const loadSchema = async (dbId: string) => {
    const cached = schemaCache.get(dbId);
    if (cached) return cached;
    const row = await db.document.findFirst({
      where: { id: dbId, kind: "database", deletedAt: null },
      select: { title: true, databaseSchema: { select: { properties: true, views: true } } },
    });
    if (!row?.databaseSchema) return null;
    const parsed = parseSchemaJson(row.databaseSchema.properties, row.databaseSchema.views);
    const entry = { title: row.title || "未命名表格", properties: parsed.properties as unknown as FieldDefinition[] };
    schemaCache.set(dbId, entry);
    return entry;
  };

  type NodeKey = string; // `${dbId}:${propId}`
  const visited = new Set<NodeKey>();
  const visiting = new Set<NodeKey>();

  const dfs = async (
    curDbId: string,
    propId: string,
    stack: { key: NodeKey; label: string }[],
  ): Promise<void> => {
    const key: NodeKey = `${curDbId}:${propId}`;
    const schema = await loadSchema(curDbId);
    if (!schema) return;
    const def = schema.properties.find((p) => p.id === propId);
    if (!def || def.deletedAt) return;
    const label = `${schema.title}.${def.name}`;

    if (visiting.has(key)) {
      const idx = stack.findIndex((s) => s.key === key);
      const path = [...stack.slice(Math.max(0, idx)).map((s) => s.label), label];
      throw new DatabaseError(
        422,
        `计算字段存在循环依赖：${path.join(" → ")}`,
        "DATABASE_FORMULA_CYCLE",
        { path },
      );
    }
    if (stack.length >= DATABASE_LIMITS.formulaDepth) {
      const path = [...stack.map((s) => s.label), label];
      throw new DatabaseError(
        422,
        `公式/汇总依赖链深度超过上限（${DATABASE_LIMITS.formulaDepth} 层）`,
        "DATABASE_FORMULA_DEPTH",
        { path },
      );
    }
    if (visited.has(key)) return;

    visiting.add(key);
    const nextStack = [...stack, { key, label }];

    if (def.type === "formula" && def.formula) {
      const deps = extractFormulaDependencies(def.formula.expression);
      for (const dep of deps) {
        const depDef = schema.properties.find((p) => p.id === dep || p.name === dep);
        if (depDef) await dfs(curDbId, depDef.id, nextStack);
      }
    } else if ((def.type === "rollup" && def.rollup) || (def.type === "lookup" && def.lookup)) {
      const cfg = def.type === "rollup" ? def.rollup! : def.lookup!;
      const rel = schema.properties.find((p) => p.id === cfg.relationPropertyId && !p.deletedAt);
      if (rel?.type === "relation" && rel.relation?.databaseId) {
        await dfs(rel.relation.databaseId, cfg.targetPropertyId, nextStack);
      }
    }

    visiting.delete(key);
    visited.add(key);
  };

  for (const p of candidateProperties) {
    if (!p.deletedAt && (p.type === "formula" || p.type === "rollup" || p.type === "lookup")) {
      await dfs(databaseId, p.id, []);
    }
  }
}

interface LoadedDbBundle {
  id: string;
  title: string;
  icon: string | null;
  properties: FieldDefinition[];
  views: DatabaseView[];
  rows: DatabaseRow[];
  rowsById: Map<string, DatabaseRow>;
  membersById: Map<string, PersonOption>;
  /** relationPropertyId -> rowId -> linked target row IDs */
  linksByProp: Map<string, Map<string, string[]>>;
  fullRows: boolean;
}

function evalRollup(
  fn: RollupFunction,
  targetDef: FieldDefinition | undefined,
  linkedRows: DatabaseRow[],
  targetMembersById: ReadonlyMap<string, PersonOption>,
): FormulaValue {
  if (fn === "count") return linkedRows.length;
  if (!targetDef) return null;

  const eff = effectiveFieldType(targetDef);
  const rawVals = linkedRows
    .map((r) => cellValue(r, targetDef))
    .filter((v): v is PropertyValue => {
      if (v === undefined || v === "") return false;
      if (Array.isArray(v)) return v.length > 0;
      return true;
    });

  if (fn === "count_values") return rawVals.length;

  if (eff === "number") {
    const nums = rawVals.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
    if (nums.length === 0) return null;
    if (fn === "sum") return nums.reduce((a, b) => a + b, 0);
    if (fn === "avg") return nums.reduce((a, b) => a + b, 0) / nums.length;
    if (fn === "min") return Math.min(...nums);
    if (fn === "max") return Math.max(...nums);
  }

  if (eff === "date" || eff === "created_time" || eff === "updated_time") {
    const days = rawVals
      .map((v) =>
        eff === "created_time" || eff === "updated_time"
          ? localDay(new Date(String(v)))
          : (dateCellRange(v)?.start ?? null),
      )
      .filter((d): d is string => !!d)
      .sort();
    if (days.length === 0) return null;
    if (fn === "min") return days[0];
    if (fn === "max") return days[days.length - 1];
  }

  const texts = linkedRows
    .map((r) => cellText(r, targetDef, targetMembersById))
    .filter((s) => s !== "")
    .sort((a, b) => a.localeCompare(b, "zh-CN"));
  if (texts.length === 0) return null;
  if (fn === "min") return texts[0];
  if (fn === "max") return texts[texts.length - 1];
  return null;
}

type RawRowRecord = {
  id: string;
  title: string;
  icon: string | null;
  cover: string | null;
  sortOrder: number;
  properties: string;
  createdAt: Date;
  updatedAt: Date;
};

const ROW_SELECT = {
  id: true,
  title: true,
  icon: true,
  cover: true,
  sortOrder: true,
  properties: true,
  createdAt: true,
  updatedAt: true,
} as const;

function toDatabaseRow(r: RawRowRecord): DatabaseRow {
  return {
    id: r.id,
    title: r.title,
    icon: r.icon,
    cover: r.cover,
    sortOrder: r.sortOrder,
    properties: parseRowPropsJson(r.properties),
    createdAt: r.createdAt.toISOString(),
    updatedAt: r.updatedAt.toISOString(),
    relations: {},
    computed: {},
    lookups: {},
  };
}

const chunksOf = <T,>(items: readonly T[], size: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

/** 表结构 / 成员 / 行 / 关联的分层加载器；全量载荷与单行返回共用，保证计算结果一致 */
function createBundleLoader(user: DocUser, rootDbId: string, rootMeta: Awaited<ReturnType<typeof requireDatabase>>, rootMembers: PersonOption[]) {
  const bundles = new Map<string, LoadedDbBundle>();
  const deniedDbs = new Set<string>();
  const loadedRowPairs = new Set<string>();

  const loadShell = async (dbId: string): Promise<LoadedDbBundle | null> => {
    if (bundles.has(dbId)) return bundles.get(dbId)!;
    if (deniedDbs.has(dbId)) return null;

    let docInfo = rootMeta.doc;
    let properties: FieldDefinition[];
    let views: DatabaseView[];
    let members: PersonOption[];

    if (dbId === rootDbId) {
      properties = rootMeta.properties as unknown as FieldDefinition[];
      views = rootMeta.views;
      members = rootMembers;
    } else {
      const r = await getDocAccess(user, dbId);
      if (!r || !r.access.canView || r.doc.deletedAt || r.doc.kind !== "database") {
        deniedDbs.add(dbId);
        return null;
      }
      const sr = await db.databaseSchema.findUnique({ where: { documentId: dbId } });
      if (!sr) {
        deniedDbs.add(dbId);
        return null;
      }
      docInfo = r.doc;
      const parsed = parseSchemaJson(sr.properties, sr.views);
      properties = parsed.properties as unknown as FieldDefinition[];
      views = parsed.views;
      members = await getMentionableUsers(r.doc.space);
    }

    const bundle: LoadedDbBundle = {
      id: dbId,
      title: docInfo.title,
      icon: docInfo.icon,
      properties,
      views,
      rows: [],
      rowsById: new Map(),
      membersById: new Map(members.map((m) => [m.id, m])),
      linksByProp: new Map(),
      fullRows: false,
    };
    bundles.set(dbId, bundle);
    return bundle;
  };

  const addRows = (bundle: LoadedDbBundle, rawRows: readonly RawRowRecord[]) => {
    for (const raw of rawRows) {
      if (bundle.rowsById.has(raw.id)) continue;
      const row = toDatabaseRow(raw);
      bundle.rows.push(row);
      bundle.rowsById.set(row.id, row);
      loadedRowPairs.add(`${bundle.id}:${row.id}`);
    }
  };

  const loadFullRows = async (bundle: LoadedDbBundle) => {
    if (bundle.fullRows) return;
    const rawRows = await db.document.findMany({
      where: { parentId: bundle.id, kind: "row", deletedAt: null },
      orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
      select: ROW_SELECT,
    });
    addRows(bundle, rawRows);
    bundle.fullRows = true;
    await loadLinks(bundle);
  };

  const loadRowsByIds = async (bundle: LoadedDbBundle, rowIds: readonly string[]) => {
    const missing = [...new Set(rowIds)].filter((id) => !loadedRowPairs.has(`${bundle.id}:${id}`));
    for (const chunk of chunksOf(missing, 500)) {
      const rawRows = await db.document.findMany({
        where: { parentId: bundle.id, kind: "row", deletedAt: null, id: { in: chunk } },
        orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
        select: ROW_SELECT,
      });
      addRows(bundle, rawRows);
    }
    // 找不到的行也记入已尝试，避免环状关联在深度循环里重复查同一批 id
    for (const id of missing) loadedRowPairs.add(`${bundle.id}:${id}`);
    const present = rowIds.filter((id) => bundle.rowsById.has(id));
    if (present.length) await loadLinks(bundle, present);
  };

  const loadLinks = async (bundle: LoadedDbBundle, rowIds?: readonly string[]) => {
    const activeRelations = bundle.properties.filter((p) => !p.deletedAt && p.type === "relation" && p.relation);
    if (!activeRelations.length || !bundle.rowsById.size) return;
    const ownerPropIds = activeRelations.filter((p) => p.relation!.owner).map((p) => p.id);
    const inversePairedIds = activeRelations.filter((p) => !p.relation!.owner).map((p) => p.relation!.pairedPropertyId);
    const rowFilter = rowIds ? { in: [...rowIds] } : undefined;
    const [outLinks, inLinks] = await Promise.all([
      ownerPropIds.length
        ? db.databaseRowLink.findMany({
            where: { sourceDatabaseId: bundle.id, propertyId: { in: ownerPropIds }, ...(rowFilter ? { sourceRowId: rowFilter } : {}) },
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
          })
        : [],
      inversePairedIds.length
        ? db.databaseRowLink.findMany({
            where: { targetDatabaseId: bundle.id, propertyId: { in: inversePairedIds }, ...(rowFilter ? { targetRowId: rowFilter } : {}) },
            orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
          })
        : [],
    ]);

    for (const rel of activeRelations) {
      const cfg = rel.relation!;
      const map = bundle.linksByProp.get(rel.id) ?? new Map<string, string[]>();
      if (cfg.owner) {
        for (const l of outLinks) {
          if (l.propertyId !== rel.id || !bundle.rowsById.has(l.sourceRowId)) continue;
          const arr = map.get(l.sourceRowId) ?? [];
          if (!arr.includes(l.targetRowId)) arr.push(l.targetRowId);
          map.set(l.sourceRowId, arr);
        }
      } else {
        for (const l of inLinks) {
          if (l.propertyId !== cfg.pairedPropertyId || !bundle.rowsById.has(l.targetRowId)) continue;
          const arr = map.get(l.targetRowId) ?? [];
          if (!arr.includes(l.sourceRowId)) arr.push(l.sourceRowId);
          map.set(l.targetRowId, arr);
        }
      }
      bundle.linksByProp.set(rel.id, map);
    }
  };

  return {
    bundles,
    deniedDbs,
    loadShell,
    loadFullRows,
    loadRowsByIds,
    isLoaded: (dbId: string, rowId: string) => loadedRowPairs.has(`${dbId}:${rowId}`),
  };
}

function relationUsedByComputed(bundle: LoadedDbBundle, rel: FieldDefinition): boolean {
  for (const p of bundle.properties) {
    if (p.deletedAt) continue;
    if ((p.type === "rollup" && p.rollup?.relationPropertyId === rel.id) || (p.type === "lookup" && p.lookup?.relationPropertyId === rel.id)) return true;
    if (p.type === "formula" && p.formula) {
      const deps = extractFormulaDependencies(p.formula.expression);
      if (deps.includes(rel.id) || deps.includes(rel.name)) return true;
    }
  }
  return false;
}

/** 其他已加载表的汇总 / 查找是否把这个关联字段本身当作目标字段（此时也要继续取它链接的行） */
function relationTargetedByComputed(bundles: ReadonlyMap<string, LoadedDbBundle>, targetDbId: string, rel: FieldDefinition): boolean {
  for (const bundle of bundles.values()) {
    for (const p of bundle.properties) {
      if (p.deletedAt || (p.type !== "rollup" && p.type !== "lookup")) continue;
      const cfg = p.type === "rollup" ? p.rollup : p.lookup;
      if (cfg?.targetPropertyId !== rel.id) continue;
      const through = bundle.properties.find((x) => x.id === cfg.relationPropertyId && !x.deletedAt);
      if (through?.type === "relation" && through.relation?.databaseId === targetDbId) return true;
    }
  }
  return false;
}

/** 关联单元格填充 + 公式 / 汇总 / 查找引用求值：全量与单行加载共用同一实现 */
function computeBundles(rootDbId: string, bundles: ReadonlyMap<string, LoadedDbBundle>, includeRows: boolean) {
  for (const bundle of bundles.values()) {
    for (const rel of bundle.properties) {
      if (rel.deletedAt || rel.type !== "relation" || !rel.relation) continue;
      const targetBundle = bundles.get(rel.relation.databaseId);
      const map = bundle.linksByProp.get(rel.id);
      if (!map) continue;
      for (const row of bundle.rows) {
        const ids = map.get(row.id) ?? [];
        const items: { id: string; title: string; icon: string | null }[] = [];
        for (const tid of ids) {
          const targetRow = targetBundle?.rowsById.get(tid);
          if (targetRow) items.push({ id: targetRow.id, title: targetRow.title, icon: targetRow.icon });
        }
        row.relations![rel.id] = { items, total: items.length } satisfies RelationCell;
      }
    }
  }

  const computedCache = new Map<string, string | number | boolean | undefined>();
  const lookupCache = new Map<string, LookupCell | undefined>();
  const activeEval = new Set<string>();
  const activeLookup = new Set<string>();
  const now = new Date();

  const pushScalar = (out: (string | number | boolean)[], value: unknown) => {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return;
    if (typeof value === "string" && value === "") return;
    if (typeof value === "number" && !Number.isFinite(value)) return;
    out.push(value);
  };

  function lookupTargetValues(dbId: string, row: DatabaseRow, def: FieldDefinition, bundle: LoadedDbBundle): { type: string; values: (string | number | boolean)[] } {
    const values: (string | number | boolean)[] = [];
    let type: string = effectiveFieldType(def);
    const raw = row.properties[def.id];
    switch (def.type) {
      case "title":
        pushScalar(values, row.title);
        break;
      case "text":
      case "url":
      case "autonumber":
      case "created_by":
        pushScalar(values, raw);
        break;
      case "number":
      case "checkbox":
        pushScalar(values, raw);
        break;
      case "date":
        pushScalar(values, raw);
        break;
      case "created_time":
        pushScalar(values, row.createdAt);
        break;
      case "updated_time":
        pushScalar(values, row.updatedAt);
        break;
      case "select": {
        const opt = def.options?.find((o) => o.id === raw);
        pushScalar(values, opt?.name);
        break;
      }
      case "multi_select": {
        if (Array.isArray(raw)) {
          for (const id of raw) pushScalar(values, def.options?.find((o) => o.id === id)?.name);
        }
        break;
      }
      case "person": {
        for (const id of personIds(raw)) pushScalar(values, bundle.membersById.get(id)?.name);
        break;
      }
      case "relation": {
        for (const item of row.relations?.[def.id]?.items ?? []) pushScalar(values, item.title || "无标题");
        break;
      }
      case "formula":
      case "rollup": {
        pushScalar(values, evalCell(dbId, row.id, def.id));
        break;
      }
      case "lookup": {
        const nested = evalLookupCell(dbId, row.id, def);
        if (nested) {
          type = nested.type;
          for (const v of nested.values) pushScalar(values, v);
        }
        break;
      }
      default:
        break;
    }
    return { type, values };
  }

  function evalLookupCell(dbId: string, rowId: string, def: FieldDefinition): LookupCell | undefined {
    const cacheKey = `${dbId}:${rowId}:${def.id}`;
    if (lookupCache.has(cacheKey)) return lookupCache.get(cacheKey);
    if (activeLookup.has(cacheKey)) return undefined;
    const bundle = bundles.get(dbId);
    const row = bundle?.rowsById.get(rowId);
    if (!bundle || !row || !def.lookup) return undefined;
    const rel = bundle.properties.find((p) => p.id === def.lookup!.relationPropertyId && !p.deletedAt);
    if (rel?.type !== "relation" || !rel.relation) return undefined;
    const targetDbId = rel.relation.databaseId;
    const targetBundle = bundles.get(targetDbId);
    const targetDef = targetBundle?.properties.find((p) => p.id === def.lookup!.targetPropertyId && !p.deletedAt);
    if (!targetBundle || !targetDef) return undefined;

    activeLookup.add(cacheKey);
    try {
      const values: (string | number | boolean)[] = [];
      let type: string = effectiveFieldType(targetDef);
      for (const targetRowId of bundle.linksByProp.get(rel.id)?.get(rowId) ?? []) {
        const targetRow = targetBundle.rowsById.get(targetRowId);
        if (!targetRow) continue;
        const part = lookupTargetValues(targetDbId, targetRow, targetDef, targetBundle);
        type = part.type;
        for (const v of part.values) {
          if (values.length < 500) values.push(v);
        }
        if (values.length >= 500) break;
      }
      const cell = values.length ? { type, values } : undefined;
      lookupCache.set(cacheKey, cell);
      if (cell) row.lookups![def.id] = cell;
      return cell;
    } finally {
      activeLookup.delete(cacheKey);
    }
  }

  function evalCell(dbId: string, rowId: string, propId: string): string | number | boolean | undefined {
    const cacheKey = `${dbId}:${rowId}:${propId}`;
    if (computedCache.has(cacheKey)) return computedCache.get(cacheKey);
    if (activeEval.has(cacheKey)) return undefined;

    const bundle = bundles.get(dbId);
    if (!bundle) return undefined;
    const row = bundle.rowsById.get(rowId);
    if (!row) return undefined;
    const def = bundle.properties.find((p) => p.id === propId && !p.deletedAt);
    if (!def) return undefined;

    if (def.type !== "formula" && def.type !== "rollup" && def.type !== "lookup") {
      if (def.type === "relation" || def.type === "select" || def.type === "multi_select" || def.type === "person") {
        const txt = cellText(row, def, bundle.membersById);
        return txt === "" ? undefined : txt;
      }
      const v = cellValue(row, def);
      if (Array.isArray(v)) return v.join(", ");
      return v;
    }

    activeEval.add(cacheKey);
    let result: string | number | boolean | undefined;

    if (def.type === "lookup") {
      const cell = evalLookupCell(dbId, rowId, def);
      if (cell) result = cell.values.length === 1 ? cell.values[0] : lookupTexts(cell).join(", ");
    } else if (def.type === "rollup" && def.rollup) {
      const relProp = bundle.properties.find((p) => p.id === def.rollup!.relationPropertyId && !p.deletedAt);
      if (relProp?.type === "relation" && relProp.relation) {
        const targetDbId = relProp.relation.databaseId;
        const targetBundle = bundles.get(targetDbId);
        const linkedIds = bundle.linksByProp.get(relProp.id)?.get(row.id) ?? [];
        if (targetBundle) {
          const targetDef = targetBundle.properties.find((p) => p.id === def.rollup!.targetPropertyId && !p.deletedAt);
          const linkedRows = linkedIds.map((tid) => targetBundle.rowsById.get(tid)).filter((x): x is DatabaseRow => !!x);
          if (targetDef && (targetDef.type === "formula" || targetDef.type === "rollup" || targetDef.type === "lookup")) {
            for (const lr of linkedRows) {
              const cv = evalCell(targetDbId, lr.id, targetDef.id);
              if (cv !== undefined && targetDef.type !== "lookup") lr.computed![targetDef.id] = cv;
            }
          }
          const rawValue = evalRollup(def.rollup.fn, targetDef, linkedRows, targetBundle.membersById);
          result = coerceComputedResult(rawValue, def.rollup.resultType);
        }
      }
    } else if (def.type === "formula" && def.formula) {
      const byName = new Map(bundle.properties.filter((p) => !p.deletedAt).map((p) => [p.name, p.id]));
      const byId = new Set(bundle.properties.filter((p) => !p.deletedAt).map((p) => p.id));
      result = evaluateFormula(def.formula.expression, def.formula.resultType, {
        now,
        getProperty: (idOrName: string): FormulaValue => {
          const targetPropId = byId.has(idOrName) ? idOrName : byName.get(idOrName);
          if (!targetPropId) return null;
          const v = evalCell(dbId, rowId, targetPropId);
          return v === undefined ? null : v;
        },
      });
    }

    activeEval.delete(cacheKey);
    computedCache.set(cacheKey, result);
    if (result !== undefined && def.type !== "lookup") row.computed![propId] = result;
    return result;
  }

  const root = bundles.get(rootDbId);
  if (!root) return;
  const rootComputedProps = root.properties.filter((p) => !p.deletedAt && (p.type === "formula" || p.type === "rollup" || p.type === "lookup"));
  if (includeRows && rootComputedProps.length > 0) {
    for (const row of root.rows) {
      for (const prop of rootComputedProps) evalCell(rootDbId, row.id, prop.id);
    }
  }
}

function relatedDatabasesOf(root: LoadedDbBundle, bundles: ReadonlyMap<string, LoadedDbBundle>): Record<string, TargetDatabaseSummary> {
  const relatedDatabases: Record<string, TargetDatabaseSummary> = {};
  for (const p of root.properties) {
    if (!p.deletedAt && p.type === "relation" && p.relation?.databaseId) {
      const target = bundles.get(p.relation.databaseId);
      if (target && !relatedDatabases[target.id]) {
        relatedDatabases[target.id] = {
          id: target.id,
          title: target.title,
          icon: target.icon,
          properties: target.properties as unknown as PropertyDefinition[],
          rows: target.rows.map((r) => ({ id: r.id, title: r.title, icon: r.icon })),
        };
      }
    }
  }
  return relatedDatabases;
}

/** 全量加载一个表格及其关联表，并同步计算关联、公式、汇总与查找引用 */
async function loadAndComputeBundle(
  user: DocUser,
  rootDbId: string,
  includeRows = true,
): Promise<{
  root: LoadedDbBundle;
  members: PersonOption[];
  relatedDatabases: Record<string, TargetDatabaseSummary>;
  doc: NonNullable<Awaited<ReturnType<typeof getDocAccess>>>["doc"];
  access: NonNullable<Awaited<ReturnType<typeof getDocAccess>>>["access"];
  revision: number;
}> {
  const rootMeta = await requireDatabaseAccess(user, rootDbId, false);
  const rootMembers = await getMentionableUsers(rootMeta.doc.space);
  const loader = createBundleLoader(user, rootDbId, rootMeta, rootMembers);
  const root = (await loader.loadShell(rootDbId))!;
  if (includeRows) await loader.loadFullRows(root);

  if (includeRows) {
    const queue: { dbId: string; depth: number }[] = [{ dbId: rootDbId, depth: 0 }];
    const expanded = new Set<string>();
    while (queue.length > 0) {
      const { dbId, depth } = queue.shift()!;
      if (expanded.has(dbId) || depth > DATABASE_LIMITS.formulaDepth) continue;
      expanded.add(dbId);
      const b = await loader.loadShell(dbId);
      if (!b) continue;
      await loader.loadFullRows(b);
      for (const p of b.properties) {
        if (!p.deletedAt && p.type === "relation" && p.relation?.databaseId && !expanded.has(p.relation.databaseId)) {
          queue.push({ dbId: p.relation.databaseId, depth: depth + 1 });
        }
      }
    }
  }

  computeBundles(rootDbId, loader.bundles, includeRows);
  return {
    root,
    members: rootMembers,
    relatedDatabases: relatedDatabasesOf(root, loader.bundles),
    doc: rootMeta.doc,
    access: rootMeta.access,
    revision: rootMeta.revision,
  };
}

/** 单行返回路径：只加载返回行以及计算 / 关联展示真正依赖的行，不做全表扫描 */
async function loadAndComputeRow(user: DocUser, databaseId: string, rowId: string) {
  const rootMeta = await requireDatabaseAccess(user, databaseId, false);
  const rootMembers = await getMentionableUsers(rootMeta.doc.space);
  const loader = createBundleLoader(user, databaseId, rootMeta, rootMembers);
  const root = (await loader.loadShell(databaseId))!;
  const needed = new Map<string, Set<string>>([[databaseId, new Set([rowId])]]);

  const addNeeded = (dbId: string, ids: readonly string[]) => {
    if (!ids.length) return;
    const set = needed.get(dbId) ?? new Set<string>();
    for (const id of ids) if (!loader.isLoaded(dbId, id)) set.add(id);
    needed.set(dbId, set);
  };

  for (let depth = 0; depth <= DATABASE_LIMITS.formulaDepth; depth++) {
    const work: { bundle: LoadedDbBundle; ids: string[] }[] = [];
    for (const [dbId, ids] of needed) {
      const missing = [...ids].filter((id) => !loader.isLoaded(dbId, id));
      if (!missing.length) continue;
      const bundle = await loader.loadShell(dbId);
      if (bundle) work.push({ bundle, ids: missing });
    }
    if (!work.length) break;

    for (const { bundle, ids } of work) {
      await loader.loadRowsByIds(bundle, ids);
      for (const rel of bundle.properties) {
        if (rel.deletedAt || rel.type !== "relation" || !rel.relation) continue;
        if (depth > 0 && !relationUsedByComputed(bundle, rel) && !relationTargetedByComputed(loader.bundles, bundle.id, rel)) continue;
        const linked: string[] = [];
        const map = bundle.linksByProp.get(rel.id);
        for (const id of ids) linked.push(...(map?.get(id) ?? []));
        addNeeded(rel.relation.databaseId, linked);
      }
    }
  }

  if (!root.rowsById.has(rowId)) return null;
  computeBundles(databaseId, loader.bundles, true);
  return {
    root,
    row: root.rowsById.get(rowId)!,
    members: rootMembers,
    relatedDatabases: relatedDatabasesOf(root, loader.bundles),
    doc: rootMeta.doc,
    access: rootMeta.access,
    revision: rootMeta.revision,
  };
}

/** 读取一条完整计算后的记录；只加载它与计算依赖所需的行，不回填整张表 */
export async function getDatabaseRow(user: DocUser, databaseId: string, rowId: string): Promise<DatabaseRow | null> {
  const result = await loadAndComputeRow(user, databaseId, rowId);
  return result?.row ?? null;
}

export async function getDatabasePayload(
  user: DocUser,
  databaseId: string,
  opts: { includeRows?: boolean } = {},
): Promise<DatabasePayload> {
  const { root, members, relatedDatabases, doc, access, revision } = await loadAndComputeBundle(
    user,
    databaseId,
    opts.includeRows !== false,
  );
  return {
    id: doc.id,
    spaceId: doc.spaceId,
    spaceName: doc.space.name,
    spaceIcon: doc.space.icon,
    parentId: doc.parentId,
    title: doc.title,
    icon: doc.icon,
    revision,
    properties: root.properties as unknown as PropertyDefinition[],
    views: root.views,
    rows: root.rows,
    members,
    canWrite: access.canEdit,
    relatedDatabases,
    viewerId: user.id,
  };
}

export async function getRowDatabaseContext(user: DocUser, rowDocId: string, parentDbId: string) {
  try {
    const payload = await getDatabasePayload(user, parentDbId, { includeRows: true });
    const row = payload.rows.find((r) => r.id === rowDocId);
    if (!row) return null;
    return {
      databaseId: payload.id,
      databaseTitle: payload.title,
      databaseIcon: payload.icon,
      properties: payload.properties,
      row,
      members: payload.members,
      relatedDatabases: payload.relatedDatabases,
      canWrite: payload.canWrite,
    };
  } catch {
    return null;
  }
}

export async function listAccessibleDatabases(user: DocUser, spaceId?: string | null) {
  const spaces = await db.space.findMany({
    where: {
      ...visibleSpaceWhere(user),
      ...(spaceId ? { id: spaceId } : {}),
    },
    select: { id: true, name: true, icon: true },
  });
  const spaceIds = spaces.map((s) => s.id);
  if (spaceIds.length === 0) return [];
  const spaceMap = new Map(spaces.map((s) => [s.id, s]));

  const dbs = await db.document.findMany({
    where: { spaceId: { in: spaceIds }, kind: "database", deletedAt: null, isTemplate: false },
    orderBy: [{ updatedAt: "desc" }],
    select: {
      id: true,
      title: true,
      icon: true,
      spaceId: true,
      databaseSchema: { select: { views: true } },
    },
  });

  return dbs.map((d) => {
    let views: { id: string; name: string; type: string }[] = [];
    if (d.databaseSchema) {
      try {
        const parsed = JSON.parse(d.databaseSchema.views) as DatabaseView[];
        views = parsed.map((v) => ({ id: v.id, name: v.name, type: v.type }));
      } catch {}
    }
    const sp = spaceMap.get(d.spaceId);
    return {
      id: d.id,
      title: d.title || "未命名表格",
      icon: d.icon,
      spaceId: d.spaceId,
      spaceName: sp?.name ?? "",
      views,
    };
  });
}

export async function createDatabaseRecord(
  user: DocUser,
  input: { spaceId: string; parentId?: string | null; title?: string; icon?: string | null },
) {
  const sp = await getSpaceAccess(user, input.spaceId);
  if (!sp || !sp.access.canView) throw new DatabaseError(404, "空间不存在或没有访问权限");
  if (!sp.access.canEdit) throw new DatabaseError(403, "没有在该空间中新建多维表格的权限");

  const parentId = input.parentId ?? null;
  if (parentId) {
    const parent = await db.document.findUnique({
      where: { id: parentId },
      select: { spaceId: true, deletedAt: true, kind: true, isTemplate: true },
    });
    if (!parent || parent.spaceId !== input.spaceId || parent.deletedAt || parent.isTemplate) {
      throw new DatabaseError(404, "父页面不存在");
    }
    if (parent.kind !== "page") {
      throw new DatabaseError(400, "只能在普通页面下或空间根目录新建多维表格");
    }
  }

  const last = await db.document.findFirst({
    where: { spaceId: input.spaceId, parentId, deletedAt: null, isTemplate: false, kind: { not: "row" } },
    orderBy: { sortOrder: "desc" },
    select: { sortOrder: true },
  });

  const initial = defaultDatabaseSchema();
  const propsJson = JSON.stringify(initial.properties);
  const viewsJson = JSON.stringify(initial.views);
  const title = (input.title ?? "").trim() || "未命名多维表格";
  const icon = input.icon ?? "🗃️";

  const created = await db.$transaction(async (tx) => {
    const doc = await tx.document.create({
      data: {
        spaceId: input.spaceId,
        parentId,
        kind: "database",
        title,
        icon,
        fullWidth: true,
        content: NEW_ROW_CONTENT,
        text: "",
        sortOrder: (last?.sortOrder ?? -1) + 1,
        createdById: user.id,
        updatedById: user.id,
      },
    });
    await tx.databaseSchema.create({
      data: {
        documentId: doc.id,
        properties: propsJson,
        views: viewsJson,
        revision: 1,
      },
    });
    await tx.databaseSchemaVersion.create({
      data: {
        databaseId: doc.id,
        revision: 1,
        properties: propsJson,
        views: viewsJson,
        kind: "create",
        actorId: user.id,
      },
    });
    return doc;
  });

  return {
    id: created.id,
    title: created.title,
    icon: created.icon,
    defaultViewId: initial.views[0]?.id ?? null,
  };
}

const VIEW_HISTORY_MERGE_MS = 5 * 60_000;

/** 字段对象键顺序不影响「结构是否变化」的判断（存储仍保留服务端规整后的 JSON） */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value as Record<string, unknown>)
      .filter((k) => (value as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableJson((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function stableJsonOfRaw(raw: string): string {
  try {
    return stableJson(JSON.parse(raw));
  } catch {
    return raw;
  }
}

function holdsRowValue(value: unknown): boolean {
  return value !== undefined && value !== null && value !== "" && (!Array.isArray(value) || value.length > 0);
}

export async function saveDatabaseSchema(
  user: DocUser,
  databaseId: string,
  input: {
    properties: PropertyDefinition[];
    views: DatabaseView[];
    expectedRevision?: number;
    kind?: "update" | "restore";
    sourceRevision?: number | null;
  },
) {
  const meta = await requireDatabaseAccess(user, databaseId, true);
  if (input.expectedRevision !== undefined && input.expectedRevision !== meta.revision) {
    throw new DatabaseError(409, "多维表格结构已被其他人更新，请刷新后重试", "REVISION_CONFLICT", {
      currentRevision: meta.revision,
    });
  }

  const previousProps = meta.properties as unknown as FieldDefinition[];
  const inputProps = input.properties as unknown as FieldDefinition[];
  const problem = validateDatabaseSchema(inputProps, input.views, previousProps);
  if (problem) throw new DatabaseError(422, problem, "SCHEMA_INVALID");

  // 关联的目标表 / 配对字段由服务端拥有；客户端只能改数量上限 limit
  const prevById = new Map(previousProps.map((p) => [p.id, p]));
  const normalizedProps: FieldDefinition[] = inputProps.map((p) => {
    const prev = prevById.get(p.id);
    if (prev?.type === "relation" && prev.relation) {
      const relation = { ...prev.relation };
      const limit = p.relation?.limit;
      if (limit === "one") relation.limit = "one";
      else delete relation.limit;
      return {
        ...prev,
        name: p.name.trim(),
        deletedAt: p.deletedAt ?? null,
        relation,
      };
    }
    return { ...p, name: p.name.trim() };
  });

  // 目标表可读时，查找引用的目标字段必须存在且未删除
  for (const p of normalizedProps) {
    if (p.deletedAt || p.type !== "lookup" || !p.lookup) continue;
    const rel = normalizedProps.find((x) => x.id === p.lookup!.relationPropertyId && !x.deletedAt);
    if (rel?.type !== "relation" || !rel.relation) continue;
    const targetAccess = await getDocAccess(user, rel.relation.databaseId);
    if (!targetAccess?.access.canView || targetAccess.doc.deletedAt || targetAccess.doc.kind !== "database") continue;
    const targetSchema = await db.databaseSchema.findUnique({ where: { documentId: rel.relation.databaseId } });
    if (!targetSchema) continue;
    const targetProps = parseSchemaJson(targetSchema.properties, targetSchema.views).properties as unknown as FieldDefinition[];
    const target = targetProps.find((x) => x.id === p.lookup!.targetPropertyId && !x.deletedAt);
    if (!target) throw new DatabaseError(422, `查找引用字段「${p.name}」引用的目标字段不存在`, "SCHEMA_INVALID");
  }

  await checkCrossDbComputedDependencies(databaseId, meta.doc.title, normalizedProps);

  const nextRevision = meta.revision + 1;
  const propsJson = JSON.stringify(normalizedProps);
  const stablePropsJson = stableJson(normalizedProps);
  const viewsJson = JSON.stringify(input.views);
  const viewOnly = (input.kind === undefined || input.kind === "update") && stablePropsJson === stableJson(meta.properties);
  const affected = searchTextAffectedFieldIds(previousProps, normalizedProps);
  const autoFields = normalizedProps.filter((p) => {
    if (p.deletedAt || p.type !== "autonumber") return false;
    const prev = prevById.get(p.id);
    return !prev || !!prev.deletedAt || prev.type !== "autonumber";
  });
  const members = await getMentionableUsers(meta.doc.space);
  const membersById = new Map(members.map((m) => [m.id, m]));

  await db.$transaction(async (tx) => {
    const updated = await tx.databaseSchema.updateMany({
      where: { documentId: databaseId, revision: meta.revision },
      data: { properties: propsJson, views: viewsJson, revision: nextRevision },
    });
    if (updated.count === 0) {
      throw new DatabaseError(409, "多维表格结构已被其他人更新，请刷新后重试", "REVISION_CONFLICT");
    }

    let mergedVersion = false;
    if (viewOnly) {
      const latest = await tx.databaseSchemaVersion.findFirst({
        where: { databaseId },
        orderBy: { revision: "desc" },
      });
      const previous = latest
        ? await tx.databaseSchemaVersion.findFirst({
            where: { databaseId, revision: { lt: latest.revision } },
            orderBy: { revision: "desc" },
          })
        : null;
      if (
        latest &&
        previous &&
        latest.kind === "update" &&
        latest.actorId === user.id &&
        Date.now() - latest.createdAt.getTime() <= VIEW_HISTORY_MERGE_MS &&
        stableJsonOfRaw(latest.properties) === stablePropsJson &&
        stableJsonOfRaw(previous.properties) === stablePropsJson
      ) {
        await tx.databaseSchemaVersion.update({
          where: { id: latest.id },
          data: { revision: nextRevision, views: viewsJson },
        });
        mergedVersion = true;
      }
    }
    if (!mergedVersion) {
      await tx.databaseSchemaVersion.create({
        data: {
          databaseId,
          revision: nextRevision,
          properties: propsJson,
          views: viewsJson,
          kind: input.kind ?? "update",
          sourceRevision: input.sourceRevision ?? null,
          actorId: user.id,
        },
      });
    }

    if (affected.size > 0 || autoFields.length > 0) {
      const rows = await tx.document.findMany({
        where: { parentId: databaseId, kind: "row", deletedAt: null },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        select: { id: true, content: true, properties: true, text: true, updatedAt: true },
      });
      const staged = rows.map((r) => ({ id: r.id, properties: parseRowPropsJson(r.properties) }));
      const autoPatches = autoFields.length
        ? await assignAutonumbers(tx, databaseId, autoFields, staged, (field, rowId) => relationScopePrefix(tx, databaseId, normalizedProps, rowId, field))
        : new Map<string, RowProperties>();

      for (const r of rows) {
        const currentProps = parseRowPropsJson(r.properties);
        const autoPatch = autoPatches.get(r.id);
        const nextProps = autoPatch ? { ...currentProps, ...autoPatch } : currentProps;
        const touchesAffected = [...affected].some((id) => holdsRowValue(currentProps[id]));
        if (!autoPatch && !touchesAffected) continue;
        const bodyText = extractText(parseContent(r.content));
        const propText = rowSearchText(normalizedProps, nextProps, membersById);
        const text = mergeRowText(bodyText, propText);
        if (text === r.text && !autoPatch) continue;
        await tx.document.update({
          where: { id: r.id },
          data: {
            ...(autoPatch ? { properties: JSON.stringify(nextProps) } : {}),
            text,
            updatedAt: r.updatedAt,
          },
        });
      }
    }

    await tx.document.update({
      where: { id: databaseId },
      data: { updatedById: user.id },
    });
  }, { timeout: 60_000, maxWait: 10_000 });

  return { revision: nextRevision, properties: normalizedProps as unknown as PropertyDefinition[], views: input.views };
}

export async function createRelationPair(
  user: DocUser,
  sourceDatabaseId: string,
  input: { targetDatabaseId: string; name: string; pairedName?: string; limit?: "one" | "many"; pairedLimit?: "one" | "many" },
) {
  if ((input.limit !== undefined && input.limit !== "one" && input.limit !== "many") || (input.pairedLimit !== undefined && input.pairedLimit !== "one" && input.pairedLimit !== "many")) {
    throw new DatabaseError(422, "关联字段的数量上限无效", "SCHEMA_INVALID");
  }
  const source = await requireDatabaseAccess(user, sourceDatabaseId, true);
  const target =
    input.targetDatabaseId === sourceDatabaseId
      ? source
      : await requireDatabaseAccess(user, input.targetDatabaseId, true);

  const name = input.name.trim();
  const pairedName = (input.pairedName ?? "").trim() || source.doc.title || "关联记录";
  if (!name || name.length > DATABASE_LIMITS.name) {
    throw new DatabaseError(422, "关联字段名称不能为空");
  }
  if (source.properties.length >= DATABASE_LIMITS.properties) {
    throw new DatabaseError(422, `当前表格字段数量已达上限（${DATABASE_LIMITS.properties}）`);
  }
  if (target.doc.id !== source.doc.id && target.properties.length >= DATABASE_LIMITS.properties) {
    throw new DatabaseError(422, `目标表格字段数量已达上限（${DATABASE_LIMITS.properties}）`);
  }

  const ownerPropId = makeId("prop");
  const inversePropId = makeId("prop");

  const ownerProp: FieldDefinition = {
    id: ownerPropId,
    name,
    type: "relation",
    relation: {
      databaseId: target.doc.id,
      pairedPropertyId: inversePropId,
      owner: true,
      ...(input.limit === "one" ? { limit: "one" as const } : {}),
    },
  };
  const inverseProp: FieldDefinition = {
    id: inversePropId,
    name: pairedName,
    type: "relation",
    relation: {
      databaseId: source.doc.id,
      pairedPropertyId: ownerPropId,
      owner: false,
      ...(input.pairedLimit === "one" ? { limit: "one" as const } : {}),
    },
  };

  await db.$transaction(async (tx) => {
    if (source.doc.id === target.doc.id) {
      const nextProps = [...source.properties, ownerProp, inverseProp];
      const nextViews = source.views.map((v) => ({
        ...v,
        propertyOrder: [...v.propertyOrder, ownerPropId, inversePropId],
      }));
      const nextRev = source.revision + 1;
      const pj = JSON.stringify(nextProps);
      const vj = JSON.stringify(nextViews);
      await tx.databaseSchema.update({
        where: { documentId: source.doc.id },
        data: { properties: pj, views: vj, revision: nextRev },
      });
      await tx.databaseSchemaVersion.create({
        data: { databaseId: source.doc.id, revision: nextRev, properties: pj, views: vj, kind: "relation", actorId: user.id },
      });
    } else {
      const srcProps = [...source.properties, ownerProp];
      const srcViews = source.views.map((v) => ({ ...v, propertyOrder: [...v.propertyOrder, ownerPropId] }));
      const srcRev = source.revision + 1;
      const srcPj = JSON.stringify(srcProps);
      const srcVj = JSON.stringify(srcViews);
      await tx.databaseSchema.update({
        where: { documentId: source.doc.id },
        data: { properties: srcPj, views: srcVj, revision: srcRev },
      });
      await tx.databaseSchemaVersion.create({
        data: { databaseId: source.doc.id, revision: srcRev, properties: srcPj, views: srcVj, kind: "relation", actorId: user.id },
      });

      const tgtProps = [...target.properties, inverseProp];
      const tgtViews = target.views.map((v) => ({ ...v, propertyOrder: [...v.propertyOrder, inversePropId] }));
      const tgtRev = target.revision + 1;
      const tgtPj = JSON.stringify(tgtProps);
      const tgtVj = JSON.stringify(tgtViews);
      await tx.databaseSchema.update({
        where: { documentId: target.doc.id },
        data: { properties: tgtPj, views: tgtVj, revision: tgtRev },
      });
      await tx.databaseSchemaVersion.create({
        data: { databaseId: target.doc.id, revision: tgtRev, properties: tgtPj, views: tgtVj, kind: "relation", actorId: user.id },
      });
    }
  });

  return { ownerProperty: ownerProp, inverseProperty: inverseProp };
}

export async function changeRowRelations(
  user: DocUser,
  databaseId: string,
  rowId: string,
  propertyId: string,
  input: { add?: string[]; remove?: string[] },
) {
  const meta = await requireDatabaseAccess(user, databaseId, true);
  const fields = meta.properties as unknown as FieldDefinition[];
  const prop = fields.find((p) => p.id === propertyId && !p.deletedAt);
  if (!prop || prop.type !== "relation" || !prop.relation) {
    throw new DatabaseError(404, "关联字段不存在");
  }

  const row = await db.document.findFirst({
    where: { id: rowId, parentId: databaseId, kind: "row", deletedAt: null },
    select: { id: true },
  });
  if (!row) throw new DatabaseError(404, "记录不存在");

  const targetDbId = prop.relation.databaseId;
  // User must at least be able to view target database to link rows
  const targetMeta = await requireDatabaseAccess(user, targetDbId, false);

  const addIds = [...new Set((input.add ?? []).filter((x) => typeof x === "string" && x))];
  const removeIds = [...new Set((input.remove ?? []).filter((x) => typeof x === "string" && x))];

  if (addIds.length > 0) {
    const validTargets = await db.document.findMany({
      where: { id: { in: addIds }, parentId: targetDbId, kind: "row", deletedAt: null },
      select: { id: true },
    });
    const validSet = new Set(validTargets.map((t) => t.id));
    if (validSet.size !== addIds.length) {
      throw new DatabaseError(422, "部分关联的目标记录不存在或已删除");
    }
  }

  const ownerPropId = prop.relation.owner ? prop.id : prop.relation.pairedPropertyId;
  const srcDbId = prop.relation.owner ? databaseId : targetDbId;
  const tgtDbId = prop.relation.owner ? targetDbId : databaseId;
  const currentLinks = await db.databaseRowLink.findMany({
    where: prop.relation.owner
      ? { propertyId: ownerPropId, sourceRowId: rowId }
      : { propertyId: ownerPropId, targetRowId: rowId },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  const currentIds = currentLinks.map((l) => (prop.relation!.owner ? l.targetRowId : l.sourceRowId));
  const resolved = resolveRelationChange(prop.relation.limit, currentIds, { add: addIds, remove: removeIds });
  if (resolved.ids.length > DATABASE_LIMITS.relationLinks) {
    throw new DatabaseError(422, `单个单元格最多关联 ${DATABASE_LIMITS.relationLinks} 条记录`);
  }

  const autoFields = fields.filter((p) => !p.deletedAt && p.type === "autonumber" && p.autonumber?.scope?.relationPropertyId === prop.id);
  const beforeScopes = new Map<string, string | null>();
  for (const field of autoFields) {
    beforeScopes.set(field.id, await relationScopePrefix(db, databaseId, fields, rowId, field));
  }

  const pairedProp = (targetMeta.properties as unknown as FieldDefinition[]).find((p) => p.id === prop.relation!.pairedPropertyId && !p.deletedAt);
  const pairedLimitOne = pairedProp?.type === "relation" && pairedProp.relation?.limit === "one";

  await db.$transaction(async (tx) => {
    if (resolved.removed.length > 0) {
      if (prop.relation!.owner) {
        await tx.databaseRowLink.deleteMany({
          where: { propertyId: ownerPropId, sourceRowId: rowId, targetRowId: { in: resolved.removed } },
        });
      } else {
        await tx.databaseRowLink.deleteMany({
          where: { propertyId: ownerPropId, targetRowId: rowId, sourceRowId: { in: resolved.removed } },
        });
      }
    }

    if (pairedLimitOne && resolved.added.length > 0) {
      for (const tid of resolved.added) {
        await tx.databaseRowLink.deleteMany({
          where: prop.relation!.owner
            ? { propertyId: ownerPropId, targetRowId: tid, sourceRowId: { not: rowId } }
            : { propertyId: ownerPropId, sourceRowId: tid, targetRowId: { not: rowId } },
        });
      }
    }

    if (resolved.added.length > 0) {
      const existingCount = await tx.databaseRowLink.count({
        where: prop.relation!.owner
          ? { propertyId: ownerPropId, sourceRowId: rowId }
          : { propertyId: ownerPropId, targetRowId: rowId },
      });

      for (const [idx, tid] of resolved.added.entries()) {
        const sourceRowId = prop.relation!.owner ? rowId : tid;
        const targetRowId = prop.relation!.owner ? tid : rowId;
        await tx.databaseRowLink.upsert({
          where: { propertyId_sourceRowId_targetRowId: { propertyId: ownerPropId, sourceRowId, targetRowId } },
          update: {},
          create: {
            sourceDatabaseId: srcDbId,
            propertyId: ownerPropId,
            sourceRowId,
            targetDatabaseId: tgtDbId,
            targetRowId,
            sortOrder: existingCount + idx,
          },
        });
      }
    }
    await tx.document.update({ where: { id: rowId }, data: { updatedById: user.id } });
  });

  // 分段自动编号所在分段变化（或现有编号本就不落在当前分段）时重新取号；旧号不回收
  const afterScopes = new Map<string, string | null>();
  const reissue: FieldDefinition[] = [];
  const rowDoc = autoFields.length
    ? await db.document.findUnique({
        where: { id: rowId },
        select: { content: true, properties: true },
      })
    : null;
  const currentRowProps = rowDoc ? parseRowPropsJson(rowDoc.properties) : {};
  for (const field of autoFields) {
    const scope = await relationScopePrefix(db, databaseId, fields, rowId, field);
    afterScopes.set(field.id, scope);
    const fullPrefix = autonumberPrefix(field.autonumber, scope);
    if (
      autonumberPrefix(field.autonumber, beforeScopes.get(field.id) ?? null) !== fullPrefix ||
      parseAutonumber(currentRowProps[field.id], fullPrefix) === null
    ) {
      reissue.push(field);
    }
  }
  if (reissue.length > 0) {
    if (rowDoc) {
      const currentProps = parseRowPropsJson(rowDoc.properties);
      const stagedProps = { ...currentProps };
      for (const field of reissue) delete stagedProps[field.id];
      const patches = await assignAutonumbers(
        db,
        databaseId,
        reissue,
        [{ id: rowId, properties: stagedProps }],
        (field) => afterScopes.get(field.id) ?? null,
      );
      const patch = patches.get(rowId);
      if (patch) {
        const nextProps = { ...currentProps, ...patch };
        const members = await getMentionableUsers(meta.doc.space);
        const membersById = new Map(members.map((m) => [m.id, m]));
        const bodyText = extractText(parseContent(rowDoc.content));
        await db.document.update({
          where: { id: rowId },
          data: {
            properties: JSON.stringify(nextProps),
            text: mergeRowText(bodyText, rowSearchText(fields, nextProps, membersById)),
            updatedById: user.id,
          },
        });
      }
    }
  }

  return (await getDatabaseRow(user, databaseId, rowId))!;
}

/** 关联字段的目标行搜索；目标表不可见时不暴露其存在与数据 */
export async function searchRelationTargets(
  user: DocUser,
  databaseId: string,
  input: { propertyId: string; q?: string; limit?: number },
): Promise<{ items: { id: string; title: string; icon: string | null }[]; hasMore: boolean; accessible: boolean }> {
  const meta = await requireDatabaseAccess(user, databaseId, false);
  const prop = (meta.properties as unknown as FieldDefinition[]).find((p) => p.id === input.propertyId && !p.deletedAt);
  if (!prop || prop.type !== "relation" || !prop.relation) {
    throw new DatabaseError(404, "关联字段不存在");
  }
  const targetDbId = prop.relation.databaseId;
  const targetAccess = await getDocAccess(user, targetDbId);
  if (!targetAccess?.access.canView || targetAccess.doc.deletedAt || targetAccess.doc.kind !== "database") {
    return { items: [], hasMore: false, accessible: false };
  }
  const rawLimit = input.limit;
  const limit = rawLimit === undefined || !Number.isFinite(rawLimit) ? 50 : Math.max(1, Math.min(100, Math.floor(rawLimit)));
  const q = (input.q ?? "").trim();
  const rows = await db.document.findMany({
    where: {
      parentId: targetDbId,
      kind: "row",
      deletedAt: null,
      space: visibleSpaceWhere(user),
      ...(q ? { title: { contains: q } } : {}),
    },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    take: limit + 1,
    select: { id: true, title: true, icon: true },
  });
  return { items: rows.slice(0, limit), hasMore: rows.length > limit, accessible: true };
}

export async function createDatabaseRow(
  user: DocUser,
  databaseId: string,
  input: { title?: string; icon?: string | null; properties?: Record<string, PropertyValue | null> },
  opts: { origins?: readonly string[] } = {},
) {
  const [id] = await insertRows(db, user, databaseId, [input], opts);
  return (await getDatabaseRow(user, databaseId, id))!;
}

export async function updateDatabaseRow(
  user: DocUser,
  databaseId: string,
  rowId: string,
  input: { title?: string; icon?: string | null; cover?: string | null; properties?: Record<string, PropertyValue | null> },
  opts: { origins?: readonly string[] } = {},
) {
  await updateRow(db, user, databaseId, rowId, input, opts);
  return (await getDatabaseRow(user, databaseId, rowId))!;
}

export async function trashDatabaseRows(user: DocUser, databaseId: string, rowIds: string[]) {
  return { deleted: await trashRows(db, user, databaseId, rowIds) };
}

export async function duplicateDatabaseRows(user: DocUser, databaseId: string, rowIds: string[]) {
  const meta = await requireDatabaseAccess(user, databaseId, true);
  const unique = [...new Set(rowIds)].slice(0, DATABASE_LIMITS.bulk);
  if (unique.length === 0) return { createdIds: [] };

  const currentCount = await db.document.count({ where: { parentId: databaseId, kind: "row", deletedAt: null } });
  if (currentCount + unique.length > DATABASE_LIMITS.rows) {
    throw new DatabaseError(422, `超出多维表格最大行数限制（${DATABASE_LIMITS.rows}）`);
  }

  const originals = await db.document.findMany({
    where: { id: { in: unique }, parentId: databaseId, kind: "row", deletedAt: null },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  const last = await db.document.findFirst({
    where: { parentId: databaseId, kind: "row", deletedAt: null },
    orderBy: { sortOrder: "desc" },
    select: { sortOrder: true },
  });
  let nextOrder = (last?.sortOrder ?? -1) + 1;
  const fields = meta.properties as unknown as FieldDefinition[];
  const autoFields = fields.filter((p) => !p.deletedAt && p.type === "autonumber");
  const members = await getMentionableUsers(meta.doc.space);
  const membersById = new Map(members.map((m) => [m.id, m]));

  const createdIds: string[] = [];
  await db.$transaction(async (tx) => {
    const staged = originals.map((orig, idx) => {
      const properties = parseRowPropsJson(orig.properties);
      for (const field of autoFields) delete properties[field.id];
      return { id: `copy:${idx}`, orig, properties };
    });
    const autoPatches = await assignAutonumbers(tx, databaseId, autoFields, staged);

    for (const item of staged) {
      const { orig } = item;
      const properties = { ...item.properties, ...(autoPatches.get(item.id) ?? {}) };
      const bodyText = extractText(parseContent(orig.content));
      const created = await tx.document.create({
        data: {
          spaceId: meta.doc.spaceId,
          parentId: databaseId,
          kind: "row",
          title: orig.title ? `${orig.title}（副本）` : "副本",
          icon: orig.icon,
          cover: orig.cover,
          content: orig.content,
          text: mergeRowText(bodyText, rowSearchText(fields, properties, membersById)),
          properties: JSON.stringify(properties),
          sortOrder: nextOrder++,
          createdById: user.id,
          updatedById: user.id,
        },
      });
      createdIds.push(created.id);
    }
  });
  return { createdIds };
}

export async function bulkUpdateDatabaseRows(
  user: DocUser,
  databaseId: string,
  rowIds: string[],
  patch: Record<string, PropertyValue | null>,
  opts: { origins?: readonly string[] } = {},
) {
  const meta = await requireDatabaseAccess(user, databaseId, true);
  const unique = [...new Set(rowIds)].slice(0, DATABASE_LIMITS.bulk);
  if (unique.length === 0) return { updated: 0 };

  const propsById = new Map(meta.properties.map((p) => [p.id, p]));
  for (const [propId, val] of Object.entries(patch)) {
    const def = propsById.get(propId);
    if (!def || def.deletedAt) continue;
    const err = validatePropertyValue(def, val);
    if (err) throw new DatabaseError(422, err, "PROPERTY_INVALID");
  }

  const normalizedPatch = normalizeRowValues(meta.properties, patch, opts);
  const rows = await db.document.findMany({
    where: { id: { in: unique }, parentId: databaseId, kind: "row", deletedAt: null },
    select: { id: true, content: true, properties: true },
  });
  const members = await getMentionableUsers(meta.doc.space);
  const membersById = new Map(members.map((m) => [m.id, m]));

  await db.$transaction(async (tx) => {
    for (const r of rows) {
      const nextProps = applyRowPatch(parseRowPropsJson(r.properties), normalizedPatch);
      const bodyText = extractText(parseContent(r.content));
      const propText = rowSearchText(meta.properties, nextProps, membersById);
      await tx.document.update({
        where: { id: r.id },
        data: {
          properties: JSON.stringify(nextProps),
          text: mergeRowText(bodyText, propText),
          updatedById: user.id,
        },
      });
    }
  });
  return { updated: rows.length };
}

export async function reorderDatabaseRows(user: DocUser, databaseId: string, orderedRowIds: string[]) {
  await requireDatabaseAccess(user, databaseId, true);
  const existing = await db.document.findMany({
    where: { parentId: databaseId, kind: "row", deletedAt: null },
    select: { id: true },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
  });
  const validSet = new Set(existing.map((e) => e.id));
  const merged: string[] = [];
  const seen = new Set<string>();
  for (const id of orderedRowIds) {
    if (validSet.has(id) && !seen.has(id)) {
      merged.push(id);
      seen.add(id);
    }
  }
  for (const e of existing) {
    if (!seen.has(e.id)) merged.push(e.id);
  }
  await db.$transaction(
    merged.map((id, idx) => db.document.update({ where: { id }, data: { sortOrder: idx } })),
  );
  return { reordered: merged.length };
}

export async function importRowsBatch(
  user: DocUser,
  databaseId: string,
  rowsInput: { title: string; properties: Record<string, PropertyValue | null> }[],
  opts: { origins?: readonly string[] } = {},
) {
  const meta = await requireDatabaseAccess(user, databaseId, true);
  if (rowsInput.length > DATABASE_LIMITS.bulk) {
    throw new DatabaseError(422, `单次最多导入 ${DATABASE_LIMITS.bulk} 行`);
  }
  const currentCount = await db.document.count({ where: { parentId: databaseId, kind: "row", deletedAt: null } });
  if (currentCount + rowsInput.length > DATABASE_LIMITS.rows) {
    throw new DatabaseError(422, `导入后超出最大行数限制（${DATABASE_LIMITS.rows}）`);
  }

  const last = await db.document.findFirst({
    where: { parentId: databaseId, kind: "row", deletedAt: null },
    orderBy: { sortOrder: "desc" },
    select: { sortOrder: true },
  });
  let nextOrder = (last?.sortOrder ?? -1) + 1;
  const propsById = new Map(meta.properties.map((p) => [p.id, p]));
  const fields = meta.properties as unknown as FieldDefinition[];
  const members = await getMentionableUsers(meta.doc.space);
  const membersById = new Map(members.map((m) => [m.id, m]));

  const prepared = rowsInput.map((item, idx) => {
    const sanitized: Record<string, PropertyValue | null> = {};
    for (const [propId, val] of Object.entries(item.properties)) {
      const def = propsById.get(propId);
      if (!def || def.deletedAt) continue;
      if (validatePropertyValue(def, val) === null) sanitized[propId] = val;
    }
    return {
      id: `import:${idx}`,
      item,
      properties: applyRowPatch({}, normalizeRowValues(fields, sanitized, opts)),
    };
  });

  let createdCount = 0;
  await db.$transaction(async (tx) => {
    const autoPatches = await assignAutonumbers(tx, databaseId, fields, prepared);
    for (const row of prepared) {
      const nextProps = { ...row.properties, ...(autoPatches.get(row.id) ?? {}) };
      await tx.document.create({
        data: {
          spaceId: meta.doc.spaceId,
          parentId: databaseId,
          kind: "row",
          title: row.item.title.trim().slice(0, 200),
          content: NEW_ROW_CONTENT,
          text: rowSearchText(fields, nextProps, membersById),
          properties: JSON.stringify(nextProps),
          sortOrder: nextOrder++,
          createdById: user.id,
          updatedById: user.id,
        },
      });
      createdCount++;
    }
  });

  return { imported: createdCount };
}

export async function listSchemaHistory(
  user: DocUser,
  databaseId: string,
  opts: { before?: number; limit?: number } = {},
): Promise<{ versions: SchemaHistorySummary[]; nextBefore: number | null }> {
  await requireDatabaseAccess(user, databaseId, false);
  const limit = Math.max(1, Math.min(50, opts.limit ?? 20));
  const rows = await db.databaseSchemaVersion.findMany({
    where: {
      databaseId,
      ...(opts.before !== undefined ? { revision: { lt: opts.before } } : {}),
    },
    orderBy: { revision: "desc" },
    take: limit + 1,
    include: { actor: { select: { id: true, name: true, avatarColor: true } } },
  });

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  // Fetch the version immediately preceding the oldest item in this page to compute its diff
  const oldestRev = page[page.length - 1]?.revision;
  const olderNeighbor =
    oldestRev !== undefined
      ? await db.databaseSchemaVersion.findFirst({
          where: { databaseId, revision: { lt: oldestRev } },
          orderBy: { revision: "desc" },
        })
      : null;

  const versions: SchemaHistorySummary[] = page.map((item, idx) => {
    const prevRow = idx + 1 < page.length ? page[idx + 1] : olderNeighbor;
    const prevSnap = prevRow ? parseSchemaJson(prevRow.properties, prevRow.views) : null;
    const curSnap = parseSchemaJson(item.properties, item.views);
    const allChanges = diffDatabaseSchemas(prevSnap, curSnap);
    return {
      revision: item.revision,
      kind: item.kind as SchemaHistorySummary["kind"],
      sourceRevision: item.sourceRevision,
      actor: item.actor,
      createdAt: item.createdAt.toISOString(),
      changes: allChanges.slice(0, 6),
      totalChanges: allChanges.length,
    };
  });

  return {
    versions,
    nextBefore: hasMore ? page[page.length - 1].revision : null,
  };
}

export async function getSchemaHistoryDetail(
  user: DocUser,
  databaseId: string,
  revision: number,
): Promise<SchemaHistoryDetail> {
  const meta = await requireDatabaseAccess(user, databaseId, false);
  const ver = await db.databaseSchemaVersion.findUnique({
    where: { databaseId_revision: { databaseId, revision } },
    include: { actor: { select: { id: true, name: true, avatarColor: true } } },
  });
  if (!ver) throw new DatabaseError(404, "该结构历史版本不存在");

  const prevVer = await db.databaseSchemaVersion.findFirst({
    where: { databaseId, revision: { lt: revision } },
    orderBy: { revision: "desc" },
  });

  const snap = parseSchemaJson(ver.properties, ver.views);
  const prevSnap = prevVer ? parseSchemaJson(prevVer.properties, prevVer.views) : null;
  const changes = diffDatabaseSchemas(prevSnap, snap);
  const diffFromCurrent = diffDatabaseSchemas({ properties: meta.properties, views: meta.views }, snap);

  return {
    revision: ver.revision,
    kind: ver.kind as SchemaHistorySummary["kind"],
    sourceRevision: ver.sourceRevision,
    actor: ver.actor,
    createdAt: ver.createdAt.toISOString(),
    changes,
    totalChanges: changes.length,
    properties: snap.properties,
    views: snap.views,
    diffFromCurrent,
  };
}

export async function restoreSchemaVersion(
  user: DocUser,
  databaseId: string,
  targetRevision: number,
  expectedRevision?: number,
) {
  const meta = await requireDatabaseAccess(user, databaseId, true);
  if (expectedRevision !== undefined && expectedRevision !== meta.revision) {
    throw new DatabaseError(409, "多维表格结构已被其他人更新，请刷新后重试", "REVISION_CONFLICT");
  }
  const targetVer = await db.databaseSchemaVersion.findUnique({
    where: { databaseId_revision: { databaseId, revision: targetRevision } },
  });
  if (!targetVer) throw new DatabaseError(404, "目标历史版本不存在");

  const targetSnap = parseSchemaJson(targetVer.properties, targetVer.views);
  const relDbIds = [
    ...new Set(
      [...meta.properties, ...targetSnap.properties]
        .filter((p) => p.type === "relation" && p.relation?.databaseId)
        .map((p) => p.relation!.databaseId),
    ),
  ];
  const aliveDbs = relDbIds.length
    ? await db.document.findMany({
        where: { id: { in: relDbIds }, kind: "database", deletedAt: null },
        select: { id: true },
      })
    : [];
  const availableSet = new Set(aliveDbs.map((d) => d.id));

  const plan = planSchemaRestore({ properties: meta.properties, views: meta.views }, targetSnap, availableSet);
  const saved = await saveDatabaseSchema(user, databaseId, {
    properties: plan.properties,
    views: plan.views,
    expectedRevision: meta.revision,
    kind: "restore",
    sourceRevision: targetRevision,
  });

  return { ...saved, notes: plan.notes };
}
