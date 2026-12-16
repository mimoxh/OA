import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { invalidateOrcaCatalogCache } from "@/lib/im/orca-catalog-service";
import { authenticateBridgeNode, ingestBridgeSync, MAX_BRIDGE_SYNC_BYTES } from "@/lib/orca/bridge";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { publishOrcaSessionStateChanges } from "@/lib/orca/session-chat";
import { readLimitedBody } from "@/lib/orca/bridge-body";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    const raw = await readLimitedBody(req, MAX_BRIDGE_SYNC_BYTES, "同步请求体");
    let body: unknown;
    try {
      body = JSON.parse(raw);
    } catch {
      throw new OrcaPluginError(400, "invalid_json", "同步请求体不是合法的 JSON");
    }
    const stats =
      body && typeof body === "object" && !Array.isArray(body) && (body as { protocolVersion?: unknown }).protocolVersion === 3
        ? await ingestBridgeSyncV3(db, node, body)
        : await ingestBridgeSync(db, node, body);
    if (stats.catalogSnapshotsUpdated > 0) invalidateOrcaCatalogCache();
    // 既有会话状态分层发生变化（含翻转为关闭态）：广播 orca.session.updated，空闲停留的会话页立即切换（失败不影响同步结果）
    const { closedSessionIds, stateChangedSessionIds, ...publicStats } = stats;
    const changedIds = [...new Set([...(closedSessionIds ?? []), ...(stateChangedSessionIds ?? [])])];
    if (changedIds.length) await publishOrcaSessionStateChanges(db, changedIds).catch(() => 0);
    return Response.json({ ok: true, ...publicStats }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
