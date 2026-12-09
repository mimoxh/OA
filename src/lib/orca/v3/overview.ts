/** Orca v3 总览 loader（计数唯一入口）。 */
import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, assertOrcaView, type OrcaActor } from "@/lib/orca/guard";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { accessibleOrcaProject, accessibleOaProject, cleanRequired, cleanText, filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";

export type OrcaAttentionItemDTO = {
  id: string;
  source: "bot_item" | "oa_task" | "worker" | "system";
  kind: string;
  title: string;
  detail?: string;
  projectName?: string;
  instanceName?: string;
  href?: string;
  createdAt: string;
};

export type OrcaOverviewCountsDTO = {
  instancesOnline: number;
  instancesTotal: number;
  deadPeerLinks: number;
  projects: number;
  crossMachineProjects: number;
  bots: number;
  runningWorkers: number;
  sessions: number;
};

export async function computeOrcaCounts(client: DbClient, now = new Date()): Promise<OrcaOverviewCountsDTO> {
  const instances = await client.orcaInstance.findMany({ where: { authority: "bridge" }, include: { peerLinks: true } });
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const onlineIds = new Set(instances.filter((i) => isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)).map((i) => i.id));
  const peerLinks = await client.orcaPeerLink.findMany();
  const deadPeerLinks = peerLinks.filter((l) => !l.reachable && (!l.peerInstanceId || !onlineIds.has(l.peerInstanceId))).length;
  const projects = await client.orcaProject.findMany({ where: { hostSetups: { some: { removedAt: null } } }, include: { hostSetups: { where: { removedAt: null }, select: { instanceId: true } } } });
  const crossMachineProjects = projects.filter((p) => new Set(p.hostSetups.map((s) => s.instanceId)).size > 1).length;
  const bots = await client.orcaBot.count({ where: { instanceId: { in: instances.map((i) => i.id) } } });
  const runningWorkers = await client.orcaWorker.count({ where: { settledAt: null, coordinatedFrom: null, state: { notIn: ["succeeded", "failed", "canceled", "cancelled"] } } });
  const sessionGroups = await client.orcaSession.groupBy({ by: ["orcaSessionId"], _count: { _all: true } });
  return {
    instancesOnline: onlineIds.size,
    instancesTotal: instances.length,
    deadPeerLinks,
    projects: projects.length,
    crossMachineProjects,
    bots,
    runningWorkers,
    sessions: sessionGroups.length,
  };
}

export async function computeOrcaCountsForMember(client: DbClient, access: Awaited<ReturnType<typeof resolveV3Access>>, now = new Date()): Promise<OrcaOverviewCountsDTO> {
  const orcaIds = [...(access.orcaProjectIds ?? [])];
  const projectIds = [...(access.projectIds ?? [])];
  const setups = await client.orcaHostSetup.findMany({ where: { projectId: { in: orcaIds }, removedAt: null }, select: { projectId: true, instanceId: true } });
  const instanceIds = [...new Set(setups.map((s) => s.instanceId))];
  const instances = await client.orcaInstance.findMany({ where: { id: { in: instanceIds }, authority: "bridge" } });
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const online = instances.filter((i) => isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)).length;
  const botMounts = await client.projectOrcaBot.findMany({ where: { projectId: { in: projectIds } }, select: { botId: true } });
  const workers = await client.orcaWorker.findMany({ where: { settledAt: null, coordinatedFrom: null, state: { notIn: ["succeeded", "failed", "canceled", "cancelled"] } }, take: 500 });
  const visibleWorkers = await filterVisibleWorkers(client, access, workers);
  const sessions = await client.orcaSession.findMany({ where: { sharedProjectId: { in: projectIds } }, select: { orcaSessionId: true } });
  const projects = await client.orcaProject.findMany({ where: { id: { in: orcaIds }, hostSetups: { some: { removedAt: null } } }, include: { hostSetups: { where: { removedAt: null }, select: { instanceId: true } } } });
  return {
    instancesOnline: online,
    instancesTotal: instances.length,
    deadPeerLinks: 0,
    projects: projects.length,
    crossMachineProjects: projects.filter((p) => new Set(p.hostSetups.map((s) => s.instanceId)).size > 1).length,
    bots: new Set(botMounts.map((b) => b.botId)).size,
    runningWorkers: visibleWorkers.length,
    sessions: new Set(sessions.map((s) => s.orcaSessionId)).size,
  };
}

export async function loadOrcaOverview(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, user, "v3_overview");
  const access = await resolveV3Access(client, user);
  const now = new Date();
  const counts = access.admin ? await computeOrcaCounts(client, now) : await computeOrcaCountsForMember(client, access, now);
  const instances = await client.orcaInstance.findMany({ where: { authority: "bridge" }, orderBy: { name: "asc" } });
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const online = new Map(instances.map((i) => [i.id, isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)]));

  const [needsItems, oaRuns, waitingWorkers, offlineInstances, missingDirs, suggestions] = await Promise.all([
    client.orcaBotItem.findMany({ where: { status: { in: ["needs_you", "needs-input", "needs_input"] } }, include: { bot: true }, orderBy: { updatedAt: "desc" }, take: 50 }),
    client.taskOrcaRun.findMany({ where: { status: { in: ["AWAITING_APPROVAL", "PR_READY"] } }, include: { task: { select: { id: true, title: true, project: { select: { name: true } } } } }, orderBy: { updatedAt: "desc" }, take: 50 }),
    client.orcaWorker.findMany({ where: { waitingOnHuman: true, settledAt: null }, orderBy: { updatedAt: "desc" }, take: 50 }),
    client.orcaInstance.findMany({ where: { authority: "bridge" }, select: { id: true, name: true } }),
    client.orcaHostSetup.findMany({ where: { dirExists: false, removedAt: null }, include: { project: true, instance: { select: { name: true } } }, take: 50 }),
    client.orcaProjectMergeSuggestion.findMany({ where: { status: "PENDING" }, take: 50 }),
  ]);

  const attention: OrcaAttentionItemDTO[] = [];
  const visibleBotIds = access.admin ? null : new Set((await client.projectOrcaBot.findMany({ where: { projectId: { in: [...(access.projectIds ?? [])] } }, select: { botId: true } })).map((x) => x.botId));
  const linkedItemUids = access.admin ? null : new Set((await client.taskOrcaRun.findMany({ where: { projectId: { in: [...(access.projectIds ?? [])] }, botItemUid: { not: null } }, select: { botItemUid: true } })).map((r) => r.botItemUid).filter((x): x is string => !!x));
  for (const it of needsItems) {
    if (visibleBotIds && (!visibleBotIds.has(it.botId) || !linkedItemUids?.has(it.uid))) continue;
    attention.push({ id: `bot_item:${it.id}`, source: "bot_item", kind: "needs_you", title: cleanRequired(it.title), detail: cleanText(it.waitNote ?? it.description) ?? undefined, instanceName: undefined, createdAt: (it.lastActivityAt ?? it.updatedAt).toISOString(), href: "/orca" });
  }
  for (const r of oaRuns) {
    if (!accessibleOaProject(access, r.projectId)) continue;
    attention.push({ id: `oa_task:${r.id}`, source: "oa_task", kind: r.status === "AWAITING_APPROVAL" ? "awaiting_approval" : "pr_ready", title: cleanRequired(r.task.title), projectName: r.task.project ? cleanRequired(r.task.project.name) : undefined, createdAt: r.updatedAt.toISOString(), href: `/pms/tasks/${r.taskId}` });
  }
  for (const w of waitingWorkers) {
    if (!access.admin) continue;
    attention.push({ id: `worker:${w.id}`, source: "worker", kind: "waiting_on_human", title: cleanRequired(w.title ?? w.dispatchId), detail: cleanText(w.lastSaid ?? w.activity) ?? undefined, createdAt: w.updatedAt.toISOString(), href: "/orca" });
  }
  for (const i of offlineInstances) {
    if (!access.admin) continue;
    if (!online.get(i.id)) attention.push({ id: `system:offline:${i.id}`, source: "system", kind: "host_offline", title: `主机离线：${cleanRequired(i.name)}`, instanceName: cleanRequired(i.name), createdAt: now.toISOString(), href: "/orca/hosts" });
  }
  for (const s of missingDirs) {
    if (!access.admin) continue;
    if (!accessibleOrcaProject(access, s.projectId)) continue;
    attention.push({ id: `system:dir:${s.id}`, source: "system", kind: "dir_missing", title: `目录缺失：${cleanRequired(s.displayName)}`, projectName: s.project ? cleanRequired(s.project.displayName) : undefined, instanceName: s.instance.name, createdAt: s.updatedAt.toISOString(), href: "/orca/projects" });
  }
  const deadLinks = await client.orcaPeerLink.findMany({ where: { reachable: false }, include: { fromInstance: { select: { name: true } }, peerInstance: { select: { id: true } } }, take: 50 });
  for (const l of deadLinks) {
    if (!access.admin) continue;
    const peerOnline = l.peerInstanceId ? online.get(l.peerInstanceId) === true : false;
    if (!peerOnline) attention.push({ id: `system:peer:${l.id}`, source: "system", kind: "dead_peer_link", title: `配对环境不可达：${cleanRequired(l.name)}`, instanceName: cleanRequired(l.fromInstance.name), createdAt: l.lastProbeAt?.toISOString() ?? l.updatedAt.toISOString(), href: "/orca/hosts" });
  }
  for (const sg of suggestions) {
    if (!access.admin) continue;
    attention.push({ id: `system:suggestion:${sg.id}`, source: "system", kind: "merge_suggestion", title: "待确认项目归并建议", detail: cleanText(sg.reason) ?? undefined, createdAt: sg.createdAt.toISOString(), href: "/orca/projects" });
  }
  attention.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));

  const activeWorkers = await client.orcaWorker.findMany({ where: { settledAt: null, coordinatedFrom: null, state: { notIn: ["succeeded", "failed", "canceled", "cancelled"] } }, orderBy: { updatedAt: "desc" }, take: 30 });
  const recentDone = await client.orcaWorker.findMany({ where: { settledAt: { gte: new Date(now.getTime() - 24 * 3600_000) } }, orderBy: { settledAt: "desc" }, take: 30 });
  const visibleActiveWorkers = await filterVisibleWorkers(client, access, activeWorkers);
  const visibleRecentDone = await filterVisibleWorkers(client, access, recentDone);
  let visibleInstances = instances;
  if (!access.admin) {
    const visibleSetups = await client.orcaHostSetup.findMany({ where: { projectId: { in: [...(access.orcaProjectIds ?? [])] }, removedAt: null }, select: { instanceId: true } });
    const ids = new Set(visibleSetups.map((s) => s.instanceId));
    visibleInstances = instances.filter((i) => ids.has(i.id));
  }
  const instanceName = new Map(instances.map((i) => [i.id, i.name]));
  const workerDto = (w: typeof activeWorkers[number]) => ({ dispatchId: w.dispatchId, title: cleanText(w.title), state: w.state, stage: w.stage, waitingOnHuman: w.waitingOnHuman, instanceName: w.executorInstanceId ? instanceName.get(w.executorInstanceId) ?? null : cleanText(w.executorHostLabel), updatedAt: w.updatedAt.toISOString() });

  return {
    counts,
    attention,
    activeWorkers: visibleActiveWorkers.map(workerDto),
    recentDone: visibleRecentDone.map(workerDto),
    instances: visibleInstances.map((i) => access.admin
      ? { id: i.id, name: cleanRequired(i.name), platform: i.platform, online: online.get(i.id) === true, lastHeartbeatAt: i.lastHeartbeatAt?.toISOString() ?? null }
      : { id: i.id, name: cleanRequired(i.name), online: online.get(i.id) === true }),
  };
}
