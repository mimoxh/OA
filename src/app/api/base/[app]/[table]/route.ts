import { loadTablePayload } from "@/lib/base/server/service";
import { guardBaseApi, handleBaseError, jsonNoStore } from "../_lib/http";

export async function GET(_req: Request, ctx: RouteContext<"/api/base/[app]/[table]">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const payload = await loadTablePayload(g.ctx, decodeURIComponent(app), decodeURIComponent(table));
    return jsonNoStore(payload);
  } catch (e) {
    return handleBaseError(e);
  }
}
