import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { renameProject } from "@/lib/orca/v3/projects";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const user = await requireOrcaRouteUser("admin", "orca_project_rename");
    const b = await readOrcaJsonBody(req);
    const result = await renameProject(db, user, String(b.projectId ?? ""), typeof b.name === "string" ? b.name : null);
    return Response.json({ ok: true, result });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}
