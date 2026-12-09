import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { listV3Bots } from "@/lib/orca/v3/bots-view";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const sp = req.nextUrl.searchParams;
    const bots = await listV3Bots(db, user, {
      hostId: sp.get("hostId") || undefined,
      roleTag: sp.get("roleTag") || undefined,
    });
    return Response.json({ bots }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
