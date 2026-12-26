"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, ArrowUpRight, Check, CircleDashed, Info, Link2, Loader2, RotateCcw, ShieldAlert, Sparkles, X } from "lucide-react";
import type { Card, CardPlanStep } from "@/lib/im/types";
import { PLAN_STEP_STATUS_META, planArgLabel } from "@/lib/ai/actions/plan-shared";
import { cn } from "@/lib/utils";
import { updateSpotlightCoords } from "@/components/ui/spotlight";
import { useAction } from "@/components/ui/use-action";
import { approveAiPlanAction, cancelAiPlanAction, retryAiPlanAction, undoAiActionAction } from "@/app/(app)/messages/ai-actions";
import { CardFieldValue } from "./card-field-value";

const DOT: Record<string, string> = {
  blue: "bg-[var(--dot-blue)]",
  green: "bg-[var(--dot-teal)]",
  red: "bg-[var(--dot-red)]",
  orange: "bg-[var(--dot-amber)]",
  purple: "bg-[var(--dot-violet)]",
  gray: "bg-[var(--dot-gray)]",
};
const RISK: Record<string, { text: string; dot: string }> = {
  L1: { text: "L1", dot: DOT.green },
  L2: { text: "L2", dot: DOT.blue },
  L3: { text: "L3", dot: DOT.red },
};
const BTN = "h-[30px] rounded-[7px] px-3 text-[12.5px] font-medium disabled:opacity-45 pointer-coarse:h-10 pointer-coarse:text-sm";

function useNow(active: boolean): number | null {
  const [now, setNow] = useState<number | null>(null);
  useEffect(() => {
    if (!active) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setNow(Date.now());
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [active]);
  return now;
}

const mmss = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

function StatusIcon({ status }: { status: CardPlanStep["status"] }) {
  if (status === "running") return <Loader2 className="size-3.5 animate-spin text-tag-orange-ink" />;
  if (status === "succeeded") return <Check className="size-3.5 text-tag-green-ink" />;
  if (status === "failed") return <AlertTriangle className="size-3.5 text-danger" />;
  if (status === "skipped" || status === "canceled" || status === "undone") return <X className="size-3.5 text-ink-3" />;
  return <CircleDashed className="size-3.5 text-ink-3" />;
}

/**
 * 多步复合计划卡（AiActionPlan）：列出每步的模块、动作、风险等级与参数 / Diff 摘要；
 * 发起人本人可在批准前勾选 / 取消勾选步骤（取消某步时依赖它的后续步骤一并取消），含 L3 步骤时必须勾选二次强确认（驳回必填理由）；
 * 执行中实时显示每步状态，中途失败可「重试剩余步骤」或终止，已完成的 L1 步骤 10 分钟内可单独撤销。服务端同样校验本人、强确认与每步权限。
 */
export function ActionPlanCardView({ card, meId, fluid = false }: { card: Card; meId: string; fluid?: boolean }) {
  const plan = card.plan!;
  const { run, pending } = useAction();
  const isOwner = plan.ownerId === meId;
  const [picked, setPicked] = useState<Set<number>>(() => new Set(plan.steps.filter((s) => s.selected).map((s) => s.index)));
  const [ack, setAck] = useState(false);
  const [decisions, setDecisions] = useState<Record<string, "approve" | "reject">>({});
  const [reasons, setReasons] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<"approve" | "retry" | "cancel" | null>(null);
  const hasUndo = plan.steps.some((s) => s.undoUntil && s.status === "succeeded");
  const now = useNow(hasUndo);

  const editable = isOwner && plan.status === "PENDING";
  const retryable = isOwner && plan.status === "PARTIAL_FAILED";
  const selected = (s: CardPlanStep) => (editable ? picked.has(s.index) : s.selected);
  // 批准时 / 重试时还要执行的步骤
  const todo = plan.steps.filter((s) => selected(s) && (editable ? s.status === "pending" : s.status === "failed" || s.status === "pending"));
  const l3 = todo.filter((s) => s.risk === "L3");
  const decideSteps = l3.filter((s) => s.decision);
  const needReason = decideSteps.filter((s) => (decisions[s.index] ?? s.decision!.suggested) === "reject" && !reasons[s.index]?.trim());
  const canSubmit = !pending && todo.length > 0 && (!l3.length || ack) && !needReason.length;
  const doneCount = plan.steps.filter((s) => s.status === "succeeded").length;
  const runningStep = plan.steps.find((s) => s.status === "running");

  const toggle = (s: CardPlanStep) => {
    const next = new Set(picked);
    if (next.has(s.index)) {
      // 依赖这一步产出的后续步骤一并取消
      const drop = (i: number) => {
        next.delete(i);
        for (const x of plan.steps) if (x.dependsOn.includes(i) && next.has(x.index)) drop(x.index);
      };
      drop(s.index);
    } else {
      const add = (i: number) => {
        next.add(i);
        for (const d of plan.steps[i]?.dependsOn ?? []) if (!next.has(d)) add(d);
      };
      add(s.index);
    }
    setPicked(next);
  };

  const opts = () => ({
    strong: l3.length ? ack : undefined,
    decisions: Object.keys(decisions).length ? decisions : undefined,
    reasons: Object.fromEntries(Object.entries(reasons).filter(([, v]) => v.trim())),
  });
  const approve = () => {
    setBusy("approve");
    void run(() => approveAiPlanAction({ planId: plan.id, steps: [...picked].sort((a, b) => a - b), ...opts() }), {
      refresh: false,
      onSuccess: (r) => r.status === "COMPLETED" && setAck(false),
    }).finally(() => setBusy(null));
  };
  const retry = () => {
    setBusy("retry");
    void run(() => retryAiPlanAction({ planId: plan.id, ...opts() }), { refresh: false }).finally(() => setBusy(null));
  };
  const cancel = () => {
    setBusy("cancel");
    void run(() => cancelAiPlanAction({ planId: plan.id }), { refresh: false, success: plan.status === "PENDING" ? "已取消计划" : "已终止计划" }).finally(() => setBusy(null));
  };
  const undo = (draftId: string) => void run(() => undoAiActionAction({ draftId }), { refresh: false, success: "已撤销该步骤" });

  const color = card.status?.color ?? "blue";
  const countRisk = (r: "L1" | "L2" | "L3") => plan.steps.filter((s) => s.risk === r).length;
  const totals = { L1: countRisk("L1"), L2: countRisk("L2"), L3: countRisk("L3") };

  return (
    <div
      onPointerMove={updateSpotlightCoords}
      className={cn(
        "oa-spotlight overflow-hidden rounded-[10px] border border-line bg-canvas shadow-card",
        fluid ? "w-full" : "w-[400px] max-w-[85vw] max-md:max-w-full",
      )}
      data-ai-plan={plan.id}
      data-plan-status={plan.status}
    >
      <div className="p-3.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-3">
            <Sparkles className="size-3 shrink-0 text-ink" />
            <span className="truncate">
              AI · 多步复合计划 · 共 <span className="font-mono tabular-nums">{plan.steps.length}</span> 步
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-ink-2" data-plan-status-label>
            <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", DOT[color] ?? DOT.gray)} aria-hidden />
            {card.status?.label}
          </span>
        </div>
        <div className="mt-1.5 break-words text-[14.5px] font-semibold leading-snug text-ink">{plan.title}</div>
        {plan.notice && (
          <div className="mt-2 flex items-start gap-1.5 rounded-[7px] bg-panel-soft px-2.5 py-1.5 text-xs text-ink-2" data-plan-notice>
            <Info className="mt-px size-3.5 shrink-0 text-ink-3" />
            <span className="min-w-0 break-words">{plan.notice}</span>
          </div>
        )}
        {plan.summary && <div className="mt-1 break-words text-[13px] leading-relaxed text-ink-2">{plan.summary}</div>}
        <div className="mt-2 flex flex-wrap items-center gap-2 text-[11px] text-ink-3">
          {(["L1", "L2", "L3"] as const).map((r) =>
            totals[r] ? (
              <span key={r} className="inline-flex items-center gap-1.5 font-mono tabular-nums text-ink-2">
                <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", RISK[r].dot)} aria-hidden />
                {r} × {totals[r]}
              </span>
            ) : null,
          )}
          {plan.status !== "PENDING" && (
            <span className="font-mono tabular-nums text-ink-3">
              已完成 {doneCount}/{plan.steps.length}
            </span>
          )}
        </div>

        <ol className="mt-2.5 space-y-1.5" data-plan-steps>
          {plan.steps.map((s) => {
            const sel = selected(s);
            const meta = PLAN_STEP_STATUS_META[s.status];
            const remaining = s.undoUntil ? (now === null ? null : Math.max(0, Date.parse(s.undoUntil) - now)) : 0;
            const deciding = editable || retryable ? s.decision && sel && s.status !== "succeeded" : false;
            const decision = decisions[s.index] ?? s.decision?.suggested ?? "approve";
            return (
              <li
                key={s.index}
                className={cn(
                  "rounded-[8px] border px-2.5 py-2 transition-[background-color,border-color,opacity] duration-medium ease-standard",
                  s.status === "running"
                    ? "border-[var(--glow-1)]/40 bg-panel-soft"
                    : s.status === "failed"
                      ? "border-danger/40 bg-tag-red/30"
                      : "border-transparent bg-panel-soft/60",
                  !sel && plan.status === "PENDING" && "opacity-50",
                )}
                data-plan-step={s.index}
                data-step-status={s.status}
                data-step-risk={s.risk ?? "dynamic"}
                data-step-action={s.action}
              >
                <div className="flex min-w-0 items-start gap-2">
                  {editable ? (
                    <input
                      type="checkbox"
                      className="mt-0.5 size-3.5 shrink-0 accent-brand"
                      checked={picked.has(s.index)}
                      onChange={() => toggle(s)}
                      aria-label={`执行第 ${s.index + 1} 步`}
                      data-step-toggle
                    />
                  ) : (
                    <span className="mt-0.5 shrink-0">
                      <StatusIcon status={s.status} />
                    </span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="flex min-w-0 flex-wrap items-center gap-1.5 text-xs">
                      <span className="shrink-0 font-mono text-[11px] font-medium tabular-nums text-ink-4">{String(s.index + 1).padStart(2, "0")}</span>
                      <span className="min-w-0 font-medium text-ink">{s.label}</span>
                      <span
                        className="inline-flex shrink-0 items-center gap-1 font-mono text-[10.5px] font-medium text-ink-2"
                        title={s.risk ? undefined : "依赖前序步骤，执行时判定风险"}
                      >
                        <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", s.risk ? RISK[s.risk].dot : DOT.orange)} aria-hidden />
                        {s.risk ? RISK[s.risk].text : "动态"}
                      </span>
                      {plan.status !== "PENDING" && (
                        <span className="inline-flex shrink-0 items-center gap-1 text-[10.5px] font-medium text-ink-2" data-step-status-label>
                          <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", DOT[meta.color] ?? DOT.gray)} aria-hidden />
                          {meta.label}
                        </span>
                      )}
                    </span>
                    <span className="mt-0.5 block break-words text-[13px] leading-snug text-ink">{s.title}</span>
                    {s.summary && <span className="mt-0.5 block break-words text-xs leading-snug text-ink-2">{s.summary}</span>}
                    {!!s.fields?.length && (
                      <span className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 gap-y-0.5 rounded bg-sidebar px-1.5 py-1 text-[11px]">
                        {s.fields.slice(0, 5).map((f, i) => (
                          <span key={i} className="contents">
                            <span className="text-ink-3">{f.label}</span>
                            <span className="min-w-0 break-words text-ink">
                              <CardFieldValue field={f} />
                            </span>
                          </span>
                        ))}
                      </span>
                    )}
                    {!!s.diff?.length && (
                      <span className="mt-1 block space-y-0.5 rounded border border-line px-1.5 py-1 text-[11px]">
                        {s.diff.slice(0, 5).map((r, i) => (
                          <span key={i} className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2">
                            <span className="text-ink-3">{r.label}</span>
                            <span className="min-w-0 break-words">
                              {r.before !== null && (
                                <>
                                  <span className="text-ink-3 line-through">{r.before || "空"}</span>
                                  <ArrowRight className="mx-0.5 inline size-3 text-ink-3" />
                                </>
                              )}
                              <span className="font-medium text-ink">{r.after || "空"}</span>
                            </span>
                          </span>
                        ))}
                      </span>
                    )}
                    {s.textDiff && (
                      <span className="mt-1 block max-h-20 overflow-y-auto whitespace-pre-wrap break-words rounded bg-tag-green/40 px-1.5 py-1 text-[11px] text-ink">
                        {s.textDiff.label && <span className="mr-1 text-ink-3">{s.textDiff.label}</span>}
                        {s.textDiff.after || "（删除该章节内容）"}
                      </span>
                    )}
                    {!!s.args?.length && (
                      <span className="mt-1 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5 rounded bg-sidebar px-1.5 py-1 text-[11px]" data-step-args>
                        {s.args.map((a, i) => (
                          <span key={i} className="contents">
                            {/* 旧卡片里的英文参数名（如 description / startAt）同样显示为中文标签 */}
                            <span className="text-ink-3" data-step-arg-label>
                              {planArgLabel(a.label, s.action) ?? a.label}
                            </span>
                            <span className="break-words text-ink">{a.value}</span>
                          </span>
                        ))}
                      </span>
                    )}
                    {s.dependsOn.length > 0 && (
                      <span className="mt-0.5 flex items-center gap-1 text-[11px] text-ink-3" data-step-depends>
                        <Link2 className="size-3" />
                        使用第 {s.dependsOn.map((d) => d + 1).join("、")} 步的产出
                      </span>
                    )}
                    {s.error && (s.status === "failed" || s.status === "skipped") && (
                      <span className={cn("mt-1 block break-words text-[11px]", s.status === "failed" ? "text-danger" : "text-ink-3")} data-step-error>
                        {s.status === "failed" ? "失败：" : ""}
                        {s.error}
                      </span>
                    )}
                    {s.result?.summary && (s.status === "succeeded" || s.status === "undone") && <span className="mt-0.5 block break-words text-[11px] text-ink-2">{s.result.summary}</span>}
                    {deciding && (
                      <span className="mt-1.5 block space-y-1">
                        <span className="flex gap-1" role="radiogroup" aria-label={`第 ${s.index + 1} 步审批决定`}>
                          {(["approve", "reject"] as const).map((d) => (
                            <button
                              key={d}
                              type="button"
                              role="radio"
                              aria-checked={decision === d}
                              onClick={() => setDecisions({ ...decisions, [s.index]: d })}
                              className={cn("h-6 flex-1 rounded border text-xs", decision === d ? (d === "approve" ? "border-accent bg-accent/10 font-medium text-accent" : "border-danger bg-tag-red font-medium text-tag-red-ink") : "border-line-strong text-ink-2")}
                            >
                              {d === "approve" ? "同意" : "驳回"}
                            </button>
                          ))}
                        </span>
                        <textarea
                          value={reasons[s.index] ?? ""}
                          onChange={(e) => setReasons({ ...reasons, [s.index]: e.target.value })}
                          rows={2}
                          maxLength={1000}
                          placeholder={decision === "reject" ? "驳回理由（必填）" : "审批意见（可选）"}
                          className={cn("w-full resize-none rounded-md border p-1.5 text-xs text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none", decision === "reject" && !reasons[s.index]?.trim() ? "border-danger/60" : "border-line-strong")}
                          data-step-reason
                        />
                      </span>
                    )}
                    {(s.status === "succeeded" || s.status === "undone") && (s.result?.href || (isOwner && (remaining === null || remaining > 0) && s.status === "succeeded")) && (
                      <span className="mt-1 flex flex-wrap items-center gap-1.5">
                        {s.result?.href && s.status === "succeeded" && (
                          <Link href={s.result.href} className="inline-flex h-6 items-center gap-0.5 rounded border border-line-strong px-1.5 text-[11px] text-ink-2 hover:bg-hover" data-step-open>
                            查看
                            <ArrowUpRight className="size-3" />
                          </Link>
                        )}
                        {isOwner && s.draftId && s.status === "succeeded" && (remaining === null || remaining > 0) && (
                          <button
                            type="button"
                            disabled={pending}
                            onClick={() => undo(s.draftId!)}
                            className="inline-flex h-6 items-center gap-0.5 rounded border border-line-strong px-1.5 text-[11px] text-ink hover:bg-hover disabled:opacity-50"
                            data-step-undo
                          >
                            <RotateCcw className="size-3" />
                            撤销
                            {remaining !== null && <span className="font-mono tabular-nums text-ink-3">{mmss(remaining)}</span>}
                          </button>
                        )}
                      </span>
                    )}
                  </span>
                </div>
              </li>
            );
          })}
        </ol>

        {plan.status === "RUNNING" && (
          <div className="mt-2.5 flex items-center gap-1.5 text-xs" data-plan-progress>
            <Loader2 className="size-3.5 animate-spin text-[var(--glow-1)]" />
            <span className="oa-shimmer-text font-medium">
              正在按序执行{runningStep ? `第 ${runningStep.index + 1} 步` : ""}（已完成 {doneCount}/{plan.steps.length}）…
            </span>
          </div>
        )}
        {plan.status === "PARTIAL_FAILED" && plan.error && (
          <div className="mt-2 flex items-start gap-1.5 rounded-[7px] bg-tag-red px-2.5 py-2 text-xs text-tag-red-ink">
            <AlertTriangle className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 break-words">
              第 {(plan.currentStep ?? 0) + 1} 步执行失败：{plan.error}。已完成的步骤已保留{retryable ? "，修正后可重试剩余步骤" : ""}。
            </span>
          </div>
        )}
        {plan.status === "COMPLETED" && (
          <div className="mt-2 flex items-center gap-1.5 text-xs font-medium text-ink-2">
            <span className="h-[7px] w-[7px] shrink-0 rounded-full bg-[var(--dot-teal)]" aria-hidden />
            计划已全部执行完成
          </div>
        )}
        {plan.status === "CANCELED" && <div className="mt-2 text-xs text-ink-3">计划已{doneCount ? "终止（已完成的步骤保留）" : "取消"}</div>}

        {(editable || retryable) && (
          <div className="mt-2.5 space-y-2 border-t border-line pt-2.5">
            {l3.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-start gap-1.5 rounded-[7px] bg-tag-red px-2.5 py-2 text-xs text-tag-red-ink">
                  <ShieldAlert className="mt-px size-3.5 shrink-0" />
                  <span className="min-w-0 break-words">第 {l3.map((s) => s.index + 1).join("、")} 步是高风险操作（L3），执行后不可撤销；驳回审批必须填写理由。</span>
                </div>
                <label className="flex cursor-pointer items-start gap-2 rounded-[7px] border border-line bg-panel-soft/70 px-2.5 py-2 text-xs text-ink-2">
                  <input type="checkbox" className="mt-0.5 size-3.5 shrink-0 accent-[var(--dot-red)]" checked={ack} onChange={(e) => setAck(e.target.checked)} data-plan-strong-ack />
                  <span className="min-w-0 break-words">我已核对计划中的高风险步骤，确认执行</span>
                </label>
              </div>
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!canSubmit}
                onClick={editable ? approve : retry}
                className={cn(
                  BTN,
                  "flex flex-1 items-center justify-center gap-1.5",
                  l3.length
                    ? "bg-tag-red-ink text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)] transition-[filter,transform] duration-fast hover:brightness-110 active:scale-[0.96]"
                    : "oa-btn-obsidian",
                )}
                data-plan-approve={editable ? "" : undefined}
                data-plan-retry={retryable ? "" : undefined}
              >
                {busy === "approve" || busy === "retry" ? <Loader2 className="size-3.5 animate-spin" /> : null}
                {editable ? `批准并按序执行（${todo.length} 步）` : `重试剩余步骤（${todo.length} 步）`}
              </button>
              <button type="button" disabled={pending} onClick={cancel} className={cn(BTN, "oa-btn-keycap shrink-0 text-ink-2")} data-plan-cancel>
                {editable ? "取消" : "终止计划"}
              </button>
            </div>
          </div>
        )}
        {!isOwner && plan.status === "PENDING" && <div className="mt-2.5 border-t border-line pt-2.5 text-xs text-ink-3">仅 {plan.ownerName} 本人可以批准</div>}
      </div>
    </div>
  );
}
