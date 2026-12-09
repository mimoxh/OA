import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { reviewQaNeedsReview } from "@/lib/orca/task-loop";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const { taskId } = await ctx.params;
    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new OrcaPluginError(400, "invalid_json", "请求体不是合法的 JSON");
    const res = await reviewQaNeedsReview(db, user, taskId, body as { decision: "PASS" | "BLOCK"; note?: string });
    return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
