import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertCanApproveOrMergeOrcaTask, assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { bindBotItemToTask } from "@/lib/orca/v3/bot-led";
import { audit } from "@/lib/services/notify";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const { taskId } = await ctx.params;
    const task = await db.task.findUnique({ where: { id: taskId }, select: { id: true, projectId: true, reporterId: true } });
    if (!task) throw new OrcaPluginError(404, "not_found", "任务不存在");
    await assertCanApproveOrMergeOrcaTask(db, user, task, "bind_bot_item");
    const body = await req.json().catch(() => null) as { itemUid?: unknown; botItemUid?: unknown } | null;
    const itemUid = typeof body?.itemUid === "string" ? body.itemUid : typeof body?.botItemUid === "string" ? body.botItemUid : "";
    if (!itemUid) throw new OrcaPluginError(400, "invalid_payload", "缺少 itemUid");
    const res = await bindBotItemToTask(db, user, taskId, itemUid);
    await audit(db, { entityType: "orca_task_run", entityId: taskId, action: "bind_bot_item", detail: `手动绑定 Bot 工作项 ${itemUid}`, userId: user.id });
    return Response.json({ ok: true, ...res }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
