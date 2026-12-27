import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { readBridgeJson } from "@/lib/orca/bridge-body";
import { loadBridgeActor } from "@/lib/orca/bridge-tasks";
import { addBridgeTaskComment, bridgeCommentSchema, parseBridgePayload } from "@/lib/orca/bridge-task-writes";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { ORCA_SOURCE } from "@/lib/orca/task-origin";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    await loadBridgeActor(db, node);
    const { taskId } = await ctx.params;
    const input = parseBridgePayload(bridgeCommentSchema, await readBridgeJson(req, "评论请求体"));
    const { result, user } = await addBridgeTaskComment(db, node, taskId, input);
    return Response.json(
      { comment: { id: result.commentId, authorName: user.name, content: result.content, createdAt: result.createdAt.toISOString(), source: ORCA_SOURCE } },
      { status: 201, headers: { "Cache-Control": "no-store" } },
    );
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
