"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowRight, ArrowUpRight, CheckCircle2, Info, RotateCcw, ShieldAlert, Sparkles, Zap } from "lucide-react";
import type { Card, CardAction } from "@/lib/im/types";
import { cn } from "@/lib/utils";
import { updateSpotlightCoords } from "@/components/ui/spotlight";
import { useAction } from "@/components/ui/use-action";
import { cancelAiDraftAction, confirmAiDraftAction, undoAiActionAction } from "@/app/(app)/messages/ai-actions";
import { CardFieldValue } from "./card-field-value";

const DOT: Record<string, string> = {
  blue: "bg-[var(--dot-blue)]",
  green: "bg-[var(--dot-teal)]",
  red: "bg-[var(--dot-red)]",
  orange: "bg-[var(--dot-amber)]",
  purple: "bg-[var(--dot-violet)]",
  gray: "bg-[var(--dot-gray)]",
};
const RISK_BADGE: Record<CardAction["risk"], { text: string; dot: string }> = {
  L1: { text: "L1 直接执行", dot: DOT.green },
  L2: { text: "L2 需确认", dot: DOT.blue },
  L3: { text: "L3 高风险", dot: DOT.red },
};

type Local = { status: string; error?: string | null; href?: string | null; note?: string | null };

const BTN = "h-[30px] rounded-[7px] px-3 text-[12.5px] font-medium disabled:opacity-45 pointer-coarse:h-10 pointer-coarse:text-sm";

function useRemaining(until: string | null | undefined): number | null {
  const [now, setNow] = useState<number | null>(null);
  const end = until ? Date.parse(until) : 0;
  useEffect(() => {
    if (!end) return;
    const sync = () => setNow(Date.now());
    sync();
    if (end <= Date.now()) return;
    const t = setInterval(sync, 1000);
    return () => clearInterval(t);
  }, [end]);
  if (!end) return 0;
  return now === null ? null : Math.max(0, end - now);
}

const mmss = (ms: number) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/**
 * Unified Action Gateway 的动作卡片（IM 消息卡片，后续 AI 侧栏 / Studio 复用）：
 * L1 执行回执（已执行 + 10 分钟内撤销）、L2 Diff 待确认（字段旧值 → 新值 / 文档修订片段）、L3 强确认（二次确认、审批驳回必填理由）。
 * 只有发起人本人看到操作按钮；服务端同样校验本人、时限与强确认。
 */
export function ActionCardView({ card, meId, fluid = false }: { card: Card; meId: string; fluid?: boolean }) {
  const draft = card.draft!;
  const action = draft.action!;
  const { run, pending } = useAction();
  const [override, setOverride] = useState<{ base: Card; v: Local } | null>(null);
  const local = override?.base === card ? override.v : null;
  const status = local?.status ?? draft.status;
  const error = local ? local.error : draft.error;
  const href = local?.href ?? card.link;
  const isOwner = draft.ownerId === meId;
  const actionable = status === "PENDING" || status === "FAILED";
  const strong = action.mode === "strong";
  const [decision, setDecision] = useState<"approve" | "reject">(action.decision?.suggested ?? "approve");
  const [reason, setReason] = useState("");
  const [ack, setAck] = useState(false);
  const remaining = useRemaining(status === "CONFIRMED" ? action.undoUntil : null);

  const color =
    status === "CONFIRMED" ? "green" : status === "FAILED" ? "red" : status === "CANCELLED" || status === "UNDONE" ? "gray" : strong ? "red" : "blue";
  const statusLabel = local
    ? ({ CONFIRMED: "已执行", FAILED: "失败", CANCELLED: "已取消", UNDONE: "已撤销" } as Record<string, string>)[status] ?? "待确认"
    : (card.status?.label ?? "待确认");
  const needReason = !!action.decision && decision === "reject";
  const showLink = status === "CONFIRMED" && !!href;
  const showUndo = isOwner && status === "CONFIRMED" && !!action.undoUntil && (remaining === null || remaining > 0);
  const undoExpired = isOwner && status === "CONFIRMED" && !!action.undoUntil && remaining === 0;
  const canSubmit = !pending && (!strong || ack) && (!needReason || !!reason.trim());

  const confirm = () =>
    run(() => confirmAiDraftAction({ draftId: draft.id, strong: strong ? ack : undefined, decision: action.decision ? decision : undefined, reason: reason.trim() || undefined }), {
      refresh: false,
      success: action.decision ? (decision === "approve" ? "已同意" : "已驳回") : "已执行",
      onSuccess: (r) => setOverride({ base: card, v: { status: r.status, error: r.error, href: r.result?.href ?? null } }),
    }).then((r) => {
      if (!r.ok) setOverride({ base: card, v: { status: "FAILED", error: r.error } });
    });
  const cancel = () =>
    run(() => cancelAiDraftAction({ draftId: draft.id }), {
      refresh: false,
      success: "已取消",
      onSuccess: (r) => setOverride({ base: card, v: { status: r.status, error: null } }),
    });
  const undo = () =>
    run(() => undoAiActionAction({ draftId: draft.id }), {
      refresh: false,
      success: "已撤销",
      onSuccess: (r) => setOverride({ base: card, v: { status: r.status, error: null, note: r.message } }),
    });

  const diff = action.diff ?? [];
  // 定时巡检生成的 L1 卡不直接执行，需本人确认（徽标不再写「直接执行」）；按个人信任策略免确认执行的 L2 回执单独标识
  const riskBadge =
    action.risk === "L1" && action.mode !== "direct"
      ? { text: "L1 · 待拍板", dot: DOT.green }
      : action.trusted
        ? { text: "L2 · 信任直执", dot: DOT.purple }
        : RISK_BADGE[action.risk];
  return (
    <div
      onPointerMove={updateSpotlightCoords}
      className={cn(
        "oa-spotlight overflow-hidden rounded-[10px] border border-line bg-canvas shadow-card",
        fluid ? "w-full" : "w-[360px] max-w-[85vw] max-md:max-w-full",
      )}
      data-ai-action={action.name}
      data-ai-risk={action.risk}
      data-ai-status={status}
      data-ai-trusted={action.trusted ? "" : undefined}
      data-ai-source={action.source ?? undefined}
    >
      <div className="p-3.5">
        <div className="flex min-w-0 items-center justify-between gap-2">
          <span className="flex min-w-0 items-center gap-1.5 text-[11.5px] text-ink-3">
            <Sparkles className="size-3 shrink-0 text-ink" />
            <span className="truncate">AI · {draft.kindLabel}</span>
            <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium text-ink-2">
              <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", riskBadge.dot)} aria-hidden />
              {riskBadge.text}
            </span>
          </span>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-ink-2" data-ai-status-label>
            <span className={cn("h-[7px] w-[7px] shrink-0 rounded-full", DOT[color] ?? DOT.gray)} aria-hidden />
            {statusLabel}
          </span>
        </div>
        <div className="mt-1.5 break-words text-[14.5px] font-semibold leading-snug text-ink">{card.title}</div>
        {action.trusted && (
          <div className="mt-2 flex items-start gap-1.5 rounded-[7px] border border-line bg-panel-soft px-2.5 py-1.5 text-xs text-ink-2" data-ai-trusted-badge>
            <Zap className="mt-0.5 size-3.5 shrink-0 text-[var(--dot-violet)]" />
            <span className="min-w-0 break-words">已按个人信任策略自动执行（L2 免确认，执行前已按你的当前权限二次校验）</span>
          </div>
        )}
        {action.notice && (
          <div className="mt-1.5 flex items-start gap-1.5 rounded-md bg-sidebar px-2 py-1 text-xs text-ink-2" data-ai-notice>
            <Info className="mt-px size-3.5 shrink-0 text-ink-3" />
            <span className="min-w-0 break-words">{action.notice}</span>
          </div>
        )}
        {card.body && <div className="mt-1.5 whitespace-pre-wrap break-words text-[13px] leading-relaxed text-ink-2">{card.body}</div>}
        {!!card.fields?.length && (
          <div className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 rounded-md bg-sidebar p-2">
            {card.fields.map((f, i) => (
              <div key={i} className="contents">
                <span className="text-xs text-ink-3">{f.label}</span>
                <span className="min-w-0 break-words text-xs text-ink">
                  <CardFieldValue field={f} />
                </span>
              </div>
            ))}
          </div>
        )}
        {!!diff.length && (
          <div className="mt-2 space-y-1 rounded-md border border-line p-2" data-ai-diff>
            {diff.map((r, i) => (
              <div key={i} className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-x-2 text-xs">
                <span className="text-ink-3">{r.label}</span>
                <span className="min-w-0 break-words">
                  {r.before !== null && (
                    <>
                      <span className="text-ink-3 line-through decoration-ink-3/60">{r.before || "空"}</span>
                      <ArrowRight className="mx-1 inline size-3 text-ink-3" />
                    </>
                  )}
                  <span className="font-medium text-ink">{r.after || "空"}</span>
                </span>
              </div>
            ))}
          </div>
        )}
        {action.textDiff && (
          <div className="mt-2 space-y-1.5" data-ai-text-diff>
            {action.textDiff.label && <div className="text-[11px] text-ink-3">{action.textDiff.label}</div>}
            {action.textDiff.before && (
              <div className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-tag-red/40 px-2 py-1.5 text-xs leading-relaxed text-ink-2">
                <span className="mr-1 font-medium text-tag-red-ink">修订前</span>
                {action.textDiff.before}
              </div>
            )}
            <div className="max-h-40 overflow-y-auto whitespace-pre-wrap break-words rounded-md bg-tag-green/50 px-2 py-1.5 text-xs leading-relaxed text-ink">
              <span className="mr-1 font-medium text-tag-green-ink">修订后</span>
              {action.textDiff.after || "（删除该章节内容）"}
            </div>
          </div>
        )}
        {action.warning && actionable && (
          <div className={cn("mt-2 flex items-start gap-1.5 rounded-md px-2 py-1.5 text-xs", strong ? "bg-tag-red text-tag-red-ink" : "bg-tag-orange text-tag-orange-ink")}>
            {strong ? <ShieldAlert className="mt-px size-3.5 shrink-0" /> : <AlertTriangle className="mt-px size-3.5 shrink-0" />}
            <span className="min-w-0 break-words">{action.warning}</span>
          </div>
        )}
        {(status === "CONFIRMED" || status === "UNDONE") && (local?.note || action.resultSummary) && (
          <div className="mt-2 flex items-start gap-1.5 text-xs text-ink-2">
            <CheckCircle2 className={cn("mt-px size-3.5 shrink-0", status === "UNDONE" ? "text-ink-3" : "text-tag-green-ink")} />
            <span className="min-w-0 break-words">{local?.note ?? action.resultSummary}</span>
          </div>
        )}
        {status === "FAILED" && error && (
          <div className="mt-2 flex items-start gap-1.5 rounded-md bg-tag-red px-2 py-1.5 text-xs text-tag-red-ink">
            <AlertTriangle className="mt-px size-3.5 shrink-0" />
            <span className="min-w-0 break-words">执行失败：{error}</span>
          </div>
        )}

        {actionable && !isOwner && <div className="mt-2.5 border-t border-line pt-2.5 text-xs text-ink-3">仅 {draft.ownerName} 本人可以确认</div>}
        {actionable && isOwner && (
          <div className="mt-2.5 space-y-2 border-t border-line pt-2.5">
            {action.decision && (
              <div className="flex gap-1.5" role="radiogroup" aria-label="审批决定">
                {(["approve", "reject"] as const).map((d) => (
                  <button
                    key={d}
                    type="button"
                    role="radio"
                    aria-checked={decision === d}
                    onClick={() => setDecision(d)}
                    className={cn(
                      BTN,
                      "flex-1 border",
                      decision === d ? (d === "approve" ? "border-accent bg-accent/10 font-medium text-accent" : "border-danger bg-tag-red font-medium text-tag-red-ink") : "border-line-strong text-ink-2 hover:bg-hover",
                    )}
                  >
                    {d === "approve" ? "同意" : "驳回"}
                  </button>
                ))}
              </div>
            )}
            {action.decision && (
              <textarea
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                rows={2}
                maxLength={1000}
                placeholder={needReason ? "驳回理由（必填）" : "审批意见（可选）"}
                className={cn(
                  "w-full resize-none rounded-md border p-2 text-[13px] text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none",
                  needReason && !reason.trim() ? "border-danger/60" : "border-line-strong",
                )}
                data-ai-reason
              />
            )}
            {strong && (
              <label className="flex cursor-pointer items-start gap-2 rounded-[7px] border border-line bg-panel-soft/70 px-2.5 py-2 text-xs text-ink-2">
                <input type="checkbox" className="mt-0.5 size-3.5 shrink-0 accent-[var(--dot-red)]" checked={ack} onChange={(e) => setAck(e.target.checked)} data-ai-strong-ack />
                <span className="min-w-0 break-words">我已核对以上内容，确认执行这项高风险操作</span>
              </label>
            )}
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!canSubmit}
                onClick={confirm}
                className={cn(
                  BTN,
                  "flex-1",
                  strong
                    ? "bg-tag-red-ink text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.2)] transition-[filter,transform] duration-fast hover:brightness-110 active:scale-[0.96]"
                    : "oa-btn-obsidian",
                )}
                data-ai-confirm
              >
                {status === "FAILED" ? "重新确认" : action.decision ? (decision === "approve" ? "确认同意" : "确认驳回") : (action.confirmLabel ?? "确认执行")}
              </button>
              <button type="button" disabled={pending} onClick={cancel} className={cn(BTN, "oa-btn-keycap flex-1 text-ink-2")} data-ai-cancel>
                取消
              </button>
            </div>
          </div>
        )}
        {(showLink || showUndo || undoExpired) && (
          <div className="mt-2.5 flex items-center gap-2 border-t border-line pt-2.5">
            {showLink && (
              <Link href={href!} className={cn(BTN, "oa-btn-keycap flex flex-1 items-center justify-center gap-1 text-ink-2")} data-ai-open>
                查看
                <ArrowUpRight className="size-3.5" />
              </Link>
            )}
            {showUndo && (
              <button type="button" disabled={pending} onClick={undo} className={cn(BTN, "oa-btn-keycap flex flex-1 items-center justify-center gap-1 text-ink")} data-ai-undo>
                <RotateCcw className="size-3.5" />
                撤销
                {remaining !== null && <span className="font-mono tabular-nums text-ink-3">{mmss(remaining)}</span>}
              </button>
            )}
            {undoExpired && !showUndo && <span className="shrink-0 text-xs text-ink-3">已超过 10 分钟撤销时限</span>}
          </div>
        )}
      </div>
    </div>
  );
}
