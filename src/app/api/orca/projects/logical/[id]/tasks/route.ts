import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { loadLogicalProjectTasks } from "@/lib/orca/v3/project-tasks";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const { id } = await ctx.params;
    return Response.json(await loadLogicalProjectTasks(db, user, id), {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
