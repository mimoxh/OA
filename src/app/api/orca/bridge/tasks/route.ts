import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { readBridgeJson } from "@/lib/orca/bridge-body";
import { loadBridgeActor, listBridgeTasks, loadBridgeTaskDetail } from "@/lib/orca/bridge-tasks";
import { bridgeCreateSchema, createBridgeTask, parseBridgePayload } from "@/lib/orca/bridge-task-writes";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { requestSearchParams } from "@/lib/url/query";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    return Response.json(await listBridgeTasks(db, node, requestSearchParams(req)), { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}

export async function POST(req: NextRequest) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    await loadBridgeActor(db, node);
    const input = parseBridgePayload(bridgeCreateSchema, await readBridgeJson(req, "任务创建请求体"));
    const { result, user } = await createBridgeTask(db, node, input);
    const task = await loadBridgeTaskDetail(db, user, result.taskId);
    return Response.json({ task, created: result.created }, { status: result.created ? 201 : 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
