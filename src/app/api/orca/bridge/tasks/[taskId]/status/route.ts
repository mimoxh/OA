import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { readBridgeJson } from "@/lib/orca/bridge-body";
import { loadBridgeActor, loadBridgeTaskDetail } from "@/lib/orca/bridge-tasks";
import { bridgeStatusSchema, parseBridgePayload, updateBridgeTaskStatus } from "@/lib/orca/bridge-task-writes";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { maybeAutoTriggerOrcaForTask } from "@/lib/orca/task-loop";

export const dynamic = "force-dynamic";

export async function PATCH(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    await loadBridgeActor(db, node);
    const { taskId } = await ctx.params;
    const input = parseBridgePayload(bridgeStatusSchema, await readBridgeJson(req, "状态更新请求体"));
    const { result, user } = await updateBridgeTaskStatus(db, node, taskId, input);
    if (result.changed && input.status === "TODO") await maybeAutoTriggerOrcaForTask(db, user, taskId).catch(() => {});
    const task = await loadBridgeTaskDetail(db, user, taskId);
    return Response.json({ task, changed: result.changed }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
