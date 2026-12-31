"use client";

/** 打开着的运行：收到「运行已更新」就重新读取；连不上实时服务时靠轮询兜底 */
import { useCallback, useEffect, useRef, useState } from "react";
import { loadWorkflowRunAction } from "@/app/(app)/studio/workflows/actions";
import { subscribeRealtime } from "@/components/realtime/provider";
import { isWorkflowRunEvent } from "@/lib/realtime/events";
import type { RunDetail } from "@/lib/workflow/definitions-shared";

const POLL_MS = 4_000;

export const isRunActive = (run: Pick<RunDetail, "status">) => run.status === "QUEUED" || run.status === "RUNNING" || run.status === "WAITING";

type Loaded = { id: string; run: RunDetail | null; error: string | null };

export function useWorkflowRun(runId: string | null, initial: RunDetail | null = null) {
  const [loaded, setLoaded] = useState<Loaded | null>(initial && { id: initial.id, run: initial, error: null });
  const loading = useRef<{ id: string; again: boolean } | null>(null);

  const refresh = useCallback(async () => {
    if (!runId) return;
    // 读取期间又有变化时，读完再读一次
    if (loading.current?.id === runId) return void (loading.current.again = true);
    const mine = { id: runId, again: false };
    loading.current = mine;
    do {
      mine.again = false;
      const r = await loadWorkflowRunAction(runId).catch(() => null);
      if (loading.current !== mine) return;
      // 网络错误时保留已有内容，等下一次
      if (r) setLoaded((now) => (r.ok ? { id: runId, run: r.data, error: null } : { id: runId, run: r.code ? null : now?.id === runId ? now.run : null, error: r.error }));
    } while (mine.again);
    loading.current = null;
  }, [runId]);

  const current = loaded?.id === runId ? loaded : null;
  const run = current?.run ?? null;
  const known = !!current;
  useEffect(() => {
    if (!runId) return;
    if (!known) queueMicrotask(() => void refresh());
    return subscribeRealtime((e) => {
      if (isWorkflowRunEvent(e) && e.runId === runId) void refresh();
    });
  }, [runId, known, refresh]);

  const polling = !!runId && (run ? isRunActive(run) && !run.paused : !current?.error);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void refresh(), POLL_MS);
    return () => clearInterval(timer);
  }, [polling, refresh]);

  return { run, error: current?.error ?? null, refresh };
}
