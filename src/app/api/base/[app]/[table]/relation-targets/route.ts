import { relationTargets } from "@/lib/base/server/service";
import { BaseError } from "@/lib/base/server/source";
import { guardBaseApi, handleBaseError, jsonNoStore } from "../../_lib/http";

export async function GET(req: Request, ctx: RouteContext<"/api/base/[app]/[table]/relation-targets">) {
  const g = await guardBaseApi();
  if (!g.ok) return g.response;
  try {
    const { app, table } = await ctx.params;
    const url = new URL(req.url);
    const fieldId = url.searchParams.get("fieldId");
    if (!fieldId) throw new BaseError(422, "缺少 fieldId");
    const scope: Record<string, string> = {};
    for (const key of ["projectId", "parentId", "standalone", "taskId"]) {
      const v = url.searchParams.get(key);
      if (v) scope[key] = v;
    }
    const result = await relationTargets(g.ctx, decodeURIComponent(app), decodeURIComponent(table), fieldId, url.searchParams.get("q") ?? "", scope);
    return jsonNoStore(result);
  } catch (e) {
    return handleBaseError(e);
  }
}
