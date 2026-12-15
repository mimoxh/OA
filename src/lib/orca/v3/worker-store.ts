/** OrcaWorker 报告落库：同一 dispatchId 跨实例字段级合并。 */
import type { DbClient } from "@/lib/db";
import { sanitizeOrcaText } from "../redact";
import { synthesizeWorkers } from "./worker-synth";
import { includingRemovedOrcaRows } from "./removed-rows";
import { WORKER_ITEM_LINK_KINDS } from "./ui-shared";

type ReportInput = {
  dispatchId: string;
  orcaTaskId?: string | null;
  orcaRunId?: string | null;
  workerState: string;
  dispatchStatus?: string | null;
  stage?: string | null;
  liveness?: string | null;
  activity?: string | null;
  waitingOnHuman?: boolean | null;
  coordinatedFrom?: string | null;
  executorHostLabel?: string | null;
  workspaceKey?: string | null;
  orcaRepoId?: string | null;
  title?: string | null;
  agent?: string | null;
  retryOfDispatchId?: string | null;
  orcaSessionId?: string | null;
  lastSaid?: string | null;
  outputCursor?: string | null;
  startedAt?: string | number | null;
  settledAt?: string | number | null;
};


function hostPart(label: string) {
  const trimmed = label.trim();
  if (trimmed.includes(":")) {
    const maybeHost = trimmed.split(":")[0];
    if (maybeHost && /^\d+(?:\.\d+){3}$/.test(maybeHost)) return maybeHost;
  }
  return trimmed.replace(/:\d+$/, "");
}

/** 实例上报里的 "local" 就是「上报这份载荷的本机」，不是某台名叫 local 的机器。 */
export function isLocalExecutorLabel(label: string | null | undefined): boolean {
  return typeof label === "string" && label.trim().toLowerCase() === "local";
}

export async function resolveExecutorInstanceId(client: DbClient, reportingInstanceId: string, label: string | null | undefined) {
  if (!label) return null;
  const wanted = label.trim();
  if (!wanted) return null;
  if (isLocalExecutorLabel(wanted)) return reportingInstanceId;
  const wantedHost = hostPart(wanted);
  const peers = await client.orcaPeerLink.findMany({
    where: { fromInstanceId: reportingInstanceId, peerInstanceId: { not: null } },
    select: { name: true, endpointHost: true, peerInstanceId: true },
  });
  for (const peer of peers) {
    const endpoint = peer.endpointHost?.trim() ?? "";
    if (peer.name === wanted || endpoint === wanted || (endpoint && hostPart(endpoint) === wantedHost)) return peer.peerInstanceId;
  }
  const named = await client.orcaInstance.findFirst({ where: { name: wanted }, select: { id: true } });
  return named?.id ?? null;
}

function time(v: string | number | null | undefined): number | null {
  if (v === null || v === undefined) return null;
  const t = typeof v === "number" ? v : new Date(v).getTime();
  return Number.isNaN(t) ? null : t;
}

export async function upsertWorkerReports(client: DbClient, instanceId: string, rows: readonly ReportInput[], now: Date) {
  const reports = rows.map((w) => ({
    dispatchId: w.dispatchId,
    instanceId,
    observedAt: now.getTime(),
    workerState: w.workerState,
    dispatchStatus: w.dispatchStatus ?? null,
    stage: w.stage ?? null,
    liveness: w.liveness ?? null,
    activity: w.activity ? sanitizeOrcaText(w.activity) : null,
    waitingOnHuman: w.waitingOnHuman ?? null,
    coordinatedFrom: w.coordinatedFrom ?? null,
    executorHostLabel: w.executorHostLabel ? sanitizeOrcaText(w.executorHostLabel) : null,
    workspaceKey: w.workspaceKey ?? null,
    orcaRepoId: w.orcaRepoId ?? null,
    title: w.title ? sanitizeOrcaText(w.title) : null,
    agent: w.agent ?? null,
    retryOfDispatchId: w.retryOfDispatchId ?? null,
    orcaSessionId: w.orcaSessionId ?? null,
    lastSaid: w.lastSaid ? sanitizeOrcaText(w.lastSaid) : null,
    outputCursor: w.outputCursor ?? null,
    startedAt: time(w.startedAt),
    settledAt: time(w.settledAt),
    orcaTaskId: w.orcaTaskId ?? null,
    orcaRunId: w.orcaRunId ?? null,
  }));
  for (const sw of synthesizeWorkers(reports)) {
    const existing = await client.orcaWorker.findUnique({ where: { dispatchId: sw.dispatchId } });
    const hostInstanceId = sw.executorInstanceId ?? sw.originInstanceId;
    // Worker 记的是在哪个检出、哪个工作区跑的：跑完后检出或工作区被移除，这层归属仍然成立
    const hostSetup = !sw.hostSetupId && sw.orcaRepoId && hostInstanceId
      ? await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ instanceId_orcaRepoId: { instanceId: hostInstanceId, orcaRepoId: sw.orcaRepoId } }), select: { id: true } }).catch(() => null)
      : null;
    const merged = {
      orcaTaskId: (sw.originInstanceId ? sw.orcaTaskId : null) ?? existing?.orcaTaskId ?? sw.orcaTaskId ?? null,
      orcaRunId: sw.orcaRunId ?? existing?.orcaRunId ?? null,
      originInstanceId: sw.originInstanceId ?? existing?.originInstanceId ?? null,
      executorInstanceId: sw.executorInstanceId ?? existing?.executorInstanceId ?? null,
      executorHostLabel: sw.executorHostLabel ?? existing?.executorHostLabel ?? null,
      coordinatedFrom: sw.coordinatedFrom ?? existing?.coordinatedFrom ?? null,
      workspaceKey: sw.workspaceKey ?? existing?.workspaceKey ?? null,
      hostSetupId: sw.hostSetupId ?? hostSetup?.id ?? existing?.hostSetupId ?? null,
      title: (sw.originInstanceId ? sw.title : null) ?? existing?.title ?? sw.title ?? null,
      agent: sw.agent ?? existing?.agent ?? null,
      state: existing && ["succeeded", "failed", "canceled", "stopped"].includes(existing.state) && !["succeeded", "failed", "canceled", "stopped"].includes(sw.state ?? "") ? existing.state : (sw.state ?? existing?.state ?? "unknown"),
      dispatchStatus: sw.dispatchStatus ?? existing?.dispatchStatus ?? null,
      stage: sw.stage ?? existing?.stage ?? null,
      liveness: sw.liveness ?? existing?.liveness ?? null,
      activity: sw.activity ?? existing?.activity ?? null,
      waitingOnHuman: sw.waitingOnHuman ?? existing?.waitingOnHuman ?? false,
      retryOfDispatchId: sw.retryOfDispatchId ?? existing?.retryOfDispatchId ?? null,
      orcaSessionId: sw.orcaSessionId ?? existing?.orcaSessionId ?? null,
      lastSaid: sw.lastSaid ?? existing?.lastSaid ?? null,
      outputCursor: sw.outputCursor ?? existing?.outputCursor ?? null,
      startedAt: sw.startedAt ? new Date(sw.startedAt) : (existing?.startedAt ?? null),
      settledAt: sw.settledAt ? new Date(sw.settledAt) : (existing?.settledAt ?? null),
      originSeenAt: sw.originInstanceId ? now : (existing?.originSeenAt ?? null),
      executorSeenAt: sw.executorInstanceId ? now : (existing?.executorSeenAt ?? null),
    };
    if (!merged.executorHostLabel) {
      const link = await client.orcaBotItemLink.findFirst({
        where: { ref: sw.dispatchId, kind: { in: [...WORKER_ITEM_LINK_KINDS] }, executorHostLabel: { not: null } },
        orderBy: { updatedAt: "desc" },
        select: { executorHostLabel: true },
      });
      merged.executorHostLabel = link?.executorHostLabel ?? null;
    }
    // "local" 相对于上报它的那台实例：本轮上报即本机；沿用旧行的 local 标签时回到当初的 origin 实例
    if (!merged.executorInstanceId && isLocalExecutorLabel(merged.executorHostLabel)) {
      merged.executorInstanceId = isLocalExecutorLabel(sw.executorHostLabel) ? instanceId : (existing?.originInstanceId ?? sw.originInstanceId ?? null);
    }
    if (!merged.executorInstanceId && merged.executorHostLabel && merged.executorHostLabel !== "未归属" && !isLocalExecutorLabel(merged.executorHostLabel)) {
      merged.executorInstanceId = await resolveExecutorInstanceId(client, instanceId, merged.executorHostLabel);
    }
    // 没有任何跨机 host 线索、且工作区就在上报实例本机：同样归属到上报实例
    if (!merged.executorInstanceId && !merged.executorHostLabel && merged.workspaceKey && sw.originInstanceId === instanceId && !merged.coordinatedFrom) {
      const localWt = await client.orcaWorktree.findUnique({ where: includingRemovedOrcaRows({ instanceId_workspaceKey: { instanceId, workspaceKey: merged.workspaceKey } }), select: { id: true } });
      if (localWt) merged.executorInstanceId = instanceId;
    }
    if (!merged.executorInstanceId && !merged.executorHostLabel) merged.executorHostLabel = "未归属";
    if (existing) await client.orcaWorker.update({ where: { id: existing.id }, data: merged });
    else await client.orcaWorker.create({ data: { dispatchId: sw.dispatchId, ...merged } });
  }
}
