import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { renameProject } from "@/lib/orca/v3/projects";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest) {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const b = await req.json() as { projectId?: unknown; name?: unknown };
    const result = await renameProject(db, user, String(b.projectId ?? ""), typeof b.name === "string" ? b.name : null);
    return Response.json({ ok: true, result });
  } catch (e) {
    return orcaErrorResponse(e);
  }
}
