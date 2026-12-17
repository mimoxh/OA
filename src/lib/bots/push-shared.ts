/**
 * AI 机器人主动推送的共享常量与视图类型（客户端安全）：内置助手的主动消息与 Hermes 的 MCP 推送共用。
 * 只属于一条渠道的内容在 ai/agent-proactive-shared.ts（定时任务、个人提醒）与 ai/hermes-push-shared.ts（MCP 工具、发言助手）。
 */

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

/** 目标的身份：dm 的 refId 是接收人 userId，group 的 refId 是群聊 conversationId */
export type PushTargetRef = { kind: PushTargetKind; refId: string };

export type PushTargetView = PushTargetRef & {
  targetId: string;
  /** 「私聊：张三」/「群聊：资讯群」 */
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

export type PushUserOption = { id: string; name: string; isSelf: boolean };
export type PushGroupOption = { id: string; name: string; memberCount: number };

/** 「主动消息」设置里两条渠道都有的部分：总开关、限流、白名单与可选目标 */
export type PushSettingsView = {
  enabled: boolean;
  ratePerMinute: number;
  ratePerHour: number;
  targets: PushTargetView[];
  userOptions: PushUserOption[];
  groupOptions: PushGroupOption[];
  /** 私聊只能发给本人：私有助手 / 个人 Hermes 连接 */
  selfOnlyDm: boolean;
  updatedAt: string | null;
};

export function pushTargetKey(t: PushTargetRef): string {
  return `${t.kind}:${t.refId}`;
}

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
