import { db } from "@/lib/db";
import { getCurrentUser } from "@/lib/auth/dal";
import { assertOrcaPluginEnabled, orcaErrorResponse, OrcaPluginError } from "@/lib/orca/guard";
import { loadOwnershipScope } from "@/lib/orca/ownership";
import { listAccessibleBoundProjects, listBridgeNodesAndHosts, listRawBots, listRawRepos } from "@/lib/orca/service";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await assertOrcaPluginEnabled(db);
    const user = await getCurrentUser();
    if (!user) throw new OrcaPluginError(401, "unauthorized", "请先登录");
    // v5：所有权即入场（loader 全部按所有权 ∪ 成员规则过滤）；无资产无权限者自然拿到空态

    const v3 = await loadOrcaOverview(db, user);
    const ownership = await loadOwnershipScope(db, user);
    const isOwner = ownership.ownedNodeIds.size > 0 || ownership.ownedHostIds.size > 0;
    if (!isOwner) {
      const projects = await listAccessibleBoundProjects(db, user);
      return Response.json({ mode: "member", projects, ...v3 }, { headers: { "Cache-Control": "no-store" } });
    }

    const [{ nodes, hosts }, repos, bots] = await Promise.all([
      listBridgeNodesAndHosts(db, user),
      listRawRepos(db, user),
      listRawBots(db, user),
    ]);
    return Response.json({ mode: "admin", nodes, hosts, repos, bots, ...v3 }, { headers: { "Cache-Control": "no-store" } });
  } catch (err) {
    return orcaErrorResponse(err);
  }
}
