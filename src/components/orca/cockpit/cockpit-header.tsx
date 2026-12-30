"use client";

/**
 * 研发协同舱顶部：实时工作实况头 + 四步进度步进条 + 阶段脉冲 + 快捷操作。
 * 已转交 Orca 后进展都在话题里，这里只留标题、Bot、仓库、话题标题与两个入口，不写状态、不画流程条。
 */
import { useEffect, useState } from "react";
import {
  AlertCircle,
  ArrowUpRight,
  Bot,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  GitBranch,
  Loader2,
  Lock,
  MessageSquareText,
  RotateCcw,
  Square,
} from "lucide-react";
import { cancelOrcaRunAction, retryOrcaRunAction } from "@/app/(app)/orca/actions";
import { ORCA_RUN_STATUS_META, type OrcaRunStatus } from "@/lib/orca/types";
import { fmtDuration, orcaRunStepperState } from "@/lib/orca/v3/ui-shared";
import { HIDDEN_VISIBLE_BOT_ID } from "@/lib/orca/visible-bot-shared";
import { StatusBadge } from "@/components/ui/badge";
import { Button, LinkButton } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { cn } from "@/lib/utils";
import { fmtShort, type CockpitCtx } from "./cockpit-context";

function isRunningStatus(status: OrcaRunStatus): boolean {
  return ["QUEUED", "PLANNING", "DEVELOPING", "QA_REVIEWING", "CHANGES_REQUESTED", "MERGING"].includes(status);
}

/** 已运行时长：每 15s  tick 一次，mono tabular-nums。 */
function TickingDuration({ startedAt }: { startedAt: string | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, []);
  if (!startedAt) return <span className="text-ink-4">—</span>;
  const ms = Math.max(0, now - new Date(startedAt).getTime());
  return <span className="font-mono tabular-nums">{fmtDuration(ms)}</span>;
}

function LiveField({ label, children, className }: { label: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-w-0 items-baseline gap-1.5 text-[12px]", className)}>
      <span className="shrink-0 text-ink-4">{label}</span>
      <span className="min-w-0 break-all text-ink-2 [overflow-wrap:anywhere]">{children}</span>
    </div>
  );
}

export function CockpitHeader({ ctx }: { ctx: CockpitCtx }) {
  const { runData, taskId, pending, execAction, reloadRun, setViewerSessionId, sessionLinks } = ctx;
  const [execOpen, setExecOpen] = useState(false);
  const exec = runData.execution;
  const steps = orcaRunStepperState(runData.status);
  const handedOff = runData.status === "HANDED_OFF";
  const modeLabel = runData.workMode === "BOT_LED" ? "Bot 主导" : "直驱 Worker";

  return (
    <div className="min-w-0 border-b border-line bg-panel-soft px-4 py-3" data-orca-cockpit-header>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
          <Bot className="size-4 shrink-0 text-ink" />
          <span className="text-[14px] font-semibold text-ink">Orca 研发协同舱</span>
          {!handedOff && (
            <>
              <StatusBadge map={ORCA_RUN_STATUS_META} value={runData.status} />
              <span className="text-[11.5px] text-ink-3" data-orca-cockpit-mode>
                {modeLabel}
              </span>
            </>
          )}
          {!(handedOff && runData.assignedBotId === HIDDEN_VISIBLE_BOT_ID) && (
            <span className="inline-flex max-w-full items-center gap-1 rounded-[5px] border border-line bg-canvas px-1.5 py-0.5 text-[11.5px] text-ink-2">
              {runData.assignedBot.name}
            </span>
          )}
          <span className="inline-flex min-w-0 max-w-full items-start gap-1 break-all font-mono text-[11.5px] text-ink-3 [overflow-wrap:anywhere]">
            <GitBranch className="mt-0.5 size-3 shrink-0 text-ink-4" />
            <span className="min-w-0 break-all [overflow-wrap:anywhere]">
              {runData.targetRepo.displayName}@{runData.workBranch || runData.baseBranch}
            </span>
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {!runData.canApproveOrMerge && !handedOff && (
            <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-3" data-orca-readonly-lock>
              <Lock className="size-3" />
              仅项目管理员或任务创建人可操作
            </span>
          )}
          {sessionLinks.length > 0 && !handedOff && (
            <Button size="xs" variant="default" onClick={() => setViewerSessionId(sessionLinks[0].id)} data-orca-view-session>
              <MessageSquareText className="size-3" />
              查看完整会话记录
            </Button>
          )}
          {["FAILED", "CANCELED", "DRAFT"].includes(runData.status) && runData.canApproveOrMerge && (
            <Button
              size="xs"
              variant="primary"
              loading={pending}
              onClick={() =>
                execAction(() => retryOrcaRunAction(taskId), {
                  success: "已重新入队触发 Orca 执行",
                  onSuccess: () => void reloadRun(),
                })
              }
              data-orca-retry-run
            >
              <RotateCcw className="size-3" />
              {runData.status === "DRAFT" ? "立即触发" : "一键重试"}
            </Button>
          )}
          {isRunningStatus(runData.status) && runData.canApproveOrMerge && (
            <ConfirmButton
              size="xs"
              variant="ghost"
              danger
              title="中止当前 Orca 自动研发流程？"
              description="将取消排队中的指令并请求停止活跃 Worker，已有方案与提交记录会保留。"
              confirmText="确认中止"
              onConfirm={() =>
                execAction(() => cancelOrcaRunAction(taskId), {
                  success: "已中止 Orca 自动研发流程",
                  onSuccess: () => void reloadRun(),
                })
              }
            >
              <Square className="size-3" />
              中止
            </ConfirmButton>
          )}
        </div>
      </div>

      {/* 执行详情（宿主机 / 工作区 / 分支 / 基座默认折叠） */}
      {exec && !handedOff && (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setExecOpen((v) => !v)}
            className="oa-row-hover inline-flex items-center gap-1 rounded-[5px] px-1 py-0.5 text-[12px] text-ink-3 hover:text-ink"
            data-orca-exec-details-toggle
          >
            {execOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            <span>执行详情</span>
            {!execOpen && exec.currentTool && (
              <span className="ml-1 font-mono text-[11px] text-ink-4">· {exec.currentTool}</span>
            )}
          </button>
          {execOpen && (
            <div className="mt-2 grid min-w-0 grid-cols-2 gap-x-3 gap-y-1 border-t border-line pt-2 sm:grid-cols-3" data-orca-live-exec>
              <LiveField label="执行主机">
                {exec.instanceOnline === false && <span className="mr-1 inline-block size-[7px] rounded-full bg-[var(--dot-gray)]" />}
                {exec.instanceOnline === true && <span className="mr-1 inline-block size-[7px] rounded-full bg-[var(--dot-teal)]" />}
                {exec.instanceName ?? "—"}
              </LiveField>
              <LiveField label="工作区">{exec.workspaceName ?? "—"}</LiveField>
              <LiveField label="分支" className="col-span-2 sm:col-span-1">
                <span className="font-mono">{exec.branch ?? runData.workBranch ?? runData.baseBranch}</span>
              </LiveField>
              <LiveField label="基座">
                <span className="font-mono">{exec.agent ?? "—"}</span>
              </LiveField>
              <LiveField label="已运行">
                <TickingDuration startedAt={exec.startedAt} />
              </LiveField>
              <LiveField label="当前工具">
                <span className="font-mono">{exec.currentTool ?? "—"}</span>
              </LiveField>
              {exec.lastSaid && (
                <div className="col-span-2 flex min-w-0 items-baseline gap-1.5 text-[12px] sm:col-span-3">
                  <span className="shrink-0 text-ink-4">最近进展</span>
                  <span className="line-clamp-2 min-w-0 break-all text-ink-2 [overflow-wrap:anywhere]">{exec.lastSaid}</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* 四步进度步进条 */}
      {!handedOff && (
        <div className="mt-3 grid grid-cols-2 gap-1.5 sm:grid-cols-4" data-orca-stepper>
          {steps.map((st) => (
            <div
              key={st.key}
              className={cn(
                "flex items-center gap-1.5 rounded-[6px] border px-2 py-1 text-[11.5px] transition-colors duration-instant",
                st.state === "done" && "border-line bg-canvas text-ink",
                st.state === "current" && "border-brand bg-canvas font-medium text-ink",
                st.state === "todo" && "border-transparent bg-transparent text-ink-4",
              )}
            >
              <span
                className={cn(
                  "inline-block size-[7px] shrink-0 rounded-full",
                  st.state === "done" ? "bg-[var(--dot-teal)]" : st.state === "current" ? "bg-[var(--dot-violet)]" : "bg-[var(--dot-gray)]",
                )}
              />
              <span className="truncate">{st.label}</span>
            </div>
          ))}
        </div>
      )}

      {/* 已转交 Orca：话题标题、打开话题、再发一轮（只有看得到这只 Bot 的人有 handoff） */}
      {runData.handoff && (
        <div className="mt-3 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2.5 border-t border-line pt-3" data-orca-handoff>
          <div className="min-w-0 flex-1 basis-[240px] break-words text-[13.5px] font-medium text-ink [overflow-wrap:anywhere]">{runData.handoff.topicTitle || "Orca 话题"}</div>
          <div className="flex flex-wrap items-center gap-1.5">
            {runData.canApproveOrMerge && (
              <Button
                size="sm"
                loading={pending}
                onClick={() =>
                  execAction(() => retryOrcaRunAction(taskId), {
                    success: "已再发一轮，稍后会在 Orca 开新话题",
                    onSuccess: () => void reloadRun(),
                  })
                }
                data-orca-retry-run
              >
                <RotateCcw className="size-3" />
                再发一轮
              </Button>
            )}
            <LinkButton size="sm" variant="primary" href={runData.handoff.href} data-orca-handoff-open>
              打开话题
              <ArrowUpRight className="size-3.5" />
            </LinkButton>
          </div>
        </div>
      )}

      {/* 实时阶段进度脉冲栏 */}
      {runData.statusText && !handedOff && (
        <div className="mt-2.5 flex min-w-0 items-center gap-2 text-[12.5px] text-ink-2" data-orca-status-text>
          {isRunningStatus(runData.status) ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-[var(--dot-violet)]" />
          ) : runData.status === "FAILED" ? (
            <AlertCircle className="size-3.5 shrink-0 text-[var(--dot-red)]" />
          ) : runData.status === "MERGED" ? (
            <CheckCircle2 className="size-3.5 shrink-0 text-[var(--dot-teal)]" />
          ) : (
            <Clock className="size-3.5 shrink-0 text-ink-4" />
          )}
          <span className={cn("min-w-0 flex-1 break-words [overflow-wrap:anywhere]", isRunningStatus(runData.status) && "oa-shimmer-text font-medium")}>
            {runData.statusText}
          </span>
          {runData.statusUpdatedAt && (
            <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4" suppressHydrationWarning>{fmtShort(runData.statusUpdatedAt)}</span>
          )}
        </div>
      )}

      {runData.status === "FAILED" && runData.lastError && (
        <div className="mt-2 break-words rounded-[7px] border border-danger/30 bg-danger/5 px-3 py-2 text-[12.5px] text-danger [overflow-wrap:anywhere]">
          {runData.lastError}
        </div>
      )}
    </div>
  );
}
