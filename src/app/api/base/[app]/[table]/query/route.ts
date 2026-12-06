import { queryRows } from "@/lib/base/server/service";
import { guardBaseApi, handleBaseError, jsonBody, jsonNoStore } from "../../_lib/http";

export async function POST(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/query">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const body = await jsonBody(req);
    const page = await queryRows(g.ctx, decodeURIComponent(app), decodeURIComponent(table), body);
    return jsonNoStore(page);
  } catch (e) {
    return handleBaseError(e);
  }
}
