import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { listLogicalProjects } from "@/lib/orca/v3/projects-view";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    const projects = await listLogicalProjects(db, user);
    return Response.json({ projects }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) { return orcaErrorResponse(err); }
}
