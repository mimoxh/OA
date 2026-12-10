import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { mergeProjects } from "@/lib/orca/v3/projects";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const user = await requireOrcaRouteUser("admin", "orca_project_merge");
    const b = await readOrcaJsonBody(req);
    return Response.json({ ok: true, result: await mergeProjects(db, user, String(b.setupRefA ?? ""), String(b.setupRefB ?? "")) });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}
