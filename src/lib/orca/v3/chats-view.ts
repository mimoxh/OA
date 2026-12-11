/**
 * Orca v4 Bot 会话分组服务（仅 orca:admin 可见）：
 * 按 主会话（home）/ 话题（topics，默认严格排除 state === "closed"，支持 includeClosed / onlyClosed / state=all|closed&cursor= 懒加载）/ 群组（groups）分组，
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
  includeClosed?: boolean;
  onlyClosed?: boolean;
  cursor?: string | null;
  limit?: number;
};

export type BotSessionPartitionRow = {
  id: string;
  orcaSessionId: string;
  state: string;
  isHomeChat: boolean;
  chatKind: string | null;
  groupKey: string | null;
  lastActivityAt: Date;
};

/** 判定会话是否已在 Orca 中关闭。 */
export function isClosedChatState(state: string | null | undefined): boolean {
  return typeof state === "string" && state.trim().toLowerCase() === "closed";
}

/** 解析 Bot 话题列表查询模式：onlyClosed / state=closed > includeClosed / state=all > 默认仅未关闭（open）。 */
export function resolveBotChatStateMode(input: ListBotChatsInput): "open" | "all" | "closed" {
  if (input.onlyClosed === true || input.state === "closed") return "closed";
  if (input.includeClosed === true || input.state === "all") return "all";
  return "open";
}

/**
 * 统一 Bot 会话去重、排序与分组口径（供 listBotChats 与 getV3Bot 共用）：
 * - 按 lastActivityAt desc, id asc 稳定排序；
 * - 按 orcaSessionId 去重（同一 Bot 不重复展示同一底层会话）；
 * - 拆分 home / openTopics / closedTopics / openGroupRows / closedGroupRows，并输出准确的 closedTopicCount。
 */
export function partitionBotSessions<T extends BotSessionPartitionRow>(sessions: readonly T[]) {
  const sorted = [...sessions].sort(
    (a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime() || a.id.localeCompare(b.id),
  );

  const dedupedByOrcaId = new Map<string, T>();
  for (const s of sorted) {
    if (!dedupedByOrcaId.has(s.orcaSessionId)) dedupedByOrcaId.set(s.orcaSessionId, s);
  }

  const home: T[] = [];
  const openTopics: T[] = [];
  const closedTopics: T[] = [];
  const allTopics: T[] = [];
  const openGroupRows: T[] = [];
  const closedGroupRows: T[] = [];
  const allGroupRows: T[] = [];

  for (const s of dedupedByOrcaId.values()) {
    const closed = isClosedChatState(s.state);
    if (s.isHomeChat) {
      home.push(s);
    } else if (s.chatKind === "group" || s.groupKey) {
      allGroupRows.push(s);
      if (closed) closedGroupRows.push(s);
      else openGroupRows.push(s);
    } else {
      allTopics.push(s);
      if (closed) closedTopics.push(s);
      else openTopics.push(s);
    }
  }

  return {
    home,
    openTopics,
    closedTopics,
    allTopics,
    openGroupRows,
    closedGroupRows,
    allGroupRows,
    closedTopicCount: closedTopics.length,
  };
}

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

  const stateMode = resolveBotChatStateMode(input);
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

  const partitioned = partitionBotSessions(allSessions);

  const toRow = (s: (typeof allSessions)[number], kind: BotChatRowDTO["kind"]): BotChatRowDTO => {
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

  let filteredTopics =
    stateMode === "open"
      ? partitioned.openTopics
      : stateMode === "closed"
        ? partitioned.closedTopics
        : partitioned.allTopics;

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

  const groupSource =
    stateMode === "open"
      ? partitioned.openGroupRows
      : stateMode === "closed"
        ? partitioned.closedGroupRows
        : partitioned.allGroupRows;
  const groupsMap = new Map<string, (typeof allSessions)[number]>();
  for (const s of groupSource) {
    const key = s.groupKey ?? s.orcaSessionId;
    if (!groupsMap.has(key)) groupsMap.set(key, s);
  }
  const groups = [...groupsMap.values()].map((s) => toRow(s, "group"));

  return {
    botId: bot.id,
    botName: cleanRequired(bot.name),
    home: partitioned.home.map((s) => toRow(s, "home")),
    topics: pageTopics.map((s) => toRow(s, "topic")),
    groups,
    closedTopicCount: partitioned.closedTopicCount,
    nextCursor,
  };
}

export const listV3BotChats = listBotChats;
