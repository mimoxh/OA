/**
 * Orca 研发协同共享类型、枚举标签与安全投影（前后端共用，不依赖 next/* 或数据库）。
 *
 * 安全投影红线：
 * - projectRepoForMember：严格剥离宿主机磁盘绝对路径 localPath；
 * - projectBotForMember：严格剥离 Bot 全局待拍板 activeItems 与私聊计数 chatCount；
 * - 任何普通成员（非 orca:admin）接口 / RSC Props 必须经由对应投影函数生成。
 */
import type { StatusMeta } from "@/lib/labels";
import { redactOptional, redactSecrets } from "./redact";
import { parseGitRemote, safeExternalWebUrl, sanitizeRepoWebUrl, type ParsedGitRemote } from "./remotes";

export const BOT_ROLE_TAGS = ["coordinator", "frontend", "docs", "release", "general"] as const;
export type BotRoleTag = (typeof BOT_ROLE_TAGS)[number];

export const BOT_ROLE_META: Record<BotRoleTag, StatusMeta> = {
  coordinator: { label: "主责编排", color: "purple" },
  frontend: { label: "前端工程", color: "blue" },
  docs: { label: "文档维护", color: "green" },
  release: { label: "发行说明", color: "orange" },
  general: { label: "通用专职", color: "gray" },
};

export const SESSION_STATE_META: Record<string, StatusMeta> = {
  working: { label: "进行中", color: "blue" },
  waiting: { label: "等待中", color: "gray" },
  blocked: { label: "待拍板", color: "orange" },
  done: { label: "已完成", color: "green" },
  closed: { label: "已关闭", color: "gray" },
};

export const SESSION_KIND_LABELS: Record<string, string> = {
  bot_chat: "专职 Bot 对话",
  workspace_agent: "工作区 Agent",
  worker_dispatch: "派单 Worker",
};

export const ITEM_STATUS_META: Record<string, StatusMeta> = {
  needs_you: { label: "待拍板", color: "orange" },
  in_progress: { label: "进行中", color: "blue" },
  waiting: { label: "等待中", color: "gray" },
  done: { label: "已完成", color: "green" },
  closed: { label: "已关闭", color: "gray" },
};

export type OrcaRemote = ParsedGitRemote;

export type OrcaCommit = {
  sha: string;
  shortSha: string;
  message: string;
  author: string | null;
  committedAt: string | null;
};

export type OrcaWorktree = {
  worktreeId: string;
  name: string;
  branch: string | null;
  isMain: boolean;
  state: string;
  agent: string | null;
  linkedPr: { title?: string | null; url?: string | null; number?: number | null; state?: string | null } | null;
  linkedIssue: { title?: string | null; url?: string | null; number?: string | number | null } | null;
  lastActivityAt: string | null;
};

export type OrcaHostAgent = {
  id: string;
  name: string | null;
  isDefault: boolean;
  models: { id: string; label: string; efforts?: string[] }[];
};

export type OrcaBotItemDecision = {
  label: string;
  description?: string | null;
  recommended?: boolean;
};

export type OrcaBotItem = {
  uid: string;
  number: number | null;
  title: string;
  status: string;
  gist: string | null;
  questionText: string | null;
  decisions: OrcaBotItemDecision[];
  updatedAt: string | null;
};

export type OrcaToolGroupSummary = {
  count: number;
  tools: { name: string; count: number; completed?: number; running?: number; failed?: number }[];
};

export type BridgeNodeDTO = {
  id: string;
  name: string;
  tokenPrefix: string;
  platform: string | null;
  bridgeVersion: string | null;
  enabled: boolean;
  lastSyncedAt: string | null;
  createdAt: string;
  hostCount: number;
  onlineHostCount: number;
};

export type HostDTO = {
  id: string;
  hostKey: string;
  nodeId: string;
  nodeName: string;
  orcaHostId: string;
  name: string;
  kind: string;
  platform: string | null;
  online: boolean;
  agents: OrcaHostAgent[];
  repoCount: number;
  botCount: number;
  sessionCount: number;
  lastSeenAt: string;
};

/** 项目成员可见的安全仓库 DTO（绝不含宿主机 localPath） */
export type SafeRepoDTO = {
  id: string;
  repoKey: string;
  hostId: string;
  hostName: string;
  hostOnline: boolean;
  hostPlatform: string | null;
  orcaRepoId: string;
  orcaProjectId: string | null;
  displayName: string;
  kind: string;
  remotes: OrcaRemote[];
  currentBranch: string | null;
  defaultBranch: string | null;
  recentCommits: OrcaCommit[];
  worktrees: OrcaWorktree[];
  lastSyncedAt: string;
};

/** 仅 orca:admin 可见的完整仓库 DTO（含宿主机磁盘路径 localPath 与全部绑定项目列表） */
export type AdminRepoDTO = SafeRepoDTO & {
  localPath: string | null;
  bindings: {
    id: string;
    projectId: string;
    projectCode: string;
    projectName: string;
    isPrimary: boolean;
    targetBranch: string | null;
    enableQaReview: boolean;
  }[];
};

/** 项目成员可见的安全专职 Bot DTO（绝不含 activeItems 与私聊计数） */
export type SafeBotDTO = {
  id: string;
  botKey: string;
  hostId: string;
  hostName: string;
  hostOnline: boolean;
  orcaBotId: string;
  name: string;
  agent: string | null;
  specialty: string | null;
  paused: boolean;
  roleTag: BotRoleTag;
  lastSyncedAt: string;
};

/** 仅 orca:admin 可见的完整 Bot DTO（含全局 Items 快照与挂载项目列表） */
export type AdminBotDTO = SafeBotDTO & {
  chatCount: number;
  activeItems: OrcaBotItem[];
  mountedProjects: {
    projectId: string;
    projectCode: string;
    projectName: string;
    isPrimary: boolean;
  }[];
};

export type SessionSummaryDTO = {
  id: string;
  sessionKey: string;
  orcaSessionId: string;
  sessionKind: string;
  hostId: string;
  hostName: string;
  botId: string | null;
  botName: string | null;
  repoId: string | null;
  repoName: string | null;
  worktreeName: string | null;
  branch: string | null;
  agent: string | null;
  title: string;
  state: string;
  isHomeChat: boolean;
  messageCount: number;
  lastAsked: string | null;
  lastSaid: string | null;
  lastActivityAt: string;
  sharedProjectId: string | null;
  sharedProjectName: string | null;
  sharedProjectCode: string | null;
  sharedAt: string | null;
};

export type SessionEntryDTO = {
  id: string;
  seq: number;
  kind: "message" | "tool_group";
  role: "user" | "assistant";
  content: string;
  toolGroup?: OrcaToolGroupSummary | null;
  occurredAt: string | null;
};

export type SessionDetailDTO = SessionSummaryDTO & {
  entries: SessionEntryDTO[];
  totalEntries: number;
  hasMore: boolean;
};

export type ProjectBindingItemDTO = {
  id: string;
  isPrimary: boolean;
  targetBranch: string | null;
  enableQaReview: boolean;
  triggerStatus: string | null;
  repo: SafeRepoDTO & { localPath?: string | null };
};

export type ProjectBotItemDTO = {
  id: string;
  isPrimary: boolean;
  allowProjectIm: boolean;
  bot: SafeBotDTO;
};

export type ProjectOrcaSummaryDTO = {
  enabled: boolean;
  showTab: boolean;
  canManage: boolean;
  isAdmin: boolean;
  bindings: ProjectBindingItemDTO[];
  bots: ProjectBotItemDTO[];
  sharedSessions: SessionSummaryDTO[];
  /** 仅当 canManage && isAdmin 时返回，供项目内管理绑定弹窗使用 */
  availableRepos?: { id: string; displayName: string; hostName: string; currentBranch: string | null; defaultBranch: string | null }[];
  availableBots?: { id: string; name: string; hostName: string; roleTag: BotRoleTag; specialty: string | null; agent: string | null }[];
};

export type MemberBoundProjectCardDTO = {
  projectId: string;
  code: string;
  name: string;
  icon: string;
  color: string;
  status: string;
  repos: { id: string; displayName: string; hostName: string; hostOnline: boolean; currentBranch: string | null; webUrl: string | null; isPrimary: boolean }[];
  bots: { id: string; name: string; roleTag: BotRoleTag; isPrimary: boolean; specialty: string | null }[];
  sharedSessionCount: number;
  lastSyncedAt: string | null;
};

export type WritableSpaceOption = {
  id: string;
  name: string;
  icon: string;
  isPersonal: boolean;
  visibility: string;
};

// ── 安全 JSON 解析工具 ──

function safeJsonParse(raw: string | null | undefined): unknown {
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

export function normalizeBotRoleTag(raw: string | null | undefined): BotRoleTag {
  return (BOT_ROLE_TAGS as readonly string[]).includes(raw ?? "") ? (raw as BotRoleTag) : "general";
}

export function inferDefaultBotRoleTag(name: string, specialty?: string | null): BotRoleTag {
  const s = `${name} ${specialty ?? ""}`.toLowerCase();
  if (/mimo|总负责|编排|coordinator|orchestrat/.test(s)) return "coordinator";
  if (/前端|ui|frontend|design/.test(s)) return "frontend";
  if (/文档|docs|readme/.test(s)) return "docs";
  if (/发行|发布|release|changelog/.test(s)) return "release";
  return "general";
}

const HOST_PATH_RE =
  /(?:^|[\s:])(?:\/(?:Users|home|private|var|tmp|opt|mnt|root|etc|srv|Volumes|Applications|Library|System|usr|bin)\/|[A-Za-z]:[\\/]|\\\\|~[\\/])/;

/** 判断字符串是否包含宿主机磁盘绝对路径或 Windows 路径片段 */
export function looksLikeHostPath(value: string): boolean {
  const s = value.trim();
  if (!s) return false;
  return s.startsWith("/") || s.includes("\\") || /^[A-Za-z]:[\\/]/.test(s) || /^~[\\/]/.test(s) || HOST_PATH_RE.test(s);
}

/** 纯前端安全的确定性 12 位十六进制短哈希（仅用于剥离残留路径后的稳定 ID，无 node:crypto 依赖） */
function shortStableHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x811c9dc5 ^ 0x9e3779b9;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193) >>> 0;
    h2 ^= c ^ (i & 0xff);
    h2 = Math.imul(h2, 0x01000193) >>> 0;
  }
  const hex = (h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0")).slice(0, 12);
  return hex;
}

/** 强制剥离 worktreeId 中 `::` 后的宿主机磁盘路径或任何路径/盘符片段，转为稳定短 ID */
export function sanitizeWorktreeId(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  const sep = s.indexOf("::");
  if (sep >= 0) {
    const prefix = s.slice(0, sep).trim();
    const suffix = s.slice(sep + 2).trim();
    const safePrefix = !prefix || looksLikeHostPath(prefix) || /[\\/:]/.test(prefix) ? `repo_${shortStableHash(prefix || s)}` : prefix;
    if (!suffix) return safePrefix;
    if (/^wt_[a-f0-9]{12}$/i.test(suffix)) return `${safePrefix}::${suffix}`;
    if (looksLikeHostPath(suffix) || /[\\/:]/.test(suffix)) {
      return `${safePrefix}::wt_${shortStableHash(suffix)}`;
    }
    return `${safePrefix}::${redactSecrets(suffix)}`;
  }
  if (looksLikeHostPath(s) || /[\\/:]/.test(s)) {
    return `wt_${shortStableHash(s)}`;
  }
  return redactSecrets(s);
}

/** 若展示名称意外传入宿主机绝对路径，仅保留末段目录名并执行脱敏 */
export function sanitizeDisplayName(raw: string, fallback = "workspace"): string {
  const s = raw.trim();
  if (!s) return fallback;
  if (looksLikeHostPath(s)) {
    const seg = s.split(/[\\/]+/).filter(Boolean).pop();
    return redactSecrets(seg || fallback);
  }
  return redactSecrets(s);
}

export function parseRemotesJson(raw: string | null | undefined): OrcaRemote[] {
  const v = safeJsonParse(raw);
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((x) => {
      const name = typeof x.name === "string" ? x.name : "origin";
      const parsed = parseGitRemote(name, typeof x.url === "string" ? x.url : "");
      return {
        name: parsed.name,
        url: parsed.url,
        provider:
          x.provider === "forgejo" || x.provider === "github" || x.provider === "gitlab" || x.provider === "other"
            ? x.provider
            : parsed.provider,
        webUrl: parsed.webUrl ?? sanitizeRepoWebUrl(typeof x.webUrl === "string" ? x.webUrl : null),
      };
    });
}

export function parseCommitsJson(raw: string | null | undefined): OrcaCommit[] {
  const v = safeJsonParse(raw);
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof x.sha === "string")
    .slice(0, 15)
    .map((x) => ({
      sha: String(x.sha),
      shortSha: typeof x.shortSha === "string" && x.shortSha ? x.shortSha : String(x.sha).slice(0, 7),
      message: redactSecrets(typeof x.message === "string" ? x.message : ""),
      author: typeof x.author === "string" ? x.author : null,
      committedAt: typeof x.committedAt === "string" ? x.committedAt : null,
    }));
}

export function parseWorktreesJson(raw: string | null | undefined): OrcaWorktree[] {
  const v = safeJsonParse(raw);
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object")
    .map((x) => {
      const pr = x.linkedPr && typeof x.linkedPr === "object" ? (x.linkedPr as Record<string, unknown>) : null;
      const issue = x.linkedIssue && typeof x.linkedIssue === "object" ? (x.linkedIssue as Record<string, unknown>) : null;
      const rawBranch = typeof x.branch === "string" ? x.branch.replace(/^refs\/heads\//, "") : null;
      const cleanBranch = rawBranch && !looksLikeHostPath(rawBranch) ? redactSecrets(rawBranch) : null;
      const rawAgent = typeof x.agent === "string" ? x.agent : null;
      const cleanAgent = rawAgent && !looksLikeHostPath(rawAgent) ? redactSecrets(rawAgent) : null;
      return {
        worktreeId: sanitizeWorktreeId(typeof x.worktreeId === "string" ? x.worktreeId : ""),
        name: sanitizeDisplayName(typeof x.name === "string" ? x.name : "workspace", "workspace"),
        branch: cleanBranch,
        isMain: x.isMain === true,
        state: typeof x.state === "string" ? x.state : "idle",
        agent: cleanAgent,
        linkedPr: pr
          ? {
              title: redactOptional(typeof pr.title === "string" ? pr.title : null),
              url: safeExternalWebUrl(typeof pr.url === "string" ? pr.url : null),
              number: typeof pr.number === "number" ? pr.number : null,
              state: redactOptional(typeof pr.state === "string" ? pr.state : null),
            }
          : null,
        linkedIssue: issue
          ? {
              title: redactOptional(typeof issue.title === "string" ? issue.title : null),
              url: safeExternalWebUrl(typeof issue.url === "string" ? issue.url : null),
              number: typeof issue.number === "string" || typeof issue.number === "number" ? issue.number : null,
            }
          : null,
        lastActivityAt: typeof x.lastActivityAt === "string" ? x.lastActivityAt : null,
      };
    });
}

export function parseHostAgentsJson(raw: string | null | undefined): OrcaHostAgent[] {
  const v = safeJsonParse(raw);
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof x.id === "string")
    .map((x) => ({
      id: String(x.id),
      name: typeof x.name === "string" ? x.name : null,
      isDefault: x.isDefault === true,
      models: Array.isArray(x.models)
        ? x.models
            .filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && typeof m.id === "string")
            .map((m) => ({
              id: String(m.id),
              label: typeof m.label === "string" && m.label ? m.label : String(m.id),
              efforts: Array.isArray(m.efforts) ? m.efforts.filter((e): e is string => typeof e === "string") : undefined,
            }))
        : [],
    }));
}

export function parseBotItemsJson(raw: string | null | undefined): OrcaBotItem[] {
  const v = safeJsonParse(raw);
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof x.title === "string")
    .map((x) => ({
      uid: typeof x.uid === "string" ? x.uid : "",
      number: typeof x.number === "number" ? x.number : null,
      title: String(x.title),
      status: typeof x.status === "string" ? x.status : "in_progress",
      gist: typeof x.gist === "string" ? x.gist : null,
      questionText: typeof x.questionText === "string" ? x.questionText : null,
      decisions: Array.isArray(x.decisions)
        ? x.decisions
            .filter((d): d is Record<string, unknown> => !!d && typeof d === "object" && typeof d.label === "string")
            .map((d) => ({
              label: String(d.label),
              description: typeof d.description === "string" ? d.description : null,
              recommended: d.recommended === true,
            }))
        : [],
      updatedAt: typeof x.updatedAt === "string" ? x.updatedAt : null,
    }));
}

export function parseToolGroupContent(raw: string): OrcaToolGroupSummary | null {
  const v = safeJsonParse(raw);
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const obj = v as Record<string, unknown>;
  const tools = Array.isArray(obj.tools)
    ? obj.tools
        .filter((t): t is Record<string, unknown> => !!t && typeof t === "object" && typeof t.name === "string")
        .map((t) => ({
          name: redactSecrets(String(t.name)),
          count: typeof t.count === "number" ? t.count : 1,
          completed: typeof t.completed === "number" ? t.completed : undefined,
          running: typeof t.running === "number" ? t.running : undefined,
          failed: typeof t.failed === "number" ? t.failed : undefined,
        }))
    : [];
  const count = typeof obj.count === "number" ? obj.count : tools.reduce((s, t) => s + t.count, 0);
  return { count, tools };
}

// ── 严格安全投影函数（普通项目成员物理剥离敏感字段） ──

type RawRepoRecord = {
  id: string;
  repoKey: string;
  hostId: string;
  orcaRepoId: string;
  orcaProjectId: string | null;
  displayName: string;
  localPath?: string | null;
  kind: string;
  remotesJson: string;
  currentBranch: string | null;
  defaultBranch: string | null;
  recentCommitsJson: string;
  worktreesJson: string;
  lastSyncedAt: Date;
  host: { name: string; online: boolean; platform: string | null };
};

/** 面向普通项目成员投影仓库：严格不包含 localPath */
export function projectRepoForMember(r: RawRepoRecord): SafeRepoDTO {
  return {
    id: r.id,
    repoKey: r.repoKey,
    hostId: r.hostId,
    hostName: r.host.name,
    hostOnline: r.host.online,
    hostPlatform: r.host.platform,
    orcaRepoId: r.orcaRepoId,
    orcaProjectId: r.orcaProjectId,
    displayName: r.displayName,
    kind: r.kind,
    remotes: parseRemotesJson(r.remotesJson),
    currentBranch: r.currentBranch,
    defaultBranch: r.defaultBranch,
    recentCommits: parseCommitsJson(r.recentCommitsJson),
    worktrees: parseWorktreesJson(r.worktreesJson),
    lastSyncedAt: r.lastSyncedAt.toISOString(),
  };
}

type RawBotRecord = {
  id: string;
  botKey: string;
  hostId: string;
  orcaBotId: string;
  name: string;
  agent: string | null;
  specialty: string | null;
  paused: boolean;
  roleTag: string;
  lastSyncedAt: Date;
  host: { name: string; online: boolean };
};

/** 面向普通项目成员投影专职 Bot：严格不包含 activeItemsJson 与 chatCount */
export function projectBotForMember(b: RawBotRecord): SafeBotDTO {
  return {
    id: b.id,
    botKey: b.botKey,
    hostId: b.hostId,
    hostName: b.host.name,
    hostOnline: b.host.online,
    orcaBotId: b.orcaBotId,
    name: b.name,
    agent: b.agent,
    specialty: b.specialty,
    paused: b.paused,
    roleTag: normalizeBotRoleTag(b.roleTag),
    lastSyncedAt: b.lastSyncedAt.toISOString(),
  };
}
