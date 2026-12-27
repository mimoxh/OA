import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { readBridgeJson } from "@/lib/orca/bridge-body";
import { bridgeItemSyncSchema, syncBridgeItems } from "@/lib/orca/bridge-item-sync";
import { loadBridgeActor } from "@/lib/orca/bridge-tasks";
import { parseBridgePayload } from "@/lib/orca/bridge-task-writes";
import { orcaErrorResponse } from "@/lib/orca/guard";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    const actor = await loadBridgeActor(db, node);
    const input = parseBridgePayload(bridgeItemSyncSchema, await readBridgeJson(req, "事项同步请求体"));
    return Response.json({ ok: true, results: await syncBridgeItems(db, node, input.items, actor) }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
