/**
 * 列设置的读写。沿用多维表格视图偏好的存法：BaseView 里一人一表一行 scope="prefs"，不需要迁移。
 * tableKind 固定写 "list"；它不在 TABLE_KINDS 里，多维表格的接口读不到这些行，也不接受这个值。
 */
import type { DbClient } from "@/lib/db";
import { applyColumnPrefs, keepWithheldColumns, parseColumnPrefs, readColumnPrefs, type ColumnPrefs } from "./column-prefs";
import { permittedColumns, type ColumnState, type ListDef, type ListViewer } from "./define";

const KIND = "list";
const rowId = (listId: string, userId: string) => `prefs:${KIND}:${listId}:${userId}`;

export class ListError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function storedPrefs(client: DbClient, listId: string, userId: string): Promise<ColumnPrefs | null> {
  const row = await client.baseView.findUnique({ where: { id: rowId(listId, userId) }, select: { config: true } });
  if (!row) return null;
  try {
    return readColumnPrefs(JSON.parse(row.config));
  } catch {
    return null;
  }
}

/** 本人能看到的全部列，按个人顺序，带显隐 */
export async function loadColumns<Row, Filter>(client: DbClient, user: ListViewer, def: ListDef<Row, Filter>, filter: Filter): Promise<ColumnState[]> {
  const columns = permittedColumns(def, user, filter).map(({ id, name, kind, locked = false, defaultHidden = false }) => ({ id, name, kind, locked, defaultHidden }));
  return applyColumnPrefs(columns, await storedPrefs(client, def.id, user.id));
}

export async function saveColumnPrefs<Row, Filter>(client: DbClient, user: ListViewer, def: ListDef<Row, Filter>, raw: unknown): Promise<void> {
  const permitted = permittedColumns(def, user);
  let prefs: ColumnPrefs;
  try {
    prefs = parseColumnPrefs(raw, permitted);
  } catch (e) {
    throw new ListError(422, e instanceof Error ? e.message : "列设置格式不正确");
  }
  const withheld = new Set(def.columns.map((c) => c.id).filter((id) => !permitted.some((c) => c.id === id)));
  if (withheld.size) prefs = keepWithheldColumns(prefs, await storedPrefs(client, def.id, user.id), withheld);
  const id = rowId(def.id, user.id);
  const config = JSON.stringify({ v: 1, ...prefs });
  const data = { tableKind: KIND, tableRef: def.id, name: "列设置", type: "table", scope: "prefs", ownerId: user.id, config, sortOrder: 0 };
  try {
    await client.baseView.upsert({ where: { id }, create: { id, ...data }, update: { config } });
  } catch {
    // 并发首次保存会撞同一个 id，改为更新重试，仍只留一行
    await client.baseView.update({ where: { id }, data: { config } });
  }
}

export async function resetColumnPrefs(client: DbClient, userId: string, listId: string): Promise<void> {
  await client.baseView.deleteMany({ where: { id: rowId(listId, userId), scope: "prefs" } });
}
