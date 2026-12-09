import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { enqueueWorkerAction } from "@/lib/orca/v3/write-actions";
export const dynamic = "force-dynamic";
export async function POST(req: NextRequest, ctx: { params: Promise<{ dispatchId: string }> }) {
  try { const user = await getCurrentUser(); if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录"); const body = await req.json().catch(() => ({})); return Response.json({ ok: true, ...(await enqueueWorkerAction(db, user, (await ctx.params).dispatchId, "retry", body)) }); } catch (e) { return orcaErrorResponse(e); }
}
