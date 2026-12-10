"use client";

import { useEffect, useSyncExternalStore } from "react";
import { subscribeRealtime } from "@/components/realtime/provider";

/** 页面内提交拍板 / 刷新总览后派发，让左侧主导航「Orca 研发」待拍板角标立即同步 */
export const ORCA_PENDING_EVENT = "oa:orca-pending";

let count = 0;
let users = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let poll: ReturnType<typeof setInterval> | null = null;
let off: (() => void) | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((l) => l());

async function load() {
  try {
    const r = await fetch("/api/orca/overview", { cache: "no-store" });
    if (!r.ok) return;
    const d = (await r.json()) as { counts?: { pendingDecisions?: number; attention?: number } };
    const next =
      typeof d.counts?.pendingDecisions === "number"
        ? d.counts.pendingDecisions
        : typeof d.counts?.attention === "number"
          ? d.counts.attention
          : 0;
    if (next !== count) {
      count = next;
      emit();
    }
  } catch {
    // ignore transient network errors
  }
}

function soon() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void load();
  }, 300);
}

function start() {
  void load();
  off = subscribeRealtime((e) => {
    if (e.type === "orca.session.updated" || e.type === "orca.run.updated" || e.type === "reconnected") {
      soon();
    }
  });
  poll = setInterval(() => {
    if (typeof document === "undefined" || document.visibilityState === "visible") {
      void load();
    }
  }, 60_000);
  window.addEventListener("focus", soon);
  window.addEventListener(ORCA_PENDING_EVENT, soon);
}

function stop() {
  off?.();
  off = null;
  if (poll) clearInterval(poll);
  poll = null;
  if (timer) clearTimeout(timer);
  timer = null;
  window.removeEventListener("focus", soon);
  window.removeEventListener(ORCA_PENDING_EVENT, soon);
}

const subscribe = (l: () => void) => {
  subs.add(l);
  return () => subs.delete(l);
};

/** 当前用户在 Orca 中待拍板/待处理数量；enabled=false 时恒为 0 且不发请求 */
export function useOrcaPendingCount(enabled: boolean): number {
  const n = useSyncExternalStore(subscribe, () => count, () => 0);
  useEffect(() => {
    if (!enabled) return;
    if (users++ === 0) start();
    return () => {
      if (--users === 0) stop();
    };
  }, [enabled]);
  return enabled ? n : 0;
}

export function refreshOrcaPendingCount() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(ORCA_PENDING_EVENT));
  }
}
