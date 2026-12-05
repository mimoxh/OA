/**
 * IM 消息域动作：列出 / 读取 / 搜索本人所在会话（L0），发送消息。
 * 会话范围一律以 ConversationMember 含当前用户为准：超级管理员也不能读取他人的私聊或未加入的群聊。
 * 发送消息：内置助手沿用主动发消息工具（白名单直发，否则 L2 待确认卡）；Hermes 经 MCP 调用时生成 L2 确认卡，确认后以提问人本人身份发到其所在会话。
 */
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { BOTS, type BotKey } from "@/lib/im/bots";
import { buildPlainTiptapDoc, sendTextMessage } from "@/lib/im/service";
import { sendImMessageTool } from "../../agent-proactive-tools";
import { isUnattendedContext } from "../../tools/context";
import { defineReadAction, defineWriteAction, type ActionContext } from "../types";
import { clip, iso, limitField, limitOf, names, snippet, ToolDenied } from "./common";

const CONTENT_MAX = 4000;
const always = () => true;

/** 会话显示名：单聊为对方姓名（附本人设置的备注），系统机器人会话为机器人名，群聊为群名 */
async function conversationNames(ctx: ActionContext, convs: { id: string; type: string; name: string | null; botKey: string | null }[]) {
  const direct = convs.filter((c) => c.type === "DIRECT").map((c) => c.id);
  const peers = direct.length
    ? await ctx.client.conversationMember.findMany({
        where: { conversationId: { in: direct }, userId: { not: ctx.user.id } },
        select: { conversationId: true, user: { select: { id: true, name: true, isBot: true } } },
      })
    : [];
  const remarks = peers.length
    ? await ctx.client.contactRemark.findMany({ where: { ownerId: ctx.user.id, targetId: { in: peers.map((p) => p.user.id) } }, select: { targetId: true, remark: true } })
    : [];
  const out = new Map<string, { name: string; peerId: string | null; remark: string | null; peerIsBot: boolean }>();
  for (const c of convs) {
    if (c.type === "DIRECT") {
      const peer = peers.find((p) => p.conversationId === c.id)?.user;
      out.set(c.id, { name: peer?.name ?? "已注销用户", peerId: peer?.id ?? null, remark: remarks.find((r) => r.targetId === peer?.id)?.remark ?? null, peerIsBot: !!peer?.isBot });
    } else if (c.type === "BOT") out.set(c.id, { name: (BOTS[(c.botKey ?? "system") as BotKey] ?? BOTS.system).name, peerId: null, remark: null, peerIsBot: true });
    else out.set(c.id, { name: c.name ?? "群聊", peerId: null, remark: null, peerIsBot: false });
  }
  return out;
}

/** 本人是成员的会话；不是成员（含超级管理员）返回同一个「不存在」结果 */
async function requireOwnConversation(ctx: ActionContext, conversationId: string) {
  const m = await ctx.client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId: ctx.user.id } },
    include: { conversation: { select: { id: true, type: true, name: true, botKey: true, lastSeq: true, studio: true } } },
  });
  if (!m) throw new ToolDenied("会话不存在或你不是该会话的成员");
  return m;
}

const listConversations = defineReadAction({
  name: "im_list_conversations",
  access: "read",
  schema: z
    .object({
      keyword: z.string().max(100).optional().describe("按会话名 / 对方姓名过滤"),
      unreadOnly: z.boolean().optional().describe("只看有未读消息的会话"),
      limit: limitField(20),
    })
    .strict(),
  available: always,
  async run(ctx, input) {
    const members = await ctx.client.conversationMember.findMany({
      // AI Studio 侧栏会话不算普通会话
      where: { userId: ctx.user.id, hidden: false, conversation: { studio: false } },
      include: { conversation: { select: { id: true, type: true, name: true, botKey: true, lastSeq: true, lastMessageAt: true } } },
      orderBy: { conversation: { lastMessageAt: { sort: "desc", nulls: "last" } } },
      take: 300,
    });
    const labels = await conversationNames(ctx, members.map((m) => m.conversation));
    const kw = input.keyword?.trim().toLowerCase();
    const picked = members
      .filter((m) => !input.unreadOnly || m.conversation.lastSeq > m.lastReadSeq)
      .filter((m) => {
        if (!kw) return true;
        const l = labels.get(m.conversationId)!;
        return l.name.toLowerCase().includes(kw) || !!l.remark?.toLowerCase().includes(kw);
      })
      .slice(0, limitOf(input.limit, 20));
    const items = [];
    for (const m of picked) {
      const last = await ctx.client.message.findFirst({
        where: { conversationId: m.conversationId, recalledAt: null, threadRootId: null },
        orderBy: { seq: "desc" },
        select: { text: true, createdAt: true, sender: { select: { name: true } } },
      });
      const l = labels.get(m.conversationId)!;
      items.push({
        id: m.conversationId,
        type: m.conversation.type,
        name: l.name,
        ...(l.remark ? { remark: l.remark } : {}),
        unread: Math.max(0, m.conversation.lastSeq - m.lastReadSeq),
        pinned: m.pinned,
        muted: m.muted,
        lastMessage: last ? { sender: last.sender?.name ?? "系统", text: clip(last.text, 120), at: iso(last.createdAt) } : null,
        href: `/messages/${m.conversationId}`,
      });
    }
    return { count: items.length, totalUnread: members.reduce((n, m) => n + Math.max(0, m.conversation.lastSeq - m.lastReadSeq), 0), items };
  },
});

const readMessages = defineReadAction({
  name: "im_read_messages",
  access: "read",
  schema: z
    .object({
      conversationId: z.string().min(1).max(100).describe("会话 id（来自 im_list_conversations / im_search_messages）"),
      threadRootId: z.string().max(100).optional().describe("话题根消息 id：读取该话题的回复"),
      beforeSeq: z.number().int().min(1).optional().describe("只读这条序号之前的消息（向前翻页）"),
      limit: limitField(30, 100),
    })
    .strict(),
  available: always,
  async run(ctx, input) {
    const m = await requireOwnConversation(ctx, input.conversationId);
    const where: Prisma.MessageWhereInput = {
      conversationId: m.conversationId,
      ...(input.threadRootId ? { OR: [{ id: input.threadRootId }, { threadRootId: input.threadRootId }] } : { threadRootId: null }),
      ...(input.beforeSeq ? { seq: { lt: input.beforeSeq } } : {}),
    };
    const rows = await ctx.client.message.findMany({
      where,
      orderBy: { seq: "desc" },
      take: limitOf(input.limit, 30, 100),
      select: { id: true, seq: true, type: true, text: true, createdAt: true, recalledAt: true, threadCount: true, threadRootId: true, sender: { select: { name: true } } },
    });
    const label = (await conversationNames(ctx, [m.conversation])).get(m.conversationId)!;
    const list = rows.reverse();
    return {
      conversation: { id: m.conversationId, type: m.conversation.type, name: label.name },
      count: list.length,
      hasMore: !!list.length && list[0].seq > 1 && !input.threadRootId,
      messages: list.map((r) => ({
        id: r.id,
        seq: r.seq,
        sender: r.sender?.name ?? "系统",
        type: r.type,
        text: r.recalledAt ? "（消息已撤回）" : clip(r.text, 2000),
        at: iso(r.createdAt),
        ...(r.threadCount ? { threadReplies: r.threadCount } : {}),
        ...(r.threadRootId ? { inThread: r.threadRootId } : {}),
      })),
    };
  },
});

const searchMessages = defineReadAction({
  name: "im_search_messages",
  access: "read",
  schema: z
    .object({
      query: z.string().trim().min(1).max(100).describe("搜索关键词"),
      conversationId: z.string().max(100).optional().describe("只在这个会话里搜索"),
      limit: limitField(20),
    })
    .strict(),
  available: always,
  async run(ctx, input) {
    if (input.conversationId) await requireOwnConversation(ctx, input.conversationId);
    const q = input.query.trim();
    const rows = await ctx.client.message.findMany({
      where: {
        conversation: { studio: false, members: { some: { userId: ctx.user.id } } },
        ...(input.conversationId ? { conversationId: input.conversationId } : {}),
        recalledAt: null,
        text: { contains: q },
      },
      orderBy: { createdAt: "desc" },
      take: limitOf(input.limit, 20),
      select: { id: true, seq: true, text: true, createdAt: true, threadRootId: true, sender: { select: { name: true } }, conversation: { select: { id: true, type: true, name: true, botKey: true } } },
    });
    const labels = await conversationNames(ctx, [...new Map(rows.map((r) => [r.conversation.id, r.conversation])).values()]);
    return {
      count: rows.length,
      items: rows.map((r) => ({
        conversationId: r.conversation.id,
        conversation: labels.get(r.conversation.id)?.name ?? "会话",
        messageId: r.id,
        seq: r.seq,
        sender: r.sender?.name ?? "系统",
        snippet: snippet(r.text, q),
        at: iso(r.createdAt),
        ...(r.threadRootId ? { threadRootId: r.threadRootId } : {}),
      })),
    };
  },
});

type SendPayload = { conversationId: string; targetLabel: string; content: string; title: string | null };

const sendMessage = defineWriteAction({
  name: "im_send_message",
  access: "write",
  schema: z
    .object({
      content: z.string().trim().min(1).max(CONTENT_MAX).describe("消息正文，支持 Markdown 与链接"),
      title: z.string().max(100).optional().describe("可选标题，显示在正文前"),
      target: z.string().max(200).optional().describe("发送目标：群名、同事姓名（已有单聊）或「我」；Hermes 也可直接给 conversationId"),
      conversationId: z.string().max(100).optional().describe("目标会话 id（必须是你所在的会话）"),
    })
    .strict(),
  available: (ctx) => !!ctx.chat,
  guard: () => {},
  // 内置助手：沿用主动发消息工具（白名单 + 授权时直发，否则生成待确认卡片）；定时巡检（无人值守）不走直发，只生成待拍板卡
  override: async (ctx, input) =>
    ctx.source === "mcp" || isUnattendedContext(ctx) ? null : sendImMessageTool(ctx, { content: input.content, title: input.title, target: input.target ?? "" }),
  async prepare(ctx, input) {
    let conversationId = input.conversationId?.trim() || "";
    const target = input.target?.trim() ?? "";
    if (!conversationId) {
      if (!target) throw new ToolDenied("请指定发送目标 target（群名或同事姓名）或 conversationId");
      const members = await ctx.client.conversationMember.findMany({
        where: { userId: ctx.user.id, conversation: { type: { in: ["GROUP", "DIRECT"] }, studio: false } },
        select: { conversation: { select: { id: true, type: true, name: true, botKey: true } } },
        take: 500,
      });
      const labels = await conversationNames(ctx, members.map((m) => m.conversation));
      const self = ["我", "自己", "本人"].includes(target);
      const hits = members
        .map((m) => ({ id: m.conversation.id, type: m.conversation.type, ...labels.get(m.conversation.id)! }))
        .filter((c) => !c.peerIsBot && (self ? false : c.name === target || c.remark === target || c.name.includes(target)));
      if (self) throw new ToolDenied("不能给自己发消息；请指定群名或同事姓名");
      const exact = hits.filter((h) => h.name === target || h.remark === target);
      const pick = exact.length === 1 ? exact[0] : !exact.length && hits.length === 1 ? hits[0] : null;
      if (!pick) {
        if (!hits.length) throw new ToolDenied(`没有找到你所在的会话「${target}」（只能发到你已加入的群聊或已有的单聊）`);
        throw new ToolDenied(`「${target}」匹配到多个会话：${names(hits.slice(0, 8).map((h) => (h.type === "GROUP" ? `群聊：${h.name}` : h.name)))}，请指定其中一个`);
      }
      conversationId = pick.id;
    }
    const m = await requireOwnConversation(ctx, conversationId);
    if (m.conversation.type === "BOT") throw new ToolDenied("系统通知会话不能发送消息");
    if (m.conversation.studio) throw new ToolDenied("不能发送到 AI Studio 侧栏会话；请指定群聊或同事");
    const label = (await conversationNames(ctx, [m.conversation])).get(conversationId)!;
    if (label.peerIsBot) throw new ToolDenied("不能代你向机器人会话发送消息");
    const targetLabel = m.conversation.type === "GROUP" ? `群聊：${label.name}` : `单聊：${label.name}`;
    return {
      risk: "L2",
      payload: { conversationId, targetLabel, content: input.content.trim(), title: input.title?.trim() || null } satisfies SendPayload,
      preview: {
        title: input.title?.trim() || "发送消息",
        summary: clip(input.content, 300),
        fields: [
          { label: "发送到", value: targetLabel },
          { label: "发送身份", value: `${ctx.user.name}（本人）` },
        ],
        confirmLabel: "确认发送",
      },
      context: { entityType: "conversation", entityId: conversationId },
    };
  },
  async execute(ctx, p: SendPayload) {
    await requireOwnConversation(ctx, p.conversationId);
    const text = p.title ? `${p.title}\n${p.content}` : p.content;
    const { message } = await sendTextMessage(ctx.client, { conversationId: p.conversationId, senderId: ctx.user.id, content: buildPlainTiptapDoc(text) });
    return { result: { title: `已发送到${p.targetLabel}`, href: `/messages/${p.conversationId}`, data: { id: message.id, conversationId: p.conversationId } } };
  },
});

export const imActions = [listConversations, readMessages, searchMessages, sendMessage];
