/**
 * Hermes 主动推送（MCP list_push_targets / send_message）的共享常量与视图类型（客户端 / 服务端共用，不依赖数据库）。
 */

export const PUSH_TOOL_NAMES = ["list_push_targets", "send_message"] as const;
export type PushToolName = (typeof PUSH_TOOL_NAMES)[number];

export function isPushToolName(name: string): name is PushToolName {
  return (PUSH_TOOL_NAMES as readonly string[]).includes(name);
}

export const PUSH_DEFAULT_RATE_PER_MINUTE = 20;
export const PUSH_DEFAULT_RATE_PER_HOUR = 120;
export const PUSH_MAX_RATE_PER_MINUTE = 60;
export const PUSH_MAX_RATE_PER_HOUR = 1000;
export const PUSH_MAX_TARGETS = 20;
export const PUSH_CONTENT_MAX = 20_000;
export const PUSH_TITLE_MAX = 200;
export const PUSH_DEDUP_KEY_MAX = 200;
export const PUSH_DEDUP_WINDOW_MS = 24 * 60 * 60_000;

export type PushTargetKind = "dm" | "group";

/** 数据库里的 kind（DM | GROUP）与对外的 kind（dm | group） */
export const PUSH_KIND_DB: Record<PushTargetKind, "DM" | "GROUP"> = { dm: "DM", group: "GROUP" };

export type PushTargetView = {
  targetId: string;
  kind: PushTargetKind;
  /** DM：接收人 userId；group：群聊 conversationId */
  refId: string;
  /** 对 Hermes 的展示名：「私聊：张三」/「群聊：资讯群」 */
  label: string;
  /** 用户名或群名 */
  name: string;
  /** 私聊接收人就是当前查看者 */
  isSelf: boolean;
  conversationId: string | null;
  isDefault: boolean;
  /** 当前无法投递的原因（用户已停用、群聊不存在等）；null 表示可投递 */
  problem: string | null;
  /** 不影响投递的提示（如首次推送时自动建私聊 / 拉助手入群） */
  note: string | null;
};

export type PushAgentOption = { id: string; botUserId: string; name: string; avatarColor: string; visibility: string; enabled: boolean };
export type PushUserOption = { id: string; name: string; isSelf: boolean };
export type PushGroupOption = { id: string; name: string; memberCount: number };

export type PushConfigView = {
  profileId: string;
  profileName: string;
  connectionName: string;
  scope: "SYSTEM" | "PERSONAL";
  connectionEnabled: boolean;
  profileEnabled: boolean;
  mcpConfigured: boolean;
  mcpEnabled: boolean;
  enabled: boolean;
  pushAgentId: string | null;
  ratePerMinute: number;
  ratePerHour: number;
  targets: PushTargetView[];
  agentOptions: PushAgentOption[];
  userOptions: PushUserOption[];
  groupOptions: PushGroupOption[];
  /** 个人连接只能推送给创建者本人 / 创建者所在的群 */
  selfOnlyDm: boolean;
  updatedAt: string | null;
};

export type PushSummary = {
  enabled: boolean;
  agentName: string | null;
  targetCount: number;
  defaultLabel: string | null;
};

export function pushKindLabel(kind: PushTargetKind): string {
  return kind === "dm" ? "私聊" : "群聊";
}

/** 设置页展示用的目标名：本人的私聊显示为「与我的私聊」 */
export function pushTargetDisplay(t: Pick<PushTargetView, "kind" | "name" | "isSelf">): string {
  if (t.kind === "dm") return t.isSelf ? "与我的私聊" : `与 ${t.name} 的私聊`;
  return t.name;
}

/** 推送正文：带标题时以 Markdown 三级标题拼在正文前 */
export function composePushText(content: string, title?: string | null): string {
  const body = content.replace(/\r\n?/g, "\n").trim();
  const t = (title ?? "").replace(/\s+/g, " ").trim();
  return t ? `### ${t}\n\n${body}` : body;
}

/** 给 Hermes 的简短测试指令示例（设置页展示） */
export const PUSH_HERMES_EXAMPLE = "调用 mcp_oa_list_push_targets 看看能推送到哪里，然后用 mcp_oa_send_message 给默认目标发一条带标题「测试推送」的 Markdown 消息，dedupKey 用 test-001。";
