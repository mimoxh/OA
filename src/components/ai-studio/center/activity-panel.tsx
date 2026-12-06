"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertCircle, ArrowRight, ArrowUpRight, Copy, MessageSquareText, PanelRightOpen, RotateCcw } from "lucide-react";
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
import { refreshAiPendingCount } from "@/components/ai-studio/pending-count";
import { undoAiActionAction } from "@/app/(app)/messages/ai-actions";
import { cn } from "@/lib/utils";

const TAG: Record<string, string> = {
  green: "bg-tag-green text-tag-green-ink",
  gray: "bg-tag-gray text-tag-gray-ink",
  red: "bg-tag-red text-tag-red-ink",
  orange: "bg-tag-orange text-tag-orange-ink",
  blue: "bg-tag-blue text-tag-blue-ink",
};
const RISK: Record<string, string> = { L1: "bg-tag-green text-tag-green-ink", L2: "bg-tag-blue text-tag-blue-ink", L3: "bg-tag-red text-tag-red-ink" };
const time = (iso: string) => new Date(iso).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
const clock = (iso: string) => new Date(iso).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" });
const mmss = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function useNow(active: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

function UndoButton({ draftId, until, now, small }: { draftId: string; until: string; now: number; small?: boolean }) {
  const { run, pending } = useAction();
  const left = Math.max(0, Date.parse(until) - now);
  if (!left) return <span className="text-[11px] text-ink-3">已超过 10 分钟撤销时限</span>;
  return (
    <button
      type="button"
      disabled={pending}
      onClick={() => void run(() => undoAiActionAction({ draftId }), { success: "已撤销，已恢复执行前的状态", onSuccess: () => refreshAiPendingCount() })}
      className={cn("inline-flex items-center gap-1 rounded-md border border-line-strong bg-white text-ink hover:bg-hover disabled:opacity-50", small ? "h-6 px-1.5 text-[11px]" : "h-7 px-2 text-xs pointer-coarse:h-9")}
      data-activity-undo={draftId}
    >
      <RotateCcw className="size-3.5" />
      一键撤销 <span className="tabular-nums text-ink-3">{mmss(left)}</span>
    </button>
  );
}

/** 执行轨迹与撤销流：本人名下已执行 / 已撤销 / 已拒绝 / 失败的 AI 动作与复合计划；撤销窗口内的直接在流水中一键撤销（网关乐观锁校验） */
export function ActivityPanel({ entries }: { entries: ActivityEntry[] }) {
  const studio = useAiStudio();
  const { run, pending } = useAction();
  const hasUndo = entries.some((e) => e.undo || e.steps.some((s) => s.undoUntil));
  const now = useNow(hasUndo);
  return (
    <div className="min-w-0 space-y-3" data-studio-activity>
      <div className="space-y-1.5 rounded-lg border border-line bg-white p-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="shrink-0 text-xs font-medium text-ink-3">来源</span>
          <FilterPills param="source" options={STUDIO_SOURCES.map((s) => ({ value: s.key, label: `${s.emoji} ${s.label}` }))} />
        </div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="shrink-0 text-xs font-medium text-ink-3">状态</span>
          <FilterPills param="status" options={ACTIVITY_STATUSES.map((s) => ({ value: s.key, label: s.label }))} />
        </div>
      </div>
      {entries.length === 0 ? (
        <EmptyState icon="🧾" title="还没有执行轨迹" description="AI 直接执行、确认执行、撤销、拒绝与失败的动作和复合计划都会按时间倒序记录在这里。" />
      ) : (
        <ol className="space-y-2" data-activity-list>
          {entries.map((e) => {
            const src = aiActionSourceMeta(e.source);
            const conv = e.conversation;
            const summaryText = [e.title, e.summary].filter(Boolean).join("\n");
            const canUndo = Boolean(e.undo && Date.parse(e.undo.until) > now);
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
                        onSuccess: () => refreshAiPendingCount(),
                      });
                    },
                  },
                ]}
              >
                <li className="min-w-0 rounded-lg border border-line bg-white p-3" data-activity-entry={e.id} data-activity-kind={e.kind} data-activity-status={e.status}>
                  <div className="flex min-w-0 items-start gap-2">
                    <span className="mt-0.5 text-[18px] leading-none" aria-hidden>
                      {e.emoji}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                        <span className="min-w-0 break-words text-sm font-medium text-ink">{e.title}</span>
                        <span className={cn("shrink-0 rounded px-1.5 py-px text-[11px]", TAG[e.statusColor])} data-activity-status-label>
                          {e.statusLabel}
                        </span>
                      </div>
                      <div className="mt-0.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-ink-3">
                        <span>{e.actionLabel}</span>
                        {e.domainLabel && <span>· {e.domainLabel}</span>}
                        {e.risk && <span className={cn("rounded px-1 py-px text-[10px]", RISK[e.risk])}>{e.risk}</span>}
                        {e.trusted && (
                          <span className="rounded bg-tag-purple px-1 py-px text-[10px] text-tag-purple-ink" data-activity-trusted>
                            ⚡ 信任策略自动执行
                          </span>
                        )}
                        <span>
                          · {src.emoji} {src.label}
                        </span>
                        {e.reminder && <span>· ⏰ {e.reminder.name}</span>}
                        {e.agentName && <span>· {e.agentName}</span>}
                        <span className="tabular-nums" suppressHydrationWarning>
                          · {time(e.at)}
                        </span>
                      </div>
                      {e.summary && <div className="mt-1 break-words text-xs text-ink-2">{e.summary}</div>}
                      {e.diff.length > 0 && (
                        <div className="mt-1 space-y-0.5 rounded border border-line px-2 py-1 text-[11px]">
                          {e.diff.map((r, i) => (
                            <div key={i} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
                              <span className="text-ink-3">{r.label}</span>
                              <span className="min-w-0 break-words">
                                {r.before !== null && (
                                  <>
                                    <span className="text-ink-3 line-through">{r.before || "空"}</span>
                                    <ArrowRight className="mx-0.5 inline size-3 text-ink-3" />
                                  </>
                                )}
                                <span className="text-ink">{r.after || "空"}</span>
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                      {e.error && <div className="mt-1 break-words text-xs text-danger">失败原因：{e.error}</div>}
                      {e.steps.length > 0 && (
                        <ol className="mt-1.5 space-y-1" data-activity-steps>
                          {e.steps.map((s) => (
                            <li key={s.index} className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs" data-activity-step={s.index} data-step-status={s.status}>
                              <span className="text-ink-3">{s.index + 1}.</span>
                              <span>{s.emoji}</span>
                              <span className="min-w-0 break-words text-ink">{s.title}</span>
                              {s.risk && <span className={cn("rounded px-1 py-px text-[10px]", RISK[s.risk])}>{s.risk}</span>}
                              <span className="rounded bg-tag-gray px-1 py-px text-[10px] text-tag-gray-ink">{s.statusLabel}</span>
                              {s.href && s.status === "succeeded" && (
                                <Link href={s.href} className="text-[11px] text-accent hover:underline">
                                  查看
                                </Link>
                              )}
                              {s.draftId && s.undoUntil && s.status === "succeeded" && <UndoButton draftId={s.draftId} until={s.undoUntil} now={now} small />}
                            </li>
                          ))}
                        </ol>
                      )}
                      {e.audit.length > 0 && (
                        <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-1 text-[10px] text-ink-3" data-activity-audit>
                          <span>审计：</span>
                          {e.audit.map((a, i) => (
                            <span key={i} className="rounded bg-sidebar px-1 py-px" suppressHydrationWarning>
                              {auditActionLabel(a.action)} {clock(a.at)}
                            </span>
                          ))}
                        </div>
                      )}
                    </div>
                  </div>
                  {(e.href || e.undo) && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5 border-t border-line pt-2">
                      {e.href && e.status !== "undone" && (
                        <Link href={e.href} className="inline-flex h-7 items-center gap-1 rounded-md border border-line-strong px-2 text-xs text-ink-2 hover:bg-hover pointer-coarse:h-9">
                          打开业务页
                          <ArrowUpRight className="size-3.5" />
                        </Link>
                      )}
                      {e.undo && <UndoButton draftId={e.undo.draftId} until={e.undo.until} now={now} />}
                    </div>
                  )}
                </li>
              </ContextMenuArea>
            );
          })}
        </ol>
      )}
    </div>
  );
}
