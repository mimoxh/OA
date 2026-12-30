"use client";

/** 可折叠「本任务 Orca 审计与事件时间线」。 */
import { ChevronDown, ChevronRight, History } from "lucide-react";
import { fmtShort } from "./cockpit-context";
import type { CockpitCtx } from "./cockpit-context";

export function EventsTimeline({ ctx }: { ctx: CockpitCtx }) {
  const { runData, eventsOpen, setEventsOpen } = ctx;
  return (
    <>
        <div className="px-4 py-2.5" data-orca-events-timeline>
          <button
            type="button"
            onClick={() => setEventsOpen((v) => !v)}
            className="flex w-full items-center justify-between text-[12px] font-medium text-ink-3 hover:text-ink"
          >
            <span className="inline-flex items-center gap-1.5">
              {eventsOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
              <History className="size-3.5" />
              本任务 Orca 审计与事件时间线（<span className="font-mono tabular-nums">{runData.events.length}</span>）
            </span>
          </button>
          {eventsOpen && (
            <div className="mt-2.5 space-y-2 border-t border-line pt-2.5">
              {runData.events.map((ev) => (
                <div key={ev.id} className="flex items-start justify-between gap-2 text-[12px]">
                  <div className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
                    <div className="font-medium text-ink-2">{ev.title}</div>
                    {ev.actorUserName && <span className="text-[11px] text-ink-4">操作人：{ev.actorUserName}</span>}
                  </div>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4" suppressHydrationWarning>{fmtShort(ev.createdAt)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
    </>
  );
}
