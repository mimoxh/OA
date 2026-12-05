"use client";

import { useEffect, useSyncExternalStore } from "react";
import { subscribeRealtime } from "@/components/realtime/provider";

/** 页面内操作（批准 / 拒绝 / 撤销）后可派发该事件，让「AI 协作」角标立即重新拉取 */
export const AI_PENDING_EVENT = "oa:ai-pending";

let count = 0;
let users = 0;
let timer: ReturnType<typeof setTimeout> | null = null;
let poll: ReturnType<typeof setInterval> | null = null;
let off: (() => void) | null = null;
const subs = new Set<() => void>();
const emit = () => subs.forEach((l) => l());

async function load() {
  try {
    const r = await fetch("/api/ai/studio/pending", { cache: "no-store" });
    if (!r.ok) return;
    const d = (await r.json()) as { total?: number };
    const next = typeof d.total === "number" ? d.total : 0;
    if (next !== count) {
      count = next;
      emit();
    }
  } catch {}
}

function soon() {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void load();
  }, 250);
}

/** 多个组件（侧边栏、手机工作台入口）共用一份计数：第一个订阅者启动拉取与实时监听，最后一个离开时停止 */
function start() {
  void load();
  // 待拍板卡新建 / 处理（ai.pending）、执行与撤销（ai.changed）、断线重连后都重新拉取；轮询只做兜底
  off = subscribeRealtime((e) => {
    if (e.type === "ai.pending" || e.type === "ai.changed" || e.type === "reconnected") soon();
  });
  poll = setInterval(() => void load(), 60_000);
  window.addEventListener("focus", soon);
  window.addEventListener(AI_PENDING_EVENT, soon);
}

function stop() {
  off?.();
  off = null;
  if (poll) clearInterval(poll);
  poll = null;
  if (timer) clearTimeout(timer);
  timer = null;
  window.removeEventListener("focus", soon);
  window.removeEventListener(AI_PENDING_EVENT, soon);
}

const subscribe = (l: () => void) => {
  subs.add(l);
  return () => subs.delete(l);
};

/** 本人待拍板（单步卡 + 复合计划卡）数量；enabled = false（没有 ai:use）时恒为 0 且不发请求 */
export function useAiPendingCount(enabled: boolean): number {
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

export function refreshAiPendingCount() {
  window.dispatchEvent(new Event(AI_PENDING_EVENT));
}
