import { serializeCsv, type CsvCell } from "@/lib/base/core/csv";
import type { DbClient } from "@/lib/db";
import { round2 } from "@/lib/erp/params";
import { formatDate } from "@/lib/format";
import { audit } from "@/lib/services/notify";
import { permittedColumns, type ListColumn, type ListDef, type ListViewer } from "./define";
import { ListError, loadColumns } from "./prefs";

/** 超过时拒绝而不是截断：截断的文件看起来是完整的 */
export const EXPORT_MAX_ROWS = 20_000;

/** 不属于筛选的参数 */
const OWN_PARAMS = ["cols", "check"];

function csvCell(column: ListColumn, row: unknown): CsvCell {
  const v = column.value(row);
  if (v === null || v === undefined || v === "") return null;
  if (column.kind === "money") return round2(Number(v));
  if (column.kind === "number") return Number(v);
  return column.kind === "date" ? formatDate(v) : String(v);
}

/** 要导出的列：params.cols 是屏幕上的列与顺序；不认识的和没有权限的忽略，主列总在 */
async function pickColumns(client: DbClient, user: ListViewer, def: ListDef, filter: unknown, cols: string | null): Promise<ListColumn[]> {
  const byId = new Map(permittedColumns(def, user, filter).map((c) => [c.id, c]));
  const wanted = cols ? cols.split(",") : (await loadColumns(client, user, def, filter)).filter((c) => c.visible).map((c) => c.id);
  const missing = [...byId.values()].filter((c) => c.locked && !wanted.includes(c.id)).map((c) => c.id);
  return [...new Set([...missing, ...wanted])].flatMap((id) => byId.get(id) ?? []);
}

/** 按当前筛选、可见列与数据范围导出。check 只检查能否导出：不生成内容，也不写审计 */
export async function exportList(
  client: DbClient,
  user: ListViewer,
  def: ListDef,
  params: URLSearchParams,
  { maxRows = EXPORT_MAX_ROWS, check = false }: { maxRows?: number; check?: boolean } = {},
): Promise<{ filename: string; csv: string } | null> {
  const filter = def.parse(Object.fromEntries(params));
  const rows = await def.load(client, user, filter, maxRows + 1);
  if (rows.length > maxRows) throw new ListError(422, `符合条件的记录超过 ${maxRows.toLocaleString("en-US")} 条，请缩小筛选范围后再导出`);
  if (check) return null;
  const columns = await pickColumns(client, user, def, filter, params.get("cols"));
  const csv = serializeCsv(columns.map((c) => c.name), rows.map((r) => columns.map((c) => csvCell(c, r))));
  const filters = [...params].filter(([k, v]) => v && !OWN_PARAMS.includes(k)).map(([k, v]) => `${k}=${v.slice(0, 100)}`);
  await audit(client, {
    entityType: "list",
    entityId: def.id,
    action: "export_csv",
    detail: `${def.title} ${rows.length} 行；列：${columns.map((c) => c.name).join("、")}${filters.length ? `；筛选：${filters.slice(0, 10).join("，")}` : ""}`,
    userId: user.id,
  });
  return { filename: `${def.title}-${formatDate(new Date(), "yyyyMMdd")}.csv`, csv };
}
