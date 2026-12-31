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
   * mcp = Hermes 经 MCP 回调（本人会话态），api = 本人登录态调用的 REST API（见 @/app/api/workflow/_lib/rest），schedule = 定时巡检（无人值守：写动作一律只生成待拍板卡片），
   * workflow = 工作流的节点（见 workflowRun；定时 / 事件触发时只有标了 unattendedL1 的 L1 可以自动执行，见 ../actions/unattended）
   */
  source?: "im" | "studio" | "schedule" | "mcp" | "workflow" | "api";
  /** REST API 的幂等键：草稿用由它算出的主键，重复提交时网关返回原来的结果；requestHash 用来认出同一个键带了不同的内容 */
  idempotency?: { draftId: string; requestHash: string };
  /** 工作流执行中：来源运行。试运行没有版本，versionId 为 null */
  workflowRun?: { runId: string; nodeRunId: string; workflowId: string; versionId: string | null; name: string; trigger: "manual" | "schedule" | "event" };
  /** 发起调用的 AI Agent（写入动作草稿，便于审计） */
  agentId?: string | null;
  /** 本轮 Agent 启用的工具（executeToolCall 设置）：复合计划只能编排其中已启用的动作 */
  enabledTools?: readonly string[];
};

/** 工具层的预期错误（无权限、参数不合法等）：原因返回给模型，不记错误日志 */
export class ToolDenied extends Error {
  constructor(
    message: string,
    /** 给程序看的错误码与逐条问题（已遮蔽）；reason 是不带错误码的原因。没有时只有 message */
    readonly detail: { code: string; reason?: string; issues?: readonly { nodeId?: string; edgeId?: string; field?: string; message: string }[] } | null = null,
  ) {
    super(message);
  }
}

type WorkflowRunInfo = NonNullable<AiToolContext["workflowRun"]>;

/** 运行信息齐全。试运行没有版本，versionId 另行判断 */
export function hasWorkflowRun(run: AiToolContext["workflowRun"]): run is WorkflowRunInfo {
  return !!run && !!run.runId && !!run.nodeRunId && !!run.workflowId && !!run.trigger;
}

/**
 * 无人值守上下文（定时巡检、非手动触发的工作流等后台任务；工作流的运行信息不全时也算）：写动作只生成待拍板卡片，个人信任策略也不生效。
 * 唯一的例外是定时 / 事件触发的工作流自动执行部分 L1，条件见 ../actions/unattended
 */
export function isUnattendedContext(ctx: Pick<AiToolContext, "source" | "proactiveRun" | "workflowRun">): boolean {
  return ctx.source === "schedule" || !!ctx.proactiveRun || (ctx.source === "workflow" && !(hasWorkflowRun(ctx.workflowRun) && ctx.workflowRun.trigger === "manual"));
}

/** 写动作的回执与待确认卡有地方送：在聊天里，或在工作流里（送到收件箱），或经 REST API（列在 AI 协作中心）。通道本身见 ../actions/receipt-sink */
export function hasReceiptChannel(ctx: Pick<AiToolContext, "chat" | "source" | "proactiveRun">): boolean {
  return !!ctx.chat || ((ctx.source === "workflow" || ctx.source === "api") && !ctx.proactiveRun);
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
