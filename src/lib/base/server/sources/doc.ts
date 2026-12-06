/**
 * 云文档多维表格（tableKind = "doc"）的行源：tableRef 是多维表格文档 id，行是它下面 kind = "row" 的文档。
 * 可见性沿用云文档的空间权限；写入走多维表格记录服务（lib/docs/database/rows），校验与页面、AI 动作一致。
 */
import { getDisabledApps } from "@/lib/apps-store";
import type { RowDTO } from "@/lib/base/core/types";
import { visibleSpaceWhere, type DocUser } from "@/lib/docs/access";
import { databaseMembers, insertRows, requireDatabase, trashRows, updateRow, type RowPatchInput } from "@/lib/docs/database/rows";
import { DatabaseError, parseRowPropsJson } from "@/lib/docs/database/schema-json";
import { DATABASE_LIMITS } from "@/lib/docs/database/types";
import { BaseError, BaseNotImplementedError, type BaseContext, type RowSource } from "../source";

const CHUNK = 500;

function docUser(ctx: BaseContext): DocUser {
  return { id: ctx.user.id, permissions: [...ctx.user.permissions] };
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

const hasRelations = (relations: Record<string, string[]> | undefined) => !!relations && Object.keys(relations).length > 0;

export const docRowSource: RowSource = {
  kind: "doc",

  async loadTable(ctx, tableRef) {
    let meta;
    try {
      meta = await requireDatabase(ctx.client, docUser(ctx), tableRef, false);
    } catch (e) {
      if (e instanceof DatabaseError && e.status === 404) return null;
      throw e;
    }
    return {
      table: {
        tableKind: "doc",
        tableRef,
        name: meta.doc.title,
        icon: meta.doc.icon,
        source: "doc",
        entityKey: null,
        appKey: null,
        fields: meta.properties,
        revision: meta.revision,
        rowAcl: {},
        canWrite: meta.access.canEdit,
        canManage: meta.access.canEdit,
      },
      views: meta.views,
      members: await databaseMembers(ctx.client, meta),
    };
  },

  async query() {
    throw new BaseNotImplementedError("云文档多维表格的分页查询");
  },

  /** 只含存储值；关联、公式、汇总的计算结果不在这里返回 */
  async getRows(ctx, tableRef, rowIds) {
    const visible = await docRowSource.filterVisibleRowIds(ctx, tableRef, rowIds);
    const byId = new Map<string, RowDTO>();
    for (const ids of chunks(visible)) {
      const docs = await ctx.client.document.findMany({
        where: { id: { in: ids } },
        select: { id: true, title: true, icon: true, cover: true, sortOrder: true, properties: true, createdAt: true, updatedAt: true },
      });
      for (const d of docs) {
        byId.set(d.id, {
          id: d.id,
          title: d.title,
          icon: d.icon,
          cover: d.cover,
          sortOrder: d.sortOrder,
          properties: parseRowPropsJson(d.properties),
          createdAt: d.createdAt.toISOString(),
          updatedAt: d.updatedAt.toISOString(),
          relations: {},
          computed: {},
        });
      }
    }
    return visible.flatMap((id) => byId.get(id) ?? []);
  },

  async filterVisibleRowIds(ctx, tableRef, rowIds) {
    const unique = [...new Set(rowIds)];
    if (!unique.length) return [];
    if ((await getDisabledApps(ctx.client)).has("docs")) return [];
    const space = visibleSpaceWhere(docUser(ctx));
    const visible = new Set<string>();
    for (const ids of chunks(unique)) {
      const rows = await ctx.client.document.findMany({
        where: {
          id: { in: ids },
          kind: "row",
          deletedAt: null,
          parentId: tableRef,
          space,
          parent: { is: { kind: "database", deletedAt: null, space } },
        },
        select: { id: true },
      });
      for (const r of rows) visible.add(r.id);
    }
    return unique.filter((id) => visible.has(id));
  },

  async create(ctx, tableRef, input) {
    if (hasRelations(input.relations)) throw new BaseNotImplementedError("新增记录时同时设置关联");
    const [id] = await insertRows(ctx.client, docUser(ctx), tableRef, [{ title: input.title, icon: input.icon, properties: input.properties }]);
    const [row] = await docRowSource.getRows(ctx, tableRef, [id]);
    if (!row) throw new BaseError(404, "记录不存在");
    return row;
  },

  async update(ctx, tableRef, rowId, patch) {
    if (hasRelations(patch.relations)) throw new BaseNotImplementedError("修改记录时同时设置关联");
    const input: RowPatchInput = {};
    if (patch.title !== undefined) input.title = patch.title;
    if (patch.icon !== undefined) input.icon = patch.icon;
    if (patch.cover !== undefined) input.cover = patch.cover;
    if (patch.properties !== undefined) input.properties = patch.properties;
    await updateRow(ctx.client, docUser(ctx), tableRef, rowId, input);
    const [row] = await docRowSource.getRows(ctx, tableRef, [rowId]);
    if (!row) throw new BaseError(404, "记录不存在");
    return row;
  },

  async remove(ctx, tableRef, rowIds) {
    const user = docUser(ctx);
    await requireDatabase(ctx.client, user, tableRef, true);
    const unique = [...new Set(rowIds)];
    if (unique.length > DATABASE_LIMITS.bulk) throw new BaseError(422, `单次最多删除 ${DATABASE_LIMITS.bulk} 行`);
    if (!unique.length) return [];
    const live = await ctx.client.document.findMany({
      where: { id: { in: unique }, parentId: tableRef, kind: "row", deletedAt: null },
      select: { id: true },
    });
    const ids = live.map((r) => r.id);
    await trashRows(ctx.client, user, tableRef, ids);
    const liveIds = new Set(ids);
    return unique.filter((id) => liveIds.has(id));
  },

  rowHref(_tableRef, row) {
    return `/docs/${row.id}`;
  },
};
