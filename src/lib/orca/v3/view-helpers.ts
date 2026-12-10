/** Orca v3 视图层共享纯 helper（不依赖 next/* 与数据库）。 */

export function arr(raw: string | null | undefined): unknown[] {
  if (!raw) return [];
  try { const v = JSON.parse(raw); return Array.isArray(v) ? v : []; } catch { return []; }
}

export function arrOf<T>(raw: string | null | undefined, guard: (x: unknown) => x is T): T[] {
  return arr(raw).filter(guard);
}

export function branchesOf(raw: string | null | undefined): { name: string; head: string }[] {
  return arrOf(raw, (x): x is { name: string; head: string } => !!x && typeof x === "object" && typeof (x as { name?: unknown }).name === "string" && typeof (x as { head?: unknown }).head === "string");
}

const ITEM_STATUS_ALIASES: Record<string, string> = {
  "needs-you": "needs_you",
  "needs_input": "needs_you",
  "needs-input": "needs_you",
  "in-progress": "in_progress",
  "inprogress": "in_progress",
  "completed": "done",
  "complete": "done",
  "cancelled": "canceled",
  "canceled": "canceled",
  "abandoned": "canceled",
};

export const ITEM_STATUS_BUCKETS = ["needs_you", "in_progress", "waiting", "planned", "done", "canceled"] as const;

/** Bot 工作项状态归一到六个 canonical bucket。 */
export function itemStatusKey(status: string | null | undefined): string {
  const raw = String(status ?? "").trim().toLowerCase();
  const aliased = ITEM_STATUS_ALIASES[raw] ?? raw;
  return (ITEM_STATUS_BUCKETS as readonly string[]).includes(aliased) ? aliased : "in_progress";
}

type RawOption = { label?: unknown; description?: unknown; detail?: unknown; recommended?: unknown };

/** 归一 Bot 工作项 questionJson：兼容 text/question 与 decisions/options。 */
export function normalizeItemQuestions(questionJson: string | null | undefined): { id: string | null; text: string; options: { label: string; description: string | null; recommended: boolean }[] }[] {
  if (!questionJson) return [];
  let q: Record<string, unknown> | null = null;
  try { q = JSON.parse(questionJson) as Record<string, unknown>; } catch { return []; }
  if (!q || typeof q !== "object") return [];
  const rawOptions = (Array.isArray(q.decisions) ? q.decisions : Array.isArray(q.options) ? q.options : []) as RawOption[];
  const text = typeof q.text === "string" && q.text.trim() ? q.text : typeof q.question === "string" && q.question.trim() ? q.question : "";
  if (!text && !rawOptions.length) return [];
  return [{
    id: typeof q.id === "string" ? q.id : null,
    text: text || "需要你拍板",
    options: rawOptions.filter((o) => o && typeof o === "object").map((o) => ({
      label: String(o.label ?? "选项"),
      description: typeof o.description === "string" ? o.description : typeof o.detail === "string" ? o.detail : null,
      recommended: o.recommended === true,
    })),
  }];
}

export const SETTLED_WORKER_STATES = ["succeeded", "failed", "canceled", "cancelled", "done", "completed", "settled", "stopped", "error", "aborted", "lost"] as const;

export function isSettledWorkerState(state: string | null | undefined): boolean {
  return (SETTLED_WORKER_STATES as readonly string[]).includes(String(state ?? "").toLowerCase());
}

export function isFailedWorkerState(state: string | null | undefined): boolean {
  return ["failed", "error", "aborted", "lost"].includes(String(state ?? "").toLowerCase());
}

/** remote canonical key / URL -> 提供方中文标签。 */
export function providerLabelOf(keyOrUrl: string | null | undefined): "GitHub" | "Forgejo" | "GitLab" | "其他" {
  const v = String(keyOrUrl ?? "").toLowerCase();
  if (!v) return "其他";
  if (v.startsWith("github:") || v.includes("github.com")) return "GitHub";
  if (v.includes("gitlab")) return "GitLab";
  if (v.includes("forgejo") || v.includes("gitea")) return "Forgejo";
  // 自托管 LAN/私网地址（git:192.168.x.x/…、git:10.x、git:*.lan/.local、localhost、http(s)://私网/…）按 Forgejo 处理，
  // 与 src/lib/orca/remotes.ts 的 inferGitProvider 信号一致。
  const hostMatch = v.match(/^(?:git:)?(?:https?:\/\/)?(\[[^\]]+\]|[^/:\]]+)/);
  const host = (hostMatch?.[1] ?? "").replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    host.endsWith(".lan") ||
    /^127\./.test(host) ||
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host)
  ) {
    return "Forgejo";
  }
  return "其他";
}

export type RemoteSummaryDTO = {
  primary: { provider: string; label: string } | null;
  mirrors: { provider: string; label: string }[];
  fork: { forkOf: string; pushTo: string } | null;
  summary: string;
};

function keyLabel(key: string): string {
  return key.replace(/^github:/, "").replace(/^git:/, "");
}

/** 从 Setup 远端事实推导主远端/镜像/fork 结构与中文摘要。 */
export function describeRemoteSummary(input: {
  remoteKeys: string[];
  primaryKey: string | null;
  isFork: boolean;
  forkOfKey: string | null;
  pushRemoteKey: string | null;
}): RemoteSummaryDTO {
  const keys = input.remoteKeys;
  const primaryKey = input.primaryKey ?? keys[0] ?? null;
  if (!primaryKey) return { primary: null, mirrors: [], fork: null, summary: "无远端" };
  const primary = { provider: providerLabelOf(primaryKey), label: keyLabel(primaryKey) };
  const mirrors = keys.filter((k) => k !== primaryKey).map((k) => ({ provider: providerLabelOf(k), label: keyLabel(k) }));
  let summary = `主远端 ${primary.provider}`;
  if (mirrors.length) summary += ` · 镜像 ${mirrors.map((m) => m.provider).join("、")}`;
  let fork: RemoteSummaryDTO["fork"] = null;
  if (input.isFork && input.forkOfKey) {
    fork = { forkOf: keyLabel(input.forkOfKey), pushTo: input.pushRemoteKey ? keyLabel(input.pushRemoteKey) : keyLabel(primaryKey) };
    summary = `Fork 自 ${fork.forkOf} · 推送到 ${fork.pushTo}`;
  }
  return { primary, mirrors, fork, summary };
}

/** 逻辑项目类别：跨机 git / 单机 git / 本地无远端 git / 纯目录。 */
export function logicalProjectCategory(kind: string, crossMachine: boolean): "cross_git" | "single_git" | "local_git" | "folder" {
  if (kind === "folder") return "folder";
  if (kind === "local_git") return "local_git";
  return crossMachine ? "cross_git" : "single_git";
}

export function mmddHm(d: Date): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export type WorktreeAgentView = { agent: string | null; state: string | null; tool: string | null; lastSaid: string | null; orcaSessionId: string | null };

/**
 * 读取 OrcaWorktree.agentsJson 的单个 agent：Bridge v3 存的是 { orcaSessionId, agentType, state, taskTitle, toolName, lastAssistantMessage }，
 * 更早的快照用 agent / tool / lastSaid，这里统一兼容两种字段名。
 */
export function readWorktreeAgent(raw: unknown): WorktreeAgentView | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const a = raw as Record<string, unknown>;
  const str = (...values: unknown[]): string | null => {
    for (const v of values) if (typeof v === "string" && v.trim()) return v;
    return null;
  };
  return {
    agent: str(a.agentType, a.agent),
    state: str(a.state),
    tool: str(a.toolName, a.tool, a.currentTool),
    lastSaid: str(a.lastAssistantMessage, a.lastSaid),
    orcaSessionId: str(a.orcaSessionId),
  };
}

export const ACTIVE_AGENT_STATES = ["working", "running", "waiting-on-input", "waiting_on_input"] as const;

export function isActiveAgentState(state: string | null | undefined): boolean {
  return (ACTIVE_AGENT_STATES as readonly string[]).includes(String(state ?? "").toLowerCase());
}
