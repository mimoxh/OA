"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { dailyReportCollapsedCookie, readDailyReportCollapsed, showLegacyTodos } from "@/lib/ai/daily-report-prefs";

const listeners = new Set<() => void>();
function subscribe(cb: () => void) {
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
const read = () => readDailyReportCollapsed(document.cookie);

/** `initial` 是服务端从同一个 Cookie 读到的值，水合时两边一致，首屏不闪 */
export function useDailyReportCollapsed(initial: boolean) {
  return useSyncExternalStore(subscribe, read, () => initial);
}

export function setDailyReportCollapsed(collapsed: boolean) {
  document.cookie = dailyReportCollapsedCookie(collapsed);
  listeners.forEach((l) => l());
}

/** 包住工作台原有的「待办」区：日报展开时不渲染，收起时显示 */
export function LegacyTodos({ initialCollapsed, children }: { initialCollapsed: boolean; children: ReactNode }) {
  const collapsed = useDailyReportCollapsed(initialCollapsed);
  return showLegacyTodos({ hasDailyReport: true, collapsed }) ? children : null;
}
