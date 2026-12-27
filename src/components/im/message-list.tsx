"use client";

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ArrowDown } from "lucide-react";
import { isSameDay, isToday, isYesterday, format } from "date-fns";
import { zhCN } from "date-fns/locale";
import type { ConversationDTO, MessageDTO, UserLite } from "@/lib/im/types";
import { cn } from "@/lib/utils";
import {
  discardPending,
  isManuallyUnread,
  loadMessages,
  loadMessagesAround,
  loadOlder,
  markRead,
  needsBranchRead,
  reloadLatestMessages,
  retryPending,
  useBotStatuses,
  useConvMessages,
  convTitle,
  displayName,
  useGroupMembers,
  useRemarks,
  useTypingIds,
} from "./store";
import { MessageItem, PendingItem } from "./message-item";
import { unreadDividerSeq } from "./list-model";
import { WebhookBotTypingIndicator } from "./webhook-typing-indicator";

const GROUP_MS = 5 * 60 * 1000;

function dayLabel(d: Date) {
  if (isToday(d)) return "今天";
  if (isYesterday(d)) return "昨天";
  return format(d, "M月d日", { locale: zhCN });
}

export function MessageList({
  conv,
  me,
  onReply,
  onOpenThread,
  focusSeq = null,
  onClearFocusSeq,
}: {
  conv: ConversationDTO;
  me: UserLite;
  onReply?: (msg: MessageDTO) => void;
  onOpenThread: (msg: MessageDTO) => void;
  focusSeq?: number | null;
  onClearFocusSeq?: () => void;
}) {
  const ms = useConvMessages(conv.id);
  const typingIds = useTypingIds(conv.id);
  const botStatuses = useBotStatuses(conv.id, null);
  const members = useGroupMembers(conv.id);
  const remarks = useRemarks();
  const boxRef = useRef<HTMLDivElement>(null);
  const nearBottomRef = useRef(true);
  const [newCount, setNewCount] = useState(0);
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null);

  // 打开时的已读位置（未读分隔线固定在这里）
  const [readAtOpen] = useState(conv.lastReadSeq);

  const prependAnchor = useRef<number | null>(null);
  const didInit = useRef(false);
  const readTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastIdRef = useRef<string | null>(null);
  const prevCount = useRef(0);

  useEffect(() => {
    if (focusSeq != null) return;
    void loadMessages(conv.id);
  }, [conv.id, focusSeq]);

  // 定位并高亮某条消息（来自搜索跳转或 URL ?seq=）
  useEffect(() => {
    if (focusSeq == null) return;
    let cancelled = false;
    let clearTimer: ReturnType<typeof setTimeout> | null = null;
    void (async () => {
      const found = await loadMessagesAround(conv.id, focusSeq);
      if (cancelled) return;
      didInit.current = true;
      if (found) {
        requestAnimationFrame(() => {
          const el = boxRef.current?.querySelector(`[data-seq="${focusSeq}"]`);
          el?.scrollIntoView({ block: "center", behavior: "smooth" });
        });
        setHighlightedSeq(focusSeq);
        clearTimer = setTimeout(() => setHighlightedSeq(null), 2400);
      }
      onClearFocusSeq?.();
    })();
    return () => {
      cancelled = true;
      if (clearTimer) clearTimeout(clearTimer);
    };
  }, [conv.id, focusSeq, onClearFocusSeq]);

  // 软键盘弹出 / 收起会改变列表高度：原本停在底部时继续贴底，避免最新消息被输入框挡住
  useEffect(() => {
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === "undefined") return;
    let lastHeight = box.clientHeight;
    let atBottom = true;
    const onScroll = () => {
      atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 24;
    };
    const ro = new ResizeObserver(() => {
      const h = box.clientHeight;
      if (h !== lastHeight && atBottom) box.scrollTop = box.scrollHeight;
      lastHeight = h;
    });
    // AI 流式回复会原地增长消息内容：增长前停在底部时继续贴底（用增长前的高度判断，避免误伤翻看历史）
    let lastScrollHeight = box.scrollHeight;
    const mo = new MutationObserver(() => {
      const sh = box.scrollHeight;
      if (sh > lastScrollHeight && lastScrollHeight - box.scrollTop - box.clientHeight < 24) box.scrollTop = sh;
      lastScrollHeight = sh;
    });
    box.addEventListener("scroll", onScroll, { passive: true });
    ro.observe(box);
    mo.observe(box, { childList: true, subtree: true, characterData: true });
    return () => {
      ro.disconnect();
      mo.disconnect();
      box.removeEventListener("scroll", onScroll);
    };
  }, []);

  const items = ms?.items;
  const pending = ms?.pending;
  const hasNewer = Boolean(ms?.hasNewer);

  const scrollBottom = useCallback((smooth = false) => {
    const box = boxRef.current;
    if (box) box.scrollTo({ top: box.scrollHeight, behavior: smooth ? "smooth" : "auto" });
    setNewCount(0);
  }, []);

  // 初次加载：滚到未读分隔线或底部
  useLayoutEffect(() => {
    if (didInit.current || !items?.length || focusSeq != null) return;
    didInit.current = true;
    requestAnimationFrame(() => {
      const box = boxRef.current;
      if (!box) return;
      const divider = box.querySelector("[data-unread]");
      if (divider) divider.scrollIntoView({ block: "start" });
      else box.scrollTop = box.scrollHeight;
    });
  }, [items, focusSeq]);

  // 向上翻页后保持视口位置
  useLayoutEffect(() => {
    if (prependAnchor.current == null || !items?.length) return;
    const box = boxRef.current;
    if (!box) return;
    box.scrollTop += box.scrollHeight - prependAnchor.current;
    prependAnchor.current = null;
  }, [items]);

  // 新消息：近底部自动滚动，否则计数 pill；自己发的始终滚到底
  useEffect(() => {
    if (hasNewer) return;
    const itemsNow = items ?? [];
    const count = itemsNow.length + (pending?.length ?? 0);
    if (count <= prevCount.current) {
      prevCount.current = count;
      return;
    }
    const last = itemsNow[itemsNow.length - 1];
    // 末尾换成了另一条消息（按 id，私密支线消息与同号公开消息的 seq 相同）
    const grewNew = !!last && last.id !== lastIdRef.current;
    if (last) lastIdRef.current = last.id;
    const ownPending = (pending?.length ?? 0) > prevCount.current - itemsNow.length;
    prevCount.current = count;
    const box = boxRef.current;
    if (!box) return;
    const near = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    if (ownPending || near || !grewNew) {
      const raf = requestAnimationFrame(() => {
        box.scrollTop = box.scrollHeight;
        setNewCount(0);
      });
      return () => cancelAnimationFrame(raf);
    } else if (last.sender?.id !== me.id) {
      const raf = requestAnimationFrame(() => setNewCount((n) => n + 1));
      return () => cancelAnimationFrame(raf);
    }
    return undefined;
  }, [items, pending, me.id, hasNewer]);

  const maybeMarkRead = useCallback(() => {
    if (hasNewer) return;
    const box = boxRef.current;
    if (!box || document.hidden || !document.hasFocus()) return;
    if (box.scrollHeight - box.scrollTop - box.clientHeight > 8) return;
    const c = conv;
    // 私密支线消息不推进 lastSeq：当前会话里有别人发来的支线消息时同样要标记已读
    if (c.lastSeq <= c.lastReadSeq && !needsBranchRead(c.id)) return;
    if (isManuallyUnread(c.id, c.lastSeq)) return;
    const seq = c.lastSeq;
    if (readTimer.current) clearTimeout(readTimer.current);
    readTimer.current = setTimeout(() => markRead(c.id, seq), 500);
  }, [conv, hasNewer]);

  useEffect(() => {
    maybeMarkRead();
    const onFocus = () => maybeMarkRead();
    const onVis = () => !document.hidden && maybeMarkRead();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVis);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVis);
      if (readTimer.current) clearTimeout(readTimer.current);
    };
  }, [maybeMarkRead]);

  const onScroll = () => {
    const box = boxRef.current;
    if (!box) return;
    const gap = box.scrollHeight - box.scrollTop - box.clientHeight;
    nearBottomRef.current = gap < 120;
    if (gap < 8) setNewCount(0);
    if (box.scrollTop < 80 && ms?.hasMore && !ms.loading) {
      prependAnchor.current = box.scrollHeight;
      void loadOlder(conv.id);
    }
    maybeMarkRead();
  };

  // Webhook 机器人状态气泡出现或变更：仅在用户原本处于底部附近时平滑滚入视野，绝不打断上翻历史
  const botStatusSig = useMemo(
    () => botStatuses.map((s) => `${s.botUserId}:${s.state}:${s.timedOut ? 1 : 0}:${s.statusText}`).join("|"),
    [botStatuses],
  );
  useEffect(() => {
    if (hasNewer || !botStatusSig || !nearBottomRef.current) return;
    const box = boxRef.current;
    if (!box) return;
    const raf = requestAnimationFrame(() => {
      box.scrollTo({ top: box.scrollHeight, behavior: "smooth" });
    });
    return () => cancelAnimationFrame(raf);
  }, [botStatusSig, hasNewer]);

  // 未读分隔线位置
  const dividerSeq = useMemo(() => unreadDividerSeq(items, readAtOpen, me.id), [items, readAtOpen, me.id]);
  // 同一 seq 可能有公开消息与私密支线消息（锚点），分隔线只画在第一条前
  const dividerId = useMemo(() => (dividerSeq == null ? null : (items?.find((m) => m.seq === dividerSeq)?.id ?? null)), [items, dividerSeq]);

  const typingNames = useMemo(() => {
    const activeBotIds = new Set(botStatuses.map((s) => s.botUserId));
    return typingIds
      .filter((id) => id !== me.id && !activeBotIds.has(id))
      .map((id) => {
        const m = members?.find((x) => x.id === id);
        return m ? displayName(remarks, m.id, m.name) : conv.type === "DIRECT" ? convTitle(conv) : "对方";
      });
  }, [typingIds, botStatuses, members, me.id, conv, remarks]);

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={boxRef} onScroll={onScroll} className="h-full overflow-y-auto bg-canvas pb-4">
        {ms?.loading && !items?.length && (
          <div className="flex h-24 items-center justify-center">
            <span className="size-5 animate-spin rounded-full border-2 border-line-strong border-t-accent" />
          </div>
        )}
        {ms?.hasMore && (
          <div className="py-2 text-center text-xs text-ink-3">{ms.loading ? "加载中…" : "下拉加载更早消息"}</div>
        )}
        {items?.map((m, i) => {
          const prev = items[i - 1];
          const d = new Date(m.createdAt);
          const daySep = !prev || !isSameDay(new Date(prev.createdAt), d);
          const grouped =
            !daySep &&
            !!prev &&
            prev.type !== "SYSTEM" &&
            !prev.recalled &&
            m.type !== "SYSTEM" &&
            prev.sender?.id === m.sender?.id &&
            d.getTime() - new Date(prev.createdAt).getTime() < GROUP_MS;
          return (
            <div key={m.id}>
              {daySep && (
                <div className="px-4 pb-1 pt-4 text-center text-xs text-ink-3">{dayLabel(d)}</div>
              )}
              {dividerId === m.id && !hasNewer && (
                <div data-unread className="mx-4 mt-3 flex items-center gap-3">
                  <div className="h-px flex-1 bg-tag-red" />
                  <span className="text-xs text-danger">以下为新消息</span>
                  <div className="h-px flex-1 bg-tag-red" />
                </div>
              )}
              <MessageItem
                msg={m}
                conv={conv}
                me={me}
                grouped={grouped}
                onReply={onReply}
                members={members}
                onOpenThread={onOpenThread}
                highlighted={highlightedSeq === m.seq}
              />
            </div>
          );
        })}
        {pending?.map((p) => (
          <PendingItem
            key={p.clientMsgId}
            text={p.text}
            failed={p.failed}
            onRetry={() => retryPending(conv.id, p.clientMsgId)}
            onDiscard={() => discardPending(conv.id, p.clientMsgId)}
          />
        ))}
        <WebhookBotTypingIndicator conversationId={conv.id} threadRootId={null} meId={me.id} />
      </div>
      {hasNewer ? (
        <button
          onClick={() =>
            void reloadLatestMessages(conv.id).then(() => {
              requestAnimationFrame(() => scrollBottom(true));
            })
          }
          className="absolute bottom-12 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-white shadow-pop hover:bg-accent-hover"
        >
          <ArrowDown className="size-3.5" />
          回到最新消息
        </button>
      ) : (
        newCount > 0 && (
          <button
            onClick={() => scrollBottom(true)}
            className="absolute bottom-12 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full bg-accent px-3 py-1.5 text-xs font-medium text-white shadow-pop hover:bg-accent-hover"
          >
            <ArrowDown className="size-3.5" />
            {newCount} 条新消息
          </button>
        )
      )}
      <div className={cn("pointer-events-none absolute bottom-1 left-0 right-0 text-center text-xs text-ink-3 transition-opacity", typingNames.length ? "opacity-100" : "opacity-0")}>
        {typingNames.length > 0 && `${typingNames.slice(0, 3).join("、")} 正在输入…`}
      </div>
    </div>
  );
}
