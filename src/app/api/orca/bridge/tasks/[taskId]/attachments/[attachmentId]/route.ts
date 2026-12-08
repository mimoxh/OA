import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { streamBridgeTaskAttachment } from "@/lib/orca/task-loop";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest, ctx: { params: Promise<{ taskId: string; attachmentId: string }> }) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    const { taskId, attachmentId } = await ctx.params;
    const commandId = req.nextUrl.searchParams.get("commandId");
    return await streamBridgeTaskAttachment(db, node, taskId, attachmentId, commandId);
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
