import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { requestBotConsult } from "@/lib/orca/task-loop";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ taskId: string }> }) {
  try {
    const { taskId } = await ctx.params;
    const user = await requireOrcaRouteUser("dispatch", `bot_consult:${taskId}`, { taskId });
    const body = await readOrcaJsonBody(req);
    const res = await requestBotConsult(db, user, taskId, {
      botId: typeof body.botId === "string" ? body.botId : "",
      prompt: typeof body.prompt === "string" ? body.prompt : "",
    });
    return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
