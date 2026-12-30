"use client";

/**
 * 任务详情页 & 任务抽屉内嵌「Orca Bot 联动 / 研发协同舱」主装配器：
 * - 无研发运行时展示清爽的「Orca Bot」联动小节（已关联 Bot 话题/事项状态、待拍板 DecisionCard、「交给 Orca Bot」与紧凑派单入口）；
 * - 已有研发运行时渲染瘦身后的闭环协同舱面板。
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ArrowUpRight, Bot, Send } from "lucide-react";
import { replyTaskBotItemAction } from "@/app/(app)/orca/actions";
import type { OrcaMergeStrategy, OrcaRunStatus, ProjectOrcaDispatchOptionsDTO, TaskOrcaRunDTO } from "@/lib/orca/types";
import type { TaskOrcaLinkDTO } from "@/lib/orca/v3/task-links";
import { ITEM_BUCKET_META } from "@/lib/orca/v3/ui-shared";
import { subscribeRealtime } from "@/components/realtime/provider";
import { useLiveOrcaDispatchOptions } from "@/components/orca/task-orca-assign-bar";
import { keepSelectableBotId, shouldRenderDispatchForm } from "@/lib/orca/dispatch-options-live";
import { DecisionCard, type DecisionSubmitResult } from "@/components/orca/decision-card";
import { HandoffDialog } from "@/components/orca/chat/handoff-dialog";
import { SessionReader } from "@/components/orca/session-reader";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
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

function isRunningStatus(status: OrcaRunStatus): boolean {
  return ["QUEUED", "PLANNING", "DEVELOPING", "QA_REVIEWING", "CHANGES_REQUESTED", "MERGING"].includes(status);
}

/** 无研发运行时的清爽「Orca Bot」小节：关联 Bot 话题/事项 + 内嵌待拍板 DecisionCard + 「交给 Orca Bot」 */
function TaskOrcaBotSection({
  taskId,
  taskCode,
  taskTitle,
  projectId,
  orcaLinks: allLinks,
  canHandoffToBot,
  dispatchOptions,
  reloadRun,
  onMutated,
}: {
  taskId: string;
  taskCode?: string;
  taskTitle?: string;
  projectId?: string | null;
  orcaLinks: TaskOrcaLinkDTO[];
  canHandoffToBot: boolean;
  dispatchOptions: ProjectOrcaDispatchOptionsDTO | null;
  reloadRun: () => Promise<void>;
  onMutated: () => void;
}) {
  const { run: execAction } = useAction();
  // 派单栏出现过候选后，即使候选被实时撤权清空也保持表单挂载（空选项 + 禁用提交），不整块消失
  const hasDispatchBots = shouldRenderDispatchForm(dispatchOptions, false);
  const [hadDispatchBots, setHadDispatchBots] = useState(hasDispatchBots);
  if (hasDispatchBots && !hadDispatchBots) setHadDispatchBots(true);
  const hasDispatchForm = shouldRenderDispatchForm(dispatchOptions, hadDispatchBots);

  // 转交出去的话题只属于这只 Bot：看不到 Bot 也看不到话题的人，这一行没有内容，不留空壳
  const orcaLinks = allLinks.filter((l) => !l.handedOff || l.botName || l.sessionTitle);

  if (orcaLinks.length === 0 && !canHandoffToBot && !hasDispatchForm) {
    return null;
  }

  const pendingLinks = orcaLinks.filter((l) => l.item && l.item.statusKey === "needs_you" && l.item.decision);

  return (
    <section
      className="mt-6 space-y-3 rounded-[10px] border border-line bg-canvas px-4 py-3.5"
      data-orca-task-bot-section
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-[13.5px] font-semibold text-ink">
          <Bot className="size-4 text-ink-3" />
          <span>Orca Bot</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {canHandoffToBot && (
            <HandoffDialog
              tasks={[{ id: taskId, code: taskCode ?? taskId.slice(0, 8), title: taskTitle ?? "OA 任务", projectId: projectId ?? null }]}
              oaProjectId={projectId ?? null}
              source="task_drawer"
              preferredBots={dispatchOptions?.bots.map((b) => ({ id: b.id, name: b.name, roleTag: b.roleTag, isPrimary: b.isPrimary })) ?? []}
              onDone={onMutated}
              trigger={
                <Button size="xs" variant="primary" data-orca-task-handoff-btn>
                  <Send className="size-3" />
                  交给 Orca Bot
                </Button>
              }
            />
          )}
        </div>
      </div>

      {/* 已关联的 Bot 话题与事项状态（对普通成员隐藏未共享会话标题与链接，只显示「已交给 <Bot>」） */}
      {orcaLinks.length > 0 ? (
        <div className="divide-y divide-line rounded-[8px] border border-line" data-orca-task-links>
          {orcaLinks.map((link) => {
            const itemMeta = link.item ? (ITEM_BUCKET_META[link.item.statusKey] ?? { label: link.item.status, color: "gray" as const }) : null;
            return (
              <div
                key={link.id}
                className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-[12.5px]"
                data-orca-task-link-row={link.id}
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 text-ink-2">
                  {!link.handedOff && <Dot color={itemMeta ? (itemMeta.color as never) : "blue"} />}
                  <span>{link.handedOff ? link.botName : `已交给 ${link.botName ?? "Orca Bot"}`}</span>
                  {link.sessionTitle && (
                    <span className={cn("text-ink-3", link.handedOff ? "min-w-0 break-words [overflow-wrap:anywhere]" : "max-w-[220px] truncate")}>· 话题『{link.sessionTitle}』</span>
                  )}
                  {link.item && !link.handedOff && (
                    <span className="inline-flex items-center gap-1 text-ink-3">
                      {link.item.number != null && (
                        <span className="font-mono text-[11.5px] tabular-nums">· #{link.item.number}</span>
                      )}
                      <span>{itemMeta?.label ?? link.item.status}</span>
                    </span>
                  )}
                </div>
                {link.sessionHref && (
                  <Link
                    href={link.sessionHref}
                    className="inline-flex shrink-0 items-center gap-0.5 text-[12px] font-medium text-ink-2 hover:text-ink hover:underline"
                    data-orca-task-link-open
                  >
                    {link.handedOff ? "打开话题" : "打开会话"}
                    <ArrowUpRight className="size-3" />
                  </Link>
                )}
              </div>
            );
          })}
        </div>
      ) : (
        <div className="text-[12.5px] text-ink-3">
          可将本任务交给专职 Bot 讨论拆解，或直接派单启动研发闭环。
        </div>
      )}

      {/* 关联事项待拍板：直接渲染统一 DecisionCard */}
      {pendingLinks.map((link) => {
        const it = link.item!;
        const handleSubmit = async (payload: { picks: Record<string, string[]>; note: string }): Promise<DecisionSubmitResult> => {
          if (!link.botId) return { ok: false, error: "缺少 Bot 标识" };
          const r = await execAction(
            () =>
              replyTaskBotItemAction(taskId, {
                botId: link.botId!,
                itemUid: it.uid,
                version: it.version,
                eventId: it.decision?.eventId ?? null,
                picks: payload.picks,
                note: payload.note || undefined,
              }),
            { refresh: false },
          );
          if (r.ok) {
            const d = r.data as { hostOffline?: boolean } | undefined;
            onMutated();
            return { ok: true, hostOffline: d?.hostOffline === true };
          }
          return { ok: false, code: r.code, error: r.error };
        };
        return (
          <div key={`dec-${link.id}`} className="border-t border-line pt-3">
            <DecisionCard
              decision={it.decision!}
              title={it.title}
              density="compact"
              canAnswer={it.canDecide}
              sessionHref={link.sessionHref}
              onSubmit={it.canDecide ? handleSubmit : undefined}
              onRefresh={onMutated}
              meta={
                <>
                  {link.botName && <span className="text-ink-2">{link.botName}</span>}
                  {it.number != null && <span className="font-mono text-[11.5px] tabular-nums text-ink-3">#{it.number}</span>}
                </>
              }
            />
          </div>
        );
      })}

      {/* 研发闭环派单入口（有权限且项目已绑定时显示） */}
      {hasDispatchForm && (
        <div className="border-t border-line pt-2.5">
          <CockpitDispatchForm taskId={taskId} dispatchOptions={dispatchOptions!} reloadRun={reloadRun} embedded />
        </div>
      )}
    </section>
  );
}

export function TaskOrcaCockpit({
  taskId,
  taskCode,
  taskTitle,
  projectId,
  initialRun,
  dispatchOptions: initialDispatchOptions,
  orcaLinks = [],
  canHandoffToBot = false,
}: {
  taskId: string;
  taskCode?: string;
  taskTitle?: string;
  projectId?: string | null;
  initialRun: TaskOrcaRunDTO | null;
  dispatchOptions: ProjectOrcaDispatchOptionsDTO | null;
  orcaLinks?: TaskOrcaLinkDTO[];
  canHandoffToBot?: boolean;
}) {
  const router = useRouter();
  const { run: execAction, pending } = useAction();
  // 派单 / 会诊候选随撤权实时收敛：本人被撤销某 Bot 授权后候选立即消失，并静默重拉 dispatch-options
  const dispatchOptions = useLiveOrcaDispatchOptions(initialDispatchOptions);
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
  const [pickedConsultBotId, setConsultBotId] = useState<string | null>(null);
  // 选中的会诊 Bot 被撤权（不在候选里）时清空选中态
  const consultBotId = keepSelectableBotId(dispatchOptions, pickedConsultBotId, null);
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

  // 无研发运行时渲染清爽的「Orca Bot」联动小节
  if (!runData) {
    return (
      <TaskOrcaBotSection
        taskId={taskId}
        taskCode={taskCode}
        taskTitle={taskTitle}
        projectId={projectId}
        orcaLinks={orcaLinks}
        canHandoffToBot={canHandoffToBot}
        dispatchOptions={dispatchOptions}
        reloadRun={reloadRun}
        onMutated={() => router.refresh()}
      />
    );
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
        {runData.workMode !== "BOT_LED" && <PlanPanel ctx={ctx} />}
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
                    "rounded-[6px] border px-2.5 py-1 text-[12px] transition-colors duration-instant",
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
