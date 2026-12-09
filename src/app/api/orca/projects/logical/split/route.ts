import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { splitSetup } from "@/lib/orca/v3/projects";
export const dynamic = "force-dynamic";
export async function POST(req: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const b = await req.json().catch(() => null);
    if (!b || typeof b.setupRef !== "string" || !b.setupRef) throw new OrcaPluginError(400, "invalid_payload", "缺少 setupRef");
    return Response.json({ ok: true, result: await splitSetup(db, user, b.setupRef) });
  } catch (e) { return orcaErrorResponse(e); }
}
