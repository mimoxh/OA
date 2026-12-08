import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, assertOrcaView, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { canViewProject } from "@/lib/pms/access";
import { getProjectOrcaSummary } from "@/lib/orca/service";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, ctx: { params: Promise<{ projectId: string }> }) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    await assertOrcaView(db, user, "api:project_orca");
    const { projectId } = await ctx.params;
    if (!(await canViewProject(user, projectId, db))) {
      throw new OrcaPluginError(403, "forbidden", "没有访问该项目的权限");
    }
    const summary = await getProjectOrcaSummary(db, user, projectId);
    return Response.json(summary, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
