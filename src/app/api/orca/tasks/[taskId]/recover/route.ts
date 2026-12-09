import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertCanApproveOrMergeOrcaTask, assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { cleanupOrcaRunWorktree, resumeOrcaRunStep } from "@/lib/orca/task-loop";
import { z } from "zod";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ action: z.enum(["retry_step", "cleanup_worktree"]) });

/** E11：单步续跑（FINALIZE checkpoint）/ 残留工作区清理。 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const { taskId } = await ctx.params;
    const body = await req.json().catch(() => null);
    const parsed = bodySchema.safeParse(body);
    if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", "action 必须是 retry_step 或 cleanup_worktree");
    const run = await db.taskOrcaRun.findUnique({ where: { taskId }, include: { task: { select: { id: true, projectId: true, reporterId: true } } } });
    if (!run) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");
    await assertCanApproveOrMergeOrcaTask(db, user, run.task, `orca_recover_${parsed.data.action}`);
    const res = parsed.data.action === "cleanup_worktree"
      ? await cleanupOrcaRunWorktree(db, user, taskId)
      : await resumeOrcaRunStep(db, user, taskId);
    return Response.json(res);
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
