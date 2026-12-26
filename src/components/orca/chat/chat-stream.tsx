"use client";

/**
 * 三栏 Bot 会话中栏（会话流 + 事项状态条 + 内嵌 compact 拍板卡 + 输入舱）。
 */
import { useMemo, useState } from "react";
import { ArrowLeft, ChevronDown, ChevronUp, Loader2, Lock, PanelRight } from "lucide-react";
import { replyOrcaBotItemAction } from "@/app/(app)/orca/actions";
import { SESSION_STATE_META, type SessionDetailDTO } from "@/lib/orca/types";
import { isHardClosedChatState } from "@/lib/orca/v3/chat-state";
import type { BotRow } from "@/lib/orca/v3/dto";
import { ITEM_BUCKET_META } from "@/lib/orca/v3/ui-shared";
import { DecisionCard, type DecisionSubmitResult } from "@/components/orca/decision-card";
import { refreshOrcaPendingCount } from "@/components/orca/orca-pending-count";
import { SessionStreamEntries } from "@/components/orca/session-reader";
import { StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAction } from "@/components/ui/use-action";
import { ErrorRow, Mono, StateDot } from "@/components/orca/workbench/parts";
import { cn } from "@/lib/utils";
import { ChatComposer } from "./chat-composer";

export function ChatStream({
  sessionId,
  detail,
  loading,
  error,
  bots,
  projects,
  optimistic,
  loadingMore,
  onBackMobile,
  onOpenContextMobile,
  onSelectItemNumber,
  onOptimisticSend,
  onOptimisticFail,
  onRetryOptimistic,
  onLoadMore,
  onRetryFetch,
  onMutated,
  onTopicCreated,
  onWriteFailure,
}: {
  sessionId: string | null;
  detail: SessionDetailDTO | null;
  loading: boolean;
  error: string | null;
  bots: BotRow[];
  projects: { id: string; code: string; name: string }[];
  optimistic: { id: string; text: string; failed?: boolean }[];
  loadingMore: boolean;
  onBackMobile: () => void;
  onOpenContextMobile: () => void;
  onSelectItemNumber: (num: number) => void;
  onOptimisticSend: (tempId: string, text: string) => void;
  onOptimisticFail: (tempId: string) => void;
  onRetryOptimistic: (id: string) => void;
  onLoadMore: () => void;
  onRetryFetch: () => void;
  onMutated: () => void;
  onTopicCreated: (info: { botId: string; subject: string; commandId: string; hostOffline: boolean }) => void;
  onWriteFailure?: () => void;
}) {
  const { run } = useAction();
  const [activeDecisionUid, setActiveDecisionUid] = useState<string | null>(null);
  const [decisionCollapsed, setDecisionCollapsed] = useState(false);

  const items = useMemo(() => detail?.items ?? [], [detail?.items]);
  const openItems = useMemo(
    () => items.filter((it) => it.statusKey !== "done" && it.statusKey !== "canceled"),
    [items],
  );
  const pendingItems = useMemo(
    () => items.filter((it) => it.statusKey === "needs_you"),
    [items],
  );

  const activePendingItem = useMemo(() => {
    if (pendingItems.length === 0) return null;
    if (activeDecisionUid) {
      const hit = pendingItems.find((it) => it.uid === activeDecisionUid);
      if (hit) return hit;
    }
    return pendingItems[0];
  }, [pendingItems, activeDecisionUid]);

  if (!sessionId) {
    return (
      <div className="flex h-full min-h-[420px] flex-col items-center justify-center px-6 py-12 text-center" data-orca-chat-empty>
        <div className="text-[14.5px] font-medium text-ink-2">选择左侧 Bot 会话开始对话</div>
        <p className="mt-1 max-w-xs text-[12.5px] text-ink-3">
          支持在会话中直接拍板、通过 # 选择关联 OA 任务，以及查看关联事项与 PR。
        </p>
      </div>
    );
  }

  if (loading && !detail) {
    return (
      <div className="flex h-full min-h-[420px] items-center justify-center gap-2 text-[13px] text-ink-3">
        <Loader2 className="size-4 animate-spin" />
        正在加载会话内容…
      </div>
    );
  }

  if (error && !detail) {
    return (
      <div className="p-4">
        <div className="mb-2 lg:hidden">
          <Button size="xs" variant="ghost" onClick={onBackMobile}>
            <ArrowLeft className="size-3.5" />
            返回列表
          </Button>
        </div>
        <ErrorRow error={error} onRetry={onRetryFetch} />
      </div>
    );
  }

  if (!detail) return null;

  const handleDecisionSubmit = async (payload: {
    picks: Record<string, string[]>;
    note: string;
  }): Promise<DecisionSubmitResult> => {
    if (!activePendingItem || !detail.botId) return { ok: false, error: "缺少 Bot 或事项信息" };
    const r = await run(
      () =>
        replyOrcaBotItemAction({
          botId: detail.botId!,
          itemUid: activePendingItem.uid,
          ...(activePendingItem.number != null ? { itemNumber: activePendingItem.number } : {}),
          version: activePendingItem.version,
          eventId: activePendingItem.decision?.eventId ?? null,
          picks: payload.picks,
          note: payload.note || undefined,
        }),
      { refresh: false },
    );
    if (r.ok) {
      const d = r.data as { hostOffline?: boolean } | undefined;
      refreshOrcaPendingCount();
      onMutated();
      return { ok: true, hostOffline: d?.hostOffline === true };
    }
    if (r.code === "not_found" || r.code === "forbidden") onWriteFailure?.();
    return { ok: false, code: r.code, error: r.error };
  };

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col bg-canvas" data-orca-chat-stream>
      {/* 顶栏 */}
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-line px-3.5 py-2.5">
        <div className="flex min-w-0 flex-1 items-center gap-2">
          <Button size="xs" variant="ghost" onClick={onBackMobile} className="lg:hidden" data-orca-chat-mobile-back>
            <ArrowLeft className="size-3.5" />
            会话
          </Button>
          <h3 className="min-w-0 flex-1 truncate text-[14.5px] font-semibold tracking-[-0.01em] text-ink" title={detail.title}>
            {detail.title}
          </h3>
        </div>
        <div className="flex shrink-0 items-center gap-2 text-[12px] text-ink-3">
          {detail.botName && <span className="hidden sm:inline">{detail.botName}</span>}
          <StatusBadge map={SESSION_STATE_META} value={detail.state} />
          <Button
            size="xs"
            variant="default"
            onClick={onOpenContextMobile}
            className="lg:hidden"
            data-orca-chat-mobile-context-btn
          >
            <PanelRight className="size-3.5" />
            上下文
          </Button>
        </div>
      </div>

      {/* 已归档关闭话题顶部只读提示条 */}
      {isHardClosedChatState(detail.state) && (
        <div
          className="flex shrink-0 items-center gap-1.5 border-b border-line bg-panel-soft/60 px-3.5 py-1.5 text-[12px] text-ink-3"
          data-orca-chat-closed-banner
        >
          <Lock className="size-3.5 shrink-0 text-ink-4" />
          <span className="min-w-0 flex-1 truncate">该话题已在 Orca 中归档关闭，无法继续发送消息，当前仅支持只读浏览历史记录。</span>
        </div>
      )}

      {/* 事项状态条（单行紧凑提示，点击在右栏定位展开） */}
      {openItems.length > 0 && (
        <div
          className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-line bg-panel-soft/50 px-3.5 py-1.5 text-[12px]"
          data-orca-chat-item-strip
        >
          {openItems.slice(0, 6).map((it) => {
            const meta = ITEM_BUCKET_META[it.statusKey] ?? { label: it.status, color: "gray" as const };
            return (
              <button
                key={it.uid}
                type="button"
                onClick={() => {
                  if (it.number != null) onSelectItemNumber(it.number);
                }}
                className="oa-row-hover inline-flex shrink-0 items-center gap-1.5 rounded-[5px] border border-line bg-canvas px-2 py-0.5 text-[11.5px] text-ink-2 hover:border-line-strong hover:text-ink"
              >
                <StateDot color={meta.color} />
                {it.number != null && <Mono className="text-ink-3">#{it.number}</Mono>}
                <span className="max-w-[160px] truncate">{it.title}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* 对话流正文 */}
      <div className="min-h-0 flex-1 overflow-y-auto px-3.5 py-3 sm:px-4 lg:min-h-[150px] lg:py-3.5">
        <SessionStreamEntries
          detail={detail}
          optimistic={optimistic}
          onRetryOptimistic={onRetryOptimistic}
          onSelectItemNumber={onSelectItemNumber}
          onLoadMore={onLoadMore}
          loadingMore={loadingMore}
        />
      </div>

      {/* 输入框上方固定内嵌待拍板 DecisionCard（compact；多事项可切换，支持折叠以让出对话视野） */}
      {activePendingItem && (
        <div
          className={cn(
            "shrink-0 border-t border-line bg-panel-soft/60 px-3.5",
            decisionCollapsed ? "py-2" : "max-h-[min(32dvh,188px)] overflow-y-auto py-2 lg:max-h-[36%] lg:py-2.5",
          )}
          data-orca-chat-pinned-decision
        >
          <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <StateDot color="orange" />
              <span className="text-[11.5px] font-medium text-ink-2">
                待拍板{pendingItems.length > 1 ? `（${pendingItems.length}）` : ""}
              </span>
              {pendingItems.length > 1 ? (
                pendingItems.map((it) => {
                  const active = it.uid === activePendingItem.uid;
                  return (
                    <button
                      key={it.uid}
                      type="button"
                      onClick={() => {
                        setActiveDecisionUid(it.uid);
                        setDecisionCollapsed(false);
                      }}
                      className={cn(
                        "rounded-[5px] border px-2 py-0.5 font-mono text-[11px] tabular-nums transition-colors duration-instant",
                        active ? "border-brand bg-brand text-white" : "border-line bg-canvas text-ink-2 hover:text-ink",
                      )}
                    >
                      #{it.number ?? it.uid.slice(0, 6)}
                    </button>
                  );
                })
              ) : (
                <span className="truncate text-[11.5px] text-ink-3">
                  {activePendingItem.number != null && <Mono className="mr-1">#{activePendingItem.number}</Mono>}
                  {activePendingItem.title}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => setDecisionCollapsed((v) => !v)}
              className="oa-row-hover inline-flex shrink-0 items-center gap-1 rounded-[5px] px-1.5 py-0.5 text-[11.5px] text-ink-3 hover:text-ink"
              data-orca-chat-decision-toggle
            >
              {decisionCollapsed ? (
                <>
                  <ChevronUp className="size-3.5" />
                  展开拍板卡
                </>
              ) : (
                <>
                  <ChevronDown className="size-3.5" />
                  收起
                </>
              )}
            </button>
          </div>

          {!decisionCollapsed && (
            <DecisionCard
              decision={activePendingItem.decision ?? { eventId: null, context: activePendingItem.waitNote ?? "", questions: [] }}
              title={activePendingItem.title}
              density="compact"
              canAnswer={detail.canReply === true && detail.state !== "closed"}
              replyState={activePendingItem.replyState ?? null}
              onSubmit={handleDecisionSubmit}
              onRefresh={onMutated}
              meta={
                <>
                  {detail.botName && <span className="text-ink-2">{detail.botName}</span>}
                  {activePendingItem.number != null && (
                    <Mono className="text-[11.5px] text-ink-3">#{activePendingItem.number}</Mono>
                  )}
                </>
              }
            />
          )}
        </div>
      )}

      {/* 底部输入舱 */}
      <ChatComposer
        detail={detail}
        bots={bots}
        projects={projects}
        onOptimisticSend={onOptimisticSend}
        onOptimisticFail={onOptimisticFail}
        onSent={onMutated}
        onTopicCreated={onTopicCreated}
        onWriteFailure={onWriteFailure}
      />
    </div>
  );
}
