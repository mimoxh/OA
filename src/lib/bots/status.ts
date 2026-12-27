import type { BotWorkingState, WebhookBotRunState } from "@/lib/im/types";
import { publish } from "@/lib/realtime/publish";
import { queueEvent } from "@/lib/realtime/buffer";
import {
  botStatusKey,
  clampBotStatusTtlSeconds,
  DEFAULT_BOT_STATUS_TTL_SECONDS,
  DEFAULT_DISPATCHING_STATUS_TEXT,
  DEFAULT_TYPING_STATUS_TEXT,
  FAILED_BOT_STATUS_TTL_SECONDS,
  formatWebhookDeliveryError,
  normalizeBotStatusText,
} from "./status-shared";

type StoredBotStatus = {
  status: BotWorkingState;
  /** 仅用于出站投递竞态防线：避免慢返回的 2xx 覆盖抢先到达的 /typing 或复活已被 /reply 清除的状态 */
  runToken: string | null;
};

declare global {
  var __oaWebhookBotStatusStore: Map<string, StoredBotStatus> | undefined;
}

function getStore(): Map<string, StoredBotStatus> {
  if (!globalThis.__oaWebhookBotStatusStore) {
    globalThis.__oaWebhookBotStatusStore = new Map();
  }
  return globalThis.__oaWebhookBotStatusStore;
}

function isExpired(status: BotWorkingState, nowMs: number): boolean {
  const exp = Date.parse(status.expiresAt);
  return !Number.isFinite(exp) || exp <= nowMs;
}

/** 清理已过期条目（读取与写入前调用，避免常驻内存膨胀） */
export function pruneExpiredBotStatuses(nowMs = Date.now()): number {
  const store = getStore();
  let removed = 0;
  for (const [k, entry] of store) {
    if (isExpired(entry.status, nowMs)) {
      store.delete(k);
      removed++;
    }
  }
  return removed;
}

/** 仅用于测试重置 */
export function resetBotStatusStoreForTest() {
  getStore().clear();
}

export function buildBotStatusUpsertEvent(status: BotWorkingState): Record<string, unknown> {
  return {
    type: "bot.status",
    action: "upsert",
    status,
  };
}

export function buildBotStatusClearEvent(input: {
  conversationId: string;
  threadRootId: string | null;
  botUserId: string;
}): Record<string, unknown> {
  return {
    type: "bot.status",
    action: "clear",
    conversationId: input.conversationId,
    threadRootId: input.threadRootId ?? null,
    botUserId: input.botUserId,
  };
}

export type UpsertBotStatusInput = {
  conversationId: string;
  threadRootId?: string | null;
  botUserId: string;
  botName: string;
  botAvatar: string;
  botOwnerId?: string | null;
  state: WebhookBotRunState;
  statusText?: string | null;
  errorText?: string | null;
  ttlSeconds?: number | null;
  /** 默认在已有同 key 未过期非失败记录时延续其 startedAt，保证计时连续 */
  preserveStartedAt?: boolean;
  triggerMessageId?: string | null;
  runToken?: string | null;
  now?: Date;
};

/** 写入或更新某机器人在某会话（及话题）中的运行态，返回最新状态对象 */
export function upsertBotWorkingStatus(input: UpsertBotStatusInput): BotWorkingState {
  const nowDate = input.now ?? new Date();
  const nowMs = nowDate.getTime();
  pruneExpiredBotStatuses(nowMs);

  const store = getStore();
  const threadRootId = input.threadRootId ?? null;
  const key = botStatusKey(input.conversationId, threadRootId, input.botUserId);
  const existing = store.get(key);
  const preserve = input.preserveStartedAt !== false;
  const reuseStartedAt =
    preserve &&
    existing &&
    !isExpired(existing.status, nowMs) &&
    existing.status.state !== "failed" &&
    input.state !== "failed";

  const ttlSec =
    input.state === "failed"
      ? (typeof input.ttlSeconds === "number" && Number.isFinite(input.ttlSeconds) && input.ttlSeconds > 0
          ? Math.round(input.ttlSeconds)
          : FAILED_BOT_STATUS_TTL_SECONDS)
      : clampBotStatusTtlSeconds(input.ttlSeconds ?? DEFAULT_BOT_STATUS_TTL_SECONDS);

  const fallbackText =
    input.state === "dispatching"
      ? DEFAULT_DISPATCHING_STATUS_TEXT
      : input.state === "failed"
        ? "投递失败"
        : DEFAULT_TYPING_STATUS_TEXT;

  const status: BotWorkingState = {
    conversationId: input.conversationId,
    threadRootId,
    botUserId: input.botUserId,
    botName: input.botName,
    botAvatar: input.botAvatar,
    botOwnerId: input.botOwnerId ?? existing?.status.botOwnerId ?? null,
    state: input.state,
    statusText: normalizeBotStatusText(input.statusText, fallbackText),
    errorText: input.state === "failed" ? (input.errorText ?? "投递失败") : null,
    startedAt: reuseStartedAt ? existing.status.startedAt : nowDate.toISOString(),
    updatedAt: nowDate.toISOString(),
    expiresAt: new Date(nowMs + ttlSec * 1000).toISOString(),
    triggerMessageId: input.triggerMessageId !== undefined ? input.triggerMessageId : (existing?.status.triggerMessageId ?? null),
  };

  store.set(key, {
    status,
    runToken: input.runToken !== undefined ? input.runToken : (existing?.runToken ?? null),
  });
  return status;
}

/**
 * 出站投递启动：立刻置为 dispatching 并广播给会话成员（零等待空白）。
 * 返回 runToken，供投递结果回调防竞态使用。
 */
export async function activateOutboundBotStatus(input: {
  conversationId: string;
  threadRootId?: string | null;
  botUserId: string;
  botName: string;
  botAvatar: string;
  botOwnerId?: string | null;
  triggerMessageId: string;
  runToken: string;
  recipientUserIds: string[];
  now?: Date;
}): Promise<BotWorkingState> {
  const status = upsertBotWorkingStatus({
    conversationId: input.conversationId,
    threadRootId: input.threadRootId ?? null,
    botUserId: input.botUserId,
    botName: input.botName,
    botAvatar: input.botAvatar,
    botOwnerId: input.botOwnerId ?? null,
    state: "dispatching",
    statusText: DEFAULT_DISPATCHING_STATUS_TEXT,
    ttlSeconds: DEFAULT_BOT_STATUS_TTL_SECONDS,
    preserveStartedAt: false,
    triggerMessageId: input.triggerMessageId,
    runToken: input.runToken,
    now: input.now,
  });
  if (input.recipientUserIds.length) {
    await publish([{ userIds: input.recipientUserIds, event: buildBotStatusUpsertEvent(status) }]);
  }
  return status;
}

/**
 * 出站投递完成回调：
 * - 成功（HTTP 2xx）：仅当当前记录仍属于本次投递的 dispatching 态时转入 working（保持 startedAt 不归零，不覆盖抢先到达的 /typing 自定义文案，也不复活已被 /reply 清除的状态）；
 * - 失败：仅当当前记录仍属于本次投递时转入 failed，写入脱敏 errorText 并广播。
 */
export async function settleOutboundBotStatus(input: {
  conversationId: string;
  threadRootId?: string | null;
  botUserId: string;
  runToken: string;
  ok: boolean;
  httpStatus?: number | null;
  rawError?: string | null;
  recipientUserIds: string[];
  now?: Date;
}): Promise<BotWorkingState | null> {
  const nowDate = input.now ?? new Date();
  const nowMs = nowDate.getTime();
  pruneExpiredBotStatuses(nowMs);

  const store = getStore();
  const threadRootId = input.threadRootId ?? null;
  const key = botStatusKey(input.conversationId, threadRootId, input.botUserId);
  const current = store.get(key);
  if (!current || current.runToken !== input.runToken) return null;

  if (input.ok) {
    // 若 /typing 已在 HTTP 响应返回前将状态推进为 working，保留其自定义阶段文案
    if (current.status.state !== "dispatching") return current.status;
    const status = upsertBotWorkingStatus({
      conversationId: current.status.conversationId,
      threadRootId: current.status.threadRootId,
      botUserId: current.status.botUserId,
      botName: current.status.botName,
      botAvatar: current.status.botAvatar,
      botOwnerId: current.status.botOwnerId,
      state: "working",
      statusText: current.status.statusText,
      ttlSeconds: DEFAULT_BOT_STATUS_TTL_SECONDS,
      preserveStartedAt: true,
      triggerMessageId: current.status.triggerMessageId ?? null,
      runToken: input.runToken,
      now: nowDate,
    });
    if (input.recipientUserIds.length) {
      await publish([{ userIds: input.recipientUserIds, event: buildBotStatusUpsertEvent(status) }]);
    }
    return status;
  }

  const errorText = formatWebhookDeliveryError(input.rawError, input.httpStatus);
  const status = upsertBotWorkingStatus({
    conversationId: current.status.conversationId,
    threadRootId: current.status.threadRootId,
    botUserId: current.status.botUserId,
    botName: current.status.botName,
    botAvatar: current.status.botAvatar,
    botOwnerId: current.status.botOwnerId,
    state: "failed",
    statusText: "投递失败",
    errorText,
    ttlSeconds: FAILED_BOT_STATUS_TTL_SECONDS,
    preserveStartedAt: false,
    triggerMessageId: current.status.triggerMessageId ?? null,
    runToken: input.runToken,
    now: nowDate,
  });
  if (input.recipientUserIds.length) {
    await publish([{ userIds: input.recipientUserIds, event: buildBotStatusUpsertEvent(status) }]);
  }
  return status;
}

/**
 * 清除某机器人在指定会话（及话题）上的运行态。
 * 若传入 threadRootId 且主消息流中存在以该 threadRootId 为触发消息的运行态，一并联动清除。
 * 返回实际被移除的 (conversationId, threadRootId, botUserId) 列表。
 */
export function removeBotWorkingStatus(input: {
  conversationId: string;
  threadRootId?: string | null;
  botUserId: string;
  onlyIfFailed?: boolean;
}): { conversationId: string; threadRootId: string | null; botUserId: string }[] {
  const store = getStore();
  const threadRootId = input.threadRootId ?? null;
  const removed: { conversationId: string; threadRootId: string | null; botUserId: string }[] = [];

  const tryDelete = (targetThreadRootId: string | null) => {
    const key = botStatusKey(input.conversationId, targetThreadRootId, input.botUserId);
    const existing = store.get(key);
    if (!existing) return;
    if (input.onlyIfFailed && existing.status.state !== "failed") return;
    store.delete(key);
    removed.push({
      conversationId: input.conversationId,
      threadRootId: targetThreadRootId,
      botUserId: input.botUserId,
    });
  };

  tryDelete(threadRootId);

  // 若机器人在主消息流被某条消息触发后，选择在该消息下开话题回复，则同步清理主消息流的等待态
  if (threadRootId) {
    const rootKey = botStatusKey(input.conversationId, null, input.botUserId);
    const rootEntry = store.get(rootKey);
    if (rootEntry && rootEntry.status.triggerMessageId === threadRootId) {
      if (!input.onlyIfFailed || rootEntry.status.state === "failed") {
        store.delete(rootKey);
        removed.push({
          conversationId: input.conversationId,
          threadRootId: null,
          botUserId: input.botUserId,
        });
      }
    }
  }

  return removed;
}

/** 在 withRealtimeBuffer 内清除并排队广播 bot.status(clear)，保证与 message.new 同批次下发 */
export function clearBotWorkingStatusInBuffer(input: {
  conversationId: string;
  threadRootId?: string | null;
  botUserId: string;
  recipientUserIds: string[];
  alwaysBroadcast?: boolean;
}) {
  const threadRootId = input.threadRootId ?? null;
  const removed = removeBotWorkingStatus({
    conversationId: input.conversationId,
    threadRootId,
    botUserId: input.botUserId,
  });

  if (!input.recipientUserIds.length) return removed;

  const clearedScopes = new Set<string>();
  for (const item of removed) {
    clearedScopes.add(item.threadRootId ?? "");
    queueEvent(input.recipientUserIds, buildBotStatusClearEvent(item));
  }
  if (input.alwaysBroadcast && !clearedScopes.has(threadRootId ?? "")) {
    queueEvent(
      input.recipientUserIds,
      buildBotStatusClearEvent({
        conversationId: input.conversationId,
        threadRootId,
        botUserId: input.botUserId,
      }),
    );
  }
  return removed;
}

/** 直接清除并立即通过 publish 广播（供 /typing active:false 与用户手动关闭失败条使用） */
export async function clearBotWorkingStatusAndPublish(input: {
  conversationId: string;
  threadRootId?: string | null;
  botUserId: string;
  recipientUserIds: string[];
  onlyIfFailed?: boolean;
  alwaysBroadcast?: boolean;
}) {
  const threadRootId = input.threadRootId ?? null;
  const removed = removeBotWorkingStatus({
    conversationId: input.conversationId,
    threadRootId,
    botUserId: input.botUserId,
    onlyIfFailed: input.onlyIfFailed,
  });

  if (!input.recipientUserIds.length) return removed;

  const events: { userIds: string[]; event: Record<string, unknown> }[] = [];
  const clearedScopes = new Set<string>();
  for (const item of removed) {
    clearedScopes.add(item.threadRootId ?? "");
    events.push({ userIds: input.recipientUserIds, event: buildBotStatusClearEvent(item) });
  }
  if (input.alwaysBroadcast && !clearedScopes.has(threadRootId ?? "")) {
    events.push({
      userIds: input.recipientUserIds,
      event: buildBotStatusClearEvent({
        conversationId: input.conversationId,
        threadRootId,
        botUserId: input.botUserId,
      }),
    });
  }
  if (events.length) await publish(events);
  return removed;
}

/** 读取某个会话（可选指定话题）下所有未过期的机器人运行态快照。不看查看者：给人看之前先过 visibleBotStatuses（@/lib/orca/im-dm） */
export function listActiveBotStatusesForConversation(
  conversationId: string,
  threadRootId?: string | null,
  nowMs = Date.now(),
): BotWorkingState[] {
  pruneExpiredBotStatuses(nowMs);
  const store = getStore();
  const out: BotWorkingState[] = [];
  for (const entry of store.values()) {
    if (entry.status.conversationId !== conversationId) continue;
    if (threadRootId !== undefined && entry.status.threadRootId !== threadRootId) continue;
    if (!isExpired(entry.status, nowMs)) out.push(entry.status);
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}

/** 读取多个会话下所有未过期的机器人运行态快照（用于会话列表 bootstrap）。同样先过 visibleBotStatuses 再给人看 */
export function listActiveBotStatusesForConversations(
  conversationIds: Iterable<string>,
  nowMs = Date.now(),
): BotWorkingState[] {
  pruneExpiredBotStatuses(nowMs);
  const allowed = new Set(conversationIds);
  if (!allowed.size) return [];
  const store = getStore();
  const out: BotWorkingState[] = [];
  for (const entry of store.values()) {
    if (!allowed.has(entry.status.conversationId)) continue;
    if (!isExpired(entry.status, nowMs)) out.push(entry.status);
  }
  return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
}
