/** Orca v3 派单宿主机解析与服务端校验。 */
import type { DbClient } from "@/lib/db";
import { OrcaPluginError } from "@/lib/orca/guard";
import { canonicalRemoteKey } from "@/lib/orca/v3/canonical-remote";
import { compareSetupBranches } from "@/lib/orca/v3/branch-compare";
import { recentCommitShas } from "@/lib/orca/v3/json-utils";
import { evaluateHostSetupCandidate, selectHostSetup, HostSelectionError, type HostSelectionResult } from "@/lib/orca/v3/host-select";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { SETTLED_WORKER_STATES } from "@/lib/orca/v3/view-helpers";
import { includingRemovedOrcaRows } from "@/lib/orca/v3/removed-rows";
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
  /** 不传单次覆盖时派单在该检出上实际使用的 push 远端：绑定配置优先，其次检出自身默认远端 */
  defaultPushRemoteName: string | null;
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

/** 绑定仓库所属的逻辑项目（两个绑定写入口共用）：按 legacy 仓库对应的检出行判定，软移除的检出同样计入归属 */
export async function legacyRepoLogicalProjectId(client: DbClient, legacyRepoId: string): Promise<string | null> {
  return (await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ legacyRepoId }), select: { projectId: true } }))?.projectId ?? null;
}

/** push 远端按派单同一范围校验：PINNED 取默认检出；有逻辑项目取其活跃检出；否则取 legacy 仓库自身的活跃检出（没有则走无校验的 legacy 路由） */
export async function assertValidBindingTargets(client: DbClient, input: {
  orcaProjectRefId?: string | null;
  legacyRepoId?: string | null;
  defaultHostSetupId?: string | null;
  hostPolicy?: string | null;
  pushRemoteName?: string | null;
}) {
  let defaultSetup = null;
  if (input.defaultHostSetupId) {
    // 沿用的旧默认检出可能已被移除：这里只核对归属，能否新设为默认由 assertBindableHostSetup 判断
    defaultSetup = await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id: input.defaultHostSetupId }), select: { id: true, projectId: true, removedAt: true, remotesJson: true, forkOfKey: true } });
    if (!defaultSetup || (input.orcaProjectRefId && defaultSetup.projectId !== input.orcaProjectRefId)) {
      throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
    }
  }
  if (!input.pushRemoteName) return;
  const candidates = input.hostPolicy === "PINNED" && defaultSetup
    ? [defaultSetup]
    : await client.orcaHostSetup.findMany({
        where: {
          removedAt: null,
          ...(input.orcaProjectRefId ? { projectId: input.orcaProjectRefId } : input.legacyRepoId ? { legacyRepoId: input.legacyRepoId } : {}),
        },
        select: { remotesJson: true, forkOfKey: true },
      });
  if (!candidates.length && !input.orcaProjectRefId && input.legacyRepoId) return;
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
  /** 离线排队（v5 #9 自动接手）：只因主机离线而不可用的检出照常选中，指令排队待节点上线 */
  allowOffline?: boolean;
  /**
   * Bot 规划接手：规划由 Bot 本人在自己的机器上完成，检出必须与它同机。没有同机检出、绑定固定在别的主机或同机检出不具备
   * 配置的 push 远端时抛 409 bot_host_no_checkout，绝不改派到不拥有该 Bot 的机器；同机检出只是离线时照常排队
   */
  requireBotHost?: { instanceId: string | null; legacyHostId: string };
}): Promise<ResolvedDispatchHost> {
  const botHostError = () => new OrcaPluginError(409, "bot_host_no_checkout", "Bot 所在机器暂无该仓库的可用检出，未派发到其他机器");
  const onBotHost = (instanceId: string | null, legacyHostId: string | null) =>
    !input.requireBotHost || (input.requireBotHost.instanceId && instanceId ? instanceId === input.requireBotHost.instanceId : legacyHostId === input.requireBotHost.legacyHostId);
  if (input.binding.hostPolicy === "PINNED" && !input.binding.defaultHostSetupId && !input.requestedHostSetupId) {
    throw new OrcaPluginError(409, "pinned_setup_not_ready", "项目为固定宿主机策略但未配置默认主机检出，已拒绝静默改派");
  }
  // 默认检出一致性校验延后到“无 v3 检出”的固定/指定拒绝之后：物理缺失的旧默认值不得掩盖 409
  const assertDefaultSetupConsistent = async () => {
    if (!input.binding.defaultHostSetupId) return;
    // 默认检出被移除后，AUTO 派单改选其他有效检出，不因旧默认值报错
    const defaultSetup = await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id: input.binding.defaultHostSetupId }), select: { projectId: true } });
    if (!defaultSetup || (input.binding.orcaProjectRefId && defaultSetup.projectId !== input.binding.orcaProjectRefId)) {
      throw new OrcaPluginError(400, "invalid_default_setup", "默认主机检出必须属于该绑定对应的逻辑项目");
    }
  };
  const rawSetups = await client.orcaHostSetup.findMany({
    where: {
      removedAt: null,
      ...(input.binding.orcaProjectRefId ? { projectId: input.binding.orcaProjectRefId } : { legacyRepoId: input.legacyRepoId }),
    },
    include: { instance: { include: { peerLinks: false } } },
    orderBy: { id: "asc" },
  });
  // stale 实例（节点 / 主机已删除）上的检出既不进入可选宿主机列表，也不作为派单目标；只剩 stale 检出时拒绝派单，绝不回退到 legacy 路由
  const setups = await dropStaleInstanceRows(client, rawSetups);
  if (!setups.length) {
    // 固定/指定宿主机绝不回退 legacy 仓库路由或改派其他宿主机
    if (input.requestedHostSetupId) {
      throw new OrcaPluginError(409, "host_setup_not_ready", "指定宿主机当前不可用，已拒绝静默改派");
    }
    if (input.binding.hostPolicy === "PINNED") {
      throw new OrcaPluginError(409, "pinned_setup_not_ready", "固定默认宿主机当前不可用，已拒绝静默改派");
    }
    await assertDefaultSetupConsistent();
    if (input.binding.orcaProjectRefId || rawSetups.length) {
      throw new OrcaPluginError(409, "no_ready_setup", "绑定 Orca 项目当前没有可用检出，已拒绝改派到无关宿主机");
    }
    // 纯 v2/未升级数据仍走兼容路径：没有 v3 Setup 时回退到 legacy repo/node 路由。
    const legacy = await client.orcaRepo.findUnique({ where: { id: input.legacyRepoId } });
    if (!legacy) throw new OrcaPluginError(409, "host_unmanaged", "绑定项目没有可寻址的 Orca Setup");
    if (!onBotHost(null, legacy.hostId)) throw botHostError();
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
  await assertDefaultSetupConsistent();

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

  const allCandidates = setups.map((s) => {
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
  const botHostSetupIds = new Set(setups.filter((s) => onBotHost(s.instanceId, s.instance.legacyHostId)).map((s) => s.id));
  if (!botHostSetupIds.size || (pinned && !botHostSetupIds.has(pinned))) throw botHostError();
  const candidates = allCandidates.filter((c) => botHostSetupIds.has(c.setupId));
  // 未固定/未指定宿主机且明确配置了 push 远端：只在具备该安全远端的就绪检出中选机，
  // 与保存口径（任一检出具备即可）自洽；没有任何就绪检出具备时保持原选机并按契约报 push_remote_forbidden
  const explicitPush = input.requestedPushRemoteName ?? input.binding.pushRemoteName ?? null;
  let selectable = candidates;
  if (!pinned && explicitPush) {
    const setupById = new Map(setups.map((s) => [s.id, s]));
    const capable = candidates.filter((c) => (evaluateHostSetupCandidate(c).ready || (input.allowOffline && evaluateHostSetupCandidate({ ...c, online: true }).ready)) && setupHasSafePushRemote(setupById.get(c.setupId)!, explicitPush));
    if (capable.length) selectable = capable;
  }
  let selection: HostSelectionResult;
  try {
    selection = selectHostSetup({ candidates: selectable, pinnedSetupId: pinned, botInstanceId: input.botInstanceId ?? null, allowOffline: input.allowOffline === true });
  } catch (e) {
    if (e instanceof HostSelectionError) throw new OrcaPluginError(409, e.code, e.message);
    throw e;
  }
  if (selectable.length !== allCandidates.length) {
    const kept = new Set(selection.candidates.map((c) => c.setupId));
    selection = { ...selection, candidates: [...selection.candidates, ...allCandidates.filter((c) => !kept.has(c.setupId)).map(evaluateHostSetupCandidate)] };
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
      if (input.requireBotHost) throw botHostError();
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
      defaultPushRemoteName: input.binding.pushRemoteName ?? s.pushRemoteName ?? null,
      remotes: arr(s.remotesJson).map((x) => x && typeof x === "object" ? (x as { name?: unknown }).name : null).filter((x): x is string => typeof x === "string" && !!x),
    };
  });
  return { setup, options, selection, pushRemoteName };
}

/** 从 installationId 解析合成实例的归属节点 id（legacy-node:<id> / peer-view:<id>:<rest>） */
function syntheticOwnerNodeId(installationId: string): string | null {
  const legacy = "legacy-node:";
  if (installationId.startsWith(legacy)) return installationId.slice(legacy.length) || null;
  const peer = "peer-view:";
  if (installationId.startsWith(peer)) {
    const rest = installationId.slice(peer.length);
    const sep = rest.indexOf(":");
    return (sep >= 0 ? rest.slice(0, sep) : rest) || null;
  }
  return null;
}

/** 检出作为项目默认检出的可绑定性：missing = 检出/实例不存在或已移除；node_revoked = 归属节点已撤销或删除；unmanaged = 实例已脱管（无有效同步节点），pinned 时还要求满足派单受管判据 */
export async function hostSetupBindability(client: DbClient, setupId: string, opts: { pinned?: boolean } = {}): Promise<"ok" | "missing" | "node_revoked" | "unmanaged"> {
  const setup = await client.orcaHostSetup.findUnique({
    where: { id: setupId, removedAt: null },
    select: { id: true, instance: { select: { id: true, nodeId: true, installationId: true, authority: true } } },
  });
  if (!setup?.instance) return "missing";
  const ownerNodeId = setup.instance.nodeId ?? syntheticOwnerNodeId(setup.instance.installationId);
  if (!ownerNodeId) return "unmanaged";
  const node = await client.orcaBridgeNode.findUnique({ where: { id: ownerNodeId }, select: { enabled: true } });
  if (!node || node.enabled !== true) return "node_revoked";
  if (opts.pinned && !(setup.instance.authority === "bridge" && !!setup.instance.nodeId)) return "unmanaged";
  return "ok";
}

/** 可绑定性断言：不可绑定时抛出面向用户的 OrcaPluginError */
export async function assertBindableHostSetup(client: DbClient, setupId: string, opts: { pinned?: boolean } = {}): Promise<void> {
  const state = await hostSetupBindability(client, setupId, opts);
  if (state === "missing") throw new OrcaPluginError(400, "invalid_payload", "默认主机检出不存在或已移除");
  if (state === "node_revoked") {
    throw new OrcaPluginError(409, "host_setup_node_revoked", "默认主机检出所属的同步节点已撤销或已移除，无法设为默认检出");
  }
  if (state === "unmanaged") {
    throw new OrcaPluginError(409, "host_setup_unmanaged", "默认主机检出所属实例已脱管（没有有效的同步节点），无法设为默认检出");
  }
}
