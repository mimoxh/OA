import "server-only";
import type { Conversation, ConversationMember, Message, User } from "@/generated/prisma/client";
import { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { queuePushClear, queueMessagePush } from "@/lib/push/dispatch";
import { queueEvent } from "@/lib/realtime/buffer";
import { SAFE_INLINE_IMAGES } from "@/lib/storage";
import { REF_LABEL } from "./biz-meta";
import { extractLinks, parseMessageContent } from "./content";
import { conversationUserIds, toMessageDTO, userLiteSelect } from "./queries";
import { resolveRefs, type RefViewer } from "./refs";
import type { BotKey } from "./bots";
import { isAgentVisibleTo, loadAiViewer, type AiViewer } from "@/lib/ai/visibility";
import { assertNativeGroupMessageTargets, assertNotOrcaNativeGroup, isOrcaDirectAllowed, orcaDirectPeer, orcaNativeGroupOf } from "@/lib/orca/im-dm";
import { canAccessOrcaNativeGroup, canUseOrcaVirtualUser, orcaBotsAudienceIds } from "@/lib/orca/ownership";
import {
  advanceBranchReads,
  branchAudience,
  bumpBranchRead,
  canOperateGroupBot,
  canViewBranchMessage,
  ensureGroupBranch,
  publicConversationIdOf,
  resolveGroupBranch,
  withoutOrcaMembers,
} from "@/lib/orca/group-branch";
import { recordOrcaDeniedAudit } from "@/lib/orca/guard";
import { cascadeIntroducerLeftGroup } from "@/lib/orca/group-bot-cascade";
import type { Card, FileContent, ImageContent, MessageDTO, MessageKind, RefType } from "./types";
import { studioSessionTitle } from "@/lib/ai/studio/shared";

const RECALL_WINDOW_MS = 2 * 60 * 1000;
const EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

export type MemberWithUser = ConversationMember & { user: Pick<User, "id" | "name" | "avatarColor"> };
type MessageWithSender = Message & { sender?: Pick<User, "id" | "name" | "avatarColor"> | null };

export async function requireMember(client: DbClient, conversationId: string, userId: string): Promise<ConversationMember> {
  const member = await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId } } });
  if (!member) throw new Error("你不在该会话中");
  // Orca 虚拟用户对端：成员行本身不足以获得访问权 —— 必须插件开启且为该 bot 的所有者/被授权人
  if (!(await isOrcaDirectAllowed(client, conversationId, userId))) throw new Error("你不在该会话中");
  return member;
}

async function requireGroup(client: DbClient, conversationId: string): Promise<Conversation> {
  const conv = await client.conversation.findUnique({ where: { id: conversationId } });
  if (!conv) throw new Error("会话不存在");
  if (conv.type !== "GROUP") throw new Error("仅群聊支持该操作");
  // 群管理（改名 / 加减成员 / 转让 / 退出）一律经此：Orca 原生群聊的名称与成员由 Orca 同步
  await assertNotOrcaNativeGroup(client, conversationId);
  return conv;
}

async function validateThreadRoot(client: DbClient, conversationId: string, threadRootId: string) {
  const root = await client.message.findUnique({
    where: { id: threadRootId },
    select: { conversationId: true, threadRootId: true, type: true, recalledAt: true },
  });
  // v5 Phase 3：支线话题根在该群的伴生会话里，按公开群归属判定（能否看到由 resolveGroupBranch 判定）
  if (!root || (await publicConversationIdOf(client, root.conversationId)) !== conversationId) throw new Error("话题根消息不存在");
  if (root.threadRootId) throw new Error("暂不支持在话题回复中再创建子话题");
  if (root.type === "SYSTEM" || root.recalledAt) throw new Error("该消息不支持发起话题");
}

export type AppendMessageInput = {
  conversationId: string;
  senderId: string | null;
  type: MessageKind;
  /** 结构化内容：Tiptap doc | Card | {text} | ImageContent | FileContent（将被 JSON.stringify 存储） */
  content: unknown;
  text: string;
  mentions?: string[];
  links?: { type: RefType; id: string }[];
  refType?: string | null;
  refId?: string | null;
  clientMsgId?: string | null;
  replyToId?: string | null;
  threadRootId?: string | null;
  /** 仅种子/回填使用，默认 now() */
  createdAt?: Date;
  /** 发送后将其 lastReadSeq 推进到新 seq（默认 senderId；系统消息传操作者，机器人卡片传 null 表示无人已读） */
  readBy?: string | null;
  /** 不产生手机 / 桌面推送提醒（AI 流式回复的占位消息，生成完成后再单独提醒） */
  silentPush?: boolean;
  /** AI Studio 页面情境 JSON（服务端重验后生成，见 @/lib/ai/studio/sessions） */
  pageContext?: string | null;
  /** v5 #15 普通群私密支线：消息属于该私有 Orca Bot 的支线，只对能 view 它的人可见（事件 / 推送 / 唤醒同此受众） */
  orcaBranchBotId?: string | null;
};

/** 追加消息：原子分配 seq、更新会话摘要、唤醒隐藏成员、派发 message.new（幂等 clientMsgId） */
export async function appendMessage(
  client: DbClient,
  input: AppendMessageInput,
): Promise<{ message: Message; dto: MessageDTO; created: boolean }> {
  // v5 Phase 3：私密支线消息写进伴生会话，绝不占用公开群的序号
  if (input.orcaBranchBotId) return appendBranchMessage(client, input as AppendMessageInput & { orcaBranchBotId: string });
  if (input.senderId && input.clientMsgId) {
    const dup = await client.message.findFirst({
      where: { conversationId: input.conversationId, senderId: input.senderId, clientMsgId: input.clientMsgId },
      include: { sender: { select: userLiteSelect } },
    });
    if (dup) return { message: dup, dto: await toMessageDTO(client, dup), created: false };
  }
  try {
    const now = input.createdAt ?? new Date();
    const conv = await client.conversation.update({
      where: { id: input.conversationId },
      data: { lastSeq: { increment: 1 }, lastMessageAt: now },
      select: { lastSeq: true, type: true },
    });
    const msg = (await client.message.create({
      data: {
        conversationId: input.conversationId,
        seq: conv.lastSeq,
        senderId: input.senderId,
        clientMsgId: input.clientMsgId ?? null,
        type: input.type,
        content: JSON.stringify(input.content),
        text: input.text,
        mentions: JSON.stringify(input.mentions ?? []),
        links: JSON.stringify(input.links ?? []),
        refType: input.refType ?? null,
        refId: input.refId ?? null,
        replyToId: input.replyToId ?? null,
        threadRootId: input.threadRootId ?? null,
        pageContext: input.pageContext ?? null,
        // 与会话 lastMessageAt 同一时刻（会话摘要的最后时间 = 最后一条消息的时间）
        createdAt: now,
      },
      include: { sender: { select: userLiteSelect } },
    })) as MessageWithSender;
    await client.conversationMember.updateMany({
      where: { conversationId: input.conversationId, hidden: true },
      data: { hidden: false },
    });
    // 发送者/操作者自己的消息不产生未读
    const readBy = input.readBy === undefined ? input.senderId : input.readBy;
    if (readBy) {
      await client.conversationMember.updateMany({
        where: { conversationId: input.conversationId, userId: readBy, lastReadSeq: { lt: msg.seq } },
        data: { lastReadSeq: msg.seq },
      });
      // 在电脑上回复后，手机上该会话的提醒随之撤掉
      queuePushClear(readBy, input.conversationId, msg.seq);
    }
    const dto = await toMessageDTO(client, msg);
    let ids = await conversationUserIds(client, input.conversationId);
    let filtered = false;
    if (conv.type === "DIRECT") {
      // Orca DM 防御性过滤：即使成员行被强行插入，未授权成员也收不到实时事件与推送
      const orcaMember = await client.conversationMember.findFirst({
        where: { conversationId: input.conversationId, user: { orcaVirtualBot: { isNot: null } } },
        select: { userId: true },
      });
      if (orcaMember) {
        filtered = true;
        const checks = await Promise.all(ids.map(async (id) => ((await canUseOrcaVirtualUser(client, { id }, orcaMember.userId)) ? id : null)));
        ids = checks.filter((x): x is string => !!x);
      }
    } else if (conv.type === "GROUP") {
      const nativeGroup = await orcaNativeGroupOf(client, input.conversationId);
      if (nativeGroup) {
        // Orca 原生群聊：只推给群组所有者（强行插入的成员行不构成接收资格）
        filtered = true;
        ids = ids.filter((id) => canAccessOrcaNativeGroup(nativeGroup, { id }));
      } else {
        // 普通群里的私有 Orca Bot（#14）：Bot 虚拟用户不是实时 / 推送接收人
        const humans = await withoutOrcaMembers(client, input.conversationId, ids);
        filtered = humans.length !== ids.length;
        ids = humans;
      }
    }
    queueEvent(ids, { type: "message.new", conversationId: input.conversationId, message: dto });
    if (!input.createdAt && !input.silentPush) await queueMessagePush(client, input.conversationId, dto, input.senderId, filtered ? ids : undefined);

    // 若为话题回复：更新根消息回复计数与最后回复时间，并推送根消息刷新事件
    if (input.threadRootId) {
      const updatedRoot = (await client.message.update({
        where: { id: input.threadRootId },
        data: { threadCount: { increment: 1 }, threadLastAt: now },
        include: { sender: { select: userLiteSelect } },
      })) as MessageWithSender;
      const rootDto = await toMessageDTO(client, updatedRoot);
      queueEvent(ids, { type: "message.updated", conversationId: input.conversationId, message: rootDto });
    }
    return { message: msg, dto, created: true };
  } catch (e) {
    // 并发下同 clientMsgId 撞唯一索引：返回已存在消息
    if (input.senderId && input.clientMsgId && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const dup = await client.message.findFirst({
        where: { conversationId: input.conversationId, senderId: input.senderId, clientMsgId: input.clientMsgId },
        include: { sender: { select: userLiteSelect } },
      });
      if (dup) return { message: dup, dto: await toMessageDTO(client, dup), created: false };
    }
    throw e;
  }
}

/**
 * v5 Phase 3 普通群私密支线：消息写进群 × Bot 的伴生会话（首条时惰性建立），seq 取伴生会话自己的序号，
 * orcaBranchAnchorSeq 记此刻公开群的 lastSeq；公开群的 lastSeq / lastMessageAt / 成员已读位置一概不动。
 * 唤醒隐藏会话、实时事件、推送都只限群成员中能 view 该 Bot 的真人；发送者的支线已读位置随之前进。
 */
async function appendBranchMessage(
  client: DbClient,
  input: AppendMessageInput & { orcaBranchBotId: string },
): Promise<{ message: Message; dto: MessageDTO; created: boolean }> {
  const publicId = input.conversationId;
  const botId = input.orcaBranchBotId;
  const findDup = async () => {
    if (!input.senderId || !input.clientMsgId) return null;
    // 升级前写进公开群的存量支线消息与伴生会话里的新消息一并去重（回复 / 拍板卡按 clientMsgId 幂等）
    const branch = await client.orcaGroupBranch.findUnique({ where: { conversationId_botId: { conversationId: publicId, botId } }, select: { branchConversationId: true } });
    return client.message.findFirst({
      where: {
        conversationId: { in: [publicId, ...(branch ? [branch.branchConversationId] : [])] },
        senderId: input.senderId,
        clientMsgId: input.clientMsgId,
      },
      include: { sender: { select: userLiteSelect } },
    });
  };
  const dup = await findDup();
  if (dup) return { message: dup, dto: await toMessageDTO(client, dup), created: false };
  try {
    const now = input.createdAt ?? new Date();
    const pub = await client.conversation.findUniqueOrThrow({ where: { id: publicId }, select: { lastSeq: true } });
    const branch = await ensureGroupBranch(client, publicId, botId);
    const companion = await client.conversation.update({
      where: { id: branch.branchConversationId },
      data: { lastSeq: { increment: 1 }, lastMessageAt: now },
      select: { lastSeq: true },
    });
    const msg = (await client.message.create({
      data: {
        conversationId: branch.branchConversationId,
        seq: companion.lastSeq,
        senderId: input.senderId,
        clientMsgId: input.clientMsgId ?? null,
        type: input.type,
        content: JSON.stringify(input.content),
        text: input.text,
        mentions: JSON.stringify(input.mentions ?? []),
        links: JSON.stringify(input.links ?? []),
        refType: input.refType ?? null,
        refId: input.refId ?? null,
        replyToId: input.replyToId ?? null,
        threadRootId: input.threadRootId ?? null,
        pageContext: null,
        orcaBranchBotId: botId,
        orcaBranchAnchorSeq: pub.lastSeq,
        // 与会话 lastMessageAt 同一时刻（会话摘要的最后时间 = 最后一条消息的时间）
        createdAt: now,
      },
      include: { sender: { select: userLiteSelect } },
    })) as MessageWithSender;
    // 受众：群成员中能 view 该 Bot 的真人（Bot 虚拟用户不收实时 / 推送）
    const audience = await withoutOrcaMembers(client, publicId, await branchAudience(client, await conversationUserIds(client, publicId), botId));
    if (audience.length) {
      await client.conversationMember.updateMany({ where: { conversationId: publicId, hidden: true, userId: { in: audience } }, data: { hidden: false } });
    }
    const readBy = input.readBy === undefined ? input.senderId : input.readBy;
    if (readBy) await bumpBranchRead(client, branch.id, readBy, msg.seq);
    const dto = await toMessageDTO(client, msg);
    queueEvent(audience, { type: "message.new", conversationId: publicId, message: dto });
    if (!input.createdAt && !input.silentPush) await queueMessagePush(client, publicId, dto, input.senderId, audience);
    if (input.threadRootId) {
      const updatedRoot = (await client.message.update({
        where: { id: input.threadRootId },
        data: { threadCount: { increment: 1 }, threadLastAt: now },
        include: { sender: { select: userLiteSelect } },
      })) as MessageWithSender;
      queueEvent(audience, { type: "message.updated", conversationId: publicId, message: await toMessageDTO(client, updatedRoot) });
    }
    return { message: msg, dto, created: true };
  } catch (e) {
    if (input.senderId && input.clientMsgId && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const again = await findDup();
      if (again) return { message: again, dto: await toMessageDTO(client, again), created: false };
    }
    throw e;
  }
}

async function systemMessage(client: DbClient, conversationId: string, text: string, opts?: { createdAt?: Date; readBy?: string | null }) {
  return appendMessage(client, {
    conversationId,
    senderId: null,
    type: "SYSTEM",
    content: { text },
    text,
    ...(opts?.createdAt ? { createdAt: opts.createdAt } : {}),
    ...(opts?.readBy !== undefined ? { readBy: opts.readBy } : {}),
  });
}

function directKeyOf(a: string, b: string) {
  return [a, b].sort().join(":");
}

/**
 * 校验目标用户列表中的机器人（isBot: true）当前操作者都可以使用：
 * Webhook 机器人必须由本人创建；AI Agent 必须对本人可见（私有 Agent 仅创建者，共享 Agent 按 ai:use 与可见角色）。
 * 防止直接传他人 botUserId 发起单聊或拉入群聊（超级管理员同样受限）。
 */
async function assertBotOwnership(
  client: DbClient,
  actorId: string,
  targetUserIds: string[],
  opts: { requireEnabled?: boolean; context?: "direct" | "group"; notFoundMessage?: string } = {},
) {
  if (!targetUserIds.length) return;
  const bots = await client.user.findMany({
    where: { id: { in: targetUserIds }, isBot: true },
    select: {
      id: true,
      webhookConnector: { select: { enabled: true, createdById: true } },
      aiAgent: { select: { enabled: true, createdById: true, visibility: true, visibleRoleIds: true, provider: { select: { enabled: true } } } },
      orcaVirtualBot: { select: { botId: true } },
    },
  });
  let viewer: AiViewer | null | undefined;
  for (const bot of bots) {
    if (bot.orcaVirtualBot) {
      // Orca Bot：先按“目标用户是否存在”同款失败关闭，避免泄露虚拟用户存在性；确认可用后才适用群聊限制
      if (!(await canUseOrcaVirtualUser(client, { id: actorId }, bot.id))) {
        throw new Error(opts.notFoundMessage ?? "用户不存在或已停用");
      }
      if (opts.context === "group") throw new Error("Orca Bot 暂不支持加入群聊");
      continue;
    }
    if (bot.aiAgent) {
      if (viewer === undefined) viewer = await loadAiViewer(client, actorId);
      if (!viewer || !isAgentVisibleTo(bot.aiAgent, viewer)) throw new Error("只能使用自己创建或对你开放的 AI Agent");
      if (opts.requireEnabled !== false && (!bot.aiAgent.enabled || !bot.aiAgent.provider.enabled)) throw new Error("AI Agent 已停用");
      continue;
    }
    if (!bot.webhookConnector || bot.webhookConnector.createdById !== actorId) {
      throw new Error("只能使用自己创建的 Webhook 机器人");
    }
    if (opts.requireEnabled !== false && !bot.webhookConnector.enabled) {
      throw new Error("Webhook 机器人已停用");
    }
  }
}

/**
 * 单聊中的 Webhook 机器人仅创建者本人可使用、AI Agent 仅可见者可使用：存量单聊（隔离前由他人发起 / 可见范围收窄后）不能再继续发送消息。
 * 机器人自身的回复不经过此处（入站回调走 sendBotMessage）。
 */
async function assertDirectBotUsable(client: DbClient, conversationId: string, senderId: string) {
  const botPeers = await client.conversationMember.findMany({
    where: { conversationId, userId: { not: senderId }, user: { isBot: true } },
    select: { userId: true },
  });
  await assertBotOwnership(client, senderId, botPeers.map((m) => m.userId), { requireEnabled: false });
}

/** 机器人对当前操作者可用（AI Studio 新建侧栏会话时校验）：规则同发起单聊 */
export async function assertBotUsable(client: DbClient, actorId: string, botUserId: string) {
  await assertBotOwnership(client, actorId, [botUserId]);
}

export async function getOrCreateDirect(client: DbClient, a: string, b: string): Promise<Conversation> {
  if (a === b) throw new Error("不能和自己发起单聊");
  const directKey = directKeyOf(a, b);
  const existing = await client.conversation.findUnique({ where: { directKey } });
  await assertBotOwnership(client, a, [b], { requireEnabled: !existing });
  if (existing) return existing;
  const count = await client.user.count({ where: { id: { in: [a, b] }, active: true } });
  if (count !== 2) throw new Error("用户不存在或已停用");
  try {
    return await client.conversation.create({
      data: {
        type: "DIRECT",
        directKey,
        members: { create: [{ userId: a }, { userId: b }] },
      },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const conv = await client.conversation.findUnique({ where: { directKey } });
      if (conv) return conv;
    }
    throw e;
  }
}

/** 每个用户每个机器人一个会话，单成员；directKey "bot:<key>:<uid>" 兜底并发 P2002 */
export async function getOrCreateBotConversation(client: DbClient, userId: string, botKey: BotKey): Promise<Conversation> {
  const directKey = `bot:${botKey}:${userId}`;
  const existing = await client.conversation.findUnique({ where: { directKey } });
  if (existing) return existing;
  // 兼容早期无 directKey 的机器人会话：命中则补键
  const legacy = await client.conversation.findFirst({
    where: { type: "BOT", botKey, directKey: null, members: { some: { userId } } },
  });
  if (legacy) {
    try {
      return await client.conversation.update({ where: { id: legacy.id }, data: { directKey } });
    } catch (e) {
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
        const conv = await client.conversation.findUnique({ where: { directKey } });
        if (conv) return conv;
      }
      return legacy;
    }
  }
  try {
    return await client.conversation.create({
      data: { type: "BOT", botKey, directKey, members: { create: [{ userId }] } },
    });
  } catch (e) {
    if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const conv = await client.conversation.findUnique({ where: { directKey } });
      if (conv) return conv;
    }
    throw e;
  }
}

export async function createGroup(client: DbClient, ownerId: string, name: string | undefined, memberIds: string[]): Promise<Conversation> {
  const others = [...new Set(memberIds.filter((id) => id !== ownerId))];
  if (!others.length) throw new Error("群聊至少需要选择 1 位其他成员");
  await assertBotOwnership(client, ownerId, others, { context: "group", notFoundMessage: "有成员不存在或已停用" });
  const users = await client.user.findMany({ where: { id: { in: [ownerId, ...others] }, active: true }, select: userLiteSelect });
  if (users.length !== others.length + 1) throw new Error("有成员不存在或已停用");
  const owner = users.find((u) => u.id === ownerId)!;
  const trimmed = (name ?? "").trim().slice(0, 40);
  const groupName =
    trimmed || others
      .map((id) => users.find((u) => u.id === id)?.name)
      .filter(Boolean)
      .slice(0, 3)
      .join("、");
  const conv = await client.conversation.create({
    data: {
      type: "GROUP",
      name: groupName,
      ownerId,
      members: { create: [{ userId: ownerId, role: "OWNER" }, ...others.map((userId) => ({ userId }))] },
    },
  });
  await systemMessage(client, conv.id, `${owner.name} 创建了群聊`, { readBy: ownerId });
  return conv;
}

// ── 群管理 ──

export async function renameGroup(client: DbClient, conversationId: string, actorId: string, name: string) {
  await requireMember(client, conversationId, actorId);
  const conv = await requireGroup(client, conversationId);
  const trimmed = name.trim().slice(0, 40);
  if (!trimmed) throw new Error("群名称不能为空");
  if (trimmed === conv.name) return;
  const user = await client.user.findUniqueOrThrow({ where: { id: actorId }, select: { name: true } });
  await client.conversation.update({ where: { id: conversationId }, data: { name: trimmed } });
  await systemMessage(client, conversationId, `${user.name} 将群聊名称改为「${trimmed}」`, { readBy: actorId });
  queueEvent(await conversationUserIds(client, conversationId), { type: "conversation.updated", conversationId });
}

export async function addGroupMembers(client: DbClient, conversationId: string, actorId: string, userIds: string[]) {
  await requireMember(client, conversationId, actorId);
  await requireGroup(client, conversationId);
  const requested = [...new Set(userIds)];
  // v5 #14 私有 Orca Bot：拉入人须对该 Bot 有 use 能力（插件开启；所有者或使用级以上被授权人，无超管旁路）。
  // 先于「已在群中」判定，免得无权者借报错探测隐藏 Bot 是否在群里；无权 → 与成员不存在同样拒绝 + 拒绝审计
  const orcaRows = requested.length
    ? await client.orcaBotVirtualUser.findMany({ where: { userId: { in: requested } }, select: { userId: true, botId: true } })
    : [];
  for (const r of orcaRows) {
    if (!(await canOperateGroupBot(client, actorId, r.botId))) {
      await recordOrcaDeniedAudit(client, { id: actorId }, "orca_bot", r.botId, "越权操作被拦截：无权把该 Bot 拉进群聊");
      throw new Error("有成员不存在或已停用");
    }
  }
  const orcaUserIds = new Set(orcaRows.map((r) => r.userId));
  const existing = new Set(await conversationUserIds(client, conversationId));
  const ids = requested.filter((id) => !existing.has(id));
  if (!ids.length) throw new Error("所选成员已在群聊中");
  const humanIds = ids.filter((id) => !orcaUserIds.has(id));
  await assertBotOwnership(client, actorId, humanIds, { context: "group", notFoundMessage: "有成员不存在或已停用" });
  const users = await client.user.findMany({ where: { id: { in: ids }, active: true }, select: userLiteSelect });
  if (users.length !== ids.length) throw new Error("有成员不存在或已停用");
  await client.conversationMember.createMany({ data: ids.map((userId) => ({ conversationId, userId })) });
  const addedBots = orcaRows.filter((r) => ids.includes(r.userId));
  for (const r of addedBots) {
    await client.orcaGroupBotMember.upsert({
      where: { conversationId_botId: { conversationId, botId: r.botId } },
      create: { conversationId, botId: r.botId, addedById: actorId },
      update: { addedById: actorId },
    });
  }
  const humans = users.filter((u) => !orcaUserIds.has(u.id));
  if (humans.length) {
    const actor = await client.user.findUniqueOrThrow({ where: { id: actorId }, select: { name: true } });
    await systemMessage(client, conversationId, `${actor.name} 邀请 ${humans.map((u) => u.name).join("、")} 加入群聊`, { readBy: actorId });
    queueEvent(humanIds, { type: "conversation.updated", conversationId });
  }
  if (addedBots.length) {
    // 私有 Bot 进群不发公开系统消息：只通知群里能看到它的人刷新成员列表
    const audience = new Set(await orcaBotsAudienceIds(client, addedBots.map((r) => r.botId), "view"));
    queueEvent((await conversationUserIds(client, conversationId)).filter((id) => audience.has(id)), { type: "conversation.updated", conversationId });
  }
}

export async function removeGroupMember(client: DbClient, conversationId: string, actorId: string, targetId: string) {
  const actor = await requireMember(client, conversationId, actorId);
  await requireGroup(client, conversationId);
  // v5 #14 私有 Orca Bot 成员：由对它有 use 能力的人移出（群主 / 管理员看不到它，也不能动它）；无权与不在群里同样措辞
  const orcaTarget = await client.orcaBotVirtualUser.findUnique({ where: { userId: targetId }, select: { botId: true } });
  if (orcaTarget) {
    const member = await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId: targetId } } });
    if (!member || !(await canOperateGroupBot(client, actorId, orcaTarget.botId))) throw new Error("成员不在群聊中");
    const audience = new Set(await orcaBotsAudienceIds(client, [orcaTarget.botId], "view"));
    const notify = (await conversationUserIds(client, conversationId)).filter((id) => audience.has(id));
    await client.conversationMember.delete({ where: { conversationId_userId: { conversationId, userId: targetId } } });
    await client.orcaGroupBotMember.deleteMany({ where: { conversationId, botId: orcaTarget.botId } });
    queueEvent(notify, { type: "conversation.updated", conversationId });
    return;
  }
  if (actor.role !== "OWNER" && actor.role !== "ADMIN") throw new Error("只有群主或管理员可以移除成员");
  const target = await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId: targetId } } });
  if (!target) throw new Error("成员不在群聊中");
  if (target.role === "OWNER") throw new Error("不能移除群主");
  const [a, t] = await Promise.all([
    client.user.findUniqueOrThrow({ where: { id: actorId }, select: { name: true } }),
    client.user.findUniqueOrThrow({ where: { id: targetId }, select: { name: true } }),
  ]);
  await client.conversationMember.delete({ where: { conversationId_userId: { conversationId, userId: targetId } } });
  await systemMessage(client, conversationId, `${a.name} 将 ${t.name} 移出群聊`, { readBy: actorId });
  queueEvent([targetId], { type: "conversation.removed", conversationId });
  // v5 Phase 3：被移出的人拉进群的私有 Bot 一起退出（只通知群里能看到该 Bot 的人）
  await cascadeIntroducerLeftGroup(client, { conversationId, userId: targetId, actorId });
}

export async function leaveGroup(client: DbClient, conversationId: string, userId: string) {
  const member = await requireMember(client, conversationId, userId);
  await requireGroup(client, conversationId);
  // 只数真人：群里只剩私有 Orca Bot 时最后一个人退出即解散
  const count = await client.conversationMember.count({ where: { conversationId, user: { orcaVirtualBot: { is: null } } } });
  if (member.role === "OWNER" && count > 1) throw new Error("群主退出前请先转让群主");
  const user = await client.user.findUniqueOrThrow({ where: { id: userId }, select: { name: true } });
  await client.conversationMember.delete({ where: { conversationId_userId: { conversationId, userId } } });
  queueEvent([userId], { type: "conversation.removed", conversationId });
  if (count <= 1) {
    // v5 Phase 3：私密支线的伴生会话随群一起删除（OrcaGroupBranch 随之级联）
    await client.conversation.deleteMany({ where: { orcaBranchOf: { conversationId } } });
    await client.conversation.delete({ where: { id: conversationId } });
    return;
  }
  await systemMessage(client, conversationId, `${user.name} 退出了群聊`, { readBy: userId });
  queueEvent(await conversationUserIds(client, conversationId), { type: "conversation.updated", conversationId });
  // v5 Phase 3：退群的人拉进群的私有 Bot 一起退出（只通知群里能看到该 Bot 的人）
  await cascadeIntroducerLeftGroup(client, { conversationId, userId, actorId: userId });
}

export async function transferGroupOwner(client: DbClient, conversationId: string, actorId: string, targetId: string) {
  const actor = await requireMember(client, conversationId, actorId);
  await requireGroup(client, conversationId);
  if (actor.role !== "OWNER") throw new Error("只有群主可以转让");
  await requireMember(client, conversationId, targetId);
  if (await client.orcaBotVirtualUser.findUnique({ where: { userId: targetId }, select: { botId: true } })) throw new Error("成员不在群聊中");
  if (targetId === actorId) throw new Error("不能转让给自己");
  await client.conversationMember.update({ where: { conversationId_userId: { conversationId, userId: targetId } }, data: { role: "OWNER" } });
  await client.conversationMember.update({ where: { conversationId_userId: { conversationId, userId: actorId } }, data: { role: "MEMBER" } });
  await client.conversation.update({ where: { id: conversationId }, data: { ownerId: targetId } });
  const [a, t] = await Promise.all([
    client.user.findUniqueOrThrow({ where: { id: actorId }, select: { name: true } }),
    client.user.findUniqueOrThrow({ where: { id: targetId }, select: { name: true } }),
  ]);
  await systemMessage(client, conversationId, `${a.name} 将群主转让给 ${t.name}`, { readBy: actorId });
  queueEvent(await conversationUserIds(client, conversationId), { type: "conversation.updated", conversationId });
}

// ── 消息操作 ──

export async function sendTextMessage(
  client: DbClient,
  input: {
    conversationId: string;
    senderId: string;
    content: unknown;
    clientMsgId?: string | null;
    replyToId?: string | null;
    threadRootId?: string | null;
    /** AI Studio 页面情境 JSON：只在侧栏会话中保存 */
    pageContext?: string | null;
  },
): Promise<{ message: Message; dto: MessageDTO; created: boolean }> {
  const conv = await client.conversation.findUnique({ where: { id: input.conversationId }, select: { type: true, studio: true, name: true, bizType: true } });
  if (!conv) throw new Error("会话不存在");
  await requireMember(client, input.conversationId, input.senderId);
  if (conv.type === "BOT") throw new Error("机器人会话不能回复");
  if (conv.type === "DIRECT") {
    if (await orcaDirectPeer(client, input.conversationId, input.senderId)) throw new Error("请在 Orca 话题中发送消息");
    await assertDirectBotUsable(client, input.conversationId, input.senderId);
  }
  const nativeGroup = await orcaNativeGroupOf(client, input.conversationId);
  if (input.replyToId) {
    const target = await client.message.findUnique({ where: { id: input.replyToId }, select: { conversationId: true } });
    // v5 Phase 3：被回复的支线消息在该群的伴生会话里，按公开群归属判定（能否看到由 resolveGroupBranch 判定）
    if (!target || (await publicConversationIdOf(client, target.conversationId)) !== input.conversationId) throw new Error("回复的消息不存在");
  }
  if (input.threadRootId) {
    await validateThreadRoot(client, input.conversationId, input.threadRootId);
  }
  const parsed = parseMessageContent(input.content);
  // v5 #13 Orca 原生群聊：消息经 Bridge 投递给被 @ 的成员 Bot（after 回调入队），不 @ 任何成员 Bot 的消息到不了 Orca
  if (nativeGroup) await assertNativeGroupMessageTargets(client, input.conversationId, parsed.mentions);
  // v5 #15 普通群私密支线：@ 群里的私有 Bot / 跟随支线消息 → 支线消息；越权直接拒绝（不落库）
  const orcaBranchBotId = nativeGroup
    ? null
    : await resolveGroupBranch(client, conv, {
        conversationId: input.conversationId,
        senderId: input.senderId,
        mentions: parsed.mentions,
        replyToId: input.replyToId,
        threadRootId: input.threadRootId,
      });
  // AI Studio 话题：首条消息作为话题标题（侧栏历史列表展示）
  if (conv.studio && !conv.name && parsed.text.trim()) {
    await client.conversation.update({ where: { id: input.conversationId }, data: { name: studioSessionTitle(parsed.text) } });
  }
  return appendMessage(client, {
    pageContext: conv.studio ? (input.pageContext ?? null) : null,
    conversationId: input.conversationId,
    senderId: input.senderId,
    type: "TEXT",
    content: parsed.content,
    text: parsed.text,
    mentions: parsed.mentions,
    links: parsed.links,
    clientMsgId: input.clientMsgId ?? null,
    replyToId: input.replyToId ?? null,
    threadRootId: input.threadRootId ?? null,
    orcaBranchBotId,
  });
}

export async function sendAttachmentMessage(
  client: DbClient,
  input: {
    conversationId: string;
    senderId: string;
    attachmentId: string;
    clientMsgId?: string | null;
    replyToId?: string | null;
    threadRootId?: string | null;
  },
): Promise<{ message: Message; dto: MessageDTO; created: boolean }> {
  const conv = await client.conversation.findUnique({ where: { id: input.conversationId }, select: { type: true } });
  if (!conv) throw new Error("会话不存在");
  await requireMember(client, input.conversationId, input.senderId);
  if (conv.type === "BOT") throw new Error("机器人会话不能发送附件");
  if (await orcaNativeGroupOf(client, input.conversationId)) throw new Error("Orca 原生群组暂不支持发送附件");
  if (conv.type === "DIRECT") {
    if (await orcaDirectPeer(client, input.conversationId, input.senderId)) throw new Error("请在 Orca 话题中发送消息");
    await assertDirectBotUsable(client, input.conversationId, input.senderId);
  }
  if (input.replyToId) {
    const target = await client.message.findUnique({ where: { id: input.replyToId }, select: { conversationId: true } });
    // v5 Phase 3：被回复的支线消息在该群的伴生会话里，按公开群归属判定（能否看到由 resolveGroupBranch 判定）
    if (!target || (await publicConversationIdOf(client, target.conversationId)) !== input.conversationId) throw new Error("回复的消息不存在");
  }
  if (input.threadRootId) {
    await validateThreadRoot(client, input.conversationId, input.threadRootId);
  }
  const att = await client.attachment.findUnique({ where: { id: input.attachmentId } });
  if (!att) throw new Error("附件不存在");
  if (att.uploaderId !== input.senderId || att.conversationId !== input.conversationId) {
    throw new Error("无权发送该附件");
  }
  // v5 #15：回复 / 话题跟随支线消息的附件同属该支线（发送者须能 view 该 Bot）
  const orcaBranchBotId = await resolveGroupBranch(client, conv, {
    conversationId: input.conversationId,
    senderId: input.senderId,
    mentions: [],
    replyToId: input.replyToId,
    threadRootId: input.threadRootId,
  });
  const isImage = SAFE_INLINE_IMAGES.has(att.mimeType);
  const url = `/api/im/files/${att.id}`;
  if (isImage) {
    const content: ImageContent = {
      attachmentId: att.id,
      url,
      filename: att.filename,
      mimeType: att.mimeType,
      size: att.size,
      width: att.width,
      height: att.height,
    };
    return appendMessage(client, {
      conversationId: input.conversationId,
      senderId: input.senderId,
      type: "IMAGE",
      content,
      text: "[图片]",
      clientMsgId: input.clientMsgId ?? null,
      replyToId: input.replyToId ?? null,
      threadRootId: input.threadRootId ?? null,
      orcaBranchBotId,
    });
  }
  const content: FileContent = {
    attachmentId: att.id,
    url,
    filename: att.filename,
    mimeType: att.mimeType,
    size: att.size,
  };
  return appendMessage(client, {
    conversationId: input.conversationId,
    senderId: input.senderId,
    type: "FILE",
    content,
    text: `[文件] ${att.filename}`,
    clientMsgId: input.clientMsgId ?? null,
    replyToId: input.replyToId ?? null,
    threadRootId: input.threadRootId ?? null,
    orcaBranchBotId,
  });
}

export function buildPlainTiptapDoc(text: string) {
  const lines = text.split("\n");
  return {
    type: "doc",
    content: lines.map((line) => ({
      type: "paragraph",
      ...(line ? { content: [{ type: "text", text: line }] } : {}),
    })),
  };
}

/**
 * Webhook 机器人回复：以机器人影子账号身份向其所在会话发消息（纯文本或通用卡片）。
 * 必须在事务内调用；clientMsgId 用于外部重试幂等。
 */
export async function sendBotReplyMessage(
  client: DbClient,
  input: {
    conversationId: string;
    botUserId: string;
    text?: string | null;
    card?: Card | null;
    clientMsgId?: string | null;
    replyToId?: string | null;
    threadRootId?: string | null;
    silentPush?: boolean;
    /** 自定义 Tiptap 文档（如带 attrs 的 AI 回复）；缺省时由 text 生成纯文本文档 */
    doc?: object | null;
  },
): Promise<{ message: Message; dto: MessageDTO; created: boolean }> {
  const conv = await client.conversation.findUnique({ where: { id: input.conversationId }, select: { type: true } });
  if (!conv) throw new Error("会话不存在");
  await requireMember(client, input.conversationId, input.botUserId);
  if (conv.type === "BOT") throw new Error("机器人会话不能回复");
  if (input.replyToId) {
    const target = await client.message.findUnique({ where: { id: input.replyToId }, select: { conversationId: true } });
    // v5 Phase 3：被回复的支线消息在该群的伴生会话里，按公开群归属判定（能否看到由 resolveGroupBranch 判定）
    if (!target || (await publicConversationIdOf(client, target.conversationId)) !== input.conversationId) throw new Error("回复的消息不存在");
  }
  if (input.threadRootId) {
    await validateThreadRoot(client, input.conversationId, input.threadRootId);
  }
  // v5 #15：Webhook / AI 机器人看不到私有 Bot 的支线消息，不能回复或跟进它们（与消息不存在同样拒绝）
  await resolveGroupBranch(client, conv, {
    conversationId: input.conversationId,
    senderId: input.botUserId,
    mentions: [],
    replyToId: input.replyToId,
    threadRootId: input.threadRootId,
  });
  const base = {
    conversationId: input.conversationId,
    senderId: input.botUserId,
    clientMsgId: input.clientMsgId ?? null,
    replyToId: input.replyToId ?? null,
    threadRootId: input.threadRootId ?? null,
    silentPush: input.silentPush,
  };
  if (input.card) {
    const card: Card = { ...input.card, template: "generic", actions: [], draft: null, plan: null };
    const text = [card.title, card.body].filter(Boolean).join("\n").slice(0, 5000);
    return appendMessage(client, { ...base, type: "CARD", content: card, text, links: card.ref ? [card.ref] : [] });
  }
  const text = (input.text ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) throw new Error("消息不能为空");
  if (text.length > 5000) throw new Error("消息不能超过 5000 字");
  return appendMessage(client, {
    ...base,
    type: "TEXT",
    content: input.doc ?? buildPlainTiptapDoc(text),
    text,
    links: extractLinks(text),
  });
}

/**
 * 从业务页面直接分享文档/审批等对象到指定会话或指定同事：
 * - 先校验分享人自身拥有该对象的查看权限；
 * - 实际以带 links 的 TEXT 消息发送，接收端通过 RefPreviewCard 按「查看者本人权限」动态渲染，防止敏感信息越权泄露。
 */
export async function shareRefMessage(
  client: DbClient,
  actor: RefViewer,
  input: {
    conversationId?: string | null;
    targetUserId?: string | null;
    refType: RefType;
    refId: string;
    note?: string | null;
    clientMsgId?: string | null;
  },
): Promise<{ conversationId: string; dto: MessageDTO }> {
  const [preview] = await resolveRefs(actor, [{ type: input.refType, id: input.refId }], client);
  if (!preview || !preview.ok) {
    throw new Error(preview?.reason === "forbidden" ? "你无权分享该内容" : "要分享的内容不存在");
  }

  let conversationId = input.conversationId ?? null;
  if (conversationId) {
    const conv = await client.conversation.findUnique({ where: { id: conversationId }, select: { type: true } });
    if (!conv) throw new Error("会话不存在");
    if (conv.type === "BOT") throw new Error("不能分享到机器人会话");
    await requireMember(client, conversationId, actor.id);
    if (conv.type === "DIRECT" && (await orcaDirectPeer(client, conversationId, actor.id))) throw new Error("请在 Orca 话题中发送消息");
    if (await orcaNativeGroupOf(client, conversationId)) throw new Error("不能分享到 Orca 原生群组");
  } else if (input.targetUserId) {
    const conv = await getOrCreateDirect(client, actor.id, input.targetUserId);
    conversationId = conv.id;
  } else {
    throw new Error("请选择要分享的会话或成员");
  }

  const trimmedNote = (input.note ?? "").trim().slice(0, 1000);
  const text = trimmedNote || `分享了${REF_LABEL[input.refType] ?? "内容"}`;
  const { dto } = await appendMessage(client, {
    conversationId,
    senderId: actor.id,
    type: "TEXT",
    content: buildPlainTiptapDoc(text),
    text,
    links: [{ type: input.refType, id: input.refId }],
    refType: input.refType,
    refId: input.refId,
    clientMsgId: input.clientMsgId ?? null,
  });
  return { conversationId, dto };
}

/** v5 #15：看不到的支线消息与不存在同样处理（编辑 / 表情 / 撤回都不能借它探测或触达） */
async function requireMessageVisible(client: DbClient, userId: string, msg: { orcaBranchBotId: string | null }) {
  if (!(await canViewBranchMessage(client, userId, msg))) throw new Error("消息不存在");
}

/** 消息更新事件的接收人：支线消息只给群成员中能 view 该 Bot 的人（conversationId 为公开会话） */
async function messageEventIds(client: DbClient, conversationId: string, msg: { orcaBranchBotId: string | null }): Promise<string[]> {
  const ids = await conversationUserIds(client, conversationId);
  return msg.orcaBranchBotId ? branchAudience(client, ids, msg.orcaBranchBotId) : ids;
}

export async function editMessage(
  client: DbClient,
  input: { messageId: string; userId: string; content: unknown },
): Promise<MessageDTO> {
  const msg = await client.message.findUnique({ where: { id: input.messageId }, include: { sender: { select: userLiteSelect } } });
  if (!msg) throw new Error("消息不存在");
  // v5 Phase 3：伴生会话里的支线消息归属公开群（成员资格、事件都按公开群）
  const conversationId = await publicConversationIdOf(client, msg.conversationId);
  await requireMember(client, conversationId, input.userId);
  await requireMessageVisible(client, input.userId, msg);
  if (msg.senderId !== input.userId) throw new Error("只能编辑自己发送的消息");
  if (msg.type !== "TEXT") throw new Error("仅文本消息支持编辑");
  if (msg.recalledAt) throw new Error("已撤回的消息不能编辑");
  if (Date.now() - msg.createdAt.getTime() > EDIT_WINDOW_MS) throw new Error("超过 24 小时的消息不能编辑");

  const parsed = parseMessageContent(input.content);
  // v5 #15：编辑不能改变可见范围（公开消息不能借编辑 @ 私有 Bot，支线消息也不能借编辑变公开）
  const conv = await client.conversation.findUnique({ where: { id: conversationId }, select: { type: true, bizType: true } });
  if (conv?.type === "GROUP" && !(await orcaNativeGroupOf(client, conversationId))) {
    const branch = await resolveGroupBranch(client, conv, {
      conversationId,
      senderId: input.userId,
      mentions: parsed.mentions,
      replyToId: msg.replyToId,
      threadRootId: msg.threadRootId,
    });
    if ((branch ?? null) !== (msg.orcaBranchBotId ?? null)) throw new Error("编辑不能改变消息的可见范围，请重新发送");
  }
  const updated = await client.message.update({
    where: { id: input.messageId },
    data: {
      content: JSON.stringify(parsed.content),
      text: parsed.text,
      mentions: JSON.stringify(parsed.mentions),
      links: JSON.stringify(parsed.links),
      editedAt: new Date(),
    },
    include: { sender: { select: userLiteSelect } },
  });
  const dto = await toMessageDTO(client, updated);
  queueEvent(await messageEventIds(client, conversationId, msg), {
    type: "message.updated",
    conversationId,
    message: dto,
  });
  return dto;
}

export async function toggleReaction(
  client: DbClient,
  input: { messageId: string; userId: string; emoji: string },
): Promise<{ message: MessageDTO; added: boolean }> {
  const emoji = input.emoji.trim();
  if (!emoji || emoji.length > 16) throw new Error("无效的表情");
  const msg = await client.message.findUnique({ where: { id: input.messageId }, include: { sender: { select: userLiteSelect } } });
  if (!msg) throw new Error("消息不存在");
  const conversationId = await publicConversationIdOf(client, msg.conversationId);
  await requireMember(client, conversationId, input.userId);
  await requireMessageVisible(client, input.userId, msg);
  if (msg.type === "SYSTEM" || msg.recalledAt) throw new Error("该消息不支持表情回应");

  const key = { messageId: msg.id, userId: input.userId, emoji };
  const existing = await client.messageReaction.findUnique({ where: { messageId_userId_emoji: key } });
  let added = false;
  if (existing) {
    await client.messageReaction.delete({ where: { messageId_userId_emoji: key } });
  } else {
    try {
      await client.messageReaction.create({ data: key });
      added = true;
    } catch (e) {
      if (!(e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002")) throw e;
    }
  }
  const dto = await toMessageDTO(client, msg);
  queueEvent(await messageEventIds(client, conversationId, msg), {
    type: "message.updated",
    conversationId,
    message: dto,
  });
  return { message: dto, added };
}

export async function recallMessage(client: DbClient, messageId: string, userId: string) {
  const msg = await client.message.findUnique({ where: { id: messageId }, include: { sender: { select: userLiteSelect } } });
  if (!msg) throw new Error("消息不存在");
  const conversationId = await publicConversationIdOf(client, msg.conversationId);
  await requireMember(client, conversationId, userId);
  await requireMessageVisible(client, userId, msg);
  if (msg.senderId !== userId) throw new Error("只能撤回自己发送的消息");
  if (msg.type !== "TEXT" && msg.type !== "IMAGE" && msg.type !== "FILE") throw new Error("该类型消息不支持撤回");
  if (msg.recalledAt) return;
  if (Date.now() - msg.createdAt.getTime() > RECALL_WINDOW_MS) throw new Error("超过 2 分钟的消息不能撤回");
  const updated = await client.message.update({
    where: { id: messageId },
    data: { recalledAt: new Date() },
    include: { sender: { select: userLiteSelect } },
  });
  const dto = await toMessageDTO(client, updated);
  queueEvent(await messageEventIds(client, conversationId, msg), {
    type: "message.updated",
    conversationId,
    message: dto,
  });
}

export async function markRead(client: DbClient, userId: string, conversationId: string, seq: number) {
  const member = await requireMember(client, conversationId, userId);
  const conv = await client.conversation.findUnique({ where: { id: conversationId }, select: { lastSeq: true, type: true } });
  if (!conv) throw new Error("会话不存在");
  const next = Math.min(Math.max(0, seq), conv.lastSeq);
  // v5 Phase 3：读到公开序号 next 时，viewer 能看到的各私密支线也读到锚点不超过 next 的最后一条（只通知本人）
  const branchAdvanced = conv.type === "GROUP" ? await advanceBranchReads(client, userId, conversationId, next) : false;
  if (next <= member.lastReadSeq) {
    if (branchAdvanced) queueEvent([userId], { type: "read", conversationId, userId, seq: member.lastReadSeq });
    return;
  }
  await client.conversationMember.update({
    where: { conversationId_userId: { conversationId, userId } },
    data: { lastReadSeq: next },
  });
  const recipients = conv.type === "BOT" ? [userId] : await conversationUserIds(client, conversationId);
  queueEvent(recipients, { type: "read", conversationId, userId, seq: next });
  queuePushClear(userId, conversationId, next);
}

/** 轻量标记为未读（零迁移）：把当前用户的 lastReadSeq 回退至 max(0, lastSeq - 1)，仅通知本人 */
export async function markUnread(client: DbClient, userId: string, conversationId: string) {
  await requireMember(client, conversationId, userId);
  const conv = await client.conversation.findUnique({ where: { id: conversationId }, select: { lastSeq: true } });
  if (!conv) throw new Error("会话不存在");
  if (conv.lastSeq <= 0) return { lastReadSeq: 0 };
  const next = Math.max(0, conv.lastSeq - 1);
  await client.conversationMember.update({
    where: { conversationId_userId: { conversationId, userId } },
    data: { lastReadSeq: next },
  });
  queueEvent([userId], { type: "conversation.updated", conversationId });
  return { lastReadSeq: next };
}

export async function setConversationPrefs(
  client: DbClient,
  userId: string,
  conversationId: string,
  prefs: { pinned?: boolean; muted?: boolean; hidden?: boolean },
) {
  await requireMember(client, conversationId, userId);
  const data: Record<string, boolean> = {};
  if (prefs.pinned !== undefined) data.pinned = prefs.pinned;
  if (prefs.muted !== undefined) data.muted = prefs.muted;
  if (prefs.hidden !== undefined) data.hidden = prefs.hidden;
  if (!Object.keys(data).length) return;
  await client.conversationMember.update({ where: { conversationId_userId: { conversationId, userId } }, data });
  queueEvent([userId], { type: "conversation.updated", conversationId });
}
