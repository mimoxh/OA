import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { replyOrcaBotItem, submitBotItemDecision } from "@/lib/orca/session-chat";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const user = await requireOrcaRouteUser("admin", "reply_bot_item");
    const body = await readOrcaJsonBody(req);

    // v4 新协议：{ botId, itemUid, version, eventId, picks, note }
    if (body.picks !== undefined && typeof body.picks === "object" && !Array.isArray(body.picks)) {
      const botId = typeof body.botId === "string" ? body.botId : "";
      const itemUid = typeof body.itemUid === "string" ? body.itemUid : "";
      if (!botId || !itemUid || typeof body.version !== "number" || !Number.isInteger(body.version) || body.version < 0) {
        throw new OrcaPluginError(400, "invalid_payload", "缺少有效的 botId / itemUid / version");
      }
      const res = await submitBotItemDecision(db, user, {
        botId,
        itemUid,
        version: body.version,
        eventId: body.eventId === undefined ? undefined : typeof body.eventId === "string" ? body.eventId : null,
        picks: body.picks as Record<string, string[]>,
        note: typeof body.note === "string" ? body.note : undefined,
        via: { kind: "admin" },
      });
      return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
    }

    // 过渡兼容旧请求体：{ botId, itemNumber, itemUid?, decisionLabel?, comment?, version? }
    const res = await replyOrcaBotItem(db, user, {
      botId: typeof body.botId === "string" ? body.botId : "",
      itemNumber: typeof body.itemNumber === "number" ? body.itemNumber : Number(body.itemNumber) || undefined,
      itemUid: typeof body.itemUid === "string" ? body.itemUid : undefined,
      eventId: body.eventId === undefined ? undefined : typeof body.eventId === "string" ? body.eventId : null,
      decisionLabel: typeof body.decisionLabel === "string" ? body.decisionLabel : undefined,
      comment: typeof body.comment === "string" ? body.comment : undefined,
      note: typeof body.note === "string" ? body.note : undefined,
      version: typeof body.version === "number" ? body.version : undefined,
    });
    return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
