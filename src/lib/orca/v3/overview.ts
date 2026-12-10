/** Orca v3 总览 loader（计数唯一入口）。 */
import type { DbClient } from "@/lib/db";
import { assertOrcaPluginEnabled, assertOrcaMemberView, type OrcaActor } from "@/lib/orca/guard";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { accessibleOrcaProject, accessibleOaProject, cleanRequired, cleanText, filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import { arr, isFailedWorkerState, normalizeItemQuestions } from "@/lib/orca/v3/view-helpers";

export type OrcaAttentionItemDTO = {
  id: string;
  source: "bot_item" | "oa_task" | "worker" | "system";
  kind: string;
  title: string;
  detail?: string;
  projectName?: string;
  instanceName?: string;
  href?: string;
  severity?: "action" | "warning" | "info";
  botItem?: { botId: string; botName: string; uid: string; number: number | null; version: number; questions: { id: string | null; text: string; options: { label: string; description: string | null; recommended: boolean }[] }[] };
  suggestion?: { id: string; rule: string; reason: string | null; a: { setupRef: string; displayName: string; instanceName: string | null }; b: { setupRef: string; displayName: string; instanceName: string | null } };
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
  const runningWorkers = await client.orcaWorker.count({ where: { settledAt: null, state: { notIn: ["succeeded", "failed", "canceled", "cancelled"] } } });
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
  const workers = await client.orcaWorker.findMany({ where: { settledAt: null, state: { notIn: ["succeeded", "failed", "canceled", "cancelled"] } }, take: 500 });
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
  await assertOrcaMemberView(client, user, "v3_overview");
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
  const memberItemRuns = access.admin ? [] : await client.taskOrcaRun.findMany({ where: { projectId: { in: [...(access.projectIds ?? [])] }, botItemUid: { not: null } }, select: { botItemUid: true, taskId: true } });
  const linkedItemUids = access.admin ? null : new Set(memberItemRuns.map((r) => r.botItemUid).filter((x): x is string => !!x));
  // 成员模式下 bot item 深链指向关联 OA 任务页，绝不暴露 /orca 管理端深链
  const memberTaskByItemUid = new Map(memberItemRuns.filter((r) => r.botItemUid).map((r) => [r.botItemUid!, r.taskId]));
  for (const it of needsItems) {
    if (visibleBotIds && (!visibleBotIds.has(it.botId) || !linkedItemUids?.has(it.uid))) continue;
    const memberHref = access.admin ? null : memberTaskByItemUid.get(it.uid) ? `/pms/tasks/${memberTaskByItemUid.get(it.uid)}` : null;
    attention.push({ id: `bot_item:${it.id}`, source: "bot_item", kind: "needs_you", title: cleanRequired(it.title), detail: cleanText(it.waitNote ?? it.description) ?? undefined, instanceName: undefined, createdAt: (it.lastActivityAt ?? it.updatedAt).toISOString(), href: memberHref ?? `/orca?tab=bots&bot=${it.botId}&item=${encodeURIComponent(it.uid)}`, severity: "action",
      botItem: { botId: it.botId, botName: cleanRequired(it.bot?.name ?? ""), uid: it.uid, number: it.number, version: it.version, questions: normalizeItemQuestions(it.questionJson) } });
  }
  for (const r of oaRuns) {
    if (!accessibleOaProject(access, r.projectId)) continue;
    attention.push({ id: `oa_task:${r.id}`, source: "oa_task", kind: r.status === "AWAITING_APPROVAL" ? "awaiting_approval" : "pr_ready", title: cleanRequired(r.task.title), projectName: r.task.project ? cleanRequired(r.task.project.name) : undefined, createdAt: r.updatedAt.toISOString(), href: `/pms/tasks/${r.taskId}` });
  }
  for (const w of waitingWorkers) {
    if (!access.admin) continue;
    attention.push({ id: `worker:${w.id}`, source: "worker", kind: "waiting_on_human", title: cleanRequired(w.title ?? w.dispatchId), detail: cleanText(w.lastSaid ?? w.activity) ?? undefined, createdAt: w.updatedAt.toISOString(), href: `/orca?tab=runs&worker=${encodeURIComponent(w.dispatchId)}`, severity: "action" });
  }
  for (const i of offlineInstances) {
    if (!access.admin) continue;
    if (!online.get(i.id)) attention.push({ id: `system:offline:${i.id}`, source: "system", kind: "host_offline", title: `主机离线：${cleanRequired(i.name)}`, instanceName: cleanRequired(i.name), createdAt: now.toISOString(), href: "/orca?tab=hosts", severity: "warning" });
  }
  for (const s of missingDirs) {
    if (!access.admin) continue;
    if (!accessibleOrcaProject(access, s.projectId)) continue;
    attention.push({ id: `system:dir:${s.id}`, source: "system", kind: "dir_missing", title: `目录缺失：${cleanRequired(s.displayName)}`, projectName: s.project ? cleanRequired(s.project.displayName) : undefined, instanceName: s.instance.name, createdAt: s.updatedAt.toISOString(), href: `/orca?tab=projects&project=${s.projectId}`, severity: "warning" });
  }
  const deadLinks = await client.orcaPeerLink.findMany({ where: { reachable: false }, include: { fromInstance: { select: { name: true } }, peerInstance: { select: { id: true } } }, take: 50 });
  for (const l of deadLinks) {
    if (!access.admin) continue;
    const peerOnline = l.peerInstanceId ? online.get(l.peerInstanceId) === true : false;
    if (!peerOnline) attention.push({ id: `system:peer:${l.id}`, source: "system", kind: "dead_peer_link", title: `配对环境不可达：${cleanRequired(l.name)}`, instanceName: cleanRequired(l.fromInstance.name), createdAt: l.lastProbeAt?.toISOString() ?? l.updatedAt.toISOString(), href: "/orca?tab=hosts", severity: "warning" });
  }
  const sgSetupRefs = suggestions.flatMap((sg) => [sg.setupRefA, sg.setupRefB]).filter((x): x is string => !!x);
  const sgSetups = sgSetupRefs.length ? await client.orcaHostSetup.findMany({ where: { orcaRepoId: { in: sgSetupRefs } }, include: { instance: { select: { name: true } } } }) : [];
  const sgSetupByRef = new Map(sgSetups.map((x) => [x.orcaRepoId, x]));
  const sgSide = (ref: string) => { const st = sgSetupByRef.get(ref); return { setupRef: ref, displayName: st ? cleanRequired(st.displayName) : ref.split(":").slice(-1)[0] ?? ref, instanceName: st?.instance?.name ?? null }; };
  for (const sg of suggestions) {
    if (!access.admin) continue;
    const projId = sgSetupByRef.get(sg.setupRefA)?.projectId ?? null;
    attention.push({ id: `system:suggestion:${sg.id}`, source: "system", kind: "merge_suggestion", title: "待确认项目归并建议", detail: cleanText(sg.reason) ?? undefined, createdAt: sg.createdAt.toISOString(), href: projId ? `/orca?tab=projects&project=${projId}` : "/orca?tab=projects", severity: "info",
      suggestion: { id: sg.id, rule: sg.rule, reason: cleanText(sg.reason), a: sgSide(sg.setupRefA), b: sgSide(sg.setupRefB) } });
  }
  // E1 新增（仅管理员）：24h 内失败的 worker 与只在本机的未推送分支。
  if (access.admin) {
    const failedWorkers = await client.orcaWorker.findMany({ where: { settledAt: { gte: new Date(now.getTime() - 24 * 3600_000) } }, take: 200 });
    for (const w of failedWorkers.filter((x) => isFailedWorkerState(x.state))) {
      attention.push({ id: `worker_failed:${w.id}`, source: "worker", kind: "worker_failed", title: `Worker 失败：${cleanRequired(w.title ?? w.dispatchId)}`, detail: cleanText(w.lastSaid ?? w.activity) ?? undefined, createdAt: (w.settledAt ?? w.updatedAt).toISOString(), href: `/orca?tab=runs&worker=${encodeURIComponent(w.dispatchId)}`, severity: "warning" });
    }
    const unpushedSetups = await client.orcaHostSetup.findMany({ where: { removedAt: null, unpushedBranchesJson: { notIn: ["", "[]"] } }, include: { project: { select: { id: true, displayName: true, customName: true } }, instance: { select: { name: true } } }, take: 100 });
    const refs = unpushedSetups.map((x) => x.projectId).filter((x): x is string => !!x);
    const bindings = await client.projectOrcaBinding.findMany({ where: { orcaProjectRefId: { in: refs } }, select: { orcaProjectRefId: true } });
    const boundRefs = new Set(bindings.map((b) => b.orcaProjectRefId));
    for (const st of unpushedSetups) {
      const branches = arr(st.unpushedBranchesJson).map(String).filter(Boolean);
      if (!branches.length) continue;
      const wtRows = await client.orcaWorktree.findMany({ where: { hostSetupId: st.id, isArchived: false, removedAt: null }, select: { agentsJson: true }, take: 20 });
      const activeAgent = wtRows.some((wt) => arr(wt.agentsJson).some((a) => a && typeof a === "object" && ["working", "running", "waiting-on-input", "waiting_on_input"].includes(String((a as { state?: unknown }).state ?? "").toLowerCase())));
      if (!boundRefs.has(st.projectId) && !activeAgent) continue;
      attention.push({ id: `system:unpushed:${st.id}`, source: "system", kind: "unpushed_local", title: `只在本机未推送分支：${st.project ? cleanRequired(st.project.customName || st.project.displayName) : st.displayName} @ ${st.instance.name}`, detail: branches.slice(0, 3).join("、"), projectName: st.project ? cleanRequired(st.project.customName || st.project.displayName) : undefined, instanceName: st.instance.name, createdAt: st.lastActivityAt?.toISOString() ?? st.updatedAt.toISOString(), href: `/orca?tab=projects&project=${st.projectId}`, severity: "info" });
    }
  }
  attention.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));

  const activeWorkers = await client.orcaWorker.findMany({ where: { settledAt: null, state: { notIn: ["succeeded", "failed", "canceled", "cancelled"] } }, orderBy: { updatedAt: "desc" }, take: 30 });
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

  // E1 activeWorkers 丰富化：跨机标记、项目/工作区上下文。
  const allWorkerRows = [...visibleActiveWorkers, ...visibleRecentDone];
  const wSetupIds = allWorkerRows.map((w) => w.hostSetupId).filter((x): x is string => !!x);
  const wSetups = wSetupIds.length ? await client.orcaHostSetup.findMany({ where: { id: { in: wSetupIds } }, include: { project: { select: { id: true, displayName: true, customName: true } } } }) : [];
  const wSetupById = new Map(wSetups.map((x) => [x.id, x]));
  const wtKeys = allWorkerRows.filter((w) => w.executorInstanceId && w.workspaceKey).map((w) => `${w.executorInstanceId}|${w.workspaceKey}`);
  const wtRows = wtKeys.length ? await client.orcaWorktree.findMany({ where: { removedAt: null, OR: wtKeys.map((k) => { const [instanceId, workspaceKey] = k.split("|"); return { instanceId, workspaceKey }; }) }, select: { instanceId: true, workspaceKey: true, name: true } }) : [];
  const wtName = new Map(wtRows.map((x) => [`${x.instanceId}|${x.workspaceKey}`, x.name]));
  const workerDto = (w: typeof activeWorkers[number]) => {
    const setup = w.hostSetupId ? wSetupById.get(w.hostSetupId) : null;
    return { dispatchId: w.dispatchId, title: cleanText(w.title), state: w.state, stage: w.stage, waitingOnHuman: w.waitingOnHuman, instanceName: w.executorInstanceId ? instanceName.get(w.executorInstanceId) ?? null : cleanText(w.executorHostLabel), updatedAt: w.updatedAt.toISOString(),
      agent: w.agent ?? null,
      originInstanceName: w.originInstanceId ? instanceName.get(w.originInstanceId) ?? null : null,
      executorInstanceName: w.executorInstanceId ? instanceName.get(w.executorInstanceId) ?? null : cleanText(w.executorHostLabel),
      crossMachine: !!(w.originInstanceId && w.executorInstanceId && w.originInstanceId !== w.executorInstanceId),
      orcaProjectId: setup?.projectId ?? null,
      projectName: setup?.project ? cleanRequired(setup.project.customName || setup.project.displayName) : null,
      workspaceName: w.executorInstanceId && w.workspaceKey ? wtName.get(`${w.executorInstanceId}|${w.workspaceKey}`) ?? null : null,
      activity: cleanText(w.activity),
      lastSaid: cleanText(w.lastSaid),
      startedAt: w.startedAt?.toISOString() ?? null };
  };

  // E1 recentDone：worker 行补 kind/summary/prUrl/settledAt，另加 24h 内关闭的 bot items（仅管理员）。
  const doneDispatchIds = visibleRecentDone.map((w) => w.dispatchId);
  const doneLinks = doneDispatchIds.length ? await client.orcaBotItemLink.findMany({ where: { kind: "worker", ref: { in: doneDispatchIds } }, select: { ref: true, prJson: true } }) : [];
  const prByDispatch = new Map<string, string>();
  for (const l of doneLinks) {
    try { const pr = l.prJson ? JSON.parse(l.prJson) as { url?: unknown } : null; if (pr && typeof pr.url === "string" && pr.url) prByDispatch.set(l.ref, pr.url); } catch { /* ignore */ }
  }
  const doneRuns = doneDispatchIds.length ? await client.taskOrcaRun.findMany({ where: { remoteDispatchId: { in: doneDispatchIds }, prUrl: { not: null } }, select: { remoteDispatchId: true, prUrl: true } }) : [];
  for (const r of doneRuns) if (r.remoteDispatchId && r.prUrl && !prByDispatch.has(r.remoteDispatchId)) prByDispatch.set(r.remoteDispatchId, r.prUrl);
  const recentDoneRows: unknown[] = visibleRecentDone.map((w) => ({ ...workerDto(w), kind: "worker", summary: cleanText(w.lastSaid ?? w.activity), prUrl: prByDispatch.get(w.dispatchId) ?? null, settledAt: w.settledAt?.toISOString() ?? null }));
  if (access.admin) {
    const closedItems = await client.orcaBotItem.findMany({ where: { closedAt: { gte: new Date(now.getTime() - 24 * 3600_000) } }, include: { bot: { select: { name: true } } }, orderBy: { closedAt: "desc" }, take: 30 });
    for (const it of closedItems) recentDoneRows.push({ kind: "item", botId: it.botId, botName: cleanRequired(it.bot.name), uid: it.uid, number: it.number, title: cleanRequired(it.title), summary: cleanText(it.closeNote), at: it.closedAt!.toISOString() });
  }

  // E1 activeAgents：非归档 worktree 的工作态 agent。
  const agentWhere = access.admin ? { isArchived: false, removedAt: null } : { isArchived: false, removedAt: null, instance: { hostSetups: { some: { projectId: { in: [...(access.orcaProjectIds ?? [])] }, removedAt: null } } } };
  const agentWts = await client.orcaWorktree.findMany({ where: agentWhere, include: { instance: { select: { id: true, name: true } }, hostSetup: { include: { project: { select: { id: true, displayName: true, customName: true } } } } }, orderBy: { lastActivityAt: "desc" }, take: 200 });
  const activeAgents: unknown[] = [];
  for (const wt of agentWts) {
    if (activeAgents.length >= 30) break;
    for (const a of arr(wt.agentsJson)) {
      if (!a || typeof a !== "object") continue;
      const ao = a as { agent?: unknown; state?: unknown; tool?: unknown; lastSaid?: unknown; orcaSessionId?: unknown; sessionId?: unknown };
      const st = String(ao.state ?? "").toLowerCase();
      if (!["working", "running", "waiting-on-input", "waiting_on_input"].includes(st)) continue;
      if (!access.admin && !accessibleOrcaProject(access, wt.hostSetup?.projectId ?? "")) continue;
      const orcaSid = typeof ao.orcaSessionId === "string" ? ao.orcaSessionId : null;
      activeAgents.push({
        workspaceKey: wt.workspaceKey, workspaceName: cleanRequired(wt.name), branch: wt.branch ?? null,
        agent: typeof ao.agent === "string" ? ao.agent : null, state: ao.state ?? null,
        tool: access.admin ? (typeof ao.tool === "string" ? ao.tool : null) : null,
        lastSaid: access.admin ? cleanText(typeof ao.lastSaid === "string" ? ao.lastSaid : null) ?? null : null,
        instanceId: wt.instanceId, instanceName: cleanRequired(wt.instance.name),
        orcaProjectId: wt.hostSetup?.projectId ?? null,
        projectName: wt.hostSetup?.project ? cleanRequired(wt.hostSetup.project.customName || wt.hostSetup.project.displayName) : null,
        orcaSessionId: access.admin ? orcaSid : null, sessionId: null,
        updatedAt: wt.lastActivityAt?.toISOString() ?? wt.updatedAt.toISOString(),
      });
      if (activeAgents.length >= 30) break;
    }
  }
  // orcaSessionId -> OrcaSession.id 深链
  const orcaSids = activeAgents.map((a) => (a as { orcaSessionId?: string | null }).orcaSessionId).filter((x): x is string => !!x);
  if (orcaSids.length) {
    const sessRows = await client.orcaSession.findMany({ where: { orcaSessionId: { in: orcaSids } }, select: { id: true, orcaSessionId: true } });
    const sessByOrca = new Map(sessRows.map((x) => [x.orcaSessionId, x.id]));
    for (const a of activeAgents as { orcaSessionId?: string | null; sessionId?: string | null }[]) {
      if (a.orcaSessionId && sessByOrca.has(a.orcaSessionId)) a.sessionId = sessByOrca.get(a.orcaSessionId)!;
    }
  }

  const countsOut = {
    ...counts,
    attention: attention.length,
    pendingDecisions: (access.admin ? needsItems : needsItems.filter((it) => visibleBotIds?.has(it.botId) && linkedItemUids?.has(it.uid))).length,
    offlinePairings: counts.deadPeerLinks,
  };

  const pendingByInstance = access.admin ? new Map((await client.orcaCommand.groupBy({ by: ["targetInstanceId"], where: { targetInstanceId: { in: instances.map((i) => i.id) }, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } }, _count: { _all: true } })).map((g) => [g.targetInstanceId, g._count._all])) : new Map<string, number>();

  return {
    counts: countsOut,
    attention,
    activeWorkers: visibleActiveWorkers.map(workerDto),
    recentDone: recentDoneRows,
    activeAgents,
    instances: visibleInstances.map((i) => access.admin
      ? { id: i.id, name: cleanRequired(i.name), platform: i.platform, online: online.get(i.id) === true, lastHeartbeatAt: i.lastHeartbeatAt?.toISOString() ?? null,
          orcaVersion: i.orcaVersion ?? null, bridgeVersion: i.bridgeVersion, protocolVersion: i.protocolVersion,
          lastActivitySyncAt: i.lastActivitySyncAt?.toISOString() ?? null, lastInventoryAt: i.lastInventoryAt?.toISOString() ?? null,
          pendingCommands: pendingByInstance.get(i.id) ?? 0 }
      : { id: i.id, name: cleanRequired(i.name), online: online.get(i.id) === true }),
  };
}
