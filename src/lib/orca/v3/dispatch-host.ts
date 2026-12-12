/** Orca v3 派单宿主机解析与服务端校验。 */
import type { DbClient } from "@/lib/db";
import { OrcaPluginError } from "@/lib/orca/guard";
import { canonicalRemoteKey } from "@/lib/orca/v3/canonical-remote";
import { compareSetupBranches } from "@/lib/orca/v3/branch-compare";
import { recentCommitShas } from "@/lib/orca/v3/json-utils";
import { selectHostSetup, HostSelectionError, type HostSelectionResult } from "@/lib/orca/v3/host-select";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { SETTLED_WORKER_STATES } from "@/lib/orca/v3/view-helpers";
import { dropStaleInstanceRows } from "@/lib/orca/v3/session-link";

type JsonArray = unknown[];

function arr(raw: string | null | undefined): JsonArray {
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}

function branches(raw: string | null | undefined): { name: string; head: string }[] {
  return arr(raw).map((x) => x && typeof x === "object" ? x as { name: string; head: string } : null).filter((x): x is { name: string; head: string } => !!x?.name && !!x?.head);
}

function shas(raw: string | null | undefined): string[] {
  return recentCommitShas(raw);
}

export type DispatchHostOptionDTO = {
  setupId: string;
  orcaRepoId: string;
  legacyRepoId: string | null;
  instanceId: string;
  instanceName: string;
  displayName: string;
  ready: boolean;
  notReadyReason?: string;
  autoSelected: boolean;
  selectionReason?: string;
  selectionReasonLabel?: string;
  runningWorkerCount: number;
  currentBranch: string | null;
  defaultBranch: string | null;
  pushRemoteName: string | null;
  /** 该检出的远端名列表（仅名字，供推送远端选择器） */
  remotes: string[];
};

export type ResolvedDispatchHost = {
  setup: {
    id: string | null; orcaRepoId: string; legacyRepoId: string | null; projectId: string | null;
    instanceId: string | null; displayName: string; pushRemoteName: string | null; forkOfKey: string | null;
    remotesJson: string; defaultBranch: string | null; currentBranch: string | null;
  };
  options: DispatchHostOptionDTO[];
  selection: HostSelectionResult;
  pushRemoteName: string | null;
};


export async function pickDefaultHostSetup(client: DbClient, projectId: string, opts: { botInstanceId?: string | null } = {}) {
  // stale 实例（节点 / 主机已删除）上的检出不参与默认宿主机选择
  const setups = await dropStaleInstanceRows(client, await client.orcaHostSetup.findMany({
    where: { projectId, removedAt: null },
    include: { instance: true },
    orderBy: { orcaRepoId: "asc" },
  }));
  if (!setups.length) return null;
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: setups.map((s) => s.instance.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  try {
    const selection = selectHostSetup({
      candidates: setups.map((s) => ({
        setupId: s.id,
        setupRef: s.orcaRepoId,
        instanceId: s.instanceId,
        instanceName: s.instance.name,
        displayName: s.displayName,
        online: isInstanceOnline(s.instance, s.instance.nodeId ? nodeById.get(s.instance.nodeId) : null),
        dirExists: s.dirExists,
        removedAt: s.removedAt,
        managed: s.instance.authority === "bridge" && !!s.instance.nodeId,
        baseBranchTouchedAt: s.lastActivityAt?.getTime() ?? 0,
      })),
      botInstanceId: opts.botInstanceId ?? null,
    });
    return setups.find((s) => s.id === selection.selected.setupId) ?? null;
  } catch (e) {
    if (e instanceof HostSelectionError) return null;
    throw e;
  }
}

function setupHasSafePushRemote(setup: { remotesJson: string; forkOfKey: string | null }, pushRemoteName: string) {
  if (pushRemoteName === "upstream") return false;
  const remotes = arr(setup.remotesJson).map((x) => x && typeof x === "object" ? x as { name?: string; url?: string } : null).filter((x): x is { name?: string; url?: string } => !!x?.name);
  const remote = remotes.find((r) => r.name === pushRemoteName);
  if (!remote) return false;
  const key = remote.url ? canonicalRemoteKey(remote.url) : null;
  return !(setup.forkOfKey && key === setup.forkOfKey);
}

export async function assertValidBindingTargets(client: DbClient, input: {
  orcaProjectRefId?: string | null;
  defaultHostSetupId?: string | null;
  hostPolicy?: string | null;
  pushRemoteName?: string | null;
}) {
  let defaultSetup = null;
  if (input.defaultHostSetupId) {
    defaultSetup = await client.orcaHostSetup.findUnique({ where: { id: input.defaultHostSetupId }, select: { id: true, projectId: true, removedAt: true, remotesJson: true, forkOfKey: true } });
    if (!defaultSetup || (input.orcaProjectRefId && defaultSetup.projectId !== input.orcaProjectRefId)) {
      throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
    }
  }
  if (!input.pushRemoteName) return;
  const candidates = input.hostPolicy === "PINNED" && defaultSetup
    ? [defaultSetup]
    : await client.orcaHostSetup.findMany({ where: { projectId: input.orcaProjectRefId ?? undefined, removedAt: null }, select: { remotesJson: true, forkOfKey: true } });
  if (!candidates.some((s) => setupHasSafePushRemote(s, input.pushRemoteName!))) {
    throw new OrcaPluginError(400, "push_remote_forbidden", "指定 push 远端不存在、指向上游或不是安全 fork 远端");
  }
}

export async function resolveDispatchHostSetup(client: DbClient, input: {
  binding: { orcaProjectRefId?: string | null; defaultHostSetupId?: string | null; hostPolicy?: string | null; pushRemoteName?: string | null };
  legacyRepoId: string;
  botInstanceId?: string | null;
  requestedHostSetupId?: string | null;
  requestedPushRemoteName?: string | null;
  baseBranch: string;
}): Promise<ResolvedDispatchHost> {
  if (input.binding.defaultHostSetupId) {
    const defaultSetup = await client.orcaHostSetup.findUnique({ where: { id: input.binding.defaultHostSetupId }, select: { projectId: true } });
    if (!defaultSetup || (input.binding.orcaProjectRefId && defaultSetup.projectId !== input.binding.orcaProjectRefId)) {
      throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
    }
  }
  const rawSetups = await client.orcaHostSetup.findMany({
    where: input.binding.orcaProjectRefId
      ? { projectId: input.binding.orcaProjectRefId, removedAt: null }
      : { legacyRepoId: input.legacyRepoId, removedAt: null },
    include: { instance: { include: { peerLinks: false } } },
    orderBy: { id: "asc" },
  });
  // stale 实例（节点 / 主机已删除）上的检出既不进入可选宿主机列表，也不作为派单目标；只剩 stale 检出时拒绝派单，绝不回退到 legacy 路由
  const setups = await dropStaleInstanceRows(client, rawSetups);
  if (!setups.length) {
    if (input.binding.orcaProjectRefId || rawSetups.length) {
      throw new OrcaPluginError(409, "no_ready_setup", "绑定 Orca 项目当前没有可用检出，已拒绝改派到无关宿主机");
    }
    // 纯 v2/未升级数据仍走兼容路径：没有 v3 Setup 时回退到 legacy repo/node 路由。
    const legacy = await client.orcaRepo.findUnique({ where: { id: input.legacyRepoId } });
    if (!legacy) throw new OrcaPluginError(409, "host_unmanaged", "绑定项目没有可寻址的 Orca Setup");
    const fallbackSetup = {
      id: null, orcaRepoId: legacy.orcaRepoId, legacyRepoId: legacy.id, projectId: null,
      instanceId: null, displayName: legacy.displayName, pushRemoteName: input.binding.pushRemoteName ?? null,
      forkOfKey: null, remotesJson: legacy.remotesJson, defaultBranch: legacy.defaultBranch, currentBranch: legacy.currentBranch,
    };
    return {
      setup: fallbackSetup,
      options: [],
      selection: { selected: { setupId: legacy.id, instanceId: "", ready: true }, candidates: [], reason: "stable_order", reasonLabel: "稳定顺序兜底" },
      pushRemoteName: fallbackSetup.pushRemoteName,
    };
  }

  const instanceIds = [...new Set(setups.map((s) => s.instanceId))];
  const nodes = await client.orcaBridgeNode.findMany({ where: { id: { in: instanceIds.map((i) => setups.find((s) => s.instanceId === i)?.instance.nodeId).filter((x): x is string => !!x) } } });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const activeWorkers = await client.orcaWorker.groupBy({
    by: ["executorInstanceId"],
    where: { executorInstanceId: { in: instanceIds }, settledAt: null, state: { notIn: [...SETTLED_WORKER_STATES] } },
    _count: { _all: true },
  });
  const workerCount = new Map(activeWorkers.map((w) => [w.executorInstanceId, w._count._all]));

  const compareShapes = setups.map((s) => ({ branches: branches(s.branchesJson), currentBranch: input.baseBranch, recentCommitShas: shas(s.recentCommitsJson) }));
  const aheadScore = new Map<string, number>();
  for (let i = 0; i < setups.length; i++) {
    let score = 0;
    for (let j = 0; j < setups.length; j++) {
      if (i === j) continue;
      const row = compareSetupBranches(compareShapes[i], compareShapes[j]).find((x) => x.branch === input.baseBranch);
      if (row?.relation === "a_ahead") score += 1;
      if (row?.relation === "a_behind") score -= 1;
    }
    aheadScore.set(setups[i].id, score);
  }

  const candidates = setups.map((s) => {
    const node = s.instance.nodeId ? nodeById.get(s.instance.nodeId) : null;
    return {
      setupId: s.id,
      setupRef: s.orcaRepoId,
      instanceId: s.instanceId,
      instanceName: s.instance.name,
      displayName: s.displayName,
      online: isInstanceOnline(s.instance, node),
      dirExists: s.dirExists,
      removedAt: s.removedAt,
      managed: s.instance.authority === "bridge" && !!s.instance.nodeId,
      baseBranchTouchedAt: aheadScore.get(s.id) ?? 0,
      runningWorkerCount: workerCount.get(s.instanceId) ?? 0,
    };
  });
  const pinned = input.requestedHostSetupId ?? (input.binding.hostPolicy === "PINNED" ? input.binding.defaultHostSetupId : null);
  let selection: HostSelectionResult;
  try {
    selection = selectHostSetup({ candidates, pinnedSetupId: pinned, botInstanceId: input.botInstanceId ?? null });
  } catch (e) {
    if (e instanceof HostSelectionError) throw new OrcaPluginError(409, e.code, e.message);
    throw e;
  }
  if (input.requestedHostSetupId && selection.selected.setupId !== input.requestedHostSetupId) {
    throw new OrcaPluginError(409, "host_setup_not_ready", "指定宿主机当前不可用，已拒绝静默改派");
  }
  const setup = setups.find((s) => s.id === selection.selected.setupId);
  if (!setup || (input.binding.orcaProjectRefId && setup.projectId !== input.binding.orcaProjectRefId)) {
    throw new OrcaPluginError(409, "no_ready_setup", "绑定 Orca 项目当前没有可用检出，已拒绝改派到无关宿主机");
  }

  const remotes = arr(setup.remotesJson).map((x) => x && typeof x === "object" ? x as { name?: string; url?: string } : null).filter((x): x is { name?: string; url?: string } => !!x?.name);
  const requestedPush = input.requestedPushRemoteName ?? input.binding.pushRemoteName ?? setup.pushRemoteName ?? null;
  let pushRemoteName: string | null = null;
  if (requestedPush) {
    const remote = remotes.find((r) => r.name === requestedPush);
    const key = remote?.url ? canonicalRemoteKey(remote.url) : null;
    if (!remote || requestedPush === "upstream" || (setup.forkOfKey && key === setup.forkOfKey)) {
      throw new OrcaPluginError(400, "push_remote_forbidden", "指定 push 远端不存在、指向上游或不是该 Setup 的安全 fork 远端");
    }
    pushRemoteName = requestedPush;
  }

  const evaluatedById = new Map(selection.candidates.map((c) => [c.setupId, c]));
  const options = setups.map((s) => {
    const ev = evaluatedById.get(s.id);
    return {
      setupId: s.id,
      orcaRepoId: s.orcaRepoId,
      legacyRepoId: s.legacyRepoId,
      instanceId: s.instanceId,
      instanceName: s.instance.name,
      displayName: s.displayName,
      ready: ev?.ready === true,
      notReadyReason: ev?.notReadyReason,
      autoSelected: s.id === selection.selected.setupId,
      selectionReason: s.id === selection.selected.setupId ? selection.reason : undefined,
      selectionReasonLabel: s.id === selection.selected.setupId ? selection.reasonLabel : undefined,
      runningWorkerCount: workerCount.get(s.instanceId) ?? 0,
      currentBranch: s.currentBranch,
      defaultBranch: s.defaultBranch,
      pushRemoteName: s.pushRemoteName,
      remotes: arr(s.remotesJson).map((x) => x && typeof x === "object" ? (x as { name?: unknown }).name : null).filter((x): x is string => typeof x === "string" && !!x),
    };
  });
  return { setup, options, selection, pushRemoteName };
}
