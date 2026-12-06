import type { NextRequest } from "next/server";
import { guardDatabaseApi, handleDatabaseError, jsonNoStore } from "@/lib/docs/database/http";
import { searchRelationTargets } from "@/lib/docs/database/server";

export async function GET(req: NextRequest, ctx: RouteContext<"/api/docs/databases/[id]/relation-targets">) {
  const g = await guardDatabaseApi("docs:view");
  if (!g.ok) return g.response;
  try {
    const { id } = await ctx.params;
    const propertyId = req.nextUrl.searchParams.get("propertyId") ?? "";
    if (!propertyId) return jsonNoStore({ error: "请提供关联字段" }, 400);
    const rawLimit = Number(req.nextUrl.searchParams.get("limit") ?? "50");
    const result = await searchRelationTargets(g.user, id, {
      propertyId,
      q: req.nextUrl.searchParams.get("q") ?? undefined,
      limit: rawLimit,
    });
    return jsonNoStore(result);
  } catch (e) {
    return handleDatabaseError(e);
  }
}
