import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { replyOrcaBotItem } from "@/lib/orca/session-chat";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const user = await requireOrcaRouteUser("admin", "reply_bot_item");
    const body = await readOrcaJsonBody(req);
    const res = await replyOrcaBotItem(db, user, {
      botId: typeof body.botId === "string" ? body.botId : "",
      itemNumber: Number(body.itemNumber),
      itemUid: typeof body.itemUid === "string" ? body.itemUid : undefined,
      decisionLabel: typeof body.decisionLabel === "string" ? body.decisionLabel : undefined,
      comment: typeof body.comment === "string" ? body.comment : undefined,
      version: typeof body.version === "number" ? body.version : undefined,
    });
    return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
