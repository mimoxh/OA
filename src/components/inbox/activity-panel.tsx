"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertCircle, ArrowRight, ArrowUpRight, Clock, Copy, History, MessageSquareText, PanelRightOpen, RotateCcw, Zap } from "lucide-react";
import type { ActivityEntry } from "@/lib/ai/studio/center";
import { ACTIVITY_STATUSES, STUDIO_SOURCES } from "@/lib/ai/studio/center-shared";
import { aiActionSourceMeta } from "@/lib/ai/actions/catalog";
import { auditActionLabel } from "@/lib/audit-labels";
import { copyWithToast } from "@/lib/clipboard";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { FilterPills } from "@/components/ui/common";
import { EmptyState } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { refreshInboxCount } from "@/components/shell/use-inbox-count";
import { undoAiActionAction } from "@/app/(app)/messages/ai-actions";
import { cn } from "@/lib/utils";
import { useInboxRefresh } from "./use-inbox-refresh";

const DOT: Record<string, string> = {
  green: "bg-[var(--dot-teal)]",
  gray: "bg-[var(--dot-gray)]",
  red: "bg-[var(--dot-red)]",
  orange: "bg-[var(--dot-amber)]",
  blue: "bg-[var(--dot-blue)]",
};
const RISK_DOT: Record<string, string> = { L1: DOT.green, L2: DOT.blue, L3: DOT.red };
const time = (iso: string) => new Date(iso).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const clock = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const mmss = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function useNow(active: boolean): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    const tick = () => setNow(Date.now());
    const first = setTimeout(tick, 0);
    const t = setInterval(tick, 1000);
    return () => {
      clearTimeout(first);
      clearInterval(t);
    };
  }, [active]);
  return now;
}

function UndoButton({ draftId, until, now, small }: { draftId: string; until: string; now: number | null; small?: boolean }) {
  const { run, pending } = useAction();
  const left = now === null ? null : Math.max(0, Date.parse(until) - now);
  if (left === 0) return <span className="text-[11px] text-ink-3">已超过 10 分钟撤销时限</span>;
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() => void run(() => undoAiActionAction({ draftId }), { success: "已撤销，已恢复执行前的状态", onSuccess: () => refreshInboxCount() })}
      className={cn(
        "oa-btn-keycap inline-flex items-center gap-1 rounded-[7px] font-medium text-ink disabled:opacity-45",
        small ? "h-6 px-2 text-[11px]" : "h-7 px-2.5 text-xs pointer-coarse:h-9",
      )}
      data-activity-undo={draftId}
    >
      <RotateCcw className="size-3.5" />
      撤销
      {left !== null && <span className="font-mono tabular-nums text-ink-3">{mmss(left)}</span>}
    </button>
  );
}

/** 已执行：本人名下已执行 / 已撤销 / 已拒绝 / 失败的 AI 动作与复合计划；撤销窗口内的直接在流水中一键撤销（网关乐观锁校验） */
export function ActivityPanel({ entries }: { entries: ActivityEntry[] }) {
  const studio = useAiStudio();
  const { run, pending } = useAction();
  useInboxRefresh();
  const hasUndo = entries.some((e) => e.undo || e.steps.some((s) => s.undoUntil));
  const now = useNow(hasUndo);
  return (
    <div className="min-w-0 space-y-3 pt-3" data-studio-activity>
      <div className="space-y-2 border-b border-line pb-3">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="w-8 shrink-0 text-xs font-medium text-ink-4">来源</span>
          <FilterPills param="source" options={STUDIO_SOURCES.map((s) => ({ value: s.key, label: s.label }))} />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="w-8 shrink-0 text-xs font-medium text-ink-4">状态</span>
          <FilterPills param="status" options={ACTIVITY_STATUSES.map((s) => ({ value: s.key, label: s.label }))} />
        </div>
      </div>
      {entries.length === 0 ? (
        <EmptyState icon={<History />} title="还没有执行记录" description="AI 助手和工作流替你执行、撤销、拒绝或执行失败的操作都会记录在这里。" />
      ) : (
        <ol className="divide-y divide-line border-b border-line" data-activity-list>
          {entries.map((e) => {
            const src = aiActionSourceMeta(e.source);
            const conv = e.conversation;
            const summaryText = [e.title, e.summary].filter(Boolean).join("\n");
            const canUndo = Boolean(e.undo && (now === null || Date.parse(e.undo.until) > now));
            return (
              <ContextMenuArea
                key={`${e.kind}:${e.id}`}
                asChild
                getItems={() => [
                  {
                    key: "open-studio",
                    label: "在 AI Studio 打开原话题",
                    icon: <PanelRightOpen />,
                    hidden: !(conv && conv.studio && e.agentId && studio?.enabled),
                    onSelect: () => {
                      if (conv && e.agentId && studio?.enabled) studio.openAgent(e.agentId, conv.id);
                    },
                  },
                  {
                    key: "open-chat",
                    label: "跳转原会话消息",
                    icon: <MessageSquareText />,
                    hidden: !(conv && !conv.studio),
                    href: conv ? `/messages/${conv.id}${conv.seq ? `?seq=${conv.seq}` : ""}` : undefined,
                  },
                  {
                    key: "open-target",
                    label: "打开目标业务页",
                    icon: <ArrowUpRight />,
                    hidden: !e.href || e.status === "undone",
                    href: e.href ?? undefined,
                  },
                  { kind: "separator", key: "sep-copy" },
                  {
                    key: "copy-summary",
                    label: "复制摘要",
                    icon: <Copy />,
                    hidden: !summaryText,
                    onSelect: () => void copyWithToast(summaryText, "已复制摘要", { label: "摘要" }),
                  },
                  {
                    key: "copy-error",
                    label: "复制失败原因",
                    icon: <AlertCircle />,
                    hidden: !e.error,
                    onSelect: () => {
                      if (e.error) void copyWithToast(e.error, "已复制失败原因", { label: "失败原因" });
                    },
                  },
                  { kind: "separator", key: "sep-undo" },
                  {
                    key: "undo",
                    label: "一键撤销",
                    icon: <RotateCcw />,
                    disabled: pending,
                    hidden: !canUndo,
                    onSelect: () => {
                      if (!e.undo) return;
                      void run(() => undoAiActionAction({ draftId: e.undo!.draftId }), {
                        success: "已撤销，已恢复执行前的状态",
                        onSuccess: () => refreshInboxCount(),
                      });
                    },
                  },
                ]}
              >
                <li
                  className="oa-row-hover group/act min-w-0 px-2.5 py-3.5"
                  data-activity-entry={e.id}
                  data-activity-kind={e.kind}
                  data-activity-status={e.status}
                >
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="mt-1.5 flex shrink-0 items-center justify-center" aria-hidden>
                      <span className={cn("h-[7px] w-[7px] rounded-full", DOT[e.statusColor] ?? DOT.gray)} />
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-2">
                        <span className="min-w-0 break-words text-[14.5px] font-medium text-ink">{e.title}</span>
                        <span className="inline-flex shrink-0 items-center gap-1 text-[12px] font-medium text-ink-2" data-activity-status-label>
                          {e.statusLabel}
                        </span>
                        {e.risk && (
                          <span className="inline-flex shrink-0 items-center gap-1.5 font-mono text-[11px] font-medium text-ink-2">
                            <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", RISK_DOT[e.risk])} aria-hidden />
                            {e.risk}
                          </span>
                        )}
                        {e.trusted && (
                          <span className="inline-flex shrink-0 items-center gap-1 rounded-[4px] border border-line bg-hover px-1.5 py-px text-[11px] font-medium text-ink-2" data-activity-trusted>
                            <Zap className="size-3 text-[var(--dot-violet)]" />
                            免确认执行
                          </span>
                        )}
                      </div>
                      <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[12px] text-ink-3">
                        <span>{e.actionLabel}</span>
                        {e.domainLabel && <span>· {e.domainLabel}</span>}
                        <span>· {src.label}</span>
                        {e.reminder && (
                          <span className="inline-flex items-center gap-1">
                            · <Clock className="size-3" />
                            {e.reminder.name}
                          </span>
                        )}
                        {e.agentName && <span>· {e.agentName}</span>}
                        {e.workflow && <span>· 流程「{e.workflow}」</span>}
                        <span className="font-mono tabular-nums text-ink-4" suppressHydrationWarning>
                          · {time(e.at)}
                        </span>
                      </div>
                      {e.summary && <div className="mt-1.5 break-words text-[13px] text-ink-2">{e.summary}</div>}
                      {e.diff.length > 0 && (
                        <div className="mt-1.5 space-y-0.5 rounded-[7px] border border-line bg-hover px-2.5 py-1.5 text-[12px]">
                          {e.diff.map((r, i) => (
                            <div key={i} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
                              <span className="text-ink-3">{r.label}</span>
                              <span className="min-w-0 break-words">
                                {r.before !== null && (
                                  <>
                                    <span className="text-ink-4 line-through">{r.before || "空"}</span>
                                    <ArrowRight className="mx-1 inline size-3 text-ink-4" />
                                  </>
                                )}
                                <span className="font-medium text-ink">{r.after || "空"}</span>
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                      {e.error && <div className="mt-1.5 break-words text-xs text-danger">失败原因：{e.error}</div>}
                      {e.steps.length > 0 && (
                        <ol className="mt-2 space-y-1.5" data-activity-steps>
                          {e.steps.map((s) => (
                            <li key={s.index} className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs" data-activity-step={s.index} data-step-status={s.status}>
                              <span className="font-mono text-[11px] tabular-nums text-ink-4">{String(s.index + 1).padStart(2, "0")}</span>
                              <span className="min-w-0 break-words text-ink">{s.title}</span>
                              {s.risk && (
                                <span className="inline-flex items-center gap-1 font-mono text-[10.5px] font-medium text-ink-2">
                                  <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", RISK_DOT[s.risk])} aria-hidden />
                                  {s.risk}
                                </span>
                              )}
                              <span className="text-[11px] text-ink-3">{s.statusLabel}</span>
                              {s.href && s.status === "succeeded" && (
                                <Link href={s.href} className="text-[11.5px] font-medium text-ink-2 hover:text-ink hover:underline">
                                  查看
                                </Link>
                              )}
                              {s.draftId && s.undoUntil && s.status === "succeeded" && <UndoButton draftId={s.draftId} until={s.undoUntil} now={now} small />}
                            </li>
                          ))}
                        </ol>
                      )}
                      {e.audit.length > 0 && (
                        <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1.5 text-[11px] text-ink-4" data-activity-audit>
                          <span>审计：</span>
                          {e.audit.map((a, i) => (
                            <span key={i} className="rounded bg-hover px-1.5 py-px font-mono tabular-nums text-ink-3" suppressHydrationWarning>
                              {auditActionLabel(a.action)} {clock(a.at)}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                    {(e.href || e.undo) && (
                      <div className="flex shrink-0 flex-wrap items-center gap-1.5 transition-opacity duration-fast md:opacity-65 md:group-hover/act:opacity-100 md:group-focus-within/act:opacity-100">
                        {e.href && e.status !== "undone" && (
                          <Link href={e.href} className="oa-btn-keycap inline-flex h-7 items-center gap-1 rounded-[7px] px-2.5 text-xs font-medium text-ink-2 hover:text-ink pointer-coarse:h-9">
                            查看
                            <ArrowUpRight className="size-3.5" />
                          </Link>
                        )}
                        {e.undo && <UndoButton draftId={e.undo.draftId} until={e.undo.until} now={now} />}
                      </div>
                    )}
                  </div>
                </li>
              </ContextMenuArea>
            );
          })}
        </ol>
      )}
    </div>
  );
}
