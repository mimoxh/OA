import type { Conversation, ConversationMember, Message, Prisma, User } from "@/generated/prisma/client";
import { db, type DbClient } from "@/lib/db";
import { BIZ_META, isBizType } from "./biz-meta";
import { BOTS, type BotKey } from "./bots";
import { botKindOf, type BotKind } from "@/lib/ai/shared";
import { getRemark, getRemarkMap, remarkTargetIdsMatching } from "./remarks";
import type { ConversationDTO, MessageDTO, MessagePageContext, MessageSearchHit, ReactionGroup, UserLite } from "./types";
import { accessibleOrcaBotIds, isOrcaDirectAllowed, loadOrcaDmBotMeta, loadOrcaDmPreviews, resolveOrcaVirtualPeers } from "@/lib/orca/im-dm";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { canAccessOrcaNativeGroup, orcaBotCapabilityWhere, orcaBotsAudienceIds } from "@/lib/orca/ownership";
import {
  branchVisibleWhere,
  branchVisibleWhereFor,
  isBranchVisible,
  isHiddenOrcaMember,
  loadHiddenBranchStats,
  orcaMembersOf,
  viewerVisibleOrcaBotIds,
  type HiddenBranchStats,
} from "@/lib/orca/group-branch";

const GROUP_COLORS = ["#e16b16", "#d44c8a", "#2383e2", "#448361", "#9065b0", "#cb912f", "#337ea9"];

const liteUser = { id: true, name: true, avatarColor: true } as const;
export const userLiteSelect = liteUser;
const peerSelect = { ...liteUser, isBot: true, aiAgent: { select: { provider: { select: { kind: true } } } }, orcaVirtualBot: { select: { botId: true } } } as const;

export type MemberRow = ConversationMember & { user?: Pick<User, "id" | "name" | "avatarColor"> };
export type MessageRow = Message & { sender?: Pick<User, "id" | "name" | "avatarColor"> | null };

function groupColor(id: string) {
  let h = 0;
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) | 0;
  return GROUP_COLORS[Math.abs(h) % GROUP_COLORS.length];
}

export function toConversationDTO(
  member: ConversationMember,
  conv: Conversation,
  info: {
    memberCount: number;
    peer?: (Pick<User, "id" | "name" | "avatarColor"> & { isBot?: boolean; aiAgent?: { provider: { kind: string } } | null; orcaVirtualBot?: { botId: string } | null }) | null;
    peerLastReadSeq?: number | null;
    peerRemark?: string | null;
  },
  lastMessage: (Message & { sender?: Pick<User, "name"> | null }) | null,
): ConversationDTO {
  const me = member;
  let name = conv.name ?? "群聊";
  let avatarColor = groupColor(conv.id);
  let peerId: string | null = null;
  let peerRemark: string | null = null;
  let peerLastReadSeq: number | null = null;
  let peerIsBot = false;
  let peerBotKind: BotKind | null = null;
  if (conv.type === "DIRECT") {
    peerId = info.peer?.id ?? null;
    peerIsBot = !!info.peer?.isBot;
    peerBotKind = info.peer ? botKindOf(info.peer) : null;
    peerLastReadSeq = info.peerLastReadSeq ?? 0;
    peerRemark = info.peer ? (info.peerRemark ?? null) : null;
    name = info.peer?.name ?? "已注销用户";
    avatarColor = info.peer?.avatarColor ?? "#787774";
  } else if (conv.type === "BOT") {
    const bot = BOTS[(conv.botKey ?? "system") as BotKey] ?? BOTS.system;
    name = bot.name;
    avatarColor = bot.color;
  }
  const bizType = isBizType(conv.bizType) ? conv.bizType : null;
  const bizId = bizType && conv.bizId ? conv.bizId : null;
  const bizMeta = bizType ? BIZ_META[bizType] : null;
  const lm = lastMessage;
  return {
    id: conv.id,
    type: conv.type,
    name,
    peerRemark,
    avatarColor,
    botKey: conv.botKey,
    bizType,
    bizId,
    bizHref: bizMeta && bizId ? bizMeta.href(bizId) : null,
    bizLabel: bizMeta ? bizMeta.detailLabel : null,
    peerId,
    peerLastReadSeq,
    peerIsBot,
    peerBotKind,
    memberCount: info.memberCount,
    role: member.role,
    lastSeq: conv.lastSeq,
    lastReadSeq: me.lastReadSeq,
    unread: Math.max(0, conv.lastSeq - me.lastReadSeq),
    pinned: me.pinned,
    muted: me.muted,
    lastMessage: lm
      ? {
          seq: lm.seq,
          type: lm.type,
          text: lm.recalledAt ? "" : lm.text,
          senderId: lm.senderId ?? null,
          senderName: lm.sender?.name ?? null,
          recalled: !!lm.recalledAt,
          createdAt: lm.createdAt.toISOString(),
        }
      : null,
    lastMessageAt: conv.lastMessageAt?.toISOString() ?? null,
    createdAt: conv.createdAt.toISOString(),
    ...(conv.studio ? { studio: true } : {}),
  };
}

type ReplyRow = { id: string; seq: number; senderId: string | null; text: string; recalledAt: Date | null; sender: { name: string } | null };

export function messageDTO(
  msg: MessageRow,
  replyTo: MessageDTO["replyTo"],
  extra?: { reactions?: ReactionGroup[]; threadParticipants?: UserLite[] },
): MessageDTO {
  const recalled = !!msg.recalledAt;
  let content: unknown | null = null;
  if (!recalled) {
    try {
      content = JSON.parse(msg.content);
    } catch {
      content = null;
    }
  }
  let mentions: string[] = [];
  let links: MessageDTO["links"] = [];
  try {
    mentions = JSON.parse(msg.mentions);
  } catch {}
  try {
    links = JSON.parse(msg.links);
  } catch {}
  return {
    id: msg.id,
    conversationId: msg.conversationId,
    seq: msg.seq,
    type: msg.type,
    sender: msg.sender ? { id: msg.sender.id, name: msg.sender.name, avatarColor: msg.sender.avatarColor } : null,
    content,
    text: recalled ? "" : msg.text,
    mentions,
    links,
    replyTo,
    clientMsgId: msg.clientMsgId,
    recalled,
    editedAt: recalled ? null : (msg.editedAt?.toISOString() ?? null),
    reactions: recalled ? [] : (extra?.reactions ?? []),
    threadRootId: msg.threadRootId ?? null,
    threadCount: msg.threadCount ?? 0,
    threadLastAt: msg.threadLastAt?.toISOString() ?? null,
    threadParticipants: extra?.threadParticipants ?? [],
    ...(msg.pageContext ? { pageContext: parsePageContext(msg.pageContext) } : {}),
    ...(msg.orcaBranchBotId ? { orcaBranch: true as const } : {}),
    createdAt: msg.createdAt.toISOString(),
  };
}

function parsePageContext(json: string): MessagePageContext | null {
  try {
    const v = JSON.parse(json) as Partial<MessagePageContext>;
    if (typeof v?.entityType !== "string" || typeof v.label !== "string") return null;
    return { route: String(v.route ?? ""), entityType: v.entityType, entityId: typeof v.entityId === "string" ? v.entityId : null, label: v.label, emoji: String(v.emoji ?? "📎") };
  } catch {
    return null;
  }
}

export async function hydrateMessages(client: DbClient, rows: MessageRow[]): Promise<MessageDTO[]> {
  if (!rows.length) return [];
  const ids = rows.map((r) => r.id);
  const replyIds = [...new Set(rows.map((r) => r.replyToId).filter((x): x is string => !!x))];
  const threadRoots = rows.filter((r) => r.threadCount > 0 && !r.threadRootId).map((r) => r.id);

  const [replyTargets, reactionRows, threadReplyRows] = await Promise.all([
    replyIds.length
      ? client.message.findMany({
          where: { id: { in: replyIds } },
          select: { id: true, seq: true, senderId: true, text: true, recalledAt: true, sender: { select: { name: true } } },
        })
      : Promise.resolve([]),
    client.messageReaction.findMany({
      where: { messageId: { in: ids } },
      orderBy: { createdAt: "asc" },
      include: { user: { select: liteUser } },
    }),
    threadRoots.length
      ? client.message.findMany({
          where: { threadRootId: { in: threadRoots }, recalledAt: null, senderId: { not: null } },
          orderBy: { seq: "desc" },
          select: { threadRootId: true, sender: { select: liteUser } },
          take: threadRoots.length * 10,
        })
      : Promise.resolve([]),
  ]);

  const replyMap = new Map<string, ReplyRow>();
  for (const t of replyTargets) replyMap.set(t.id, t as ReplyRow);

  const reactionMap = new Map<string, ReactionGroup[]>();
  for (const r of reactionRows) {
    let groups = reactionMap.get(r.messageId);
    if (!groups) {
      groups = [];
      reactionMap.set(r.messageId, groups);
    }
    let g = groups.find((x) => x.emoji === r.emoji);
    if (!g) {
      g = { emoji: r.emoji, users: [] };
      groups.push(g);
    }
    g.users.push({ id: r.user.id, name: r.user.name, avatarColor: r.user.avatarColor });
  }

  const participantMap = new Map<string, UserLite[]>();
  for (const tr of threadReplyRows) {
    if (!tr.threadRootId || !tr.sender) continue;
    let list = participantMap.get(tr.threadRootId);
    if (!list) {
      list = [];
      participantMap.set(tr.threadRootId, list);
    }
    if (list.length < 3 && !list.some((u) => u.id === tr.sender!.id)) {
      list.push({ id: tr.sender.id, name: tr.sender.name, avatarColor: tr.sender.avatarColor });
    }
  }

  return rows.map((r) => {
    const t = r.replyToId ? replyMap.get(r.replyToId) : undefined;
    const replyTo = t
      ? { id: t.id, seq: t.seq, senderId: t.senderId ?? null, senderName: t.sender?.name ?? null, text: t.recalledAt ? "" : t.text, recalled: !!t.recalledAt }
      : null;
    return messageDTO(r, replyTo, {
      reactions: reactionMap.get(r.id) ?? [],
      threadParticipants: participantMap.get(r.id) ?? [],
    });
  });
}

export async function toMessageDTO(client: DbClient, msg: MessageRow): Promise<MessageDTO> {
  const [dto] = await hydrateMessages(client, [msg]);
  return dto;
}

/** 会话成员 ids（service / 路由共用） */
export async function conversationUserIds(client: DbClient, conversationId: string): Promise<string[]> {
  const rows = await client.conversationMember.findMany({ where: { conversationId }, select: { userId: true } });
  return rows.map((r) => r.userId);
}

/**
 * v5 #15：viewer 看不到的私密支线消息不计未读，会话的最后序号 / 时间取最后一条可见消息，
 * 这样客户端按 lastSeq - lastReadSeq 推算的未读也不会把看不到的消息算进去（遇到序号缺口时客户端重新拉取会话摘要）。
 */
function applyHiddenBranchStats(dto: ConversationDTO, member: { lastReadSeq: number }, stats: HiddenBranchStats | undefined) {
  if (!stats) return;
  dto.unread = Math.max(0, dto.lastSeq - member.lastReadSeq - stats.hiddenUnread);
  dto.lastSeq = stats.lastVisibleSeq;
  dto.lastMessageAt = stats.lastVisibleAt?.toISOString() ?? null;
}

export async function listConversations(userId: string, client: DbClient = db): Promise<ConversationDTO[]> {
  const remarksP = getRemarkMap(client, userId);
  // v5 #14 / #15：viewer 能看到的私有 Orca Bot（群成员、私密支线消息的可见性都以此为准；插件关闭时为空）
  const viewerBots = await viewerVisibleOrcaBotIds(client, userId);
  const rows = await client.conversationMember.findMany({
    // AI Studio 侧栏的情境会话只在侧栏里按话题列出，不进普通 IM 会话列表
    where: { userId, conversation: { studio: false } },
    include: {
      conversation: {
        include: {
          _count: { select: { members: true } },
          // 单聊只需对端 1 行（群聊该行结果不使用）
          members: { where: { userId: { not: userId } }, take: 1, include: { user: { select: peerSelect } } },
          messages: { where: branchVisibleWhere(viewerBots), orderBy: { seq: "desc" }, take: 1, include: { sender: { select: { name: true } } } },
          orcaNativeGroup: { select: { id: true, ownerUserId: true } },
        },
      },
    },
  });
  const remarks = await remarksP;
  // Orca 原生群聊：插件开启且本人是群组所有者才出现（成员行本身不构成可见性）
  const orcaPluginOn = rows.some((m) => m.conversation.orcaNativeGroup) ? await isOrcaPluginEnabled(client) : true;
  // Orca Bot 单聊：批量化可见性门控（插件关闭或未授权者一律不可见）与 DTO 装配
  const directPeerIds = rows.filter((m) => m.conversation.type === "DIRECT").map((m) => m.conversation.members[0]?.userId).filter((x): x is string => !!x);
  const orcaPeerMap = await resolveOrcaVirtualPeers(client, [...new Set(directPeerIds)]);
  let orcaAllowed = new Set<string>();
  let orcaMeta = new Map<string, import("@/lib/orca/im-dm").OrcaDmBotMeta>();
  let orcaPreviews = new Map<string, { preview: string | null; lastMessageAt: Date | null }>();
  if (orcaPeerMap.size) {
    const botIds = [...new Set(orcaPeerMap.values())];
    [orcaAllowed, orcaMeta, orcaPreviews] = await Promise.all([
      accessibleOrcaBotIds(client, userId, botIds),
      loadOrcaDmBotMeta(client, botIds),
      loadOrcaDmPreviews(client, botIds),
    ]);
  }
  const visibleRows = rows.filter((m) => {
    const nativeGroup = m.conversation.orcaNativeGroup;
    if (nativeGroup) return orcaPluginOn && canAccessOrcaNativeGroup(nativeGroup, { id: userId });
    if (m.conversation.type !== "DIRECT") return true;
    const peerId = m.conversation.members[0]?.userId;
    const botId = peerId ? orcaPeerMap.get(peerId) : undefined;
    return !botId || orcaAllowed.has(botId);
  });
  // v5 #14：群里的私有 Orca Bot 不计入看不到它的人的成员数
  const groupRows = visibleRows.filter((m) => m.conversation.type === "GROUP");
  const [orcaByConv, hiddenBranches] = await Promise.all([
    orcaMembersOf(client, groupRows.map((m) => m.conversationId)),
    loadHiddenBranchStats(client, userId, groupRows.map((m) => ({ conversationId: m.conversationId, lastReadSeq: m.lastReadSeq })), viewerBots),
  ]);
  const hiddenMemberCount = (conversationId: string) => {
    const orca = orcaByConv.get(conversationId);
    return orca ? [...orca.keys()].filter((uid) => isHiddenOrcaMember(uid, orca, viewerBots)).length : 0;
  };
  const list = visibleRows.map((m) => {
    const peerMember = m.conversation.members[0];
    const dto = toConversationDTO(
      m,
      m.conversation,
      {
        memberCount: m.conversation._count.members - hiddenMemberCount(m.conversationId),
        peer: peerMember?.user ?? null,
        peerLastReadSeq: peerMember?.lastReadSeq ?? null,
        peerRemark: peerMember ? (remarks[peerMember.userId] ?? null) : null,
      },
      m.conversation.messages[0] ?? null,
    );
    if (m.conversation.orcaNativeGroup) dto.orcaGroup = { groupId: m.conversation.orcaNativeGroup.id };
    applyHiddenBranchStats(dto, m, hiddenBranches.get(m.conversationId));
    const orcaBotId = m.conversation.type === "DIRECT" && peerMember ? orcaPeerMap.get(peerMember.userId) : undefined;
    if (orcaBotId) {
      const meta = orcaMeta.get(orcaBotId);
      const pv = orcaPreviews.get(orcaBotId);
      if (meta) {
        dto.orca = {
          botId: meta.botId,
          botName: meta.botName,
          online: meta.online,
          pendingDecisionCount: meta.pendingDecisionCount,
          isOwner: meta.ownerUserId === userId,
          preview: pv?.preview ?? null,
        };
        // Orca DM 不含 IM 消息：列表预览取自最近会话动态
        dto.lastMessage = null;
        dto.unread = 0;
        if (pv?.lastMessageAt) dto.lastMessageAt = pv.lastMessageAt.toISOString();
      }
    }
    return { member: m, conv: m.conversation, dto };
  });
  return list
    .filter((x) => !x.member.hidden || x.dto.unread > 0)
    .sort(
      (a, b) =>
        Number(b.dto.pinned) - Number(a.dto.pinned) ||
        (b.dto.lastMessageAt ?? "").localeCompare(a.dto.lastMessageAt ?? "") ||
        b.dto.createdAt.localeCompare(a.dto.createdAt),
    )
    .map((x) => x.dto);
}

/** 群成员：私有 Orca Bot 成员（只对能 view 它的人出现）带 orcaBot */
export type GroupMemberDTO = UserLite & { role: string; lastReadSeq: number; orcaBot?: { botId: string; canRemove: boolean } };

export async function getConversation(
  userId: string,
  conversationId: string,
  client: DbClient = db,
): Promise<{ conversation: ConversationDTO; members: GroupMemberDTO[] | null } | null> {
  const viewerBots = await viewerVisibleOrcaBotIds(client, userId);
  const member = await client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
    include: {
      conversation: {
        include: {
          members: { include: { user: { select: peerSelect } } },
          messages: { where: branchVisibleWhere(viewerBots), orderBy: { seq: "desc" }, take: 1, include: { sender: { select: { name: true } } } },
          orcaNativeGroup: { select: { id: true } },
        },
      },
    },
  });
  if (!member) return null;
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) return null;
  const conv = member.conversation;
  const peerMember = conv.members.find((m) => m.userId !== userId) ?? null;
  const peerRemark = conv.type === "DIRECT" ? await getRemark(client, userId, peerMember?.userId) : null;
  const dto = toConversationDTO(
    member,
    conv,
    {
      memberCount: conv.members.length,
      peer: peerMember?.user ?? null,
      peerLastReadSeq: peerMember?.lastReadSeq ?? null,
      peerRemark,
    },
    conv.messages[0] ?? null,
  );
  if (conv.orcaNativeGroup) dto.orcaGroup = { groupId: conv.orcaNativeGroup.id };
  if (conv.type === "DIRECT" && peerMember) {
    const orcaRows = await resolveOrcaVirtualPeers(client, [peerMember.userId]);
    const orcaBotId = orcaRows.get(peerMember.userId);
    if (orcaBotId) {
      const [metaMap, pvMap] = await Promise.all([loadOrcaDmBotMeta(client, [orcaBotId]), loadOrcaDmPreviews(client, [orcaBotId])]);
      const meta = metaMap.get(orcaBotId);
      const pv = pvMap.get(orcaBotId);
      if (meta) {
        dto.orca = { botId: meta.botId, botName: meta.botName, online: meta.online, pendingDecisionCount: meta.pendingDecisionCount, isOwner: meta.ownerUserId === userId, preview: pv?.preview ?? null };
        dto.lastMessage = null;
        dto.unread = 0;
        if (pv?.lastMessageAt) dto.lastMessageAt = pv.lastMessageAt.toISOString();
      }
    }
  }
  let members: GroupMemberDTO[] | null = null;
  if (conv.type === "GROUP") {
    // v5 #14：私有 Orca Bot 成员只对能 view 该 Bot 的人出现（成员列表、@ 候选、成员数）；移出需 use 能力
    applyHiddenBranchStats(dto, member, (await loadHiddenBranchStats(client, userId, [{ conversationId, lastReadSeq: member.lastReadSeq }], viewerBots)).get(conversationId));
    const orcaMembers = (await orcaMembersOf(client, [conversationId])).get(conversationId);
    const visibleBots = viewerBots;
    const usableBots = orcaMembers?.size && visibleBots.size
      ? new Set(
          (await client.orcaBot.findMany({ where: { AND: [{ id: { in: [...visibleBots] } }, orcaBotCapabilityWhere(userId, "use")] }, select: { id: true } })).map((b) => b.id),
        )
      : new Set<string>();
    members = conv.members
      .filter((m) => !isHiddenOrcaMember(m.userId, orcaMembers, visibleBots))
      .map((m) => {
        const botId = orcaMembers?.get(m.userId);
        return {
          id: m.user!.id,
          name: m.user!.name,
          avatarColor: m.user!.avatarColor,
          role: m.role,
          lastReadSeq: m.lastReadSeq,
          ...(botId ? { orcaBot: { botId, canRemove: usableBots.has(botId) } } : {}),
        };
      });
    dto.memberCount = members.length;
  }
  return { conversation: dto, members };
}

export async function listMessages(
  userId: string,
  conversationId: string,
  opts: { before?: number; after?: number; around?: number; limit?: number },
  client: DbClient = db,
): Promise<{ messages: MessageDTO[]; hasMore: boolean; hasNewer?: boolean } | null> {
  const member = await client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  });
  if (!member) return null;
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) return null;
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const include = { sender: { select: liteUser } };
  // v5 #15：看不到的私密支线消息不出现（增量同步因此会有序号缺口，客户端按缺口补拉后自然结束）
  const visible = await branchVisibleWhereFor(client, userId);

  let rows: MessageRow[];
  let hasMore = false;
  let hasNewer = false;

  if (opts.around != null) {
    const half = Math.max(10, Math.floor(limit / 2));
    const [older, newer] = await Promise.all([
      client.message.findMany({
        where: { conversationId, threadRootId: null, seq: { lte: opts.around }, AND: [visible] },
        orderBy: { seq: "desc" },
        take: half + 1,
        include,
      }),
      client.message.findMany({
        where: { conversationId, threadRootId: null, seq: { gt: opts.around }, AND: [visible] },
        orderBy: { seq: "asc" },
        take: half + 1,
        include,
      }),
    ]);
    hasMore = older.length > half;
    hasNewer = newer.length > half;
    rows = [...older.slice(0, half).reverse(), ...newer.slice(0, half)];
  } else if (opts.after != null) {
    // 增量同步包含主消息与话题消息，确保 seq 连续无缺口
    rows = await client.message.findMany({
      where: { conversationId, seq: { gt: opts.after }, AND: [visible] },
      orderBy: { seq: "asc" },
      take: limit + 1,
      include,
    });
    hasMore = rows.length > limit;
    rows = rows.slice(0, limit);
  } else {
    rows = await client.message.findMany({
      where: { conversationId, threadRootId: null, ...(opts.before != null ? { seq: { lt: opts.before } } : {}), AND: [visible] },
      orderBy: { seq: "desc" },
      take: limit + 1,
      include,
    });
    hasMore = rows.length > limit;
    rows = rows.slice(0, limit).reverse();
  }

  const messages = await hydrateMessages(client, rows);
  return { messages, hasMore, ...(opts.around != null ? { hasNewer } : {}) };
}

export async function listThreadMessages(
  userId: string,
  conversationId: string,
  rootId: string,
  opts: { before?: number; limit?: number } = {},
  client: DbClient = db,
): Promise<{ root: MessageDTO; messages: MessageDTO[]; hasMore: boolean } | null> {
  const member = await client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  });
  if (!member) return null;
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) return null;
  const include = { sender: { select: liteUser } };
  const rootRow = await client.message.findUnique({ where: { id: rootId }, include });
  if (!rootRow || rootRow.conversationId !== conversationId || rootRow.threadRootId) return null;
  const viewerBots = await viewerVisibleOrcaBotIds(client, userId);
  if (!isBranchVisible(rootRow, viewerBots)) return null;

  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const raw = await client.message.findMany({
    where: { conversationId, threadRootId: rootId, ...(opts.before != null ? { seq: { lt: opts.before } } : {}), AND: [branchVisibleWhere(viewerBots)] },
    orderBy: { seq: "desc" },
    take: limit + 1,
    include,
  });
  const hasMore = raw.length > limit;
  const replyRows = raw.slice(0, limit).reverse();

  const [root, ...messages] = await hydrateMessages(client, [rootRow, ...replyRows]);
  return { root, messages, hasMore };
}

export async function searchConversationMessages(
  userId: string,
  conversationId: string,
  opts: { q?: string; kind?: "all" | "image" | "file" | "link"; senderId?: string; before?: number; limit?: number },
  client: DbClient = db,
): Promise<{ items: MessageSearchHit[]; hasMore: boolean } | null> {
  const member = await client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  });
  if (!member) return null;
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) return null;
  const q = (opts.q ?? "").trim().slice(0, 100);
  const kind = opts.kind ?? "all";
  const limit = Math.min(Math.max(opts.limit ?? 30, 1), 50);

  const where: Record<string, unknown> = {
    conversationId,
    recalledAt: null,
    type: { not: "SYSTEM" },
  };
  if (opts.before != null) where.seq = { lt: opts.before };
  if (opts.senderId) where.senderId = opts.senderId;
  if (kind === "image") where.type = "IMAGE";
  else if (kind === "file") where.type = "FILE";
  else if (kind === "link") {
    where.OR = [
      { links: { not: "[]" } },
      { text: { contains: "http://" } },
      { text: { contains: "https://" } },
    ];
  }
  if (q) {
    // 关键词同时匹配发送人：原名或当前用户给对方的备注
    const [named, remarked] = await Promise.all([
      client.conversationMember.findMany({ where: { conversationId, user: { name: { contains: q } } }, select: { userId: true } }),
      remarkTargetIdsMatching(client, userId, q),
    ]);
    const senderIds = [...new Set([...named.map((m) => m.userId), ...remarked])];
    const textOrSender = senderIds.length ? { OR: [{ text: { contains: q } }, { senderId: { in: senderIds } }] } : { text: { contains: q } };
    where.AND = [textOrSender];
  }

  // v5 #15：看不到的私密支线消息不进群内搜索
  where.AND = [...((where.AND as Prisma.MessageWhereInput[] | undefined) ?? []), await branchVisibleWhereFor(client, userId)];
  const raw = await client.message.findMany({
    where,
    orderBy: { seq: "desc" },
    take: limit + 1,
    include: { sender: { select: liteUser } },
  });
  const hasMore = raw.length > limit;
  const items: MessageSearchHit[] = raw.slice(0, limit).map((m) => ({
    id: m.id,
    conversationId: m.conversationId,
    seq: m.seq,
    type: m.type,
    text: m.text,
    sender: m.sender ? { id: m.sender.id, name: m.sender.name, avatarColor: m.sender.avatarColor } : null,
    threadRootId: m.threadRootId ?? null,
    createdAt: m.createdAt.toISOString(),
  }));
  return { items, hasMore };
}

export async function getMessageReceipts(
  userId: string,
  conversationId: string,
  seq: number,
  client: DbClient = db,
): Promise<{ read: UserLite[]; unread: UserLite[] } | null> {
  const member = await client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  });
  if (!member) return null;
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) return null;
  const [msg, members] = await Promise.all([
    client.message.findUnique({
      where: { conversationId_seq: { conversationId, seq } },
      select: { senderId: true, orcaBranchBotId: true },
    }),
    // 已读回执只列真人：Orca 虚拟用户（私有 Bot 成员）不读消息，也不能借回执暴露
    client.conversationMember.findMany({
      where: { conversationId, user: { orcaVirtualBot: { is: null } } },
      include: { user: { select: liteUser } },
      orderBy: { joinedAt: "asc" },
    }),
  ]);
  // v5 #15：私密支线消息的回执只对能看到它的人开放，名单也只列能看到它的人
  let branchAudienceIds: Set<string> | null = null;
  if (msg?.orcaBranchBotId) {
    const viewerBots = await viewerVisibleOrcaBotIds(client, userId);
    if (!viewerBots.has(msg.orcaBranchBotId)) return null;
    branchAudienceIds = new Set(await orcaBotsAudienceIds(client, [msg.orcaBranchBotId], "view"));
  }
  const senderId = msg?.senderId ?? null;
  const read: UserLite[] = [];
  const unread: UserLite[] = [];
  for (const m of members) {
    if (m.userId === senderId) continue;
    if (branchAudienceIds && !branchAudienceIds.has(m.userId)) continue;
    const lite: UserLite = { id: m.user.id, name: m.user.name, avatarColor: m.user.avatarColor };
    if (m.lastReadSeq >= seq) read.push(lite);
    else unread.push(lite);
  }
  return { read, unread };
}
