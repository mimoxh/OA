"use client";

import { useSyncExternalStore } from "react";
import { Dot } from "@/components/ui/badge";
import { FilterPillLabel, filterPillClass } from "@/components/ui/common";
import type { CalendarSource } from "@/lib/calendar/shared";
import { cn } from "@/lib/utils";

// 隐藏了哪些来源。翻页会重建整个日历组件，所以放在组件外，本次打开页面期间有效
let hidden: ReadonlySet<string> = new Set();
const EMPTY: ReadonlySet<string> = hidden;
const listeners = new Set<() => void>();
const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => void listeners.delete(fn);
};
function toggle(id: string) {
  const next = new Set(hidden);
  if (!next.delete(id)) next.add(id);
  hidden = next;
  for (const fn of listeners) fn();
}
export const useHiddenSources = () => useSyncExternalStore(subscribe, () => hidden, () => EMPTY);

export function SourceFilter({ sources, counts, hidden: off, className }: { sources: CalendarSource[]; counts: Record<string, number>; hidden: ReadonlySet<string>; className?: string }) {
  if (sources.length < 2) return null;
  return (
    <div role="group" aria-label="日程来源" className={cn("flex flex-wrap items-center gap-1", className)} data-calendar-sources>
      {sources.map((s) => {
        const on = !off.has(s.id);
        return (
          <button key={s.id} type="button" aria-pressed={on} onClick={() => toggle(s.id)} className={cn(filterPillClass(on), "min-w-0 max-w-full", !on && "opacity-60")}>
            <Dot color={s.color} />
            <FilterPillLabel label={<span className="block truncate">{s.label}</span>} count={counts[s.id] ?? 0} active={on} />
          </button>
        );
      })}
    </div>
  );
}
