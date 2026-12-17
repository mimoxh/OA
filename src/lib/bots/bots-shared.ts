/**
 * 统一「机器人」概念（客户端安全）：类型、运行时、特性矩阵、界面徽标。规格：.scratch/bot-unification/spec.md 第 4 节。
 *
 * 机器人 = 影子账号 User(isBot = true) + 恰好一种类型扩展（WebhookConnector / AiAgent / OrcaBotVirtualUser），机器人 id 就是 User.id。
 * 谁能看到 / 使用 / 管理哪只机器人由 ./access.ts 判定；这里只描述类型本身。
 */

/** 类型：由扩展表决定，创建后不能改。Hermes 不是独立类型，是 ai 的一种运行时 */
export type BotKind = "webhook" | "ai" | "orca";
export const BOT_KINDS: readonly BotKind[] = ["webhook", "ai", "orca"];

/** 运行时：ai 类型按模型服务再分为内置（builtin）与 Hermes */
export type BotRuntime = "webhook" | "builtin" | "hermes" | "orca";

/**
 * 能力：view 看到；use 发单聊、拉进群；manage 改配置；grant 授权给他人。
 * 各类型如何映射见 access.ts 的 botCapabilities；超级管理员没有任何旁路。
 */
export type BotCapability = "view" | "use" | "manage" | "grant";

export type BotFeature =
  /** 单聊 */
  | "dm"
  /** 进普通群，对全群可见 */
  | "group"
  /** 进普通群后的对话是私密支线，只有能 view 它的人可见 */
  | "group_private_branch"
  /** Orca 原生群组 */
  | "native_group"
  /** 项目群话题（项目开启 allowProjectIm 时） */
  | "project_im_thread"
  /** 回复以流式更新 */
  | "streaming"
  /** 能调用 OA 工具与动作网关 */
  | "tools"
  /** 能主动发消息 */
  | "proactive"
  /** 有模型 / 基座 / 思考强度之类的运行参数 */
  | "run_options"
  /** 能当任务负责人 */
  | "task_assignee"
  /** 能当项目成员 */
  | "project_member"
  /** 受「Orca 研发协同」应用开关控制，关闭时对所有人都不存在 */
  | "plugin_gated";

/** 类型差异的唯一声明 */
export const BOT_FEATURES: Record<BotKind, readonly BotFeature[]> = {
  webhook: ["dm", "group", "proactive", "run_options"],
  ai: ["dm", "group", "streaming", "tools", "proactive", "run_options"],
  orca: ["dm", "group_private_branch", "native_group", "project_im_thread", "proactive", "run_options", "task_assignee", "project_member", "plugin_gated"],
};

const KIND_OF_RUNTIME: Record<BotRuntime, BotKind> = { webhook: "webhook", builtin: "ai", hermes: "ai", orca: "orca" };

export function botKindOfRuntime(runtime: BotRuntime): BotKind {
  return KIND_OF_RUNTIME[runtime];
}

/**
 * 判定类型所需的扩展。webhookConnector 与 aiAgent 必须都查出来：漏查会把在用的机器人判成已删除，所以不设为可选。
 * orcaVirtualBot 只在查询结果可能包含 Orca Bot 时才需要（读它会访问 Orca 表）。
 */
export type BotUserShape = {
  isBot: boolean;
  webhookConnector: object | null;
  aiAgent: { provider: { kind: string } } | null;
  orcaVirtualBot?: object | null;
};

/** 真人 → null；没有任何扩展的影子账号 → "deleted"（删除机器人时账号保留，供历史消息显示名字） */
export function botRuntimeOf(user: BotUserShape): BotRuntime | "deleted" | null {
  if (!user.isBot) return null;
  if (user.orcaVirtualBot) return "orca";
  if (user.aiAgent) return user.aiAgent.provider.kind === "HERMES" ? "hermes" : "builtin";
  return user.webhookConnector ? "webhook" : "deleted";
}

// ── 界面徽标 ──

/** 通讯录 / 会话头 / 选人列表的标识：运行时的显示口径，builtin 沿用旧键 "ai" */
export type BotBadgeKind = "webhook" | "hermes" | "ai" | "orca" | "deleted";

export const BOT_KIND_BADGE: Record<BotBadgeKind, string> = {
  hermes: "Hermes",
  ai: "内置 AI",
  webhook: "Webhook",
  orca: "Orca",
  deleted: "已删除",
};

export const BOT_KIND_BADGE_COLOR = { hermes: "purple", ai: "blue", webhook: "gray", orca: "green", deleted: "gray" } as const satisfies Record<BotBadgeKind, string>;

export const BOT_KIND_TITLE: Record<BotBadgeKind, string> = {
  hermes: "Hermes Agent",
  ai: "内置 AI 助手",
  webhook: "Webhook 机器人",
  orca: "Orca Bot",
  deleted: "机器人已删除",
};

export function botKindOf(user: BotUserShape): BotBadgeKind | null {
  const runtime = botRuntimeOf(user);
  return runtime === "builtin" ? "ai" : runtime;
}

// ── Orca 虚拟用户邮箱 ──

/** 邮箱内嵌 Bot id：不查 Orca 表（插件关闭、Bot 已删除）也能认出 Orca 虚拟用户 */
export const ORCA_VIRTUAL_EMAIL_PREFIX = "orca-bot-";
export const ORCA_VIRTUAL_EMAIL_SUFFIX = "@orca.bot.invalid";

export function orcaBotVirtualEmail(botId: string): string {
  return `${ORCA_VIRTUAL_EMAIL_PREFIX}${botId}${ORCA_VIRTUAL_EMAIL_SUFFIX}`;
}

export function orcaBotIdFromVirtualEmail(email: string | null | undefined): string | null {
  if (!email || !email.startsWith(ORCA_VIRTUAL_EMAIL_PREFIX) || !email.endsWith(ORCA_VIRTUAL_EMAIL_SUFFIX)) return null;
  const id = email.slice(ORCA_VIRTUAL_EMAIL_PREFIX.length, email.length - ORCA_VIRTUAL_EMAIL_SUFFIX.length);
  return id || null;
}
