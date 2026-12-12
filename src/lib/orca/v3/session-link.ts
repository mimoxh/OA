/** worktree agent 的原始 orcaSessionId -> OA OrcaSession.id 主键（按 (instanceId, orcaSessionId) 批量关联）。 */
import type { DbClient } from "@/lib/db";

export type SessionRowResolver = (instanceId: string | null | undefined, orcaSessionId: string | null | undefined) => string | null;

/**
 * 同一 orcaSessionId 可能在多台实例的 legacy host 下各有一行：优先同实例行，其次尚未归属实例的 legacy 行。
 * 找不到匹配行时返回 null，前端据此不渲染无效深链（/api/orca/sessions/[id] 只接受 OA 主键）。
 */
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
