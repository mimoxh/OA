/** 同一 orcaSessionId 的多视角会话上报去重（纯函数）：bot_chat / 主页会话绝不被空的 workspace_agent 行降级覆盖。 */

export type DedupeSessionShape = {
  orcaSessionId: string;
  sessionKind?: string | null;
  orcaBotId?: string | null;
  isHomeChat?: boolean | null;
  chatKind?: string | null;
  messageCount?: number | null;
  entries?: readonly unknown[] | null;
  lastAsked?: string | null;
  lastSaid?: string | null;
};

/** 会话「身份强度」：Bot 对话视角 > 带正文的视角 > 仅有工作区 agent 摘要的空行。 */
export function sessionIdentityRank(s: DedupeSessionShape): number {
  let rank = 0;
  if (s.sessionKind === "bot_chat") rank += 8;
  if (s.isHomeChat === true || s.chatKind === "home") rank += 4;
  if (s.orcaBotId) rank += 2;
  if ((s.entries?.length ?? 0) > 0 || (s.messageCount ?? 0) > 0) rank += 1;
  return rank;
}

const FILL_FROM_WEAKER = ["workspaceKey", "orcaRepoId", "worktreeName", "branch", "dispatchId", "paneKey", "groupName", "agent", "lastSaid", "lastAsked"] as const;

/**
 * 按 orcaSessionId 合并：身份更强的一条胜出（同强度保留先出现者），
 * 只从较弱的一条补齐胜出者缺失的工作区引用字段（workspaceKey / orcaRepoId / worktreeName / branch …），
 * 绝不让较弱行改写 sessionKind / orcaBotId / isHomeChat / 标题 / 正文。输出保持首次出现顺序。
 */
export function dedupeSessionsByOrcaId<T extends DedupeSessionShape>(sessions: readonly T[]): T[] {
  const byId = new Map<string, T>();
  for (const s of sessions) {
    const prev = byId.get(s.orcaSessionId);
    if (!prev) {
      byId.set(s.orcaSessionId, s);
      continue;
    }
    const [winner, loser] = sessionIdentityRank(s) > sessionIdentityRank(prev) ? [s, prev] : [prev, s];
    const merged = { ...winner } as Record<string, unknown>;
    const weak = loser as Record<string, unknown>;
    for (const key of FILL_FROM_WEAKER) {
      if ((merged[key] === null || merged[key] === undefined || merged[key] === "") && weak[key] !== null && weak[key] !== undefined && weak[key] !== "") merged[key] = weak[key];
    }
    byId.set(s.orcaSessionId, merged as T);
  }
  return [...byId.values()];
}

/**
 * 库中已有行是否受保护：已是 Bot 对话 / 主页会话 / 已归属 Bot / 已有正文。
 * 受保护行遇到「空的 workspace_agent 上报」（无 Bot、非主页、无正文）时，只允许刷新状态与活跃时间。
 */
export function isProtectedSessionRow(row: { sessionKind: string; isHomeChat: boolean; botId: string | null; messageCount: number }): boolean {
  return row.sessionKind === "bot_chat" || row.isHomeChat || !!row.botId || row.messageCount > 0;
}

/** Bot 对话身份本身受保护（不依赖 messageCount：空 Bot 会话也不能被 workspace_agent 视角篡名/夺权）。 */
export function isIdentityProtectedSessionRow(row: { sessionKind: string; isHomeChat: boolean; botId: string | null }): boolean {
  return row.sessionKind === "bot_chat" || row.isHomeChat || !!row.botId;
}

export function isEmptyWorkspaceAgentReport(s: DedupeSessionShape): boolean {
  return s.sessionKind === "workspace_agent" && !s.orcaBotId && s.isHomeChat !== true && (s.entries?.length ?? 0) === 0 && !(s.messageCount && s.messageCount > 0);
}
