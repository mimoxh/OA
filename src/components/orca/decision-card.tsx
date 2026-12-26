"use client";

/**
 * Orca v4 统一拍板交互卡（DecisionCard）：
 * - 总览「需要处理」、Bot 会话流（compact）、事项抽屉、任务详情（BOT_LED / 规划方案 / 成员视图）四处共用；
 * - 100% 完整展示 Markdown 背景、全部子问题、每个选项的 label + 多行 detail + 7px 推荐圆点与补充说明；
 * - 单子问题单选支持点选 3 秒可撤销快捷提交；多子问题支持逐题勾选后统一「提交拍板」；
 * - 严格区分「送达中 / 离线排队 / 已送达待 Bot 确认 / 已回答 / 送达失败重试 / 版本变更刷新 / Bridge 需升级 / 无权只读」。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  AlertCircle,
  Check,
  ChevronDown,
  ChevronUp,
  Loader2,
  Lock,
  RefreshCw,
  Send,
  Undo2,
} from "lucide-react";
import type { DecisionQuestion, DecisionSet } from "@/lib/orca/v3/decision";
import type { BotItemReplyStateDTO } from "@/lib/orca/types";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { OrcaLink } from "./workbench/parts";

export type DecisionSubmitResult = {
  ok: boolean;
  code?: string;
  error?: string;
  hostOffline?: boolean;
};

export type DecisionCardProps = {
  decision: DecisionSet;
  title?: string;
  meta?: ReactNode;
  density?: "full" | "compact";
  canAnswer: boolean;
  lockedReason?: string;
  replyState?: BotItemReplyStateDTO | null;
  /** 仅当事项已离开待拍板或问题已更换时传入，卡片收起为一行「已回答：<摘要>」。 */
  answeredSummary?: string | null;
  sessionHref?: string | null;
  initialPicks?: Record<string, string[]>;
  onSubmit?: (payload: { picks: Record<string, string[]>; note: string }) => Promise<DecisionSubmitResult>;
  onRefresh?: () => void;
  extraActions?: (state: {
    picks: Record<string, string[]>;
    note: string;
    busy: boolean;
    resetLocalError: () => void;
  }) => ReactNode;
  hideDefaultSubmit?: boolean;
  className?: string;
};

type LocalSubmitStatus =
  | { kind: "idle" }
  | { kind: "delivering" }
  | { kind: "queued_offline" }
  | { kind: "failed"; message: string }
  | { kind: "conflict"; message: string }
  | { kind: "upgrade_required"; message: string };

type QuickCountdown = {
  questionId: string;
  label: string;
  secondsLeft: number;
};

function needsCollapse(text: string, compact: boolean): boolean {
  if (!text) return false;
  const lines = text.split("\n").length;
  return compact ? lines > 4 || text.length > 220 : lines > 8 || text.length > 480;
}

function SessionJumpLink({ href }: { href: string }) {
  if (href.startsWith("/orca")) {
    return (
      <OrcaLink
        href={href}
        className="inline-flex items-center text-[12px] font-medium text-ink-2 underline-offset-2 hover:text-ink hover:underline"
        data-orca-decision-open-session
      >
        在会话中查看
      </OrcaLink>
    );
  }
  return (
    <Link
      href={href}
      className="inline-flex items-center text-[12px] font-medium text-ink-2 underline-offset-2 hover:text-ink hover:underline"
      data-orca-decision-open-session
    >
      在会话中查看
    </Link>
  );
}

export function DecisionCard({
  decision,
  title,
  meta,
  density = "full",
  canAnswer,
  lockedReason = "仅项目管理员或任务创建人可拍板",
  replyState = null,
  answeredSummary = null,
  sessionHref = null,
  initialPicks,
  onSubmit,
  onRefresh,
  extraActions,
  hideDefaultSubmit = false,
  className,
}: DecisionCardProps) {
  const compact = density === "compact";
  const [expandedContext, setExpandedContext] = useState(false);
  const [picks, setPicks] = useState<Record<string, string[]>>(() => initialPicks ?? {});
  const [note, setNote] = useState("");
  const [localStatus, setLocalStatus] = useState<LocalSubmitStatus>({ kind: "idle" });
  const [countdown, setCountdown] = useState<QuickCountdown | null>(null);
  const lastPayloadRef = useRef<{ picks: Record<string, string[]>; note: string } | null>(null);

  // 当底层提问 eventId 变更或服务端回复状态刷新为非失败时，通过 render 期派生 key 清理过期本地状态
  const syncKey = `${decision.eventId ?? ""}|${replyState?.commandId ?? ""}|${replyState?.status ?? ""}`;
  const [syncedKey, setSyncedKey] = useState(syncKey);
  if (syncedKey !== syncKey) {
    setSyncedKey(syncKey);
    setLocalStatus({ kind: "idle" });
    setCountdown(null);
  }

  const questions = decision.questions;
  const isSingleQuickQuestion =
    canAnswer &&
    !hideDefaultSubmit &&
    !!onSubmit &&
    questions.length === 1 &&
    !questions[0].multi &&
    questions[0].options.length > 0;

  const answeredQuestionCount = useMemo(() => {
    let n = 0;
    for (const q of questions) {
      if ((picks[q.id]?.length ?? 0) > 0) n++;
    }
    return n;
  }, [questions, picks]);

  const hasAnySelection = answeredQuestionCount > 0 || note.trim().length > 0;

  const effectiveBusy =
    localStatus.kind === "delivering" ||
    replyState?.status === "delivering";

  const isLockedForSubmit =
    !canAnswer ||
    effectiveBusy ||
    localStatus.kind === "queued_offline" ||
    localStatus.kind === "upgrade_required" ||
    replyState?.status === "queued_offline";

  const executeSubmit = useCallback(
    async (payload: { picks: Record<string, string[]>; note: string }) => {
      if (!onSubmit || !canAnswer) return;
      setCountdown(null);
      lastPayloadRef.current = payload;
      setLocalStatus({ kind: "delivering" });
      try {
        const res = await onSubmit(payload);
        if (res.ok) {
          if (res.hostOffline) {
            setLocalStatus({ kind: "queued_offline" });
          } else {
            // 送达中：不提前显示「已回答」，等事项状态变更或刷新
            setLocalStatus({ kind: "delivering" });
          }
          onRefresh?.();
          return;
        }
        if (res.code === "version_conflict" || res.code === "question_changed") {
          setLocalStatus({ kind: "conflict", message: res.error || "该事项已更新，正在刷新" });
          onRefresh?.();
          return;
        }
        if (res.code === "bridge_upgrade_required") {
          setLocalStatus({
            kind: "upgrade_required",
            message: res.error || "该主机的 Bridge 版本过低，暂不能从 OA 拍板",
          });
          return;
        }
        setLocalStatus({ kind: "failed", message: res.error || "提交失败，请重试" });
      } catch (err) {
        setLocalStatus({
          kind: "failed",
          message: err instanceof Error ? err.message : "网络异常，请重试",
        });
      }
    },
    [onSubmit, canAnswer, onRefresh],
  );

  // 单子问题 3 秒可撤销倒计时驱动（全部状态变更均在 timer 回调内执行，零 effect 内同步 setState）
  useEffect(() => {
    if (!countdown) return;
    const t = setTimeout(() => {
      if (countdown.secondsLeft <= 1) {
        const targetPicks = { [countdown.questionId]: [countdown.label] };
        void executeSubmit({ picks: targetPicks, note: note.trim() });
      } else {
        setCountdown((prev) => (prev ? { ...prev, secondsLeft: prev.secondsLeft - 1 } : null));
      }
    }, 1000);
    return () => clearTimeout(t);
  }, [countdown, executeSubmit, note]);

  const handleToggleOption = (q: DecisionQuestion, label: string) => {
    if (isLockedForSubmit) return;
    setLocalStatus({ kind: "idle" });

    if (isSingleQuickQuestion) {
      setPicks({ [q.id]: [label] });
      setCountdown({ questionId: q.id, label, secondsLeft: 3 });
      return;
    }

    setPicks((prev) => {
      const cur = prev[q.id] ?? [];
      if (q.multi) {
        const next = cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label];
        return { ...prev, [q.id]: next };
      }
      return { ...prev, [q.id]: cur.includes(label) ? [] : [label] };
    });
  };

  const handleManualSubmit = () => {
    if (!onSubmit || !canAnswer || !hasAnySelection || isLockedForSubmit) return;
    void executeSubmit({ picks, note: note.trim() });
  };

  const handleRetry = () => {
    const payload = lastPayloadRef.current ?? { picks, note: note.trim() };
    void executeSubmit(payload);
  };

  // 已回答（事项离开待拍板）：收起为简洁一行
  if (answeredSummary) {
    return (
      <div
        className={cn("flex items-center justify-between gap-3 py-2 text-[13px] text-ink-2", className)}
        data-orca-decision-card="answered"
      >
        <span className="flex min-w-0 items-center gap-2">
          <Dot color="green" />
          <span className="truncate">已回答：{answeredSummary}</span>
        </span>
        {sessionHref && <SessionJumpLink href={sessionHref} />}
      </div>
    );
  }

  const showCollapseBtn = needsCollapse(decision.context, compact);
  const serverStatus = replyState?.status ?? "idle";

  return (
    <div
      className={cn("min-w-0", compact ? "space-y-2.5" : "space-y-3", className)}
      data-orca-decision-card="active"
      data-orca-decision-density={density}
    >
      {/* 头部状态与元信息 */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px] text-ink-3">
          <span className="inline-flex items-center gap-1.5 font-medium text-ink">
            <Dot color="orange" />
            <span>需要你拍板</span>
          </span>
          {meta}
        </div>
        {!canAnswer && (
          <span
            className="inline-flex items-center gap-1 text-[11.5px] text-ink-3"
            data-orca-decision-readonly
          >
            <Lock className="size-3 shrink-0" />
            {lockedReason}
          </span>
        )}
      </div>

      {title && (
        <div className={cn("break-words font-semibold tracking-[-0.01em] text-ink", compact ? "text-[13.5px]" : "text-[14.5px]")}>
          {title}
        </div>
      )}

      {/* 状态提示条（送达中 / 离线排队 / 已送达等待 Bot 确认 / 失败重试 / 变更刷新 / Bridge 需升级） */}
      {localStatus.kind === "upgrade_required" && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-y border-line bg-panel-soft px-3 py-2 text-[12.5px] text-ink-2"
          data-orca-decision-upgrade
        >
          <span className="inline-flex items-center gap-1.5">
            <Dot color="orange" />
            <span>{localStatus.message}</span>
          </span>
          <Link href="/settings/apps" className="text-[12px] font-medium text-link hover:underline">
            前往设置页升级 Bridge
          </Link>
        </div>
      )}

      {localStatus.kind === "conflict" && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-y border-line bg-panel-soft px-3 py-2 text-[12.5px] text-ink-2"
          data-orca-decision-conflict
        >
          <span className="inline-flex items-center gap-1.5">
            <Dot color="orange" />
            <span>{localStatus.message}</span>
          </span>
          {onRefresh && (
            <Button size="xs" variant="default" onClick={onRefresh}>
              <RefreshCw className="size-3" />
              立即刷新
            </Button>
          )}
        </div>
      )}

      {(localStatus.kind === "failed" || (localStatus.kind === "idle" && serverStatus === "failed")) && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-y border-line bg-panel-soft px-3 py-2 text-[12.5px] text-danger"
          data-orca-decision-failed
        >
          <span className="inline-flex min-w-0 items-center gap-1.5">
            <AlertCircle className="size-3.5 shrink-0" />
            <span className="min-w-0 break-words">
              送达失败：{localStatus.kind === "failed" ? localStatus.message : (replyState?.error || "执行异常")}
            </span>
          </span>
          {canAnswer && onSubmit && (
            <Button size="xs" variant="default" onClick={handleRetry} data-orca-decision-retry>
              <RefreshCw className="size-3" />
              重试
            </Button>
          )}
        </div>
      )}

      {(localStatus.kind === "queued_offline" || (localStatus.kind === "idle" && serverStatus === "queued_offline")) && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-y border-line bg-panel-soft px-3 py-2 text-[12.5px] text-ink-2"
          data-orca-decision-queued-offline
        >
          <span className="inline-flex items-center gap-1.5">
            <Dot color="orange" />
            <span>主机离线，已排队，上线后自动送达</span>
          </span>
          {sessionHref && <SessionJumpLink href={sessionHref} />}
        </div>
      )}

      {(localStatus.kind === "delivering" || (localStatus.kind === "idle" && serverStatus === "delivering")) && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-y border-line bg-panel-soft px-3 py-2 text-[12.5px] text-ink-2"
          data-orca-decision-delivering
        >
          <span className="inline-flex items-center gap-1.5">
            <Loader2 className="size-3.5 shrink-0 animate-spin text-ink-3" />
            <span className="oa-shimmer-text font-medium">正在送达 Bot 会话…</span>
          </span>
          {sessionHref && <SessionJumpLink href={sessionHref} />}
        </div>
      )}

      {localStatus.kind === "idle" && serverStatus === "delivered" && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-y border-line bg-panel-soft px-3 py-2 text-[12.5px] text-ink-2"
          data-orca-decision-delivered
        >
          <span className="inline-flex items-center gap-1.5">
            <Dot color="green" />
            <span>已送达，等待 Bot 确认</span>
          </span>
          {sessionHref && <SessionJumpLink href={sessionHref} />}
        </div>
      )}

      {/* 背景说明（Markdown 渲染，超长可折叠展开全文） */}
      {decision.context && (
        <div className="border-t border-line pt-2.5" data-orca-decision-context>
          <div
            className={cn(
              "min-w-0 overflow-hidden break-words text-[13.5px] leading-relaxed text-ink-2 [overflow-wrap:anywhere]",
              showCollapseBtn && !expandedContext && (compact ? "max-h-[5.5rem]" : "max-h-[12.5rem]"),
            )}
          >
            <SimpleMarkdown source={decision.context} compact />
          </div>
          {showCollapseBtn && (
            <button
              type="button"
              onClick={() => setExpandedContext((v) => !v)}
              className="mt-1 inline-flex items-center gap-1 text-[12px] font-medium text-ink-3 transition-colors duration-instant hover:text-ink"
              data-orca-decision-expand-context
            >
              {expandedContext ? (
                <>
                  <ChevronUp className="size-3.5" />
                  收起背景
                </>
              ) : (
                <>
                  <ChevronDown className="size-3.5" />
                  展开全文
                </>
              )}
            </button>
          )}
        </div>
      )}

      {/* 子问题与完整选项列表（物理 1px 细线分隔，零多层嵌套白卡） */}
      {questions.length > 0 && (
        <div className="divide-y divide-line border-t border-line" data-orca-decision-questions>
          {questions.map((q, qi) => {
            const chosen = picks[q.id] ?? [];
            return (
              <div
                key={q.id}
                className={cn(compact ? "py-2.5" : "py-3")}
                data-orca-decision-question={q.id}
              >
                {(q.prompt || questions.length > 1) && (
                  <div className="mb-2 flex items-baseline justify-between gap-3">
                    <div className="flex min-w-0 items-baseline gap-2 text-[13.5px] font-medium text-ink">
                      <span className="shrink-0 font-mono text-[12px] tabular-nums text-ink-3">
                        {qi + 1}
                      </span>
                      <span className="min-w-0 break-words [overflow-wrap:anywhere]">
                        {q.prompt || `问题 ${qi + 1}`}
                      </span>
                    </div>
                    <span className="shrink-0 text-[11.5px] text-ink-4">
                      {q.multi ? "可多选" : "单选"}
                    </span>
                  </div>
                )}

                {q.options.length > 0 && (
                  <div className="divide-y divide-line border-y border-line">
                    {q.options.map((opt) => {
                      const selected = chosen.includes(opt.label);
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          disabled={isLockedForSubmit}
                          onClick={() => handleToggleOption(q, opt.label)}
                          aria-pressed={selected}
                          data-orca-decision-option={opt.label}
                          data-orca-option={`${q.id}:${opt.label}`}
                          className={cn(
                            "oa-row-hover flex w-full items-start gap-2.5 px-2.5 py-2 text-left transition-colors duration-instant",
                            selected && "bg-active",
                            isLockedForSubmit && "cursor-not-allowed opacity-75",
                          )}
                        >
                          {/* 单选圆圈 / 多选复选框 */}
                          {q.multi ? (
                            <span
                              aria-hidden
                              className={cn(
                                "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-[4px] border transition-colors duration-instant",
                                selected
                                  ? "border-brand bg-brand text-white"
                                  : "border-line-strong bg-canvas",
                              )}
                            >
                              {selected && <Check className="size-3" strokeWidth={2.5} />}
                            </span>
                          ) : (
                            <span
                              aria-hidden
                              className={cn(
                                "mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border transition-colors duration-instant",
                                selected
                                  ? "border-brand bg-brand"
                                  : "border-line-strong bg-canvas",
                              )}
                            >
                              {selected && <span className="size-1.5 rounded-full bg-canvas" />}
                            </span>
                          )}

                          <span className="min-w-0 flex-1">
                            <span className="flex flex-wrap items-center justify-between gap-x-2 gap-y-0.5">
                              <span
                                className={cn(
                                  "min-w-0 break-words text-[13.5px] text-ink [overflow-wrap:anywhere]",
                                  selected && "font-medium",
                                )}
                              >
                                {opt.label}
                              </span>
                              {opt.recommended && (
                                <span
                                  className="inline-flex shrink-0 items-center gap-1 text-[11.5px] text-ink-3"
                                  data-orca-decision-recommended
                                >
                                  <Dot color="green" />
                                  推荐
                                </span>
                              )}
                            </span>
                            {opt.detail && (
                              <span
                                className="mt-1 block whitespace-pre-wrap break-words text-[12.5px] leading-relaxed text-ink-3 [overflow-wrap:anywhere]"
                                data-orca-decision-option-detail
                              >
                                {opt.detail}
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* 单子问题点选 3 秒可撤销倒计时条 */}
      {countdown && canAnswer && (
        <div
          className="flex flex-wrap items-center justify-between gap-2 border-y border-line bg-panel-soft px-3 py-2 text-[12.5px] text-ink"
          data-orca-decision-countdown
        >
          <span className="min-w-0 truncate">
            <span className="font-mono font-medium tabular-nums">{countdown.secondsLeft}</span> 秒后提交「{countdown.label}」
            {note.trim() ? "（附补充说明）" : ""}
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="xs"
              variant="ghost"
              onClick={() => setCountdown(null)}
              data-orca-decision-undo
            >
              <Undo2 className="size-3" />
              撤销
            </Button>
            <Button
              size="xs"
              variant="primary"
              onClick={() => {
                const targetPicks = { [countdown.questionId]: [countdown.label] };
                void executeSubmit({ picks: targetPicks, note: note.trim() });
              }}
              data-orca-decision-submit-now
            >
              立即提交
            </Button>
          </div>
        </div>
      )}

      {/* 底部补充说明 + 提交栏（有权限时渲染；移动端贴底避开安全区） */}
      {canAnswer && (
        <div
          className={cn(
            "space-y-2.5 border-t border-line pt-2.5",
            "max-md:pb-[env(safe-area-inset-bottom,0px)]",
          )}
        >
          <Textarea
            rows={compact ? 1 : 2}
            value={note}
            disabled={isLockedForSubmit}
            maxLength={4000}
            onChange={(e) => {
              setNote(e.target.value);
              if (countdown) setCountdown(null);
            }}
            placeholder={
              questions.length === 0
                ? "输入你的回复…"
                : "补充说明（可选）…"
            }
            className="min-h-[34px] text-[13px]"
            data-orca-decision-note
          />

          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 text-[12px] text-ink-3">
              {questions.length > 1 ? (
                <span>
                  已选{" "}
                  <span className="font-mono font-medium tabular-nums text-ink">
                    {answeredQuestionCount}/{questions.length}
                  </span>
                  {answeredQuestionCount < questions.length && (
                    <span className="ml-1.5 text-ink-4">· 未选的问题会保持待拍板</span>
                  )}
                </span>
              ) : isSingleQuickQuestion ? (
                <span className="text-ink-4">点选选项可 3 秒快捷提交，或填好补充说明后点击提交</span>
              ) : null}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {sessionHref && <SessionJumpLink href={sessionHref} />}
              {extraActions?.({
                picks,
                note: note.trim(),
                busy: effectiveBusy,
                resetLocalError: () => setLocalStatus({ kind: "idle" }),
              })}
              {!hideDefaultSubmit && onSubmit && (
                <Button
                  size="sm"
                  variant="primary"
                  loading={effectiveBusy}
                  disabled={!hasAnySelection || isLockedForSubmit}
                  onClick={handleManualSubmit}
                  data-orca-decision-submit
                >
                  <Send className="size-3.5" />
                  {questions.length === 0 ? "回复" : "提交拍板"}
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
