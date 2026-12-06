/**
 * 多维表格记录的读写服务（参数传入 DbClient，不依赖 next/*，可在数据库事务中调用）：
 * HTTP 接口（./server）与 AI 动作网关共用同一份访问校验（getDocAccess）、字段值校验、行数上限与检索文本。
 */
import { allocateAutonumbers, autonumberPrefix, autonumberSequenceKey, formatAutonumber, maxAutonumber } from "@/lib/base/core/autonumber";
import type { FieldDefinition } from "@/lib/base/core/types";
import type { DbClient } from "@/lib/db";
import { getDocAccess, listSpaceMembers, type DocUser } from "@/lib/docs/access";
import { extractText, parseContent } from "@/lib/docs/content";
import { applyRowPatch, normalizeRowValues, rowSearchText, validatePropertyValue } from "./engine";
import { DatabaseError, parseRowPropsJson, parseSchemaJson } from "./schema-json";
import { DATABASE_LIMITS, type PersonOption, type PropertyValue, type RowProperties } from "./types";

export const NEW_ROW_CONTENT = JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] });

/** 可访问的多维表格（回收站、非多维表格、无权查看一律返回同一错误）；needWrite 时还要求空间编辑权 */
export async function requireDatabase(client: DbClient, user: DocUser, databaseId: string, needWrite: boolean) {
  const r = await getDocAccess(user, databaseId, client);
  if (!r || !r.access.canView || r.doc.deletedAt || r.doc.kind !== "database") {
    throw new DatabaseError(404, "多维表格不存在或没有访问权限");
  }
  if (needWrite && !r.access.canEdit) {
    throw new DatabaseError(403, "没有编辑该多维表格的权限");
  }
  const schemaRow = await client.databaseSchema.findUnique({ where: { documentId: databaseId } });
  if (!schemaRow) {
    throw new DatabaseError(404, "多维表格结构不存在");
  }
  const parsed = parseSchemaJson(schemaRow.properties, schemaRow.views);
  return {
    doc: r.doc,
    access: r.access,
    revision: schemaRow.revision,
    properties: parsed.properties,
    views: parsed.views,
  };
}

export type DatabaseMeta = Awaited<ReturnType<typeof requireDatabase>>;

/** 人员字段可选的成员：能查看该空间的在职同事 */
export function databaseMembers(client: DbClient, meta: Pick<DatabaseMeta, "doc">): Promise<PersonOption[]> {
  return listSpaceMembers(meta.doc.space, client);
}

export function mergeRowText(bodyText: string, propText: string): string {
  return [bodyText, propText].filter(Boolean).join("\n");
}

/** 行文档落库的完整检索文本：正文 + 行属性里的文本 / 选项 / 成员姓名 / 自动编号 */
export async function rowDocumentText(client: DbClient, rowId: string, bodyText: string): Promise<string> {
  const row = await client.document.findUnique({
    where: { id: rowId },
    select: {
      properties: true,
      parent: {
        select: {
          databaseSchema: { select: { properties: true, views: true } },
          space: { include: { members: { select: { userId: true, role: true } } } },
        },
      },
    },
  });
  const schema = row?.parent?.databaseSchema;
  if (!row?.parent || !schema) return bodyText;
  const parsed = parseSchemaJson(schema.properties, schema.views);
  const membersById = new Map((await listSpaceMembers(row.parent.space, client)).map((m) => [m.id, m]));
  return mergeRowText(bodyText, rowSearchText(parsed.properties, parseRowPropsJson(row.properties), membersById));
}

function validateValues(properties: readonly FieldDefinition[], values: Record<string, PropertyValue | null>) {
  const byId = new Map(properties.map((p) => [p.id, p]));
  for (const [propId, val] of Object.entries(values)) {
    const def = byId.get(propId);
    if (!def || def.deletedAt) continue;
    const err = validatePropertyValue(def, val);
    if (err) throw new DatabaseError(422, err, "PROPERTY_INVALID");
  }
}

const liveRowCount = (client: DbClient, databaseId: string) => client.document.count({ where: { parentId: databaseId, kind: "row", deletedAt: null } });

type AutoRow = { id: string; properties: RowProperties };

/**
 * 给一批行补齐自动编号（已有编号的行不覆盖）。
 * 序号按字段与完整前缀分段；首次使用序列时从全表（含回收站行）已有编号取最大值做种子。
 */
export async function assignAutonumbers(
  client: DbClient,
  databaseId: string,
  fields: readonly FieldDefinition[],
  rows: readonly AutoRow[],
  scopePrefixOf?: (field: FieldDefinition, rowId: string) => Promise<string | null> | string | null,
): Promise<Map<string, RowProperties>> {
  const active = fields.filter((p) => !p.deletedAt && p.type === "autonumber");
  const out = new Map<string, RowProperties>();
  if (!active.length || !rows.length) return out;

  let allRowsPromise: Promise<{ properties: string }[]> | null = null;
  const allRows = () => {
    allRowsPromise ??= client.document.findMany({
      where: { parentId: databaseId, kind: "row" },
      select: { properties: true },
    });
    return allRowsPromise;
  };

  for (const field of active) {
    const buckets = new Map<string, { rows: AutoRow[]; key: string; fullPrefix: string; scopePrefix: string | null }>();
    for (const row of rows) {
      const existing = row.properties[field.id];
      if (typeof existing === "string" && existing) continue;
      const scopePrefix = field.autonumber?.scope ? ((await scopePrefixOf?.(field, row.id)) ?? null) : null;
      const fullPrefix = autonumberPrefix(field.autonumber, scopePrefix);
      const key = field.autonumber?.scope
        ? autonumberSequenceKey(`doc:${databaseId}`, field.id, fullPrefix)
        : autonumberSequenceKey(`doc:${databaseId}`, field.id);
      const bucket = buckets.get(key) ?? { rows: [], key, fullPrefix, scopePrefix };
      bucket.rows.push(row);
      buckets.set(key, bucket);
    }

    for (const bucket of buckets.values()) {
      const seed = async () => {
        const values = (await allRows()).map((r) => parseRowPropsJson(r.properties)[field.id]);
        return maxAutonumber(values, bucket.fullPrefix);
      };
      const first = await allocateAutonumbers(client, bucket.key, bucket.rows.length, seed);
      bucket.rows.forEach((row, idx) => {
        const patch = out.get(row.id) ?? {};
        patch[field.id] = formatAutonumber(field.autonumber, first + idx, bucket.scopePrefix);
        out.set(row.id, patch);
      });
    }
  }
  return out;
}

export type NewRowInput = { title?: string; icon?: string | null; properties?: Record<string, PropertyValue | null> };

/** 新增记录：先全部校验（任一条不合法整批拒绝），再按顺序追加到表格末尾；返回新建记录 id */
export async function insertRows(
  client: DbClient,
  user: DocUser,
  databaseId: string,
  inputs: NewRowInput[],
  opts: { origins?: readonly string[] } = {},
): Promise<string[]> {
  const meta = await requireDatabase(client, user, databaseId, true);
  if (!inputs.length) return [];
  if (inputs.length > DATABASE_LIMITS.bulk) throw new DatabaseError(422, `单次最多新增 ${DATABASE_LIMITS.bulk} 行`);
  if ((await liveRowCount(client, databaseId)) + inputs.length > DATABASE_LIMITS.rows) {
    throw new DatabaseError(422, `单个多维表格最多支持 ${DATABASE_LIMITS.rows} 行`);
  }
  for (const input of inputs) validateValues(meta.properties, input.properties ?? {});
  const last = await client.document.findFirst({
    where: { parentId: databaseId, kind: "row", deletedAt: null },
    orderBy: { sortOrder: "desc" },
    select: { sortOrder: true },
  });
  const membersById = new Map((await databaseMembers(client, meta)).map((m) => [m.id, m]));
  const staged = inputs.map((input, idx) => ({
    id: `new:${idx}`,
    input,
    properties: applyRowPatch({}, normalizeRowValues(meta.properties, input.properties ?? {}, opts)),
  }));
  const autoPatches = await assignAutonumbers(client, databaseId, meta.properties, staged);

  let order = (last?.sortOrder ?? -1) + 1;
  const ids: string[] = [];
  for (const row of staged) {
    const rowProps = { ...row.properties, ...(autoPatches.get(row.id) ?? {}) };
    const created = await client.document.create({
      data: {
        spaceId: meta.doc.spaceId,
        parentId: databaseId,
        kind: "row",
        title: (row.input.title ?? "").trim(),
        icon: row.input.icon ?? null,
        content: NEW_ROW_CONTENT,
        text: rowSearchText(meta.properties, rowProps, membersById),
        properties: JSON.stringify(rowProps),
        sortOrder: order++,
        createdById: user.id,
        updatedById: user.id,
      },
      select: { id: true },
    });
    ids.push(created.id);
  }
  return ids;
}

export type RowPatchInput = { title?: string; icon?: string | null; cover?: string | null; properties?: Record<string, PropertyValue | null> };
export type RowState = { title: string; properties: RowProperties };

/** 修改一条记录（属性按字段合并，null / 空值清空该字段）：返回修改前后的标题与属性 */
export async function updateRow(
  client: DbClient,
  user: DocUser,
  databaseId: string,
  rowId: string,
  input: RowPatchInput,
  opts: { origins?: readonly string[] } = {},
): Promise<{ before: RowState; after: RowState }> {
  const meta = await requireDatabase(client, user, databaseId, true);
  const existing = await client.document.findFirst({
    where: { id: rowId, parentId: databaseId, kind: "row", deletedAt: null },
    select: { id: true, title: true, content: true, properties: true },
  });
  if (!existing) throw new DatabaseError(404, "记录不存在");
  const currentProps = parseRowPropsJson(existing.properties);
  let nextProps = currentProps;
  if (input.properties) {
    validateValues(meta.properties, input.properties);
    nextProps = applyRowPatch(currentProps, normalizeRowValues(meta.properties, input.properties, opts));
  }
  const membersById = new Map((await databaseMembers(client, meta)).map((m) => [m.id, m]));
  const bodyText = extractText(parseContent(existing.content));
  const propText = rowSearchText(meta.properties, nextProps, membersById);
  const title = input.title !== undefined ? input.title.trim() : existing.title;
  await client.document.update({
    where: { id: rowId },
    data: {
      ...(input.title !== undefined ? { title } : {}),
      ...(input.icon !== undefined ? { icon: input.icon || null } : {}),
      ...(input.cover !== undefined ? { cover: input.cover || null } : {}),
      ...(input.properties !== undefined ? { properties: JSON.stringify(nextProps) } : {}),
      text: mergeRowText(bodyText, propText),
      updatedById: user.id,
    },
  });
  return { before: { title: existing.title, properties: currentProps }, after: { title, properties: nextProps } };
}

/** 记录移入回收站（软删除，最多一批 bulk 条）：返回实际删除的条数 */
export async function trashRows(client: DbClient, user: DocUser, databaseId: string, rowIds: string[]): Promise<number> {
  await requireDatabase(client, user, databaseId, true);
  const unique = [...new Set(rowIds)].slice(0, DATABASE_LIMITS.bulk);
  if (!unique.length) return 0;
  const res = await client.document.updateMany({
    where: { id: { in: unique }, parentId: databaseId, kind: "row", deletedAt: null },
    data: { deletedAt: new Date(), updatedById: user.id },
  });
  return res.count;
}

export type LiveRow = { id: string; title: string; properties: RowProperties; updatedAt: Date };

/** 表格中未删除的记录（只含存储值，不含公式 / 汇总 / 关联的计算结果） */
export async function liveRows(client: DbClient, databaseId: string, where: { ids?: string[]; title?: string } = {}): Promise<LiveRow[]> {
  const rows = await client.document.findMany({
    where: {
      parentId: databaseId,
      kind: "row",
      deletedAt: null,
      ...(where.ids ? { id: { in: where.ids } } : {}),
      ...(where.title ? { title: { contains: where.title } } : {}),
    },
    orderBy: [{ sortOrder: "asc" }, { createdAt: "asc" }],
    take: DATABASE_LIMITS.rows,
    select: { id: true, title: true, properties: true, updatedAt: true },
  });
  return rows.map((r) => ({ id: r.id, title: r.title, properties: parseRowPropsJson(r.properties), updatedAt: r.updatedAt }));
}
