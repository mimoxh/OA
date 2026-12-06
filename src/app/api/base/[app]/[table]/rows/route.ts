import type { RowInput } from "@/lib/base/core/types";
import { createRow, removeRows } from "@/lib/base/server/service";
import { guardBaseApi, handleBaseError, jsonBody, jsonNoStore } from "../../_lib/http";

export async function POST(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/rows">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const body = await jsonBody(req);
    const row = await createRow(g.ctx, decodeURIComponent(app), decodeURIComponent(table), body as unknown as RowInput);
    return jsonNoStore({ row }, 201);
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
