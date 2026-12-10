import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { getV3Bot } from "@/lib/orca/v3/bots-view";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const sp = req.nextUrl.searchParams;
    const itemsParam = sp.get("items");
    const items = itemsParam === "closed" || itemsParam === "all" ? itemsParam : "open";
    const cursor = sp.get("cursor") || null;
    const rawLimit = Number(sp.get("limit") || "20");
    const limit = Number.isFinite(rawLimit) ? rawLimit : 20;
    return Response.json(await getV3Bot(db, user, (await ctx.params).id, { items, cursor, limit }), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
