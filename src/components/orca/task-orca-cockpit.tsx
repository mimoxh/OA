"use client";

/**
 * 任务详情页 & 任务抽屉内嵌「Orca 研发协同舱」（Phase 2 核心界面）。
 *
 * 严格遵循「静简动奢 · 曜石冷银（Obsidian Slate）」规范：
 * - 单层清晰 1px 细线结构，零多层嵌套卡片、零毛玻璃、零糖果胶囊、零长按充能；
 * - 所有编号/版本/Commit SHA/时间强制 font-mono tabular-nums；
 * - 拍板确认、提交方案反馈、打回修改、接受合并 PR、中止流程前后端双重硬锁死仅限「项目管理员（或超管）+ 任务创建人」。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import {
  AlertCircle,
  Bot,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  ExternalLink,
  GitBranch,
  GitCommitHorizontal,
  GitMerge,
  GitPullRequest,
  History,
  Loader2,
  Lock,
  MessageSquareText,
  Play,
  RotateCcw,
  Send,
  ShieldCheck,
  Sparkles,
  Square,
  Users,
} from "lucide-react";
import {
  approvePlanAndDevelopAction,
  cancelOrcaRunAction,
  dispatchTaskToOrcaAction,
  requestBotConsultAction,
  requestChangesOnPrAction,
  requestMergePrAction,
  retryOrcaRunAction,
  submitPlanFeedbackAction,
} from "@/app/(app)/orca/actions";
import {
  BOT_ROLE_META,
  ORCA_MERGE_STRATEGIES,
  ORCA_MERGE_STRATEGY_LABELS,
  ORCA_QA_VERDICT_META,
  ORCA_RUN_STATUS_META,
  type OrcaExecutionMode,
  type OrcaMergeStrategy,
  type OrcaRunStatus,
  type ProjectOrcaDispatchOptionsDTO,
  type TaskOrcaRunDTO,
} from "@/lib/orca/types";
import { subscribeRealtime } from "@/components/realtime/provider";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { SessionReader } from "@/components/orca/session-reader";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";

const STEPS = [
  { key: "dispatch", label: "1. 派单与摸底" },
  { key: "plan", label: "2. 需求完善与拍板" },
  { key: "dev", label: "3. Worker 编码 + QA" },
  { key: "pr", label: "4. PR 评审与合并回收" },
] as const;

function activeStepIndex(status: OrcaRunStatus): number {
  switch (status) {
    case "DRAFT":
    case "QUEUED":
      return 0;
    case "PLANNING":
    case "AWAITING_APPROVAL":
      return 1;
    case "DEVELOPING":
    case "QA_REVIEWING":
    case "CHANGES_REQUESTED":
      return 2;
    case "PR_READY":
    case "DONE":
    case "MERGING":
    case "MERGED":
      return 3;
    default:
      return 0;
  }
}

function isRunningStatus(status: OrcaRunStatus): boolean {
  return ["QUEUED", "PLANNING", "DEVELOPING", "QA_REVIEWING", "CHANGES_REQUESTED", "MERGING"].includes(status);
}

function fmtShort(iso: string | null | undefined) {
  if (!iso) return "—";
  return iso.replace("T", " ").slice(0, 16);
}

export function TaskOrcaCockpit({
  taskId,
  initialRun,
  dispatchOptions,
}: {
  taskId: string;
  initialRun: TaskOrcaRunDTO | null;
  dispatchOptions: ProjectOrcaDispatchOptionsDTO | null;
}) {
  const router = useRouter();
  const { run: execAction, pending } = useAction();
  const initialKey = `${initialRun?.id ?? "none"}:${initialRun?.updatedAt ?? "none"}`;
  const [liveState, setLiveState] = useState<{ key: string; data: TaskOrcaRunDTO | null } | null>(null);
  const runData = liveState && liveState.key === initialKey ? liveState.data : initialRun;

  const reloadRun = useCallback(async () => {
    try {
      const r = await fetch(`/api/orca/tasks/${encodeURIComponent(taskId)}`, { cache: "no-store" });
      if (!r.ok) return;
      const d = (await r.json()) as { run?: TaskOrcaRunDTO | null };
      if (d.run !== undefined) setLiveState({ key: initialKey, data: d.run });
    } catch {
      // ignore transient network failure
    }
  }, [taskId, initialKey]);

  // 实时订阅 orca.run.updated 立即刷新研发舱与父任务页面
  useEffect(() => {
    return subscribeRealtime((ev) => {
      if (ev.type === "orca.run.updated" && ev.taskId === taskId) {
        void reloadRun();
        router.refresh();
      }
    });
  }, [taskId, reloadRun, router]);

  // 运行态温和兜底轮询（3.5s），防止断连时进度条停滞
  const isActive = runData ? isRunningStatus(runData.status) || runData.pendingCommandCount > 0 : false;
  useEffect(() => {
    if (!isActive) return;
    const timer = setInterval(() => {
      void reloadRun();
    }, 3500);
    return () => clearInterval(timer);
  }, [isActive, reloadRun]);

  // ── 初始派单表单状态（尚未建立 TaskOrcaRun 时显示） ──
  const primaryRepo = dispatchOptions?.repos.find((r) => r.isPrimary) ?? dispatchOptions?.repos[0];
  const primaryBot = dispatchOptions?.bots.find((b) => b.isPrimary) ?? dispatchOptions?.bots[0];
  const [dispatchOpen, setDispatchOpen] = useState(false);
  const [dRepoId, setDRepoId] = useState(primaryRepo?.id ?? "");
  const [dBotId, setDBotId] = useState(primaryBot?.id ?? "");
  const [dBranch, setDBranch] = useState(primaryRepo?.targetBranch ?? "main");
  const [dMode, setDMode] = useState<OrcaExecutionMode>(primaryRepo?.defaultExecutionMode ?? "PLAN_FIRST");
  const [dNotes, setDNotes] = useState("");

  // ── 方案版本与决策问答状态 ──
  const [selectedPlanVer, setSelectedPlanVer] = useState<number | null>(null);
  const [selectedOptions, setSelectedOptions] = useState<Record<string, string[]>>({});
  const [questionNotes, setQuestionNotes] = useState<Record<string, string>>({});
  const [extraFeedback, setExtraFeedback] = useState("");

  // ── 多 Bot 专项会诊状态 ──
  const [consultBotId, setConsultBotId] = useState<string | null>(null);
  const [consultPrompt, setConsultPrompt] = useState("");

  // ── PR 合并 / 打回修改状态 ──
  const [mergeStrategy, setMergeStrategy] = useState<OrcaMergeStrategy>("squash");
  const [changesOpen, setChangesOpen] = useState(false);
  const [changesFeedback, setChangesFeedback] = useState("");

  // ── 完整会话阅读弹窗 & 折叠时间线 ──
  const [viewerSessionId, setViewerSessionId] = useState<string | null>(null);
  const [eventsOpen, setEventsOpen] = useState(false);

  const activeQuestions = useMemo(() => runData?.questions ?? [], [runData?.questions]);
  const getPickedOptions = (q: (typeof activeQuestions)[number]) => {
    if (selectedOptions[q.id] !== undefined) return selectedOptions[q.id];
    const rec = q.options.filter((o) => o.recommended).map((o) => o.label);
    return rec.length > 0 ? (q.multi ? rec : [rec[0]]) : [];
  };

  // 插件关闭或项目未绑定 Orca 且无历史 Run：完全不渲染
  if (!runData && (!dispatchOptions || !dispatchOptions.enabled || !dispatchOptions.bound)) {
    return null;
  }

  // 尚未发起自动研发流程：呈现紧凑入口条
  if (!runData) {
    if (!dispatchOptions?.canDispatch || !dispatchOptions.bots.length) return null;
    const submitDispatch = () => {
      if (!dRepoId || !dBotId) return;
      void execAction(
        () =>
          dispatchTaskToOrcaAction({
            taskId,
            targetRepoId: dRepoId,
            assignedBotId: dBotId,
            baseBranch: dBranch.trim() || undefined,
            executionMode: dMode,
            acceptanceNotes: dNotes.trim() || null,
            startNow: true,
          }),
        {
          success: "已派单给 Orca 专职研发团队",
          onSuccess: () => {
            setDispatchOpen(false);
            void reloadRun();
          },
        },
      );
    };

    return (
      <section className="mt-6 rounded-[10px] border border-line bg-panel-soft/70 px-4 py-3.5" data-task-orca-cockpit="empty">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[13.5px] font-medium text-ink">
            <Bot className="size-4 text-ink-2" />
            <span>Orca 研发协同</span>
            <span className="text-[12px] font-normal text-ink-3">点名指派本项目专职 Bot 自动摸底规划并闭环交付 PR</span>
          </div>
          <Button
            size="xs"
            variant={dispatchOpen ? "ghost" : "primary"}
            onClick={() => setDispatchOpen((v) => !v)}
            data-task-orca-start-dispatch
          >
            <Play className="size-3" />
            {dispatchOpen ? "收起配置" : "派单给 Orca 研发"}
          </Button>
        </div>

        {dispatchOpen && (
          <div className="mt-3 space-y-3 border-t border-line pt-3">
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <Field label="专职研发 Bot" required>
                <Select value={dBotId} onChange={(e) => setDBotId(e.target.value)} data-orca-cockpit-bot>
                  {dispatchOptions.bots.map((b) => (
                    <option key={b.id} value={b.id}>
                      Orca · {b.name}（{BOT_ROLE_META[b.roleTag].label}
                      {b.isPrimary ? " · 主责" : ""}）
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="目标代码仓库" required>
                <Select
                  value={dRepoId}
                  onChange={(e) => {
                    const id = e.target.value;
                    setDRepoId(id);
                    const matched = dispatchOptions.repos.find((r) => r.id === id);
                    if (matched) {
                      setDBranch(matched.targetBranch);
                      setDMode(matched.defaultExecutionMode);
                    }
                  }}
                  data-orca-cockpit-repo
                >
                  {dispatchOptions.repos.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.displayName}（{r.hostName}）
                    </option>
                  ))}
                </Select>
              </Field>
              <Field label="基线分支">
                <Input value={dBranch} onChange={(e) => setDBranch(e.target.value)} className="font-mono text-[13px]" />
              </Field>
              <Field label="执行模式">
                <Select value={dMode} onChange={(e) => setDMode(e.target.value as OrcaExecutionMode)}>
                  <option value="PLAN_FIRST">先完善需求与规划待我确认（推荐）</option>
                  <option value="DIRECT_DEVELOP">免确认直接开发提 PR</option>
                </Select>
              </Field>
            </div>
            <Field label="补充验收要求（可选）">
              <Input
                value={dNotes}
                onChange={(e) => setDNotes(e.target.value)}
                placeholder="自动携带本任务云文档与参考附件，此处可补充特殊验收约束…"
              />
            </Field>
            <div className="flex justify-end gap-2">
              <Button size="sm" onClick={() => setDispatchOpen(false)}>
                取消
              </Button>
              <Button size="sm" variant="primary" loading={pending} onClick={submitDispatch} data-orca-cockpit-confirm-dispatch>
                启动 Orca 研发
              </Button>
            </div>
          </div>
        )}
      </section>
    );
  }

  // ── 已有 TaskOrcaRun：渲染完整四步研发协同舱 ──
  const stepIdx = activeStepIndex(runData.status);
  const currentRevision =
    runData.planRevisions.find((r) => r.version === (selectedPlanVer ?? runData.currentPlanVersion)) ??
    runData.planRevisions[runData.planRevisions.length - 1] ??
    null;
  const shownSpec = currentRevision?.refinedSpecMarkdown ?? runData.refinedSpecMarkdown;
  const shownPlan = currentRevision?.planMarkdown ?? runData.planMarkdown;
  const isViewingLatestPlan = !currentRevision || currentRevision.version === runData.currentPlanVersion;

  const buildDecisionPayload = () => ({
    answers: activeQuestions.map((q) => ({
      questionId: q.id,
      selected: getPickedOptions(q),
      note: questionNotes[q.id]?.trim() || null,
    })),
    extraFeedback: extraFeedback.trim() || null,
  });

  const toggleOption = (q: (typeof activeQuestions)[number], label: string) => {
    setSelectedOptions((prev) => {
      const cur = prev[q.id] !== undefined ? prev[q.id] : getPickedOptions(q);
      if (q.multi) {
        return { ...prev, [q.id]: cur.includes(label) ? cur.filter((x) => x !== label) : [...cur, label] };
      }
      return { ...prev, [q.id]: cur.includes(label) ? [] : [label] };
    });
  };

  const sessionLinks = [
    { label: "规划会话", id: runData.planSessionId },
    { label: "开发 Worker 会话", id: runData.devSessionId },
    { label: "独立 QA 会话", id: runData.qaSessionId },
    { label: "来源讨论会话", id: runData.sourceSessionId },
  ].filter((x): x is { label: string; id: string } => Boolean(x.id));

  const projectBots = dispatchOptions?.bots ?? [];

  return (
    <section
      className="mt-6 min-w-0 max-w-full overflow-hidden rounded-[10px] border border-line bg-white"
      data-task-orca-cockpit={runData.status}
    >
      {/* 1. 顶部标题栏 + 状态 + 快捷操作 */}
      <div className="min-w-0 border-b border-line bg-panel-soft px-4 py-3">
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <Bot className="size-4 shrink-0 text-ink" />
            <span className="text-[14px] font-semibold text-ink">Orca 研发协同舱</span>
            <StatusBadge map={ORCA_RUN_STATUS_META} value={runData.status} />
            <span className="inline-flex max-w-full items-center gap-1 rounded-[5px] border border-line bg-white px-1.5 py-0.5 text-[11.5px] text-ink-2">
              {runData.assignedBot.name}
            </span>
            <span className="inline-flex min-w-0 max-w-full items-start gap-1 break-all font-mono text-[11.5px] text-ink-3 [overflow-wrap:anywhere]">
              <GitBranch className="mt-0.5 size-3 shrink-0 text-ink-4" />
              <span className="min-w-0 break-all [overflow-wrap:anywhere]">
                {runData.targetRepo.displayName}@{runData.workBranch || runData.baseBranch}
              </span>
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            {sessionLinks.length > 0 && (
              <Button
                size="xs"
                variant="default"
                onClick={() => setViewerSessionId(sessionLinks[0].id)}
                data-orca-view-session
              >
                <MessageSquareText className="size-3" />
                查看完整会话记录
              </Button>
            )}
            {["FAILED", "CANCELED", "DRAFT"].includes(runData.status) && (runData.canApproveOrMerge || runData.canDispatch) && (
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

        {/* 四步进度步进条 */}
        <div className="mt-3 grid grid-cols-2 gap-1.5 sm:grid-cols-4" data-orca-stepper>
          {STEPS.map((st, idx) => {
            const done = runData.status === "MERGED" || idx < stepIdx;
            const current = runData.status !== "MERGED" && idx === stepIdx;
            return (
              <div
                key={st.key}
                className={cn(
                  "flex items-center gap-1.5 rounded-[6px] border px-2 py-1 text-[11.5px] transition-colors duration-[70ms]",
                  done && "border-line bg-white text-ink",
                  current && "border-brand bg-white font-medium text-ink",
                  !done && !current && "border-transparent bg-transparent text-ink-4",
                )}
              >
                <span
                  className={cn(
                    "inline-block size-[7px] shrink-0 rounded-full",
                    done ? "bg-[var(--dot-teal)]" : current ? "bg-[var(--dot-violet)]" : "bg-[var(--dot-gray)]",
                  )}
                />
                <span className="truncate">{st.label}</span>
              </div>
            );
          })}
        </div>

        {/* 实时阶段进度脉冲栏 */}
        {runData.statusText && (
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
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4">{fmtShort(runData.statusUpdatedAt)}</span>
            )}
          </div>
        )}

        {runData.status === "FAILED" && runData.lastError && (
          <div className="mt-2 break-words rounded-[7px] border border-danger/30 bg-danger/5 px-3 py-2 text-[12.5px] text-danger [overflow-wrap:anywhere]">
            {runData.lastError}
          </div>
        )}
      </div>

      <div className="min-w-0 divide-y divide-line">
        {/* 2. 阶段一 & 二：完善后需求规格、实施方案（支持 v1/v2 切换）与交互式待拍板决策卡 */}
        {(shownSpec || shownPlan || activeQuestions.length > 0) && (
          <div className="min-w-0 space-y-4 px-4 py-4" data-orca-plan-section>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-[13px] font-semibold text-ink">
                <Sparkles className="size-3.5 text-[var(--dot-violet)]" />
                <span>需求规格与实施方案</span>
                {runData.currentPlanVersion > 0 && (
                  <span className="font-mono text-[11.5px] tabular-nums text-ink-3">v{currentRevision?.version ?? runData.currentPlanVersion}</span>
                )}
              </div>
              {runData.planRevisions.length > 1 && (
                <div className="flex flex-wrap items-center gap-1" data-orca-plan-versions>
                  {runData.planRevisions.map((rev) => {
                    const active = (selectedPlanVer ?? runData.currentPlanVersion) === rev.version;
                    return (
                      <button
                        key={rev.version}
                        type="button"
                        onClick={() => setSelectedPlanVer(rev.version)}
                        className={cn(
                          "rounded-[6px] border px-2 py-0.5 font-mono text-[11.5px] tabular-nums transition-colors duration-[70ms]",
                          active ? "border-brand bg-brand text-white" : "border-line bg-white text-ink-3 hover:text-ink",
                        )}
                      >
                        v{rev.version}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {shownSpec && (
              <div className="min-w-0 space-y-1.5">
                <div className="text-[11.5px] font-medium text-ink-3">完善后的需求规格</div>
                <div className="min-w-0 overflow-x-auto break-words rounded-[8px] border border-line bg-panel-soft/60 px-3.5 py-2.5 text-[13.5px] text-ink [overflow-wrap:anywhere] [&_code]:break-all">
                  <SimpleMarkdown source={shownSpec} compact />
                </div>
              </div>
            )}

            {shownPlan && (
              <div className="min-w-0 space-y-1.5">
                <div className="text-[11.5px] font-medium text-ink-3">技术实施方案</div>
                <div className="min-w-0 overflow-x-auto break-words rounded-[8px] border border-line bg-white px-3.5 py-2.5 text-[13.5px] text-ink [overflow-wrap:anywhere] [&_code]:break-all">
                  <SimpleMarkdown source={shownPlan} compact />
                </div>
              </div>
            )}

            {/* 交互式待拍板决策卡 */}
            {isViewingLatestPlan && runData.status === "AWAITING_APPROVAL" && (
              <div className="space-y-3 rounded-[9px] border border-line-strong bg-panel-soft/70 p-3.5" data-orca-approval-box>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 text-[13px] font-semibold text-ink">
                    <span className="inline-block size-[7px] rounded-full bg-[var(--dot-amber)]" />
                    <span>方案已就绪，请拍板决策</span>
                  </div>
                  {!runData.canApproveOrMerge && (
                    <span className="inline-flex items-center gap-1 text-[11.5px] text-ink-3" data-orca-approval-locked>
                      <Lock className="size-3" />
                      仅项目管理员或任务创建人可拍板（当前只读）
                    </span>
                  )}
                </div>

                {activeQuestions.length > 0 && (
                  <div className="space-y-3">
                    {activeQuestions.map((q, qi) => {
                      const picked = getPickedOptions(q);
                      return (
                        <div key={q.id} className="rounded-[8px] border border-line bg-white p-3" data-orca-question={q.id}>
                          <div className="text-[13px] font-medium text-ink">
                            <span className="mr-1.5 font-mono text-[12px] tabular-nums text-ink-3">Q{qi + 1}.</span>
                            {q.question}
                            {q.multi && <span className="ml-1.5 text-[11px] font-normal text-ink-4">（可多选）</span>}
                          </div>
                          {q.options.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-1.5">
                              {q.options.map((opt) => {
                                const isPicked = picked.includes(opt.label);
                                return (
                                  <button
                                    key={opt.label}
                                    type="button"
                                    disabled={!runData.canApproveOrMerge || pending}
                                    onClick={() => toggleOption(q, opt.label)}
                                    data-orca-option={`${q.id}:${opt.label}`}
                                    className={cn(
                                      "oa-row-hover inline-flex items-center gap-1.5 rounded-[7px] border px-2.5 py-1.5 text-left text-[12.5px] transition-colors duration-[70ms]",
                                      isPicked
                                        ? "border-brand bg-brand text-white"
                                        : "border-line bg-panel-soft text-ink-2 hover:border-line-strong hover:text-ink",
                                      !runData.canApproveOrMerge && "cursor-not-allowed opacity-70",
                                    )}
                                  >
                                    {isPicked && <Check className="size-3 shrink-0" />}
                                    <span>{opt.label}</span>
                                    {opt.recommended && (
                                      <span
                                        className={cn(
                                          "rounded px-1 text-[10.5px]",
                                          isPicked ? "bg-white/20 text-white" : "bg-white text-ink-3",
                                        )}
                                      >
                                        推荐
                                      </span>
                                    )}
                                  </button>
                                );
                              })}
                            </div>
                          )}
                          {runData.canApproveOrMerge && (
                            <Input
                              value={questionNotes[q.id] ?? ""}
                              onChange={(e) => setQuestionNotes((prev) => ({ ...prev, [q.id]: e.target.value }))}
                              placeholder="对此问题的补充说明（可选）…"
                              className="mt-2 h-8 text-[12.5px]"
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {runData.canApproveOrMerge ? (
                  <>
                    <Textarea
                      rows={2}
                      value={extraFeedback}
                      onChange={(e) => setExtraFeedback(e.target.value)}
                      placeholder="补充意见、边界约束或给开发 Worker 的额外说明（可选）…"
                      data-orca-plan-extra-feedback
                    />
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <Button
                        size="sm"
                        variant="default"
                        loading={pending}
                        onClick={() =>
                          execAction(() => submitPlanFeedbackAction(taskId, buildDecisionPayload()), {
                            success: "已提交反馈，正在让 Bot 更新下一版方案",
                            onSuccess: () => {
                              setExtraFeedback("");
                              void reloadRun();
                            },
                          })
                        }
                        data-orca-submit-feedback
                      >
                        仅提交回复，让 Bot 更新方案
                      </Button>
                      <Button
                        size="sm"
                        variant="primary"
                        loading={pending}
                        onClick={() =>
                          execAction(() => approvePlanAndDevelopAction(taskId, buildDecisionPayload()), {
                            success: "方案已拍板确认，正在派发隔离 Worktree Worker 开始开发",
                            onSuccess: () => {
                              setExtraFeedback("");
                              void reloadRun();
                              router.refresh();
                            },
                          })
                        }
                        data-orca-approve-plan
                      >
                        <Check className="size-3.5" />
                        确认方案，派发 Worker 开始开发
                      </Button>
                    </div>
                  </>
                ) : (
                  <div className="flex items-center gap-2 rounded-[7px] border border-line bg-white px-3 py-2 text-[12.5px] text-ink-3" data-orca-readonly-lock-banner>
                    <Lock className="size-3.5 shrink-0" />
                    <span>当前账号不是该项目的管理员，也不是该任务的创建人，无法拍板方案或派发开发。</span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* 3. 阶段三 & 四：PR 与研发产出物交付舱 + 接受合并 / 打回修改 */}
        {(runData.prUrl || runData.prNumber || runData.commits.length > 0 || runData.qaVerdict || runData.mergeCommitSha) && (
          <div className="min-w-0 space-y-3.5 px-4 py-4" data-orca-pr-section>
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 flex-wrap items-center gap-2 text-[13px] font-semibold text-ink">
                <GitPullRequest className="size-4 shrink-0 text-ink-2" />
                <span>PR 与研发产出物交付</span>
                {runData.prState && (
                  <Badge color={runData.prState === "MERGED" ? "green" : runData.prState === "OPEN" ? "purple" : "gray"}>
                    {runData.prState}
                  </Badge>
                )}
                {runData.qaVerdict && <StatusBadge map={ORCA_QA_VERDICT_META} value={runData.qaVerdict} />}
              </div>
              {runData.prUrl && (
                <a
                  href={runData.prUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-orca-pr-link
                  className="inline-flex max-w-full items-center gap-1 break-all text-[12.5px] font-medium text-link hover:underline"
                >
                  {runData.prNumber ? `打开 PR #${runData.prNumber}` : "查看 / 创建 PR"}
                  <ExternalLink className="size-3.5 shrink-0" />
                </a>
              )}
            </div>

            <div className="grid min-w-0 max-w-full grid-cols-1 gap-2 rounded-[8px] border border-line bg-panel-soft/70 p-3 text-[12.5px] sm:grid-cols-2">
              <div className="min-w-0 break-all [overflow-wrap:anywhere]">
                <span className="text-ink-3">分支：</span>
                <code className="break-all font-mono text-ink [overflow-wrap:anywhere]">{runData.workBranch || "—"}</code>
                <span className="mx-1 text-ink-4">→</span>
                <code className="break-all font-mono text-ink-2 [overflow-wrap:anywhere]">{runData.baseBranch}</code>
              </div>
              {runData.mergeCommitSha && (
                <div className="min-w-0 break-all [overflow-wrap:anywhere]" data-orca-merge-commit>
                  <span className="text-ink-3">合并提交：</span>
                  <code className="break-all font-mono tabular-nums text-ink">{runData.mergeCommitSha.slice(0, 10)}</code>
                  {runData.worktreeCleaned && (
                    <span className="ml-2 inline-flex items-center gap-1 text-[11.5px] text-[var(--dot-teal)]" data-orca-worktree-cleaned>
                      <CheckCircle2 className="size-3 shrink-0" />
                      临时 Worktree 已清理
                    </span>
                  )}
                </div>
              )}
              {runData.testSummary && (
                <div className="min-w-0 break-words sm:col-span-2 [overflow-wrap:anywhere]">
                  <span className="text-ink-3">测试摘要：</span>
                  <span className="text-ink-2">{runData.testSummary}</span>
                </div>
              )}
              {runData.qaSummary && (
                <div className="min-w-0 break-words sm:col-span-2 [overflow-wrap:anywhere]">
                  <span className="inline-flex items-center gap-1 text-ink-3">
                    <ShieldCheck className="size-3 shrink-0 text-[var(--dot-teal)]" />
                    独立 QA 核验：
                  </span>
                  <span className="text-ink-2">{runData.qaSummary}</span>
                </div>
              )}
            </div>

            {runData.commits.length > 0 && (
              <div className="min-w-0 max-w-full divide-y divide-line overflow-hidden rounded-[8px] border border-line" data-orca-pr-commits>
                {runData.commits.slice(0, 6).map((c) => (
                  <div key={c.sha} className="oa-row-hover flex min-w-0 items-center gap-2 px-3 py-1.5 text-[12.5px]">
                    <GitCommitHorizontal className="size-3.5 shrink-0 text-ink-4" />
                    <code className="shrink-0 rounded bg-sunken px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-ink">
                      {c.shortSha}
                    </code>
                    <span className="min-w-0 flex-1 truncate text-ink-2">{c.message}</span>
                    {c.author && <span className="hidden shrink-0 text-[11.5px] text-ink-4 sm:inline">{c.author}</span>}
                  </div>
                ))}
              </div>
            )}

            {/* PR 操作栏：接受并合并 / 打回修改（同样严格锁定项目管理员 + 任务创建人） */}
            {runData.status === "PR_READY" && (
              <div className="min-w-0 max-w-full space-y-3 rounded-[9px] border border-line-strong bg-panel-soft/70 p-3.5" data-orca-pr-actions>
                {runData.canApproveOrMerge ? (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Select
                          aria-label="PR 合并策略"
                          value={mergeStrategy}
                          onChange={(e) => setMergeStrategy(e.target.value as OrcaMergeStrategy)}
                          className="h-8 w-auto min-w-[160px] text-[12.5px]"
                          data-orca-merge-strategy
                        >
                          {ORCA_MERGE_STRATEGIES.map((s) => (
                            <option key={s} value={s}>
                              {ORCA_MERGE_STRATEGY_LABELS[s]}
                            </option>
                          ))}
                        </Select>
                        <Button
                          size="sm"
                          variant="primary"
                          loading={pending}
                          onClick={() =>
                            execAction(() => requestMergePrAction(taskId, mergeStrategy), {
                              success: "已委托 Orca 合并 PR 并自动清理本地临时 Worktree",
                              onSuccess: () => void reloadRun(),
                            })
                          }
                          data-orca-merge-pr
                        >
                          <GitMerge className="size-3.5" />
                          接受并合并 PR
                        </Button>
                      </div>

                      <Button
                        size="sm"
                        variant="default"
                        disabled={pending}
                        onClick={() => setChangesOpen((v) => !v)}
                        data-orca-toggle-changes
                      >
                        打回修改
                      </Button>
                    </div>
                    <p className="min-w-0 break-words text-[11.5px] text-ink-3 [overflow-wrap:anywhere]">
                      点击「接受并合并 PR」将委托 Orca 合入 <code className="break-all font-mono [overflow-wrap:anywhere]">{runData.baseBranch}</code> 并自动清理本地临时 Worktree，合并后自动将本任务流转为「已完成」。
                    </p>

                    {changesOpen && (
                      <div className="space-y-2 border-t border-line pt-3">
                        <Textarea
                          rows={3}
                          value={changesFeedback}
                          onChange={(e) => setChangesFeedback(e.target.value)}
                          placeholder="请输入具体的修改要求（将唤醒原开发 Worktree 在同一 PR 上增量提交修复）…"
                          data-orca-changes-input
                        />
                        <div className="flex justify-end gap-2">
                          <Button size="xs" variant="ghost" onClick={() => setChangesOpen(false)}>
                            取消
                          </Button>
                          <Button
                            size="xs"
                            variant="primary"
                            loading={pending}
                            disabled={!changesFeedback.trim()}
                            onClick={() =>
                              execAction(() => requestChangesOnPrAction(taskId, changesFeedback), {
                                success: "已打回修改并排队唤醒原 Worktree 增量更新 PR",
                                onSuccess: () => {
                                  setChangesFeedback("");
                                  setChangesOpen(false);
                                  void reloadRun();
                                },
                              })
                            }
                            data-orca-confirm-changes
                          >
                            提交打回意见
                          </Button>
                        </div>
                      </div>
                    )}
                  </>
                ) : (
                  <div className="flex items-center gap-2 text-[12.5px] text-ink-3" data-orca-pr-locked>
                    <Lock className="size-3.5 shrink-0" />
                    <span>仅项目管理员（或超级管理员）及该任务创建人可接受合并 PR 或打回修改。</span>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* 4. 多 Bot 专项会诊与合并后接力条 */}
        {(projectBots.length > 0 || runData.consultations.length > 0) && (
          <div className="space-y-3 px-4 py-3.5" data-orca-consult-section>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-1.5 text-[12.5px] font-semibold text-ink">
                <Users className="size-3.5 text-ink-3" />
                <span>多 Bot 专项会诊与接力</span>
              </div>
              {runData.canConsult && projectBots.length > 0 && (
                <div className="flex flex-wrap gap-1.5">
                  {projectBots.map((b) => {
                    const active = consultBotId === b.id;
                    return (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => setConsultBotId(active ? null : b.id)}
                        data-orca-consult-trigger={b.name}
                        className={cn(
                          "oa-row-hover inline-flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[11.5px] transition-colors duration-[70ms]",
                          active
                            ? "border-brand bg-brand text-white"
                            : "border-line bg-panel-soft text-ink-2 hover:border-line-strong hover:text-ink",
                        )}
                      >
                        <span>请 @{b.name} 会诊</span>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {consultBotId && runData.canConsult && (
              <div className="space-y-2 rounded-[8px] border border-line bg-panel-soft p-3" data-orca-consult-form>
                <div className="text-[12px] font-medium text-ink">
                  向 @{projectBots.find((b) => b.id === consultBotId)?.name} 发起只读专项会诊
                </div>
                <Textarea
                  rows={2}
                  value={consultPrompt}
                  onChange={(e) => setConsultPrompt(e.target.value)}
                  placeholder="例如：请审阅本任务的交互排版是否符合曜石冷银规范 / 请核对更新文档或起草发行说明…"
                  data-orca-consult-prompt
                />
                <div className="flex justify-end gap-2">
                  <Button size="xs" variant="ghost" onClick={() => setConsultBotId(null)}>
                    取消
                  </Button>
                  <Button
                    size="xs"
                    variant="primary"
                    loading={pending}
                    disabled={!consultPrompt.trim()}
                    onClick={() =>
                      execAction(() => requestBotConsultAction(taskId, { botId: consultBotId, prompt: consultPrompt }), {
                        success: "已发起专职 Bot 会诊",
                        onSuccess: () => {
                          setConsultPrompt("");
                          setConsultBotId(null);
                          void reloadRun();
                        },
                      })
                    }
                    data-orca-consult-submit
                  >
                    <Send className="size-3" />
                    发起会诊
                  </Button>
                </div>
              </div>
            )}

            {runData.consultations.length > 0 && (
              <div className="space-y-2" data-orca-consult-reports>
                {runData.consultations.map((c) => (
                  <div key={c.id} className="rounded-[8px] border border-line bg-panel-soft/60 px-3.5 py-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                      <span className="font-medium text-ink">{c.title}</span>
                      <div className="flex items-center gap-2">
                        {c.relatedSessionId && (
                          <button
                            type="button"
                            onClick={() => setViewerSessionId(c.relatedSessionId)}
                            className="text-link hover:underline"
                          >
                            查看会话
                          </button>
                        )}
                        <span className="font-mono text-[11px] tabular-nums text-ink-4">{fmtShort(c.createdAt)}</span>
                      </div>
                    </div>
                    {c.bodyMarkdown && (
                      <div className="mt-1.5 min-w-0 overflow-x-auto break-words text-[13px] text-ink-2 [overflow-wrap:anywhere]">
                        <SimpleMarkdown source={c.bodyMarkdown} compact />
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* 5. 可折叠「本任务 Orca 审计与事件时间线」 */}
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
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4">{fmtShort(ev.createdAt)}</span>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>

      {/* 完整规划 / Worker 会话阅读弹窗 */}
      <Dialog open={Boolean(viewerSessionId)} onOpenChange={(o) => !o && setViewerSessionId(null)}>
        <DialogContent size="xl" title="Orca 研发会话全文记录">
          {sessionLinks.length > 1 && (
            <div className="mb-3 flex flex-wrap gap-1.5">
              {sessionLinks.map((s) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setViewerSessionId(s.id)}
                  className={cn(
                    "rounded-[6px] border px-2.5 py-1 text-[12px] transition-colors duration-[70ms]",
                    viewerSessionId === s.id
                      ? "border-brand bg-brand text-white"
                      : "border-line bg-white text-ink-2 hover:text-ink",
                  )}
                >
                  {s.label}
                </button>
              ))}
            </div>
          )}
          <SessionReader sessionId={viewerSessionId} />
        </DialogContent>
      </Dialog>
    </section>
  );
}
