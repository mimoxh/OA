/**
 * IM 消息域动作：列出 / 读取 / 搜索本人所在会话（L0），发送消息。
 * 会话范围与 /messages 一致：本人是成员，且过得了 Orca 的中央门控（Bot 单聊、原生群）。超级管理员也不能读取他人的私聊或未加入的群聊。
 * 发送消息：内置助手沿用主动发消息工具（白名单直发，否则 L2 待确认卡）；Hermes 经 MCP 调用时生成 L2 确认卡，确认后以提问人本人身份发到其所在会话。
 */
import { z } from "zod";
import type { Prisma } from "@/generated/prisma/client";
import { BOTS, type BotKey } from "@/lib/im/bots";
import { addGroupMembers, buildPlainTiptapDoc, createGroup, renameGroup, sendTextMessage, setConversationPrefs } from "@/lib/im/service";
import {
  branchAnchorWhere,
  branchesByCompanion,
  branchVisibleWhere,
  compareBranchSortKey,
  loadBranchSummaries,
  maskRemovedOrcaBots,
  viewerVisibleOrcaBotIds,
  visibleBranchesOf,
  visibleCompanionConversationWhere,
} from "@/lib/orca/group-branch";
import { isOrcaDirectAllowed, orcaAllowedConversationWhere } from "@/lib/orca/im-dm";
import { REMOVED_ORCA_USER_WHERE } from "@/lib/orca/ownership";
import { sendImMessageTool } from "../../agent-proactive-tools";
import { hasReceiptChannel, isUnattendedContext } from "../../tools/context";
import { defineReadAction, defineWriteAction, type ActionContext } from "../types";
import { asDenied, clip, iso, limitField, limitOf, names, resolveUser, snippet, ToolDenied } from "./common";

const CONTENT_MAX = 4000;
const always = () => true;

/** 会话显示名：单聊为对方姓名（附本人设置的备注），系统机器人会话为机器人名，群聊为群名 */
async function conversationNames(ctx: ActionContext, convs: { id: string; type: string; name: string | null; botKey: string | null }[]) {
  const direct = convs.filter((c) => c.type === "DIRECT").map((c) => c.id);
  const peers = direct.length
    ? await ctx.client.conversationMember.findMany({
        // 已移除的 Orca Bot 不报名字，按没有对端处理（「已注销用户」）
        where: { conversationId: { in: direct }, userId: { not: ctx.user.id }, user: { NOT: REMOVED_ORCA_USER_WHERE } },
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

/** 本人的普通会话要满足的条件（成员资格另加）；AI Studio 侧栏会话不算 */
async function ownConversationWhere(ctx: ActionContext): Promise<Prisma.ConversationWhereInput> {
  return { studio: false, AND: [await orcaAllowedConversationWhere(ctx.client, ctx.user.id)] };
}

/** 本人是成员的会话；不是成员（含超级管理员）、是成员但看不到（对方 Orca Bot 的授权已收回等）返回同一个「不存在」结果 */
async function requireOwnConversation(ctx: ActionContext, conversationId: string) {
  const m = await ctx.client.conversationMember.findUnique({
    where: { conversationId_userId: { conversationId, userId: ctx.user.id } },
    include: { conversation: { select: { id: true, type: true, name: true, botKey: true, lastSeq: true, studio: true } } },
  });
  if (!m || !(await isOrcaDirectAllowed(ctx.client, conversationId, ctx.user.id))) throw new ToolDenied("会话不存在或你不是该会话的成员");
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
      where: { userId: ctx.user.id, hidden: false, conversation: await ownConversationWhere(ctx) },
      include: { conversation: { select: { id: true, type: true, name: true, botKey: true, lastSeq: true, lastMessageAt: true } } },
      orderBy: { conversation: { lastMessageAt: { sort: "desc", nulls: "last" } } },
      take: 300,
    });
    const labels = await conversationNames(ctx, members.map((m) => m.conversation));
    // v5 #15：看不到的存量支线消息不作为最后一条消息；v5 Phase 3：能看到的私密支线计入未读与最后一条消息
    const visibleBots = await viewerVisibleOrcaBotIds(ctx.client, ctx.user.id);
    const branches = await loadBranchSummaries(ctx.client, ctx.user.id, members.filter((m) => m.conversation.type === "GROUP").map((m) => m.conversationId), visibleBots);
    const unreadOf = (m: (typeof members)[number]) => Math.max(0, m.conversation.lastSeq - m.lastReadSeq) + (branches.get(m.conversationId)?.unread ?? 0);
    const kw = input.keyword?.trim().toLowerCase();
    const picked = members
      .filter((m) => !input.unreadOnly || unreadOf(m) > 0)
      .filter((m) => {
        if (!kw) return true;
        const l = labels.get(m.conversationId)!;
        return l.name.toLowerCase().includes(kw) || !!l.remark?.toLowerCase().includes(kw);
      })
      .slice(0, limitOf(input.limit, 20));
    const items = [];
    for (const m of picked) {
      const pubLast = await ctx.client.message.findFirst({
        where: { conversationId: m.conversationId, recalledAt: null, threadRootId: null, AND: [branchVisibleWhere(visibleBots)] },
        orderBy: { seq: "desc" },
        select: { conversationId: true, senderId: true, type: true, text: true, createdAt: true, sender: { select: { name: true } } },
      });
      await maskRemovedOrcaBots(ctx.client, [pubLast]);
      const branchLast = branches.get(m.conversationId)?.last;
      const last =
        branchLast && !branchLast.recalledAt && (!pubLast || branchLast.createdAt > pubLast.createdAt)
          ? { text: branchLast.text, createdAt: branchLast.createdAt, sender: branchLast.senderName ? { name: branchLast.senderName } : null }
          : pubLast;
      const l = labels.get(m.conversationId)!;
      items.push({
        id: m.conversationId,
        type: m.conversation.type,
        name: l.name,
        ...(l.remark ? { remark: l.remark } : {}),
        unread: unreadOf(m),
        pinned: m.pinned,
        muted: m.muted,
        lastMessage: last ? { sender: last.sender?.name ?? "系统", text: clip(last.text, 120), at: iso(last.createdAt) } : null,
        href: `/messages/${m.conversationId}`,
      });
    }
    return { count: items.length, totalUnread: members.reduce((n, m) => n + unreadOf(m), 0), items };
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
    const visibleBots = await viewerVisibleOrcaBotIds(ctx.client, ctx.user.id);
    const companions = (await visibleBranchesOf(ctx.client, ctx.user.id, [m.conversationId], visibleBots)).map((b) => b.branchConversationId);
    const take = limitOf(input.limit, 30, 100);
    const select = {
      id: true,
      seq: true,
      orcaBranchAnchorSeq: true,
      orcaBranchBotId: true,
      conversationId: true,
      senderId: true,
      type: true,
      text: true,
      createdAt: true,
      recalledAt: true,
      threadCount: true,
      threadRootId: true,
      sender: { select: { name: true } },
    } as const;
    const scope = input.threadRootId ? { OR: [{ id: input.threadRootId }, { threadRootId: input.threadRootId }] } : { threadRootId: null };
    // v5 Phase 3：能看到的私密支线消息（伴生会话）按锚点并入，排序键 (seq|锚点, 支线, 支线序号)
    const [pub, branch] = await Promise.all([
      ctx.client.message.findMany({
        where: { conversationId: m.conversationId, ...scope, ...(input.beforeSeq ? { seq: { lt: input.beforeSeq } } : {}), AND: [branchVisibleWhere(visibleBots)] },
        orderBy: { seq: "desc" },
        take,
        select,
      }),
      companions.length
        ? ctx.client.message.findMany({
            where: { conversationId: { in: companions }, ...scope, ...(input.beforeSeq ? branchAnchorWhere("before", input.beforeSeq) : {}) },
            orderBy: [{ orcaBranchAnchorSeq: "desc" }, { seq: "desc" }],
            take,
            select,
          })
        : Promise.resolve([]),
    ]);
    await maskRemovedOrcaBots(ctx.client, pub);
    const rows = [...pub, ...branch].sort(compareBranchSortKey).reverse().slice(0, take);
    const label = (await conversationNames(ctx, [m.conversation])).get(m.conversationId)!;
    const list = rows.reverse().map((r) => ({ ...r, seq: r.orcaBranchAnchorSeq ?? r.seq }));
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
    const visibleBots = await viewerVisibleOrcaBotIds(ctx.client, ctx.user.id);
    // v5 Phase 3：能看到的私密支线消息在伴生会话里，命中归到其公开群
    const companionWhere = visibleCompanionConversationWhere(ctx.user.id, visibleBots);
    const raw = await ctx.client.message.findMany({
      where: {
        OR: [
          {
            conversation: { ...(await ownConversationWhere(ctx)), members: { some: { userId: ctx.user.id } } },
            ...(input.conversationId ? { conversationId: input.conversationId } : {}),
            AND: [branchVisibleWhere(visibleBots)],
          },
          ...(companionWhere
            ? [{ conversation: { AND: [companionWhere, ...(input.conversationId ? [{ orcaBranchOf: { is: { conversationId: input.conversationId } } }] : [])] } }]
            : []),
        ],
        recalledAt: null,
        text: { contains: q },
      },
      orderBy: { createdAt: "desc" },
      take: limitOf(input.limit, 20),
      select: { id: true, seq: true, orcaBranchAnchorSeq: true, conversationId: true, senderId: true, type: true, text: true, createdAt: true, threadRootId: true, sender: { select: { name: true } } },
    });
    await maskRemovedOrcaBots(ctx.client, raw);
    // 名字换掉后不再含关键词的系统消息不算命中：搜得到就等于说出「Orca Bot」是谁
    const hits = raw.filter((r) => r.type !== "SYSTEM" || r.text.toLowerCase().includes(q.toLowerCase()));
    const companionOf = await branchesByCompanion(ctx.client, hits.filter((r) => r.orcaBranchAnchorSeq != null).map((r) => r.conversationId));
    const mapped = hits.map((r) => ({ ...r, conversationId: companionOf.get(r.conversationId)?.conversationId ?? r.conversationId, seq: r.orcaBranchAnchorSeq ?? r.seq }));
    const rows = mapped;
    const convs = await ctx.client.conversation.findMany({ where: { id: { in: [...new Set(rows.map((r) => r.conversationId))] } }, select: { id: true, type: true, name: true, botKey: true } });
    const labels = await conversationNames(ctx, convs);
    return {
      count: rows.length,
      items: rows.map((r) => ({
        conversationId: r.conversationId,
        conversation: labels.get(r.conversationId)?.name ?? "会话",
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
  available: hasReceiptChannel,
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
        where: { userId: ctx.user.id, conversation: { ...(await ownConversationWhere(ctx)), type: { in: ["GROUP", "DIRECT"] } } },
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

// ── 群聊协同：建群 / 拉人 / 改群名与群公告（L2），会话置顶与免打扰（L1） ──

const MEMBERS_MAX = 50;
const membersField = z.array(z.string().trim().min(1).max(100)).min(1).max(MEMBERS_MAX);

/** 按姓名 / 邮箱解析在职同事（机器人与停用账号不可选），去重并去掉本人 */
async function resolveMembers(ctx: ActionContext, list: string[]) {
  const out: { id: string; name: string }[] = [];
  for (const raw of list) {
    const u = await resolveUser(ctx, raw, "成员");
    if (u.id !== ctx.user.id && !out.some((x) => x.id === u.id)) out.push(u);
  }
  return out;
}

/** 本人所在的群聊（id 或群名）；manage 时要求本人是群主或管理员 */
async function findGroup(ctx: ActionContext, ref: string, manage: boolean) {
  const q = ref.trim();
  const rows = await ctx.client.conversationMember.findMany({
    where: { userId: ctx.user.id, conversation: { ...(await ownConversationWhere(ctx)), type: "GROUP", OR: [{ id: q }, { name: { contains: q } }] } },
    select: { role: true, conversation: { select: { id: true, name: true, bizType: true } } },
    take: 8,
  });
  const exact = rows.filter((r) => r.conversation.id === q || r.conversation.name === q);
  const pick = exact.length === 1 ? exact[0] : !exact.length && rows.length === 1 ? rows[0] : null;
  if (!pick) throw new ToolDenied(rows.length ? `匹配到多个群聊：${names(rows.map((r) => r.conversation.name ?? "群聊"))}，请指定其中一个` : `没有找到你所在的群聊「${q}」`);
  if (manage && pick.role !== "OWNER" && pick.role !== "ADMIN") throw new ToolDenied(`只有群主或管理员可以通过 AI 管理群聊「${pick.conversation.name ?? "群聊"}」`);
  return { id: pick.conversation.id, name: pick.conversation.name ?? "群聊", role: pick.role };
}

type CreateGroupPayload = { name: string; memberIds: string[]; memberNames: string[]; intro: string | null };

const createGroupAction = defineWriteAction({
  name: "im_create_group",
  access: "write",
  schema: z
    .object({
      name: z.string().trim().min(1).max(40).describe("群名称"),
      members: membersField.describe(`初始成员：同事姓名或邮箱（1~${MEMBERS_MAX} 人，不含自己）`),
      intro: z.string().trim().max(2000).optional().describe("可选：建群后由你本人发送的首条开场说明"),
    })
    .strict(),
  available: hasReceiptChannel,
  guard: () => {},
  async prepare(ctx, input) {
    const members = await resolveMembers(ctx, input.members);
    if (!members.length) throw new ToolDenied("群聊至少需要 1 位其他成员");
    return {
      risk: "L2",
      payload: { name: input.name.trim(), memberIds: members.map((m) => m.id), memberNames: members.map((m) => m.name), intro: input.intro?.trim() || null } satisfies CreateGroupPayload,
      preview: {
        title: `创建群聊「${input.name.trim()}」`,
        summary: input.intro?.trim() ? `开场说明：${clip(input.intro, 200)}` : null,
        fields: [
          { label: "群主", value: `${ctx.user.name}（本人）` },
          { label: "初始成员", value: `${members.length} 人：${names(members.map((m) => m.name))}` },
        ],
        confirmLabel: "确认建群",
      },
      context: { entityType: "conversation", entityId: null },
    };
  },
  async execute(ctx, p: CreateGroupPayload) {
    const conv = await asDenied(() => createGroup(ctx.client, ctx.user.id, p.name, p.memberIds));
    if (p.intro) await sendTextMessage(ctx.client, { conversationId: conv.id, senderId: ctx.user.id, content: buildPlainTiptapDoc(p.intro) });
    return { result: { title: `已创建群聊「${conv.name ?? p.name}」`, href: `/messages/${conv.id}`, summary: `${p.memberIds.length + 1} 位成员`, data: { id: conv.id, conversationId: conv.id } } };
  },
});

const addMembersAction = defineWriteAction({
  name: "im_add_group_members",
  access: "write",
  schema: z
    .object({
      group: z.string().min(1).max(100).describe("群聊 id 或群名（本人须为群主 / 管理员）"),
      members: membersField.describe("要邀请的同事姓名或邮箱"),
    })
    .strict(),
  available: hasReceiptChannel,
  guard: () => {},
  async prepare(ctx, input) {
    const g = await findGroup(ctx, input.group, true);
    const existing = new Set((await ctx.client.conversationMember.findMany({ where: { conversationId: g.id }, select: { userId: true } })).map((m) => m.userId));
    const members = (await resolveMembers(ctx, input.members)).filter((m) => !existing.has(m.id));
    if (!members.length) throw new ToolDenied("所选成员都已在群聊中");
    return {
      risk: "L2",
      payload: { conversationId: g.id, group: g.name, memberIds: members.map((m) => m.id), memberNames: members.map((m) => m.name) },
      preview: { title: `邀请 ${members.length} 人加入「${g.name}」`, fields: [{ label: "新成员", value: names(members.map((m) => m.name)) }, { label: "当前人数", value: `${existing.size} 人` }], confirmLabel: "确认邀请" },
      context: { entityType: "conversation", entityId: g.id },
    };
  },
  async execute(ctx, p: { conversationId: string; group: string; memberIds: string[]; memberNames: string[] }) {
    await findGroup(ctx, p.conversationId, true);
    await asDenied(() => addGroupMembers(ctx.client, p.conversationId, ctx.user.id, p.memberIds));
    return { result: { title: `已邀请 ${p.memberIds.length} 人加入「${p.group}」`, href: `/messages/${p.conversationId}`, data: { id: p.conversationId, conversationId: p.conversationId, count: String(p.memberIds.length) } } };
  },
});

type UpdateGroupPayload = { conversationId: string; group: string; name: string | null; notice: string | null };

const updateGroupAction = defineWriteAction({
  name: "im_update_group",
  access: "write",
  schema: z
    .object({
      group: z.string().min(1).max(100).describe("群聊 id 或群名（本人须为群主 / 管理员）"),
      name: z.string().trim().max(40).optional().describe("新的群名称"),
      notice: z.string().trim().max(2000).optional().describe("群公告：以你本人身份在群里发出「📢 群公告」消息"),
    })
    .strict(),
  available: hasReceiptChannel,
  guard: () => {},
  async prepare(ctx, input) {
    const g = await findGroup(ctx, input.group, true);
    const name = input.name?.trim() && input.name.trim() !== g.name ? input.name.trim() : null;
    const notice = input.notice?.trim() || null;
    if (!name && !notice) throw new ToolDenied("请提供新的群名称 name 或群公告 notice");
    return {
      risk: "L2",
      payload: { conversationId: g.id, group: g.name, name, notice } satisfies UpdateGroupPayload,
      preview: {
        title: `修改群聊「${g.name}」`,
        diff: [...(name ? [{ label: "群名称", before: g.name, after: name }] : []), ...(notice ? [{ label: "群公告", before: null, after: clip(notice, 300) }] : [])],
        confirmLabel: "确认修改",
      },
      context: { entityType: "conversation", entityId: g.id },
    };
  },
  async execute(ctx, p: UpdateGroupPayload) {
    await findGroup(ctx, p.conversationId, true);
    if (p.name) await asDenied(() => renameGroup(ctx.client, p.conversationId, ctx.user.id, p.name!));
    if (p.notice) await sendTextMessage(ctx.client, { conversationId: p.conversationId, senderId: ctx.user.id, content: buildPlainTiptapDoc(`📢 群公告\n${p.notice}`) });
    return { result: { title: `已更新群聊「${p.name ?? p.group}」`, href: `/messages/${p.conversationId}`, summary: [p.name && "已改名", p.notice && "已发布群公告"].filter(Boolean).join("，"), data: { id: p.conversationId, conversationId: p.conversationId } } };
  },
});

type Prefs = { pinned?: boolean; muted?: boolean };

const prefAction = defineWriteAction({
  name: "im_update_conversation_pref",
  access: "write",
  schema: z
    .object({
      conversation: z.string().min(1).max(100).describe("会话 id、群名或单聊对方姓名（只能是你所在的会话）"),
      pinned: z.boolean().optional().describe("true 置顶 / false 取消置顶"),
      muted: z.boolean().optional().describe("true 免打扰 / false 取消免打扰"),
    })
    .strict(),
  available: hasReceiptChannel,
  guard: () => {},
  async prepare(ctx, input) {
    if (input.pinned === undefined && input.muted === undefined) throw new ToolDenied("请指定 pinned（置顶）或 muted（免打扰）");
    const q = input.conversation.trim();
    const members = await ctx.client.conversationMember.findMany({
      where: { userId: ctx.user.id, conversation: await ownConversationWhere(ctx) },
      select: { pinned: true, muted: true, conversation: { select: { id: true, type: true, name: true, botKey: true } } },
      take: 500,
    });
    const labels = await conversationNames(ctx, members.map((m) => m.conversation));
    const hits = members.filter((m) => {
      const l = labels.get(m.conversation.id)!;
      return m.conversation.id === q || l.name === q || l.remark === q || l.name.includes(q);
    });
    const exact = hits.filter((m) => m.conversation.id === q || labels.get(m.conversation.id)!.name === q || labels.get(m.conversation.id)!.remark === q);
    const pick = exact.length === 1 ? exact[0] : !exact.length && hits.length === 1 ? hits[0] : null;
    if (!pick) throw new ToolDenied(hits.length ? `「${q}」匹配到多个会话：${names(hits.slice(0, 8).map((h) => labels.get(h.conversation.id)!.name))}，请指定其中一个` : "会话不存在或你不是该会话的成员");
    const before: Prefs = {};
    const after: Prefs = {};
    for (const k of ["pinned", "muted"] as const) {
      if (input[k] === undefined || input[k] === pick[k]) continue;
      before[k] = pick[k];
      after[k] = input[k];
    }
    if (!Object.keys(after).length) throw new ToolDenied("会话已是该状态");
    const label = labels.get(pick.conversation.id)!.name;
    const yes = (v: boolean | undefined, on: string, off: string) => (v === undefined ? null : v ? on : off);
    return {
      risk: "L1",
      payload: { conversationId: pick.conversation.id, label, before, after },
      preview: {
        title: `「${label}」${[yes(after.pinned, "置顶", "取消置顶"), yes(after.muted, "开启免打扰", "关闭免打扰")].filter(Boolean).join("、")}`,
        diff: [
          ...(after.pinned !== undefined ? [{ label: "置顶", before: before.pinned ? "是" : "否", after: after.pinned ? "是" : "否" }] : []),
          ...(after.muted !== undefined ? [{ label: "免打扰", before: before.muted ? "是" : "否", after: after.muted ? "是" : "否" }] : []),
        ],
        href: `/messages/${pick.conversation.id}`,
      },
      context: { entityType: "conversation", entityId: pick.conversation.id },
    };
  },
  async execute(ctx, p: { conversationId: string; label: string; before: Prefs; after: Prefs }) {
    await requireOwnConversation(ctx, p.conversationId);
    await setConversationPrefs(ctx.client, ctx.user.id, p.conversationId, p.after);
    return {
      result: { title: `已更新「${p.label}」的会话设置`, href: `/messages/${p.conversationId}`, data: { id: p.conversationId, conversationId: p.conversationId } },
      undo: { type: "conversation_pref", conversationId: p.conversationId, before: p.before, after: p.after },
    };
  },
});

export const imActions = [listConversations, readMessages, searchMessages, sendMessage, createGroupAction, addMembersAction, updateGroupAction, prefAction];
