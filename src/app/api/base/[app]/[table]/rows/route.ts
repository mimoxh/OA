import type { RowInput } from "@/lib/base/core/types";
import { createRow, removeRows, sanitizeScope } from "@/lib/base/server/service";
import { guardBaseApi, handleBaseError, jsonBody, jsonNoStore } from "../../_lib/http";

/** 新建一行：body 为 RowInput，可选 scope（表的固定范围，如 { projectId }）作为新行的默认值 */
export async function POST(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/rows">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const { scope, ...input } = await jsonBody(req);
    const { orcaTakeover, ...row } = await createRow(g.ctx, decodeURIComponent(app), decodeURIComponent(table), input as unknown as RowInput, sanitizeScope(scope));
    return jsonNoStore({ row, ...(orcaTakeover ? { orcaTakeover } : {}) }, 201);
  } catch (e) {
    return handleBaseError(e);
  }
}

export async function DELETE(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/rows">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const body = await jsonBody(req);
    const rowIds = Array.isArray(body.rowIds) ? body.rowIds.filter((x): x is string => typeof x === "string") : [];
    const result = await removeRows(g.ctx, decodeURIComponent(app), decodeURIComponent(table), rowIds);
    return jsonNoStore(result);
  } catch (e) {
    return handleBaseError(e);
  }
}
