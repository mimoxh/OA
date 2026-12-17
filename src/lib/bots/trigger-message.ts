/**
 * 触发机器人的那条用户消息。投递路由（./dispatch.ts）加载一次，三类机器人的投递器共用。
 *
 * 对任何类型都不触发的情况只在这里判断：没有发送者、发送者是机器人（防止机器人互相触发）、发送者已停用、系统消息、已撤回。
 * 各类型自己的条件（消息类型、私密支线、触发方式、可见范围）留在各自的投递器里。
 */
import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { parseStringArray } from "@/lib/ai/shared";
import type { DbClient } from "@/lib/db";

const INCLUDE = {
  sender: { select: { id: true, name: true, email: true, title: true, isBot: true, active: true } },
  conversation: { select: { id: true, type: true, name: true, bizType: true, bizId: true, studio: true } },
} satisfies Prisma.MessageInclude;

type LoadedMessage = Prisma.MessageGetPayload<{ include: typeof INCLUDE }>;

export type BotTriggerMessage = LoadedMessage & {
  senderId: string;
  sender: NonNullable<LoadedMessage["sender"]>;
  /** mentions 的解析结果：用户 id，@所有人是 "all" */
  mentionedIds: string[];
  /** 被回复消息、话题根消息的发送者 */
  replyToSenderId: string | null;
  threadRootSenderId: string | null;
};

/** 消息不存在或对任何机器人都不触发时返回 null */
export async function loadBotTriggerMessage(client: DbClient, messageId: string): Promise<BotTriggerMessage | null> {
  const message = await client.message.findUnique({ where: { id: messageId }, include: INCLUDE });
  if (!message?.sender || message.sender.isBot || !message.sender.active) return null;
  if (message.type === "SYSTEM" || message.recalledAt) return null;
  const relatedIds = [message.replyToId, message.threadRootId].filter((id): id is string => !!id);
  const related = relatedIds.length ? await client.message.findMany({ where: { id: { in: relatedIds } }, select: { id: true, senderId: true } }) : [];
  const senderOf = (id: string | null) => related.find((m) => m.id === id)?.senderId ?? null;
  return {
    ...message,
    senderId: message.sender.id,
    sender: message.sender,
    mentionedIds: parseStringArray(message.mentions),
    replyToSenderId: senderOf(message.replyToId),
    threadRootSenderId: senderOf(message.threadRootId),
  };
}
