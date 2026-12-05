/**
 * 工具执行身份：始终是「当前提问的真人用户」，不是机器人账号或 Agent 创建者。
 */
import type { DbClient } from "@/lib/db";
import type { ModuleKey } from "@/lib/permissions";
import { loadUserAccess } from "@/lib/auth/access";
import type { DataScopeMap } from "@/lib/auth/data-scope";
import { getDisabledApps } from "@/lib/apps-store";

export type AiToolUser = {
  id: string;
  name: string;
  permissions: string[];
  dataScopes: DataScopeMap;
  departmentId: string | null;
  superAdmin: boolean;
};

/** 聊天中触发工具的位置：写操作工具把待确认卡片发到这里 */
export type AiToolChat = {
  conversationId: string;
  botUserId: string;
  replyToId: string | null;
  threadRootId: string | null;
};

export type AiToolContext = {
  client: DbClient;
  user: AiToolUser;
  disabledApps: Set<ModuleKey>;
  now?: Date;
  chat?: AiToolChat;
  /** 定时任务执行中：来源任务（名称用于待拍板卡上的来源说明）与本次已创建的跟进提醒数 */
  proactiveRun?: { taskId: string; created: number; name?: string };
  /**
   * 调用来源（写入动作草稿 / 计划的 source）：im = IM 对话中的内置助手，studio = AI Studio 侧栏中的内置助手，
   * mcp = Hermes 经 MCP 回调（本人会话态），schedule = 定时巡检（无人值守：写动作一律只生成待拍板卡片）
   */
  source?: "im" | "studio" | "schedule" | "mcp";
  /** 发起调用的 AI Agent（写入动作草稿，便于审计） */
  agentId?: string | null;
  /** 本轮 Agent 启用的工具（executeToolCall 设置）：复合计划只能编排其中已启用的动作 */
  enabledTools?: readonly string[];
};

/** 工具层的预期错误（无权限、参数不合法等）：原因返回给模型，不记错误日志 */
export class ToolDenied extends Error {}

/** 无人值守上下文（定时巡检等后台任务）：任何写动作都只生成待拍板卡片，不直接执行，个人信任策略也不生效 */
export function isUnattendedContext(ctx: Pick<AiToolContext, "source" | "proactiveRun">): boolean {
  return ctx.source === "schedule" || !!ctx.proactiveRun;
}

/** 以真人用户身份加载工具上下文（停用账号 / 机器人返回 null） */
export async function loadToolContext(client: DbClient, userId: string): Promise<AiToolContext | null> {
  const [u, access, disabledApps] = await Promise.all([
    client.user.findUnique({ where: { id: userId }, select: { id: true, name: true, active: true, isBot: true, departmentId: true } }),
    loadUserAccess(client, userId),
    getDisabledApps(client),
  ]);
  if (!u || !u.active || u.isBot || !access) return null;
  return {
    client,
    disabledApps,
    user: {
      id: u.id,
      name: u.name,
      permissions: access.permissions,
      dataScopes: access.dataScopes,
      departmentId: u.departmentId,
      superAdmin: access.superAdmin,
    },
  };
}
