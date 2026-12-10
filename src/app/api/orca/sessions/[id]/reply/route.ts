import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { sendOrcaSessionMessage } from "@/lib/orca/session-chat";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const user = await requireOrcaRouteUser("admin", `session_reply:${id}`);
    const body = await readOrcaJsonBody(req);
    const res = await sendOrcaSessionMessage(db, user, id, {
      message: typeof body.message === "string" ? body.message : "",
      ...(Array.isArray(body.taskIds)
        ? { taskIds: body.taskIds.filter((x): x is string => typeof x === "string") }
        : {}),
      ...(typeof body.oaProjectId === "string" || body.oaProjectId === null ? { oaProjectId: body.oaProjectId } : {}),
      ...(body.source === "composer" || body.source === "task_drawer" || body.source === "project_view"
        ? { source: body.source }
        : {}),
    });
    return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
