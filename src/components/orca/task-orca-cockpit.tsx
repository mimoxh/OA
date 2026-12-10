"use client";

/**
 * 任务详情页 & 任务抽屉内嵌「Orca 研发协同舱」主装配器。
 * 面板拆分至 src/components/orca/cockpit/*：header / plan / pr / consult / events / botled / recovery / dispatch-form。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import type { ProjectOrcaDispatchOptionsDTO, TaskOrcaRunDTO } from "@/lib/orca/types";
import { subscribeRealtime } from "@/components/realtime/provider";
import { SessionReader } from "@/components/orca/session-reader";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import type { CockpitCtx } from "./cockpit/cockpit-context";
import { CockpitHeader } from "./cockpit/cockpit-header";
import { PlanPanel } from "./cockpit/plan-panel";
import { PrPanel } from "./cockpit/pr-panel";
import { QaReviewPanel } from "./cockpit/qa-review-panel";
import { ConsultPanel } from "./cockpit/consult-panel";
import { EventsTimeline } from "./cockpit/events-timeline";
import { BotLedPanel } from "./cockpit/botled-panel";
import { RecoveryBar } from "./cockpit/recovery-bar";
import { CockpitDispatchForm } from "./cockpit/dispatch-form";
import type { OrcaRunStatus, OrcaMergeStrategy } from "@/lib/orca/types";

function isRunningStatus(status: OrcaRunStatus): boolean {
  return ["QUEUED", "PLANNING", "DEVELOPING", "QA_REVIEWING", "CHANGES_REQUESTED", "MERGING"].includes(status);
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

  useEffect(() => {
    return subscribeRealtime((ev) => {
      if (ev.type === "orca.run.updated" && ev.taskId === taskId) {
        void reloadRun();
        router.refresh();
      }
    });
  }, [taskId, reloadRun, router]);

  const isActive = runData ? isRunningStatus(runData.status) || runData.pendingCommandCount > 0 : false;
  useEffect(() => {
    if (!isActive) return;
    const timer = setInterval(() => {
      void reloadRun();
    }, 3500);
    return () => clearInterval(timer);
  }, [isActive, reloadRun]);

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
  const getPickedOptions = useCallback(
    (q: (typeof activeQuestions)[number]) => {
      if (selectedOptions[q.id] !== undefined) return selectedOptions[q.id];
      const rec = q.options.filter((o) => o.recommended).map((o) => o.label);
      return rec.length > 0 ? (q.multi ? rec : [rec[0]]) : [];
    },
    [selectedOptions],
  );

  // 插件关闭或项目未绑定 Orca 且无历史 Run：完全不渲染
  if (!runData && (!dispatchOptions || !dispatchOptions.enabled || !dispatchOptions.bound)) {
    return null;
  }

  // 尚未发起自动研发流程：紧凑派单入口（复用 TaskOrcaConfigBar）
  if (!runData) {
    return <CockpitDispatchForm taskId={taskId} dispatchOptions={dispatchOptions!} reloadRun={reloadRun} />;
  }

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

  const ctx: CockpitCtx = {
    taskId,
    runData,
    pending,
    execAction,
    reloadRun,
    refresh: () => router.refresh(),
    shownSpec,
    shownPlan,
    currentRevision,
    isViewingLatestPlan,
    selectedPlanVer,
    setSelectedPlanVer,
    activeQuestions,
    getPickedOptions,
    toggleOption,
    questionNotes,
    setQuestionNotes,
    extraFeedback,
    setExtraFeedback,
    buildDecisionPayload,
    mergeStrategy,
    setMergeStrategy,
    changesOpen,
    setChangesOpen,
    changesFeedback,
    setChangesFeedback,
    consultBotId,
    setConsultBotId,
    consultPrompt,
    setConsultPrompt,
    projectBots: dispatchOptions?.bots ?? [],
    eventsOpen,
    setEventsOpen,
    viewerSessionId,
    setViewerSessionId,
    sessionLinks,
  };

  return (
    <section
      className="mt-6 min-w-0 max-w-full overflow-hidden rounded-[10px] border border-line bg-canvas"
      data-orca-cockpit
      data-task-orca-cockpit={runData.status}
    >
      <CockpitHeader ctx={ctx} />
      <div className="min-w-0 divide-y divide-line">
        <RecoveryBar ctx={ctx} />
        {runData.workMode === "BOT_LED" && <BotLedPanel ctx={ctx} />}
        <PlanPanel ctx={ctx} />
        <QaReviewPanel ctx={ctx} />
        <PrPanel ctx={ctx} />
        <ConsultPanel ctx={ctx} />
        <EventsTimeline ctx={ctx} />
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
                      : "border-line bg-canvas text-ink-2 hover:text-ink",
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
