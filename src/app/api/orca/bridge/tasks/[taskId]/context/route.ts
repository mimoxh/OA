import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { buildBridgeTaskContext } from "@/lib/orca/task-loop";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    const { taskId } = await ctx.params;
    const commandId = req.nextUrl.searchParams.get("commandId");
    const context = await buildBridgeTaskContext(db, node, taskId, commandId);
    return Response.json(context, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
