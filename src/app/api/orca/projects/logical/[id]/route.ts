import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { getLogicalProject } from "@/lib/orca/v3/projects-view";
export const dynamic = "force-dynamic";
export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    return Response.json(await getLogicalProject(db, user, (await ctx.params).id), { headers: { "Cache-Control": "no-store" } });
  } catch (err) { return orcaErrorResponse(err); }
}
