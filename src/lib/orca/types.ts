/**
 * Orca 研发协同共享类型、枚举标签与安全投影（前后端共用，不依赖 next/* 或数据库）。
 *
 * 安全投影红线：
 * - projectRepoForMember：成员安全基线，严格剥离宿主机磁盘绝对路径 localPath；所有权感知的调用方只可补回本人宿主路径；
 * - projectBotForMember：严格剥离 Bot 全局待拍板 activeItems 与私聊计数 chatCount；
 * - 项目共享接口 / RSC Props 必须经由对应投影函数生成，再按资产所有权决定附加字段。
 */
import type { StatusMeta } from "@/lib/labels";
import { redactOptional, redactSecrets } from "./redact";
import { memberRemoteHostLabel, parseGitRemote, safeExternalWebUrl, sanitizeRepoWebUrl, type ParsedGitRemote } from "./remotes";
import { normalizeDecision, type DecisionSet } from "./v3/decision";
import { isSafeBotCatalogLabel, isSafeBotModelAgent, isSafeBotModelEffort, isSafeBotModelId } from "./bot-model-shared";
import { visibleBotId, visibleBotName, type VisibleBotId, type VisibleBotIds, type VisibleBotName } from "./visible-bot-shared";
import { urlHostnameBounded } from "@/lib/url/bounded";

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

export const ORCA_EXECUTION_MODES = ["PLAN_FIRST", "DIRECT_DEVELOP"] as const;
export type OrcaExecutionMode = (typeof ORCA_EXECUTION_MODES)[number];

export const ORCA_TRIGGER_STATUSES = ["MANUAL", "ON_TODO"] as const;
export type OrcaTriggerStatus = (typeof ORCA_TRIGGER_STATUSES)[number];

export const ORCA_MERGE_STRATEGIES = ["squash", "merge", "rebase"] as const;
export type OrcaMergeStrategy = (typeof ORCA_MERGE_STRATEGIES)[number];

export const ORCA_MERGE_STRATEGY_LABELS: Record<OrcaMergeStrategy, string> = {
  squash: "Squash 合并（推荐）",
  merge: "普通合并（Merge Commit）",
  rebase: "Rebase 变基合并",
};

export const ORCA_RUN_STATUSES = [
  "DRAFT",
  "QUEUED",
  "PLANNING",
  "HANDED_OFF",
  "AWAITING_APPROVAL",
  "DEVELOPING",
  "QA_REVIEWING",
  "PR_READY",
  "CHANGES_REQUESTED",
  "DONE",
  "MERGING",
  "MERGED",
  "FAILED",
  "CANCELED",
] as const;
export type OrcaRunStatus = (typeof ORCA_RUN_STATUSES)[number];

/** 任务已在 Orca 开好话题，接下来由人和 Bot 在 Orca 里谈，OA 不再等回传 */
export const ORCA_HANDED_OFF_TEXT = "已转交 Orca（待你回复）";

export const ORCA_RUN_STATUS_META: Record<OrcaRunStatus, StatusMeta> = {
  DRAFT: { label: "待触发", color: "gray" },
  QUEUED: { label: "排队等待执行", color: "blue" },
  PLANNING: { label: "需求摸底与规划中", color: "purple" },
  HANDED_OFF: { label: ORCA_HANDED_OFF_TEXT, color: "orange" },
  AWAITING_APPROVAL: { label: "方案待拍板", color: "orange" },
  DEVELOPING: { label: "Worker 编码开发中", color: "blue" },
  QA_REVIEWING: { label: "独立 QA 挑刺核验中", color: "purple" },
  PR_READY: { label: "PR 已就绪待验收", color: "purple" },
  CHANGES_REQUESTED: { label: "已打回增量修改中", color: "orange" },
  DONE: { label: "已完成", color: "green" },
  MERGING: { label: "委托 Orca 合并清理中", color: "blue" },
  MERGED: { label: "已合并并回收工作区", color: "green" },
  FAILED: { label: "执行失败", color: "red" },
  CANCELED: { label: "已中止", color: "gray" },
};

export const ORCA_QA_VERDICT_META: Record<string, StatusMeta> = {
  PASS: { label: "QA 一次通过", color: "green" },
  FIXED_AFTER_BLOCK: { label: "QA 挑刺修复后通过", color: "blue" },
  SKIPPED: { label: "未开启独立 QA", color: "gray" },
  NEEDS_REVIEW: { label: "QA 待人工复核", color: "yellow" },
};

export const ORCA_COMMAND_TYPES = [
  "session.send_message",
  "bot_item.reply",
  "task.plan_requested",
  "task.plan_feedback",
  "task.develop_approved",
  "task.direct_develop",
  "task.bot_consult",
  "task.changes_requested",
  "task.merge_requested",
  "task.cancel_requested",
  "task.cleanup_worktree",
  "task.bot_led_handoff",
  "task.deliver_requested",
  "bot.start_topic",
  "bot.set_model",
  "worktree.launch_agent",
  "setup.create_checkout",
  "worker.stop",
  "worker.retry",
  "worker.send",
] as const;
export type OrcaCommandType = (typeof ORCA_COMMAND_TYPES)[number];

export type OrcaPlanQuestionOption = {
  label: string;
  detail?: string | null;
  recommended?: boolean;
};

export type OrcaPlanQuestion = {
  id: string;
  question: string;
  options: OrcaPlanQuestionOption[];
  multi?: boolean;
};

export type OrcaPlanAnswer = {
  questionId: string;
  selected: string[];
  note?: string | null;
};

export type OrcaPlanAnswersRecord = {
  answers: OrcaPlanAnswer[];
  extraFeedback?: string | null;
  submittedById?: string | null;
  submittedByName?: string | null;
  submittedAt?: string | null;
};

export type TaskOrcaEventDTO = {
  id: string;
  kind: string;
  planVersion: number | null;
  title: string;
  bodyMarkdown: string | null;
  payload: Record<string, unknown> | null;
  actorUserId: string | null;
  actorUserName: string | null;
  actorBotId: VisibleBotId | null;
  actorBotName: VisibleBotName | null;
  relatedSessionId: string | null;
  /** 这条事件转交出去的 Orca 话题；看不到这只 Bot 的人为 null */
  handoff: TaskTopicHandoffDTO | null;
  createdAt: string;
};

/** 转交到 Orca 的话题；没拿到会话 id 时 sessionId 为 null，链接退回到 Bot 单聊 */
export type TaskTopicHandoffDTO = { topicTitle: string; sessionId: string | null; href: string };

export type TaskOrcaPlanRevisionDTO = {
  version: number;
  title: string;
  refinedSpecMarkdown: string | null;
  planMarkdown: string | null;
  questions: OrcaPlanQuestion[];
  createdAt: string;
  actorBotName: VisibleBotName | null;
  relatedSessionId: string | null;
};

export type TaskOrcaRunDTO = {
  id: string;
  workMode?: string | null;
  execution?: {
    instanceName: string | null;
    instanceOnline: boolean | null;
    workspaceName: string | null;
    branch: string | null;
    agent: string | null;
    startedAt: string | null;
    currentTool: string | null;
    lastSaid: string | null;
    hostReason: string | null;
  };
  pushRemoteName?: string | null;
  botLed?: {
    bot: { id: VisibleBotId; name: VisibleBotName };
    item: {
      uid: string;
      number: number | null;
      title: string;
      status: string;
      statusKey: string;
      version: number;
      decision?: DecisionSet | null;
      replyState?: BotItemReplyStateDTO | null;
      questions: { id: string | null; text: string; options: { label: string; description: string | null; recommended: boolean }[] }[];
    } | null;
    workers: { dispatchId: string; title: string | null; state: string; agent: string | null; executorInstanceName: string | null; crossMachine: boolean; startedAt: string | null; settledAt: string | null }[];
  } | null;
  recovery?: { failedStep: "push" | "pr" | "merge" | "cleanup" | null; canRetryStep: boolean; canCleanupWorktree: boolean };
  taskId: string;
  projectId: string;
  targetRepoId: string;
  assignedBotId: VisibleBotId;
  baseBranch: string;
  workBranch: string | null;
  executionMode: OrcaExecutionMode;
  acceptanceNotes: string | null;
  includeDocsAndAttachments: boolean;
  sourceSessionId: string | null;
  sourceSessionTitle: string | null;
  status: OrcaRunStatus;
  statusText: string | null;
  statusUpdatedAt: string | null;
  /** 状态为 HANDED_OFF 时转交出去的 Orca 话题；看不到这只 Bot 的人为 null */
  handoff: TaskTopicHandoffDTO | null;
  currentPlanVersion: number;
  refinedSpecMarkdown: string | null;
  planMarkdown: string | null;
  questions: OrcaPlanQuestion[];
  answers: OrcaPlanAnswersRecord | null;
  commits: OrcaCommit[];
  prNumber: number | null;
  prUrl: string | null;
  prState: string | null;
  testSummary: string | null;
  qaVerdict: string | null;
  qaSummary: string | null;
  mergeStrategy: OrcaMergeStrategy | null;
  mergeCommitSha: string | null;
  worktreeCleaned: boolean;
  lastError: string | null;
  planSessionId: string | null;
  devSessionId: string | null;
  qaSessionId: string | null;
  targetRepo: {
    id: string;
    displayName: string;
    hostName: string;
    hostOnline: boolean;
    webUrl: string | null;
  };
  assignedBot: {
    id: VisibleBotId;
    name: VisibleBotName;
    roleTag: BotRoleTag;
    specialty: string | null;
    virtualUserId: string | null;
  };
  planRevisions: TaskOrcaPlanRevisionDTO[];
  consultations: TaskOrcaEventDTO[];
  events: TaskOrcaEventDTO[];
  pendingCommandCount: number;
  canApproveOrMerge: boolean;
  canDispatch: boolean;
  canConsult: boolean;
  updatedAt: string;
  createdAt: string;
};

export type ProjectOrcaDispatchRepoOption = {
  id: string;
  displayName: string;
  /** 只给主机的所有者，其他人为 null */
  hostName: string | null;
  hostOnline: boolean | null;
  targetBranch: string;
  isPrimary: boolean;
  enableQaReview: boolean;
  defaultExecutionMode: OrcaExecutionMode;
  triggerStatus: OrcaTriggerStatus;
};

export type ProjectOrcaDispatchBotOption = {
  id: VisibleBotId;
  name: VisibleBotName;
  roleTag: BotRoleTag;
  specialty: string | null;
  isPrimary: boolean;
  allowProjectIm: boolean;
  virtualUserId: string;
  avatarColor: string;
};

export type ProjectOrcaDispatchOptionsDTO = {
  enabled: boolean;
  bound: boolean;
  canDispatch: boolean;
  projectId: string;
  repos: ProjectOrcaDispatchRepoOption[];
  bots: ProjectOrcaDispatchBotOption[];
  hostOptions?: import("@/lib/orca/v3/dispatch-host").DispatchHostOptionDTO[];
  /** 绑定策略默认闭环模式与协调者主责 Bot（供派单配置条默认值） */
  defaultWorkMode?: "WORKER_DIRECT" | "BOT_LED";
  leadBotId?: VisibleBotId | null;
};

export type OrcaBoundProjectQuickOption = {
  projectId: string;
  code: string;
  name: string;
  repos: { id: string; displayName: string; targetBranch: string; isPrimary: boolean }[];
  bots: { id: VisibleBotId; name: VisibleBotName; roleTag: BotRoleTag; isPrimary: boolean }[];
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

export type BotItemReplyStateDTO = {
  status: "idle" | "delivering" | "queued_offline" | "delivered" | "failed";
  commandId: string | null;
  error: string | null;
  updatedAt: string | null;
  via?: "chat" | "mail" | null;
};

export type SessionBotItemDTO = {
  uid: string;
  number: number | null;
  title: string;
  description: string | null;
  doneMeans: string | null;
  status: string;
  statusKey: string;
  version: number;
  waitNote: string | null;
  closeNote: string | null;
  decision: DecisionSet | null;
  replyState: BotItemReplyStateDTO | null;
  prs: { number: number | null; url: string | null; state: string | null; title: string | null }[];
  updatedAt: string;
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
  questionText?: string | null;
  decisions?: OrcaBotItemDecision[];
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
  hasWakeWebhook?: boolean;
  wakeWebhookMasked?: string | null;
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
export type SafeRemoteDTO = {
  name: string;
  provider: OrcaRemote["provider"];
  hostLabel?: string | null;
  /** 仅管理端 DTO 保留；成员投影必须省略。 */
  url?: string;
  webUrl?: string | null;
};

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
  remotes: SafeRemoteDTO[];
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
  id: VisibleBotId;
  /** 仅管理端 DTO 保留；成员投影必须省略。 */
  botKey?: string;
  hostId: string;
  hostName: string;
  hostOnline: boolean;
  /** 仅管理端 DTO 保留；成员投影必须省略。 */
  orcaBotId?: string;
  name: VisibleBotName;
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
  /** 会话所在节点 / 主机只对该节点的接入人给出；其余查看者（项目成员、Bot 被授权人、非所有者超管）为 null */
  hostId: string | null;
  hostName: string | null;
  botId: VisibleBotId | null;
  botName: VisibleBotName | null;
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
  hasGap?: boolean;
  breadcrumb?: { type: string; label: string; href: string | null }[];
  canReply?: boolean;
  hostOnline?: boolean;
  pendingCommand?: { id: string; status: string; statusText?: string | null; createdAt: string } | null;
  outbox?: { id: string; text: string; status: "queued" | "running" | "delivered" | "failed"; error: string | null; createdAt: string }[];
  items?: SessionBotItemDTO[];
  linkedTasks?: {
    id: string;
    code: string;
    title: string;
    status: string;
    priority: string;
    projectId: string | null;
    projectCode: string | null;
    projectName: string | null;
    href: string;
    linkId: string | null;
    source: string;
    canUnlink: boolean;
  }[];
  project?: {
    orcaProjectId: string;
    displayName: string;
    boundProjects: { projectId: string; code: string | null; name: string; restricted: boolean }[];
  } | null;
  taskRefs?: { code: string; taskId: string; title: string; status: string; projectId: string | null; href: string }[];
};

export type ProjectBindingItemDTO = {
  id: string;
  isPrimary: boolean;
  orcaProjectRefId?: string | null;
  targetBranch: string | null;
  enableQaReview: boolean;
  triggerStatus: string | null;
  defaultExecutionMode: OrcaExecutionMode;
  autoPostMergeBotId: VisibleBotId | null;
  syncDualRemotes: boolean;
  hasWakeWebhook?: boolean;
  wakeWebhookMasked?: string | null;
  repo: SafeRepoDTO & { localPath?: string | null };
};

export type ProjectBotItemDTO = {
  id: string;
  isPrimary: boolean;
  allowProjectIm: boolean;
  bot: SafeBotDTO;
};

export type ProjectOrcaLogicalProjectDTO = {
  orcaProjectId: string;
  displayName: string;
  category: "cross_git" | "single_git" | "local_git" | "folder";
  remote: { primary: { provider: string; label: string } | null; mirrors: { provider: string; label: string }[]; fork: { forkOf: string; pushTo: string } | null; summary: string };
  checkouts: { setupId: string; instanceName: string; instanceOnline: boolean; ready: boolean; notReadyReason: string | null; currentBranch: string | null; headShort: string | null; compare: { relation: string; count: number | null } | null; dirtyCount: number; unpushedCount: number; localPath?: string | null; remotes?: { name: string }[] }[];
  worktrees: { workspaceKey: string; name: string; branch: string | null; headShort: string | null; isMain: boolean; parentWorkspaceKey: string | null; status: string; localOnly: boolean; lastActivityAt?: string | null; agents: { agent: string | null; state: string | null; tool: string | null; lastSaid: string | null }[] }[];
  policy: { bindingId: string; defaultHostSetupId: string | null; hostPolicy: string | null; pushRemoteName: string | null; targetBranch: string | null; defaultWorkMode: string | null; leadBotId: VisibleBotId | null; enableQaReview: boolean; qaAgent: string | null; qaModel: string | null; autoPostMergeBotId: VisibleBotId | null } | null;
};

export type ProjectOrcaSummaryDTO = {
  enabled: boolean;
  showTab: boolean;
  canManage: boolean;
  isAdmin: boolean;
  /** 每条绑定一项的已连接清单：优先逻辑项目名，退回仓库名（已脱敏） */
  connected: { orcaProjectId: string | null; name: string }[];
  logicalProjects?: ProjectOrcaLogicalProjectDTO[];
  bindings: ProjectBindingItemDTO[];
  bots: ProjectBotItemDTO[];
  sharedSessions: SessionSummaryDTO[];
  availableBots?: { id: VisibleBotId; name: VisibleBotName; hostName: string; roleTag: BotRoleTag; specialty: string | null; agent: string | null }[];
  /** 仅当 canManage && isAdmin：可绑定的 v3 逻辑项目清单（无路径） */
  availableLogicalProjects?: { id: string; displayName: string; remoteSummary: string | null; setups: { id: string; instanceName: string; ready: boolean }[] }[];
};

export type MemberBoundProjectCardDTO = {
  projectId: string;
  code: string;
  name: string;
  icon: string;
  color: string;
  status: string;
  repos: { id: string; displayName: string; hostName: string; hostOnline: boolean; currentBranch: string | null; hostLabel: string | null; isPrimary: boolean }[];
  bots: { id: VisibleBotId; name: VisibleBotName; roleTag: BotRoleTag; isPrimary: boolean; specialty: string | null }[];
  sharedSessionCount: number;
  lastSyncedAt: string | null;
  /** v3 逻辑项目视角摘要（零路径）：每条绑定一个逻辑项目 */
  logical?: { displayName: string; remoteSummary: string | null; branch: string | null; hosts: { instanceName: string; online: boolean; ready: boolean }[] }[];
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

export function normalizeExecutionMode(raw: string | null | undefined): OrcaExecutionMode {
  return raw === "DIRECT_DEVELOP" ? "DIRECT_DEVELOP" : "PLAN_FIRST";
}

export function normalizeTriggerStatus(raw: string | null | undefined): OrcaTriggerStatus {
  return raw === "ON_TODO" ? "ON_TODO" : "MANUAL";
}

export function normalizeRunStatus(raw: string | null | undefined): OrcaRunStatus {
  return (ORCA_RUN_STATUSES as readonly string[]).includes(raw ?? "") ? (raw as OrcaRunStatus) : "DRAFT";
}

export function normalizeMergeStrategy(raw: string | null | undefined): OrcaMergeStrategy {
  if (raw === "merge" || raw === "rebase") return raw;
  return "squash";
}

export function parsePlanQuestionsJson(raw: string | null | undefined): OrcaPlanQuestion[] {
  const v = safeJsonParse(raw);
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof x.question === "string")
    .slice(0, 20)
    .map((x, idx) => ({
      id: typeof x.id === "string" && x.id.trim() ? x.id.trim().slice(0, 64) : `q_${idx + 1}`,
      question: redactSecrets(String(x.question)).slice(0, 1000),
      multi: x.multi === true,
      options: Array.isArray(x.options)
        ? x.options
            .filter((o): o is Record<string, unknown> => !!o && typeof o === "object" && typeof o.label === "string")
            .slice(0, 12)
            .map((o) => ({
              label: redactSecrets(String(o.label)).slice(0, 240),
              detail: typeof o.detail === "string" ? redactSecrets(o.detail).slice(0, 600) : null,
              recommended: o.recommended === true,
            }))
        : [],
    }));
}

export function parsePlanAnswersJson(raw: string | null | undefined): OrcaPlanAnswersRecord | null {
  const v = safeJsonParse(raw);
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const obj = v as Record<string, unknown>;
  const answers = Array.isArray(obj.answers)
    ? obj.answers
        .filter((a): a is Record<string, unknown> => !!a && typeof a === "object" && typeof a.questionId === "string")
        .map((a) => ({
          questionId: String(a.questionId),
          selected: Array.isArray(a.selected) ? a.selected.filter((s): s is string => typeof s === "string").map((s) => redactSecrets(s)) : [],
          note: typeof a.note === "string" ? redactSecrets(a.note) : null,
        }))
    : [];
  return {
    answers,
    extraFeedback: typeof obj.extraFeedback === "string" ? redactSecrets(obj.extraFeedback) : null,
    submittedById: typeof obj.submittedById === "string" ? obj.submittedById : null,
    submittedByName: typeof obj.submittedByName === "string" ? obj.submittedByName : null,
    submittedAt: typeof obj.submittedAt === "string" ? obj.submittedAt : null,
  };
}

export function safeJsonObject(raw: string | null | undefined): Record<string, unknown> | null {
  const v = safeJsonParse(raw);
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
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
  const out: OrcaHostAgent[] = [];
  for (const x of v.filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && isSafeBotModelAgent(x.id))) {
    const namePresent = typeof x.name === "string" && x.name.trim().length > 0;
    if (namePresent && !isSafeBotCatalogLabel(x.name)) continue;
    const models = [];
    for (const m of (Array.isArray(x.models) ? x.models : []).filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && isSafeBotModelId(m.id))) {
      const labelPresent = typeof m.label === "string" && m.label.trim().length > 0;
      if (labelPresent && !isSafeBotCatalogLabel(m.label)) continue;
      models.push({
        id: String(m.id),
        label: labelPresent ? String(m.label).trim() : String(m.id),
        efforts: Array.isArray(m.efforts) ? m.efforts.filter((e): e is string => typeof e === "string" && isSafeBotModelEffort(e)) : undefined,
      });
    }
    out.push({
      id: String(x.id),
      name: namePresent ? String(x.name).trim() : null,
      isDefault: x.isDefault === true,
      models,
    });
  }
  return out;
}

export function parseBotItemsJson(raw: string | null | undefined): OrcaBotItem[] {
  const v = safeJsonParse(raw);
  if (!Array.isArray(v)) return [];
  return v
    .filter((x): x is Record<string, unknown> => !!x && typeof x === "object" && typeof x.title === "string")
    .map((x) => {
      const normalized =
        x.question !== undefined || Array.isArray(x.decisions)
          ? normalizeDecision(x.question ?? { text: x.questionText, decisions: x.decisions })
          : null;
      const flatDecisions = normalized
        ? normalized.questions.flatMap((q) =>
            q.options.map((o) => ({ label: o.label, description: o.detail, recommended: o.recommended })),
          )
        : [];
      return {
        uid: typeof x.uid === "string" ? x.uid : "",
        number: typeof x.number === "number" ? x.number : null,
        title: String(x.title),
        status: typeof x.status === "string" ? x.status : "in_progress",
        gist: typeof x.gist === "string" ? x.gist : null,
        ...(typeof x.questionText === "string" ? { questionText: x.questionText } : {}),
        ...(flatDecisions.length ? { decisions: flatDecisions } : {}),
        updatedAt: typeof x.updatedAt === "string" ? x.updatedAt : null,
      };
    });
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

export function remoteHostLabel(remote: OrcaRemote): string | null {
  const raw = remote.url?.trim() ?? "";
  if (!raw) return null;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) {
    return urlHostnameBounded(raw) || null;
  }
  const scp = /^(?:[^@\s]+@)?([^:\/\s]+):/.exec(raw);
  return scp?.[1] ?? null;
}

/** 成员安全仓库投影基线：严格不包含 localPath（owner 的补回发生在服务层） */
export function projectRepoForMember(r: RawRepoRecord): SafeRepoDTO {
  const safeRemotes = parseRemotesJson(r.remotesJson).map((remote) => ({ name: remote.name, provider: remote.provider, // 成员投影只给平台标识（GitHub / 内网 Git），绝不输出内网主机名 / IP
    hostLabel: memberRemoteHostLabel(remoteHostLabel(remote)) }));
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
    remotes: safeRemotes,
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

/** 面向普通项目成员投影专职 Bot：严格不包含 activeItemsJson 与 chatCount；调用方先按 viewer 可见集合过滤，visible 即该集合 */
export function projectBotForMember(b: RawBotRecord, visible: { botIds: VisibleBotIds } | VisibleBotIds): SafeBotDTO {
  return {
    id: visibleBotId(visible, b.id)!,
    hostId: b.hostId,
    hostName: b.host.name,
    hostOnline: b.host.online,
    name: visibleBotName(visible, b.id, b.name)!,
    agent: b.agent,
    specialty: b.specialty,
    paused: b.paused,
    roleTag: normalizeBotRoleTag(b.roleTag),
    lastSyncedAt: b.lastSyncedAt.toISOString(),
  };
}

/** 会话共享/绑定对话框用的 OA 项目选项。 */
export type ProjectOption = { id: string; code: string; name: string };

/** 项目页「已连接 Orca」页签 / 状态行的纯展示推导（前后端、测试共用） */
export function resolveProjectOrcaTab(summary: Pick<ProjectOrcaSummaryDTO, "showTab" | "connected"> | null | undefined): { showTab: boolean; chipLabel: string | null } {
  if (!summary?.showTab || summary.connected.length === 0) return { showTab: summary?.showTab === true, chipLabel: null };
  const first = summary.connected[0].name;
  const extra = summary.connected.length - 1;
  return { showTab: true, chipLabel: extra > 0 ? `${first} 等 ${extra + 1} 个` : first };
}
