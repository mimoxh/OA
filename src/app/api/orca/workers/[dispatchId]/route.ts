import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { getV3Worker } from "@/lib/orca/v3/workers-view";
export const dynamic = "force-dynamic";
export async function GET(_req: NextRequest, ctx: { params: Promise<{ dispatchId: string }> }) {
  try { const user = await getCurrentUser(); if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录"); return Response.json(await getV3Worker(db, user, (await ctx.params).dispatchId), { headers: { "Cache-Control": "no-store" } }); } catch (err) { return orcaErrorResponse(err); }
}
