import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import {
  assertOrcaPluginEnabled,
  assertOrcaView,
  hasPmsView,
  isPmsAppEnabled,
  orcaErrorResponse,
  OrcaPluginError,
  recordOrcaDeniedAudit,
} from "@/lib/orca/guard";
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
    if (!hasPmsView(user) || !(await isPmsAppEnabled(db)) || !(await canViewProject(user, projectId, db))) {
      await recordOrcaDeniedAudit(db, user, "orca_binding", projectId, `越权拦截：无权访问项目（projectId: ${projectId}）的 Orca 研发信息`);
      throw new OrcaPluginError(403, "forbidden", "没有访问该项目的权限");
    }
    const summary = await getProjectOrcaSummary(db, user, projectId);
    return Response.json(summary, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
