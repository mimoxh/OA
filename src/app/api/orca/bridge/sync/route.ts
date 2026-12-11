import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { invalidateOrcaCatalogCache } from "@/lib/im/orca-catalog-service";
import { authenticateBridgeNode, ingestBridgeSync, MAX_BRIDGE_SYNC_BYTES } from "@/lib/orca/bridge";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { publishOrcaSessionsClosed } from "@/lib/orca/session-chat";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";

export const dynamic = "force-dynamic";

async function readLimited(req: Request, max: number): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > max) {
    throw new OrcaPluginError(413, "payload_too_large", `同步请求体超过 ${Math.round(max / (1024 * 1024))} MB 上限`);
  }
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new OrcaPluginError(413, "payload_too_large", `同步请求体超过 ${Math.round(max / (1024 * 1024))} MB 上限`);
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function POST(req: NextRequest) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    const raw = await readLimited(req, MAX_BRIDGE_SYNC_BYTES);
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
    // 既有会话被同步翻转为关闭态：广播 orca.session.updated(state=closed)，空闲停留的会话页立即切只读（失败不影响同步结果）
    const { closedSessionIds, ...publicStats } = stats;
    if (closedSessionIds?.length) await publishOrcaSessionsClosed(db, closedSessionIds).catch(() => 0);
    return Response.json({ ok: true, ...publicStats }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
