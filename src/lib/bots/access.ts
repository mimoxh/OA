/**
 * 机器人访问的统一入口：读取面查「看得到哪些机器人」、使用面校验「能不能用这些机器人」，都从这里走。
 *
 * 本文件不定义新规则，只把三类机器人各自的唯一实现接到一起：
 * - webhook：严格私有，只有创建者（WebhookConnector.createdById），没有授权入口；
 * - ai：ai/visibility.ts 与 ai/admin.ts，PRIVATE 仅创建者，共享由 settings:ai 管理；
 * - orca：orca/ownership.ts，所有者与被授权人；「Orca 研发协同」关闭时这类机器人对所有人都不存在。
 * 超级管理员在三类里都没有旁路。
 *
 * 插件关闭时这里不读任何 Orca 表，也不加载 Orca 的判定模块：一律先查开关，再动态导入 orca/ownership。
 */
import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { canManageAgent } from "@/lib/ai/admin";
import { isAgentVisibleTo, loadAiViewer, visibleAiBotUserWhere, type AiViewer } from "@/lib/ai/visibility";
import { visibleWebhookBotWhere } from "@/lib/im/webhook-admin";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { BOT_KINDS, botKindOfRuntime, botRuntimeOf, orcaBotIdFromVirtualEmail, type BotCapability, type BotKind, type BotRuntime } from "./bots-shared";

export type BotViewer = AiViewer;

/**
 * viewer 能看到的在用机器人（影子账号的查询条件），供通讯录、搜索、?to=、备注、选人共用。
 * 不需要 Orca Bot 的读取面用 kinds 排除它，这样连开关都不用查。
 */
export async function viewableBotUserWhere(client: DbClient, viewer: BotViewer, opts: { kinds?: readonly BotKind[] } = {}): Promise<Prisma.UserWhereInput> {
  const kinds = opts.kinds ?? BOT_KINDS;
  const or: Prisma.UserWhereInput[] = [];
  if (kinds.includes("webhook")) or.push(visibleWebhookBotWhere(viewer.id));
  if (kinds.includes("ai")) or.push(visibleAiBotUserWhere(viewer));
  if (kinds.includes("orca") && (await isOrcaPluginEnabled(client))) {
    const { orcaVirtualUserWhere } = await import("@/lib/orca/ownership");
    or.push(orcaVirtualUserWhere(viewer.id));
  }
  // 嵌套的空 OR 在 Prisma 里等于没有条件（会查出全部用户），没有可看的类型时必须显式查空
  return or.length ? { OR: or } : { id: { in: [] } };
}

/** 一只机器人的身份；ownerUserId 为空表示创建者账号已不存在 */
export type BotRef = { userId: string; kind: BotKind; runtime: BotRuntime; ownerUserId: string | null };

type LoadedBot = { ref: BotRef; capabilitiesFor: (viewer: BotViewer) => readonly BotCapability[] };

async function loadBots(client: DbClient, botUserIds: readonly string[]): Promise<LoadedBot[]> {
  if (!botUserIds.length) return [];
  const users = await client.user.findMany({
    where: { id: { in: [...botUserIds] }, isBot: true },
    select: {
      id: true,
      isBot: true,
      webhookConnector: { select: { createdById: true } },
      aiAgent: { select: { enabled: true, createdById: true, visibility: true, visibleRoleIds: true, provider: { select: { kind: true, enabled: true } } } },
    },
  });
  const out: LoadedBot[] = [];
  const maybeOrca: string[] = [];
  for (const user of users) {
    const runtime = botRuntimeOf(user);
    if (!runtime || runtime === "deleted") {
      maybeOrca.push(user.id);
      continue;
    }
    const { aiAgent: agent, webhookConnector } = user;
    const ownerUserId = (agent ?? webhookConnector)?.createdById ?? null;
    const ref = { userId: user.id, kind: botKindOfRuntime(runtime), runtime, ownerUserId };
    if (!agent) {
      out.push({ ref, capabilitiesFor: (viewer) => (ownerUserId === viewer.id ? ["view", "use", "manage"] : []) });
      continue;
    }
    out.push({
      ref,
      capabilitiesFor: (viewer) => {
        // 停用的私有助手创建者仍看得到；共享助手停用后只剩管理能力
        const usable = agent.visibility === "PRIVATE" || (agent.enabled && agent.provider.enabled);
        return [...(usable && isAgentVisibleTo(agent, viewer) ? (["view", "use"] as const) : []), ...(canManageAgent(agent, viewer) ? (["manage"] as const) : [])];
      },
    });
  }
  if (maybeOrca.length && (await isOrcaPluginEnabled(client))) {
    const { orcaBotAclSelect, orcaBotCapabilitiesOf, orcaBotOwnerId } = await import("@/lib/orca/ownership");
    const rows = await client.orcaBotVirtualUser.findMany({ where: { userId: { in: maybeOrca } }, select: { userId: true, bot: { select: orcaBotAclSelect() } } });
    for (const { userId, bot } of rows) {
      out.push({
        ref: { userId, kind: "orca", runtime: "orca", ownerUserId: orcaBotOwnerId(bot) },
        capabilitiesFor: (viewer) => [...orcaBotCapabilitiesOf(bot, viewer.id)],
      });
    }
  }
  return out;
}

/**
 * 影子账号 id → 机器人身份。真人、已删除的机器人、插件关闭时的 Orca Bot 不在结果里。
 * 不做可见性判断，调用方不得把结果直接发给 viewer。
 */
export async function loadBotRefs(client: DbClient, botUserIds: readonly string[]): Promise<Map<string, BotRef>> {
  return new Map((await loadBots(client, botUserIds)).map((b) => [b.ref.userId, b.ref]));
}

/**
 * viewer 对每只机器人的能力；没有任何能力的（含不存在、已删除、插件关闭的 Orca）不在结果里。
 * grant 只有 Orca Bot 的所有者才有：Webhook 不能授权，AI 的共享经 visibility 设置。
 */
export async function botCapabilities(client: DbClient, viewer: BotViewer, botUserIds: readonly string[]): Promise<Map<string, ReadonlySet<BotCapability>>> {
  const out = new Map<string, ReadonlySet<BotCapability>>();
  for (const bot of await loadBots(client, botUserIds)) {
    const caps = bot.capabilitiesFor(viewer);
    if (caps.length) out.set(bot.ref.userId, new Set(caps));
  }
  return out;
}

/** 没有 Webhook / AI 扩展的影子账号：actor 能否把它当 Orca Bot 使用；null 表示它根本不是 Orca Bot */
async function canUseAsOrcaBot(client: DbClient, actorId: string, user: { id: string; email: string }): Promise<boolean | null> {
  const looksLikeOrca = orcaBotIdFromVirtualEmail(user.email) !== null;
  if (!(await isOrcaPluginEnabled(client))) return looksLikeOrca ? false : null;
  const { hasOrcaBotCapability, resolveOrcaBotForVirtualUser } = await import("@/lib/orca/ownership");
  const bot = await resolveOrcaBotForVirtualUser(client, user.id);
  if (!bot) return looksLikeOrca ? false : null;
  return hasOrcaBotCapability(client, { id: actorId }, bot.botId, "use");
}

/**
 * 校验 actor 能使用 botUserIds 里的每只机器人，否则抛错（非机器人 id 忽略）；超级管理员同样受限。
 * 用于发起单聊、拉进群、在单聊里继续发消息，防止直接传他人机器人的 id。
 * requireEnabled = false 时允许已停用的机器人（已有的单聊可以继续打开和发消息）。
 */
export async function assertBotUsable(
  client: DbClient,
  actorId: string,
  botUserIds: readonly string[],
  opts: { requireEnabled?: boolean; context?: "direct" | "group"; notFoundMessage?: string } = {},
): Promise<void> {
  if (!botUserIds.length) return;
  const bots = await client.user.findMany({
    where: { id: { in: [...botUserIds] }, isBot: true },
    select: {
      id: true,
      email: true,
      webhookConnector: { select: { enabled: true, createdById: true } },
      aiAgent: { select: { enabled: true, createdById: true, visibility: true, visibleRoleIds: true, provider: { select: { enabled: true } } } },
    },
  });
  const requireEnabled = opts.requireEnabled !== false;
  let viewer: AiViewer | null | undefined;
  for (const { aiAgent: agent, webhookConnector: webhook, ...user } of bots) {
    if (agent) {
      if (viewer === undefined) viewer = await loadAiViewer(client, actorId);
      if (!viewer || !isAgentVisibleTo(agent, viewer)) throw new Error("只能使用自己创建或对你开放的 AI Agent");
      if (requireEnabled && (!agent.enabled || !agent.provider.enabled)) throw new Error("AI Agent 已停用");
      continue;
    }
    if (!webhook) {
      const usable = await canUseAsOrcaBot(client, actorId, user);
      // 无权、已删除或插件关闭：与「目标用户不存在」同样拒绝，不泄露虚拟用户存在；确认可用后才说明群聊限制
      if (usable === false) throw new Error(opts.notFoundMessage ?? "用户不存在或已停用");
      if (usable && opts.context === "group") throw new Error("Orca Bot 暂不支持加入群聊");
      if (usable) continue;
    }
    if (webhook?.createdById !== actorId) throw new Error("只能使用自己创建的 Webhook 机器人");
    if (requireEnabled && !webhook.enabled) throw new Error("Webhook 机器人已停用");
  }
}
