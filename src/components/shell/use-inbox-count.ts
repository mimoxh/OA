"use client";

import { useSyncExternalStore } from "react";
import { subscribeRealtime } from "@/components/realtime/provider";

/** 通知或待办有变化时派发，收件箱角标随即重新读取 */
export const INBOX_CHANGED_EVENT = "notifications:changed";

let count = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let poll: ReturnType<typeof setInterval> | null = null;
let off: (() => void) | null = null;
const listeners = new Set<() => void>();

async function load() {
  try {
    const r = await fetch("/api/inbox/summary", { cache: "no-store" });
    if (!r.ok) return;
    const { total } = (await r.json()) as { total?: number };
    if (typeof total !== "number" || total === count) return;
    count = total;
    listeners.forEach((l) => l());
  } catch {}
}

function soon() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void load();
  }, 250);
}

/** 侧栏、手机标签栏等处共用一份计数：第一个订阅者开始读取与监听，最后一个离开时停止 */
function start() {
  void load();
  off = subscribeRealtime((e) => {
    if (e.type === "ai.pending" || e.type === "ai.changed" || e.type === "reconnected") soon();
  });
  // 实时事件已覆盖主要场景，轮询只做兜底
  poll = setInterval(() => void load(), 60_000);
  window.addEventListener("focus", soon);
  window.addEventListener(INBOX_CHANGED_EVENT, soon);
}

function stop() {
  off?.();
  off = null;
  if (poll) clearInterval(poll);
  poll = null;
  if (timer) clearTimeout(timer);
  timer = null;
  window.removeEventListener("focus", soon);
  window.removeEventListener(INBOX_CHANGED_EVENT, soon);
}

function subscribe(listener: () => void) {
  if (listeners.size === 0) start();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) stop();
  };
}

/** 收件箱角标：待我处理的件数加其他未读通知，同一件事只计一次，见 lib/inbox/pending 的 countInbox */
export function useInboxCount(): number {
  return useSyncExternalStore(subscribe, () => count, () => 0);
}

export function refreshInboxCount() {
  window.dispatchEvent(new Event(INBOX_CHANGED_EVENT));
}
