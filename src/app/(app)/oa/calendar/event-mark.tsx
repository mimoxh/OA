import { CircleAlert, RefreshCw } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { CalEvent } from "./event-dialog";

/** 日程条上的来源与写回标记；普通 OA 日程不显示 */
export function EventMark({ event: e, className }: { event: Pick<CalEvent, "source" | "writeback">; className?: string }) {
  if (e.source.kind === "OA" && !e.writeback) return null;
  const Icon = e.writeback === "failed" ? CircleAlert : RefreshCw;
  const state = e.writeback === "failed" ? "写回失败" : e.writeback ? "待写回" : "";
  return (
    <span className={cn("inline-flex shrink-0 items-center gap-1 text-[11px] font-normal text-ink-3", className)} title={[e.source.label, state].filter(Boolean).join(" · ")} data-event-mark={e.source.kind}>
      {e.writeback && <Icon className={cn("size-3", e.writeback === "failed" && "text-danger")} aria-label={state} />}
      {e.source.kind !== "OA" && (
        <>
          <Dot color={e.source.color} />
          {e.source.short}
        </>
      )}
    </span>
  );
}
