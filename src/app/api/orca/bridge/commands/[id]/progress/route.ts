import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { authenticateBridgeNode } from "@/lib/orca/bridge";
import { reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const node = await authenticateBridgeNode(db, req.headers.get("authorization"));
    const { id } = await ctx.params;
    let body: unknown = {};
    try {
      body = await req.json();
    } catch {
      throw new OrcaPluginError(400, "invalid_json", "请求体不是合法的 JSON");
    }
    const res = await reportBridgeCommandProgress(db, node, id, body);
    return Response.json({ ok: true, ...res }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
