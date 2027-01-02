/**
 * 「设置 → 我的机器人」(/settings/bots) 与「设置 → AI 模型服务」(/settings/ai) 的地址、入口权限与详情页签（客户端安全）。
 * 站内链接一律用这里的常量 / 函数；数据由 ./settings.ts 加载。
 */
import { hasPermission } from "@/lib/permissions";
import type { AiAgentView } from "@/lib/ai/admin";
import type { ProactiveSummary } from "@/lib/ai/agent-proactive-shared";
import type { WebhookBotRow } from "@/lib/im/webhook-settings";
import type { VisibleBotId } from "@/lib/orca/visible-bot-shared";
import { BOT_KINDS, type BotBadgeKind, type BotKind } from "./bots-shared";

export const BOT_SETTINGS_PATH = "/settings/bots";
export const BOT_SETTINGS_LABEL = "我的机器人";
export const AI_SERVICES_LABEL = "AI 模型服务";
/** /settings/ai 不带 tab 时是旧「Agent」页签的地址（已重定向），所以入口必须带上 tab */
export const AI_SERVICES_URL = "/settings/ai?tab=providers";

export type BotDetailTab = "info" | "connection" | "run" | "proactive" | "grant" | "logs";

export const BOT_DETAIL_TAB_LABEL: Record<BotDetailTab, string> = {
  info: "基本信息",
  connection: "连接",
  run: "运行参数",
  proactive: "主动消息",
  grant: "授权",
  logs: "投递日志",
};

/** kind 按类型筛选；create 直接打开该类型的新建表单（provider 预选模型服务）；bot + tab 直接打开某只机器人的详情 */
export function botSettingsHref(opts: { kind?: BotKind; create?: "webhook" | "ai"; provider?: string; bot?: string; tab?: BotDetailTab } = {}): string {
  const p = new URLSearchParams();
  if (opts.kind) p.set("kind", opts.kind);
  if (opts.create) p.set("new", opts.create);
  if (opts.provider) p.set("provider", opts.provider);
  if (opts.bot) p.set("bot", opts.bot);
  if (opts.tab) p.set("tab", opts.tab);
  const qs = p.toString();
  return qs ? `${BOT_SETTINGS_PATH}?${qs}` : BOT_SETTINGS_PATH;
}

type Query = Record<string, string | string[] | undefined>;
const one = (v: string | string[] | undefined) => (typeof v === "string" && v ? v : undefined);

const AI_SERVICE_TABS = ["hermes", "providers", "mcp", "trust"] as const;
export type AiServiceTab = (typeof AI_SERVICE_TABS)[number];

/** /settings/ai 现存的页签；null 表示请求的是已迁走的「Agent」页签（含不带 tab 的旧地址） */
export function aiServiceTab(query: Query): AiServiceTab | null {
  return AI_SERVICE_TABS.find((t) => t === query.tab) ?? null;
}

/** 旧「Agent」页签的地址 → 新页面；旧的「新建 Agent」引导参数一并带过去 */
export function legacyAgentsTabTarget(query: Query): string {
  return botSettingsHref({ kind: "ai", ...(one(query.new) === "agent" ? { create: "ai" as const, provider: one(query.provider) } : {}) });
}

export type BotSettingsQuery = {
  kind: BotKind | null;
  create: "webhook" | "ai" | null;
  provider: string | null;
  bot: string | null;
  tab: BotDetailTab | null;
};

export function parseBotSettingsQuery(query: Query): BotSettingsQuery {
  const create = one(query.new);
  const tab = one(query.tab);
  return {
    kind: BOT_KINDS.find((k) => k === query.kind) ?? null,
    create: create === "webhook" || create === "ai" ? create : null,
    provider: one(query.provider) ?? null,
    bot: one(query.bot) ?? null,
    tab: tab && Object.hasOwn(BOT_DETAIL_TAB_LABEL, tab) ? (tab as BotDetailTab) : null,
  };
}

// ── 入口权限（权限点不变，D3） ──

export const canOpenWebhookBots = (permissions: readonly string[]) => hasPermission(permissions, "webhook:use");
/** 用自己的助手（ai:use），或管理共享助手与系统级服务（settings:ai）；「AI 模型服务」页同此条件 */
export const canOpenAiSettings = (permissions: readonly string[]) => hasPermission(permissions, "ai:use") || hasPermission(permissions, "settings:ai");

// ── 页面数据 ──

export type BotSection = "mine" | "shared" | "available";

export const BOT_SECTION_LABEL: Record<BotSection, string> = {
  mine: "我管理的机器人",
  shared: "共享 Agent（全员 / 指定角色）",
  available: "对我开放的机器人",
};

export type OrcaBotSettings = {
  botId: VisibleBotId;
  online: boolean;
  hostName: string | null;
  specialty: string | null;
  ownerName: string | null;
  isOwner: boolean;
};

/** 列表里的一只机器人；botUserId 是影子账号 id（机器人 id），manageable = 当前用户对它有 manage 能力 */
export type BotEntry = {
  botUserId: string;
  name: string;
  avatarColor: string;
  badge: BotBadgeKind;
  subtitle: string | null;
  section: BotSection;
  manageable: boolean;
  enabled: boolean;
  lastActiveAt: string | null;
} & (
  | { kind: "webhook"; webhook: WebhookBotRow }
  | { kind: "ai"; agent: AiAgentView; proactive: ProactiveSummary | null }
  | { kind: "orca"; orca: OrcaBotSettings }
);

/**
 * 对我开放的内置助手也能设置发给自己的提醒；Hermes 的推送设置属于 profile，只有能管理它的连接的人打得开：
 * 助手的管理者就是连接的管理者，除了还绑着系统级服务的存量私有助手（needsProviderSwitch）。
 */
const canOpenPush = ({ agent, manageable }: BotEntry & { kind: "ai" }) =>
  agent.providerKind !== "HERMES" || (manageable && !!agent.hermesProfileId && !agent.needsProviderSwitch);

/** 详情里显示哪些页签：投递日志只有 Webhook 有；授权只有 Orca 所有者有（Webhook 不能授权，AI 的共享由可见范围决定） */
export function botDetailTabs(entry: BotEntry): BotDetailTab[] {
  switch (entry.kind) {
    case "webhook":
      return ["info", "connection", "run", "logs"];
    case "ai":
      return ["info", "connection", "run", ...(canOpenPush(entry) ? (["proactive"] as const) : [])];
    case "orca":
      return ["info", ...(entry.manageable ? (["run"] as const) : []), ...(entry.orca.isOwner ? (["grant"] as const) : [])];
  }
}
