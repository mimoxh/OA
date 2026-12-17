/**
 * Hermes 主动推送（MCP list_push_targets / send_message）专有的常量与视图类型（客户端 / 服务端共用，不依赖数据库）。
 * 与内置助手主动消息共用的部分在 bots/push-shared.ts。
 */
import type { PushSettingsView } from "@/lib/bots/push-shared";

export const PUSH_TOOL_NAMES = ["list_push_targets", "send_message"] as const;
export type PushToolName = (typeof PUSH_TOOL_NAMES)[number];

export function isPushToolName(name: string): name is PushToolName {
  return (PUSH_TOOL_NAMES as readonly string[]).includes(name);
}

export type PushAgentOption = { id: string; botUserId: string; name: string; avatarColor: string; visibility: string; enabled: boolean };

/** selfOnlyDm：个人连接只能推送给创建者本人 / 创建者所在的群 */
export type PushConfigView = PushSettingsView & {
  profileId: string;
  profileName: string;
  connectionName: string;
  scope: "SYSTEM" | "PERSONAL";
  connectionEnabled: boolean;
  profileEnabled: boolean;
  mcpConfigured: boolean;
  mcpEnabled: boolean;
  pushAgentId: string | null;
  agentOptions: PushAgentOption[];
};

export type PushSummary = {
  enabled: boolean;
  agentName: string | null;
  targetCount: number;
  defaultLabel: string | null;
};

/** 给 Hermes 的简短测试指令示例（设置页展示） */
export const PUSH_HERMES_EXAMPLE = "调用 mcp_oa_list_push_targets 看看能推送到哪里，然后用 mcp_oa_send_message 给默认目标发一条带标题「测试推送」的 Markdown 消息，dedupKey 用 test-001。";
