import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { enqueueLaunchWorkspace } from "@/lib/orca/v3/write-actions";
export const dynamic = "force-dynamic";
export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try { const user = await getCurrentUser(); if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录"); return Response.json({ ok: true, ...(await enqueueLaunchWorkspace(db, user, (await ctx.params).id, await req.json())) }); } catch (e) { return orcaErrorResponse(e); }
}
