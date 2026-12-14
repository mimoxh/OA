/**
 * 跨会话聊天文件与图片检索（不依赖 next/*，供 GET /api/im/files 与测试共用）：
 * 仅检索当前登录人所在的正常单聊 / 群聊（排除 BOT 与 AI Studio 会话）中未撤回的 IMAGE / FILE 消息。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { ImFileConversationOption, ImFileSearchItem } from "@/lib/pms/task-attachment-types";
import { accessibleOrcaBotIds, resolveOrcaVirtualPeers } from "@/lib/orca/im-dm";
import { getRemarkMap } from "./remarks";
import { branchVisibleWhere, viewerVisibleOrcaBotIds, visibleBranchesOf } from "@/lib/orca/group-branch";

export interface SearchImFilesInput {
  q?: string | null;
  kind?: "all" | "image" | "file" | string | null;
  conversationId?: string | null;
  cursor?: string | null;
  limit?: number;
}

export interface SearchImFilesResult {
  items: ImFileSearchItem[];
  nextCursor: string | null;
  conversations: ImFileConversationOption[];
}

function extractAttachmentId(contentJson: string): string | null {
  try {
    const parsed = JSON.parse(contentJson) as { attachmentId?: unknown } | null;
    return typeof parsed?.attachmentId === "string" && parsed.attachmentId ? parsed.attachmentId : null;
  } catch {
    return null;
  }
}

export async function searchImFiles(client: DbClient, userId: string, input: SearchImFilesInput = {}): Promise<SearchImFilesResult> {
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? 24) || 24, 1), 50);
  const q = (input.q ?? "").trim().slice(0, 100);
  const needle = q.toLowerCase();
  const kind = input.kind === "image" || input.kind === "file" ? input.kind : "all";
  const filterConvId = (input.conversationId ?? "").trim() || null;

  const [memberships, remarks] = await Promise.all([
    client.conversationMember.findMany({
      where: {
        userId,
        conversation: {
          type: { in: ["DIRECT", "GROUP"] },
          studio: false,
        },
      },
      include: {
        conversation: {
          select: {
            id: true,
            type: true,
            name: true,
            lastMessageAt: true,
            members: {
              where: { userId: { not: userId } },
              take: 1,
              include: { user: { select: { id: true, name: true } } },
            },
          },
        },
      },
      orderBy: [{ conversation: { lastMessageAt: "desc" } }],
    }),
    getRemarkMap(client, userId),
  ]);

  const directPeerIds = memberships
    .filter((m) => m.conversation.type === "DIRECT")
    .map((m) => m.conversation.members[0]?.user.id)
    .filter((x): x is string => !!x);
  const orcaPeers = await resolveOrcaVirtualPeers(client, [...new Set(directPeerIds)]);
  const allowedOrcaBots = await accessibleOrcaBotIds(client, userId, [...new Set(orcaPeers.values())]);
  const visibleMemberships = memberships.filter((m) => {
    if (m.conversation.type !== "DIRECT") return true;
    const peerId = m.conversation.members[0]?.user.id;
    const botId = peerId ? orcaPeers.get(peerId) : undefined;
    return !botId || allowedOrcaBots.has(botId);
  });

  const convMap = new Map<string, ImFileConversationOption>();
  const conversations: ImFileConversationOption[] = [];
  for (const m of visibleMemberships) {
    const c = m.conversation;
    const type = c.type === "GROUP" ? "GROUP" : "DIRECT";
    let name: string;
    if (type === "GROUP") {
      name = c.name?.trim() || "群聊";
    } else {
      const peer = c.members[0]?.user;
      name = peer ? (remarks[peer.id] || peer.name) : "单聊";
    }
    const opt: ImFileConversationOption = { id: c.id, name, type };
    convMap.set(c.id, opt);
    conversations.push(opt);
  }

  if (!conversations.length) return { items: [], nextCursor: null, conversations: [] };

  let targetConvIds: string[];
  if (filterConvId) {
    if (!convMap.has(filterConvId)) return { items: [], nextCursor: null, conversations };
    targetConvIds = [filterConvId];
  } else {
    targetConvIds = conversations.map((c) => c.id);
  }

  // 有文件名关键字时先按 Attachment.filename 精准缩小候选附件，兼顾 IMAGE（Message.text 只有 "[图片]"）与 FILE
  let matchedAttMap: Map<string, { id: string; filename: string; mimeType: string; size: number; width: number | null; height: number | null; conversationId: string | null }> | null = null;
  if (q) {
    const matched = await client.attachment.findMany({
      where: {
        conversationId: { in: targetConvIds },
        filename: { contains: q },
      },
      select: { id: true, filename: true, mimeType: true, size: true, width: true, height: true, conversationId: true },
      orderBy: { createdAt: "desc" },
      take: 500,
    });
    const filtered = matched.filter((a) => a.filename.toLowerCase().includes(needle));
    if (!filtered.length) return { items: [], nextCursor: null, conversations };
    matchedAttMap = new Map(filtered.map((a) => [a.id, a]));
  }

  const msgTypeWhere: Prisma.MessageWhereInput["type"] =
    kind === "image" ? "IMAGE" : kind === "file" ? "FILE" : { in: ["IMAGE", "FILE"] };

  // v5 #15：看不到的存量支线里的图片 / 文件不出现；v5 Phase 3：能看到的私密支线（伴生会话）里的图片 / 文件归到其公开群
  const viewerBots = await viewerVisibleOrcaBotIds(client, userId);
  const branches = await visibleBranchesOf(client, userId, targetConvIds, viewerBots);
  const publicOf = new Map(branches.map((b) => [b.branchConversationId, b.conversationId]));
  const scanConvIds = [...targetConvIds, ...publicOf.keys()];
  const baseWhere: Prisma.MessageWhereInput = {
    conversationId: { in: scanConvIds },
    recalledAt: null,
    type: msgTypeWhere,
    AND: [branchVisibleWhere(viewerBots)],
    ...(matchedAttMap
      ? {
          OR: [...matchedAttMap.keys()].slice(0, 200).map((attId) => ({ content: { contains: attId } })),
        }
      : {}),
  };

  let cursorId = (input.cursor ?? "").trim() || null;
  if (cursorId) {
    const exists = await client.message.findFirst({
      where: { id: cursorId, conversationId: { in: scanConvIds } },
      select: { id: true },
    });
    if (!exists) cursorId = null;
  }

  const items: ImFileSearchItem[] = [];
  let hasMore = false;
  let lastScannedId: string | null = cursorId;

  for (let round = 0; round < 5 && items.length < limit; round++) {
    const batchSize = Math.min(limit - items.length + 10, 60);
    const msgs = await client.message.findMany({
      where: baseWhere,
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      take: batchSize,
      ...(lastScannedId ? { cursor: { id: lastScannedId }, skip: 1 } : {}),
      select: {
        id: true,
        conversationId: true,
        type: true,
        content: true,
        createdAt: true,
        sender: { select: { id: true, name: true } },
      },
    });
    if (!msgs.length) break;

    const pairs = msgs.map((m) => ({ msg: m, attId: extractAttachmentId(m.content) }));
    const missingAttIds = [
      ...new Set(
        pairs
          .map((p) => p.attId)
          .filter((id): id is string => !!id && (!matchedAttMap || !matchedAttMap.has(id))),
      ),
    ];

    const extraAtts =
      !matchedAttMap && missingAttIds.length
        ? await client.attachment.findMany({
            where: { id: { in: missingAttIds } },
            select: { id: true, filename: true, mimeType: true, size: true, width: true, height: true, conversationId: true },
          })
        : [];
    const attById = matchedAttMap ?? new Map(extraAtts.map((a) => [a.id, a]));

    for (let i = 0; i < pairs.length; i++) {
      const { msg, attId } = pairs[i];
      lastScannedId = msg.id;
      if (!attId) continue;
      const att = attById.get(attId);
      const conversationId = publicOf.get(msg.conversationId) ?? msg.conversationId;
      if (!att || att.conversationId !== conversationId) continue;
      if (needle && !att.filename.toLowerCase().includes(needle)) continue;
      const conv = convMap.get(conversationId);
      if (!conv) continue;

      if (items.length >= limit) {
        hasMore = true;
        break;
      }

      const senderName = msg.sender ? (remarks[msg.sender.id] || msg.sender.name) : "成员";
      items.push({
        attachmentId: att.id,
        messageId: msg.id,
        conversationId,
        conversationName: conv.name,
        conversationType: conv.type,
        kind: msg.type === "IMAGE" ? "image" : "file",
        fileName: att.filename,
        mimeType: att.mimeType,
        size: att.size,
        width: att.width,
        height: att.height,
        url: `/api/im/files/${att.id}`,
        senderName,
        sentAt: msg.createdAt.toISOString(),
      });
    }

    if (hasMore) break;
    if (msgs.length < batchSize) break;
  }

  return {
    items,
    nextCursor: hasMore && items.length > 0 ? items[items.length - 1].messageId : null,
    conversations,
  };
}
