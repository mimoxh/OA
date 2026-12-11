/**
 * /orca 旧版 Bot 会话深链重定向（v5 Module 5）：
 * tab=bots|sessions 或无显式 tab 但带 bot/session 参数 → 解析目标并返回重定向地址。
 * 纯数据层，不依赖 next —— 页面与测试共用。返回 null 表示无重定向意图（正常渲染工作台）。
 */
import type { DbClient } from "@/lib/db";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { canAccessOrcaBot } from "@/lib/orca/ownership";
import { parseOrcaNav, orcaBotChatHref } from "@/lib/orca/v3/ui-shared";

export type LegacyRedirectInput = Record<string, string | string[] | undefined>;

/** 解析旧版 Bot 会话深链 → 重定向目标；null = 非旧版深链 */
export async function resolveLegacyBotChatRedirect(client: DbClient, user: { id: string }, searchParams: LegacyRedirectInput): Promise<string | null> {
  const nav = parseOrcaNav(searchParams);
  if (!nav.legacyBotChat) return null;
  const { bot, session, item } = nav.legacyBotChat;

  // 解析 botId：显式 bot 参数优先，否则从会话反查
  let botId = bot ?? null;
  if (!botId && session) {
    const row = await client.orcaSession.findUnique({ where: { id: session }, select: { botId: true } });
    botId = row?.botId ?? null;
  }

  if (botId && (await isOrcaPluginEnabled(client)) && (await canAccessOrcaBot(client, user, botId))) {
    return orcaBotChatHref(botId, { session: session ?? null, item: item ?? null });
  }
  // 无 bot 的会话（工作台 agent / worker 会话）：落回总览只读抽屉
  if (!botId && session) return `/orca?tab=overview&session=${encodeURIComponent(session)}`;
  return "/orca";
}
