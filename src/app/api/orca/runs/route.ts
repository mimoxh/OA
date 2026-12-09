import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { listV3Runs } from "@/lib/orca/v3/workers-view";
export const dynamic = "force-dynamic";
export async function GET() {
  try { const user = await getCurrentUser(); if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录"); return Response.json({ runs: await listV3Runs(db, user) }, { headers: { "Cache-Control": "no-store" } }); } catch (err) { return orcaErrorResponse(err); }
}
