import type { Conversation, ConversationMember, Message, Prisma, User } from "@/generated/prisma/client";
import { db, type DbClient } from "@/lib/db";
import { BIZ_META, isBizType } from "./biz-meta";
import { BOTS, type BotKey } from "./bots";
import { botKindOf, type BotBadgeKind, type BotUserShape } from "@/lib/bots/bots-shared";
import { getRemark, getRemarkMap, remarkTargetIdsMatching } from "./remarks";
import type { ConversationDTO, MessageDTO, MessageKind, MessagePageContext, MessageSearchHit, ReactionGroup, UserLite } from "./types";
import { accessibleOrcaBotIds, isOrcaDirectAllowed, loadOrcaDmBotMeta, loadOrcaDmPreviews, resolveOrcaVirtualPeers } from "@/lib/orca/im-dm";
import { isOrcaPluginEnabled } from "@/lib/orca/guard";
import { canAccessOrcaNativeGroup, NO_VISIBLE_BOTS, ORCA_VIRTUAL_USER_WHERE, orcaBotCapabilityWhere, orcaBotsAudienceIds, REMOVED_ORCA_USER_WHERE } from "@/lib/orca/ownership";
import { visibleBotId, type VisibleBotId, type VisibleBotIds } from "@/lib/orca/visible-bot-shared";
import {
  branchAnchorWhere,
  branchesByCompanion,
  branchVisibleWhere,
  compareBranchSortKey,
  isBranchVisible,
  isHiddenOrcaMember,
  loadBranchSummaries,
  maskRemovedOrcaBots,
  orcaMembersOf,
  visibleBranchesOf,
  viewerVisibleOrcaBotIds,
  type BranchSummary,
} from "@/lib/orca/group-branch";

const GROUP_COLORS = ["#e16b16", "#d44c8a", "#2383e2", "#448361", "#9065b0", "#cb912f", "#337ea9"];

const liteUser = { id: true, name: true, avatarColor: true } as const;
export const userLiteSelect = liteUser;
const peerSelect = {
  ...liteUser,
  isBot: true,
  webhookConnector: { select: { id: true } },
  aiAgent: { select: { provider: { select: { kind: true } } } },
  orcaVirtualBot: { select: { botId: true } },
} as const;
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
    peer?: (Pick<User, "id" | "name" | "avatarColor"> & BotUserShape) | null;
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
  let peerBotKind: BotBadgeKind | null = null;
  if (conv.type === "DIRECT") {
    peerId = info.peer?.id ?? null;
    peerIsBot = info.peer?.isBot ?? false;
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
  extra?: { reactions?: ReactionGroup[]; threadParticipants?: UserLite[]; publicConversationId?: string },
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
  // v5 Phase 3：伴生会话里的支线消息经公开群呈现——会话 id 取公开群、seq 取锚点、orcaBranch.seq 取支线序号；
  // 存量支线消息（仍在公开群里）orcaBranch.seq 为 0
  const companion = msg.orcaBranchAnchorSeq != null;
  return {
    id: msg.id,
    conversationId: companion ? (extra?.publicConversationId ?? msg.conversationId) : msg.conversationId,
    seq: companion ? msg.orcaBranchAnchorSeq! : msg.seq,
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
    ...(msg.orcaBranchBotId ? { orcaBranch: { seq: companion ? msg.seq : 0 } } : {}),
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

  const companionIds = [...new Set(rows.filter((r) => r.orcaBranchAnchorSeq != null).map((r) => r.conversationId))];

  const [replyTargets, reactionRows, threadReplyRows, companions] = await Promise.all([
    replyIds.length
      ? client.message.findMany({
          where: { id: { in: replyIds } },
          select: { id: true, seq: true, orcaBranchAnchorSeq: true, conversationId: true, senderId: true, text: true, recalledAt: true, sender: { select: { name: true } } },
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
          select: { threadRootId: true, conversationId: true, senderId: true, sender: { select: liteUser } },
          take: threadRoots.length * 10,
        })
      : Promise.resolve([]),
    branchesByCompanion(client, companionIds),
  ]);

  await maskRemovedOrcaBots(client, [...rows, ...replyTargets, ...threadReplyRows]);

  const replyMap = new Map<string, ReplyRow>();
  // 回复的目标是伴生会话里的支线消息时，定位用的 seq 取其锚点
  for (const t of replyTargets) replyMap.set(t.id, { ...t, seq: t.orcaBranchAnchorSeq ?? t.seq } as ReplyRow);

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
      publicConversationId: companions.get(r.conversationId)?.conversationId,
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
 * v5 Phase 3：能看到私密支线的人，未读 = 公开未读 + 各支线未读，最后一条消息 / 时间取公开与支线中较新的一条；
 * lastSeq、lastReadSeq 始终是公开序号。看不到支线的人拿不到摘要（summary 为 undefined），DTO 与支线不存在时完全一致。
 */
function applyBranchSummary(dto: ConversationDTO, summary: BranchSummary | undefined) {
  if (!summary) return;
  dto.unread += summary.unread;
  const last = summary.last;
  if (last && (!dto.lastMessageAt || last.createdAt.toISOString() > dto.lastMessageAt)) {
    dto.lastMessageAt = last.createdAt.toISOString();
    dto.lastMessage = {
      seq: last.anchorSeq,
      type: last.type as MessageKind,
      text: last.recalledAt ? "" : last.text,
      senderId: last.senderId,
      senderName: last.senderName,
      recalled: !!last.recalledAt,
      createdAt: last.createdAt.toISOString(),
    };
  }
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
          orcaNativeGroup: { select: { id: true, ownerUserId: true, members: { select: { botId: true } } } },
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
  let orcaAllowed: VisibleBotIds = NO_VISIBLE_BOTS;
  let orcaMeta = new Map<string, import("@/lib/orca/im-dm").OrcaDmBotMeta>();
  let orcaPreviews = new Map<string, { preview: string | null; lastMessageAt: Date | null }>();
  if (orcaPeerMap.size) {
    const botIds = [...new Set(orcaPeerMap.values())];
    orcaAllowed = await accessibleOrcaBotIds(client, userId, botIds);
    [orcaMeta, orcaPreviews] = await Promise.all([loadOrcaDmBotMeta(client, orcaAllowed, botIds), loadOrcaDmPreviews(client, [...orcaAllowed])]);
  }
  const visibleRows = rows.filter((m) => {
    const nativeGroup = m.conversation.orcaNativeGroup;
    if (nativeGroup) return orcaPluginOn && canAccessOrcaNativeGroup(nativeGroup, { id: userId });
    if (m.conversation.type !== "DIRECT") return true;
    const peerId = m.conversation.members[0]?.userId;
    const botId = peerId ? orcaPeerMap.get(peerId) : undefined;
    return !botId || orcaAllowed.has(botId);
  });
  await maskRemovedOrcaBots(client, visibleRows.flatMap((m) => m.conversation.messages));
  // v5 #14：群里的私有 Orca Bot 不计入看不到它的人的成员数
  const groupRows = visibleRows.filter((m) => m.conversation.type === "GROUP");
  const [orcaByConv, branchSummaries] = await Promise.all([
    orcaMembersOf(client, groupRows.map((m) => m.conversationId)),
    loadBranchSummaries(client, userId, groupRows.map((m) => m.conversationId), viewerBots),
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
    if (m.conversation.orcaNativeGroup) {
      const seats = m.conversation.orcaNativeGroup.members;
      // 席位决定成员：成员数 = 所有者 1 人 + viewer 看得见的在席 Bot 数；零席位 = 已失效
      dto.memberCount = 1 + new Set(seats.map((seat) => seat.botId).filter((botId) => viewerBots.has(botId))).size;
      dto.orcaGroup = { groupId: m.conversation.orcaNativeGroup.id, stale: seats.length === 0 };
    }
    applyBranchSummary(dto, branchSummaries.get(m.conversationId));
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
export type GroupMemberDTO = UserLite & { role: string; lastReadSeq: number; orcaBot?: { botId: VisibleBotId; canRemove: boolean } };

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
          orcaNativeGroup: { select: { id: true, members: { select: { botId: true } } } },
        },
      },
    },
  });
  if (!member) return null;
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) return null;
  const conv = member.conversation;
  const peerMember = conv.members.find((m) => m.userId !== userId) ?? null;
  const peerRemark = conv.type === "DIRECT" ? await getRemark(client, userId, peerMember?.userId) : null;
  await maskRemovedOrcaBots(client, conv.messages);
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
  if (conv.orcaNativeGroup) dto.orcaGroup = { groupId: conv.orcaNativeGroup.id, stale: conv.orcaNativeGroup.members.length === 0 };
  if (conv.type === "DIRECT" && peerMember) {
    const orcaRows = await resolveOrcaVirtualPeers(client, [peerMember.userId]);
    const orcaBotId = orcaRows.get(peerMember.userId);
    if (orcaBotId) {
      const [metaMap, pvMap] = await Promise.all([loadOrcaDmBotMeta(client, viewerBots, [orcaBotId]), loadOrcaDmPreviews(client, [orcaBotId])]);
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
    applyBranchSummary(dto, (await loadBranchSummaries(client, userId, [conversationId], viewerBots)).get(conversationId));
    const orcaMembers = (await orcaMembersOf(client, [conversationId])).get(conversationId);
    const visibleBots = viewerBots;
    const usableBots = orcaMembers?.size && visibleBots.size
      ? new Set(
          (await client.orcaBot.findMany({ where: { AND: [{ id: { in: [...visibleBots] } }, orcaBotCapabilityWhere(userId, "use")] }, select: { id: true } })).map((b) => b.id),
        )
      : new Set<string>();
    // Orca 原生群聊的成员 = 所有者 + 有席位的 Bot；升级前残留的虚拟成员行（席位早没了）不再出现
    const seatedBots = conv.orcaNativeGroup ? new Set(conv.orcaNativeGroup.members.map((seat) => seat.botId)) : null;
    members = conv.members
      .filter((m) => !isHiddenOrcaMember(m.userId, orcaMembers, visibleBots))
      .filter((m) => !seatedBots || m.userId === userId || seatedBots.has(orcaMembers?.get(m.userId) ?? ""))
      .map((m) => {
        const botId = visibleBotId(visibleBots, orcaMembers?.get(m.userId));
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

/** 公开行与支线行合并：按组合键排序（desc 为倒序） */
function mergeRows(a: MessageRow[], b: MessageRow[], dir: "asc" | "desc"): MessageRow[] {
  const merged = [...a, ...b].sort(compareBranchSortKey);
  return dir === "asc" ? merged : merged.reverse();
}

/** viewer 在该会话里能看到的支线伴生会话 id（非群聊 / 看不到任何支线时为空） */
async function visibleCompanionIds(client: DbClient, userId: string, conversationId: string, viewerBots: VisibleBotIds): Promise<string[]> {
  return (await visibleBranchesOf(client, userId, [conversationId], viewerBots)).map((b) => b.branchConversationId);
}

export async function listMessages(
  userId: string,
  conversationId: string,
  opts: {
    before?: number;
    after?: number;
    around?: number;
    limit?: number;
    /** v5 Phase 3：游标是一条支线消息时它的支线序号（before / after 游标的锚点相同时按支线序号继续） */
    beforeBranch?: number;
    afterBranch?: number;
  },
  client: DbClient = db,
): Promise<{ messages: MessageDTO[]; hasMore: boolean; hasNewer?: boolean } | null> {
  const member = await client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  });
  if (!member) return null;
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) return null;
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const include = { sender: { select: liteUser } };
  // v5 #15：存量支线消息（仍在公开群里）对看不到它的人不出现；
  // v5 Phase 3：新支线消息在伴生会话里，只对能看到它的人按锚点并入，公开序号对其他人连续无缺口
  const viewerBots = await viewerVisibleOrcaBotIds(client, userId);
  const visible = branchVisibleWhere(viewerBots);
  const companions = await visibleCompanionIds(client, userId, conversationId, viewerBots);
  const branchRows = (where: Prisma.MessageWhereInput, dir: "asc" | "desc", take: number): Promise<MessageRow[]> =>
    companions.length
      ? client.message.findMany({
          where: { conversationId: { in: companions }, AND: [where] },
          orderBy: [{ orcaBranchAnchorSeq: dir }, { seq: dir }],
          take,
          include,
        })
      : Promise.resolve([]);

  let rows: MessageRow[];
  let hasMore = false;
  let hasNewer = false;

  if (opts.around != null) {
    const half = Math.max(10, Math.floor(limit / 2));
    const [older, newer, olderBranch, newerBranch] = await Promise.all([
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
      // 锚点等于 around 的支线消息排在公开消息 around 之后，属于「较新」一半
      branchRows({ threadRootId: null, orcaBranchAnchorSeq: { lt: opts.around } }, "desc", half + 1),
      branchRows({ threadRootId: null, orcaBranchAnchorSeq: { gte: opts.around } }, "asc", half + 1),
    ]);
    const olderAll = mergeRows(older, olderBranch, "desc");
    const newerAll = mergeRows(newer, newerBranch, "asc");
    hasMore = olderAll.length > half;
    hasNewer = newerAll.length > half;
    rows = [...olderAll.slice(0, half).reverse(), ...newerAll.slice(0, half)];
  } else if (opts.after != null) {
    // 增量同步包含主消息与话题消息，确保公开 seq 连续无缺口；支线消息按锚点 >= after 并入，客户端按 id 去重
    const [pub, branch] = await Promise.all([
      client.message.findMany({
        where: { conversationId, seq: { gt: opts.after }, AND: [visible] },
        orderBy: { seq: "asc" },
        take: limit + 1,
        include,
      }),
      branchRows(branchAnchorWhere("after", opts.after, opts.afterBranch), "asc", limit + 1),
    ]);
    rows = mergeRows(pub, branch, "asc");
    hasMore = rows.length > limit;
    rows = rows.slice(0, limit);
  } else {
    const cursorIsBranch = opts.before != null && opts.beforeBranch != null && opts.beforeBranch > 0;
    const [pub, branch] = await Promise.all([
      client.message.findMany({
        where: {
          conversationId,
          threadRootId: null,
          // 游标是支线消息时，同锚点的公开消息排在它之前，仍属于更早的一页
          ...(opts.before != null ? { seq: cursorIsBranch ? { lte: opts.before } : { lt: opts.before } } : {}),
          AND: [visible],
        },
        orderBy: { seq: "desc" },
        take: limit + 1,
        include,
      }),
      branchRows({ threadRootId: null, ...(opts.before != null ? branchAnchorWhere("before", opts.before, opts.beforeBranch) : {}) }, "desc", limit + 1),
    ]);
    rows = mergeRows(pub, branch, "desc");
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
  opts: { before?: number; limit?: number; beforeBranch?: number } = {},
  client: DbClient = db,
): Promise<{ root: MessageDTO; messages: MessageDTO[]; hasMore: boolean } | null> {
  const member = await client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  });
  if (!member) return null;
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) return null;
  const include = { sender: { select: liteUser } };
  const rootRow = await client.message.findUnique({ where: { id: rootId }, include });
  if (!rootRow || rootRow.threadRootId) return null;
  const viewerBots = await viewerVisibleOrcaBotIds(client, userId);
  // 话题根可以是公开群里的消息，也可以是 viewer 能看到的支线伴生会话里的消息；其余与不存在同样处理
  const companions = await visibleCompanionIds(client, userId, conversationId, viewerBots);
  if (rootRow.conversationId !== conversationId && !companions.includes(rootRow.conversationId)) return null;
  if (!isBranchVisible(rootRow, viewerBots)) return null;

  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 100);
  const cursorIsBranch = opts.before != null && opts.beforeBranch != null && opts.beforeBranch > 0;
  const [pub, branch] = await Promise.all([
    client.message.findMany({
      where: {
        conversationId,
        threadRootId: rootId,
        ...(opts.before != null ? { seq: cursorIsBranch ? { lte: opts.before } : { lt: opts.before } } : {}),
        AND: [branchVisibleWhere(viewerBots)],
      },
      orderBy: { seq: "desc" },
      take: limit + 1,
      include,
    }),
    companions.length
      ? client.message.findMany({
          where: {
            conversationId: { in: companions },
            threadRootId: rootId,
            ...(opts.before != null ? branchAnchorWhere("before", opts.before, opts.beforeBranch) : {}),
          },
          orderBy: [{ orcaBranchAnchorSeq: "desc" }, { seq: "desc" }],
          take: limit + 1,
          include,
        })
      : Promise.resolve([] as MessageRow[]),
  ]);
  const raw = mergeRows(pub, branch, "desc");
  const hasMore = raw.length > limit;
  const replyRows = raw.slice(0, limit).reverse();

  const [root, ...messages] = await hydrateMessages(client, [rootRow, ...replyRows]);
  return { root, messages, hasMore };
}

export async function searchConversationMessages(
  userId: string,
  conversationId: string,
  opts: { q?: string; kind?: "all" | "image" | "file" | "link"; senderId?: string; before?: number; beforeBranch?: number; limit?: number },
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

  // 公开群与支线伴生会话共用的条件（不含会话与游标）
  const common: Prisma.MessageWhereInput[] = [{ recalledAt: null }, { type: { not: "SYSTEM" } }];
  if (opts.senderId) common.push({ senderId: opts.senderId });
  if (kind === "image") common.push({ type: "IMAGE" });
  else if (kind === "file") common.push({ type: "FILE" });
  else if (kind === "link") {
    common.push({
      OR: [
        { links: { not: "[]" } },
        { text: { contains: "http://" } },
        { text: { contains: "https://" } },
      ],
    });
  }
  if (q) {
    // 关键词同时匹配发送人：原名或当前用户给对方的备注
    const [named, remarked] = await Promise.all([
      client.conversationMember.findMany({ where: { conversationId, user: { name: { contains: q }, NOT: REMOVED_ORCA_USER_WHERE } }, select: { userId: true } }),
      remarkTargetIdsMatching(client, userId, q),
    ]);
    const senderIds = [...new Set([...named.map((m) => m.userId), ...remarked])];
    common.push(senderIds.length ? { OR: [{ text: { contains: q } }, { senderId: { in: senderIds } }] } : { text: { contains: q } });
  }

  // v5 #15：看不到的存量支线消息不进群内搜索；v5 Phase 3：伴生会话里的支线消息只对能看到它的人并入
  const viewerBots = await viewerVisibleOrcaBotIds(client, userId);
  const companions = await visibleCompanionIds(client, userId, conversationId, viewerBots);
  const cursorIsBranch = opts.before != null && opts.beforeBranch != null && opts.beforeBranch > 0;
  const include = { sender: { select: liteUser } };
  const [pub, branch] = await Promise.all([
    client.message.findMany({
      where: {
        conversationId,
        ...(opts.before != null ? { seq: cursorIsBranch ? { lte: opts.before } : { lt: opts.before } } : {}),
        AND: [...common, branchVisibleWhere(viewerBots)],
      },
      orderBy: { seq: "desc" },
      take: limit + 1,
      include,
    }),
    companions.length
      ? client.message.findMany({
          where: {
            conversationId: { in: companions },
            AND: [...common, ...(opts.before != null ? [branchAnchorWhere("before", opts.before, opts.beforeBranch)] : [])],
          },
          orderBy: [{ orcaBranchAnchorSeq: "desc" }, { seq: "desc" }],
          take: limit + 1,
          include,
        })
      : Promise.resolve([] as MessageRow[]),
  ]);
  const raw = mergeRows(pub, branch, "desc");
  const hasMore = raw.length > limit;
  await maskRemovedOrcaBots(client, raw);
  const items: MessageSearchHit[] = raw.slice(0, limit).map((m) => ({
    id: m.id,
    // 支线命中指向公开群、定位到锚点
    conversationId,
    seq: m.orcaBranchAnchorSeq ?? m.seq,
    ...(m.orcaBranchBotId ? { orcaBranch: { seq: m.orcaBranchAnchorSeq != null ? m.seq : 0 } } : {}),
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
  opts: { messageId?: string } = {},
): Promise<{ read: UserLite[]; unread: UserLite[] } | null> {
  const member = await client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId } },
  });
  if (!member) return null;
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) return null;
  const [msg, members] = await Promise.all([
    opts.messageId
      ? client.message.findUnique({ where: { id: opts.messageId }, select: { id: true, conversationId: true, seq: true, senderId: true, orcaBranchBotId: true } })
      : client.message.findUnique({
          where: { conversationId_seq: { conversationId, seq } },
          select: { id: true, conversationId: true, seq: true, senderId: true, orcaBranchBotId: true },
        }),
    // 已读回执只列真人：Orca 虚拟用户（私有 Bot 成员）不读消息，也不能借回执暴露
    client.conversationMember.findMany({
      where: { conversationId, user: { NOT: ORCA_VIRTUAL_USER_WHERE } },
      include: { user: { select: liteUser } },
      orderBy: { joinedAt: "asc" },
    }),
  ]);
  if (opts.messageId && !msg) return null;
  // v5 Phase 3：按 messageId 取伴生会话里的支线消息——已读看各人在该支线上的已读位置
  let branchReads: Map<string, number> | null = null;
  if (msg && msg.conversationId !== conversationId) {
    const branch = (await branchesByCompanion(client, [msg.conversationId])).get(msg.conversationId);
    if (!branch || branch.conversationId !== conversationId) return null;
    const reads = await client.orcaGroupBranchRead.findMany({ where: { branchId: branch.id }, select: { userId: true, lastReadSeq: true } });
    branchReads = new Map(reads.map((r) => [r.userId, r.lastReadSeq]));
  }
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
    const readSeq = branchReads ? (branchReads.get(m.userId) ?? 0) : m.lastReadSeq;
    if (readSeq >= (opts.messageId && msg ? msg.seq : seq)) read.push(lite);
    else unread.push(lite);
  }
  return { read, unread };
}