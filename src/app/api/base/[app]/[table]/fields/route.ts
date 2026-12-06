import { saveFields } from "@/lib/base/server/service";
import { guardBaseApi, handleBaseError, jsonBody, jsonNoStore } from "../../_lib/http";

export async function PATCH(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/fields">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const body = await jsonBody(req);
    const payload = await saveFields(g.ctx, decodeURIComponent(app), decodeURIComponent(table), body);
    return jsonNoStore(payload);
  } catch (e) {
    return handleBaseError(e);
  }
}
