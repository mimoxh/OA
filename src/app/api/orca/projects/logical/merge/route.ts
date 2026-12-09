import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { mergeProjects } from "@/lib/orca/v3/projects";
export const dynamic = "force-dynamic";
export async function POST(req: NextRequest) {
  try { const user = await getCurrentUser(); if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录"); const b = await req.json(); return Response.json({ ok: true, result: await mergeProjects(db, user, String(b.setupRefA ?? ""), String(b.setupRefB ?? "")) }); } catch (e) { return orcaErrorResponse(e); }
}
