import { getRows, removeRows } from "@/lib/base/server/service";
import { BaseError } from "@/lib/base/server/source";
import { guardBaseApi, handleBaseError, jsonBody, jsonNoStore } from "../../../_lib/http";

/**
 * 批量行操作：{ action: "get", rowIds } → { rows }（只含可见行，顺序与 rowIds 一致）；
 * { action: "delete", rowIds } → { deleted }（实际删除的行 id）。
 */
export async function POST(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/rows/bulk">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const body = await jsonBody(req);
    const rowIds = Array.isArray(body.rowIds) ? body.rowIds.filter((x): x is string => typeof x === "string") : [];
    const appKey = decodeURIComponent(app);
    const tableKey = decodeURIComponent(table);
    if (body.action === "get") return jsonNoStore({ rows: await getRows(g.ctx, appKey, tableKey, rowIds) });
    if (body.action === "delete") return jsonNoStore(await removeRows(g.ctx, appKey, tableKey, rowIds));
    throw new BaseError(422, "不支持的批量操作");
  } catch (e) {
    return handleBaseError(e);
  }
}
