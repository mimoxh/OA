import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { exchangeBridgePairCode } from "@/lib/orca/bridge";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";

export const dynamic = "force-dynamic";

function clientIp(req: NextRequest): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim() || "unknown";
  return req.headers.get("x-real-ip")?.trim() || "local";
}

export async function POST(req: NextRequest) {
  try {
    await assertOrcaPluginEnabled(db);
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      throw new OrcaPluginError(400, "invalid_json", "请求体不是合法的 JSON");
    }
    const result = await exchangeBridgePairCode(db, body, { rateKey: clientIp(req) });
    return Response.json({ ok: true, ...result }, { status: 200, headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
