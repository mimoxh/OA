import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { claimOrcaCommands } from "@/lib/orca/commands";
import { recordV3InstanceHeartbeat } from "@/lib/orca/v3/ingest";
import { MAX_BRIDGE_COMMAND_BYTES, readLimitedBody } from "@/lib/orca/bridge-body";
import { orcaErrorResponse } from "@/lib/orca/guard";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    const raw = await readLimitedBody(req, MAX_BRIDGE_COMMAND_BYTES, "领取请求体");
    let body: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
    } catch {
      // empty body allowed
    }
    const hostIds = Array.isArray(body.hostIds)
      ? body.hostIds.filter((x): x is string => typeof x === "string" && x.trim().length > 0).slice(0, 32)
      : undefined;
    const limit = typeof body.limit === "number" ? body.limit : undefined;
    const leaseMs = typeof body.leaseMs === "number" ? body.leaseMs : undefined;
    let needsInventory = false;
    if (body.protocolVersion === 3 && body.installationId !== undefined) {
      const heartbeat = await recordV3InstanceHeartbeat(db, node, {
        installationId: body.installationId as string,
        runtimeId: typeof body.runtimeId === "string" ? body.runtimeId : null,
        bridgeVersion: typeof body.bridgeVersion === "string" ? body.bridgeVersion : null,
      });
      const inst = heartbeat.instance;
      needsInventory = !inst.lastInventoryAt || Boolean(inst.runtimeChangedAt && inst.runtimeChangedAt > inst.lastInventoryAt);
    }
    const commands = await claimOrcaCommands(db, node, { hostIds, limit, leaseMs });
    return Response.json({ ok: true, commands, needsInventory }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
