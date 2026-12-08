import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, assertOrcaView, hasOrcaAdmin, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { listAccessibleBoundProjects, listBridgeNodesAndHosts, listRawBots, listRawRepos } from "@/lib/orca/service";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    await assertOrcaView(db, user, "api:overview");

    if (!hasOrcaAdmin(user)) {
      const projects = await listAccessibleBoundProjects(db, user);
      return Response.json({ mode: "member", projects }, { headers: { "Cache-Control": "no-store" } });
    }

    const [{ nodes, hosts }, repos, bots] = await Promise.all([
      listBridgeNodesAndHosts(db, user),
      listRawRepos(db, user),
      listRawBots(db, user),
    ]);
    return Response.json({ mode: "admin", nodes, hosts, repos, bots }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
