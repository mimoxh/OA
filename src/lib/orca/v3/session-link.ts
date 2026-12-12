/** worktree agent 的原始 orcaSessionId -> OA OrcaSession.id 主键（按 (instanceId, orcaSessionId) 批量关联）。 */
import type { DbClient } from "@/lib/db";
import { isBotOwner } from "@/lib/orca/ownership";

export type SessionRowResolver = (instanceId: string | null | undefined, orcaSessionId: string | null | undefined) => string | null;

/**
 * 同一 orcaSessionId 可能在多台实例的 legacy host 下各有一行：优先同实例行，其次尚未归属实例的 legacy 行。
 * 找不到匹配行时返回 null，前端据此不渲染无效深链（/api/orca/sessions/[id] 只接受 OA 主键）。
 */
/**
 * 工作树 agent / Worker 快照里的原始 orcaSessionId 中，属于「当前用户无权查看的会话」的集合。
 * 会话不跟随主机 / 实例所有权：同一 orcaSessionId 只要有任一副本行对当前用户不可见，
 * 投影端就必须整条过滤（不输出原始会话标识、标题、状态与最近摘要）。未入库的会话不在集合内。
 */
export async function loadHiddenSessionOrcaIds(
  client: DbClient,
  orcaSessionIds: readonly (string | null | undefined)[],
  canSee: (row: { hostId: string | null; botId: string | null; sharedProjectId: string | null }) => boolean,
): Promise<Set<string>> {
  const orcaIds = [...new Set(orcaSessionIds.filter((x): x is string => !!x))];
  const hidden = new Set<string>();
  if (!orcaIds.length) return hidden;
  const rows = await client.orcaSession.findMany({
    where: { orcaSessionId: { in: orcaIds } },
    select: { orcaSessionId: true, hostId: true, botId: true, sharedProjectId: true },
  });
  for (const r of rows) if (!canSee(r)) hidden.add(r.orcaSessionId);
  return hidden;
}


/**
 * 必须整条隐藏的 Worker dispatchId：既包括 Worker 直接挂着的无权会话，
 * 也包括项目任务运行通过 plan/dev/qaSessionId 引用无权会话后形成的间接关联。
 * 该集合是最高优先级否认规则，实例所有权 / setup 关联 / 项目共享分支都不能把它重新放行。
 */
export async function loadHiddenSessionWorkerDispatchIds(
  client: DbClient,
  workers: readonly { dispatchId: string; orcaSessionId: string | null }[],
  canSee: (row: { hostId: string | null; botId: string | null; sharedProjectId: string | null }) => boolean,
): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (!workers.length) return hidden;
  const hiddenOrcaIds = await loadHiddenSessionOrcaIds(client, workers.map((w) => w.orcaSessionId), canSee);
  for (const w of workers) if (w.orcaSessionId && hiddenOrcaIds.has(w.orcaSessionId)) hidden.add(w.dispatchId);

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
  botId: string | null;
  sharedProjectId: string | null;
  host: { node: { createdById: string | null } | null } | null;
  bot: { ownerUserId: string | null; host: { node: { createdById: string | null } | null } | null; grants: { id: string }[] } | null;
};

function workerSessionAclSelect(userId: string) {
  return {
    botId: true,
    sharedProjectId: true,
    host: { select: { node: { select: { createdById: true } } } },
    bot: {
      select: {
        ownerUserId: true,
        host: { select: { node: { select: { createdById: true } } } },
        grants: { where: { granteeUserId: userId }, select: { id: true } },
      },
    },
  } as const;
}

/**
 * Worker 会话访问校验，与会话详情（getSessionDetail）同一判定：
 * Bot 会话只跟随 Bot 访问权（所有者 / 被授权人）；无 Bot 会话只跟随主机节点所有权（host.node.createdById）；
 * 两者之外仅当会话已共享到查看者可见的项目（sharedProjectIds）时放行。
 */
function passesWorkerSessionAcl(row: WorkerSessionAclRow, viewer: WorkerSessionViewer): boolean {
  const privatelyVisible = row.botId
    ? !!row.bot && (isBotOwner(row.bot, { id: viewer.userId }) || row.bot.grants.length > 0)
    : !!row.host?.node && row.host.node.createdById === viewer.userId;
  if (privatelyVisible) return true;
  return !!row.sharedProjectId && viewer.sharedProjectIds?.has(row.sharedProjectId) === true;
}

/**
 * 事项链接 / 事项 Worker 投影的 fail-closed 隐藏集合（Bot 详情与任务页 botLed.workers 共用）。
 * Worker 会话的「是否已入库」与「是否有权」由同一次 OrcaSession 查询的同一份结果判定（主机节点归属、Bot 归属与授权随行加载），
 * 两者之间不存在可被并发同步插入的窗口。以下 Worker 一律隐藏（标题 / 摘要 / dispatchId 均不输出）：
 * orcaSessionId 为空；该次查询未命中任何会话行；任一副本行未通过会话访问校验（Bot 会话按 Bot 访问权，
 * 无 Bot 会话按主机节点所有权，或已共享到查看者可见的项目）；或其项目任务运行通过 plan/dev/qaSessionId 引用了无权会话。
 */
export async function loadFailClosedHiddenWorkerDispatchIds(
  client: DbClient,
  workers: readonly { dispatchId: string; orcaSessionId: string | null }[],
  viewer: WorkerSessionViewer,
): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (!workers.length) return hidden;
  const orcaIds = [...new Set(workers.map((w) => w.orcaSessionId).filter((x): x is string => !!x))];
  const rows = orcaIds.length
    ? await client.orcaSession.findMany({
        where: { orcaSessionId: { in: orcaIds } },
        select: { orcaSessionId: true, ...workerSessionAclSelect(viewer.userId) },
      })
    : [];
  const rowsByOrcaId = new Map<string, WorkerSessionAclRow[]>();
  for (const r of rows) {
    const list = rowsByOrcaId.get(r.orcaSessionId);
    if (list) list.push(r);
    else rowsByOrcaId.set(r.orcaSessionId, [r]);
  }
  for (const w of workers) {
    const sessionRows = w.orcaSessionId ? rowsByOrcaId.get(w.orcaSessionId) : undefined;
    if (!sessionRows?.length || sessionRows.some((r) => !passesWorkerSessionAcl(r, viewer))) hidden.add(w.dispatchId);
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

export async function buildSessionRowResolver(
  client: DbClient,
  pairs: readonly { instanceId?: string | null; orcaSessionId?: string | null }[],
  canSee?: (row: { hostId: string | null; botId: string | null; sharedProjectId: string | null }) => boolean,
): Promise<SessionRowResolver> {
  const orcaIds = [...new Set(pairs.map((p) => p.orcaSessionId).filter((x): x is string => !!x))];
  if (!orcaIds.length) return () => null;
  const rows = await client.orcaSession.findMany({
    where: { orcaSessionId: { in: orcaIds } },
    select: { id: true, orcaSessionId: true, instanceId: true, hostId: true, botId: true, sharedProjectId: true },
    orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
  });
  const exact = new Map<string, string>();
  const unowned = new Map<string, string>();
  for (const r of rows) {
    if (canSee && !canSee(r)) continue;
    if (r.instanceId) {
      const key = `${r.instanceId}|${r.orcaSessionId}`;
      if (!exact.has(key)) exact.set(key, r.id);
    } else if (!unowned.has(r.orcaSessionId)) {
      unowned.set(r.orcaSessionId, r.id);
    }
  }
  return (instanceId, orcaSessionId) => {
    if (!orcaSessionId) return null;
    return (instanceId ? exact.get(`${instanceId}|${orcaSessionId}`) : null) ?? unowned.get(orcaSessionId) ?? null;
  };
}
