/**
 * 内置 AI Agent 的共享常量与纯函数（客户端 / 服务端共用，不依赖数据库与 next/*）。
 */

export const AI_PROVIDER_KINDS = ["HERMES", "OPENAI_COMPATIBLE"] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

export const AI_PROVIDER_SCOPES = ["SYSTEM", "PERSONAL"] as const;
export type AiProviderScope = (typeof AI_PROVIDER_SCOPES)[number];

export const AI_AGENT_VISIBILITIES = ["PRIVATE", "ALL", "ROLES"] as const;
export type AiAgentVisibility = (typeof AI_AGENT_VISIBILITIES)[number];

export const AI_PROVIDER_KIND_LABELS: Record<AiProviderKind, string> = {
  HERMES: "Hermes Agent",
  OPENAI_COMPATIBLE: "OpenAI 兼容",
};

export const AI_VISIBILITY_LABELS: Record<AiAgentVisibility, string> = {
  PRIVATE: "仅自己",
  ALL: "全员可用",
  ROLES: "指定角色",
};

/** 个人服务与私有 Agent 的名称同样只属于创建人：管理员能看审计日志，所以审计只记录类型，不记录名称 */
export function providerAuditDetail(p: { name: string; scope: string }): string {
  return p.scope === "SYSTEM" ? `${p.name}（系统）` : "个人模型服务";
}

export function agentAuditDetail(name: string, visibility: string): string {
  return visibility === "PRIVATE" ? "私有 Agent" : `${name}（${AI_VISIBILITY_LABELS[visibility as AiAgentVisibility] ?? visibility}）`;
}

export const HERMES_DEFAULT_MODEL = "hermes-agent";
export const HERMES_DEFAULT_PORT = 8642;

/** IM 中机器人类型：通讯录 / 会话头 / 选人列表的标识 */
export type BotKind = "webhook" | "hermes" | "ai";

export const BOT_KIND_BADGE: Record<BotKind, string> = {
  hermes: "Hermes",
  ai: "内置 AI",
  webhook: "Webhook",
};

export const BOT_KIND_BADGE_COLOR = { hermes: "purple", ai: "blue", webhook: "gray" } as const satisfies Record<BotKind, string>;

export const BOT_KIND_TITLE: Record<BotKind, string> = {
  hermes: "Hermes Agent",
  ai: "内置 AI 助手",
  webhook: "Webhook 机器人",
};

export function botKindOf(user: {
  isBot?: boolean | null;
  aiAgent?: { provider: { kind: string } } | null;
  webhookConnector?: unknown;
}): BotKind | null {
  if (!user.isBot) return null;
  if (user.aiAgent) return user.aiAgent.provider.kind === "HERMES" ? "hermes" : "ai";
  return "webhook";
}

/** 内置工具：只读、按当前提问人的权限与数据范围执行 */
export const AI_TOOL_DEFS = [
  { name: "get_my_workbench_summary", label: "我的工作台摘要", description: "待我审批、我的任务、今日日程、未读公告" },
  { name: "search_accessible_docs", label: "搜索可见文档", description: "按关键词搜索我有权查看的云文档" },
  { name: "read_accessible_doc", label: "读取可见文档", description: "读取我有权查看的某篇文档正文" },
  { name: "query_accessible_approvals", label: "查询可见审批", description: "按数据范围查询审批单" },
  { name: "query_accessible_crm", label: "查询可见客户 / 商机", description: "按 CRM 数据范围查询客户、商机与跟进" },
  { name: "query_accessible_projects", label: "查询可见项目", description: "按项目可见范围查询项目" },
] as const;

export type AiToolName = (typeof AI_TOOL_DEFS)[number]["name"];
export const AI_TOOL_NAMES: AiToolName[] = AI_TOOL_DEFS.map((t) => t.name);

export function aiToolLabel(name: string): string {
  return AI_TOOL_DEFS.find((t) => t.name === name)?.label ?? name;
}

export function parseStringArray(json: string | null | undefined): string[] {
  try {
    const v = JSON.parse(json ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** 模型列表输入（换行 / 逗号分隔）规范化：去空白、去重、限长 */
export function normalizeModelList(list: readonly string[]): string[] {
  const out: string[] = [];
  for (const raw of list) {
    for (const part of raw.split(/[\n,]/)) {
      const m = part.trim();
      if (m && m.length <= 200 && !out.includes(m)) out.push(m);
    }
  }
  return out.slice(0, 200);
}
