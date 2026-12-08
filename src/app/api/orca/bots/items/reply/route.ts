import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { replyOrcaBotItem } from "@/lib/orca/session-chat";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    let body: { botId?: string; itemNumber?: number; itemUid?: string; decisionLabel?: string; comment?: string } = {};
    try {
      body = (await req.json()) as typeof body;
    } catch {
      throw new OrcaPluginError(400, "invalid_json", "请求体不是合法的 JSON");
    }
    const res = await replyOrcaBotItem(db, user, {
      botId: body.botId ?? "",
      itemNumber: Number(body.itemNumber),
      itemUid: body.itemUid,
      decisionLabel: body.decisionLabel,
      comment: body.comment,
    });
    return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
