"use client";

import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { BotWorkingState, ConversationDTO, MessageDTO, UserLite } from "@/lib/im/types";
import { botStatusKey, botStatusScopeKey } from "@/lib/bots/status-shared";
import { showDesktopNotification } from "@/lib/im/desktop-notify";
import { clearMobileNotifications, isMobileApp, showMobileNotification, type MobilePushChannelKey } from "@/lib/mobile-bridge";
import { randomId } from "@/lib/client-id";
import type { VisibleBotId } from "@/lib/orca/visible-bot-shared";
import { subscribeRealtime, type RealtimeEvent } from "@/components/realtime/provider";
import {
  dismissWebhookBotStatusAction as dismissWebhookBotStatusActionRaw,
  editMessageAction as editMessageActionRaw,
  markConversationRead as markConversationReadRaw,
  markConversationUnread as markConversationUnreadRaw,
  sendFileMessage as sendFileMessageRaw,
  sendMessage as sendMessageRaw,
  toggleMessageReaction as toggleMessageReactionRaw,
} from "@/app/(app)/messages/actions";
import type { ActionResult } from "@/lib/action";
import { handleStaleAction, isStaleActionError } from "@/lib/stale-action";

/** Server Action 抛错（网络中断、服务升级后 Action 不存在）时转成失败结果，避免发送中的气泡一直转圈 */
function safe<A extends unknown[], T>(fn: (...args: A) => Promise<ActionResult<T>>) {
  return async (...args: A): Promise<ActionResult<T>> => {
    try {
      return await fn(...args);
    } catch (e) {
      if (isStaleActionError(e)) {
        handleStaleAction();
        return { ok: false, error: "" };
      }
      return { ok: false, error: "网络异常，请稍后重试" };
    }
  };
}
const sendMessage = safe(sendMessageRaw);
const sendFileMessage = safe(sendFileMessageRaw);
const editMessageAction = safe(editMessageActionRaw);
const toggleMessageReaction = safe(toggleMessageReactionRaw);
const markConversationRead = safe(markConversationReadRaw);
const markConversationUnread = safe(markConversationUnreadRaw);
const dismissWebhookBotStatusAction = safe(dismissWebhookBotStatusActionRaw);

/** AI Studio 发送时附带的页面情境指针与上传文件的暂存令牌 */
export type SendExtra = { pageContext?: { route: string; entityType: string; entityId: string | null } | null; uploadTokens?: string[] };

export type PendingMsg = {
  clientMsgId: string;
  kind?: "text" | "attachment";
  content: unknown;
  file?: File;
  text: string;
  replyToId: string | null;
  createdAt: string;
  failed: boolean;
  extra?: SendExtra;
};

export type MsgState = {
  items: MessageDTO[];
  hasMore: boolean;
  hasNewer?: boolean;
  loading: boolean;
  pending: PendingMsg[];
};
export type ThreadState = {
  root: MessageDTO | null;
  items: MessageDTO[];
  hasMore: boolean;
  loading: boolean;
};
/** orcaBot：私有 Orca Bot 成员（只有能 view 该 Bot 的人会收到这一行；canRemove = 当前用户有 use 能力） */
export type GroupMember = UserLite & { role: string; lastReadSeq?: number; orcaBot?: { botId: VisibleBotId; canRemove: boolean } };
export type ClientBotStatus = BotWorkingState & {
  /** 超过服务端 expiresAt 时在当前打开的会话内收敛为温和超时提示 */
  timedOut?: boolean;
};

type ImState = {
  meId: string | null;
  activeConvId: string | null;
  convs: Map<string, ConversationDTO>;
  messages: Map<string, MsgState>;
  threads: Map<string, ThreadState>;
  members: Map<string, GroupMember[]>;
  typing: Map<string, Map<string, number>>;
  botStatuses: Map<string, ClientBotStatus>;
  online: Set<string>;
  drafts: Map<string, unknown>;
  /** 当前用户给联系人设置的私有备注：userId → 备注（整体替换，保证快照引用稳定） */
  remarks: Readonly<Record<string, string>>;
  loaded: boolean;
};

const state: ImState = {
  meId: null,
  activeConvId: null,
  convs: new Map(),
  messages: new Map(),
  threads: new Map(),
  members: new Map(),
  typing: new Map(),
  botStatuses: new Map(),
  online: new Set(),
  drafts: new Map(),
  remarks: {},
  loaded: false,
};

// 派生缓存（每次 emit 前重算，保证 getSnapshot 引用稳定）
let sortedConvs: ConversationDTO[] = [];
let unreadTotal = 0;
const typingLists = new Map<string, string[]>();
const botStatusesByScope = new Map<string, ClientBotStatus[]>();
const botStatusesByConv = new Map<string, ClientBotStatus[]>();
/** 用户主动「标记为未读」时的 lastSeq：停留在当前会话期间防止 MessageList 自动重新标记为已读 */
const manualUnreadSeq = new Map<string, number>();
let botStatusExpiryTimer: ReturnType<typeof setTimeout> | null = null;

const subs = new Set<() => void>();
function emit() {
  for (const l of [...subs]) l();
}
function subscribe(l: () => void) {
  subs.add(l);
  return () => subs.delete(l);
}

function sortConvs() {
  // AI Studio 侧栏会话只在侧栏里展示：不进 IM 会话列表与未读总数
  sortedConvs = [...state.convs.values()].filter((c) => !c.studio).sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      (b.lastMessageAt ?? "").localeCompare(a.lastMessageAt ?? "") ||
      b.createdAt.localeCompare(a.createdAt),
  );
  unreadTotal = sortedConvs.reduce((n, c) => n + (c.muted ? 0 : c.unread), 0);
}

function putConv(dto: ConversationDTO) {
  state.convs.set(dto.id, dto);
  sortConvs();
}

function patchConv(id: string, patch: Partial<ConversationDTO>) {
  const cur = state.convs.get(id);
  if (!cur) return;
  state.convs.set(id, { ...cur, ...patch });
  sortConvs();
}

function putMessages(convId: string, patch: Partial<MsgState>) {
  const cur = state.messages.get(convId) ?? { items: [], hasMore: true, hasNewer: false, loading: false, pending: [] };
  state.messages.set(convId, { ...cur, ...patch });
}

function putThread(rootId: string, patch: Partial<ThreadState>) {
  const cur = state.threads.get(rootId) ?? { root: null, items: [], hasMore: false, loading: false };
  state.threads.set(rootId, { ...cur, ...patch });
}

/**
 * v5 Phase 3 排序键 (seq, 支线标记, 支线序号)：私密支线消息的 seq 是锚点（与公开消息同号），排在同号公开消息之后；
 * 去重一律按消息 id。
 */
export function compareMessages(a: Pick<MessageDTO, "seq" | "orcaBranch">, b: Pick<MessageDTO, "seq" | "orcaBranch">): number {
  return a.seq - b.seq || (a.orcaBranch ? 1 : 0) - (b.orcaBranch ? 1 : 0) || (a.orcaBranch?.seq ?? 0) - (b.orcaBranch?.seq ?? 0);
}

/** 分页游标：游标消息是私密支线消息时附带它的支线序号 */
function cursorQuery(dir: "before" | "after", m: MessageDTO): string {
  const branchSeq = m.orcaBranch?.seq ?? 0;
  return `${dir}=${m.seq}${branchSeq > 0 ? `&${dir}Branch=${branchSeq}` : ""}`;
}

/** 公开消息里最大的 seq（支线消息不参与缺口检测） */
function lastPublicSeq(items: readonly MessageDTO[]): number {
  for (let i = items.length - 1; i >= 0; i--) if (!items[i].orcaBranch) return items[i].seq;
  return items.length ? items[items.length - 1].seq : 0;
}

/** 当前打开的会话里到达的、别人发的私密支线消息：等列表滚到底时再标记已读（它们不推进 lastSeq，不能靠 lastSeq > lastReadSeq 触发） */
const branchReadPending = new Set<string>();

export function needsBranchRead(convId: string): boolean {
  return branchReadPending.has(convId);
}

function insertMessage(convId: string, msg: MessageDTO) {
  if (msg.threadRootId) {
    const ts = state.threads.get(msg.threadRootId);
    if (!ts) return;
    if (ts.items.some((m) => m.id === msg.id)) return;
    const items = [...ts.items];
    let i = items.length;
    while (i > 0 && compareMessages(items[i - 1], msg) > 0) i--;
    items.splice(i, 0, msg);
    putThread(msg.threadRootId, { items });
    return;
  }
  const ms = state.messages.get(convId);
  if (!ms || ms.hasNewer) return;
  if (ms.items.some((m) => m.id === msg.id)) return;
  let pending = ms.pending;
  if (msg.clientMsgId && pending.some((p) => p.clientMsgId === msg.clientMsgId)) {
    pending = pending.filter((p) => p.clientMsgId !== msg.clientMsgId);
  }
  const items = [...ms.items];
  // 按组合键升序插入（一般即尾部）
  let i = items.length;
  while (i > 0 && compareMessages(items[i - 1], msg) > 0) i--;
  items.splice(i, 0, msg);
  putMessages(convId, { items, pending });
}

function applyUpdatedMessage(convId: string, msg: MessageDTO) {
  const ms = state.messages.get(convId);
  if (ms && ms.items.some((m) => m.id === msg.id)) {
    putMessages(convId, { items: ms.items.map((m) => (m.id === msg.id ? msg : m)) });
  }
  // 同步话题抽屉内的根消息或子回复
  if (state.threads.has(msg.id)) {
    putThread(msg.id, { root: msg });
  }
  if (msg.threadRootId && state.threads.has(msg.threadRootId)) {
    const ts = state.threads.get(msg.threadRootId)!;
    if (ts.items.some((m) => m.id === msg.id)) {
      putThread(msg.threadRootId, { items: ts.items.map((m) => (m.id === msg.id ? msg : m)) });
    }
  }
  const conv = state.convs.get(convId);
  if (conv?.lastMessage?.seq === msg.seq) {
    patchConv(convId, {
      lastMessage: { ...conv.lastMessage, text: msg.recalled ? "" : msg.text, recalled: msg.recalled },
    });
  }
}

function summarize(conv: ConversationDTO, msg: MessageDTO, meId: string | null, opts: { countBranchUnread?: boolean } = {}): ConversationDTO {
  const fromMe = msg.sender?.id === meId;
  if (msg.orcaBranch) {
    // v5 Phase 3：私密支线消息不推进 lastSeq / lastReadSeq；别人发的、不在当前打开的会话里时未读 +1
    const newer = !conv.lastMessageAt || msg.createdAt >= conv.lastMessageAt;
    const countUnread = opts.countBranchUnread !== false && !fromMe && state.activeConvId !== conv.id;
    return {
      ...conv,
      unread: conv.unread + (countUnread ? 1 : 0),
      ...(newer
        ? {
            lastMessageAt: msg.createdAt,
            lastMessage: {
              seq: msg.seq,
              type: msg.type,
              text: msg.recalled ? "" : msg.text,
              senderId: msg.sender?.id ?? null,
              senderName: msg.sender?.name ?? null,
              recalled: msg.recalled,
              createdAt: msg.createdAt,
            },
          }
        : {}),
    };
  }
  const lastReadSeq = fromMe ? Math.max(conv.lastReadSeq, msg.seq) : conv.lastReadSeq;
  return {
    ...conv,
    lastSeq: Math.max(conv.lastSeq, msg.seq),
    lastReadSeq,
    unread: Math.max(0, Math.max(conv.lastSeq, msg.seq) - lastReadSeq),
    lastMessageAt: msg.createdAt,
    lastMessage: {
      seq: msg.seq,
      type: msg.type,
      text: msg.recalled ? "" : msg.text,
      senderId: msg.sender?.id ?? null,
      senderName: msg.sender?.name ?? null,
      recalled: msg.recalled,
      createdAt: msg.createdAt,
    },
  };
}

// ── 拉取 ──

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T | null> {
  try {
    const r = await fetch(url, { cache: "no-store", ...init });
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

function rebuildBotStatusCaches() {
  botStatusesByScope.clear();
  botStatusesByConv.clear();
  let earliestExp = Infinity;
  const sorted = [...state.botStatuses.values()].sort((a, b) => a.startedAt.localeCompare(b.startedAt));
  for (const item of sorted) {
    const scope = botStatusScopeKey(item.conversationId, item.threadRootId);
    const scopeList = botStatusesByScope.get(scope);
    if (scopeList) scopeList.push(item);
    else botStatusesByScope.set(scope, [item]);

    if (!item.timedOut) {
      const convList = botStatusesByConv.get(item.conversationId);
      if (convList) convList.push(item);
      else botStatusesByConv.set(item.conversationId, [item]);

      const exp = Date.parse(item.expiresAt);
      if (Number.isFinite(exp) && exp < earliestExp) earliestExp = exp;
    }
  }
  if (botStatusExpiryTimer) {
    clearTimeout(botStatusExpiryTimer);
    botStatusExpiryTimer = null;
  }
  if (Number.isFinite(earliestExp)) {
    const delay = Math.max(50, Math.min(earliestExp - Date.now() + 40, 2_147_483_647));
    botStatusExpiryTimer = setTimeout(() => {
      botStatusExpiryTimer = null;
      sweepExpiredBotStatuses();
    }, delay);
  }
}

function sweepExpiredBotStatuses() {
  const now = Date.now();
  let changed = false;
  for (const [key, item] of state.botStatuses) {
    if (item.timedOut) continue;
    const exp = Date.parse(item.expiresAt);
    if (Number.isFinite(exp) && exp > now) continue;
    changed = true;
    if (item.state === "failed" || state.activeConvId !== item.conversationId) {
      state.botStatuses.delete(key);
    } else {
      state.botStatuses.set(key, { ...item, timedOut: true });
    }
  }
  if (changed) {
    rebuildBotStatusCaches();
    emit();
  }
}

function upsertClientBotStatus(incoming: BotWorkingState): boolean {
  const exp = Date.parse(incoming.expiresAt);
  if (!Number.isFinite(exp) || exp <= Date.now()) return false;
  const key = botStatusKey(incoming.conversationId, incoming.threadRootId, incoming.botUserId);
  const existing = state.botStatuses.get(key);
  if (existing && !existing.timedOut) {
    const existingTs = Date.parse(existing.updatedAt);
    const incomingTs = Date.parse(incoming.updatedAt);
    if (Number.isFinite(existingTs) && Number.isFinite(incomingTs) && incomingTs < existingTs) {
      return false;
    }
  }
  state.botStatuses.set(key, { ...incoming, timedOut: false });
  return true;
}

function clearClientBotStatus(conversationId: string, threadRootId: string | null, botUserId: string): boolean {
  let changed = false;
  const directKey = botStatusKey(conversationId, threadRootId, botUserId);
  if (state.botStatuses.delete(directKey)) changed = true;
  if (threadRootId) {
    const rootKey = botStatusKey(conversationId, null, botUserId);
    const rootEntry = state.botStatuses.get(rootKey);
    if (rootEntry && rootEntry.triggerMessageId === threadRootId) {
      state.botStatuses.delete(rootKey);
      changed = true;
    }
  }
  const typingMap = state.typing.get(conversationId);
  if (typingMap?.delete(botUserId)) {
    refreshTypingList(conversationId);
    changed = true;
  }
  return changed;
}

export async function fetchConversation(convId: string): Promise<ConversationDTO | null> {
  const r = await fetchJson<{ conversation: ConversationDTO; members?: GroupMember[] | null; botStatuses?: BotWorkingState[] }>(
    `/api/im/conversations/${convId}`,
  );
  if (!r) return null;
  if (r.members) state.members.set(convId, r.members);
  if (Array.isArray(r.botStatuses)) {
    let statusChanged = false;
    for (const item of r.botStatuses) {
      if (upsertClientBotStatus(item)) statusChanged = true;
    }
    if (statusChanged) rebuildBotStatusCaches();
  }
  putConv(r.conversation);
  emit();
  return r.conversation;
}

export async function bootstrap() {
  const meId = state.meId;
  const startedAt = Date.now();
  const r = await fetchJson<{ conversations: ConversationDTO[]; remarks?: Record<string, string>; botStatuses?: BotWorkingState[] }>(
    "/api/im/conversations",
  );
  // 响应回来前已退出/切换用户：丢弃过期结果
  if (!r || state.meId !== meId) return;
  if (r.remarks) state.remarks = r.remarks;
  for (const c of r.conversations) state.convs.set(c.id, c);
  if (Array.isArray(r.botStatuses)) {
    const serverKeys = new Set<string>();
    for (const item of r.botStatuses) {
      serverKeys.add(botStatusKey(item.conversationId, item.threadRootId, item.botUserId));
      upsertClientBotStatus(item);
    }
    // 清理在断线期间已结束但客户端错过了 clear 事件的陈旧状态（保留请求发起后通过实时事件新收到的状态与本地超时提示）
    for (const [key, cur] of state.botStatuses) {
      if (cur.timedOut || serverKeys.has(key)) continue;
      const updatedMs = Date.parse(cur.updatedAt);
      if (!Number.isFinite(updatedMs) || updatedMs < startedAt) {
        state.botStatuses.delete(key);
      }
    }
    rebuildBotStatusCaches();
  }
  sortConvs();
  state.loaded = true;
  emit();
  // 已加载消息流的会话补拉缺口
  for (const convId of state.messages.keys()) void syncAfter(convId);
}

export async function loadMessages(convId: string) {
  const ms = state.messages.get(convId);
  if (ms?.loading || (ms && ms.items.length)) return;
  putMessages(convId, { loading: true });
  emit();
  const r = await fetchJson<{ messages: MessageDTO[]; hasMore: boolean }>(
    `/api/im/conversations/${convId}/messages?limit=50`,
  );
  if (r) putMessages(convId, { items: r.messages, hasMore: r.hasMore, hasNewer: false, loading: false });
  else putMessages(convId, { loading: false });
  emit();
}

export async function reloadLatestMessages(convId: string) {
  putMessages(convId, { loading: true });
  emit();
  const r = await fetchJson<{ messages: MessageDTO[]; hasMore: boolean }>(
    `/api/im/conversations/${convId}/messages?limit=50`,
  );
  if (r) putMessages(convId, { items: r.messages, hasMore: r.hasMore, hasNewer: false, loading: false });
  else putMessages(convId, { loading: false });
  emit();
}

export async function loadMessagesAround(convId: string, seq: number): Promise<boolean> {
  const ms = state.messages.get(convId);
  if (ms && ms.items.some((m) => m.seq === seq)) return true;
  putMessages(convId, { loading: true });
  emit();
  const r = await fetchJson<{ messages: MessageDTO[]; hasMore: boolean; hasNewer?: boolean }>(
    `/api/im/conversations/${convId}/messages?around=${seq}&limit=50`,
  );
  if (r) {
    putMessages(convId, {
      items: r.messages,
      hasMore: r.hasMore,
      hasNewer: Boolean(r.hasNewer),
      loading: false,
    });
    emit();
    return r.messages.some((m) => m.seq === seq);
  }
  putMessages(convId, { loading: false });
  emit();
  return false;
}

export async function loadOlder(convId: string): Promise<void> {
  const ms = state.messages.get(convId);
  if (!ms || ms.loading || !ms.hasMore || !ms.items.length) return;
  putMessages(convId, { loading: true });
  emit();
  const r = await fetchJson<{ messages: MessageDTO[]; hasMore: boolean }>(
    `/api/im/conversations/${convId}/messages?${cursorQuery("before", ms.items[0])}&limit=50`,
  );
  const cur = state.messages.get(convId)!;
  if (r) {
    const seen = new Set(cur.items.map((m) => m.id));
    putMessages(convId, { items: [...r.messages.filter((m) => !seen.has(m.id)), ...cur.items], hasMore: r.hasMore, loading: false });
  }
  else putMessages(convId, { loading: false });
  emit();
}

/** 断线/缺口补齐：按组合键向后拉取直到无更多（私密支线消息按 id 去重） */
export async function syncAfter(convId: string, fromSeq?: number) {
  const ms = state.messages.get(convId);
  if (!ms || !ms.items.length || ms.hasNewer) return;
  let cursor = fromSeq != null ? `after=${fromSeq}` : cursorQuery("after", ms.items[ms.items.length - 1]);
  for (;;) {
    const r = await fetchJson<{ messages: MessageDTO[]; hasMore: boolean }>(
      `/api/im/conversations/${convId}/messages?${cursor}&limit=100`,
    );
    if (!r || !r.messages.length) break;
    const cur = state.messages.get(convId);
    if (!cur) return;
    const mainIncoming = r.messages.filter((m) => !m.threadRootId);
    const threadIncoming = r.messages.filter((m) => !!m.threadRootId);
    if (mainIncoming.length) {
      const seen = new Set(cur.items.map((m) => m.id));
      const fresh = mainIncoming.filter((m) => !seen.has(m.id));
      if (fresh.length) {
        putMessages(convId, { items: [...cur.items, ...fresh].sort(compareMessages) });
      }
    }
    for (const tm of threadIncoming) {
      insertMessage(convId, tm);
    }
    cursor = cursorQuery("after", r.messages[r.messages.length - 1]);
    // 同步会话摘要：公开序号取最后一条公开消息；私密支线消息只更新预览（补拉到的不再计未读，服务端摘要为准）
    const conv = state.convs.get(convId);
    if (conv && r.messages.length) {
      const lastPublic = [...r.messages].reverse().find((m) => !m.orcaBranch);
      let next = lastPublic ? summarize(conv, lastPublic, state.meId) : conv;
      const lastBranch = [...r.messages].reverse().find((m) => !!m.orcaBranch);
      if (lastBranch) next = summarize(next, lastBranch, state.meId, { countBranchUnread: false });
      patchConv(convId, next);
    }
    emit();
    if (!r.hasMore) break;
  }
}

// ── 话题（Thread）──

export async function loadThread(convId: string, rootId: string) {
  putThread(rootId, { loading: true });
  emit();
  const r = await fetchJson<{ root: MessageDTO; messages: MessageDTO[]; hasMore: boolean; botStatuses?: BotWorkingState[] }>(
    `/api/im/conversations/${convId}/threads/${rootId}?limit=50`,
  );
  if (r) {
    putThread(rootId, { root: r.root, items: r.messages, hasMore: r.hasMore, loading: false });
    applyUpdatedMessage(convId, r.root);
    if (Array.isArray(r.botStatuses)) {
      let changed = false;
      for (const item of r.botStatuses) {
        if (upsertClientBotStatus(item)) changed = true;
      }
      if (changed) rebuildBotStatusCaches();
    }
  } else {
    putThread(rootId, { loading: false });
  }
  emit();
}

export async function loadOlderThread(convId: string, rootId: string) {
  const ts = state.threads.get(rootId);
  if (!ts || ts.loading || !ts.hasMore || !ts.items.length) return;
  putThread(rootId, { loading: true });
  emit();
  const r = await fetchJson<{ root: MessageDTO; messages: MessageDTO[]; hasMore: boolean }>(
    `/api/im/conversations/${convId}/threads/${rootId}?${cursorQuery("before", ts.items[0])}&limit=50`,
  );
  const cur = state.threads.get(rootId);
  if (r && cur) {
    putThread(rootId, { items: [...r.messages, ...cur.items], hasMore: r.hasMore, loading: false });
  } else {
    putThread(rootId, { loading: false });
  }
  emit();
}

export async function sendThreadText(convId: string, rootId: string, content: unknown) {
  const clientMsgId = randomId();
  const r = await sendMessage({ conversationId: convId, clientMsgId, content, threadRootId: rootId });
  if (r.ok) {
    insertMessage(convId, r.data);
    const conv = state.convs.get(convId);
    if (conv) putConv(summarize(conv, r.data, state.meId));
    emit();
    return true;
  }
  if (r.error) toast.error(r.error);
  return false;
}

export async function sendThreadAttachment(convId: string, rootId: string, file: File) {
  const clientMsgId = randomId();
  const attachmentId = await uploadAttachment(convId, file);
  if (!attachmentId) return false;
  const r = await sendFileMessage({ conversationId: convId, attachmentId, clientMsgId, threadRootId: rootId });
  if (r.ok) {
    insertMessage(convId, r.data);
    const conv = state.convs.get(convId);
    if (conv) putConv(summarize(conv, r.data, state.meId));
    emit();
    return true;
  }
  if (r.error) toast.error(r.error);
  return false;
}

// ── 发送 / 编辑 / 表态 ──

export async function sendText(convId: string, content: unknown, replyToId: string | null, extra?: SendExtra) {
  const clientMsgId = randomId();
  const text = extractText(content);
  const ms = state.messages.get(convId) ?? { items: [], hasMore: true, hasNewer: false, loading: false, pending: [] };
  state.messages.set(convId, ms);
  putMessages(convId, {
    pending: [...ms.pending, { clientMsgId, content, text, replyToId, createdAt: new Date().toISOString(), failed: false, extra }],
  });
  emit();
  return doSend(convId, clientMsgId, content, replyToId, extra);
}

async function doSend(convId: string, clientMsgId: string, content: unknown, replyToId: string | null, extra?: SendExtra): Promise<boolean> {
  const r = await sendMessage({ conversationId: convId, clientMsgId, content, replyToId: replyToId ?? undefined, pageContext: extra?.pageContext ?? undefined, uploadTokens: extra?.uploadTokens });
  const ms = state.messages.get(convId);
  if (!ms) return r.ok;
  if (r.ok) {
    const dto = r.data;
    // message.new 可能已先到：去重 + 移除 pending
    const items = ms.hasNewer || ms.items.some((m) => m.id === dto.id)
      ? ms.items
      : [...ms.items, dto].sort(compareMessages);
    putMessages(convId, { items, pending: ms.pending.filter((p) => p.clientMsgId !== clientMsgId) });
    const conv = state.convs.get(convId);
    if (conv) putConv(summarize(conv, dto, state.meId));
  } else {
    putMessages(convId, {
      pending: ms.pending.map((p) => (p.clientMsgId === clientMsgId ? { ...p, failed: true } : p)),
    });
    if (r.error) toast.error(r.error);
  }
  emit();
  return r.ok;
}

async function readImageDims(file: File): Promise<{ width: number; height: number } | null> {
  if (!file.type.startsWith("image/") || file.type === "image/svg+xml") return null;
  try {
    const bmp = await createImageBitmap(file);
    const res = { width: bmp.width, height: bmp.height };
    bmp.close();
    return res;
  } catch {
    return null;
  }
}

async function uploadAttachment(convId: string, file: File): Promise<string | null> {
  try {
    const form = new FormData();
    form.append("file", file);
    form.append("conversationId", convId);
    const dims = await readImageDims(file);
    if (dims) {
      form.append("width", String(dims.width));
      form.append("height", String(dims.height));
    }
    const res = await fetch("/api/im/upload", { method: "POST", body: form });
    const data = (await res.json().catch(() => ({}))) as { id?: string; error?: string };
    if (!res.ok || !data.id) {
      toast.error(data.error || "文件上传失败");
      return null;
    }
    return data.id;
  } catch {
    toast.error("网络异常，文件上传失败");
    return null;
  }
}

export async function sendAttachment(convId: string, file: File, replyToId: string | null) {
  const clientMsgId = randomId();
  const isImage = file.type.startsWith("image/") && file.type !== "image/svg+xml";
  const text = isImage ? `正在上传图片 ${file.name}…` : `正在上传文件 ${file.name}…`;
  const ms = state.messages.get(convId) ?? { items: [], hasMore: true, hasNewer: false, loading: false, pending: [] };
  state.messages.set(convId, ms);
  putMessages(convId, {
    pending: [
      ...ms.pending,
      { clientMsgId, kind: "attachment", content: null, file, text, replyToId, createdAt: new Date().toISOString(), failed: false },
    ],
  });
  emit();
  await doSendAttachment(convId, clientMsgId, file, replyToId);
}

async function doSendAttachment(convId: string, clientMsgId: string, file: File, replyToId: string | null) {
  const markFailed = (errMsg?: string) => {
    const cur = state.messages.get(convId);
    if (!cur) return;
    putMessages(convId, {
      pending: cur.pending.map((p) => (p.clientMsgId === clientMsgId ? { ...p, failed: true } : p)),
    });
    if (errMsg) toast.error(errMsg);
    emit();
  };

  const attachmentId = await uploadAttachment(convId, file);
  if (!attachmentId) {
    markFailed();
    return;
  }

  const r = await sendFileMessage({
    conversationId: convId,
    attachmentId,
    clientMsgId,
    replyToId: replyToId ?? undefined,
  });
  const ms = state.messages.get(convId);
  if (!ms) return;
  if (r.ok) {
    const dto = r.data;
    const items = ms.hasNewer || ms.items.some((m) => m.id === dto.id)
      ? ms.items
      : [...ms.items, dto].sort(compareMessages);
    putMessages(convId, { items, pending: ms.pending.filter((p) => p.clientMsgId !== clientMsgId) });
    const conv = state.convs.get(convId);
    if (conv) putConv(summarize(conv, dto, state.meId));
    emit();
  } else {
    markFailed(r.error);
  }
}

export async function editMsg(convId: string, messageId: string, content: unknown): Promise<boolean> {
  const r = await editMessageAction({ messageId, content });
  if (r.ok) {
    applyUpdatedMessage(convId, r.data);
    emit();
    return true;
  }
  if (r.error) toast.error(r.error);
  return false;
}

export async function toggleReactionAction(convId: string, messageId: string, emoji: string) {
  const r = await toggleMessageReaction({ messageId, emoji });
  if (r.ok) {
    applyUpdatedMessage(convId, r.data.message);
    emit();
  } else if (r.error) {
    toast.error(r.error);
  }
}

export function retryPending(convId: string, clientMsgId: string) {
  const ms = state.messages.get(convId);
  const p = ms?.pending.find((x) => x.clientMsgId === clientMsgId);
  if (!p) return;
  putMessages(convId, {
    pending: ms!.pending.map((x) => (x.clientMsgId === clientMsgId ? { ...x, failed: false } : x)),
  });
  emit();
  if (p.kind === "attachment" && p.file) {
    void doSendAttachment(convId, clientMsgId, p.file, p.replyToId);
  } else {
    void doSend(convId, clientMsgId, p.content, p.replyToId, p.extra);
  }
}

export function discardPending(convId: string, clientMsgId: string) {
  const ms = state.messages.get(convId);
  if (!ms) return;
  putMessages(convId, { pending: ms.pending.filter((p) => p.clientMsgId !== clientMsgId) });
  emit();
}

// ── 已读 ──

export async function markRead(convId: string, seq: number) {
  manualUnreadSeq.delete(convId);
  branchReadPending.delete(convId);
  const conv = state.convs.get(convId);
  // 公开已读位置不动、只有私密支线未读时也要标记（服务端同步推进支线已读位置）
  if (conv && (seq > conv.lastReadSeq || conv.unread > 0)) patchConv(convId, { lastReadSeq: Math.max(conv.lastReadSeq, seq), unread: Math.max(0, conv.lastSeq - seq) });
  emit();
  await markConversationRead({ conversationId: convId, seq });
}

export async function markUnread(convId: string) {
  const conv = state.convs.get(convId);
  if (!conv || conv.lastSeq <= 0) return;
  const nextRead = Math.max(0, conv.lastSeq - 1);
  manualUnreadSeq.set(convId, conv.lastSeq);
  patchConv(convId, { lastReadSeq: nextRead, unread: Math.max(0, conv.lastSeq - nextRead) });
  emit();
  const r = await markConversationUnread({ conversationId: convId });
  if (!r.ok && r.error) toast.error(r.error);
}

export function isManuallyUnread(convId: string, lastSeq: number): boolean {
  const seq = manualUnreadSeq.get(convId);
  return seq !== undefined && seq >= lastSeq;
}

/** 本地即时应用置顶 / 免打扰 / 隐藏变更（即使实时服务未连接或未推送回来也能立即生效） */
export function applyConvPrefsLocal(convId: string, patch: { pinned?: boolean; muted?: boolean; hidden?: boolean }) {
  if (patch.hidden) {
    if (state.convs.delete(convId)) sortConvs();
    emit();
    return;
  }
  const updates: Partial<ConversationDTO> = {};
  if (patch.pinned !== undefined) updates.pinned = patch.pinned;
  if (patch.muted !== undefined) updates.muted = patch.muted;
  if (Object.keys(updates).length) {
    patchConv(convId, updates);
    emit();
  }
}

// ── 成员 & 激活会话 ──

export function setActiveConversation(convId: string | null) {
  const prev = state.activeConvId;
  state.activeConvId = convId;
  // 重新进入会话时清除先前的手动未读锁，允许自动已读
  if (convId && convId !== prev) {
    manualUnreadSeq.delete(convId);
  }
  // 离开会话时清理该会话已收敛的本地超时提示，避免之后再次进入仍见过期条
  if (prev && prev !== convId) {
    let changed = false;
    for (const [key, item] of state.botStatuses) {
      if (item.conversationId === prev && item.timedOut) {
        state.botStatuses.delete(key);
        changed = true;
      }
    }
    if (changed) {
      rebuildBotStatusCaches();
      emit();
    }
  }
}

export function seedBotStatuses(items: BotWorkingState[] | undefined) {
  if (!items?.length) return;
  let changed = false;
  for (const item of items) {
    if (upsertClientBotStatus(item)) changed = true;
  }
  if (changed) {
    rebuildBotStatusCaches();
    emit();
  }
}

export function dismissBotStatus(conversationId: string, botUserId: string, threadRootId: string | null = null) {
  const key = botStatusKey(conversationId, threadRootId, botUserId);
  const existing = state.botStatuses.get(key);
  if (!existing) return;
  state.botStatuses.delete(key);
  rebuildBotStatusCaches();
  emit();
  if (existing.state === "failed" && !existing.timedOut) {
    void dismissWebhookBotStatusAction({ conversationId, botUserId, threadRootId });
  }
}

export async function loadMembers(convId: string): Promise<GroupMember[] | null> {
  const cached = state.members.get(convId);
  if (cached) return cached;
  const r = await fetchJson<{ members?: GroupMember[] | null }>(`/api/im/conversations/${convId}`);
  if (r?.members) {
    state.members.set(convId, r.members);
    emit();
    return r.members;
  }
  return null;
}

export function setMembers(convId: string, members: GroupMember[]) {
  state.members.set(convId, members);
  emit();
}

/** 服务端首屏数据注入（不覆盖实时更新的较新数据） */
export function seedConversation(dto: ConversationDTO) {
  if (!state.convs.has(dto.id)) {
    state.convs.set(dto.id, dto);
    sortConvs();
    emit();
  }
}

export function seedMembers(convId: string, members: GroupMember[]) {
  if (!state.members.has(convId)) {
    state.members.set(convId, members);
    emit();
  }
}

// ── 草稿 ──

export function getDraft(convId: string): unknown {
  return state.drafts.get(convId);
}
export function setDraft(convId: string, content: unknown) {
  if (content == null) state.drafts.delete(convId);
  else state.drafts.set(convId, content);
}

// ── 事件 ──

function maybeNotifyMessage(convId: string, msg: MessageDTO) {
  // 手机 App 内改用服务端算好的 push.notify（见 maybeNotifyPush），与后台服务的提醒内容一致
  if (isMobileApp()) return;
  const meId = state.meId;
  if (!meId || msg.type === "SYSTEM" || msg.sender?.id === meId) return;
  const conv = state.convs.get(convId);
  if (conv?.studio) return;
  const mentionedMe = msg.mentions.includes(meId) || msg.mentions.includes("all");
  if (conv?.muted && !mentionedMe) return;
  const hidden = typeof document !== "undefined" && document.hidden;
  if (!hidden && state.activeConvId === convId) return;

  const senderName = msg.sender ? displayName(state.remarks, msg.sender.id, msg.sender.name) : null;
  const title = conv ? convTitle(conv) : (senderName ?? "新消息");
  const prefix = conv?.type === "GROUP" && senderName ? `${senderName}：` : "";
  const body = `${mentionedMe ? "[有人@你] " : ""}${prefix}${msg.text || "发来一条消息"}`;
  showDesktopNotification({
    title,
    body,
    url: `/messages/${convId}`,
    tag: `im-${convId}`,
  });
}

type PushNotifyPayload = {
  conversationId: string;
  channel: MobilePushChannelKey;
  title: string;
  body: string;
  path: string;
};

/**
 * App 在前台时的提醒（只有 App 内页面会收到 push.notify）。退到后台后由原生后台服务提醒，这里不再重复；
 * 停在该会话时不提醒；电脑端正在使用时服务端会标记 silent。
 */
function maybeNotifyPush(e: RealtimeEvent) {
  const n = e.notification as PushNotifyPayload | undefined;
  if (!n?.conversationId || e.silent === true) return;
  if (typeof document !== "undefined" && document.hidden) return;
  if (state.activeConvId === n.conversationId) return;
  void showMobileNotification({ conversationId: n.conversationId, title: n.title, body: n.body, path: n.path, channel: n.channel });
}

let orcaRefreshTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleOrcaConvRefresh() {
  if (orcaRefreshTimer) return;
  orcaRefreshTimer = setTimeout(() => {
    orcaRefreshTimer = null;
    for (const [id, conv] of state.convs) {
      if (conv.orca) void fetchConversation(id);
    }
  }, 1000);
}


function removeConversationLocal(convId: string) {
  if (state.convs.delete(convId)) sortConvs();
  state.messages.delete(convId);
  state.members.delete(convId);
  state.typing.delete(convId);
  typingLists.delete(convId);
  let statusRemoved = false;
  for (const [k, item] of state.botStatuses) {
    if (item.conversationId === convId) {
      state.botStatuses.delete(k);
      statusRemoved = true;
    }
  }
  if (statusRemoved) rebuildBotStatusCaches();
  emit();
  window.dispatchEvent(new CustomEvent("im:conversation-removed", { detail: convId }));
}

function handleEvent(e: RealtimeEvent) {
  const meId = state.meId;
  switch (e.type) {
    case "orca.session.updated":
    case "orca.bot.item.updated":
    case "orca.item.updated":
      // Orca 会话 / 事项动态：防抖刷新会话列表中的 Orca 条目（在线状态、待拍板数、预览）
      scheduleOrcaConvRefresh();
      break;
    case "orca.bot.revoked": {
      const botId = typeof e.botId === "string" ? e.botId : null;
      const virtualUserId = typeof e.virtualUserId === "string" ? e.virtualUserId : null;
      for (const conv of state.convs.values()) {
        if (conv.orca?.botId === botId || (virtualUserId && conv.peerId === virtualUserId)) {
          removeConversationLocal(conv.id);
        }
      }
      break;
    }
    case "push.notify":
      maybeNotifyPush(e);
      break;
    case "push.clear":
      if (typeof e.conversationId === "string") void clearMobileNotifications(e.conversationId);
      break;
    case "message.new": {
      const convId = e.conversationId as string;
      const msg = e.message as MessageDTO;
      const conv = state.convs.get(convId);
      if (conv) {
        putConv(summarize(conv, msg, meId));
        // 当前打开的会话里别人发来的私密支线消息：列表到底时标记已读
        if (msg.orcaBranch && msg.sender?.id !== meId && state.activeConvId === convId) branchReadPending.add(convId);
      } else {
        void fetchConversation(convId);
      }
      // 服务端发消息时顺带把发送者的 lastReadSeq 推进到该 seq，但不另发 read 事件（卡片/系统消息的已读归属不同，跳过；支线消息的 seq 是锚点，不是已读位置）
      const senderId = msg.sender?.id;
      if (senderId && senderId !== meId && msg.type !== "CARD" && msg.type !== "SYSTEM" && !msg.orcaBranch) {
        const cur = state.convs.get(convId);
        if (cur?.type === "DIRECT" && cur.peerId === senderId && (cur.peerLastReadSeq ?? 0) < msg.seq) {
          patchConv(convId, { peerLastReadSeq: msg.seq });
        }
        const members = state.members.get(convId);
        if (members?.some((m) => m.id === senderId && (m.lastReadSeq ?? 0) < msg.seq)) {
          state.members.set(
            convId,
            members.map((m) => (m.id === senderId ? { ...m, lastReadSeq: msg.seq } : m)),
          );
        }
      }
      const ms = state.messages.get(convId);
      if (ms && !ms.hasNewer) {
        const lastSeq = lastPublicSeq(ms.items);
        insertMessage(convId, msg);
        // 公开序号缺口（断线漏收）才补拉；私密支线消息从不触发缺口检测
        if (!msg.threadRootId && !msg.orcaBranch && msg.seq > lastSeq + 1) void syncAfter(convId, lastSeq);
      } else if (msg.threadRootId) {
        insertMessage(convId, msg);
      }
      // 机器人回复到达时在客户端同步瞬时消隐其思考态，防止任何残留或闪烁
      if (senderId && clearClientBotStatus(convId, msg.threadRootId ?? null, senderId)) {
        rebuildBotStatusCaches();
      }
      maybeNotifyMessage(convId, msg);
      emit();
      break;
    }
    case "message.updated": {
      const convId = e.conversationId as string;
      const msg = e.message as MessageDTO;
      applyUpdatedMessage(convId, msg);
      emit();
      break;
    }
    case "conversation.updated": {
      const convId = e.conversationId as string;
      void fetchConversation(convId);
      // 已加载成员列表的会话同步刷新成员
      if (state.members.has(convId)) {
        void fetchJson<{ members?: GroupMember[] | null }>(`/api/im/conversations/${convId}`).then((r) => {
          if (r?.members) {
            state.members.set(convId, r.members);
            emit();
          }
        });
      }
      break;
    }
    case "contact.remark": {
      if (typeof e.targetId === "string") applyRemark(e.targetId, typeof e.remark === "string" ? e.remark : null);
      break;
    }
    case "conversation.removed": {
      const convId = e.conversationId as string;
      removeConversationLocal(convId);
      toast.info("你已不在该群聊中");
      break;
    }
    case "read": {
      const convId = e.conversationId as string;
      const seq = e.seq as number;
      const readerId = e.userId as string | undefined;
      const conv = state.convs.get(convId);
      if (!readerId || readerId === meId) {
        if (conv) patchConv(convId, { lastReadSeq: Math.max(conv.lastReadSeq, seq), unread: Math.max(0, conv.lastSeq - seq) });
      } else {
        if (conv?.type === "DIRECT" && conv.peerId === readerId) {
          patchConv(convId, { peerLastReadSeq: Math.max(conv.peerLastReadSeq ?? 0, seq) });
        }
        const members = state.members.get(convId);
        if (members) {
          state.members.set(
            convId,
            members.map((m) => (m.id === readerId ? { ...m, lastReadSeq: Math.max(m.lastReadSeq ?? 0, seq) } : m)),
          );
        }
      }
      emit();
      break;
    }
    case "typing": {
      const convId = e.conversationId as string;
      const userId = e.userId as string;
      if (userId === meId) break;
      let m = state.typing.get(convId);
      if (!m) {
        m = new Map();
        state.typing.set(convId, m);
      }
      m.set(userId, Date.now() + 5000);
      refreshTypingList(convId);
      emit();
      setTimeout(() => {
        const cur = state.typing.get(convId);
        if (cur) {
          for (const [uid, exp] of cur) if (exp < Date.now()) cur.delete(uid);
          refreshTypingList(convId);
          emit();
        }
      }, 5100);
      break;
    }
    case "bot.status": {
      if (e.action === "upsert" && e.status && typeof e.status === "object") {
        if (upsertClientBotStatus(e.status as BotWorkingState)) {
          rebuildBotStatusCaches();
          emit();
        }
      } else if (e.action === "clear" && typeof e.conversationId === "string" && typeof e.botUserId === "string") {
        const threadRootId = typeof e.threadRootId === "string" ? e.threadRootId : null;
        if (clearClientBotStatus(e.conversationId, threadRootId, e.botUserId)) {
          rebuildBotStatusCaches();
          emit();
        }
      }
      break;
    }
    case "bot.status.snapshot": {
      const items = Array.isArray(e.items) ? (e.items as BotWorkingState[]) : [];
      let changed = false;
      for (const item of items) {
        if (upsertClientBotStatus(item)) changed = true;
      }
      if (changed) {
        rebuildBotStatusCaches();
        emit();
      }
      break;
    }
    case "presence.snapshot": {
      state.online = new Set(e.userIds as string[]);
      emit();
      break;
    }
    case "presence": {
      const userId = e.userId as string;
      const next = new Set(state.online);
      if (e.online) next.add(userId);
      else next.delete(userId);
      state.online = next;
      emit();
      break;
    }
    case "reconnected": {
      void bootstrap();
      break;
    }
  }
}

function refreshTypingList(convId: string) {
  const m = state.typing.get(convId);
  const now = Date.now();
  const list = m ? [...m.entries()].filter(([, exp]) => exp > now).map(([uid]) => uid) : [];
  typingLists.set(convId, list);
}

// ── 文本提取（pending 预览用，与服务端同规则） ──

function extractText(content: unknown): string {
  try {
    const doc = content as { content?: { content?: { type: string; text?: string; attrs?: { label?: string } }[] }[] };
    return (doc.content ?? [])
      .map((p) =>
        (p.content ?? []).map((n) => (n.type === "text" ? (n.text ?? "") : n.type === "mention" ? `@${n.attrs?.label ?? "成员"}` : "\n")).join(""),
      )
      .join("\n");
  } catch {
    return "";
  }
}

// ── hooks ──

let hooksInstalled = false;

export function initIm(meId: string) {
  if (!hooksInstalled) {
    hooksInstalled = true;
    subscribeRealtime(handleEvent);
    window.addEventListener("focus", () => void bootstrap());
  }
  if (state.meId === meId) return;
  // 首次初始化时不清空：子组件 effect 先于本调用执行，可能已写入当前用户的会话/成员（如直接打开 /messages/[id]）
  if (state.meId !== null) resetIm();
  state.meId = meId;
  void bootstrap();
}

/** 清空全部会话态（退出登录/切换用户时调用） */
export function resetIm() {
  state.meId = null;
  state.activeConvId = null;
  state.convs.clear();
  state.messages.clear();
  state.threads.clear();
  state.members.clear();
  state.typing.clear();
  typingLists.clear();
  state.botStatuses.clear();
  botStatusesByScope.clear();
  botStatusesByConv.clear();
  manualUnreadSeq.clear();
  if (botStatusExpiryTimer) {
    clearTimeout(botStatusExpiryTimer);
    botStatusExpiryTimer = null;
  }
  state.online = new Set();
  state.drafts.clear();
  state.remarks = {};
  state.loaded = false;
  sortConvs();
  emit();
}

export function useConversations(): { list: ConversationDTO[]; loaded: boolean } {
  const list = useSyncExternalStore(subscribe, () => sortedConvs, () => sortedConvs);
  const loaded = useSyncExternalStore(subscribe, () => state.loaded, () => false);
  return { list, loaded };
}

export function useConversation(convId: string): ConversationDTO | undefined {
  return useSyncExternalStore(subscribe, () => state.convs.get(convId), () => undefined);
}

export function useConvMessages(convId: string): MsgState | undefined {
  return useSyncExternalStore(subscribe, () => state.messages.get(convId), () => undefined);
}

export function useThread(rootId: string | null): ThreadState | undefined {
  return useSyncExternalStore(subscribe, () => (rootId ? state.threads.get(rootId) : undefined), () => undefined);
}

export function useGroupMembers(convId: string): GroupMember[] | undefined {
  return useSyncExternalStore(subscribe, () => state.members.get(convId), () => undefined);
}

export function useTypingIds(convId: string): string[] {
  return useSyncExternalStore(subscribe, () => typingLists.get(convId) ?? EMPTY, () => EMPTY);
}
const EMPTY: string[] = [];

const EMPTY_BOT_STATUSES: ClientBotStatus[] = [];

/** 某会话（及可选话题）下的 Webhook 机器人实时状态列表（含超时与失败态，供消息流内联气泡渲染） */
export function useBotStatuses(convId: string, threadRootId: string | null = null): ClientBotStatus[] {
  const scope = botStatusScopeKey(convId, threadRootId);
  return useSyncExternalStore(
    subscribe,
    () => botStatusesByScope.get(scope) ?? EMPTY_BOT_STATUSES,
    () => EMPTY_BOT_STATUSES,
  );
}

/** 某会话内所有未超时的 Webhook 机器人状态（含主消息流与话题，供顶栏副标题与会话列表摘要联动） */
export function useConversationActiveBotStatuses(convId: string): ClientBotStatus[] {
  return useSyncExternalStore(
    subscribe,
    () => botStatusesByConv.get(convId) ?? EMPTY_BOT_STATUSES,
    () => EMPTY_BOT_STATUSES,
  );
}

export function useOnline(userId: string | null | undefined): boolean {
  return useSyncExternalStore(subscribe, () => (userId ? state.online.has(userId) : false), () => false);
}

export function useTotalUnread(): number {
  return useSyncExternalStore(subscribe, () => unreadTotal, () => 0);
}

export function getMeId(): string | null {
  return state.meId;
}

// ── 联系人备注（仅当前用户本人可见） ──

/** 有备注时显示备注，否则显示原名 */
export function displayName(remarks: Readonly<Record<string, string>>, userId: string | null | undefined, name: string): string {
  return (userId && remarks[userId]) || name;
}

/** 会话标题：单聊优先显示给对方设置的备注 */
export function convTitle(conv: ConversationDTO): string {
  return (conv.type === "DIRECT" && conv.peerRemark) || conv.name;
}

/** 本地立即应用备注变更（保存成功后 / 收到其他设备的 contact.remark 事件） */
export function applyRemark(targetId: string, remark: string | null) {
  const next = { ...state.remarks };
  if (remark) next[targetId] = remark;
  else delete next[targetId];
  state.remarks = next;
  for (const c of state.convs.values()) {
    if (c.type === "DIRECT" && c.peerId === targetId) state.convs.set(c.id, { ...c, peerRemark: remark });
  }
  sortConvs();
  emit();
}

const NO_REMARKS: Readonly<Record<string, string>> = {};

export function useRemarks(): Readonly<Record<string, string>> {
  return useSyncExternalStore(subscribe, () => state.remarks, () => NO_REMARKS);
}

export function useRemark(userId: string | null | undefined): string | null {
  return useSyncExternalStore(subscribe, () => (userId ? (state.remarks[userId] ?? null) : null), () => null);
}
