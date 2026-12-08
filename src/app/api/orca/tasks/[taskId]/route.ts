import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { canViewTask } from "@/lib/pms/task-access";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { getTaskOrcaRun } from "@/lib/orca/task-loop";
import { getProjectOrcaDispatchOptions } from "@/lib/orca/virtual-user";

export const dynamic = "force-dynamic";

export async function GET(_req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const { taskId } = await ctx.params;
    // Minor 11 防线：必须先校验任务可见权限，无权外人一律 404，绝不回显 options.projectId
    if (!(await canViewTask(db, user, taskId))) {
      throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
    }
    const task = await db.task.findUnique({ where: { id: taskId }, select: { id: true, projectId: true } });
    if (!task) throw new OrcaPluginError(404, "not_found", "任务不存在或无权访问");
    const [run, options] = await Promise.all([
      getTaskOrcaRun(db, user, taskId),
      task.projectId ? getProjectOrcaDispatchOptions(db, user, task.projectId) : Promise.resolve(null),
    ]);
    return Response.json({ run, options }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
