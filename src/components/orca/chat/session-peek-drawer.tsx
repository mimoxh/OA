"use client";

/**
 * 无 Bot 会话（工作台 agent / worker 会话）只读抽屉（v5 Module 5）：
 * /orca?tab=overview&session=<id> 深链落点。复用 ChatStream 渲染会话流；
 * 输入舱沿用其内置规则（关闭/归档只读），普通 worker 会话按现有规则可回复。
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import type { SessionDetailDTO } from "@/lib/orca/types";
import type { BotRow } from "@/lib/orca/v3/dto";
import { OrcaDrawer } from "@/components/orca/workbench/orca-drawer";
import { ErrorRow } from "@/components/orca/workbench/parts";
import type { WorkbenchOptions } from "@/components/orca/workbench/orca-workbench";
import { subscribeRealtime } from "@/components/realtime/provider";
import { sessionEventHitsCurrent } from "@/lib/orca/v3/chat-state";
import { ChatStream } from "./chat-stream";

export function SessionPeekDrawer({
  sessionId,
  options,
  onClose,
}: {
  sessionId: string;
  options: WorkbenchOptions;
  onClose: () => void;
}) {
  const [detail, setDetail] = useState<SessionDetailDTO | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [bots, setBots] = useState<BotRow[]>([]);

  const fetchDetail = useCallback(async () => {
    try {
      const r = await fetch(`/api/orca/sessions/${encodeURIComponent(sessionId)}?limit=100&offset=0`, { cache: "no-store" });
      const d = await r.json().catch(() => null);
      if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setDetail(d as SessionDetailDTO);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : "加载会话失败");
    }
  }, [sessionId]);

  useEffect(() => {
    const ctrl = new AbortController();
    fetch(`/api/orca/sessions/${encodeURIComponent(sessionId)}?limit=100&offset=0`, { cache: "no-store", signal: ctrl.signal })
      .then(async (r) => {
        const d = await r.json().catch(() => null);
        if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
        if (!ctrl.signal.aborted) {
          setDetail(d as SessionDetailDTO);
          setError(null);
        }
      })
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : "加载会话失败");
      });
    fetch("/api/orca/bots", { cache: "no-store", signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.bots) setBots(d.bots as BotRow[]);
      })
      .catch(() => {});
    return () => ctrl.abort();
  }, [sessionId]);

  useEffect(() => {
    return subscribeRealtime((ev) => {
      if (ev.type === "orca.session.updated" && sessionEventHitsCurrent(ev, { sessionId, orcaSessionId: detail?.orcaSessionId ?? null })) {
        void fetchDetail();
      }
    });
  }, [sessionId, fetchDetail, detail?.orcaSessionId]);

  return (
    <OrcaDrawer open onClose={onClose} title="会话" width="min(720px, 100vw)">
      <div className="-mx-4 -my-4 flex h-full min-h-0 flex-col" data-orca-session-peek>
        {!detail && !error && (
          <div className="flex h-full items-center justify-center gap-2 text-[13px] text-ink-3">
            <Loader2 className="size-4 animate-spin" />
            正在加载会话…
          </div>
        )}
        {error && !detail && (
          <div className="p-4">
            <ErrorRow error={error} onRetry={() => void fetchDetail()} />
          </div>
        )}
        {detail && (
          <ChatStream
            sessionId={sessionId}
            detail={detail}
            loading={false}
            error={null}
            bots={bots}
            projects={options.projects}
            optimistic={[]}
            loadingMore={false}
            onBackMobile={onClose}
            onOpenContextMobile={() => {}}
            onSelectItemNumber={() => {}}
            onOptimisticSend={() => {}}
            onOptimisticFail={() => {}}
            onRetryOptimistic={() => {}}
            onLoadMore={() => {}}
            onRetryFetch={() => void fetchDetail()}
            onMutated={() => void fetchDetail()}
            onTopicCreated={() => {}}
          />
        )}
      </div>
    </OrcaDrawer>
  );
}
