/**
 * /orca 旧版 Bot 会话深链重定向（v5 Module 5）：
 * tab=bots|sessions 或无显式 tab 但带 bot/session 参数 → 解析目标并返回重定向地址。
 * 纯数据层，不依赖 next —— 页面与测试共用。返回 null 表示无重定向意图（正常渲染工作台）。
 */
import type { DbClient } from "@/lib/db";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { loadOwnershipScope, loadVisibleBotIds } from "@/lib/orca/ownership";
import { visibleBotId } from "@/lib/orca/visible-bot-shared";
import { parseOrcaNav, orcaBotChatHref } from "@/lib/orca/v3/ui-shared";

export type LegacyRedirectInput = Record<string, string | string[] | undefined>;

/** 解析旧版 Bot 会话深链 → 重定向目标；null = 非旧版深链 */
export async function resolveLegacyBotChatRedirect(client: DbClient, user: { id: string }, searchParams: LegacyRedirectInput): Promise<string | null> {
  const nav = parseOrcaNav(searchParams);
  if (!nav.legacyBotChat) return null;
  const { bot, session, item } = nav.legacyBotChat;

  const pluginEnabled = await isOrcaPluginEnabled(client);
  const sessionRow = session
    ? await client.orcaSession.findUnique({
        where: { id: session },
        select: { botId: true, hostId: true, instanceId: true, sessionKind: true },
      })
    : null;

  let botId = bot ?? null;
  if (!botId && sessionRow) botId = sessionRow.botId ?? null;

  const visibleId = botId && pluginEnabled ? visibleBotId(await loadVisibleBotIds(client, user.id, [botId]), botId) : null;
  if (visibleId) {
    const validSession = sessionRow?.botId === visibleId ? session ?? null : null;
    return orcaBotChatHref(visibleId, { session: validSession, item: item ?? null });
  }
  // 无 bot 的会话（工作台 agent / worker 会话）：只有所有权范围内可读者才保留只读抽屉深链
  if (!bot && sessionRow && !sessionRow.botId && sessionRow.sessionKind !== "worker_dispatch" && pluginEnabled) {
    const scope = await loadOwnershipScope(client, user);
    if (scope.ownedHostIds.has(sessionRow.hostId)) return `/orca?tab=overview&session=${encodeURIComponent(session!)}`;
  }
  return "/orca";
}
