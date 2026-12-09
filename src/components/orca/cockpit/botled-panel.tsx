"use client";

/** BOT_LED 模式面板：Bot 工作项状态 + 工人列表 + 座舱内拍板决策卡（needs_you）。 */
import { useState } from "react";
import { Bot, Check, Lock, Users } from "lucide-react";
import { replyTaskBotItemAction } from "@/app/(app)/orca/actions";
import { ITEM_BUCKET_META, fmtDuration, workerStateMeta } from "@/lib/orca/v3/ui-shared";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { fmtShort, type CockpitCtx } from "./cockpit-context";

export function BotLedPanel({ ctx }: { ctx: CockpitCtx }) {
  const { runData, taskId, pending, execAction, reloadRun, refresh } = ctx;
  const botLed = runData.botLed;
  const [answer, setAnswer] = useState("");
  const [versionConflict, setVersionConflict] = useState(false);
  const [nowIso] = useState(() => new Date().toISOString());
  if (!botLed) return null;
  const item = botLed.item;
  const needsYou = item?.statusKey === "needs_you";
  const locked = !runData.canApproveOrMerge;

  const reply = (payload: { answer?: string; optionLabel?: string }) => {
    if (!item) return;
    setVersionConflict(false);
    void execAction(
      async () => {
        const res = await replyTaskBotItemAction(taskId, { ...payload, version: item.version });
        if (!res.ok && res.code === "version_conflict") setVersionConflict(true);
        return res;
      },
      {
        success: "已回复 Bot 工作项",
        onSuccess: () => {
          setAnswer("");
          void reloadRun();
          refresh();
        },
      },
    );
  };

  const sortedQuestions = (item?.questions ?? []).map((q) => ({
    ...q,
    options: [...q.options].sort((a, b) => Number(b.recommended) - Number(a.recommended)),
  }));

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
                {w.settledAt && <span className="hidden shrink-0 font-mono text-[10.5px] tabular-nums text-ink-4 sm:inline">{fmtShort(w.settledAt)}</span>}
              </div>
            );
          })}
        </div>
      )}

      {/* 座舱内拍板决策卡 */}
      {needsYou && item && (
        <div className="space-y-3 rounded-[9px] border border-line-strong bg-panel-soft/70 p-3.5" data-orca-decision-card>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
              <span className="inline-block size-[7px] rounded-full bg-[var(--dot-amber)]" />
              <span>Bot 等待你拍板</span>
            </div>
            {locked && (
              <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-3" data-orca-readonly-lock>
                <Lock className="size-3" />
                仅项目管理员或任务创建人可操作
              </span>
            )}
          </div>

          {sortedQuestions.map((q, qi) => (
            <div key={q.id ?? qi} className="rounded-[8px] border border-line bg-canvas p-3">
              {q.text && <div className="text-[13px] font-medium text-ink">{q.text}</div>}
              {q.options.length > 0 && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {q.options.map((opt) => (
                    <button
                      key={opt.label}
                      type="button"
                      disabled={locked || pending}
                      onClick={() => reply({ optionLabel: opt.label })}
                      data-orca-decision-option={opt.label}
                      className={cn(
                        "oa-row-hover inline-flex items-center gap-1.5 rounded-[7px] border border-line bg-panel-soft px-2.5 py-1.5 text-left text-[12.5px] text-ink-2 transition-colors duration-[70ms] hover:border-line-strong hover:text-ink",
                        locked && "cursor-not-allowed opacity-70",
                      )}
                    >
                      <span>{opt.label}</span>
                      {opt.recommended && <span className="rounded bg-canvas px-1 text-[10.5px] text-ink-3">推荐</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
          ))}

          {!locked && (
            <div className="flex flex-wrap items-center gap-2">
              <Input
                value={answer}
                onChange={(e) => setAnswer(e.target.value)}
                placeholder="直接输入你的答复（可选，或点击上方选项）…"
                className="h-8 min-w-0 flex-1 text-[12.5px]"
                data-orca-decision-answer
              />
              <Button
                size="xs"
                variant="primary"
                loading={pending}
                disabled={!answer.trim()}
                onClick={() => reply({ answer: answer.trim() })}
                data-orca-decision-submit
              >
                <Check className="size-3" />
                提交答复
              </Button>
            </div>
          )}
          {versionConflict && (
            <div className="text-[12px] text-[var(--dot-amber)]" data-orca-version-conflict>
              工作项已被其他人更新，请刷新后再拍板。
            </div>
          )}
        </div>
      )}
    </div>
  );
}
