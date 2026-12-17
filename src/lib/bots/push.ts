/**
 * AI 机器人主动推送的唯一投递引擎：内置助手的主动消息 / 定时任务（ai/agent-proactive.ts）与 Hermes 的 MCP 推送（ai/hermes-push.ts）共用。
 *
 * 引擎负责两条渠道相同的步骤：24 小时幂等 → 分钟 / 小时限流 → 确保单聊存在或拉机器人进群 → 以机器人身份追加消息 → 回填日志。
 * 谁能推送、能推给谁由各渠道在调用前判定；配置与日志仍是两套表，由 PushStore 的两个适配器读写（规格 D7）。
 * 消息直接追加到 IM（appendMessage），不经过用户发消息的入口，所以不会触发 AI 自动回复或 Webhook 出站。
 */
import "server-only";
import { Prisma } from "@/generated/prisma/client";
import type { db as Db, DbClient } from "@/lib/db";
import { ensureDirectChat } from "@/lib/ai/hermes-chat";
import { buildAiReplyDoc } from "@/lib/ai/shared";
import { extractLinks } from "@/lib/im/content";
import { addGroupMembers, appendMessage } from "@/lib/im/service";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { PUSH_DEDUP_WINDOW_MS, pushTargetKey, type PushTargetRef } from "./push-shared";

/** 预期内的拒绝：message 展示给用户（Hermes 则返回给调用方），reason 决定审计动作 */
export class PushDenied extends Error {
  constructor(
    message: string,
    readonly reason: "denied" | "disabled" | "rate_limited" = "denied",
  ) {
    super(message);
  }
}

export type PushTarget = PushTargetRef & {
  label: string;
  /** 白名单行的 id；不经白名单的目标（个人提醒、经确认的发送）为 null */
  whitelistId: string | null;
  /** 个人提醒（发到任务所有人自己的私聊）：按这个私聊单独限流，不占机器人的共享额度 */
  personal: boolean;
  /** 机器人不在群里时，依次尝试以谁的身份拉它进群 */
  adders: readonly (string | null | undefined)[];
  /** 去重与限流之后、写入之前在同一事务里再校验一次；不可投递时抛 PushDenied */
  recheck?: (tx: DbClient) => Promise<void>;
};

export type PushSource = "manual" | "task" | "tool" | "draft" | "mcp";
export type PushLimits = { ratePerMinute: number; ratePerHour: number };

export type BotPush = {
  botUserId: string;
  target: PushTarget;
  text: string;
  source: PushSource;
  taskId?: string | null;
  dedupKey?: string | null;
  limits: PushLimits;
};

export type PushResult = {
  deduplicated: boolean;
  conversationId: string | null;
  messageId: string | null;
  createdConversation?: true;
  joinedGroup?: true;
};

// ── 两套表的适配器 ──

export type PushTargetRow = { id: string; kind: string; refId: string; isDefault: boolean; createdById: string | null };
type PushLogRow = { id: string; createdAt: Date; conversationId: string | null; messageId: string | null };
type PushLogEntry = { push: BotPush; dedupSlot: string | null; conversationId: string; createdAt: Date };

/** 一份推送配置（内置助手按 agentId，Hermes 按 profileId）的白名单与日志 */
export type PushStore = {
  /** 报错措辞：限流用「发送」或「推送」；cannotJoin 是没有人能代为拉机器人入群时的原因 */
  verb: "发送" | "推送";
  cannotJoin: string;
  listTargets: (client: DbClient) => Promise<PushTargetRow[]>;
  saveTarget: (client: DbClient, target: { kind: string; refId: string; isDefault: boolean; createdById: string }) => Promise<unknown>;
  removeTargets: (client: DbClient, ids: string[]) => Promise<unknown>;
  dedupSlot: (target: PushTarget, dedupKey: string) => string;
  findLog: (client: DbClient, dedupSlot: string) => Promise<PushLogRow | null>;
  /** 去重窗口已过：让出唯一索引，同一 dedupKey 可以再发 */
  releaseSlot: (client: DbClient, logId: string) => Promise<unknown>;
  /** since 之后的投递数；personalConversationId 为 null 时只数占用共享额度的投递 */
  countSince: (client: DbClient, since: Date, personalConversationId: string | null) => Promise<number>;
  createLog: (client: DbClient, entry: PushLogEntry) => Promise<{ id: string }>;
  setLogMessage: (client: DbClient, logId: string, messageId: string) => Promise<unknown>;
};

/** AiAgentProactive*：内置助手，一个助手一份 */
export function agentPushStore(agentId: string): PushStore {
  return {
    verb: "发送",
    cannotJoin: "助手不在目标群中，且授权人已不在群内，无法自动拉助手入群",
    listTargets: (client) => client.aiAgentProactiveTarget.findMany({ where: { agentId }, orderBy: { createdAt: "asc" } }),
    saveTarget: (client, { kind, refId, isDefault, createdById }) =>
      client.aiAgentProactiveTarget.upsert({
        where: { agentId_kind_refId: { agentId, kind, refId } },
        create: { agentId, kind, refId, isDefault, createdById },
        update: { isDefault },
      }),
    removeTargets: (client, ids) => client.aiAgentProactiveTarget.deleteMany({ where: { agentId, id: { in: ids } } }),
    dedupSlot: (target, dedupKey) => `${pushTargetKey(target)}|${dedupKey}`,
    findLog: (client, dedupSlot) => client.aiAgentProactiveLog.findUnique({ where: { agentId_dedupSlot: { agentId, dedupSlot } } }),
    releaseSlot: (client, id) => client.aiAgentProactiveLog.update({ where: { id }, data: { dedupSlot: null } }),
    countSince: (client, since, personalConversationId) =>
      client.aiAgentProactiveLog.count({
        where: { agentId, createdAt: { gt: since }, ...(personalConversationId ? { conversationId: personalConversationId } : { source: { not: "reminder" } }) },
      }),
    createLog: async (client, { push, ...log }) => {
      // 日志挂在配置下（外键）：个人提醒 / 草稿发送时助手可能还没有配置行
      await client.aiAgentProactiveConfig.upsert({ where: { agentId }, create: { agentId }, update: {} });
      return client.aiAgentProactiveLog.create({ data: { agentId, source: push.target.personal ? "reminder" : push.source, taskId: push.taskId ?? null, ...log } });
    },
    setLogMessage: (client, id, messageId) => client.aiAgentProactiveLog.update({ where: { id }, data: { messageId } }),
  };
}

/** AiHermesPush*：Hermes，一个 profile 一份（绑定它的助手共用） */
export function hermesPushStore(profileId: string): PushStore {
  return {
    verb: "推送",
    cannotJoin: "发言助手不在目标群中，且把该群加入白名单的成员已不在群内，无法自动拉助手入群",
    listTargets: (client) => client.aiHermesPushTarget.findMany({ where: { profileId }, orderBy: { createdAt: "asc" } }),
    saveTarget: (client, { kind, refId, isDefault, createdById }) =>
      client.aiHermesPushTarget.upsert({
        where: { profileId_kind_refId: { profileId, kind, refId } },
        create: { profileId, kind, refId, isDefault, createdById },
        update: { isDefault },
      }),
    removeTargets: (client, ids) => client.aiHermesPushTarget.deleteMany({ where: { profileId, id: { in: ids } } }),
    dedupSlot: (target, dedupKey) => `${target.whitelistId}|${dedupKey}`,
    findLog: (client, dedupSlot) => client.aiHermesPushLog.findUnique({ where: { profileId_dedupSlot: { profileId, dedupSlot } } }),
    releaseSlot: (client, id) => client.aiHermesPushLog.update({ where: { id }, data: { dedupSlot: null } }),
    // Hermes 只推送到白名单，没有个人提醒
    countSince: (client, since) => client.aiHermesPushLog.count({ where: { profileId, createdAt: { gt: since } } }),
    createLog: (client, { push, ...log }) => client.aiHermesPushLog.create({ data: { profileId, targetId: push.target.whitelistId, ...log } }),
    setLogMessage: (client, id, messageId) => client.aiHermesPushLog.update({ where: { id }, data: { messageId } }),
  };
}

// ── 投递 ──

const slotOf = (store: PushStore, push: BotPush) => (push.dedupKey ? store.dedupSlot(push.target, push.dedupKey) : null);

async function findDuplicate(client: DbClient, store: PushStore, slot: string | null, now: Date): Promise<PushResult | null> {
  const log = slot && (await store.findLog(client, slot));
  if (!log) return null;
  if (log.createdAt.getTime() > now.getTime() - PUSH_DEDUP_WINDOW_MS) return { deduplicated: true, conversationId: log.conversationId, messageId: log.messageId };
  await store.releaseSlot(client, log.id);
  return null;
}

async function assertWithinRate(client: DbClient, store: PushStore, { target, botUserId, limits }: BotPush, now: Date): Promise<void> {
  let personalConversationId: string | null = null;
  if (target.personal) {
    const dm = await client.conversation.findUnique({ where: { directKey: directKeyOf(target.refId, botUserId) }, select: { id: true } });
    if (!dm) return;
    personalConversationId = dm.id;
  }
  const countWithin = (ms: number) => store.countSince(client, new Date(now.getTime() - ms), personalConversationId);
  const [perMinute, perHour] = await Promise.all([countWithin(60_000), countWithin(3_600_000)]);
  const deny = (unit: string, max: number) => new PushDenied(`${store.verb}过于频繁：每${unit}最多 ${max} 条，请稍后再试`, "rate_limited");
  if (perMinute >= limits.ratePerMinute) throw deny("分钟", limits.ratePerMinute);
  if (perHour >= limits.ratePerHour) throw deny("小时", limits.ratePerHour);
}

/** 在调用方的事务里投递一条消息 */
export async function deliverBotPush(tx: DbClient, store: PushStore, push: BotPush, now: Date): Promise<PushResult> {
  const { botUserId, target, text } = push;
  const dedupSlot = slotOf(store, push);
  const duplicate = await findDuplicate(tx, store, dedupSlot, now);
  if (duplicate) return duplicate;
  await assertWithinRate(tx, store, push, now);
  await target.recheck?.(tx);

  let conversationId = target.refId;
  let createdConversation = false;
  let joinedGroup = false;
  if (target.kind === "dm") {
    ({ conversationId, created: createdConversation } = await ensureDirectChat(tx, target.refId, botUserId));
  } else {
    const group = await tx.conversation.findUnique({ where: { id: target.refId }, select: { type: true } });
    if (group?.type !== "GROUP") throw new PushDenied(`${target.label}：群聊不存在或已解散`);
    joinedGroup = await ensureBotInGroup(tx, store, conversationId, botUserId, target.adders);
  }
  const log = await store.createLog(tx, { push, dedupSlot, conversationId, createdAt: now });
  const { message } = await appendMessage(tx, { conversationId, senderId: botUserId, type: "TEXT", content: buildAiReplyDoc(text), text, links: extractLinks(text) });
  await store.setLogMessage(tx, log.id, message.id);
  return { deduplicated: false, conversationId, messageId: message.id, ...(createdConversation && { createdConversation }), ...(joinedGroup && { joinedGroup }) };
}

/** 独立事务投递，提交后下发实时事件。同一 dedupKey 并发时由唯一索引兜底，后到的一方返回已发送的那条 */
export async function sendBotPush(client: typeof Db, store: PushStore, push: BotPush, now: Date): Promise<PushResult> {
  try {
    const { result, flush } = await withRealtimeBuffer(() => client.$transaction((tx) => deliverBotPush(tx, store, push, now)));
    await flush();
    return result;
  } catch (e) {
    if (push.dedupKey && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const duplicate = await findDuplicate(client, store, slotOf(store, push), now);
      if (duplicate) return duplicate;
    }
    throw e;
  }
}

// ── 会话与群成员 ──

export const directKeyOf = (a: string, b: string) => [a, b].sort().join(":");

export async function isConversationMember(client: DbClient, conversationId: string, userId: string | null | undefined): Promise<boolean> {
  if (!userId) return false;
  return !!(await client.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId } }, select: { userId: true } }));
}

/**
 * 机器人不在群里时，以授权人（把该群加入白名单的成员 / 确认发送的成员）的身份把它拉进群，与手动邀请走同一套校验。
 * 返回 true 表示本次新加入。
 */
export async function ensureBotInGroup(tx: DbClient, store: PushStore, conversationId: string, botUserId: string, adders: PushTarget["adders"]): Promise<boolean> {
  if (await isConversationMember(tx, conversationId, botUserId)) return false;
  for (const userId of new Set(adders)) {
    if (!userId) continue;
    const user = await tx.user.findUnique({ where: { id: userId }, select: { active: true } });
    if (!user?.active || !(await isConversationMember(tx, conversationId, userId))) continue;
    await addGroupMembers(tx, conversationId, userId, [botUserId]);
    return true;
  }
  throw new PushDenied(store.cannotJoin);
}
