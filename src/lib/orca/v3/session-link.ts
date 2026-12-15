/** worktree agent 的原始 orcaSessionId -> OA OrcaSession.id 主键（按 (instanceId, orcaSessionId) 批量关联）。 */
import type { DbClient } from "@/lib/db";
import { hasBotCapability, orcaBotAclSelect, type OrcaBotAclRow } from "@/lib/orca/ownership";
import { isFoldedTopicState } from "@/lib/orca/v3/chat-state";
import { groupKeyInstallationId, groupKeysToOpaque } from "@/lib/orca/v3/session-derive";

export type SessionRowResolver = (instanceId: string | null | undefined, orcaSessionId: string | null | undefined) => string | null;

type SessionProjectionRow = { hostId: string | null; botId: string | null; sharedProjectId: string | null };
export type SessionSourceRow = { instanceId: string | null; host: { nodeId: string } | null };
export type SessionOrcaIdVisibility = { visible: Set<string>; hidden: Set<string>; resolvedInstanceIds: Set<string>; staleInstanceIds: Set<string> };

/** Bot 自己的会话所在的来源（实例行，或其主机下的 legacy 行）：按事项 / 运行上记的原始 chat id 找 Bot 会话时，用它作 where 的 OR */
export function botHomeSources(bot: { instanceId: string | null; hostId: string }): ({ instanceId: string } | { hostId: string })[] {
  return [...(bot.instanceId ? [{ instanceId: bot.instanceId }] : []), { hostId: bot.hostId }];
}

export function sessionSnapshotKey(instanceId: string, orcaSessionId: string): string {
  return `${instanceId}\u0000${orcaSessionId}`;
}

/**
 * 撤销节点移除留下的实例墓碑：现行移除写 authority "removed"；升级前的移除只清空 nodeId 与 legacyHostId、authority 仍是 "bridge"。
 * ingest 写入的受管 bridge 实例必带 nodeId（legacy 投影另带 legacyHostId），两者皆空的 bridge 行只可能是这种历史墓碑；peer_view 等非 bridge 权威不在此列。
 * 只有同一 installationId 在新节点上的心跳重新写回 nodeId（authority 回到 "bridge"）才会解除墓碑。
 */
export function isInstanceTombstone(instance: { authority: string; nodeId: string | null; legacyHostId: string | null }): boolean {
  return instance.authority === "removed" || (instance.authority === "bridge" && instance.nodeId === null && instance.legacyHostId === null);
}

/** 批量解析实例所属现存桥节点，并标出墓碑实例（isInstanceTombstone）与 nodeId / legacyHostId 悬挂在已删除节点或主机上的 stale 实例。 */
export async function loadInstanceNodeResolution(
  client: DbClient,
  instanceIds: readonly (string | null | undefined)[],
): Promise<{ nodeByInstance: Map<string, string | null>; staleInstanceIds: Set<string> }> {
  const ids = [...new Set(instanceIds.filter((x): x is string => !!x))];
  const nodeByInstance = new Map<string, string | null>(ids.map((id) => [id, null]));
  const staleInstanceIds = new Set<string>();
  if (!ids.length) return { nodeByInstance, staleInstanceIds };
  const instances = await client.orcaInstance.findMany({
    where: { id: { in: ids } },
    select: { id: true, nodeId: true, legacyHostId: true, authority: true },
  });
  const legacyHostIds = [...new Set(instances.filter((i) => i.nodeId === null && i.legacyHostId !== null).map((i) => i.legacyHostId!))];
  const legacyHosts = legacyHostIds.length
    ? await client.orcaHost.findMany({ where: { id: { in: legacyHostIds } }, select: { id: true, nodeId: true } })
    : [];
  const legacyNodeByHost = new Map(legacyHosts.map((h) => [h.id, h.nodeId]));
  const candidates = new Map<string, string>();
  for (const instance of instances) {
    const candidate = instance.nodeId !== null ? instance.nodeId : instance.legacyHostId !== null ? legacyNodeByHost.get(instance.legacyHostId) ?? null : null;
    if (candidate !== null) candidates.set(instance.id, candidate);
  }
  const candidateNodeIds = [...new Set(candidates.values())];
  const existingNodes = candidateNodeIds.length
    ? await client.orcaBridgeNode.findMany({ where: { id: { in: candidateNodeIds } }, select: { id: true } })
    : [];
  const existingNodeIds = new Set(existingNodes.map((n) => n.id));
  for (const instance of instances) {
    if (isInstanceTombstone(instance)) {
      staleInstanceIds.add(instance.id);
      continue;
    }
    const candidate = candidates.get(instance.id);
    if (candidate !== undefined && existingNodeIds.has(candidate)) nodeByInstance.set(instance.id, candidate);
    else if (instance.nodeId !== null || instance.legacyHostId !== null) staleInstanceIds.add(instance.id);
  }
  return { nodeByInstance, staleInstanceIds };
}

/** stale 实例 id 集合（nodeId / legacyHostId 悬挂在已删除节点或主机上）：实例列表、检出、计数与可选派单主机投影统一剔除。 */
export async function loadStaleInstanceIds(client: DbClient, instanceIds: readonly (string | null | undefined)[]): Promise<Set<string>> {
  return (await loadInstanceNodeResolution(client, instanceIds)).staleInstanceIds;
}

/** 剔除落在 stale 实例上的行（检出 / 工作区等带 instanceId 的投影行）；纯 legacy、现存节点与 node-less 实例的行原样保留。 */
export async function dropStaleInstanceRows<T extends { instanceId: string | null }>(client: DbClient, rows: readonly T[]): Promise<T[]> {
  const stale = await loadStaleInstanceIds(client, rows.map((r) => r.instanceId));
  return stale.size ? rows.filter((r) => !r.instanceId || !stale.has(r.instanceId)) : [...rows];
}

/**
 * 群会话 groupKey（`<installationId>:group:…`）的对外形态：返回必须换成不透明短哈希的 groupKey 集合。
 * 判定以完整分组为单位：按候选键从库里取出该键下的全部会话行（不受调用方的搜索词、分页、去重、折叠关闭会话等过滤影响），
 * 组内任一会话的来源实例失效 / 不属于查看者、任一会话落在他人主机上，或键里内嵌的 installationId 解析不到查看者自有的有效实例时整组脱敏。
 * 因此同一分组在未筛选列表、搜索结果、任意分页、默认与展开关闭会话的 Bot 详情里得到的都是同一个键。
 */
export async function loadOpaqueGroupKeys(
  client: DbClient,
  groupKeys: readonly (string | null | undefined)[],
  scope: { ownedInstanceIds: ReadonlySet<string>; ownedHostIds: ReadonlySet<string> },
): Promise<Set<string>> {
  const keys = [...new Set(groupKeys.filter((k): k is string => !!k))];
  if (!keys.length) return new Set();
  const members = await client.orcaSession.findMany({ where: { groupKey: { in: keys } }, select: { groupKey: true, instanceId: true, hostId: true } });
  const installationIds = [...new Set(keys.map((k) => groupKeyInstallationId(k)).filter((x): x is string => !!x))];
  const instances = installationIds.length
    ? await client.orcaInstance.findMany({ where: { installationId: { in: installationIds } }, select: { id: true, installationId: true } })
    : [];
  const staleInstanceIds = await loadStaleInstanceIds(client, [...members.map((r) => r.instanceId), ...instances.map((i) => i.id)]);
  // 候选键自身也参与判定：即便键下没有任何带来源实例的会话行，内嵌 installationId 仍须解析到自有有效实例
  return groupKeysToOpaque([...members, ...keys.map((groupKey) => ({ groupKey, instanceId: null, hostId: null }))], {
    staleInstanceIds,
    instanceIdByInstallation: new Map(instances.map((i) => [i.installationId, i.id])),
    ownedInstanceIds: scope.ownedInstanceIds,
    ownedHostIds: scope.ownedHostIds,
  });
}

/** instance -> 所属 bridge node；nodeId 缺失时仅经 legacyHost 解析，且解析结果必须是现存的 OrcaBridgeNode 行（节点已删除但 id 仍留在实例标量上 = 不可解析），无法解析则 fail-closed。 */
export async function loadInstanceNodeIds(client: DbClient, instanceIds: readonly (string | null | undefined)[]): Promise<Map<string, string | null>> {
  return (await loadInstanceNodeResolution(client, instanceIds)).nodeByInstance;
}

/** 同源判定：快照 ACL、关闭态折叠与深链解析的唯一同源判定；实例无法解析到桥节点时一律不匹配（fail-closed）。实例行只认同 instanceId；legacy 行只认快照实例所属 node。其它节点的行既不放行也不否认。 */
export function isSameSourceSessionRow(
  row: SessionSourceRow,
  instanceId: string,
  nodeByInstance: ReadonlyMap<string, string | null>,
): boolean {
  const nodeId = nodeByInstance.get(instanceId);
  if (!nodeId) return false;
  if (row.instanceId) return row.instanceId === instanceId;
  return row.host?.nodeId === nodeId;
}

/** 两条会话行互为同源副本：任一侧带 instanceId 时按该实例走 isSameSourceSessionRow；两侧都是 legacy 行时要求同一桥节点。 */
export function areSameSourceSessionRows(a: SessionSourceRow, b: SessionSourceRow, nodeByInstance: ReadonlyMap<string, string | null>): boolean {
  if (a.instanceId) return isSameSourceSessionRow(b, a.instanceId, nodeByInstance);
  if (b.instanceId) return isSameSourceSessionRow(a, b.instanceId, nodeByInstance);
  return !!a.host?.nodeId && a.host.nodeId === b.host?.nodeId;
}

/** 同一 orcaSessionId 的候选行（已按优先顺序排列）中挑出与快照同源的一行：优先实例行，其次同桥节点的 legacy 行。 */
export function pickSameSourceSessionRow<R extends SessionSourceRow>(candidates: readonly R[], instanceId: string, nodeByInstance: ReadonlyMap<string, string | null>): R | null {
  const same = candidates.filter((r) => isSameSourceSessionRow(r, instanceId, nodeByInstance));
  return same.find((r) => !!r.instanceId) ?? same[0] ?? null;
}

function snapshotRefsOf(
  snapshots: readonly { instanceId: string | null | undefined; orcaSessionId: string | null | undefined }[],
) {
  const byKey = new Map<string, { instanceId: string; orcaSessionId: string }>();
  for (const s of snapshots) {
    if (!s.instanceId || !s.orcaSessionId) continue;
    byKey.set(sessionSnapshotKey(s.instanceId, s.orcaSessionId), { instanceId: s.instanceId, orcaSessionId: s.orcaSessionId });
  }
  return [...byKey.values()];
}

/** 快照的同源会话副本中任一处于折叠态（closed / archived / inactive）的快照键集合，键 = sessionSnapshotKey(instanceId, orcaSessionId)；其它节点上同原始 id 的会话行不参与。 */
export async function loadFoldedSessionSnapshotKeys(
  client: DbClient,
  snapshots: readonly { instanceId: string | null | undefined; orcaSessionId: string | null | undefined }[],
): Promise<Set<string>> {
  const refs = snapshotRefsOf(snapshots);
  const folded = new Set<string>();
  if (!refs.length) return folded;
  const nodeByInstance = await loadInstanceNodeIds(client, refs.map((r) => r.instanceId));
  const orcaIds = [...new Set(refs.map((r) => r.orcaSessionId))];
  const rows = await client.orcaSession.findMany({
    where: { orcaSessionId: { in: orcaIds } },
    select: { orcaSessionId: true, state: true, instanceId: true, host: { select: { nodeId: true } } },
  });
  for (const ref of refs) {
    const hit = rows.some((row) => row.orcaSessionId === ref.orcaSessionId && isFoldedTopicState(row.state) && isSameSourceSessionRow(row, ref.instanceId, nodeByInstance));
    if (hit) folded.add(sessionSnapshotKey(ref.instanceId, ref.orcaSessionId));
  }
  return folded;
}

/** visible / hidden 键均为 sessionSnapshotKey(instanceId, orcaSessionId)；visible = 同源命中 ≥1 行且全部副本行通过 canSee；hidden = 同源命中行但任一副本不通过；两者之外 = 未入库 / 无同源行。resolvedInstanceIds / staleInstanceIds 覆盖全部输入快照实例（含无 orcaSessionId 者）。 */
export async function loadSessionOrcaIdVisibility(
  client: DbClient,
  snapshots: readonly { instanceId: string | null | undefined; orcaSessionId: string | null | undefined }[],
  canSee: (row: SessionProjectionRow) => boolean,
): Promise<SessionOrcaIdVisibility> {
  const refs = snapshotRefsOf(snapshots);
  const visible = new Set<string>();
  const hidden = new Set<string>();
  const resolution = await loadInstanceNodeResolution(client, snapshots.map((s) => s.instanceId));
  const nodeByInstance = resolution.nodeByInstance;
  const resolvedInstanceIds = new Set<string>();
  for (const [instanceId, nodeId] of nodeByInstance) if (nodeId) resolvedInstanceIds.add(instanceId);
  const out = { visible, hidden, resolvedInstanceIds, staleInstanceIds: resolution.staleInstanceIds };
  if (!refs.length) return out;
  const orcaIds = [...new Set(refs.map((r) => r.orcaSessionId))];
  const rows = await client.orcaSession.findMany({
    where: { orcaSessionId: { in: orcaIds } },
    select: {
      orcaSessionId: true,
      hostId: true,
      botId: true,
      sharedProjectId: true,
      instanceId: true,
      host: { select: { nodeId: true } },
    },
  });
  for (const ref of refs) {
    const copies = rows.filter((r) => r.orcaSessionId === ref.orcaSessionId && isSameSourceSessionRow(r, ref.instanceId, nodeByInstance));
    if (!copies.length) continue;
    const key = sessionSnapshotKey(ref.instanceId, ref.orcaSessionId);
    if (copies.some((r) => !canSee(r))) hidden.add(key);
    else visible.add(key);
  }
  return out;
}

/** 快照（工作树 agent / Worker）fail-closed 投影判定：实例未解析到现存桥节点时一律拒绝；未入库或无会话标识时仅快照所在节点的所有者可见。 */
export function canProjectSessionSnapshot(
  vis: SessionOrcaIdVisibility,
  snapshot: { instanceId: string | null | undefined; orcaSessionId: string | null | undefined },
  ownsNode: boolean,
): boolean {
  if (!snapshot.instanceId || !vis.resolvedInstanceIds.has(snapshot.instanceId)) return false;
  if (snapshot.instanceId && snapshot.orcaSessionId) {
    const key = sessionSnapshotKey(snapshot.instanceId, snapshot.orcaSessionId);
    if (vis.hidden.has(key)) return false;
    if (vis.visible.has(key)) return true;
  }
  return ownsNode;
}

/** 命中行但任一副本不可见的原始 orcaSessionId 集合；保留 raw-id 口径供既有行级调用使用。 */
export async function loadHiddenSessionOrcaIds(
  client: DbClient,
  orcaSessionIds: readonly (string | null | undefined)[],
  canSee: (row: SessionProjectionRow) => boolean,
): Promise<Set<string>> {
  const orcaIds = [...new Set(orcaSessionIds.filter((x): x is string => !!x))];
  if (!orcaIds.length) return new Set();
  const rows = await client.orcaSession.findMany({
    where: { orcaSessionId: { in: orcaIds } },
    select: { orcaSessionId: true, hostId: true, botId: true, sharedProjectId: true },
  });
  const hidden = new Set<string>();
  const byId = new Map<string, SessionProjectionRow[]>();
  for (const row of rows) {
    const list = byId.get(row.orcaSessionId);
    if (list) list.push(row);
    else byId.set(row.orcaSessionId, [row]);
  }
  for (const [orcaId, copies] of byId) if (copies.some((row) => !canSee(row))) hidden.add(orcaId);
  return hidden;
}

type WorkerSessionSource = {
  dispatchId: string;
  orcaSessionId: string | null;
  executorInstanceId?: string | null;
  originInstanceId?: string | null;
  instanceId?: string | null;
};

function workerSourceInstances(w: WorkerSessionSource): string[] {
  return [...new Set([w.executorInstanceId, w.originInstanceId, w.instanceId].filter((x): x is string => !!x))];
}

/**
 * 必须整条隐藏的 Worker dispatchId：既包括 Worker 直接挂着的无权同源会话，
 * 也包括项目任务运行通过 plan/dev/qaSessionId 引用无权会话后形成的间接关联。
 * 该集合是最高优先级否认规则，实例所有权 / setup 关联 / 项目共享分支都不能把它重新放行；任一来源实例 stale 也整条隐藏。
 * 同源 = Worker 的 executor / origin 实例（或其所属桥节点下的 legacy 行）；其它节点上同原始 id 的会话既不放行也不否认。
 */
export async function loadHiddenSessionWorkerDispatchIds<W extends WorkerSessionSource>(
  client: DbClient,
  workers: readonly W[],
  canSee: (row: SessionProjectionRow) => boolean,
  ownsWorkerNode: (w: W) => boolean,
): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (!workers.length) return hidden;
  const snapshots = workers.flatMap((w) => workerSourceInstances(w).map((instanceId) => ({ instanceId, orcaSessionId: w.orcaSessionId })));
  const visibility = await loadSessionOrcaIdVisibility(client, snapshots, canSee);
  for (const w of workers) {
    const keys = workerSourceInstances(w).map((instanceId) => (w.orcaSessionId ? sessionSnapshotKey(instanceId, w.orcaSessionId) : null)).filter((x): x is string => !!x);
    const hasStale = workerSourceInstances(w).some((instanceId) => visibility.staleInstanceIds.has(instanceId));
    const hasHidden = keys.some((key) => visibility.hidden.has(key));
    const hasVisible = keys.some((key) => visibility.visible.has(key));
    if (hasStale || hasHidden || (!hasVisible && !ownsWorkerNode(w))) hidden.add(w.dispatchId);
  }

  const dispatchIds = [...new Set(workers.map((w) => w.dispatchId))];
  const runs = await client.taskOrcaRun.findMany({
    where: { remoteDispatchId: { in: dispatchIds } },
    select: { remoteDispatchId: true, planSessionId: true, devSessionId: true, qaSessionId: true },
  });
  const sessionRowIds = [...new Set(runs.flatMap((r) => [r.planSessionId, r.devSessionId, r.qaSessionId]).filter((x): x is string => !!x))];
  const sessionRows = sessionRowIds.length
    ? await client.orcaSession.findMany({
        where: { id: { in: sessionRowIds } },
        select: { id: true, hostId: true, botId: true, sharedProjectId: true },
      })
    : [];
  const sessionById = new Map(sessionRows.map((r) => [r.id, r]));
  for (const run of runs) {
    if (!run.remoteDispatchId) continue;
    const referencesHiddenSession = [run.planSessionId, run.devSessionId, run.qaSessionId]
      .map((id) => (id ? sessionById.get(id) : null))
      .some((row) => !!row && !canSee(row));
    if (referencesHiddenSession) hidden.add(run.remoteDispatchId);
  }
  return hidden;
}

export type WorkerSessionViewer = {
  userId: string;
  /** 会话经项目共享对查看者开放的项目集合（与 canSeeSessionProjection 的 sharedProjectIds 同义）。 */
  sharedProjectIds: ReadonlySet<string> | null | undefined;
};

type WorkerSessionAclRow = {
  instanceId: string | null;
  botId: string | null;
  sharedProjectId: string | null;
  host: { nodeId: string; node: { createdById: string | null } | null } | null;
  bot: OrcaBotAclRow | null;
};

function workerSessionAclSelect(userId: string) {
  return {
    instanceId: true,
    botId: true,
    sharedProjectId: true,
    host: { select: { nodeId: true, node: { select: { createdById: true } } } },
    bot: { select: orcaBotAclSelect([userId]) },
  } as const;
}

/**
 * Worker 会话访问校验，与会话详情（getSessionDetail）同一判定：
 * Bot 会话只跟随 Bot 访问权（所有者 / 被授权人）；无 Bot 会话只跟随主机节点所有权（host.node.createdById）；
 * 两者之外仅当会话已共享到查看者可见的项目（sharedProjectIds）时放行。
 */
function passesWorkerSessionAcl(row: WorkerSessionAclRow, viewer: WorkerSessionViewer): boolean {
  const privatelyVisible = row.botId
    ? hasBotCapability(row.bot, viewer.userId, "view")
    : !!row.host?.node && row.host.node.createdById === viewer.userId;
  if (privatelyVisible) return true;
  return !!row.sharedProjectId && viewer.sharedProjectIds?.has(row.sharedProjectId) === true;
}

/**
 * 事项链接 / 事项 Worker 投影的 fail-closed 隐藏集合（Bot 详情与任务页 botLed.workers 共用）。
 * Worker 会话的「是否已入库」与「是否有权」由同一次 OrcaSession 查询的同一份结果判定（主机节点归属、Bot 归属与授权随行加载），
 * 两者之间不存在可被并发同步插入的窗口。只有 Worker 来源实例的同源副本参与判定；其它节点上同原始 id 的会话行一律忽略。
 * 以下 Worker 一律隐藏（标题 / 摘要 / dispatchId 均不输出）：
 * 任一来源实例 stale；orcaSessionId 为空；该次查询未命中任何同源会话行；任一同源副本行未通过会话访问校验（Bot 会话按 Bot 访问权，
 * 无 Bot 会话按主机节点所有权，或已共享到查看者可见的项目）；或其项目任务运行通过 plan/dev/qaSessionId 引用了无权会话。
 */
export async function loadFailClosedHiddenWorkerDispatchIds(
  client: DbClient,
  workers: readonly WorkerSessionSource[],
  viewer: WorkerSessionViewer,
): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (!workers.length) return hidden;
  const sourceInstanceIds = [...new Set(workers.flatMap(workerSourceInstances))];
  const resolution = await loadInstanceNodeResolution(client, sourceInstanceIds);
  const nodeByInstance = resolution.nodeByInstance;
  const orcaIds = [...new Set(workers.map((w) => w.orcaSessionId).filter((x): x is string => !!x))];
  const rows = orcaIds.length
    ? await client.orcaSession.findMany({
        where: { orcaSessionId: { in: orcaIds } },
        select: { orcaSessionId: true, ...workerSessionAclSelect(viewer.userId) },
      })
    : [];
  for (const w of workers) {
    const copies = !w.orcaSessionId
      ? []
      : rows.filter((row) => row.orcaSessionId === w.orcaSessionId && workerSourceInstances(w).some((instanceId) => isSameSourceSessionRow(row, instanceId, nodeByInstance)));
    const hasStaleSource = workerSourceInstances(w).some((instanceId) => resolution.staleInstanceIds.has(instanceId));
    if (hasStaleSource || !copies.length || copies.some((r) => !passesWorkerSessionAcl(r, viewer))) hidden.add(w.dispatchId);
  }

  const dispatchIds = [...new Set(workers.map((w) => w.dispatchId).filter((id) => !hidden.has(id)))];
  if (!dispatchIds.length) return hidden;
  const runs = await client.taskOrcaRun.findMany({
    where: { remoteDispatchId: { in: dispatchIds } },
    select: { remoteDispatchId: true, planSessionId: true, devSessionId: true, qaSessionId: true },
  });
  const sessionRowIds = [...new Set(runs.flatMap((r) => [r.planSessionId, r.devSessionId, r.qaSessionId]).filter((x): x is string => !!x))];
  const runSessionRows = sessionRowIds.length
    ? await client.orcaSession.findMany({
        where: { id: { in: sessionRowIds } },
        select: { id: true, ...workerSessionAclSelect(viewer.userId) },
      })
    : [];
  const runSessionById = new Map(runSessionRows.map((r) => [r.id, r]));
  for (const run of runs) {
    if (!run.remoteDispatchId) continue;
    const referencesHiddenSession = [run.planSessionId, run.devSessionId, run.qaSessionId]
      .map((id) => (id ? runSessionById.get(id) : null))
      .some((row) => !!row && !passesWorkerSessionAcl(row, viewer));
    if (referencesHiddenSession) hidden.add(run.remoteDispatchId);
  }
  return hidden;
}

/** 会话行 id 中当前用户有权查看的集合（同一会话 ACL；不存在的 id 不在集合内）。 */
export async function loadVisibleSessionRowIds(
  client: DbClient,
  sessionRowIds: readonly (string | null | undefined)[],
  viewer: WorkerSessionViewer,
): Promise<Set<string>> {
  const ids = [...new Set(sessionRowIds.filter((x): x is string => !!x))];
  if (!ids.length) return new Set();
  const rows = await client.orcaSession.findMany({
    where: { id: { in: ids } },
    select: { id: true, ...workerSessionAclSelect(viewer.userId) },
  });
  return new Set(rows.filter((row) => passesWorkerSessionAcl(row, viewer)).map((row) => row.id));
}

/** 当前用户是否可查看指定会话行；行不存在与无权访问均返回 false。 */
export async function canViewerAccessSessionRow(
  client: DbClient,
  sessionRowId: string,
  viewer: WorkerSessionViewer,
): Promise<boolean> {
  return (await loadVisibleSessionRowIds(client, [sessionRowId], viewer)).has(sessionRowId);
}

/**
 * 同一 orcaSessionId 可能在多个节点 / 实例下各有一行：只解析与快照同源的行——优先同实例行，其次同一桥节点下尚未归属实例的 legacy 行。
 * 找不到同源行时返回 null，前端据此不渲染无效深链（/api/orca/sessions/[id] 只接受 OA 主键）。
 */
export async function buildSessionRowResolver(
  client: DbClient,
  pairs: readonly { instanceId?: string | null; orcaSessionId?: string | null }[],
  canSee?: (row: { hostId: string | null; botId: string | null; sharedProjectId: string | null }) => boolean,
): Promise<SessionRowResolver> {
  const orcaIds = [...new Set(pairs.map((p) => p.orcaSessionId).filter((x): x is string => !!x))];
  if (!orcaIds.length) return () => null;
  const nodeByInstance = await loadInstanceNodeIds(client, pairs.map((p) => p.instanceId));
  const rows = await client.orcaSession.findMany({
    where: { orcaSessionId: { in: orcaIds } },
    select: {
      id: true,
      orcaSessionId: true,
      instanceId: true,
      hostId: true,
      botId: true,
      sharedProjectId: true,
      host: { select: { nodeId: true } },
    },
    orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
  });
  const visibleRows = canSee ? rows.filter((r) => canSee(r)) : rows;
  const byOrcaId = new Map<string, typeof visibleRows>();
  for (const r of visibleRows) {
    const list = byOrcaId.get(r.orcaSessionId);
    if (list) list.push(r);
    else byOrcaId.set(r.orcaSessionId, [r]);
  }
  return (instanceId, orcaSessionId) => {
    if (!instanceId || !orcaSessionId) return null;
    return pickSameSourceSessionRow(byOrcaId.get(orcaSessionId) ?? [], instanceId, nodeByInstance)?.id ?? null;
  };
}
