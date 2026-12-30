"use client";

/** BOT_LED 模式面板：Bot 工作项状态 + 工人列表 + 统一拍板决策卡（DecisionCard）。 */
import { useState } from "react";
import { Bot, Users } from "lucide-react";
import { replyTaskBotItemAction } from "@/app/(app)/orca/actions";
import { DecisionCard, type DecisionSubmitResult } from "@/components/orca/decision-card";
import { normalizeDecision, type DecisionSet } from "@/lib/orca/v3/decision";
import { ITEM_BUCKET_META, fmtDuration, workerStateMeta } from "@/lib/orca/v3/ui-shared";
import { Badge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import { fmtShort, type CockpitCtx } from "./cockpit-context";

export function BotLedPanel({ ctx }: { ctx: CockpitCtx }) {
  const { runData, taskId, execAction, reloadRun, refresh } = ctx;
  const botLed = runData.botLed;
  const [nowIso] = useState(() => new Date().toISOString());
  if (!botLed) return null;
  const item = botLed.item;
  const needsYou = item?.statusKey === "needs_you";

  const decision: DecisionSet | null = item
    ? (item.decision ?? normalizeDecision(item.questions) ?? { eventId: null, context: "", questions: [] })
    : null;

  const handleSubmit = async (payload: { picks: Record<string, string[]>; note: string }): Promise<DecisionSubmitResult> => {
    if (!item) return { ok: false, error: "工作项不存在" };
    const r = await execAction(
      () =>
        replyTaskBotItemAction(taskId, {
          botId: botLed.bot.id || undefined,
          itemUid: item.uid,
          version: item.version,
          eventId: decision?.eventId ?? null,
          picks: payload.picks,
          note: payload.note || undefined,
        }),
      {
        refresh: false,
        onSuccess: () => {
          void reloadRun();
          refresh();
        },
      },
    );
    if (r.ok) {
      const d = r.data as { hostOffline?: boolean } | undefined;
      return { ok: true, hostOffline: d?.hostOffline === true };
    }
    return { ok: false, code: r.code, error: r.error };
  };

  return (
    <div className="space-y-3 px-4 py-3.5" data-orca-botled-item>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[12.5px] font-semibold text-ink">
          <Bot className="size-3.5 shrink-0 text-ink-3" />
          <span>Bot 主导工作项</span>
          {item && (
            <>
              {item.number != null && <span className="font-mono text-[11.5px] tabular-nums text-ink-3">#{item.number}</span>}
              <span className="min-w-0 break-all font-normal text-ink-2 [overflow-wrap:anywhere]">{item.title}</span>
              <Badge color={ITEM_BUCKET_META[item.statusKey]?.color ?? "gray"}>{ITEM_BUCKET_META[item.statusKey]?.label ?? item.status}</Badge>
            </>
          )}
        </div>
        <span className="text-[11.5px] text-ink-4">由 @{botLed.bot.name} 编排</span>
      </div>

      {/* 工人列表 */}
      {botLed.workers.length > 0 && (
        <div className="divide-y divide-line overflow-hidden rounded-[8px] border border-line" data-orca-botled-workers>
          {botLed.workers.map((w) => {
            const meta = workerStateMeta(w.state);
            const dotClass = { green: "bg-[var(--dot-teal)]", orange: "bg-[var(--dot-amber)]", red: "bg-[var(--dot-red)]", blue: "bg-[var(--dot-blue)]", purple: "bg-[var(--dot-violet)]", yellow: "bg-[var(--dot-amber)]", gray: "bg-[var(--dot-gray)]" }[meta.color] ?? "bg-[var(--dot-gray)]";
            const dur = w.startedAt ? fmtDuration(Math.max(0, new Date(w.settledAt ?? nowIso).getTime() - new Date(w.startedAt).getTime())) : null;
            return (
              <div key={w.dispatchId} className="flex min-w-0 items-center gap-2 px-3 py-1.5 text-[12.5px]">
                <span className={cn("inline-block size-[7px] shrink-0 rounded-full", dotClass)} />
                <Users className="size-3 shrink-0 text-ink-4" />
                <span className="min-w-0 flex-1 truncate text-ink-2">{w.title ?? w.dispatchId.slice(0, 8)}</span>
                {w.agent && <span className="shrink-0 font-mono text-[11px] text-ink-4">{w.agent}</span>}
                {w.executorInstanceName && (
                  <span className="shrink-0 text-[11px] text-ink-4">
                    {w.crossMachine ? "跨机 · " : ""}
                    {w.executorInstanceName}
                  </span>
                )}
                <span className="shrink-0 text-[11.5px] text-ink-3">{meta.label}</span>
                {dur && <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4">{dur}</span>}
                {w.settledAt && <span className="hidden shrink-0 font-mono text-[10.5px] tabular-nums text-ink-4 sm:inline" suppressHydrationWarning>{fmtShort(w.settledAt)}</span>}
              </div>
            );
          })}
        </div>
      )}

      {/* 座舱内统一拍板决策卡 */}
      {needsYou && item && decision && (
        <div className="border-t border-line pt-3" data-orca-decision-card>
          <DecisionCard
            decision={decision}
            canAnswer={runData.canApproveOrMerge}
            lockedReason="仅项目管理员或任务创建人可操作"
            replyState={item.replyState ?? null}
            onSubmit={handleSubmit}
            onRefresh={() => {
              void reloadRun();
              refresh();
            }}
          />
        </div>
      )}
    </div>
  );
}
