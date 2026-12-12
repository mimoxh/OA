/** worktree agent 的原始 orcaSessionId -> OA OrcaSession.id 主键（按 (instanceId, orcaSessionId) 批量关联）。 */
import type { DbClient } from "@/lib/db";

export type SessionRowResolver = (instanceId: string | null | undefined, orcaSessionId: string | null | undefined) => string | null;

/**
 * 同一 orcaSessionId 可能在多台实例的 legacy host 下各有一行：优先同实例行，其次尚未归属实例的 legacy 行。
 * 找不到匹配行时返回 null，前端据此不渲染无效深链（/api/orca/sessions/[id] 只接受 OA 主键）。
 */
/**
 * 工作树 agent / Worker 快照里的原始 orcaSessionId 中，属于「当前用户无权查看的 Bot 会话」的集合。
 * Bot 绑定会话不跟随主机 / 实例所有权：同一 orcaSessionId 只要有任一 Bot 绑定副本行对当前用户不可见，
 * 投影端就必须整条过滤（不输出原始会话标识、标题、状态与最近摘要）。未入库或无 Bot 的会话不在集合内。
 */
export async function loadHiddenBotSessionOrcaIds(
  client: DbClient,
  orcaSessionIds: readonly (string | null | undefined)[],
  canSee: (row: { hostId: string | null; botId: string | null; sharedProjectId: string | null }) => boolean,
): Promise<Set<string>> {
  const orcaIds = [...new Set(orcaSessionIds.filter((x): x is string => !!x))];
  const hidden = new Set<string>();
  if (!orcaIds.length) return hidden;
  const rows = await client.orcaSession.findMany({
    where: { orcaSessionId: { in: orcaIds }, botId: { not: null } },
    select: { orcaSessionId: true, hostId: true, botId: true, sharedProjectId: true },
  });
  for (const r of rows) if (!canSee(r)) hidden.add(r.orcaSessionId);
  return hidden;
}


/**
 * 必须整条隐藏的 Worker dispatchId：既包括 Worker 直接挂着的无权 Bot 会话，
 * 也包括项目任务运行通过 plan/dev/qaSessionId 引用无权 Bot 会话后形成的间接关联。
 * 该集合是最高优先级否认规则，实例所有权 / setup 关联 / 项目共享分支都不能把它重新放行。
 */
export async function loadHiddenBotSessionWorkerDispatchIds(
  client: DbClient,
  workers: readonly { dispatchId: string; orcaSessionId: string | null }[],
  canSee: (row: { hostId: string | null; botId: string | null; sharedProjectId: string | null }) => boolean,
): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (!workers.length) return hidden;
  const hiddenOrcaIds = await loadHiddenBotSessionOrcaIds(client, workers.map((w) => w.orcaSessionId), canSee);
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
    const referencesHiddenBotSession = [run.planSessionId, run.devSessionId, run.qaSessionId]
      .map((id) => (id ? sessionById.get(id) : null))
      .some((row) => !!row?.botId && !canSee(row));
    if (referencesHiddenBotSession) hidden.add(run.remoteDispatchId);
  }
  return hidden;
}

/**
 * 归属无法验证的 Worker dispatchId：Worker 带有 orcaSessionId，但该会话在库里还没有任何一行（尚未同步）。
 * 这时无从判断它是否挂在他人的私有 Bot 会话上，事项链接 / 事项 Worker 投影必须 fail-closed 整条隐藏。
 */
export async function loadUnverifiedSessionWorkerDispatchIds(
  client: DbClient,
  workers: readonly { dispatchId: string; orcaSessionId: string | null }[],
): Promise<Set<string>> {
  const orcaIds = [...new Set(workers.map((w) => w.orcaSessionId).filter((x): x is string => !!x))];
  const unverified = new Set<string>();
  if (!orcaIds.length) return unverified;
  const rows = await client.orcaSession.findMany({ where: { orcaSessionId: { in: orcaIds } }, select: { orcaSessionId: true } });
  const synced = new Set(rows.map((r) => r.orcaSessionId));
  for (const w of workers) if (w.orcaSessionId && !synced.has(w.orcaSessionId)) unverified.add(w.dispatchId);
  return unverified;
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
