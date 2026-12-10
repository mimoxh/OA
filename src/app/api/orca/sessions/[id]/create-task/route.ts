import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { convertSessionToTask, type ConvertSessionToTaskInput } from "@/lib/orca/session-chat";
import { getSessionDetail } from "@/lib/orca/service";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await ctx.params;
    const user = await requireOrcaRouteUser("view", `session_create_task:${id}`);
    await getSessionDetail(db, user, id, { limit: 1, offset: 0 });
    const body = (await readOrcaJsonBody(req)) as unknown as ConvertSessionToTaskInput;
    const res = await convertSessionToTask(db, user, id, body);
    return Response.json({ ok: true, ...res }, { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
