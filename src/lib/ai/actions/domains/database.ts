/**
 * 云文档多维表格（kind = database）的结构化动作（docs 域）：读取结构 / 按条件查询记录（L0），批量新增、修改与删除记录。
 * 访问一律经 getDocAccess（./rows 的 requireDatabase）按提问人实时权限校验；字段值按字段名录入，单选 / 多选 / 人员按名称换成 id（见 typed-input）。
 * 个人空间（只有本人可见）的新增 / 修改为 L1：直接执行 + 回执卡，10 分钟内可撤回；团队空间为 L2 确认；删除记录一律 L2。
 */
import { z } from "zod";
import { activeProperties, cellText, evaluateView, validatePropertyValue } from "@/lib/docs/database/engine";
import { formulaIdsToNames } from "@/lib/docs/database/formula";
import * as rows from "@/lib/docs/database/rows";
import {
  CellInputError,
  coerceFilter,
  coerceRowInput,
  findProperty,
  isWritableProperty,
  storedCellText,
  type CellInput,
  type RowInput,
} from "@/lib/docs/database/typed-input";
import { getDatabasePayload } from "@/lib/docs/database/server";
import { flatFilters, PROPERTY_TYPE_LABEL, VIEW_TYPE_LABEL, type DatabaseView, type PersonOption, type PropertyDefinition, type ViewFilterEntry } from "@/lib/docs/database/types";
import { PERSONAL_SPACE_NAME } from "@/lib/docs/personal";
import { defineReadAction, defineWriteAction, type ActionContext, type DiffRow } from "../types";
import { allowed, asDenied, clip, hasReceiptChannel, limitOf, names, requireAccess, ToolDenied } from "./common";
import { visibleDocWhere } from "./docs";

const MAX_ROWS = 20;
const canView = (ctx: ActionContext) => allowed(ctx, "docs:view", "docs");
const canEdit = (ctx: ActionContext) => allowed(ctx, "docs:edit", "docs");
const editGuard = (ctx: ActionContext) => requireAccess(ctx, "docs:edit", "docs", "云文档", "编辑");
const dbHref = (id: string) => `/docs/${id}`;

/** 字段值输入不合法：原因（含第几条）返回给模型 */
function cells<T>(fn: () => T, prefix = ""): T {
  try {
    return fn();
  } catch (e) {
    if (e instanceof CellInputError) throw new ToolDenied(prefix + e.message);
    throw e;
  }
}

/** 多维表格引用：id 或名称（只在提问人可见的空间中）；不存在与无权查看返回同一结果 */
export async function findDatabase(ctx: ActionContext, ref: string): Promise<{ id: string; title: string }> {
  const q = ref.trim();
  const where = { AND: [visibleDocWhere(ctx), { kind: "database" }] };
  const byId = q ? await ctx.client.document.findFirst({ where: { AND: [where, { id: q }] }, select: { id: true, title: true } }) : null;
  if (byId) return { id: byId.id, title: byId.title || "未命名多维表格" };
  const hits = q ? await ctx.client.document.findMany({ where: { AND: [where, { title: { contains: q } }] }, take: 8, select: { id: true, title: true } }) : [];
  const exact = hits.filter((h) => h.title === q);
  const pick = exact.length === 1 ? exact[0] : !exact.length && hits.length === 1 ? hits[0] : null;
  if (pick) return { id: pick.id, title: pick.title || "未命名多维表格" };
  if (hits.length) throw new ToolDenied(`匹配到多个多维表格：${names(hits.map((h) => h.title || "未命名"))}，请指定 id`);
  throw new ToolDenied("多维表格不存在或当前用户无权查看");
}

async function openDatabase(ctx: ActionContext, ref: string, write: boolean) {
  const hit = await findDatabase(ctx, ref);
  const meta = await asDenied(() => rows.requireDatabase(ctx.client, ctx.user, hit.id, write));
  const members = await rows.databaseMembers(ctx.client, meta);
  const personal = meta.doc.space.ownerId === ctx.user.id;
  return { meta, members, personal, title: meta.doc.title || "未命名多维表格", where: personal ? `${PERSONAL_SPACE_NAME}（仅自己可见）` : meta.doc.space.name };
}

/** 记录引用：记录 id，或标题（精确优先，唯一的包含匹配） */
async function findRow(ctx: ActionContext, databaseId: string, ref: string): Promise<rows.LiveRow> {
  const q = ref.trim();
  const byId = (await rows.liveRows(ctx.client, databaseId, { ids: [q] }))[0];
  if (byId) return byId;
  const hits = await rows.liveRows(ctx.client, databaseId, { title: q });
  const exact = hits.filter((r) => r.title === q);
  const pick = exact.length === 1 ? exact[0] : !exact.length && hits.length === 1 ? hits[0] : null;
  if (pick) return pick;
  if (hits.length) throw new ToolDenied(`「${q}」匹配到多条记录：${names(hits.slice(0, 8).map((r) => r.title || r.id))}，请用 docs_query_database_rows 取得记录 id 后指定`);
  throw new ToolDenied(`多维表格中没有记录「${q}」`);
}

const normValue = (v: unknown) => (v === undefined || v === null || v === "" || (Array.isArray(v) && !v.length) ? null : JSON.stringify(v));

/** 记录的这些字段（与标题）是否仍等于给定值：执行 / 撤销前的乐观锁 */
export function rowMatches(row: Pick<rows.LiveRow, "title" | "properties">, state: { title?: string; properties: Record<string, unknown> }): boolean {
  if (state.title !== undefined && row.title !== state.title) return false;
  return Object.entries(state.properties).every(([id, v]) => normValue(row.properties[id]) === normValue(v));
}

/** 预览：「标题｜字段：值｜…」 */
function rowSummary(properties: readonly PropertyDefinition[], r: RowInput, members: readonly PersonOption[]): string {
  const parts = [r.title?.trim() || "（无标题）"];
  for (const def of activeProperties(properties)) {
    if (!(def.id in r.properties)) continue;
    const text = storedCellText(def, r.properties[def.id], members);
    if (text) parts.push(`${def.name}：${text}`);
  }
  return clip(parts.join("｜"), 300);
}

const CELL = z.union([z.string().max(2000), z.number(), z.boolean(), z.array(z.string().max(200)).max(50), z.null()]);
const VALUES = z.record(z.string().max(100), CELL);
const VALUES_HINT = "键为字段名（来自 docs_get_database_schema），标题字段填记录名称；单选 / 多选填选项名称（多选用数组），人员填同事姓名（「我」为本人），日期 YYYY-MM-DD，复选框 true / false，数字直接填数字";

// ── 读取结构（L0） ──

const getSchema = defineReadAction({
  name: "docs_get_database_schema",
  access: "read",
  schema: z.object({ databaseId: z.string().min(1).max(200).describe("多维表格 id 或名称（当前页面情境中给出 id）") }).strict(),
  available: canView,
  async run(ctx, input) {
    requireAccess(ctx, "docs:view", "docs", "云文档");
    const { meta, members, personal, title, where } = await openDatabase(ctx, input.databaseId, false);
    const props = activeProperties(meta.properties);
    const byId = new Map(props.map((p) => [p.id, p]));
    const rowCount = await ctx.client.document.count({ where: { parentId: meta.doc.id, kind: "row", deletedAt: null } });
    return {
      id: meta.doc.id,
      title,
      space: where,
      personal,
      canEdit: meta.access.canEdit,
      rowCount,
      fields: props.map((p) => ({
        name: p.name,
        type: p.type,
        typeLabel: PROPERTY_TYPE_LABEL[p.type],
        writable: isWritableProperty(p),
        ...(p.options?.length ? { options: p.options.map((o) => o.name) } : {}),
        ...(p.type === "formula" && p.formula ? { formula: formulaIdsToNames(p.formula.expression, meta.properties) } : {}),
      })),
      views: meta.views.map((v) => ({
        id: v.id,
        name: v.name,
        type: VIEW_TYPE_LABEL[v.type] ?? v.type,
        filters: flatFilters(v.filters ?? []).length,
        sorts: v.sorts?.length ?? 0,
        ...(v.groupPropertyId && byId.get(v.groupPropertyId) ? { groupBy: byId.get(v.groupPropertyId)!.name } : {}),
      })),
      ...(props.some((p) => p.type === "person") ? { members: members.slice(0, 50).map((m) => m.name) } : {}),
      href: dbHref(meta.doc.id),
      note: `新增 / 修改记录时：${VALUES_HINT}。只读字段（创建 / 更新时间、关联、公式、汇总）不能写入。`,
    };
  },
});

// ── 查询记录（L0） ──

const queryRows = defineReadAction({
  name: "docs_query_database_rows",
  access: "read",
  schema: z
    .object({
      databaseId: z.string().min(1).max(200).describe("多维表格 id 或名称"),
      keyword: z.string().max(100).optional().describe("在标题与全部字段的显示文本中搜索"),
      filters: z
        .array(
          z
            .object({
              field: z.string().min(1).max(100).describe("字段名"),
              op: z.string().max(20).optional().describe("equals / not_equals / contains / not_contains / gt / gte / lt / lte / is_empty / is_not_empty / is_checked / is_not_checked"),
              value: CELL.optional().describe("比较值：单选 / 多选填选项名称，人员填姓名，日期 YYYY-MM-DD 或 today / this_week / next_7_days 等"),
            })
            .strict(),
        )
        .max(10)
        .optional()
        .describe("字段条件（按字段名）"),
      match: z.enum(["all", "any"]).optional().describe("多个条件同时满足（all，默认）或满足任一（any）"),
      view: z.string().max(100).optional().describe("套用已保存视图（名称或 id）的筛选与排序"),
      sort: z.object({ field: z.string().min(1).max(100), direction: z.enum(["asc", "desc"]).optional() }).strict().optional().describe("排序字段"),
      fields: z.array(z.string().max(100)).max(30).optional().describe("只返回这些字段（默认全部）"),
      offset: z.number().int().min(0).optional().describe("从第几条开始（分页）"),
      limit: z.number().int().min(1).max(50).optional().describe("返回条数，默认 20，最多 50"),
    })
    .strict(),
  available: canView,
  async run(ctx, input) {
    requireAccess(ctx, "docs:view", "docs", "云文档");
    const hit = await findDatabase(ctx, input.databaseId);
    const payload = await asDenied(() => getDatabasePayload(ctx.user, hit.id));
    const cellCtx = { members: payload.members, meId: ctx.user.id };
    const conds = (input.filters ?? []).map((f, i) => cells(() => coerceFilter(payload.properties, f, cellCtx), `第 ${i + 1} 个条件：`));
    const saved = input.view ? payload.views.find((v) => v.id === input.view || v.name === input.view) : null;
    if (input.view && !saved) throw new ToolDenied(`没有视图「${input.view}」，可选：${names(payload.views.map((v) => v.name))}`);
    const filters: ViewFilterEntry[] = [...(saved?.filters ?? []), ...(input.match === "any" && conds.length > 1 ? [{ any: conds }] : conds)];
    const sortDef = input.sort ? findProperty(payload.properties, input.sort.field) : null;
    if (input.sort && !sortDef) throw new ToolDenied(`没有字段「${input.sort.field}」`);
    const view: DatabaseView = {
      id: "ai",
      name: "AI 查询",
      type: "table",
      filters,
      sorts: sortDef ? [{ propertyId: sortDef.id, direction: input.sort?.direction ?? "asc" }] : (saved?.sorts ?? []),
      hiddenPropertyIds: [],
      propertyOrder: [],
      widths: {},
    };
    const membersById = new Map(payload.members.map((m) => [m.id, m]));
    const matched = evaluateView(payload.rows, payload.properties, view, { search: input.keyword, membersById });
    const cols = (input.fields?.length ? input.fields.map((f) => findProperty(payload.properties, f)).filter((d): d is PropertyDefinition => !!d) : activeProperties(payload.properties)).filter((d) => d.type !== "title");
    const offset = Math.min(input.offset ?? 0, matched.length);
    const page = matched.slice(offset, offset + limitOf(input.limit, 20, 50));
    const end = offset + page.length;
    return {
      database: { id: payload.id, title: payload.title || "未命名多维表格" },
      total: payload.rows.length,
      matched: matched.length,
      offset,
      count: page.length,
      nextOffset: end < matched.length ? end : null,
      rows: page.map((r) => ({ id: r.id, title: r.title || "（无标题）", values: Object.fromEntries(cols.map((d) => [d.name, clip(cellText(r, d, membersById), 200)])) })),
    };
  },
});

// ── 批量新增记录 ──

type InsertPayload = { databaseId: string; title: string; rows: RowInput[] };

const insertRows = defineWriteAction({
  name: "docs_insert_database_rows",
  access: "write",
  schema: z
    .object({
      databaseId: z.string().min(1).max(200).describe("多维表格 id 或名称"),
      rows: z.array(VALUES).min(1).max(MAX_ROWS).describe(`要新增的 1~${MAX_ROWS} 条记录，每条为 { 字段名: 值 }：${VALUES_HINT}`),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canEdit(ctx),
  guard: editGuard,
  async prepare(ctx, input) {
    editGuard(ctx);
    const { meta, members, personal, title, where } = await openDatabase(ctx, input.databaseId, true);
    const cellCtx = { members, meId: ctx.user.id };
    const list = input.rows.map((r, i) => cells(() => coerceRowInput(meta.properties, r as Record<string, CellInput>, cellCtx), `第 ${i + 1} 条：`));
    const byId = new Map(meta.properties.map((p) => [p.id, p]));
    list.forEach((r, i) => {
      for (const [id, v] of Object.entries(r.properties)) {
        const err = byId.get(id) ? validatePropertyValue(byId.get(id)!, v) : null;
        if (err) throw new ToolDenied(`第 ${i + 1} 条：${err}`);
      }
    });
    return {
      risk: personal ? "L1" : "L2",
      payload: { databaseId: meta.doc.id, title, rows: list } satisfies InsertPayload,
      preview: {
        title: `新增 ${list.length} 条记录到「${title}」`,
        summary: `位置：${where}`,
        fields: list.map((r, i) => ({ label: `第 ${i + 1} 条`, value: rowSummary(meta.properties, r, members) })),
        href: dbHref(meta.doc.id),
        confirmLabel: `确认新增 ${list.length} 条`,
      },
      context: { entityType: "document", entityId: meta.doc.id },
    };
  },
  async execute(ctx, p: InsertPayload) {
    const ids = await asDenied(() => rows.insertRows(ctx.client, ctx.user, p.databaseId, p.rows));
    return {
      result: { title: `已新增 ${ids.length} 条记录`, href: dbHref(p.databaseId), summary: `「${p.title}」新增 ${ids.length} 条记录`, data: { id: ids[0] ?? null, databaseId: p.databaseId, count: String(ids.length) } },
      undo: { type: "db_rows_trash", databaseId: p.databaseId, rowIds: ids },
    };
  },
});

// ── 修改记录 ──

type RowState = { title?: string; properties: Record<string, unknown> };
type UpdatePayload = { databaseId: string; rowId: string; title: string; before: RowState; after: RowState };

const updateRow = defineWriteAction({
  name: "docs_update_database_row",
  access: "write",
  schema: z
    .object({
      databaseId: z.string().min(1).max(200).describe("多维表格 id 或名称"),
      row: z.string().min(1).max(200).describe("记录 id 或记录标题（重名时先用 docs_query_database_rows 取得 id）"),
      values: VALUES.describe(`要修改的字段 { 字段名: 新值 }，null 或空字符串清空该字段：${VALUES_HINT}`),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canEdit(ctx),
  guard: editGuard,
  async prepare(ctx, input) {
    editGuard(ctx);
    const { meta, members, personal, title, where } = await openDatabase(ctx, input.databaseId, true);
    const row = await findRow(ctx, meta.doc.id, input.row);
    const patch = cells(() => coerceRowInput(meta.properties, input.values as Record<string, CellInput>, { members, meId: ctx.user.id }));
    const byId = new Map(meta.properties.map((p) => [p.id, p]));
    const diff: DiffRow[] = [];
    const before: RowState = { properties: {} };
    const after: RowState = { properties: {} };
    if (patch.title !== undefined && patch.title !== row.title) {
      diff.push({ label: "标题", before: row.title || "（无标题）", after: patch.title || "（无标题）" });
      before.title = row.title;
      after.title = patch.title;
    }
    for (const [id, v] of Object.entries(patch.properties)) {
      const def = byId.get(id)!;
      if (normValue(row.properties[id]) === normValue(v)) continue;
      const err = validatePropertyValue(def, v);
      if (err) throw new ToolDenied(err);
      diff.push({ label: def.name, before: storedCellText(def, row.properties[id] as never, members) || null, after: storedCellText(def, v, members) || "（清空）" });
      before.properties[id] = row.properties[id] ?? null;
      after.properties[id] = v;
    }
    if (!diff.length) throw new ToolDenied("没有需要修改的字段（与当前值相同）");
    return {
      risk: personal ? "L1" : "L2",
      payload: { databaseId: meta.doc.id, rowId: row.id, title: row.title || "（无标题）", before, after } satisfies UpdatePayload,
      preview: { title: `修改记录「${row.title || "（无标题）"}」`, summary: `${title} · ${where}`, diff, href: dbHref(meta.doc.id), confirmLabel: "确认修改" },
      context: { entityType: "document", entityId: meta.doc.id },
    };
  },
  async execute(ctx, p: UpdatePayload) {
    const current = (await rows.liveRows(ctx.client, p.databaseId, { ids: [p.rowId] }))[0];
    if (!current) throw new ToolDenied("记录不存在或已删除");
    if (!rowMatches(current, p.before)) throw new ToolDenied("记录在生成卡片后已被修改，请重新生成");
    await asDenied(() => rows.updateRow(ctx.client, ctx.user, p.databaseId, p.rowId, { title: p.after.title, properties: p.after.properties as RowInput["properties"] }));
    return {
      result: { title: `已修改记录「${p.after.title ?? p.title}」`, href: dbHref(p.databaseId), data: { id: p.rowId, rowId: p.rowId, databaseId: p.databaseId } },
      undo: { type: "db_row_values", databaseId: p.databaseId, rowId: p.rowId, before: p.before, after: p.after },
    };
  },
});

// ── 删除记录（L2） ──

type DeletePayload = { databaseId: string; title: string; rowIds: string[]; titles: string[] };

const deleteRows = defineWriteAction({
  name: "docs_delete_database_row",
  access: "write",
  schema: z
    .object({
      databaseId: z.string().min(1).max(200).describe("多维表格 id 或名称"),
      rows: z.array(z.string().min(1).max(200)).min(1).max(MAX_ROWS).describe(`要删除的记录 id 或标题（1~${MAX_ROWS} 条）`),
    })
    .strict(),
  available: (ctx) => hasReceiptChannel(ctx) && canEdit(ctx),
  guard: editGuard,
  async prepare(ctx, input) {
    editGuard(ctx);
    const { meta, personal, title, where } = await openDatabase(ctx, input.databaseId, true);
    const picked = new Map<string, rows.LiveRow>();
    for (const ref of input.rows) {
      const r = await findRow(ctx, meta.doc.id, ref);
      picked.set(r.id, r);
    }
    const list = [...picked.values()];
    return {
      risk: "L2",
      ownTarget: personal,
      payload: { databaseId: meta.doc.id, title, rowIds: list.map((r) => r.id), titles: list.map((r) => r.title || "（无标题）") } satisfies DeletePayload,
      preview: {
        title: `删除「${title}」中的 ${list.length} 条记录`,
        summary: `位置：${where}`,
        fields: list.map((r, i) => ({ label: `第 ${i + 1} 条`, value: r.title || "（无标题）" })),
        warning: "删除后这些记录会移入回收站，多维表格中不再显示",
        href: dbHref(meta.doc.id),
        confirmLabel: `确认删除 ${list.length} 条`,
      },
      context: { entityType: "document", entityId: meta.doc.id },
    };
  },
  async execute(ctx, p: DeletePayload) {
    const n = await asDenied(() => rows.trashRows(ctx.client, ctx.user, p.databaseId, p.rowIds));
    if (!n) throw new ToolDenied("这些记录已被删除");
    return { result: { title: `已删除 ${n} 条记录`, href: dbHref(p.databaseId), summary: `「${p.title}」删除 ${n} 条记录（已移入回收站）`, data: { databaseId: p.databaseId, count: String(n) } } };
  },
});

export const databaseActions = [getSchema, queryRows, insertRows, updateRow, deleteRows];
