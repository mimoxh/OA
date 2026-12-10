import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const sp = req.nextUrl.searchParams;
    const scope = sp.get("scope");
    const limit = Number(sp.get("limit") || "40");
    const offset = Number(sp.get("offset") || "0");
    const data = await listV3Sessions(db, user, {
      q: sp.get("q") || undefined,
      cursor: sp.get("cursor") || undefined,
      botId: sp.get("botId") || undefined,
      repoId: sp.get("repoId") || undefined,
      hostId: sp.get("hostId") || undefined,
      instanceId: sp.get("instanceId") || undefined,
      kind: sp.get("kind") || undefined,
      scope: scope === "shared" || scope === "private" ? scope : "all",
      projectId: sp.get("projectId") || undefined,
      orcaProjectId: sp.get("orcaProjectId") || undefined,
      limit: Number.isFinite(limit) ? limit : 40,
      offset: Number.isFinite(offset) ? offset : 0,
    });
    return Response.json(data, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
