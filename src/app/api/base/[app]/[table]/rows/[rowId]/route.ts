import type { RowPatch } from "@/lib/base/core/types";
import { updateRow } from "@/lib/base/server/service";
import { guardBaseApi, handleBaseError, jsonBody, jsonNoStore } from "../../../_lib/http";

export async function PATCH(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/rows/[rowId]">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table, rowId } = await ctx.params;
    const body = await jsonBody(req);
    const { orcaTakeover, ...row } = await updateRow(g.ctx, decodeURIComponent(app), decodeURIComponent(table), decodeURIComponent(rowId), body as unknown as RowPatch);
    return jsonNoStore({ row, ...(orcaTakeover ? { orcaTakeover } : {}) });
  } catch (e) {
    return handleBaseError(e);
  }
}
