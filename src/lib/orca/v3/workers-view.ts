import type { DbClient } from "@/lib/db";
import { assertOrcaAdmin, assertOrcaPluginEnabled, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { canSeeOaProject, cleanRequired, cleanText, resolveV3Access, type V3Access } from "@/lib/orca/v3/access";
import { isSettledWorkerState } from "@/lib/orca/v3/view-helpers";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { WORKER_ITEM_LINK_KINDS } from "@/lib/orca/v3/ui-shared";

export type V3WorkerFilters = { instanceId?: string; agent?: string; state?: string; orcaProjectId?: string; botId?: string; itemUid?: string; runId?: string; q?: string };

async function enrichWorkers(client: DbClient, rows: Awaited<ReturnType<DbClient["orcaWorker"]["findMany"]>>, access: Pick<V3Access, "oaVisibleProjectIds">) {
  const instIds = [...new Set(rows.flatMap((w) => [w.originInstanceId, w.executorInstanceId]).filter((x): x is string => !!x))];
  const instances = instIds.length ? await client.orcaInstance.findMany({ where: { id: { in: instIds } } }) : [];
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instances.map((i) => i.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const now = new Date();
  const online = new Map(instances.map((i) => [i.id, isInstanceOnline(i, i.nodeId ? nodeById.get(i.nodeId) : null, now)]));
  const instName = new Map(instances.map((i) => [i.id, i.name]));

  const setupIds = rows.map((w) => w.hostSetupId).filter((x): x is string => !!x);
  const setups = setupIds.length ? await client.orcaHostSetup.findMany({ where: { id: { in: setupIds } }, include: { project: { select: { id: true, displayName: true, customName: true } } } }) : [];
  const setupById = new Map(setups.map((s) => [s.id, s]));
  const wtKeys = rows.filter((w) => w.executorInstanceId && w.workspaceKey).map((w) => ({ instanceId: w.executorInstanceId!, workspaceKey: w.workspaceKey! }));
  const wtRows = wtKeys.length ? await client.orcaWorktree.findMany({ where: { removedAt: null, OR: wtKeys }, select: { instanceId: true, workspaceKey: true, name: true } }) : [];
  const wtName = new Map(wtRows.map((x) => [`${x.instanceId}|${x.workspaceKey}`, x.name]));

  const dispatchIds = rows.map((w) => w.dispatchId);
  const itemLinks = await client.orcaBotItemLink.findMany({ where: { kind: { in: [...WORKER_ITEM_LINK_KINDS] }, ref: { in: dispatchIds } }, include: { item: { include: { bot: { select: { id: true, name: true } } } } } });
  const itemByDispatch = new Map(itemLinks.map((l) => [l.ref, l.item]));
  const taskRuns = await client.taskOrcaRun.findMany({ where: { remoteDispatchId: { in: dispatchIds } }, include: { task: { select: { id: true, no: true, title: true, project: { select: { code: true } } } } } });
  const taskByDispatch = new Map(taskRuns.map((r) => [r.remoteDispatchId, r]));
  const sessionRows = await client.orcaSession.findMany({ where: { OR: [{ dispatchId: { in: dispatchIds } }, { orcaSessionId: { in: rows.map((w) => w.orcaSessionId).filter((x): x is string => !!x) } }] }, select: { id: true, orcaSessionId: true, dispatchId: true } });
  const sessByOrca = new Map(sessionRows.map((s) => [s.orcaSessionId, s.id]));
  const sessByDispatch = new Map(sessionRows.filter((s) => s.dispatchId).map((s) => [s.dispatchId!, s.id]));

  return rows.map((w) => {
    const setup = w.hostSetupId ? setupById.get(w.hostSetupId) : null;
    const executorOnline = w.executorInstanceId ? online.get(w.executorInstanceId) : null;
    const cachedOffline = executorOnline === false || (!w.executorInstanceId && !!w.executorHostLabel);
    const item = itemByDispatch.get(w.dispatchId) ?? null;
    const linkedRun = w.dispatchId ? taskByDispatch.get(w.dispatchId) ?? null : null;
    // OA 任务标题 / 编码只对按 PMS 范围可见该项目的用户展示（orca:admin 也不例外）
    const run = linkedRun && canSeeOaProject(access, linkedRun.projectId) ? linkedRun : null;
    const settled = isSettledWorkerState(w.state);
    return {
      dispatchId: w.dispatchId,
      title: cleanText(w.title),
      state: w.state,
      dispatchStatus: w.dispatchStatus,
      stage: w.stage,
      liveness: w.liveness,
      activity: cleanText(w.activity),
      waitingOnHuman: w.waitingOnHuman,
      retryOfDispatchId: w.retryOfDispatchId,
      orcaSessionId: w.orcaSessionId,
      lastSaid: cleanText(w.lastSaid),
      hostSetupId: w.hostSetupId,
      executorHostLabel: cleanText(w.executorHostLabel),
      startedAt: w.startedAt?.toISOString() ?? null,
      settledAt: w.settledAt?.toISOString() ?? null,
      updatedAt: w.updatedAt.toISOString(),
      agent: w.agent ?? null,
      orcaRunId: w.orcaRunId ?? null,
      originInstanceId: w.originInstanceId,
      originInstanceName: w.originInstanceId ? instName.get(w.originInstanceId) ?? null : null,
      executorInstanceId: w.executorInstanceId,
      executorInstanceName: w.executorInstanceId ? instName.get(w.executorInstanceId) ?? null : cleanText(w.executorHostLabel),
      crossMachine: !!(w.originInstanceId && w.executorInstanceId && w.originInstanceId !== w.executorInstanceId),
      cachedOffline,
      cachedAsOf: cachedOffline ? (w.executorSeenAt ?? w.updatedAt).toISOString() : null,
      orcaProjectId: setup?.projectId ?? null,
      projectName: setup?.project ? cleanRequired(setup.project.customName || setup.project.displayName) : null,
      workspaceKey: w.workspaceKey ?? null,
      workspaceName: w.executorInstanceId && w.workspaceKey ? wtName.get(`${w.executorInstanceId}|${w.workspaceKey}`) ?? null : null,
      item: item ? { botId: item.bot.id, botName: cleanRequired(item.bot.name), uid: item.uid, number: item.number } : null,
      task: run ? { id: run.task.id, code: `${run.task.project?.code ?? ""}-${run.task.no}`, title: cleanRequired(run.task.title) } : null,
      sessionId: (w.dispatchId ? sessByDispatch.get(w.dispatchId) : null) ?? (w.orcaSessionId ? sessByOrca.get(w.orcaSessionId) : null) ?? null,
      durationMs: w.startedAt && w.settledAt ? w.settledAt.getTime() - w.startedAt.getTime() : null,
      settled,
    };
  });
}

/** Run objectives can contain global orchestration details; v3 runs are admin-only by design. */
export async function listV3Runs(client: DbClient, user: OrcaActor) {
  await assertOrcaPluginEnabled(client); await assertOrcaAdmin(client, user, "v3_runs");
  const rows = await client.orcaRun.findMany({ where: { isContainer: false }, include: { instance: { select: { id: true, name: true } } }, orderBy: { lastSeenAt: "desc" }, take: 200 });
  const runIds = rows.map((r) => r.orcaRunId);
  const workers = runIds.length ? await client.orcaWorker.findMany({ where: { orcaRunId: { in: runIds } }, select: { orcaRunId: true, dispatchId: true, state: true } }) : [];
  const byRun = new Map<string, typeof workers>();
  for (const w of workers) {
    if (!w.orcaRunId) continue;
    const list = byRun.get(w.orcaRunId) ?? [];
    list.push(w);
    byRun.set(w.orcaRunId, list);
  }
  return rows.map((r) => {
    const ws = byRun.get(r.orcaRunId) ?? [];
    const states: Record<string, number> = {};
    for (const w of ws) states[w.state] = (states[w.state] ?? 0) + 1;
    return {
      id: r.id, orcaRunId: r.orcaRunId, objective: cleanRequired(r.objective),
      instance: { id: r.instance.id, name: cleanRequired(r.instance.name) },
      lastSeenAt: r.lastSeenAt.toISOString(),
      workerCount: ws.length,
      runningCount: ws.filter((w) => !isSettledWorkerState(w.state)).length,
      states,
      workers: ws.map((w) => w.dispatchId),
    };
  });
}

export async function listV3Workers(client: DbClient, user: OrcaActor, filters: V3WorkerFilters = {}) {
  await assertOrcaPluginEnabled(client); await assertOrcaAdmin(client, user, "v3_workers");
  const clauses: Record<string, unknown>[] = [];
  if (filters.instanceId) clauses.push({ OR: [{ executorInstanceId: filters.instanceId }, { originInstanceId: filters.instanceId }] });
  if (filters.agent) clauses.push({ agent: filters.agent });
  if (filters.state) clauses.push({ state: filters.state });
  if (filters.runId) clauses.push({ orcaRunId: filters.runId });
  if (filters.q) clauses.push({ OR: [{ title: { contains: filters.q } }, { dispatchId: { contains: filters.q } }, { lastSaid: { contains: filters.q } }] });
  if (filters.orcaProjectId) {
    const setupIds = (await client.orcaHostSetup.findMany({ where: { projectId: filters.orcaProjectId }, select: { id: true } })).map((s) => s.id);
    clauses.push({ hostSetupId: { in: setupIds } });
  }
  if (filters.botId || filters.itemUid) {
    const links = await client.orcaBotItemLink.findMany({ where: { kind: { in: [...WORKER_ITEM_LINK_KINDS] }, item: { ...(filters.botId ? { botId: filters.botId } : {}), ...(filters.itemUid ? { uid: filters.itemUid } : {}) } }, select: { ref: true } });
    clauses.push({ dispatchId: { in: links.map((l) => l.ref) } });
  }
  const rows = await client.orcaWorker.findMany({ where: clauses.length ? { AND: clauses } : {}, orderBy: { updatedAt: "desc" }, take: 300 });
  return enrichWorkers(client, rows, await resolveV3Access(client, user));
}

export async function getV3Worker(client: DbClient, user: OrcaActor, dispatchId: string) {
  await assertOrcaPluginEnabled(client); await assertOrcaAdmin(client, user, "v3_worker_detail");
  const row = await client.orcaWorker.findUnique({ where: { dispatchId } });
  if (!row) throw new OrcaPluginError(404, "not_found", "Worker 不存在");
  const [enriched] = await enrichWorkers(client, [row], await resolveV3Access(client, user));
  // retry 链：沿 retryOfDispatchId 双向追溯
  const chain: string[] = [];
  let cur: string | null = row.retryOfDispatchId;
  const seen = new Set<string>([dispatchId]);
  while (cur && !seen.has(cur)) { chain.unshift(cur); seen.add(cur); const up = await client.orcaWorker.findUnique({ where: { dispatchId: cur }, select: { retryOfDispatchId: true } }); cur = up?.retryOfDispatchId ?? null; }
  const retries = await client.orcaWorker.findMany({ where: { retryOfDispatchId: { in: [dispatchId, ...chain] } }, select: { dispatchId: true } });
  const fullChain = [...chain, dispatchId, ...retries.map((r) => r.dispatchId).filter((d) => d !== dispatchId)];
  const itemLink = await client.orcaBotItemLink.findFirst({ where: { kind: { in: [...WORKER_ITEM_LINK_KINDS] }, ref: dispatchId }, select: { prJson: true } });
  let prUrl: string | null = null;
  try { const pr = itemLink?.prJson ? JSON.parse(itemLink.prJson) as { url?: unknown } : null; if (pr && typeof pr.url === "string") prUrl = pr.url; } catch { prUrl = null; }
  if (!prUrl) {
    const run = await client.taskOrcaRun.findFirst({ where: { remoteDispatchId: dispatchId, prUrl: { not: null } }, select: { prUrl: true } });
    prUrl = run?.prUrl ?? null;
  }
  const targetInstanceId = row.executorInstanceId ?? row.originInstanceId;
  const managed = !!targetInstanceId;
  const settled = isSettledWorkerState(row.state);
  return {
    ...enriched,
    outputCursor: cleanText(row.outputCursor),
    retryChain: fullChain,
    prUrl,
    canStop: managed && !settled,
    canRetry: managed && settled,
    // 追加指令（orchestration send）对已结束 Worker 同样有效——用于给完工 Worker 补派后续
    canSend: managed,
  };
}
