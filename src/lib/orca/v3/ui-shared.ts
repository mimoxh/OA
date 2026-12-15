/** Orca v3 工作台纯 UI helper（client-safe：无 react/next/server 依赖）。 */
import type { VisibleBotId } from "@/lib/orca/visible-bot-shared";

export const ORCA_TABS = [
  { key: "overview", label: "总览", shortLabel: "总览" },
  { key: "projects", label: "项目", shortLabel: "项目" },
] as const;

/** Orca Bot 单聊深链：/messages 原生承载（v5 Module 4/5） */
export function orcaBotChatHref(botId: VisibleBotId, opts: { session?: string | null; item?: string | null } = {}): string {
  const params = new URLSearchParams({ orcaBot: botId });
  if (opts.session) params.set("topic", opts.session);
  if (opts.item) params.set("item", opts.item);
  return `/messages?${params.toString()}`;
}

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
  session?: string;
  q?: string;
  /** tab=bots / tab=sessions 等旧版 Bot 会话深链 → /messages 重定向意图 */
  legacyBotChat?: { bot?: string; session?: string; item?: string };
};

const TAB_KEYS = new Set<string>(ORCA_TABS.map((t) => t.key));
const LEGACY_TAB_MAP: Record<string, OrcaTab> = {
  repos: "projects",
  runs: "overview",
  hosts: "overview",
};

type SearchParamInput = Record<string, string | string[] | undefined> | URLSearchParams;

function readParam(sp: SearchParamInput, key: string): string {
  if (typeof (sp as URLSearchParams).get === "function") return (sp as URLSearchParams).get(key)?.trim() ?? "";
  const v = (sp as Record<string, string | string[] | undefined>)[key];
  return typeof v === "string" ? v.trim() : "";
}

export function parseOrcaNav(searchParams: SearchParamInput): OrcaNav {
  const rawTab = readParam(searchParams, "tab");
  const legacyChat = rawTab === "bots" || rawTab === "sessions";
  const tab: OrcaTab = TAB_KEYS.has(rawTab) ? (rawTab as OrcaTab) : LEGACY_TAB_MAP[rawTab] ?? "overview";
  const nav: OrcaNav = { tab };
  const pick = (key: "project" | "bot" | "item" | "session" | "q") => {
    const v = readParam(searchParams, key);
    if (v) nav[key] = v;
  };
  pick("project"); pick("bot"); pick("item"); pick("session"); pick("q");
  const botIdParam = readParam(searchParams, "botId");
  const sessionIdParam = readParam(searchParams, "sessionId");
  if (botIdParam && !nav.bot) nav.bot = botIdParam;
  if (sessionIdParam && !nav.session) nav.session = sessionIdParam;
  if (legacyChat || (!rawTab && (nav.bot || nav.session))) {
    nav.legacyBotChat = { ...(nav.bot ? { bot: nav.bot } : {}), ...(nav.session ? { session: nav.session } : {}), ...(nav.item ? { item: nav.item } : {}) };
  }
  return nav;
}

const TAB_PARAMS: Record<OrcaTab, (keyof OrcaNav)[]> = {
  overview: ["session", "q"],
  projects: ["project", "session", "q"],
};

/** 生成 /orca 深链：规范参数顺序，丢弃不属于该 tab 的对象参数。 */
export function buildOrcaHref(nav: OrcaNav): string {
  const params = new URLSearchParams();
  params.set("tab", nav.tab);
  const allowed = TAB_PARAMS[nav.tab] ?? [];
  for (const key of ["project", "bot", "item", "session", "q"] as const) {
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

// ── v4 Bot 会话流消息分类、折叠与行内引用解析（纯函数） ──

const SYSTEM_MAIL_PREFIX_RE = /^\s*────\s*From:\s*/;
const SYSTEM_MAIL_HEADER_RE = /^\s*────\s*From:\s*([^\n(─]+?)(?:\s*\(([^)\n]+)\))?\s*(?:────)?\s*(?:\n|$)/;

/** 判断是否为 Orca 系统信件（以 `──── From:` 开头的 user 消息）。 */
export function isSystemMailEntry(entry: Pick<ReaderEntry, "kind" | "role" | "content">): boolean {
  if (entry.kind === "tool_group" || entry.kind === "tool") return false;
  return entry.role === "user" && SYSTEM_MAIL_PREFIX_RE.test(entry.content);
}

/** 提取系统信件的发件方与信件类型（如 worker_done / status）。 */
export function parseSystemMailMeta(content: string): { from: string; mailType: string | null } {
  const m = SYSTEM_MAIL_HEADER_RE.exec(content);
  if (!m) return { from: "系统", mailType: null };
  return {
    from: m[1].trim() || "系统",
    mailType: m[2]?.trim() || null,
  };
}

/** 判断是否为 Bot 空回复（正文去空白后等于 `NO_REPLY`）。 */
export function isNoReplyEntry(entry: Pick<ReaderEntry, "kind" | "role" | "content">): boolean {
  if (entry.kind === "tool_group" || entry.kind === "tool") return false;
  return entry.role !== "user" && entry.content.trim() === "NO_REPLY";
}

export type FoldedChatStreamItem =
  | { type: "entry"; entry: ReaderEntry }
  | { type: "tools"; key: string; count: number; summary: string; entries: ReaderEntry[] }
  | {
      type: "system_mail";
      key: string;
      count: number;
      summary: string;
      entries: (ReaderEntry & { mailFrom: string; mailType: string | null })[];
    };

/**
 * 将会话条目按 v4 会话流规则折叠：
 * 1. 默认隐藏正文为 `NO_REPLY` 的 Bot 空回复并统计数量（showNoReply=true 时展开）；
 * 2. 连续的 `──── From:` 系统信件合并为单条可展开的 `系统信件 ×N`；
 * 3. 连续工具调用沿用 `foldToolEntries` 规则折叠。
 */
export function foldChatStreamEntries(
  entries: ReaderEntry[],
  opts: { showNoReply?: boolean } = {},
): { items: FoldedChatStreamItem[]; hiddenNoReplyCount: number } {
  let hiddenNoReplyCount = 0;
  const visible: ReaderEntry[] = [];
  for (const e of entries) {
    if (isNoReplyEntry(e)) {
      hiddenNoReplyCount += 1;
      if (!opts.showNoReply) continue;
    }
    visible.push(e);
  }

  const toolFolded = foldToolEntries(visible);
  const out: FoldedChatStreamItem[] = [];
  let mailBucket: (ReaderEntry & { mailFrom: string; mailType: string | null })[] = [];

  const flushMails = () => {
    if (!mailBucket.length) return;
    const senders = [...new Set(mailBucket.map((m) => m.mailFrom))];
    const summary = senders.length <= 2 ? senders.join("、") : `${senders.slice(0, 2).join("、")} 等`;
    out.push({
      type: "system_mail",
      key: mailBucket[0].id,
      count: mailBucket.length,
      summary,
      entries: mailBucket,
    });
    mailBucket = [];
  };

  for (const item of toolFolded) {
    if (item.type === "tools") {
      flushMails();
      out.push(item);
      continue;
    }
    if (isSystemMailEntry(item.entry)) {
      const meta = parseSystemMailMeta(item.entry.content);
      mailBucket.push({ ...item.entry, mailFrom: meta.from, mailType: meta.mailType });
    } else {
      flushMails();
      out.push(item);
    }
  }
  flushMails();

  return { items: out, hiddenNoReplyCount };
}

export type InlineChatRefToken =
  | { type: "text"; value: string }
  | { type: "item_ref"; raw: string; number: number }
  | { type: "task_ref"; raw: string; code: string; taskId: string; title: string; href: string };

const ITEM_REF_RE = /\(item:(\d{1,7})\)|\bItem\s+#(\d{1,7})\b/gi;
const TASK_CODE_CANDIDATE_RE = /(?<![A-Za-z0-9-])([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*-\d{1,9})(?![A-Za-z0-9-])/g;

/**
 * 将纯文本拆分为普通文本、事项芯片（`(item:NN)` / `Item #NN`）与服务端已验权的 OA 任务芯片。
 * 仅对 `taskRefs` 集合中存在的编号产出 `task_ref`，其余编号保持纯文本（零越权探测泄露）。
 */
export function tokenizeChatInlineRefs(
  text: string,
  taskRefs: readonly { code: string; taskId: string; title: string; href: string }[] = [],
): InlineChatRefToken[] {
  if (!text) return [];
  const taskByCode = new Map(taskRefs.map((r) => [r.code.toUpperCase(), r]));

  type Span = { start: number; end: number; token: InlineChatRefToken };
  const spans: Span[] = [];

  for (const m of text.matchAll(ITEM_REF_RE)) {
    const start = m.index ?? 0;
    const num = Number(m[1] ?? m[2]);
    if (Number.isFinite(num) && num > 0) {
      spans.push({ start, end: start + m[0].length, token: { type: "item_ref", raw: m[0], number: num } });
    }
  }

  if (taskByCode.size > 0) {
    for (const m of text.matchAll(TASK_CODE_CANDIDATE_RE)) {
      const start = m.index ?? 0;
      const code = m[1].toUpperCase();
      const hit = taskByCode.get(code);
      if (hit) {
        spans.push({
          start,
          end: start + m[0].length,
          token: { type: "task_ref", raw: m[0], code: hit.code, taskId: hit.taskId, title: hit.title, href: hit.href },
        });
      }
    }
  }

  if (spans.length === 0) return [{ type: "text", value: text }];
  spans.sort((a, b) => a.start - b.start || b.end - a.end);

  const out: InlineChatRefToken[] = [];
  let cursor = 0;
  for (const s of spans) {
    if (s.start < cursor) continue;
    if (s.start > cursor) out.push({ type: "text", value: text.slice(cursor, s.start) });
    out.push(s.token);
    cursor = s.end;
  }
  if (cursor < text.length) out.push({ type: "text", value: text.slice(cursor) });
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

/** 移除已撤销节点记录的二次确认文案（阻断情形与 removeRevokedBridgeNode 守卫一一对应） */
export const REVOKED_NODE_REMOVAL_CONFIRM_DESCRIPTION =
  "将永久删除这条已撤销节点的记录，并一并清理它名下残留的旧主机、仓库、Bot、会话快照（含会话正文）与已结束的指令记录，无法恢复。其他节点（包括同一台机器重新配对后的新节点）及其数据不受影响。出现以下任一情况时系统会拒绝移除且不改动任何数据：该节点的仓库仍被 OA 项目绑定；该节点的检出仍被某个项目设为默认检出；该节点的 Bot 仍装配在项目中，或被设为项目的 lead Bot、合并后接力 Bot；存在指向该节点仓库、Bot 或会话的任务研发记录，或任务研发记录的目标检出、目标实例指向该节点的旧版合成实例（包括仅记录了目标实例的情形；已升级的真实实例不会阻止移除，它会在节点移除后保留并转为脱管）；任务研发记录的历史报告（如会诊报告）仍引用该节点的会话；会话已共享到项目，或会话、Bot 绑定了项目群话题；存在任何任务关联（包括仅关联 Bot、会话或已结束指令的历史任务关联）；仍有排队中或执行中的指令。";
