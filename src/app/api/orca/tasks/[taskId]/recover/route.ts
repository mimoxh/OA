import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { assertCanApproveOrMergeOrcaTask } from "@/lib/orca/guard";
import { cleanupOrcaRunWorktree, resumeOrcaRunStep } from "@/lib/orca/task-loop";
import { z } from "zod";

export const dynamic = "force-dynamic";

const bodySchema = z.object({ action: z.enum(["retry_step", "cleanup_worktree"]) });

/** E11：单步续跑（FINALIZE checkpoint）/ 残留工作区清理。 */
export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const { taskId } = await ctx.params;
    const user = await requireOrcaRouteUser("member", "orca_recover", { taskId });
    const run = await db.taskOrcaRun.findUnique({ where: { taskId }, include: { task: { select: { id: true, projectId: true, reporterId: true } } } });
    if (!run) throw new OrcaPluginError(404, "run_not_found", "该任务尚未发起 Orca 自动研发流程");
    await assertCanApproveOrMergeOrcaTask(db, user, run.task, "orca_recover");

    const parsed = bodySchema.safeParse(await readOrcaJsonBody(req));
    if (!parsed.success) throw new OrcaPluginError(400, "invalid_payload", "action 必须是 retry_step 或 cleanup_worktree");
    const res = parsed.data.action === "cleanup_worktree"
      ? await cleanupOrcaRunWorktree(db, user, taskId)
      : await resumeOrcaRunStep(db, user, taskId);
    return Response.json(res, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
