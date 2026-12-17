/**
 * 「设置 → 我的机器人」(/settings/bots) 的数据。三类机器人各用自己的加载函数，这里只汇总成一张表，不放宽任何规则：
 * - webhook：loadWebhookBotRows，只有创建者本人的；
 * - ai：loadAiSettings，自己的私有助手、settings:ai 管理的共享助手、对自己开放的助手；系统级服务只给 settings:ai 选；
 * - orca：loadContactsOrcaBots，所有者与被授权人；插件关闭时不查任何 Orca 表，页面上也没有 Orca 区块。
 * 超级管理员没有旁路：看不到别人的私有机器人。
 */
import "server-only";
import type { DbClient } from "@/lib/db";
import { loadProactiveSummaries } from "@/lib/ai/agent-proactive";
import { loadAiSettings, type AiAgentView, type AiSettingsData } from "@/lib/ai/admin";
import { loadWebhookBotRows } from "@/lib/im/webhook-settings";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { hasPermission } from "@/lib/permissions";
import { botCapabilities, type BotViewer } from "./access";
import type { BotKind } from "./bots-shared";
import { canOpenAiSettings, canOpenWebhookBots, type BotEntry, type BotSection } from "./settings-shared";

/** 新建 / 编辑助手表单需要的数据；普通成员的 providerOptions 里没有系统级服务 */
export type AgentFormData = Pick<AiSettingsData, "providerOptions" | "canManageShared" | "roles">;

export type BotSettingsData = {
  /** 当前用户能看到哪些类型的区块；空数组 = 不能打开本页 */
  kinds: BotKind[];
  entries: BotEntry[];
  /** 有 ai 区块时才有 */
  agentForm: AgentFormData | null;
  /** 能接入自己的 Orca 节点（Bot 由节点同步过来，不在 OA 里新建） */
  canPairOrcaNode: boolean;
};

async function webhookEntries(client: DbClient, viewer: BotViewer): Promise<BotEntry[]> {
  return (await loadWebhookBotRows(client, viewer.id)).map((webhook) => ({
    kind: "webhook",
    webhook,
    botUserId: webhook.botUserId,
    name: webhook.name,
    avatarColor: webhook.avatarColor,
    badge: "webhook",
    subtitle: webhook.description || webhook.title,
    section: "mine",
    manageable: true,
    enabled: webhook.enabled,
    lastActiveAt: webhook.logs[0]?.createdAt ?? null,
  }));
}

/** viewer 与这些机器人各自单聊的最后消息时间；共享助手与别人的对话不在内 */
async function ownDirectActivity(client: DbClient, viewerId: string, botUserIds: string[]): Promise<Map<string, string>> {
  const rows = await client.conversation.findMany({
    where: { type: "DIRECT", studio: false, AND: [{ members: { some: { userId: viewerId } } }, { members: { some: { userId: { in: botUserIds } } } }] },
    select: { lastMessageAt: true, members: { where: { userId: { in: botUserIds } }, select: { userId: true } } },
  });
  return new Map(rows.flatMap((c) => (c.lastMessageAt ? c.members.map((m) => [m.userId, c.lastMessageAt!.toISOString()] as const) : [])));
}

async function aiEntries(client: DbClient, viewer: BotViewer): Promise<{ entries: BotEntry[]; form: AgentFormData }> {
  const data = await loadAiSettings(client, viewer);
  const managed = new Set([...data.myAgents, ...data.sharedAgents].map((a) => a.id));
  const sections: [BotSection, AiAgentView[]][] = [
    ["mine", data.myAgents],
    ["shared", data.sharedAgents],
    ["available", data.availableAgents.filter((a) => !managed.has(a.id))],
  ];
  const agents = sections.flatMap(([, list]) => list);
  const [proactive, activity] = await Promise.all([
    loadProactiveSummaries(client, viewer, agents),
    ownDirectActivity(client, viewer.id, agents.map((a) => a.botUserId)),
  ]);
  return {
    form: { providerOptions: data.providerOptions, canManageShared: data.canManageShared, roles: data.roles },
    entries: sections.flatMap(([section, list]) =>
      list.map(
        (agent): BotEntry => ({
          kind: "ai",
          agent,
          proactive: proactive[agent.id] ?? null,
          botUserId: agent.botUserId,
          name: agent.name,
          avatarColor: agent.avatarColor,
          badge: agent.providerKind === "HERMES" ? "hermes" : "ai",
          subtitle: agent.title,
          section,
          manageable: agent.manageable,
          enabled: agent.enabled,
          lastActiveAt: activity.get(agent.botUserId) ?? null,
        }),
      ),
    ),
  };
}

async function orcaEntries(client: DbClient, viewer: BotViewer): Promise<BotEntry[]> {
  const [{ loadContactsOrcaBots }, { loadOrcaDmPreviews }] = await Promise.all([import("@/lib/orca/contacts"), import("@/lib/orca/im-dm")]);
  const rows = await loadContactsOrcaBots(client, viewer);
  const [capabilities, activity] = await Promise.all([
    botCapabilities(client, viewer, rows.map((b) => b.virtualUserId)),
    loadOrcaDmPreviews(client, rows.map((b) => b.botId)),
  ]);
  return rows.map((b) => {
    const manageable = capabilities.get(b.virtualUserId)?.has("manage") ?? false;
    return {
      kind: "orca",
      orca: { botId: b.botId, online: b.online, hostName: b.hostName, specialty: b.specialty, ownerName: b.ownerName, isOwner: b.isOwner },
      botUserId: b.virtualUserId,
      name: b.botName,
      avatarColor: b.avatarColor ?? "#787774",
      badge: "orca",
      subtitle: b.specialty,
      section: manageable ? "mine" : "available",
      manageable,
      enabled: true,
      lastActiveAt: activity.get(b.botId)?.lastMessageAt?.toISOString() ?? null,
    };
  });
}

export async function loadBotSettings(client: DbClient, viewer: BotViewer): Promise<BotSettingsData> {
  const showWebhook = canOpenWebhookBots(viewer.permissions);
  const showAi = canOpenAiSettings(viewer.permissions);
  const [webhook, ai, orcaEnabled] = await Promise.all([
    showWebhook ? webhookEntries(client, viewer) : [],
    showAi ? aiEntries(client, viewer) : null,
    isOrcaPluginEnabled(client),
  ]);
  const orca = orcaEnabled ? await orcaEntries(client, viewer) : [];
  const canPairOrcaNode = orcaEnabled && hasPermission(viewer.permissions, "orca:admin");
  return {
    kinds: [...(showWebhook ? (["webhook"] as const) : []), ...(showAi ? (["ai"] as const) : []), ...(orca.length || canPairOrcaNode ? (["orca"] as const) : [])],
    entries: [...webhook, ...(ai?.entries ?? []), ...orca],
    agentForm: ai?.form ?? null,
    canPairOrcaNode,
  };
}

/** 导航与手机「我的」页是否显示「我的机器人」：与 loadBotSettings 的 kinds 非空同条件；凭权限就能判断时不查库 */
export async function canOpenBotSettings(client: DbClient, viewer: Pick<BotViewer, "id" | "permissions">): Promise<boolean> {
  if (canOpenWebhookBots(viewer.permissions) || canOpenAiSettings(viewer.permissions)) return true;
  if (!(await isOrcaPluginEnabled(client))) return false;
  if (hasPermission(viewer.permissions, "orca:admin")) return true;
  const { accessibleBotWhere } = await import("@/lib/orca/ownership");
  return (await client.orcaBot.count({ where: accessibleBotWhere(viewer.id) })) > 0;
}
