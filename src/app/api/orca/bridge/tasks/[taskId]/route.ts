import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { loadBridgeActor, loadBridgeTaskDetail } from "@/lib/orca/bridge-tasks";
import { orcaErrorResponse } from "@/lib/orca/guard";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    const actor = await loadBridgeActor(db, node);
    const { taskId } = await ctx.params;
    return Response.json({ task: await loadBridgeTaskDetail(db, actor.user, taskId) }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
