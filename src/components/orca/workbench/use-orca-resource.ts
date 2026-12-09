"use client";

import { useCallback, useEffect, useRef, useState } from "react";

export type OrcaResource<T> = {
  data: T | null;
  error: string | null;
  loading: boolean;
  refresh: () => void;
};

/** 客户端资源轮询 hook：no-store fetch + AbortController；仅页面可见时按间隔刷新；刷新期间保留旧数据防闪烁。 */
export function useOrcaResource<T>(url: string | null, opts: { refreshMs?: number; initialData?: T | null; enabled?: boolean; unwrapKey?: string } = {}): OrcaResource<T> {
  const [data, setData] = useState<T | null>(opts.initialData ?? null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(!opts.initialData);
  const abortRef = useRef<AbortController | null>(null);
  const dataRef = useRef<T | null>(opts.initialData ?? null);
  const [tick, setTick] = useState(0);

  const refresh = useCallback(() => setTick((t) => t + 1), []);

  useEffect(() => {
    if (!url || opts.enabled === false) return;
    let cancelled = false;
    const run = async () => {
      abortRef.current?.abort();
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      if (!dataRef.current) setLoading(true);
      try {
        const res = await fetch(url, { cache: "no-store", signal: ctrl.signal });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as { error?: string } | null;
          throw new Error(body?.error || `HTTP ${res.status}`);
        }
        let json = (await res.json()) as T;
        // 列表路由的包裹形态（{ projects: [...] } 等）在此解包为裸数组，保持路由侧 envelope 契约不变
        if (opts.unwrapKey && json && typeof json === "object" && !Array.isArray(json)) {
          json = ((json as unknown as Record<string, unknown>)[opts.unwrapKey] ?? []) as T;
        }
        if (cancelled) return;
        dataRef.current = json;
        setData(json);
        setError(null);
      } catch (e) {
        if (cancelled || (e instanceof Error && e.name === "AbortError")) return;
        setError(e instanceof Error ? e.message : "加载失败");
      } finally {
        if (!cancelled) setLoading(false);
      }
    };
    void run();
    return () => { cancelled = true; abortRef.current?.abort(); };
  }, [url, tick, opts.enabled, opts.unwrapKey]);

  useEffect(() => {
    if (!url || !opts.refreshMs) return;
    const timer = setInterval(() => {
      if (typeof document !== "undefined" && document.visibilityState === "visible") refresh();
    }, opts.refreshMs);
    return () => clearInterval(timer);
  }, [url, opts.refreshMs, refresh]);

  return { data, error, loading, refresh };
}
