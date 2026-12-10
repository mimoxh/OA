/** Orca v3 工作台纯 UI helper（client-safe：无 react/next/server 依赖）。 */

export const ORCA_TABS = [
  { key: "overview", label: "总览", shortLabel: "总览" },
  { key: "projects", label: "项目", shortLabel: "项目" },
  { key: "bots", label: "Bot 工作台", shortLabel: "Bot" },
  { key: "runs", label: "运行与派发", shortLabel: "运行" },
  { key: "sessions", label: "会话", shortLabel: "会话" },
  { key: "hosts", label: "主机与连接", shortLabel: "主机" },
] as const;

export const WORKER_ITEM_LINK_KINDS = ["dispatch", "worker"] as const;

export function isWorkerItemLinkKind(kind: string | null | undefined): boolean {
  return (WORKER_ITEM_LINK_KINDS as readonly string[]).includes(kind ?? "");
}

export type OrcaTab = (typeof ORCA_TABS)[number]["key"];

export type OrcaNav = {
  tab: OrcaTab;
  project?: string;
  bot?: string;
  item?: string;
  worker?: string;
  session?: string;
  q?: string;
};

const TAB_KEYS = new Set<string>(ORCA_TABS.map((t) => t.key));
const LEGACY_TAB_MAP: Record<string, OrcaTab> = { repos: "projects" };

type SearchParamInput = Record<string, string | string[] | undefined> | URLSearchParams;

function readParam(sp: SearchParamInput, key: string): string {
  if (typeof (sp as URLSearchParams).get === "function") return (sp as URLSearchParams).get(key)?.trim() ?? "";
  const v = (sp as Record<string, string | string[] | undefined>)[key];
  return typeof v === "string" ? v.trim() : "";
}

export function parseOrcaNav(searchParams: SearchParamInput): OrcaNav {
  const rawTab = readParam(searchParams, "tab");
  const tab: OrcaTab = TAB_KEYS.has(rawTab) ? (rawTab as OrcaTab) : LEGACY_TAB_MAP[rawTab] ?? "overview";
  const nav: OrcaNav = { tab };
  const pick = (key: "project" | "bot" | "item" | "worker" | "session" | "q") => {
    const v = readParam(searchParams, key);
    if (v) nav[key] = v;
  };
  pick("project"); pick("bot"); pick("item"); pick("worker"); pick("session"); pick("q");
  return nav;
}

const TAB_PARAMS: Record<OrcaTab, (keyof OrcaNav)[]> = {
  overview: ["q"],
  projects: ["project", "q"],
  bots: ["bot", "item", "q"],
  runs: ["worker", "q"],
  sessions: ["session", "q"],
  hosts: ["q"],
};

/** 生成 /orca 深链：规范参数顺序，丢弃不属于该 tab 的对象参数。 */
export function buildOrcaHref(nav: OrcaNav): string {
  const params = new URLSearchParams();
  params.set("tab", nav.tab);
  const allowed = TAB_PARAMS[nav.tab] ?? [];
  for (const key of ["project", "bot", "item", "worker", "session", "q"] as const) {
    if (!allowed.includes(key)) continue;
    const v = nav[key];
    if (v) params.set(key, v);
  }
  return `/orca?${params.toString()}`;
}

// ── 会话条目工具调用折叠 ──

export type ReaderEntry = {
  id: string;
  seq: number;
  kind: string;
  role?: string;
  content: string;
  toolGroup?: unknown;
  occurredAt?: string | null;
};

export type FoldedEntry =
  | { type: "entry"; entry: ReaderEntry }
  | { type: "tools"; key: string; count: number; summary: string; entries: ReaderEntry[] };

function isToolEntry(e: ReaderEntry): boolean {
  return e.kind === "tool_group" || e.kind === "tool";
}

function toolNameOf(e: ReaderEntry): string {
  const tg = e.toolGroup as { name?: unknown; tool?: unknown } | null | undefined;
  if (tg && typeof tg === "object") {
    if (typeof tg.name === "string" && tg.name) return tg.name;
    if (typeof tg.tool === "string" && tg.tool) return tg.tool;
  }
  try {
    const parsed = JSON.parse(e.content) as { name?: unknown; tool?: unknown };
    if (typeof parsed?.name === "string" && parsed.name) return parsed.name;
    if (typeof parsed?.tool === "string" && parsed.tool) return parsed.tool;
  } catch { /* not json */ }
  return "工具调用";
}

/** 连续工具条目折叠为单个 chip 组；完全相同的连续重复条目合并计数。 */
export function foldToolEntries(entries: ReaderEntry[]): FoldedEntry[] {
  const out: FoldedEntry[] = [];
  let bucket: ReaderEntry[] = [];
  const flush = () => {
    if (!bucket.length) return;
    if (bucket.length === 1) {
      out.push({ type: "entry", entry: bucket[0] });
    } else {
      // 合并连续完全重复（同名同内容）
      const merged: { entry: ReaderEntry; dup: number }[] = [];
      for (const e of bucket) {
        const last = merged[merged.length - 1];
        if (last && toolNameOf(last.entry) === toolNameOf(e) && last.entry.content === e.content) last.dup += 1;
        else merged.push({ entry: e, dup: 1 });
      }
      const counts = new Map<string, number>();
      for (const m of merged) {
        const name = toolNameOf(m.entry);
        counts.set(name, (counts.get(name) ?? 0) + m.dup);
      }
      const summary = [...counts.entries()].slice(0, 6).map(([name, n]) => `${name} ×${n}`).join(" · ");
      out.push({ type: "tools", key: bucket[0].id, count: bucket.length, summary, entries: bucket });
    }
    bucket = [];
  };
  for (const e of entries) {
    if (isToolEntry(e)) bucket.push(e);
    else {
      flush();
      out.push({ type: "entry", entry: e });
    }
  }
  flush();
  return out;
}

// ── 时间格式化 ──

export function fmtRelative(iso: string | null | undefined, now: Date = new Date()): string {
  if (!iso) return "—";
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return "—";
  const diff = now.getTime() - t;
  const future = diff < 0;
  const abs = Math.abs(diff);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  let text: string;
  if (abs < minute) text = "刚刚";
  else if (abs < hour) text = `${Math.floor(abs / minute)} 分钟`;
  else if (abs < day) text = `${Math.floor(abs / hour)} 小时`;
  else if (abs < 30 * day) text = `${Math.floor(abs / day)} 天`;
  else {
    const d = new Date(t);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
  }
  if (text === "刚刚") return text;
  return future ? `${text}后` : `${text}前`;
}

export function fmtDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return "—";
  const sec = Math.floor(ms / 1000);
  if (sec < 60) return `${sec} 秒`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return min % 60 ? `${hour} 小时 ${min % 60} 分` : `${hour} 小时`;
  const day = Math.floor(hour / 24);
  return hour % 24 ? `${day} 天 ${hour % 24} 小时` : `${day} 天`;
}

// ── 项目过滤 ──

export type ProjectFilter = {
  category?: string;
  instanceId?: string;
  bound?: "all" | "bound" | "unbound";
  hasActiveAgent?: boolean;
  q?: string;
};

type ProjectRowLike = {
  displayName: string;
  aliases?: string[];
  category?: string;
  remote?: { summary?: string; primary?: { label?: string } | null; mirrors?: { label: string }[] } | null;
  remoteKeys?: string[];
  boundProjects?: unknown[];
  activeAgentCount?: number;
  instances?: { id: string }[];
};

/** 关键字大小写不敏感匹配 displayName + aliases + 远端标签（如 freight 命中别名 freight 的「货运识别」）。 */
export function projectMatchesFilter(row: ProjectRowLike, filters: ProjectFilter): boolean {
  if (filters.category && filters.category !== "all" && row.category !== filters.category) return false;
  if (filters.instanceId && !(row.instances ?? []).some((i) => i.id === filters.instanceId)) return false;
  if (filters.bound === "bound" && !(row.boundProjects ?? []).length) return false;
  if (filters.bound === "unbound" && (row.boundProjects ?? []).length) return false;
  if (filters.hasActiveAgent && !(row.activeAgentCount ?? 0)) return false;
  const q = (filters.q ?? "").trim().toLowerCase();
  if (q) {
    const haystacks = [
      row.displayName,
      ...(row.aliases ?? []),
      row.remote?.summary ?? "",
      row.remote?.primary?.label ?? "",
      ...(row.remote?.mirrors ?? []).map((m) => m.label),
      ...(row.remoteKeys ?? []),
    ];
    if (!haystacks.some((h) => typeof h === "string" && h.toLowerCase().includes(q))) return false;
  }
  return true;
}

// ── 状态元数据 ──

export type TagColorName = "green" | "orange" | "red" | "gray" | "blue" | "purple" | "yellow";

export const ITEM_BUCKET_META: Record<string, { label: string; color: TagColorName }> = {
  needs_you: { label: "待拍板", color: "orange" },
  in_progress: { label: "进行中", color: "blue" },
  waiting: { label: "等待中", color: "purple" },
  planned: { label: "已规划", color: "gray" },
  done: { label: "已完成", color: "green" },
  canceled: { label: "已取消", color: "gray" },
};

export const WORKER_STATE_META: Record<string, { label: string; color: TagColorName; settled: boolean }> = {
  running: { label: "运行中", color: "blue", settled: false },
  working: { label: "运行中", color: "blue", settled: false },
  active: { label: "运行中", color: "blue", settled: false },
  queued: { label: "排队中", color: "gray", settled: false },
  waiting: { label: "等待中", color: "purple", settled: false },
  waiting_on_human: { label: "等待人工", color: "orange", settled: false },
  succeeded: { label: "已成功", color: "green", settled: true },
  done: { label: "已完成", color: "green", settled: true },
  completed: { label: "已完成", color: "green", settled: true },
  failed: { label: "失败", color: "red", settled: true },
  error: { label: "失败", color: "red", settled: true },
  canceled: { label: "已取消", color: "gray", settled: true },
  cancelled: { label: "已取消", color: "gray", settled: true },
  stopped: { label: "已停止", color: "gray", settled: true },
};

export function workerStateMeta(state: string | null | undefined): { label: string; color: TagColorName; settled: boolean } {
  const key = String(state ?? "").toLowerCase();
  return WORKER_STATE_META[key] ?? { label: state || "未知", color: "gray", settled: false };
}

export const PROJECT_CATEGORY_META: Record<string, { label: string; color: TagColorName }> = {
  cross_git: { label: "跨机 Git", color: "blue" },
  single_git: { label: "单机 Git", color: "green" },
  local_git: { label: "本机无远端 Git", color: "orange" },
  folder: { label: "文件夹", color: "gray" },
};

export const SESSION_TYPE_META: Record<string, { label: string }> = {
  bot_chat: { label: "Bot 对话" },
  group_chat: { label: "群组对话" },
  workspace_agent: { label: "工作区 Agent" },
  worker_dispatch: { label: "派单 Worker" },
  terminal: { label: "终端活动" },
};


export function timeAgo(iso: string | null | undefined): string {
  return fmtRelative(iso);
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export const BOT_STATUS_META: Record<string, { label: string; color: TagColorName }> = {
  online: { label: "在线", color: "green" },
  paused: { label: "已暂停", color: "gray" },
  host_offline: { label: "主机离线", color: "orange" },
};

export function botSearchText(row: { name?: string | null; specialty?: string | null; roleTag?: string | null; agent?: string | null; hostName?: string | null }): string {
  return [row.name, row.specialty, row.roleTag, row.agent, row.hostName].filter(Boolean).join(" ").toLowerCase();
}

export function runSearchText(row: { objective?: string | null; instance?: { name?: string | null } | null }): string {
  return [row.objective, row.instance?.name].filter(Boolean).join(" ").toLowerCase();
}

export function workerSearchText(row: { title?: string | null; agent?: string | null; workspaceName?: string | null; projectName?: string | null; activity?: string | null; lastSaid?: string | null }): string {
  return [row.title, row.agent, row.workspaceName, row.projectName, row.activity, row.lastSaid].filter(Boolean).join(" ").toLowerCase();
}

export const PEER_STATE_META: Record<string, { label: string; color: TagColorName }> = {
  linked: { label: "已连接受管实例", color: "green" },
  reachable_unmanaged: { label: "可达未受管", color: "blue" },
  offline: { label: "离线配对", color: "gray" },
};

// 会话类型徽标配色（label 已在 SESSION_TYPE_META）
export const SESSION_TYPE_COLOR: Record<string, TagColorName> = {
  bot_chat: "purple",
  group_chat: "blue",
  workspace_agent: "green",
  worker_dispatch: "orange",
  terminal: "gray",
};

/** 研发协同舱四步进度步进条状态（纯函数，便于测试）。 */
export const ORCA_RUN_STEPS = [
  { key: "dispatch", label: "1. 派单与摸底" },
  { key: "plan", label: "2. 需求完善与拍板" },
  { key: "dev", label: "3. Worker 编码 + QA" },
  { key: "pr", label: "4. PR 评审与合并回收" },
] as const;

export type OrcaRunStepState = "done" | "current" | "todo";

export function orcaRunStepperState(status: string): { key: string; label: string; state: OrcaRunStepState }[] {
  const idx = (() => {
    switch (status) {
      case "DRAFT":
      case "QUEUED":
        return 0;
      case "PLANNING":
      case "AWAITING_APPROVAL":
        return 1;
      case "DEVELOPING":
      case "QA_REVIEWING":
      case "CHANGES_REQUESTED":
        return 2;
      case "PR_READY":
      case "DONE":
      case "MERGING":
      case "MERGED":
        return 3;
      default:
        return 0;
    }
  })();
  return ORCA_RUN_STEPS.map((st, i) => ({
    key: st.key,
    label: st.label,
    state: status === "MERGED" || i < idx ? "done" : i === idx ? "current" : "todo",
  }));
}

/** 研发协同舱主机检出选项标签（纯函数）：`<instance> · <branch>`，不就绪附原因。 */
export function cockpitHostOptionLabel(h: { instanceName: string; branch?: string | null; ready?: boolean; notReadyReason?: string | null }): string {
  const base = h.branch ? `${h.instanceName} · ${h.branch}` : h.instanceName;
  return h.ready === false ? `${base}（${h.notReadyReason || "不可用"}）` : base;
}

/** 跨机分支对比文案（纯函数）：一致 / 领先 n / 落后 n / 已分叉；count 为 null 或 0 时不渲染数字，绝不出现「领先/落后 0」。 */
export function orcaCompareText(c: { relation: string | null; count: number | null } | null | undefined): string | null {
  if (!c) return null;
  const rel = c.relation;
  const n = c.count && c.count > 0 ? ` ${c.count} 个提交` : "";
  if (rel === "same" || rel === "equal" || rel === "in_sync") return "一致";
  if (rel === "ahead" || rel === "a_ahead") return `领先${n}`;
  if (rel === "behind" || rel === "a_behind") return `落后${n}`;
  if (rel === "diverged") return "已分叉";
  return null;
}
