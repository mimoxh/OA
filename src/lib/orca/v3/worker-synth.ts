/** 跨实例 Worker 报告合成（纯函数）。 */

export type WorkerReport = {
  dispatchId: string;
  instanceId?: string | null;
  observedAt: number;
  runId?: string | null;
  orcaRunId?: string | null;
  orcaTaskId?: string | null;
  objective?: string | null;
  run?: { id?: string | null; orcaRunId?: string | null; objective?: string | null } | null;
  title?: string | null;
  state?: string | null;
  workerState?: string | null;
  dispatchStatus?: string | null;
  stage?: string | null;
  liveness?: string | null;
  activity?: string | null;
  waitingOnHuman?: boolean | null;
  coordinatedFrom?: string | null;
  executorHostLabel?: string | null;
  workspaceKey?: string | null;
  hostSetupId?: string | null;
  orcaRepoId?: string | null;
  agent?: string | null;
  retryOfDispatchId?: string | null;
  orcaSessionId?: string | null;
  lastSaid?: string | null;
  outputCursor?: string | null;
  startedAt?: number | null;
  settledAt?: number | null;
  isContainer?: boolean | null;
  projection?: { host?: string | { name?: string | null } | null } | null;
  itemLinks?: { host?: string | null }[];
};

export type SynthWorker = {
  dispatchId: string;
  orcaTaskId: string | null;
  orcaRunId: string | null;
  objective: string | null;
  title: string | null;
  originInstanceId: string | null;
  executorInstanceId: string | null;
  executorHostLabel: string | null;
  coordinatedFrom: string | null;
  workspaceKey: string | null;
  hostSetupId: string | null;
  orcaRepoId: string | null;
  agent: string | null;
  state: string | null;
  dispatchStatus: string | null;
  stage: string | null;
  liveness: string | null;
  activity: string | null;
  waitingOnHuman: boolean;
  retryOfDispatchId: string | null;
  orcaSessionId: string | null;
  lastSaid: string | null;
  outputCursor: string | null;
  startedAt: number | null;
  settledAt: number | null;
  originSeenAt: number | null;
  executorSeenAt: number | null;
  isContainer: boolean;
};

const SETTLED = new Set(["succeeded", "failed", "stopped", "canceled"]);
const reportObjective = (r: WorkerReport) => r.objective ?? r.run?.objective ?? null;
const isContainerReport = (r: WorkerReport) => r.isContainer === true || (reportObjective(r) ?? "").startsWith("Coordinated from ");
const isExecutorReport = (r: WorkerReport) => isContainerReport(r) || !!r.coordinatedFrom;
const first = <T>(...values: (T | null | undefined)[]): T | null => values.find((v) => v !== null && v !== undefined) ?? null;

const MERGE_FIELDS = [
  "instanceId",
  "runId",
  "orcaRunId",
  "orcaTaskId",
  "objective",
  "title",
  "state",
  "workerState",
  "dispatchStatus",
  "stage",
  "liveness",
  "activity",
  "waitingOnHuman",
  "coordinatedFrom",
  "executorHostLabel",
  "workspaceKey",
  "hostSetupId",
  "orcaRepoId",
  "agent",
  "retryOfDispatchId",
  "orcaSessionId",
  "lastSaid",
  "outputCursor",
  "startedAt",
  "settledAt",
] as const satisfies readonly (keyof WorkerReport)[];

/** 同一侧多次上报按字段取“含有该字段的最新值”，避免整条覆盖丢失更早标题/目标。 */
function mergeSide(reports: WorkerReport[]): WorkerReport | undefined {
  if (reports.length === 0) return undefined;
  const sorted = [...reports].sort((a, b) => b.observedAt - a.observedAt);
  const out: WorkerReport = {
    dispatchId: sorted[0].dispatchId,
    observedAt: Math.max(...sorted.map((r) => r.observedAt)),
    run: sorted.find((r) => r.run)?.run ?? null,
    projection: sorted.find((r) => r.projection)?.projection ?? null,
    itemLinks: sorted.find((r) => r.itemLinks)?.itemLinks,
    isContainer: sorted.some(isContainerReport),
  };
  for (const field of MERGE_FIELDS) {
    const value = sorted.map((r) => r[field]).find((v) => v !== undefined && v !== null);
    if (value !== undefined) (out as Record<string, unknown>)[field] = value;
  }
  return out;
}

function pickState(origin?: WorkerReport, executor?: WorkerReport): string | null {
  const states = [origin, executor]
    .filter((x): x is WorkerReport => !!x && !!(x.state || x.workerState))
    .map((x) => ({ value: (x.state ?? x.workerState)!, observedAt: x.observedAt }))
    .sort((a, b) => b.observedAt - a.observedAt);
  const newest = states[0];
  if (!newest) return null;
  if (SETTLED.has(newest.value)) return newest.value;
  return states.find((x) => SETTLED.has(x.value))?.value ?? newest.value;
}

function projectionHost(origin?: WorkerReport): string | null {
  const host = origin?.projection?.host;
  if (typeof host === "string") return host;
  if (host && typeof host === "object" && typeof host.name === "string") return host.name;
  return origin?.itemLinks?.find((l) => l.host)?.host ?? null;
}

/** 同一 dispatchId 的 origin / executor 双侧报告按职责字段合成一行。 */
export function synthesizeWorkers(reports: WorkerReport[]): SynthWorker[] {
  const buckets = new Map<string, { origins: WorkerReport[]; executors: WorkerReport[]; all: WorkerReport[] }>();
  for (const report of reports) {
    const bucket = buckets.get(report.dispatchId) ?? { origins: [], executors: [], all: [] };
    bucket.all.push(report);
    if (isExecutorReport(report)) bucket.executors.push(report);
    else bucket.origins.push(report);
    buckets.set(report.dispatchId, bucket);
  }

  return [...buckets.values()]
    .map(({ origins, executors, all }) => {
      const origin = mergeSide(origins);
      const executor = mergeSide(executors);
      const any = executor ?? origin ?? all[0];
      const executorKnown = !!executor?.instanceId;
      return {
        dispatchId: any.dispatchId,
        orcaTaskId: first(origin?.orcaTaskId, executor?.orcaTaskId),
        orcaRunId: first(origin?.orcaRunId, origin?.runId, origin?.run?.orcaRunId, origin?.run?.id, executor?.orcaRunId, executor?.runId),
        objective: first(origin ? reportObjective(origin) : null, executor ? reportObjective(executor) : null),
        title: first(origin?.title, executor?.title),
        originInstanceId: origin?.instanceId ?? null,
        executorInstanceId: executor?.instanceId ?? null,
        executorHostLabel: first(executor?.executorHostLabel, executorKnown ? null : (origin?.executorHostLabel ?? projectionHost(origin))),
        coordinatedFrom: first(executor?.coordinatedFrom, origin?.coordinatedFrom),
        workspaceKey: first(executor?.workspaceKey, origin?.workspaceKey),
        hostSetupId: first(executor?.hostSetupId, origin?.hostSetupId),
        orcaRepoId: first(executor?.orcaRepoId, origin?.orcaRepoId),
        agent: first(executor?.agent, origin?.agent),
        state: pickState(origin, executor),
        dispatchStatus: first(origin?.dispatchStatus, executor?.dispatchStatus),
        stage: first(executor?.stage, origin?.stage),
        liveness: first(executor?.liveness, origin?.liveness),
        activity: first(executor?.activity, origin?.activity),
        waitingOnHuman: first(executor?.waitingOnHuman, origin?.waitingOnHuman) ?? false,
        retryOfDispatchId: first(origin?.retryOfDispatchId, executor?.retryOfDispatchId),
        orcaSessionId: first(executor?.orcaSessionId, origin?.orcaSessionId),
        lastSaid: first(executor?.lastSaid, origin?.lastSaid),
        outputCursor: first(executor?.outputCursor, origin?.outputCursor),
        startedAt: first(executor?.startedAt, origin?.startedAt),
        settledAt: first(executor?.settledAt, origin?.settledAt),
        originSeenAt: origin?.observedAt ?? null,
        executorSeenAt: executor?.observedAt ?? null,
        isContainer: all.some(isContainerReport),
      } satisfies SynthWorker;
    })
    .sort((a, b) => a.dispatchId.localeCompare(b.dispatchId));
}
