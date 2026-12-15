/**
 * Orca v4 Bot 会话分组服务（仅 orca:admin 可见）：
 * 按 主会话（home）/ 话题（topics，默认严格排除折叠态（硬关闭 closed / archived 与标签页关闭 inactive，大小写与空白不敏感），支持 includeClosed / onlyClosed / state=all|closed&cursor= 懒加载）/ 群组（groups）分组，
 * 并关联本会话的待拍板状态（pendingDecision）与事项编号（itemNumbers）。
 */
import { visibleBotId, visibleBotName, type VisibleBotId, type VisibleBotName } from "@/lib/orca/visible-bot-shared";
import type { DbClient } from "@/lib/db";
import type { OrcaActor } from "../guard";
import { assertOrcaBotCapability } from "../ownership";
import { cleanRequired, cleanText } from "./access";
import { compareIdBytes, isFoldedTopicState, isHardClosedChatState, isInactiveChatState, normalizeChatState } from "./chat-state";
import { itemStatusKey } from "./view-helpers";

export { compareIdBytes, isFoldedTopicState, isHardClosedChatState, isInactiveChatState, normalizeChatState };
export { isClosedChatState } from "./chat-state";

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
  botId: VisibleBotId;
  botName: VisibleBotName;
  home: BotChatRowDTO[];
  topics: BotChatRowDTO[];
  groups: BotChatRowDTO[];
  closedTopicCount: number;
  inactiveTopicCount: number;
  archivedTopicCount: number;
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

/** 分页条数统一整数归一化：非数字回落默认值，向下取整后钳位到 [1, max]（`limit=1.5` 与 `limit=1` 完全等价）。 */
export function normalizePageLimit(raw: unknown, fallback: number, max: number): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" && raw.trim() ? Number(raw) : NaN;
  const v = Number.isFinite(n) ? Math.floor(n) : fallback;
  return Math.max(1, Math.min(max, v));
}

/** 解析 Bot 话题列表查询模式：onlyClosed / state=closed > includeClosed / state=all > 默认仅未关闭（open）。 */
export function resolveBotChatStateMode(input: ListBotChatsInput): "open" | "all" | "closed" {
  if (input.onlyClosed === true || input.state === "closed") return "closed";
  if (input.includeClosed === true || input.state === "all") return "all";
  return "open";
}

/** 按 lastActivityAt desc, id asc（字节序，与游标 `>` 比较完全一致）确定性排序。 */
export function sortBotSessions<T extends Pick<BotSessionPartitionRow, "id" | "lastActivityAt">>(sessions: readonly T[]): T[] {
  return [...sessions].sort(
    (a, b) => b.lastActivityAt.getTime() - a.lastActivityAt.getTime() || compareIdBytes(a.id, b.id),
  );
}

/** 游标过滤：严格位于 `<ts>|<id>` 之后（与 sortBotSessions 同一全序，同时间戳桶内按字节序推进，零漏行）。 */
export function isAfterBotChatCursor(s: Pick<BotSessionPartitionRow, "id" | "lastActivityAt">, cursor: string | null | undefined): boolean {
  if (!cursor) return true;
  const sep = cursor.indexOf("|");
  if (sep <= 0) return true;
  const ts = Number(cursor.slice(0, sep));
  const id = cursor.slice(sep + 1);
  if (!Number.isFinite(ts) || !id) return true;
  const t = s.lastActivityAt.getTime();
  return t < ts || (t === ts && compareIdBytes(s.id, id) > 0);
}

/**
 * 统一 Bot 会话去重、排序与分组口径（供 listBotChats 与 getV3Bot 共用）：
 * - 按 lastActivityAt desc, id asc（字节序）稳定排序；
 * - 按 orcaSessionId 去重（同一 Bot 不重复展示同一底层会话）：状态分层权重 closed(2) > inactive(1) > active(0)，
 *   仅当候选副本权重更高时才替换代表行，绝不让较新的旧缓存副本遮蔽更重分层的状态；
 * - 拆分 home / openTopics / closedTopics（折叠 = inactive + 硬关闭）/ openGroupRows / closedGroupRows，
 *   并输出准确的 closedTopicCount（= 折叠总数，口径不变）与 inactiveTopicCount / archivedTopicCount。
 */
export function partitionBotSessions<T extends BotSessionPartitionRow>(sessions: readonly T[]) {
  const sorted = sortBotSessions(sessions);

  const stateRank = (state: string) => (isHardClosedChatState(state) ? 2 : isInactiveChatState(state) ? 1 : 0);
  const dedupedByOrcaId = new Map<string, T>();
  for (const s of sorted) {
    const cur = dedupedByOrcaId.get(s.orcaSessionId);
    if (!cur) dedupedByOrcaId.set(s.orcaSessionId, s);
    else if (stateRank(s.state) > stateRank(cur.state)) dedupedByOrcaId.set(s.orcaSessionId, s);
  }
  const deduped = sortBotSessions([...dedupedByOrcaId.values()]);

  const home: T[] = [];
  const openTopics: T[] = [];
  const closedTopics: T[] = [];
  const allTopics: T[] = [];
  const openGroupRows: T[] = [];
  const closedGroupRows: T[] = [];
  const allGroupRows: T[] = [];

  for (const s of deduped) {
    const closed = isFoldedTopicState(s.state);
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
    inactiveTopicCount: closedTopics.filter((s) => isInactiveChatState(s.state)).length,
    archivedTopicCount: closedTopics.filter((s) => isHardClosedChatState(s.state)).length,
  };
}

/**
 * 全量轻量加载某 Bot 的会话分区行（不截断，仅取分区所需的窄字段）：
 * closedTopicCount 与游标分页都基于完整集合计算，开放话题再多也不会让关闭计数失真或深页漏行。
 */
export async function loadBotSessionPartitionRows(client: DbClient, botId: string): Promise<BotSessionPartitionRow[]> {
  return client.orcaSession.findMany({
    where: { botId },
    orderBy: [{ lastActivityAt: "desc" }, { id: "asc" }],
    select: {
      id: true,
      orcaSessionId: true,
      state: true,
      isHomeChat: true,
      chatKind: true,
      groupKey: true,
      lastActivityAt: true,
    },
  });
}

export async function listBotChats(
  client: DbClient,
  user: OrcaActor,
  botId: string,
  input: ListBotChatsInput = {},
): Promise<BotChatsGroupDTO> {
  const { visible } = await assertOrcaBotCapability(client, user, botId, "view", `v4_bot_chats:${botId}`);

  const bot = await client.orcaBot.findUniqueOrThrow({
    where: { id: botId },
    select: { id: true, name: true },
  });

  const stateMode = resolveBotChatStateMode(input);
  const limit = normalizePageLimit(input.limit, 30, 100);

  const [allSessions, botItems] = await Promise.all([
    loadBotSessionPartitionRows(client, bot.id),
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

  const sourceTopics =
    stateMode === "open"
      ? partitioned.openTopics
      : stateMode === "closed"
        ? partitioned.closedTopics
        : partitioned.allTopics;
  const filteredTopics = input.cursor ? sourceTopics.filter((s) => isAfterBotChatCursor(s, input.cursor)) : sourceTopics;

  const pageTopics = filteredTopics.slice(0, limit);
  const lastTopic = pageTopics.length === limit && filteredTopics.length > limit ? pageTopics[pageTopics.length - 1] : null;
  const nextCursor = lastTopic ? `${lastTopic.lastActivityAt.getTime()}|${lastTopic.id}` : null;

  const groupSource =
    stateMode === "open"
      ? partitioned.openGroupRows
      : stateMode === "closed"
        ? partitioned.closedGroupRows
        : partitioned.allGroupRows;
  const groupsMap = new Map<string, BotSessionPartitionRow>();
  for (const s of groupSource) {
    const key = s.groupKey ?? s.orcaSessionId;
    if (!groupsMap.has(key)) groupsMap.set(key, s);
  }
  const groupRows = [...groupsMap.values()];

  // 仅为本页实际展示的行补拉标题与摘要（宽字段），避免全量加载长文本
  const shownIds = [...new Set([...partitioned.home, ...pageTopics, ...groupRows].map((s) => s.id))];
  const details = shownIds.length
    ? await client.orcaSession.findMany({
        where: { id: { in: shownIds } },
        select: { id: true, title: true, lastSaid: true },
      })
    : [];
  const detailById = new Map(details.map((d) => [d.id, d]));

  const toRow = (s: BotSessionPartitionRow, kind: BotChatRowDTO["kind"]): BotChatRowDTO => {
    const pendingCount = pendingByChat.get(s.orcaSessionId) ?? 0;
    const d = detailById.get(s.id);
    return {
      sessionId: s.id,
      orcaSessionId: s.orcaSessionId,
      title: cleanRequired(d?.title ?? ""),
      kind,
      state: normalizeChatState(s.state),
      lastActivityAt: s.lastActivityAt.toISOString(),
      lastSaid: cleanText(d?.lastSaid ?? null)?.slice(0, 200) ?? null,
      pendingDecision: pendingCount > 0,
      pendingCount,
      itemNumbers: numbersByChat.get(s.orcaSessionId) ?? [],
    };
  };

  return {
    botId: visibleBotId(visible, bot.id)!,
    botName: visibleBotName(visible, bot.id, cleanRequired(bot.name))!,
    home: partitioned.home.map((s) => toRow(s, "home")),
    topics: pageTopics.map((s) => toRow(s, "topic")),
    groups: groupRows.map((s) => toRow(s, "group")),
    closedTopicCount: partitioned.closedTopicCount,
    inactiveTopicCount: partitioned.inactiveTopicCount,
    archivedTopicCount: partitioned.archivedTopicCount,
    nextCursor,
  };
}

export const listV3BotChats = listBotChats;
