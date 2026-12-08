import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { listRawRepos } from "@/lib/orca/service";

export const dynamic = "force-dynamic";

export async function GET(req: NextRequest) {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const sp = req.nextUrl.searchParams;
    const bound = sp.get("bound");
    const repos = await listRawRepos(db, user, {
      hostId: sp.get("hostId") || undefined,
      bound: bound === "bound" || bound === "unbound" ? bound : "all",
      q: sp.get("q") || undefined,
    });
    return Response.json({ repos }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
