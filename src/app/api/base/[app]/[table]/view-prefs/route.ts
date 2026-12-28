import { resetViewPrefsFor, saveViewPrefsFor } from "@/lib/base/server/service";
import { guardBaseApi, handleBaseError, jsonBody, jsonNoStore } from "../../_lib/http";

export async function PUT(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/view-prefs">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const body = await jsonBody(req);
    const result = await saveViewPrefsFor(g.ctx, decodeURIComponent(app), decodeURIComponent(table), body);
    return jsonNoStore(result);
  } catch (e) {
    return handleBaseError(e);
  }
}

export async function DELETE(_req: Request, ctx: RouteContext<"/api/base/[app]/[table]/view-prefs">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const result = await resetViewPrefsFor(g.ctx, decodeURIComponent(app), decodeURIComponent(table));
    return jsonNoStore(result);
  } catch (e) {
    return handleBaseError(e);
  }
}
