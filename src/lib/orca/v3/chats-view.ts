/**
 * Orca v4 Bot 会话分组服务（仅 orca:admin 可见）：
 * 按 主会话（home）/ 话题（topics，默认仅未关闭，支持 ?state=all|closed&cursor= 懒加载）/ 群组（groups）分组，
 * 并关联本会话的待拍板状态（pendingDecision）与事项编号（itemNumbers）。
 */
import type { DbClient } from "@/lib/db";
import { assertOrcaAdmin, assertOrcaPluginEnabled, OrcaPluginError, type OrcaActor } from "../guard";
import { cleanRequired, cleanText } from "./access";
import { itemStatusKey } from "./view-helpers";

export type BotChatRowDTO = {
  sessionId: string;
  orcaSessionId: string;
  title: string;
  kind: "home" | "topic" | "group";
  state: string;
  lastActivityAt: string;
  lastSaid: string | null;
  pendingDecision: boolean;
  pendingCount: number;
  itemNumbers: number[];
};

export type BotChatsGroupDTO = {
  botId: string;
  botName: string;
  home: BotChatRowDTO[];
  topics: BotChatRowDTO[];
  groups: BotChatRowDTO[];
  closedTopicCount: number;
  nextCursor: string | null;
};

export type ListBotChatsInput = {
  state?: "open" | "all" | "closed";
  cursor?: string | null;
  limit?: number;
};

export async function listBotChats(
  client: DbClient,
  user: OrcaActor,
  botId: string,
  input: ListBotChatsInput = {},
): Promise<BotChatsGroupDTO> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, user, `v4_bot_chats:${botId}`);

  const bot = await client.orcaBot.findUnique({
    where: { id: botId },
    select: { id: true, name: true },
  });
  if (!bot) throw new OrcaPluginError(404, "not_found", "Bot 不存在");

  const stateMode = input.state === "all" || input.state === "closed" ? input.state : "open";
  const limit = Math.max(1, Math.min(100, input.limit ?? 30));

  const [allSessions, botItems] = await Promise.all([
    client.orcaSession.findMany({
      where: { botId: bot.id },
      orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
      take: 600,
      select: {
        id: true,
        orcaSessionId: true,
        title: true,
        state: true,
        isHomeChat: true,
        chatKind: true,
        groupKey: true,
        lastSaid: true,
        lastActivityAt: true,
      },
    }),
    client.orcaBotItem.findMany({
      where: { botId: bot.id, chatOrcaId: { not: null } },
      select: { chatOrcaId: true, number: true, status: true },
      orderBy: { updatedAt: "desc" },
      take: 500,
    }),
  ]);

  // 按 orcaSessionId 聚合待拍板状态与关联事项编号
  const pendingByChat = new Map<string, number>();
  const numbersByChat = new Map<string, number[]>();
  for (const it of botItems) {
    if (!it.chatOrcaId) continue;
    if (itemStatusKey(it.status) === "needs_you") {
      pendingByChat.set(it.chatOrcaId, (pendingByChat.get(it.chatOrcaId) ?? 0) + 1);
    }
    if (it.number !== null) {
      const nums = numbersByChat.get(it.chatOrcaId) ?? [];
      if (!nums.includes(it.number) && nums.length < 10) nums.push(it.number);
      numbersByChat.set(it.chatOrcaId, nums);
    }
  }

  // 按 orcaSessionId 去重（同一 Bot 不重复展示同一底层会话）
  const dedupedByOrcaId = new Map<string, (typeof allSessions)[number]>();
  for (const s of allSessions) {
    if (!dedupedByOrcaId.has(s.orcaSessionId)) dedupedByOrcaId.set(s.orcaSessionId, s);
  }
  const uniqueSessions = [...dedupedByOrcaId.values()];

  const toRow = (s: (typeof uniqueSessions)[number], kind: BotChatRowDTO["kind"]): BotChatRowDTO => {
    const pendingCount = pendingByChat.get(s.orcaSessionId) ?? 0;
    return {
      sessionId: s.id,
      orcaSessionId: s.orcaSessionId,
      title: cleanRequired(s.title),
      kind,
      state: s.state,
      lastActivityAt: s.lastActivityAt.toISOString(),
      lastSaid: cleanText(s.lastSaid)?.slice(0, 200) ?? null,
      pendingDecision: pendingCount > 0,
      pendingCount,
      itemNumbers: numbersByChat.get(s.orcaSessionId) ?? [],
    };
  };

  const home: BotChatRowDTO[] = [];
  const allTopics: (typeof uniqueSessions)[number][] = [];
  const groupsMap = new Map<string, (typeof uniqueSessions)[number]>();

  for (const s of uniqueSessions) {
    if (s.isHomeChat) {
      home.push(toRow(s, "home"));
    } else if (s.chatKind === "group" || s.groupKey) {
      const key = s.groupKey ?? s.orcaSessionId;
      if (!groupsMap.has(key)) groupsMap.set(key, s);
    } else {
      allTopics.push(s);
    }
  }

  const closedTopicCount = allTopics.filter((s) => s.state === "closed").length;

  let filteredTopics =
    stateMode === "open"
      ? allTopics.filter((s) => s.state !== "closed")
      : stateMode === "closed"
        ? allTopics.filter((s) => s.state === "closed")
        : allTopics;

  if (input.cursor) {
    const [tsRaw, id] = input.cursor.split("|");
    const ts = Number(tsRaw);
    if (Number.isFinite(ts) && id) {
      filteredTopics = filteredTopics.filter(
        (s) => s.lastActivityAt.getTime() < ts || (s.lastActivityAt.getTime() === ts && s.id > id),
      );
    }
  }

  const pageTopics = filteredTopics.slice(0, limit);
  const lastTopic = pageTopics.length === limit && filteredTopics.length > limit ? pageTopics[pageTopics.length - 1] : null;
  const nextCursor = lastTopic ? `${lastTopic.lastActivityAt.getTime()}|${lastTopic.id}` : null;

  const groups = [...groupsMap.values()].map((s) => toRow(s, "group"));

  return {
    botId: bot.id,
    botName: cleanRequired(bot.name),
    home,
    topics: pageTopics.map((s) => toRow(s, "topic")),
    groups,
    closedTopicCount,
    nextCursor,
  };
}
