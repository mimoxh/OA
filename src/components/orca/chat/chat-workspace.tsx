"use client";

/**
 * Orca v4 三栏「Bot 会话」主工作区（替代旧 bots-view.tsx 与 sessions-view.tsx）：
 * - 桌面端（lg+）：左栏（Bot 与会话） | 中栏（会话流 + 内嵌拍板卡 + 输入舱） | 右栏（事项 / 关联任务 / 项目 / 操作）；
 * - 移动端（< lg，如 390×844）：单栏切换（会话列表 ↔ 全屏会话流），右上角按钮呼出上下文抽屉，零横向溢出；
 * - 新建话题完成后自动定位打开新会话；无已接入节点时给出前往设置页的引导。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { Bot, ArrowRight } from "lucide-react";
import { sendOrcaSessionMessageAction } from "@/app/(app)/orca/actions";
import type { SessionDetailDTO } from "@/lib/orca/types";
import type { BotChatsGroupDTO, BotRow } from "@/lib/orca/v3/dto";
import type { OrcaNav } from "@/lib/orca/v3/ui-shared";
import { subscribeRealtime } from "@/components/realtime/provider";
import { applySessionStateEvent, sessionEventHitsCurrent } from "@/lib/orca/v3/chat-state";
import { useAction } from "@/components/ui/use-action";
import { BotItemDrawer } from "@/components/orca/workbench/bot-item-drawer";
import { OrcaDrawer } from "@/components/orca/workbench/orca-drawer";
import { ErrorRow, LoadingRow } from "@/components/orca/workbench/parts";
import { useOrcaNav } from "@/components/orca/workbench/use-orca-nav";
import { useOrcaResource } from "@/components/orca/workbench/use-orca-resource";
import type { WorkbenchOptions } from "@/components/orca/workbench/orca-workbench";
import { ChatContextPanel } from "./chat-context-panel";
import { ChatRail } from "./chat-rail";
import { ChatStream } from "./chat-stream";

type PendingNewTopic = {
  botId: string;
  subject: string;
  startedAt: number;
};

export function ChatWorkspace({
  nav,
  options,
  onMutated,
}: {
  nav: OrcaNav;
  options: WorkbenchOptions;
  onMutated: () => void;
}) {
  const { go } = useOrcaNav();
  const { run: runRetry } = useAction();
  const botsRes = useOrcaResource<BotRow[]>("/api/orca/bots", { refreshMs: 30_000, unwrapKey: "bots" });
  const bots = botsRes.data ?? [];

  const [railRefreshNonce, setRailRefreshNonce] = useState(0);
  const [mobileContextOpen, setMobileContextOpen] = useState(false);
  const [focusedItem, setFocusedItem] = useState<{ sid: string | null; num: number | null }>({ sid: null, num: null });
  const [pendingTopic, setPendingTopic] = useState<PendingNewTopic | null>(null);

  // 当前会话详情加载与状态管理
  const sessionId = nav.session ?? null;
  const focusedItemNumber = focusedItem.sid === sessionId ? focusedItem.num : null;
  const [sessionState, setSessionState] = useState<{
    id: string | null;
    detail: SessionDetailDTO | null;
    error: string | null;
  }>({ id: null, detail: null, error: null });
  const [loadingMore, setLoadingMore] = useState(false);
  const [optimisticState, setOptimisticState] = useState<{
    sid: string | null;
    rows: { id: string; text: string; failed?: boolean }[];
  }>({ sid: null, rows: [] });
  const optimistic = optimisticState.sid === sessionId ? optimisticState.rows : [];

  const fetchSessionDetail = useCallback(async (sid: string) => {
    const r = await fetch(`/api/orca/sessions/${encodeURIComponent(sid)}?limit=100&offset=0`, { cache: "no-store" });
    const d = await r.json().catch(() => null);
    if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
    setSessionState({ id: sid, detail: d as SessionDetailDTO, error: null });
  }, []);

  useEffect(() => {
    if (!sessionId) return;
    const ctrl = new AbortController();
    fetch(`/api/orca/sessions/${encodeURIComponent(sessionId)}?limit=100&offset=0`, {
      signal: ctrl.signal,
      cache: "no-store",
    })
      .then(async (r) => {
        const d = await r.json().catch(() => null);
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
        setSessionState({ id: sessionId, detail: d as SessionDetailDTO, error: null });
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) {
          setSessionState({ id: sessionId, detail: null, error: e instanceof Error ? e.message : "加载会话失败" });
        }
      });
    return () => ctrl.abort();
  }, [sessionId]);

  const loadingSession = Boolean(sessionId) && sessionState.id !== sessionId;
  const detail = sessionId && sessionState.id === sessionId ? sessionState.detail : null;
  const sessionError = sessionId && sessionState.id === sessionId ? sessionState.error : null;

  // 实时事件订阅：当前会话更新或新建话题就绪时刷新
  const pendingTopicRef = useRef<PendingNewTopic | null>(null);
  useEffect(() => {
    pendingTopicRef.current = pendingTopic;
  }, [pendingTopic]);

  // 当前会话的 orcaSessionId（同一底层会话可能存在多台主机的副本行，关闭广播可能命中任一副本）
  const currentOrcaSessionIdRef = useRef<string | null>(null);
  useEffect(() => {
    currentOrcaSessionIdRef.current = detail?.orcaSessionId ?? null;
  }, [detail?.orcaSessionId]);

  useEffect(() => {
    return subscribeRealtime((ev) => {
      if (ev.type !== "orca.session.updated") return;
      if (sessionId && sessionEventHitsCurrent(ev, { sessionId, orcaSessionId: currentOrcaSessionIdRef.current })) {
        // Bridge 同步把当前会话翻转为关闭态：先同步切为只读（禁用输入舱），再拉取权威详情
        setSessionState((prev) =>
          prev.id === sessionId && prev.detail ? { ...prev, detail: applySessionStateEvent(prev.detail, ev) } : prev,
        );
        void fetchSessionDetail(sessionId).catch(() => {});
      }
      setRailRefreshNonce((n) => n + 1);
      // 如果正在等待新建话题就绪，检查新发布的会话是否命中
      const pt = pendingTopicRef.current;
      if (pt && ev.sessionId && ev.sessionId !== sessionId) {
        fetch(`/api/orca/bots/${encodeURIComponent(pt.botId)}/chats?state=open&limit=20`, { cache: "no-store" })
          .then((r) => (r.ok ? r.json() : null))
          .then((d: BotChatsGroupDTO | null) => {
            const hit = d?.topics.find((t) => t.sessionId === ev.sessionId || t.title === pt.subject);
            if (hit) {
              setPendingTopic(null);
              go({ tab: "bots", bot: pt.botId, session: hit.sessionId });
            }
          })
          .catch(() => {});
      }
    });
  }, [sessionId, fetchSessionDetail, go]);

  // 新建话题后的轮询兜底（最多 30 秒，创建完成自动定位打开新会话）
  useEffect(() => {
    if (!pendingTopic) return;
    const poll = async () => {
      try {
        const r = await fetch(`/api/orca/bots/${encodeURIComponent(pendingTopic.botId)}/chats?state=open&limit=20`, {
          cache: "no-store",
        });
        if (!r.ok) return;
        const d = (await r.json()) as BotChatsGroupDTO;
        const hit =
          d.topics.find((t) => t.title === pendingTopic.subject) ??
          d.topics.find((t) => new Date(t.lastActivityAt).getTime() >= pendingTopic.startedAt - 2000);
        if (hit) {
          setPendingTopic(null);
          setRailRefreshNonce((n) => n + 1);
          go({ tab: "bots", bot: pendingTopic.botId, session: hit.sessionId });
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
  }, [pendingTopic, go]);

  // 思考态 / outbox 活跃时轮询刷新当前会话
  const isWaitingReply = Boolean(detail && (detail.state === "working" || detail.pendingCommand));
  const outboxActive = Boolean(detail?.outbox?.some((o) => o.status === "queued" || o.status === "running"));
  useEffect(() => {
    if (!sessionId || (!isWaitingReply && !outboxActive)) return;
    const timer = setInterval(() => {
      void fetchSessionDetail(sessionId).catch(() => {});
    }, isWaitingReply ? 3000 : 4000);
    return () => clearInterval(timer);
  }, [sessionId, isWaitingReply, outboxActive, fetchSessionDetail]);

  const handleLoadMore = async () => {
    if (!detail || !detail.hasMore || loadingMore) return;
    setLoadingMore(true);
    try {
      const r = await fetch(
        `/api/orca/sessions/${encodeURIComponent(detail.id)}?limit=100&offset=${detail.entries.length}`,
        { cache: "no-store" },
      );
      const d = (await r.json()) as SessionDetailDTO;
      if (r.ok) {
        setSessionState((prev) =>
          prev.detail && prev.id === detail.id
            ? { ...prev, detail: { ...d, entries: [...prev.detail.entries, ...d.entries] } }
            : prev,
        );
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
      sid: sessionId,
      rows: (prev.sid === sessionId ? prev.rows : []).map((o) => (o.id === id ? { ...o, failed: false } : o)),
    }));
    void runRetry(() => sendOrcaSessionMessageAction(detail.id, item.text, { source: "composer" }), {
      refresh: false,
      onSuccess: () => void fetchSessionDetail(detail.id).catch(() => {}),
    }).then((r) => {
      if (!r.ok) {
        setOptimisticState((prev) => ({
          sid: sessionId,
          rows: (prev.sid === sessionId ? prev.rows : []).map((o) => (o.id === id ? { ...o, failed: true } : o)),
        }));
      }
    });
  };

  const handleMutated = () => {
    if (sessionId) void fetchSessionDetail(sessionId).catch(() => {});
    botsRes.refresh();
    setRailRefreshNonce((n) => n + 1);
    onMutated();
  };

  const handleTopicCreated = (info: { botId: string; subject: string; commandId: string; hostOffline: boolean }) => {
    setRailRefreshNonce((n) => n + 1);
    onMutated();
    if (!info.hostOffline) {
      setPendingTopic({ botId: info.botId, subject: info.subject, startedAt: Date.now() });
    }
  };

  const handleSelectItemNumber = (num: number) => {
    setFocusedItem({ sid: sessionId, num });
    if (typeof window !== "undefined" && window.innerWidth < 1024) {
      setMobileContextOpen(true);
    }
  };

  const handleOptimisticSend = (id: string, text: string) => {
    setOptimisticState((prev) => ({
      sid: sessionId,
      rows: [...(prev.sid === sessionId ? prev.rows : []), { id, text }],
    }));
  };

  const handleOptimisticFail = (id: string) => {
    setOptimisticState((prev) => ({
      sid: sessionId,
      rows: (prev.sid === sessionId ? prev.rows : []).map((o) => (o.id === id ? { ...o, failed: true } : o)),
    }));
  };

  if (!botsRes.data && botsRes.loading) return <LoadingRow label="正在加载专职 Bot 与会话…" />;
  if (!botsRes.data && botsRes.error) return <ErrorRow error={botsRes.error} onRetry={botsRes.refresh} />;

  // 尚无已接入节点 / Bot 时的友好引导（指向设置页节点接入配置）
  if (bots.length === 0 && !sessionId) {
    return (
      <div
        className="flex flex-col items-center justify-center rounded-[10px] border border-dashed border-line-strong px-6 py-16 text-center"
        data-orca-chat-no-bots
      >
        <div className="flex size-10 items-center justify-center rounded-[10px] border border-line bg-panel-soft text-ink-3">
          <Bot className="size-5" strokeWidth={1.6} />
        </div>
        <h3 className="mt-3 text-[15px] font-semibold text-ink">尚未接入 Orca 节点或专职 Bot</h3>
        <p className="mt-1 max-w-sm text-[13px] text-ink-3">
          请先在「设置 → 应用管理 → Orca 研发协同」中完成节点接入配置，同步后即可在此与专职 Bot 会话并分发 OA 任务。
        </p>
        <Link
          href="/settings/apps"
          className="oa-btn-obsidian mt-4 inline-flex h-8 items-center gap-1.5 rounded-[7px] px-3.5 text-[13px] font-medium text-white"
        >
          前往设置页接入节点
          <ArrowRight className="size-3.5" />
        </Link>
      </div>
    );
  }

  const activeBotId = nav.bot ?? detail?.botId ?? bots[0]?.id;
  const showItemDrawerFallback = Boolean(nav.bot && nav.item && !sessionId);

  return (
    <div data-orca-chat-workspace>
      {/* 桌面端三栏布局（单层纯白主画布 + 1px 细线分隔） */}
      <div className="hidden h-[calc(100dvh-236px)] min-h-[500px] max-h-[820px] overflow-hidden rounded-[10px] border border-line bg-canvas lg:grid lg:grid-cols-[264px_minmax(0,1fr)_292px] lg:divide-x lg:divide-line">
        <ChatRail
          bots={bots}
          selectedBotId={activeBotId}
          selectedSessionId={sessionId ?? undefined}
          projects={options.projects}
          refreshNonce={railRefreshNonce}
          onSelectSession={(bid, sid) => go({ tab: "bots", ...(bid ? { bot: bid } : {}), session: sid })}
          onTopicCreated={handleTopicCreated}
          onMutated={handleMutated}
        />

        <ChatStream
          sessionId={sessionId}
          detail={detail}
          loading={loadingSession}
          error={sessionError}
          bots={bots}
          projects={options.projects}
          optimistic={optimistic}
          loadingMore={loadingMore}
          onBackMobile={() => go({ tab: "bots", ...(activeBotId ? { bot: activeBotId } : {}) })}
          onOpenContextMobile={() => setMobileContextOpen(true)}
          onSelectItemNumber={handleSelectItemNumber}
          onOptimisticSend={handleOptimisticSend}
          onOptimisticFail={handleOptimisticFail}
          onRetryOptimistic={handleRetryOptimistic}
          onLoadMore={() => void handleLoadMore()}
          onRetryFetch={() => {
            if (sessionId) void fetchSessionDetail(sessionId).catch(() => {});
          }}
          onMutated={handleMutated}
          onTopicCreated={handleTopicCreated}
        />

        {detail ? (
          <ChatContextPanel
            detail={detail}
            options={options}
            focusedItemNumber={focusedItemNumber}
            focusedItemUid={nav.item ?? null}
            onMutated={handleMutated}
          />
        ) : (
          <div className="flex items-center justify-center p-6 text-center text-[12px] text-ink-4">
            选择会话后查看事项、关联任务与项目上下文
          </div>
        )}
      </div>

      {/* 移动端自适应单栏：列表 ↔ 全屏会话流；上下文使用抽屉，严守零横向溢出 */}
      <div className="min-w-0 lg:hidden" data-orca-chat-mobile>
        {!sessionId ? (
          <div className="overflow-hidden rounded-[10px] border border-line bg-canvas">
            <ChatRail
              bots={bots}
              selectedBotId={activeBotId}
              selectedSessionId={undefined}
              projects={options.projects}
              refreshNonce={railRefreshNonce}
              onSelectSession={(bid, sid) => go({ tab: "bots", ...(bid ? { bot: bid } : {}), session: sid })}
              onTopicCreated={handleTopicCreated}
              onMutated={handleMutated}
            />
          </div>
        ) : (
          <div className="flex h-[calc(100dvh-268px)] min-h-[440px] flex-col overflow-hidden rounded-[10px] border border-line bg-canvas">
            <ChatStream
              sessionId={sessionId}
              detail={detail}
              loading={loadingSession}
              error={sessionError}
              bots={bots}
              projects={options.projects}
              optimistic={optimistic}
              loadingMore={loadingMore}
              onBackMobile={() => go({ tab: "bots", ...(activeBotId ? { bot: activeBotId } : {}) })}
              onOpenContextMobile={() => setMobileContextOpen(true)}
              onSelectItemNumber={handleSelectItemNumber}
              onOptimisticSend={handleOptimisticSend}
              onOptimisticFail={handleOptimisticFail}
              onRetryOptimistic={handleRetryOptimistic}
              onLoadMore={() => void handleLoadMore()}
              onRetryFetch={() => {
                if (sessionId) void fetchSessionDetail(sessionId).catch(() => {});
              }}
              onMutated={handleMutated}
              onTopicCreated={handleTopicCreated}
            />
          </div>
        )}

        {detail && (
          <OrcaDrawer
            open={mobileContextOpen}
            onClose={() => setMobileContextOpen(false)}
            title="会话上下文"
            width="100vw"
          >
            <div className="-mx-4 -my-4">
              <ChatContextPanel
                detail={detail}
                options={options}
                focusedItemNumber={focusedItemNumber}
                focusedItemUid={nav.item ?? null}
                onMutated={handleMutated}
              />
            </div>
          </OrcaDrawer>
        )}
      </div>

      {/* 从总览点开无 sessionId 的独立事项深链时，以抽屉展示事项详情与拍板卡 */}
      {showItemDrawerFallback && nav.bot && nav.item && (
        <BotItemDrawer
          botId={nav.bot}
          itemUid={nav.item}
          onClose={() => go({ tab: "bots", bot: nav.bot })}
          onMutated={handleMutated}
        />
      )}
    </div>
  );
}
