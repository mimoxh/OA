import { db, type DbClient } from "@/lib/db";
import type { Message } from "@/generated/prisma/client";
import { branchVisibleWhere, maskRemovedOrcaBots, viewerVisibleOrcaBotIds } from "@/lib/orca/group-branch";
import { buildNotification, collapseByConversation, shouldPush, type PushConversation } from "./rules";
import type { PushNotification } from "./types";

const MAX_WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_CONVERSATIONS = 30;
const PER_CONVERSATION = 20;

/**
 * 手机后台连接断开期间到达、仍未读的消息，按与实时推送相同的规则重新计算，每个会话合并成一条。
 * since 为客户端记录的上次收到推送/补拉时的服务端时间；最多回看 24 小时。
 */
export async function listMissedPush(
  userId: string,
  since: Date,
  now = new Date(),
  client: DbClient = db,
): Promise<PushNotification[]> {
  const from = new Date(Math.max(since.getTime(), now.getTime() - MAX_WINDOW_MS));
  const user = await client.user.findUnique({ where: { id: userId }, select: { isBot: true, active: true } });
  if (!user) return [];
  const members = await client.conversationMember.findMany({
    where: { userId, conversation: { lastMessageAt: { gt: from } } },
    select: {
      muted: true,
      lastReadSeq: true,
      conversation: { select: { id: true, type: true, name: true, botKey: true, lastSeq: true, lastMessageAt: true } },
    },
    orderBy: { conversation: { lastMessageAt: "desc" } },
    take: MAX_CONVERSATIONS * 2,
  });
  // v5 #15：看不到的存量支线消息不补推
  const viewerBots = await viewerVisibleOrcaBotIds(client, userId);
  const branchWhere = branchVisibleWhere(viewerBots);
  const byConv = new Map<string, PushNotification[]>();
  const toNotifications = (conv: PushConversation, muted: boolean, rows: (Message & { sender: { name: string } | null })[]) => {
    const list: PushNotification[] = [];
    for (const row of rows) {
      let content: unknown = null;
      let mentions: string[] = [];
      try {
        content = JSON.parse(row.content);
      } catch {}
      try {
        mentions = JSON.parse(row.mentions);
      } catch {}
      const msg = {
        id: row.id,
        // v5 Phase 3：支线消息以锚点作 seq（指向公开群的位置）
        seq: row.orcaBranchAnchorSeq ?? row.seq,
        type: row.type,
        senderId: row.senderId,
        senderName: row.sender?.name ?? null,
        text: row.text,
        content,
        mentions,
        createdAt: row.createdAt,
      };
      const recipient = { userId, muted, isBot: user.isBot, active: user.active };
      if (shouldPush(conv, msg, recipient)) list.push(buildNotification(conv, msg, userId));
    }
    return list;
  };
  for (const m of members) {
    if (byConv.size >= MAX_CONVERSATIONS) break;
    if (m.conversation.lastSeq <= m.lastReadSeq) continue;
    const conv = m.conversation as PushConversation;
    const rows = await client.message.findMany({
      where: {
        conversationId: conv.id,
        seq: { gt: m.lastReadSeq },
        createdAt: { gt: from },
        recalledAt: null,
        type: { not: "SYSTEM" },
        OR: [{ senderId: null }, { senderId: { not: userId } }],
        AND: [branchWhere],
      },
      orderBy: { seq: "desc" },
      take: PER_CONVERSATION,
      include: { sender: { select: { name: true } } },
    });
    await maskRemovedOrcaBots(client, rows);
    const list = toNotifications(conv, m.muted, rows.reverse());
    if (list.length) byConv.set(conv.id, list);
  }
  // v5 Phase 3：能看到的私密支线（伴生会话）上未读的新消息归到其公开群一起补推；公开群的 lastSeq / lastMessageAt 不因支线变化
  if (viewerBots.size) {
    const branches = await client.orcaGroupBranch.findMany({
      where: { botId: { in: [...viewerBots] }, conversation: { members: { some: { userId } } }, branchConversation: { lastMessageAt: { gt: from } } },
      select: {
        branchConversationId: true,
        reads: { where: { userId }, select: { lastReadSeq: true } },
        conversation: {
          select: { id: true, type: true, name: true, botKey: true, lastSeq: true, lastMessageAt: true, members: { where: { userId }, select: { muted: true } } },
        },
      },
      take: MAX_CONVERSATIONS,
    });
    for (const b of branches) {
      const { members: own, ...conv } = b.conversation;
      if (!byConv.has(conv.id) && byConv.size >= MAX_CONVERSATIONS) continue;
      const rows = await client.message.findMany({
        where: {
          conversationId: b.branchConversationId,
          seq: { gt: b.reads[0]?.lastReadSeq ?? 0 },
          createdAt: { gt: from },
          recalledAt: null,
          type: { not: "SYSTEM" },
          OR: [{ senderId: null }, { senderId: { not: userId } }],
        },
        orderBy: { seq: "desc" },
        take: PER_CONVERSATION,
        include: { sender: { select: { name: true } } },
      });
      const list = toNotifications(conv as PushConversation, own[0]?.muted ?? false, rows.reverse());
      if (list.length) byConv.set(conv.id, [...(byConv.get(conv.id) ?? []), ...list]);
    }
  }
  const out: PushNotification[] = [];
  for (const list of byConv.values()) out.push(...collapseByConversation(list));
  return out;
}