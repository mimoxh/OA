import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { splitSetup } from "@/lib/orca/v3/projects";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const user = await requireOrcaRouteUser("admin", "orca_project_split");
    const b = await readOrcaJsonBody(req);
    if (typeof b.setupRef !== "string" || !b.setupRef) throw new OrcaPluginError(400, "invalid_payload", "缺少 setupRef");
    return Response.json({ ok: true, result: await splitSetup(db, user, b.setupRef) });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}
