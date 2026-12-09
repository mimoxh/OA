import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { decideSuggestion } from "@/lib/orca/v3/projects";
export const dynamic = "force-dynamic";
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const b = await req.json().catch(() => null);
    if (!b || (b.decision !== "ACCEPT" && b.decision !== "IGNORE")) throw new OrcaPluginError(400, "invalid_payload", "decision 必须是 ACCEPT 或 IGNORE");
    return Response.json({ ok: true, result: await decideSuggestion(db, user, (await ctx.params).id, b.decision) });
  } catch (e) { return orcaErrorResponse(e); }
}
