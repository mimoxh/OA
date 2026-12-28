import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { loadDispatchTasks } from "@/lib/orca/v3/project-tasks";

export const dynamic = "force-dynamic";

/** 项目「代码与 Orca」右侧派单列：本项目未完成的任务、处理它们的 Bot，以及可派的项目 Bot */
export async function GET(_req: NextRequest, ctx: { params: Promise<{ projectId: string }> }) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const { projectId } = await ctx.params;
    return Response.json(await loadDispatchTasks(db, user, projectId), { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
