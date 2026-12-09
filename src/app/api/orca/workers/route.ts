import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { listV3Workers } from "@/lib/orca/v3/workers-view";
export const dynamic = "force-dynamic";
export async function GET(req: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const sp = req.nextUrl.searchParams;
    const filters = {
      instanceId: sp.get("instanceId") || undefined,
      agent: sp.get("agent") || undefined,
      state: sp.get("state") || undefined,
      orcaProjectId: sp.get("orcaProjectId") || undefined,
      botId: sp.get("botId") || undefined,
      itemUid: sp.get("itemUid") || undefined,
      runId: sp.get("runId") || undefined,
      q: sp.get("q") || undefined,
    };
    return Response.json({ workers: await listV3Workers(db, user, filters) }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) { return orcaErrorResponse(err); }
}
