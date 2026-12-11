/**
 * 内置 AI Agent 的共享常量与纯函数（客户端 / 服务端共用，不依赖数据库与 next/*）。
 */
import { AI_ACTION_DEFS, AI_ACTION_NAMES, aiActionMeta, type AiActionName } from "./actions/catalog";

export const AI_PROVIDER_KINDS = ["HERMES", "OPENAI_COMPATIBLE", "ANTHROPIC", "GEMINI"] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

/** 「模型服务」页里的服务类型：Hermes 作为「连接 + profile」单独管理，不再和模型服务混在一起 */
export const AI_MODEL_PROVIDER_KINDS = ["OPENAI_COMPATIBLE", "ANTHROPIC", "GEMINI"] as const;
export type AiModelProviderKind = (typeof AI_MODEL_PROVIDER_KINDS)[number];

export const AI_PROVIDER_SCOPES = ["SYSTEM", "PERSONAL"] as const;
export type AiProviderScope = (typeof AI_PROVIDER_SCOPES)[number];

export const AI_AGENT_VISIBILITIES = ["PRIVATE", "ALL", "ROLES"] as const;
export type AiAgentVisibility = (typeof AI_AGENT_VISIBILITIES)[number];

export const AI_PROVIDER_KIND_LABELS: Record<AiProviderKind, string> = {
  HERMES: "Hermes 连接",
  OPENAI_COMPATIBLE: "OpenAI 兼容",
  ANTHROPIC: "Anthropic（Claude）",
  GEMINI: "Google Gemini",
};

/** 各协议的默认服务根地址（不含版本路径） */
export const AI_PROVIDER_DEFAULT_BASE_URL: Record<AiModelProviderKind, string> = {
  OPENAI_COMPATIBLE: "https://api.openai.com/v1",
  ANTHROPIC: "https://api.anthropic.com",
  GEMINI: "https://generativelanguage.googleapis.com",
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

/**
 * 助手的模型归属（服务端拦截与 /settings/ai 引导共用文案）：系统级模型服务 / Hermes 连接只有 AI 管理员（settings:ai）
 * 能用来创建或换绑助手；普通成员只能用本人的个人模型服务。与管理员开放的公共助手对话不受影响。
 */
export const AI_PERSONAL_AGENT_PROVIDER_HINT = "个人创建助手需使用你自己的 AI 模型服务；系统级公共助手由管理员统一创建";
export const AI_SYSTEM_PROVIDER_ADMIN_ONLY = "仅管理员可使用系统级模型创建助手，请先添加并使用你自己的个人 AI 模型服务";
export const AI_LEGACY_SYSTEM_AGENT_HINT = "该助手原绑定的系统级模型仅限管理员使用，请切换为你自己的个人模型服务后再保存";
export const AI_LEGACY_SYSTEM_AGENT_ENABLE_HINT = "该助手原绑定的系统级模型仅限管理员使用，请先编辑并切换为你自己的个人模型服务后再启用";

export const HERMES_DEFAULT_MODEL = "hermes-agent";
export const HERMES_DEFAULT_PORT = 8642;

/** IM 中机器人类型：通讯录 / 会话头 / 选人列表的标识 */
export type BotKind = "webhook" | "hermes" | "ai" | "orca";

export const BOT_KIND_BADGE: Record<BotKind, string> = {
  hermes: "Hermes",
  ai: "内置 AI",
  webhook: "Webhook",
  orca: "Orca",
};

export const BOT_KIND_BADGE_COLOR = { hermes: "purple", ai: "blue", webhook: "gray", orca: "green" } as const satisfies Record<BotKind, string>;

export const BOT_KIND_TITLE: Record<BotKind, string> = {
  hermes: "Hermes Agent",
  ai: "内置 AI 助手",
  webhook: "Webhook 机器人",
  orca: "Orca Bot",
};

export function botKindOf(user: {
  isBot?: boolean | null;
  aiAgent?: { provider: { kind: string } } | null;
  webhookConnector?: unknown;
  orcaVirtualBot?: unknown;
}): BotKind | null {
  if (!user.isBot) return null;
  if (user.orcaVirtualBot) return "orca";
  if (user.aiAgent) return user.aiAgent.provider.kind === "HERMES" ? "hermes" : "ai";
  return "webhook";
}

/**
 * 内置工具：按当前提问人的权限与数据范围执行。
 * read 只读；write 只生成「待确认卡片」，提问人本人在卡片上确认后才以其身份落库。
 */
export const AI_TOOL_DEFS = [
  { name: "get_my_workbench_summary", label: "我的工作台摘要", emoji: "📋", access: "read", description: "待我审批、我的任务、今日日程、未读公告" },
  { name: "search_accessible_docs", label: "搜索可见文档", emoji: "🔍", access: "read", description: "按关键词或语义搜索我有权查看的云文档" },
  { name: "read_accessible_doc", label: "读取可见文档", emoji: "📖", access: "read", description: "读取我有权查看的某篇文档正文" },
  { name: "query_accessible_approvals", label: "查询可见审批", emoji: "📝", access: "read", description: "按数据范围查询审批单" },
  { name: "query_accessible_crm", label: "查询可见客户 / 商机", emoji: "👥", access: "read", description: "按 CRM 数据范围查询客户、商机与跟进" },
  { name: "query_accessible_projects", label: "查询可见项目", emoji: "📁", access: "read", description: "按项目可见范围查询项目" },
  { name: "draft_cloud_doc", label: "起草云文档", emoji: "📄", access: "write", description: "生成文档草稿卡片，确认后创建云文档" },
  { name: "draft_todo_task", label: "生成待办任务", emoji: "✅", access: "write", description: "生成任务草稿卡片，确认后在项目中创建任务" },
  { name: "draft_approval", label: "预填审批草稿", emoji: "📮", access: "write", description: "生成审批草稿卡片，确认后保存为预填好的审批申请" },
  { name: "draft_calendar_event", label: "新建日程", emoji: "📅", access: "write", description: "生成日程卡片（时间、地点、参与人），确认后创建日程并邀请参与人" },
  { name: "draft_crm_followup", label: "记录客户跟进", emoji: "🤝", access: "write", description: "生成 CRM 跟进记录卡片（客户 / 商机、方式、内容、下次跟进），确认后写入" },
  { name: "send_im_message", label: "主动发送消息", emoji: "📨", access: "write", description: "以助手身份发到白名单内的私聊 / 群聊；不在白名单时生成待确认的发送卡片" },
  { name: "schedule_im_reminder", label: "设置定时任务", emoji: "⏰", access: "write", description: "创建一次性 / 每天 / 每周 / 间隔的定时提醒或到点生成内容的智能任务，到点由助手发送（默认发到与提问人的私聊）" },
  { name: "list_im_reminders", label: "查看定时任务", emoji: "🗓️", access: "read", description: "列出提问人在该助手下可见的定时任务（id、名称、规则、目标、启停、下次时间、上次结果）" },
  { name: "update_im_reminder", label: "修改定时任务", emoji: "✏️", access: "write", description: "修改定时任务的时间、内容、名称，或暂停 / 恢复" },
  { name: "delete_im_reminder", label: "删除定时任务", emoji: "🗑️", access: "write", description: "删除一个定时任务" },
  { name: "schedule_followup_reminder", label: "创建跟进提醒", emoji: "🔁", access: "write", description: "定时任务执行中按需创建一条一次性跟进提醒（至少 5 分钟后）" },
] as const;

export type AiToolName = (typeof AI_TOOL_DEFS)[number]["name"];
export const AI_TOOL_NAMES: AiToolName[] = AI_TOOL_DEFS.map((t) => t.name);

/** Agent 可勾选的全部能力：内置旧工具 + Unified Action Gateway 动作（见 ./actions/catalog） */
export type AiCapabilityName = AiToolName | AiActionName;
export const AI_CAPABILITY_NAMES: AiCapabilityName[] = [...AI_TOOL_NAMES, ...AI_ACTION_NAMES];

export function isAiCapabilityName(name: string): name is AiCapabilityName {
  return (AI_CAPABILITY_NAMES as string[]).includes(name);
}

/**
 * 内置助手（非 Hermes）始终提供、不受 Agent「内置工具」勾选影响的主动发消息 / 定时任务工具；
 * 不通过 MCP 暴露给 Hermes（Hermes 主动推送走 list_push_targets / send_message）。
 * 能否执行仍按提问人的 ai:use、助手可见性、白名单与上限逐次校验。
 */
export const AI_CHAT_BUILTIN_TOOLS: readonly AiToolName[] = [
  "send_im_message",
  "schedule_im_reminder",
  "list_im_reminders",
  "update_im_reminder",
  "delete_im_reminder",
];

export const AI_BUILTIN_ONLY_TOOLS: readonly AiToolName[] = [
  ...AI_CHAT_BUILTIN_TOOLS,
  "schedule_followup_reminder",
];

export function isBuiltinOnlyTool(name: string): boolean {
  return (AI_BUILTIN_ONLY_TOOLS as readonly string[]).includes(name);
}

/** 新建 Agent（含一键同步 / 一键开聊自动创建的默认助手）默认开启的只读查询能力：工作台摘要 + 各业务域 L0 动作 */
export const AI_DEFAULT_AGENT_TOOLS: AiCapabilityName[] = ["get_my_workbench_summary", ...AI_ACTION_DEFS.filter((d) => d.access === "read").map((d) => d.name)];

/**
 * 全模块标准工具集（新建助手默认勾选、设置页「一键全选推荐工具」）：工作台摘要 + 全部 Unified Action Gateway 业务动作。
 * 写动作始终按 L1 / L2 / L3 治理（L3 永远需要本人二次强确认），且只在提问人本人的权限与数据范围内执行。
 */
export const AI_STANDARD_AGENT_TOOLS: AiCapabilityName[] = ["get_my_workbench_summary", ...AI_ACTION_NAMES];

/** 存量助手尚未启用的标准业务工具（设置页「同步新增业务工具」一键补齐） */
export function missingStandardTools(enabled: readonly string[]): AiCapabilityName[] {
  return AI_STANDARD_AGENT_TOOLS.filter((n) => !enabled.includes(n));
}

/** 对话中实际可用的工具：内置助手在勾选的业务工具之外始终带上主动发消息 / 定时任务工具（不含仅调度期可用的跟进工具） */
export function chatToolNames(enabled: readonly string[], hermes: boolean): string[] {
  const picked = enabled.filter((n) => !isBuiltinOnlyTool(n));
  return hermes ? picked : [...picked, ...AI_CHAT_BUILTIN_TOOLS];
}

export function isAiWriteTool(name: string): boolean {
  return AI_TOOL_DEFS.some((t) => t.name === name && t.access === "write") || aiActionMeta(name)?.access === "write";
}

// ── 写操作待确认卡片 ──

export const AI_DRAFT_KINDS = ["create_doc", "create_task", "approval_draft", "create_event", "crm_followup", "send_message", "create_reminder"] as const;
export type AiDraftKind = (typeof AI_DRAFT_KINDS)[number];

export const AI_DRAFT_KIND_LABELS: Record<AiDraftKind, string> = {
  create_doc: "起草云文档",
  create_task: "生成待办任务",
  approval_draft: "预填审批草稿",
  create_event: "新建日程",
  crm_followup: "记录客户跟进",
  send_message: "发送消息",
  create_reminder: "创建定时任务",
};

export const AI_DRAFT_STATUSES = ["PENDING", "CONFIRMED", "CANCELLED", "FAILED", "UNDONE"] as const;
export type AiDraftStatus = (typeof AI_DRAFT_STATUSES)[number];

export const AI_DRAFT_STATUS_META: Record<AiDraftStatus, { label: string; color: "blue" | "green" | "gray" | "red" }> = {
  PENDING: { label: "待确认", color: "blue" },
  CONFIRMED: { label: "已确认", color: "green" },
  CANCELLED: { label: "已取消", color: "gray" },
  FAILED: { label: "失败", color: "red" },
  UNDONE: { label: "已撤销", color: "gray" },
};

/** 确认 / 取消只在这两个状态下可用：失败后（如补齐权限）可以再次确认 */
export function isDraftActionable(status: string): boolean {
  return status === "PENDING" || status === "FAILED";
}

// ── 编辑器内联 AI ──

export const INLINE_AI_ACTIONS = [
  { key: "summarize", label: "总结" },
  { key: "polish", label: "润色" },
  { key: "continue", label: "续写" },
  { key: "translate", label: "翻译" },
] as const;

export type InlineAiAction = (typeof INLINE_AI_ACTIONS)[number]["key"];
export const INLINE_AI_ACTION_KEYS = INLINE_AI_ACTIONS.map((a) => a.key) as [InlineAiAction, ...InlineAiAction[]];

export const INLINE_AI_MAX_INPUT = 8000;

export function inlineAiLabel(action: string): string {
  return INLINE_AI_ACTIONS.find((a) => a.key === action)?.label ?? action;
}

/** 汉字占非空白字符的比例超过 30% 视为中文 */
export function isMostlyChinese(text: string): boolean {
  const chars = text.replace(/\s+/g, "");
  if (!chars) return false;
  const han = chars.match(/\p{Script=Han}/gu)?.length ?? 0;
  return han / chars.length > 0.3;
}

export type AssistMessage = { role: "system" | "user"; content: string };

const INLINE_RULES = "只输出结果本身，不要任何开场白、解释或额外说明，不要用代码块包裹。可以使用 Markdown（标题、列表、粗体）。";

/** 选中文字的内联 AI 提示词（翻译为中英互译：原文以中文为主则译为英文，否则译为简体中文） */
export function buildInlineAiMessages(action: InlineAiAction, text: string, docTitle?: string | null): AssistMessage[] {
  const source = text.slice(0, INLINE_AI_MAX_INPUT);
  const ctx = docTitle?.trim() ? `（所在文档：《${docTitle.trim().slice(0, 100)}》）` : "";
  let task: string;
  switch (action) {
    case "summarize":
      task = "请用与原文相同的语言总结下面的内容，提炼 3~6 条要点，用 Markdown 列表输出。";
      break;
    case "polish":
      task = "请润色下面的文本：修正错别字和语病，让表达更通顺、专业，保持原意、语言和大致篇幅，保留原有的 Markdown 结构。";
      break;
    case "continue":
      task = "请根据下面的内容自然地续写一到两段（约 100~200 字），保持相同的语言、语气和风格，不要重复原文。";
      break;
    case "translate":
      task = isMostlyChinese(source)
        ? "请把下面的中文翻译成自然、地道的英文，保留原有的 Markdown 结构。"
        : "请把下面的内容翻译成自然、流畅的简体中文，保留原有的 Markdown 结构。";
      break;
  }
  return [
    { role: "system", content: `你是企业 OA 云文档里的写作助手${ctx}。${INLINE_RULES}` },
    { role: "user", content: `${task}\n\n<<<原文\n${source}\n原文>>>` },
  ];
}

export function aiToolLabel(name: string): string {
  return AI_TOOL_DEFS.find((t) => t.name === name)?.label ?? aiActionMeta(name)?.label ?? name;
}

export function aiToolEmoji(name: string): string {
  return AI_TOOL_DEFS.find((t) => t.name === name)?.emoji ?? aiActionMeta(name)?.emoji ?? "⚙️";
}

/** Hermes 把 MCP 工具注册为 `mcp_<server>_<tool>`：识别出 OA 自己的工具（含网关动作，名字最长的优先），进度行用中文名展示 */
export function oaToolFromMcpName(name: string): AiCapabilityName | null {
  if (!name.startsWith("mcp_") && !name.startsWith("mcp__")) return null;
  const hits = AI_CAPABILITY_NAMES.filter((t) => name.endsWith(`_${t}`));
  return hits.sort((a, b) => b.length - a.length)[0] ?? null;
}

// ── MCP（Hermes 回调 OA 工具） ──

/** MCP 工具的会话凭据参数名：OA 每轮签发，Hermes 原样传回 */
export const MCP_SESSION_ARG = "oa_session";
export const MCP_ENDPOINT_PATH = "/api/ai/mcp";
/** Hermes config.yaml 中建议使用的服务名（工具注册为 mcp_oa_<tool>） */
export const MCP_SERVER_NAME = "oa";
export const MCP_KEY_ENV = "OA_MCP_KEY";

/** 可复制到 Hermes config.yaml 的配置片段；密钥放在 ~/.hermes/.env，这里只引用环境变量 */
export function hermesMcpConfigSnippet(endpoint: string): string {
  return [
    "mcp_servers:",
    `  ${MCP_SERVER_NAME}:`,
    `    url: "${endpoint}"`,
    "    headers:",
    `      Authorization: "Bearer \${${MCP_KEY_ENV}}"`,
    "    timeout: 60",
    "    connect_timeout: 30",
  ].join("\n");
}

const TOOL_PREVIEW_MAX = 40;

/** 工具进度行，与 Hermes 消息网关的格式一致：`{emoji} {tool}` 或 `{emoji} {tool}："{preview}"`（预览截断到 40 字） */
export function formatToolProgress(emoji: string, tool: string, preview?: string | null): string {
  const p = (preview ?? "").replace(/\s+/g, " ").trim();
  if (!p || p === tool) return `${emoji} ${tool}`;
  return `${emoji} ${tool}："${p.length > TOOL_PREVIEW_MAX ? p.slice(0, TOOL_PREVIEW_MAX - 1) + "…" : p}"`;
}

// ── AI 回复消息 ──

/**
 * AI 机器人消息的 Tiptap doc 带 attrs：正文按 Markdown 渲染；progress 是工具进度行；
 * pending 表示仍在生成（显示输入中动画）；notice 是命令回执等提示，不计入对话历史。
 */
export type AiReplyAttrs = { format: "markdown"; progress?: string[]; pending?: boolean; notice?: boolean };

export function buildAiReplyDoc(text: string, extra: Omit<AiReplyAttrs, "format"> = {}) {
  const attrs: AiReplyAttrs = { format: "markdown" };
  if (extra.progress?.length) attrs.progress = extra.progress;
  if (extra.pending) attrs.pending = true;
  if (extra.notice) attrs.notice = true;
  return {
    type: "doc",
    attrs,
    content: text ? text.split("\n").map((line) => ({ type: "paragraph", ...(line ? { content: [{ type: "text", text: line }] } : {}) })) : [],
  };
}

/** 会话列表等单行预览：去掉 AI 回复里的 Markdown 标记（表格省略分隔行，单元格之间用空格隔开） */
export function markdownPreview(text: string): string {
  return text
    .replace(/^\s*```.*$/gm, "")
    .replace(/^(?=[^\n]*-)(?=[^\n]*\|)[ \t|:-]+$/gm, "")
    .replace(/^[ \t]*\|(.*)$/gm, (_, row: string) =>
      row
        .split(/(?<!\\)\|/)
        .map((c) => c.trim().replace(/\\\|/g, "|"))
        .filter(Boolean)
        .join(" "),
    )
    .replace(/^\s{0,3}(#{1,6}|>|[-*]|\d+[.)])\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/~~([^~]+)~~/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, "$1")
    .replace(/\s*\n+\s*/g, " ")
    .trim();
}

export function aiReplyAttrs(content: unknown): AiReplyAttrs | null {
  const attrs = (content as { attrs?: unknown } | null)?.attrs as AiReplyAttrs | undefined;
  return attrs && attrs.format === "markdown" ? attrs : null;
}

// ── 聊天中的斜杠命令（对齐 Hermes 消息网关的命名与回执） ──

export const AI_CHAT_COMMANDS = [
  { name: "new", args: "", description: "开启新会话，之前的对话不再作为上下文" },
  { name: "reset", args: "", description: "重置会话（同 /new）" },
  { name: "stop", args: "", description: "停止正在生成的回复" },
  { name: "model", args: "[模型 | reset]", description: "查看或切换本会话使用的模型" },
  { name: "help", args: "", description: "显示可用命令" },
] as const;

export type AiChatCommandName = (typeof AI_CHAT_COMMANDS)[number]["name"];

/** Hermes 在飞书等平台支持、但 OA 无法经由 API Server 实现的命令：给出明确提示而不是当作普通消息 */
export const HERMES_UNSUPPORTED_COMMANDS = new Set([
  "retry", "undo", "status", "compress", "title", "resume", "usage", "insights", "personality", "reasoning", "voice",
  "rollback", "bg", "btw", "approve", "deny", "always", "cancel", "sethome", "set-home", "whoami", "reload", "update",
  "branch", "fast", "goal", "queue", "agents", "verbose", "yolo", "skills", "topic", "restart", "discard", "diff",
  "footer", "copy", "tools", "toolsets", "platforms", "version", "debug", "billing", "login", "cron", "kanban", "skin",
]);

/** `/name args`：命令名必须紧跟斜杠，后面是空白或结尾（`/usr/bin` 这类路径不算命令） */
export function parseAiCommand(text: string): { name: string; args: string } | null {
  const m = /^\/([a-z][\w-]{0,31})(?:\s+([\s\S]*))?$/i.exec(text.trim());
  return m ? { name: m[1].toLowerCase(), args: (m[2] ?? "").trim() } : null;
}

export function aiHelpText(kind: "hermes" | "ai"): string {
  const lines = AI_CHAT_COMMANDS.map((c) => `\`/${c.name}${c.args ? " " + c.args : ""}\` — ${c.description}`);
  return [kind === "hermes" ? "📖 **Hermes 命令**" : "📖 **可用命令**", "", ...lines.map((l) => `- ${l}`)].join("\n");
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
