/** Orca v3 跨机开发宿主机选择（纯函数）。 */

export type HostSelectReasonCode =
  | "pinned_default"
  | "same_host_as_bot"
  | "newer_base_branch"
  | "lower_worker_load"
  | "stable_order";

export type HostNotReadyReason = "host_offline" | "dir_missing" | "removed" | "unmanaged";

export type HostSelectionCandidate = {
  setupId: string;
  /** 稳定排序用的跨机 setupRef（通常 orcaRepoId）；缺省回退 setupId。 */
  setupRef?: string | null;
  instanceId: string;
  instanceName?: string | null;
  displayName?: string | null;
  online?: boolean;
  dirExists?: boolean;
  removedAt?: Date | number | string | null;
  managed?: boolean;
  /** 基线分支最近提交/活跃时间，毫秒时间戳；越大越新。 */
  baseBranchTouchedAt?: number | null;
  runningWorkerCount?: number;
};

export type HostSelectionEvaluated = HostSelectionCandidate & {
  ready: boolean;
  notReadyReason?: HostNotReadyReason;
};

export type SelectHostSetupInput = {
  candidates: HostSelectionCandidate[];
  pinnedSetupId?: string | null;
  botInstanceId?: string | null;
  /** 离线排队（v5 #9 自动接手）：只因主机离线而不可用的检出也可选中（指令排队，节点上线后投递）；在线就绪的检出始终优先 */
  allowOffline?: boolean;
};

export type HostSelectionResult = {
  selected: HostSelectionEvaluated;
  candidates: HostSelectionEvaluated[];
  reason: HostSelectReasonCode;
  reasonLabel: string;
};

export const HOST_SELECT_REASON_LABELS: Record<HostSelectReasonCode, string> = {
  pinned_default: "项目固定默认宿主机",
  same_host_as_bot: "与专职 Bot 同机",
  newer_base_branch: "基线分支更新",
  lower_worker_load: "运行 Worker 更少",
  stable_order: "稳定顺序兜底",
};

export class HostSelectionError extends Error {
  code: "pinned_setup_not_ready" | "no_ready_setup";
  notReadyReason?: HostNotReadyReason;
  constructor(code: "pinned_setup_not_ready" | "no_ready_setup", message: string, notReadyReason?: HostNotReadyReason) {
    super(message);
    this.code = code;
    this.notReadyReason = notReadyReason;
  }
}

export function evaluateHostSetupCandidate(candidate: HostSelectionCandidate): HostSelectionEvaluated {
  if (candidate.removedAt != null) return { ...candidate, ready: false, notReadyReason: "removed" };
  if (candidate.managed === false) return { ...candidate, ready: false, notReadyReason: "unmanaged" };
  if (candidate.online === false) return { ...candidate, ready: false, notReadyReason: "host_offline" };
  if (candidate.dirExists === false) return { ...candidate, ready: false, notReadyReason: "dir_missing" };
  return { ...candidate, ready: true };
}

function stableCompare(a: HostSelectionEvaluated, b: HostSelectionEvaluated): number {
  return String(a.setupRef ?? a.setupId).localeCompare(String(b.setupRef ?? b.setupId)) || String(a.setupId).localeCompare(String(b.setupId));
}

/** 只因主机离线而不可用、允许离线排队时视为可选 */
function evaluateWithOfflineQueue(candidate: HostSelectionCandidate, allowOffline: boolean): HostSelectionEvaluated {
  const evaluated = evaluateHostSetupCandidate(candidate);
  if (!allowOffline || evaluated.notReadyReason !== "host_offline") return evaluated;
  return evaluateHostSetupCandidate({ ...candidate, online: undefined }).ready ? { ...candidate, ready: true } : evaluated;
}

export function selectHostSetup(inputOrCandidates: SelectHostSetupInput | HostSelectionCandidate[], maybeOptions: Omit<SelectHostSetupInput, "candidates"> = {}): HostSelectionResult {
  const input: SelectHostSetupInput = Array.isArray(inputOrCandidates) ? { candidates: inputOrCandidates, ...maybeOptions } : inputOrCandidates;
  const candidates = input.candidates.map((c) => evaluateWithOfflineQueue(c, input.allowOffline === true));
  const byId = new Map(candidates.map((c) => [String(c.setupId), c]));
  const pinnedId = input.pinnedSetupId ? String(input.pinnedSetupId) : null;
  if (pinnedId) {
    const pinned = byId.get(pinnedId);
    if (!pinned) throw new HostSelectionError("pinned_setup_not_ready", "固定默认宿主机不存在，已拒绝静默改派", "unmanaged");
    if (!pinned.ready) throw new HostSelectionError("pinned_setup_not_ready", "固定默认宿主机当前不可用，已拒绝静默改派", pinned.notReadyReason);
    return { selected: pinned, candidates, reason: "pinned_default", reasonLabel: HOST_SELECT_REASON_LABELS.pinned_default };
  }

  const ready = candidates.filter((c) => c.ready).sort(stableCompare);
  if (!ready.length) throw new HostSelectionError("no_ready_setup", "项目没有可用的在线受控宿主机");

  const online = ready.filter((c) => c.online !== false);
  let pool = online.length ? online : ready;
  let reason: HostSelectReasonCode = "stable_order";
  if (input.botInstanceId) {
    const sameHost = pool.filter((c) => String(c.instanceId) === String(input.botInstanceId));
    if (sameHost.length) {
      pool = sameHost;
      reason = "same_host_as_bot";
    }
  }

  const newest = Math.max(...pool.map((c) => c.baseBranchTouchedAt ?? 0));
  const newer = pool.filter((c) => (c.baseBranchTouchedAt ?? 0) === newest);
  if (newer.length < pool.length) {
    pool = newer;
    if (reason !== "same_host_as_bot") reason = "newer_base_branch";
  }

  const lowest = Math.min(...pool.map((c) => c.runningWorkerCount ?? 0));
  const lower = pool.filter((c) => (c.runningWorkerCount ?? 0) === lowest);
  if (lower.length < pool.length) {
    pool = lower;
    if (reason === "stable_order") reason = "lower_worker_load";
  }

  const selected = [...pool].sort(stableCompare)[0];
  const rankedReady = [...ready].sort((a, b) => {
    const botA = input.botInstanceId && String(a.instanceId) === String(input.botInstanceId) ? 0 : 1;
    const botB = input.botInstanceId && String(b.instanceId) === String(input.botInstanceId) ? 0 : 1;
    if (botA !== botB) return botA - botB;
    const touched = (b.baseBranchTouchedAt ?? 0) - (a.baseBranchTouchedAt ?? 0);
    if (touched !== 0) return touched;
    const workers = (a.runningWorkerCount ?? 0) - (b.runningWorkerCount ?? 0);
    if (workers !== 0) return workers;
    return stableCompare(a, b);
  });
  const rankedNotReady = candidates.filter((c) => !c.ready);
  return { selected, candidates: [...rankedReady, ...rankedNotReady], reason, reasonLabel: HOST_SELECT_REASON_LABELS[reason] };
}
