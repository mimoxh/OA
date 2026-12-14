"use client";

/**
 * /messages 原生 Orca Bot 单聊视图（v5 Module 4）：
 * - 头部：Bot 头像 / 名称 /「Orca」标签 / 在线圆点 + 主机名；话题侧栏开关与移动端上下文抽屉按钮；
 * - 主体：可折叠话题侧栏（264px，桌面默认展开，折叠状态持久化 localStorage；移动端为抽屉）+ 主列（会话流 + 输入舱）；
 * - 侧栏分区：Home 主会话、打开的话题、折叠页脚「历史 / 已关闭话题 (N)」（懒加载分页）、「新建话题」按钮，三态标记与 v4 一致；
 * - 导航状态写入 /messages/[id] 的 URL（?topic=<sessionId>&item=<uid>），默认话题 = Home（无主会话时取最近打开话题）；
 * - 复用 v4 组件：ChatStream / ChatContextPanel / NewTopicDialog / BotItemDrawer，不 fork。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { ChevronDown, ChevronRight, KeyRound, Loader2, PanelLeft, PanelRight, Plus } from "lucide-react";
import { sendOrcaSessionMessageAction } from "@/app/(app)/orca/actions";
import type { SessionDetailDTO } from "@/lib/orca/types";
import type { BotChatsGroupDTO, BotRow } from "@/lib/orca/v3/dto";
import type { ConversationDTO } from "@/lib/im/types";
import { isFoldedTopicState } from "@/lib/orca/v3/chat-state";
import { applySessionStateEvent, sessionEventHitsCurrent } from "@/lib/orca/v3/chat-state";
import { fmtRelative } from "@/lib/orca/v3/ui-shared";
import { subscribeRealtime } from "@/components/realtime/provider";
import { useAction } from "@/components/ui/use-action";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Avatar } from "@/components/ui/avatar";
import { BotItemDrawer } from "@/components/orca/workbench/bot-item-drawer";
import { OrcaDrawer } from "@/components/orca/workbench/orca-drawer";
import { Mono } from "@/components/orca/workbench/parts";
import type { WorkbenchOptions } from "@/components/orca/workbench/orca-workbench";
import { cn } from "@/lib/utils";
import { ChatContextPanel } from "./chat-context-panel";
import { ChatStream } from "./chat-stream";
import { NewTopicDialog } from "./new-topic-dialog";
import { BotGrantDialog } from "@/components/orca/bot-grant-dialog";
import type { MemberOption } from "@/lib/oa/types";

type PendingNewTopic = { botId: string; subject: string; startedAt: number };

const SIDEBAR_KEY = "orca-bot-chat-sidebar-collapsed";

function TopicRow({
  title,
  pendingDecision,
  lastActivityAt,
  itemNumbers,
  selected,
  closed = false,
  inactive = false,
  onClick,
}: {
  title: string;
  pendingDecision: boolean;
  lastActivityAt: string;
  itemNumbers: number[];
  selected: boolean;
  closed?: boolean;
  inactive?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "oa-row-hover flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left text-[12.5px]",
        selected ? "bg-active font-medium text-ink" : closed || inactive ? "text-ink-3 hover:text-ink-2" : "text-ink-2 hover:text-ink",
      )}
      data-orca-topic-row
    >
      {pendingDecision ? (
        <Dot color="orange" className="shrink-0" />
      ) : closed || inactive ? (
        <Dot color="gray" className="shrink-0" />
      ) : (
        <span className="inline-block size-[7px] shrink-0" aria-hidden />
      )}
      <span className="min-w-0 flex-1 truncate" title={title}>{title}</span>
      {closed && <span className="shrink-0 text-[10.5px] text-ink-4" data-orca-rail-closed-badge>已关闭</span>}
      {!closed && inactive && <span className="shrink-0 text-[10.5px] text-ink-4" data-orca-rail-inactive-badge>已收起</span>}
      {itemNumbers.length > 0 && <Mono className="shrink-0 text-[10.5px] text-ink-4">#{itemNumbers[0]}</Mono>}
      <Mono className="shrink-0 text-[10.5px] text-ink-4">{fmtRelative(lastActivityAt)}</Mono>
    </button>
  );
}

function TopicSidebar({
  bot,
  chats,
  chatsError,
  selectedSessionId,
  onSelectSession,
  onTopicCreated,
  onWriteFailure,
}: {
  bot: BotRow;
  chats: BotChatsGroupDTO | null;
  chatsError: string | null;
  selectedSessionId: string | null;
  onSelectSession: (sessionId: string) => void;
  onTopicCreated: (info: { botId: string; subject: string; commandId: string; hostOffline: boolean }) => void;
  onWriteFailure?: () => void;
}) {
  const [closedOpen, setClosedOpen] = useState(false);
  const [closedRows, setClosedRows] = useState<BotChatsGroupDTO["topics"]>([]);
  const [closedCursor, setClosedCursor] = useState<string | null>(null);
  const [closedLoading, setClosedLoading] = useState(false);

  const loadClosed = useCallback(
    async (cursor: string | null, reset: boolean) => {
      setClosedLoading(true);
      try {
        const qs = new URLSearchParams({ onlyClosed: "1", limit: "20" });
        if (cursor) qs.set("cursor", cursor);
        const r = await fetch(`/api/orca/bots/${encodeURIComponent(bot.id)}/chats?${qs}`, { cache: "no-store" });
        const d = r.ok ? ((await r.json()) as BotChatsGroupDTO) : null;
        if (d) {
          const rows = d.topics.filter((t) => isFoldedTopicState(t.state));
          setClosedRows((prev) => (reset ? rows : [...prev, ...rows.filter((x) => !prev.some((p) => p.sessionId === x.sessionId))]));
          setClosedCursor(d.nextCursor);
        }
      } finally {
        setClosedLoading(false);
      }
    },
    [bot.id],
  );

  const closedCount = chats ? chats.closedTopicCount + chats.inactiveTopicCount + chats.archivedTopicCount : 0;

  return (
    <div className="flex h-full min-h-0 flex-col" data-orca-topic-sidebar>
      <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
        {/* Home 主会话 */}
        {chats?.home.map((h) => (
          <TopicRow
            key={h.sessionId}
            title={h.title || "主会话"}
            pendingDecision={h.pendingDecision}
            lastActivityAt={h.lastActivityAt}
            itemNumbers={h.itemNumbers}
            selected={selectedSessionId === h.sessionId}
            onClick={() => onSelectSession(h.sessionId)}
          />
        ))}
        {/* 打开的话题 */}
        {chats?.topics.filter((c) => !isFoldedTopicState(c.state)).map((t) => (
          <TopicRow
            key={t.sessionId}
            title={t.title}
            pendingDecision={t.pendingDecision}
            lastActivityAt={t.lastActivityAt}
            itemNumbers={t.itemNumbers}
            selected={selectedSessionId === t.sessionId}
            inactive={t.state === "inactive"}
            onClick={() => onSelectSession(t.sessionId)}
          />
        ))}
        {!chats && !chatsError && (
          <div className="flex items-center gap-2 px-2 py-3 text-[12px] text-ink-4">
            <Loader2 className="size-3.5 animate-spin" />
            正在加载话题…
          </div>
        )}
        {chatsError && <div className="px-2 py-2 text-[12px] text-danger">{chatsError}</div>}
        {/* 历史 / 已关闭话题 */}
        {chats && closedCount > 0 && (
          <div className="mt-2 border-t border-line pt-1.5">
            <button
              type="button"
              className="flex w-full items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-left text-[12px] text-ink-3 hover:text-ink-2"
              onClick={() => {
                const next = !closedOpen;
                setClosedOpen(next);
                if (next) void loadClosed(null, true);
              }}
              data-orca-closed-toggle
            >
              {closedOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              <span className="flex-1">历史 / 已关闭话题</span>
              <Mono className="text-[10.5px] text-ink-4">({closedCount})</Mono>
            </button>
            {closedOpen && (
              <div className="mt-0.5">
                {closedRows.map((t) => (
                  <TopicRow
                    key={t.sessionId}
                    title={t.title}
                    pendingDecision={false}
                    lastActivityAt={t.lastActivityAt}
                    itemNumbers={t.itemNumbers}
                    selected={selectedSessionId === t.sessionId}
                    closed
                    onClick={() => onSelectSession(t.sessionId)}
                  />
                ))}
                {closedLoading && (
                  <div className="flex items-center gap-2 px-2 py-1.5 text-[11.5px] text-ink-4">
                    <Loader2 className="size-3 animate-spin" />
                    加载中…
                  </div>
                )}
                {!closedLoading && closedCursor && (
                  <button
                    type="button"
                    className="w-full rounded-[6px] px-2 py-1.5 text-left text-[11.5px] text-ink-3 hover:text-ink"
                    onClick={() => void loadClosed(closedCursor, false)}
                  >
                    加载更多…
                  </button>
                )}
              </div>
            )}
          </div>
        )}
      </div>
      <div className="shrink-0 border-t border-line p-2">
        <NewTopicDialog
          bots={[bot]}
          defaultBotId={bot.id}
          projects={[]}
          onCreated={onTopicCreated}
          onWriteFailure={onWriteFailure}
          trigger={
            <button
              type="button"
              className="oa-row-hover flex w-full items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-[12.5px] font-medium text-ink-2 hover:text-ink"
              data-orca-new-topic
            >
              <Plus className="size-3.5" />
              新建话题
            </button>
          }
        />
      </div>
    </div>
  );
}

export function OrcaBotChatView({
  conversation,
  botId,
  initialTopicId,
  initialItemUid,
  options,
  me,
  grantMembers,
}: {
  conversation: ConversationDTO;
  botId: string;
  initialTopicId: string | null;
  initialItemUid: string | null;
  options: WorkbenchOptions;
  me: { id: string; name: string; avatarColor: string };
  /** 授权管理的候选成员：仅 Bot 所有者传入（显示页头「授权管理」入口） */
  grantMembers?: MemberOption[];
}) {
  const [grantOpen, setGrantOpen] = useState(false);
  const router = useRouter();
  const { run: runRetry } = useAction();
  const [bot, setBot] = useState<BotRow | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [chats, setChats] = useState<BotChatsGroupDTO | null>(null);
  const [chatsError, setChatsError] = useState<string | null>(null);
  const [railNonce, setRailNonce] = useState(0);
  const [topicId, setTopicId] = useState<string | null>(initialTopicId);
  const [itemUid, setItemUid] = useState<string | null>(initialItemUid);
  const [sidebarCollapsed, setSidebarCollapsed] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    return window.localStorage.getItem(SIDEBAR_KEY) === "1";
  });
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [mobileContextOpen, setMobileContextOpen] = useState(false);
  const [focusedItem, setFocusedItem] = useState<{ sid: string | null; num: number | null }>({ sid: null, num: null });
  const [pendingTopic, setPendingTopic] = useState<PendingNewTopic | null>(null);
  const [sessionState, setSessionState] = useState<{ id: string | null; detail: SessionDetailDTO | null; error: string | null }>({ id: null, detail: null, error: null });
  const [loadingMore, setLoadingMore] = useState(false);
  const [optimisticState, setOptimisticState] = useState<{ sid: string | null; rows: { id: string; text: string; failed?: boolean }[] }>({ sid: null, rows: [] });

  const enterFatal = useCallback(() => {
    setFatal("forbidden");
    setChats(null);
    setChatsError(null);
    setPendingTopic(null);
    setSessionState({ id: null, detail: null, error: null });
    setOptimisticState({ sid: null, rows: [] });
    setFocusedItem({ sid: null, num: null });
  }, []);

  // URL 导航状态同步（replaceState：无服务器往返、不重挂载）
  const syncUrl = useCallback(
    (sid: string | null, item: string | null) => {
      const params = new URLSearchParams();
      if (sid) params.set("topic", sid);
      if (item) params.set("item", item);
      const qs = params.toString();
      window.history.replaceState(null, "", `/messages/${conversation.id}${qs ? `?${qs}` : ""}`);
    },
    [conversation.id],
  );

  const selectSession = useCallback(
    (sid: string) => {
      setTopicId(sid);
      setItemUid(null);
      syncUrl(sid, null);
      setMobileSidebarOpen(false);
    },
    [syncUrl],
  );

  // 授权被撤销 / bot 不可访问：中立空态并回到 /messages
  useEffect(() => {
    if (!fatal) return;
    const t = setTimeout(() => router.replace("/messages"), 1200);
    return () => clearTimeout(t);
  }, [fatal, router]);

  // 加载 bot 行（列表接口按访问范围裁剪）
  useEffect(() => {
    const ctrl = new AbortController();
    fetch("/api/orca/bots", { cache: "no-store", signal: ctrl.signal })
      .then(async (r) => {
        if (r.status === 403 || r.status === 404) throw new Error("forbidden");
        const d = await r.json().catch(() => null);
        const rows = (d?.bots ?? []) as BotRow[];
        const hit = rows.find((b) => b.id === botId);
        if (!hit) throw new Error("forbidden");
        if (!ctrl.signal.aborted) setBot(hit);
      })
      .catch(() => {
        if (!ctrl.signal.aborted) enterFatal();
      });
    return () => ctrl.abort();
  }, [botId, enterFatal]);

  // 加载话题列表
  const refreshChats = useCallback(() => {
    fetch(`/api/orca/bots/${encodeURIComponent(botId)}/chats?state=open&limit=100`, { cache: "no-store" })
      .then(async (r) => {
        if (r.status === 403 || r.status === 404) {
          enterFatal();
          return;
        }
        const d = r.ok ? ((await r.json()) as BotChatsGroupDTO) : null;
        if (d) {
          setChats(d);
          setChatsError(null);
        } else setChatsError("加载话题失败");
      })
      .catch(() => setChatsError("加载话题失败"));
  }, [botId, enterFatal]);

  useEffect(() => {
    refreshChats();
  }, [refreshChats, railNonce]);

  // 默认话题（派生，非 effect）：URL 无 topic 时取 Home（无 Home 取最近打开话题）
  const defaultTopicId = chats ? (chats.home[0]?.sessionId ?? chats.topics[0]?.sessionId ?? null) : null;

  const effectiveTopicId = topicId ?? defaultTopicId;
  const optimistic = optimisticState.sid === effectiveTopicId ? optimisticState.rows : [];
  const topicIdRef = useRef(effectiveTopicId);
  useEffect(() => {
    topicIdRef.current = effectiveTopicId;
  }, [effectiveTopicId]);
  const fetchSessionDetail = useCallback(async (sid: string) => {
    const r = await fetch(`/api/orca/sessions/${encodeURIComponent(sid)}?limit=100&offset=0`, { cache: "no-store" });
    if (r.status === 403 || r.status === 404) {
      enterFatal();
      return;
    }
    const d = await r.json().catch(() => null);
    if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
    setSessionState({ id: sid, detail: d as SessionDetailDTO, error: null });
  }, [enterFatal]);

  useEffect(() => {
    if (!effectiveTopicId) return;
    const ctrl = new AbortController();
    fetch(`/api/orca/sessions/${encodeURIComponent(effectiveTopicId)}?limit=100&offset=0`, { signal: ctrl.signal, cache: "no-store" })
      .then(async (r) => {
        if (r.status === 403 || r.status === 404) {
          if (!ctrl.signal.aborted) enterFatal();
          return;
        }
        const d = await r.json().catch(() => null);
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
        if (!ctrl.signal.aborted) setSessionState({ id: effectiveTopicId, detail: d as SessionDetailDTO, error: null });
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setSessionState({ id: effectiveTopicId, detail: null, error: e instanceof Error ? e.message : "加载会话失败" });
      });
    return () => ctrl.abort();
  }, [effectiveTopicId, enterFatal]);

  const loadingSession = Boolean(effectiveTopicId) && sessionState.id !== effectiveTopicId;
  const detail = effectiveTopicId && sessionState.id === effectiveTopicId ? sessionState.detail : null;
  const sessionError = effectiveTopicId && sessionState.id === effectiveTopicId ? sessionState.error : null;

  // 实时刷新
  const pendingTopicRef = useRef<PendingNewTopic | null>(null);
  useEffect(() => {
    pendingTopicRef.current = pendingTopic;
  }, [pendingTopic]);
  const currentOrcaSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    currentOrcaSessionIdRef.current = detail?.orcaSessionId ?? null;
  }, [detail?.orcaSessionId]);

  useEffect(() => {
    return subscribeRealtime((ev) => {
      if (ev.type === "orca.bot.revoked") {
        if (ev.botId === botId) enterFatal();
        return;
      }
      if (ev.type !== "orca.session.updated") return;
      const sid = topicIdRef.current;
      if (sid && sessionEventHitsCurrent(ev, { sessionId: sid, orcaSessionId: currentOrcaSessionIdRef.current })) {
        setSessionState((prev) => (prev.id === sid && prev.detail ? { ...prev, detail: applySessionStateEvent(prev.detail, ev) } : prev));
        void fetchSessionDetail(sid).catch(() => {});
      }
      setRailNonce((n) => n + 1);
      const pt = pendingTopicRef.current;
      if (pt && ev.sessionId && ev.sessionId !== sid) {
        fetch(`/api/orca/bots/${encodeURIComponent(pt.botId)}/chats?state=open&limit=20`, { cache: "no-store" })
          .then(async (r) => {
            if (r.status === 403 || r.status === 404) {
              enterFatal();
              return null;
            }
            return r.ok ? r.json() : null;
          })
          .then((d: BotChatsGroupDTO | null) => {
            const hit = d?.topics.find((t) => t.sessionId === ev.sessionId || t.title === pt.subject);
            if (hit) {
              setPendingTopic(null);
              selectSession(hit.sessionId);
            }
          })
          .catch(() => {});
      }
    });
  }, [fetchSessionDetail, selectSession, enterFatal, botId]);

  // 新建话题轮询兜底（30 秒）
  useEffect(() => {
    if (!pendingTopic) return;
    const poll = async () => {
      try {
        const r = await fetch(`/api/orca/bots/${encodeURIComponent(pendingTopic.botId)}/chats?state=open&limit=20`, { cache: "no-store" });
        if (r.status === 403 || r.status === 404) {
          enterFatal();
          return;
        }
        if (!r.ok) return;
        const d = (await r.json()) as BotChatsGroupDTO;
        const hit = d.topics.find((t) => t.title === pendingTopic.subject) ?? d.topics.find((t) => new Date(t.lastActivityAt).getTime() >= pendingTopic.startedAt - 2000);
        if (hit) {
          setPendingTopic(null);
          setRailNonce((n) => n + 1);
          selectSession(hit.sessionId);
        }
      } catch {
        // ignore
      }
    };
    const timer = setInterval(() => {
      if (Date.now() - pendingTopic.startedAt > 30_000) {
        setPendingTopic(null);
        return;
      }
      void poll();
    }, 2000);
    return () => clearInterval(timer);
  }, [pendingTopic, selectSession, enterFatal]);

  // 思考态轮询
  const isWaitingReply = Boolean(detail && (detail.state === "working" || detail.pendingCommand));
  const outboxActive = Boolean(detail?.outbox?.some((o) => o.status === "queued" || o.status === "running"));
  useEffect(() => {
    if (!effectiveTopicId || (!isWaitingReply && !outboxActive)) return;
    const timer = setInterval(() => {
      void fetchSessionDetail(effectiveTopicId).catch(() => {});
    }, isWaitingReply ? 3000 : 4000);
    return () => clearInterval(timer);
  }, [effectiveTopicId, isWaitingReply, outboxActive, fetchSessionDetail]);

  const handleLoadMore = async () => {
    if (!detail || !detail.hasMore || loadingMore) return;
    setLoadingMore(true);
    try {
      const r = await fetch(`/api/orca/sessions/${encodeURIComponent(detail.id)}?limit=100&offset=${detail.entries.length}`, { cache: "no-store" });
      if (r.status === 403 || r.status === 404) {
        enterFatal();
        return;
      }
      const d = (await r.json()) as SessionDetailDTO;
      if (r.ok) {
        setSessionState((prev) => (prev.detail && prev.id === detail.id ? { ...prev, detail: { ...d, entries: [...prev.detail.entries, ...d.entries] } } : prev));
      }
    } finally {
      setLoadingMore(false);
    }
  };

  const handleRetryOptimistic = (id: string) => {
    if (!detail) return;
    const item = optimistic.find((o) => o.id === id);
    if (!item) return;
    setOptimisticState((prev) => ({
      sid: effectiveTopicId ?? null,
      rows: (prev.sid === effectiveTopicId ? prev.rows : []).map((o) => (o.id === id ? { ...o, failed: false } : o)),
    }));
    void runRetry(() => sendOrcaSessionMessageAction(detail.id, item.text, { source: "composer" }), {
      refresh: false,
      onSuccess: () => void fetchSessionDetail(detail.id).catch(() => {}),
    }).then((r) => {
      if (!r.ok) {
        setOptimisticState((prev) => ({
          sid: effectiveTopicId ?? null,
          rows: (prev.sid === effectiveTopicId ? prev.rows : []).map((o) => (o.id === id ? { ...o, failed: true } : o)),
        }));
        if (r.code === "not_found" || r.code === "forbidden") enterFatal();
      }
    });
  };

  const handleMutated = () => {
    if (effectiveTopicId) void fetchSessionDetail(effectiveTopicId).catch(() => {});
    setRailNonce((n) => n + 1);
  };

  const handleTopicCreated = (info: { botId: string; subject: string; commandId: string; hostOffline: boolean }) => {
    setRailNonce((n) => n + 1);
    if (!info.hostOffline) {
      setPendingTopic({ botId: info.botId, subject: info.subject, startedAt: Date.now() });
    }
  };

  const handleSelectItemNumber = (num: number) => {
    setFocusedItem({ sid: effectiveTopicId ?? null, num });
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      setMobileContextOpen(true);
    }
  };

  const toggleSidebar = () => {
    setSidebarCollapsed((v) => {
      const next = !v;
      try {
        window.localStorage.setItem(SIDEBAR_KEY, next ? "1" : "0");
      } catch {}
      return next;
    });
  };

  if (fatal) {
    return (
      <div className="flex min-h-app flex-col items-center justify-center p-6 text-center" data-orca-chat-unavailable>
        <div className="text-[14.5px] font-medium text-ink-2">会话不可用</div>
        <p className="mt-1 text-[12.5px] text-ink-3">正在返回消息列表…</p>
      </div>
    );
  }

  if (!bot) {
    return (
      <div className="flex min-h-app items-center justify-center gap-2 text-[13px] text-ink-3">
        <Loader2 className="size-4 animate-spin" />
        正在加载…
      </div>
    );
  }

  const hostName = bot.deploymentInstance?.name ?? null;
  const focusedItemNumber = focusedItem.sid === effectiveTopicId ? focusedItem.num : null;
  const botsArr = [bot];
  const streamProps = {
    sessionId: effectiveTopicId,
    detail,
    loading: loadingSession,
    error: sessionError,
    bots: botsArr,
    projects: options.projects,
    optimistic,
    loadingMore,
    onBackMobile: () => router.push("/messages"),
    onOpenContextMobile: () => setMobileContextOpen(true),
    onSelectItemNumber: handleSelectItemNumber,
    onOptimisticSend: (tempId: string, text: string) =>
      setOptimisticState((prev) => ({ sid: effectiveTopicId ?? null, rows: [...(prev.sid === effectiveTopicId ? prev.rows : []), { id: tempId, text }] })),
    onOptimisticFail: (tempId: string) =>
      setOptimisticState((prev) => ({
        sid: effectiveTopicId ?? null,
        rows: (prev.sid === effectiveTopicId ? prev.rows : []).map((o) => (o.id === tempId ? { ...o, failed: true } : o)),
      })),
    onRetryOptimistic: handleRetryOptimistic,
    onLoadMore: () => void handleLoadMore(),
    onRetryFetch: () => {
      if (effectiveTopicId) void fetchSessionDetail(effectiveTopicId).catch(() => {});
    },
    onMutated: handleMutated,
    onTopicCreated: handleTopicCreated,
    onWriteFailure: enterFatal,
  };

  const sidebar = (
    <TopicSidebar bot={bot} chats={chats} chatsError={chatsError} selectedSessionId={effectiveTopicId} onSelectSession={selectSession} onTopicCreated={handleTopicCreated} onWriteFailure={enterFatal} />
  );

  return (
    <div className="flex h-app min-w-0 flex-1 flex-col" data-orca-bot-chat-view>
      {/* 头部：Bot 身份 */}
      <div className="flex shrink-0 items-center gap-2.5 border-b border-line px-3.5 py-2.5">
        <Button size="xs" variant="ghost" className="hidden lg:inline-flex" onClick={toggleSidebar} aria-label="切换话题侧栏" data-orca-sidebar-toggle>
          <PanelLeft className="size-3.5" />
        </Button>
        <Button size="xs" variant="ghost" className="lg:hidden" onClick={() => setMobileSidebarOpen(true)} aria-label="打开话题列表" data-orca-sidebar-mobile-btn>
          <PanelLeft className="size-3.5" />
        </Button>
        <Avatar name={bot.name} color={conversation.avatarColor} size={28} />
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <span className="truncate text-[14.5px] font-semibold tracking-[-0.01em] text-ink">{bot.name}</span>
          <span className="shrink-0 rounded-[4px] border border-line px-1 py-px text-[10.5px] leading-[1.5] text-ink-3">Orca</span>
        </div>
        <div className="flex shrink-0 items-center gap-1.5 text-[12px] text-ink-3">
          <Dot color={bot.online ? "green" : "gray"} />
          <span title={bot.online ? undefined : "节点离线：发出的消息和接手请求会排队，节点上线后自动发出"} data-orca-bot-online={bot.online ? "true" : "false"}>
            {bot.online ? "在线" : "离线"}
          </span>
          {!bot.online && <span className="hidden text-ink-4 sm:inline">· 消息排队中，上线后发出</span>}
          {hostName && <span className="hidden text-ink-4 sm:inline">· {hostName}</span>}
        </div>
        {grantMembers && (
          <Button size="xs" variant="ghost" onClick={() => setGrantOpen(true)} aria-label="授权管理" data-orca-grant-open>
            <KeyRound className="size-3.5" />
            <span className="hidden sm:inline">授权管理</span>
          </Button>
        )}
        {detail && (
          <Button size="xs" variant="default" className="lg:hidden" onClick={() => setMobileContextOpen(true)} aria-label="会话上下文" data-orca-context-mobile-btn>
            <PanelRight className="size-3.5" />
          </Button>
        )}
      </div>

      {/* 主体：侧栏 + 会话流 */}
      <div className="flex min-h-0 min-w-0 flex-1">
        {!sidebarCollapsed && <div className="hidden w-[264px] shrink-0 border-r border-line lg:block">{sidebar}</div>}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <ChatStream {...streamProps} />
        </div>
        {detail && (
          <div className="hidden w-[292px] shrink-0 border-l border-line lg:block">
            <ChatContextPanel detail={detail} options={options} focusedItemNumber={focusedItemNumber} focusedItemUid={itemUid} onMutated={handleMutated} />
          </div>
        )}
      </div>

      {/* 移动端话题抽屉 */}
      <OrcaDrawer open={mobileSidebarOpen} onClose={() => setMobileSidebarOpen(false)} title="话题" width="100vw">
        <div className="-mx-4 -my-4 h-full">{sidebar}</div>
      </OrcaDrawer>

      {/* 移动端上下文抽屉 */}
      {detail && (
        <OrcaDrawer open={mobileContextOpen} onClose={() => setMobileContextOpen(false)} title="会话上下文" width="100vw">
          <div className="-mx-4 -my-4">
            <ChatContextPanel detail={detail} options={options} focusedItemNumber={focusedItemNumber} focusedItemUid={itemUid} onMutated={handleMutated} />
          </div>
        </OrcaDrawer>
      )}

      {/* 无 session 的独立事项深链：抽屉展示 */}
      {!effectiveTopicId && itemUid && (
        <BotItemDrawer botId={botId} itemUid={itemUid} onClose={() => setItemUid(null)} onMutated={handleMutated} />
      )}

      {grantMembers && (
        <BotGrantDialog botId={botId} botName={bot.name} ownerUserId={me.id} members={grantMembers} open={grantOpen} onOpenChange={setGrantOpen} />
      )}
    </div>
  );
}
