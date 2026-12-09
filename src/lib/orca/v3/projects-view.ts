import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, assertOrcaView, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { compareSetupBranches } from "@/lib/orca/v3/branch-compare";
import { recentCommitShas } from "@/lib/orca/v3/json-utils";
import { accessibleOrcaProject, cleanRequired, cleanText, resolveV3Access, stripJsonHostPaths } from "@/lib/orca/v3/access";

function arr(raw: string | null | undefined): unknown[] { try { const v = raw ? JSON.parse(raw) : []; return Array.isArray(v) ? v : []; } catch { return []; } }
function branches(raw: string): { name: string; head: string }[] { return arr(raw).filter((x): x is { name: string; head: string } => !!x && typeof x === "object" && typeof (x as {name?:unknown}).name === "string" && typeof (x as {head?:unknown}).head === "string") as never; }
function shas(raw: string): string[] { return recentCommitShas(raw); }

export async function listLogicalProjects(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, "v3_projects");
  const access = await resolveV3Access(client, user);
  const rows = await client.orcaProject.findMany({
    where: { hostSetups: { some: { removedAt: null } } },
    include: { hostSetups: { where: { removedAt: null }, include: { instance: { select: { id: true, name: true } } } } },
    orderBy: [{ lastActivityAt: "desc" }, { displayName: "asc" }],
  });
  return rows.filter((p) => accessibleOrcaProject(access, p.id)).map((p) => ({
    id: p.id,
    projectKey: p.projectKey,
    kind: p.kind,
    displayName: cleanRequired(p.customName || p.displayName),
    aliases: arr(p.aliasesJson).map(String).map(cleanRequired),
    remoteKeys: arr(p.remoteKeysJson).map(String),
    primaryRemoteKey: p.primaryRemoteKey,
    provider: p.provider,
    webUrl: p.webUrl,
    crossMachine: new Set(p.hostSetups.map((s) => s.instanceId)).size > 1,
    setupCount: p.hostSetups.length,
    instances: [...new Map(p.hostSetups.map((s) => [s.instanceId, { id: s.instanceId, name: cleanRequired(s.instance.name) }])).values()],
    lastActivityAt: p.lastActivityAt?.toISOString() ?? null,
  }));
}

export async function getLogicalProject(client: DbClient, user: OrcaActor, id: string) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, "v3_project_detail");
  const access = await resolveV3Access(client, user);
  if (!accessibleOrcaProject(access, id)) throw new OrcaPluginError(404, "not_found", "逻辑项目不存在或无权访问");
  const p = await client.orcaProject.findUnique({
    where: { id },
    include: {
      hostSetups: { include: { instance: { select: { id: true, name: true } }, worktrees: { orderBy: { name: "asc" } } }, orderBy: { id: "asc" } },
    },
  });
  if (!p) throw new OrcaPluginError(404, "not_found", "逻辑项目不存在");
  const activeSetups = p.hostSetups.filter((s) => !s.removedAt);
  const removedSetups = p.hostSetups.filter((s) => !!s.removedAt);
  const setupDto = (s: typeof p.hostSetups[number]) => ({
    id: s.id,
    orcaRepoId: s.orcaRepoId,
    displayName: cleanRequired(s.displayName),
    kind: s.kind,
    instanceId: s.instanceId,
    instanceName: cleanRequired(s.instance.name),
    currentBranch: s.currentBranch,
    defaultBranch: s.defaultBranch,
    headSha: s.headSha,
    dirtyCount: s.dirtyCount,
    dirExists: s.dirExists,
    removedAt: s.removedAt?.toISOString() ?? null,
    ...(access.admin ? { localPath: s.localPath } : {}),
    remotes: stripJsonHostPaths(arr(s.remotesJson)),
    pushRemoteName: access.admin ? s.pushRemoteName : null,
    branches: branches(s.branchesJson),
    worktrees: s.worktrees.map((w) => ({ workspaceKey: w.workspaceKey, kind: w.kind, name: cleanRequired(w.name), branch: w.branch, isMain: w.isMain, isArchived: w.isArchived, status: w.status, parentInstallationId: w.parentInstallationId, parentWorkspaceKey: w.parentWorkspaceKey, lineageOrigin: cleanText(w.lineageOrigin), agents: stripJsonHostPaths(arr(w.agentsJson)), lastActivityAt: w.lastActivityAt?.toISOString() ?? null })),
  });
  const setupDtos = activeSetups.map(setupDto);
  const matrix: { branch: string; rows: Record<string, { head: string | null; relation: string | null; count: number | null }> }[] = [];
  const names = [...new Set(activeSetups.flatMap((s) => branches(s.branchesJson).map((b) => b.name)))].sort();
  for (const branch of names.slice(0, 100)) {
    const rows: Record<string, { head: string | null; relation: string | null; count: number | null }> = {};
    for (const a of activeSetups) {
      const ah = branches(a.branchesJson).find((b) => b.name === branch)?.head ?? null;
      let relation: string | null = null;
      let count: number | null = null;
      const other = activeSetups.find((x) => x.id !== a.id && branches(x.branchesJson).some((b) => b.name === branch));
      if (other) {
        const cmp = compareSetupBranches(
          { branches: branches(a.branchesJson), currentBranch: a.currentBranch, recentCommitShas: shas(a.recentCommitsJson) },
          { branches: branches(other.branchesJson), currentBranch: other.currentBranch, recentCommitShas: shas(other.recentCommitsJson) },
        ).find((x) => x.branch === branch);
        relation = cmp?.relation ?? null; count = cmp?.count ?? null;
      }
      rows[a.id] = { head: ah, relation, count };
    }
    matrix.push({ branch, rows });
  }
  return {
    id: p.id,
    projectKey: p.projectKey,
    kind: p.kind,
    displayName: cleanRequired(p.customName || p.displayName),
    aliases: arr(p.aliasesJson).map(String),
    remoteKeys: arr(p.remoteKeysJson).map(String),
    primaryRemoteKey: p.primaryRemoteKey,
    provider: p.provider,
    webUrl: p.webUrl,
    setups: setupDtos,
    removedSetups: removedSetups.map(setupDto),
    branchMatrix: matrix,
  };
}
