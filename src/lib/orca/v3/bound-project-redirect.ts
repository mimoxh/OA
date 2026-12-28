/**
 * 旧的 /orca 项目详情链接：逻辑项目已绑定 OA 项目时，内容都在项目应用的「代码与 Orca」里，跳过去。
 * 未绑定、或查看者看不到所绑定的 OA 项目时返回 null，留在 /orca（不透露绑定到哪）。
 */
import type { DbClient } from "@/lib/db";
import { hasPmsView, isOrcaPluginEnabled, isPmsAppEnabled, type OrcaActor } from "@/lib/orca/guard";
import { canAccessLogicalProject, canSeeOaProject, resolveV3Access } from "./access";
import { boundProjectHref, parseOrcaNav } from "./ui-shared";

export async function resolveBoundProjectRedirect(client: DbClient, user: OrcaActor, searchParams: Record<string, string | string[] | undefined>): Promise<string | null> {
  const nav = parseOrcaNav(searchParams);
  if (!nav.project || !hasPmsView(user) || !(await isOrcaPluginEnabled(client)) || !(await isPmsAppEnabled(client))) return null;
  const access = await resolveV3Access(client, user);
  if (!canAccessLogicalProject(access, nav.project)) return null;
  const bindings = await client.projectOrcaBinding.findMany({
    where: { orcaProjectRefId: nav.project },
    orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
    select: { projectId: true },
  });
  return boundProjectHref(bindings.map((b) => ({ projectId: b.projectId, restricted: !canSeeOaProject(access, b.projectId) })), nav.session);
}
