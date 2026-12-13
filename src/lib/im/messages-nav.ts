/**
 * /messages 跳转解析（v5 Module 4）：?to=<userId> 与 ?orcaBot=<botId> 的服务端判定。
 * 纯数据层，不依赖 next —— 页面与测试共用。返回 null 表示回落空态（不暴露 bot 存在性）。
 */
import type { DbClient } from "@/lib/db";
import { visibleBotUserWhere } from "@/lib/ai/visibility";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { hasOrcaBotCapability, orcaVirtualUserWhere } from "@/lib/orca/ownership";
import { ensureOrcaBotVirtualUser } from "@/lib/orca/virtual-user";
import { getOrCreateDirect } from "@/lib/im/service";

export type MessagesRedirectInput = {
  to?: string | null;
  orcaBot?: string | null;
  topic?: string | null;
  item?: string | null;
};

/** 解析 /messages 的跳转目标会话 id；null = 空态。调用方负责 redirect/渲染。 */
export async function resolveMessagesRedirect(client: DbClient & { $transaction: <T>(fn: (tx: DbClient) => Promise<T>) => Promise<T> }, user: { id: string; permissions: readonly string[]; roles: readonly { id: string }[] }, input: MessagesRedirectInput): Promise<{ conversationId: string; topic?: string; item?: string } | null> {
  const pluginEnabled = await isOrcaPluginEnabled(client);
  // ?orcaBot=<botId>：插件开启 + 所有者/被授权 → 确保虚拟用户并直达单聊
  if (input.orcaBot) {
    if (!pluginEnabled) return null;
    if (!(await hasOrcaBotCapability(client, user, input.orcaBot, "view"))) return null;
    const bot = await client.orcaBot.findUnique({ where: { id: input.orcaBot }, select: { id: true, name: true, roleTag: true } });
    if (!bot) return null;
    const vu = await ensureOrcaBotVirtualUser(client, bot);
    try {
      const conv = await client.$transaction((tx) => getOrCreateDirect(tx, user.id, vu.userId));
      return {
        conversationId: conv.id,
        ...(input.topic ? { topic: input.topic } : {}),
        ...(input.item ? { item: input.item } : {}),
      };
    } catch {
      return null;
    }
  }
  // ?to=<userId>：人类成员、可见 Webhook/AI 机器人、可访问的 Orca 虚拟用户
  if (input.to && input.to !== user.id) {
    const target = await client.user.findFirst({
      where: {
        id: input.to,
        active: true,
        OR: [{ isBot: false }, visibleBotUserWhere(user), ...(pluginEnabled ? [orcaVirtualUserWhere(user.id)] : [])],
      },
      select: { id: true },
    });
    if (target) {
      try {
        const conv = await client.$transaction((tx) => getOrCreateDirect(tx, user.id, input.to!));
        return { conversationId: conv.id };
      } catch {
        return null;
      }
    }
  }
  return null;
}
