import { revalidatePath } from "next/cache";
import type { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { orcaErrorResponse } from "@/lib/orca/guard";
import { readOrcaJsonBody, requireOrcaRouteUser } from "@/lib/orca/route-guard";
import { bindLogicalProject } from "@/lib/orca/v3/write-actions";

export const dynamic = "force-dynamic";

export async function POST(req: NextRequest, ctx: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireOrcaRouteUser("user", "logical_project_bind");
    const body = await readOrcaJsonBody(req);
    const result = await bindLogicalProject(db, user, (await ctx.params).id, body);
    revalidatePath(`/pms/projects/${result.projectId}`);
    revalidatePath("/pms/projects");
    revalidatePath("/orca");
    return Response.json(result);
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
