"use client";

/** 阶段一 & 二：需求规格、实施方案（v1/v2 切换）与统一拍板决策卡（DecisionCard）。 */
import { useMemo } from "react";
import { Check, Lock, Sparkles } from "lucide-react";
import { approvePlanAndDevelopAction, submitPlanFeedbackAction } from "@/app/(app)/orca/actions";
import { DecisionCard } from "@/components/orca/decision-card";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { Button } from "@/components/ui/button";
import type { DecisionSet } from "@/lib/orca/v3/decision";
import { cn } from "@/lib/utils";
import type { CockpitCtx } from "./cockpit-context";

export function PlanPanel({ ctx }: { ctx: CockpitCtx }) {
  const {
    shownSpec,
    shownPlan,
    activeQuestions,
    runData,
    currentRevision,
    selectedPlanVer,
    setSelectedPlanVer,
    isViewingLatestPlan,
    execAction,
    pending,
    reloadRun,
    refresh,
    taskId,
  } = ctx;

  const planDecision = useMemo<DecisionSet>(() => ({
    eventId: `plan:v${runData.currentPlanVersion}`,
    context: "",
    questions: activeQuestions.map((q) => ({
      id: q.id,
      prompt: q.question,
      multi: q.multi === true,
      options: q.options.map((o) => ({
        label: o.label,
        detail: o.detail ?? null,
        recommended: o.recommended === true,
      })),
    })),
  }), [activeQuestions, runData.currentPlanVersion]);

  const initialPicks = useMemo(() => {
    const out: Record<string, string[]> = {};
    for (const q of activeQuestions) {
      const rec = q.options.filter((o) => o.recommended).map((o) => o.label);
      if (rec.length > 0) out[q.id] = q.multi ? rec : [rec[0]];
    }
    return out;
  }, [activeQuestions]);

  const buildPayload = (picks: Record<string, string[]>, note: string) => ({
    answers: activeQuestions.map((q) => ({
      questionId: q.id,
      selected: picks[q.id] ?? [],
      note: null,
    })),
    extraFeedback: note || null,
  });

  if (runData.workMode === "BOT_LED") return null;

  return (
    <>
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
                        "rounded-[6px] border px-2 py-0.5 font-mono text-[11.5px] tabular-nums transition-colors duration-instant",
                        active ? "border-brand bg-brand text-white" : "border-line bg-canvas text-ink-3 hover:text-ink",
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
              <div className="min-w-0 overflow-x-auto break-words border-l-2 border-line pl-3 text-[13.5px] text-ink [overflow-wrap:anywhere] [&_code]:break-all">
                <SimpleMarkdown source={shownSpec} compact />
              </div>
            </div>
          )}

          {shownPlan && (
            <div className="min-w-0 space-y-1.5">
              <div className="text-[11.5px] font-medium text-ink-3">技术实施方案</div>
              <div className="min-w-0 overflow-x-auto break-words border-l-2 border-line pl-3 text-[13.5px] text-ink [overflow-wrap:anywhere] [&_code]:break-all">
                <SimpleMarkdown source={shownPlan} compact />
              </div>
            </div>
          )}

          {/* 统一交互式拍板决策卡 */}
          {isViewingLatestPlan && runData.status === "AWAITING_APPROVAL" && (
            <div className="border-t border-line pt-3.5" data-orca-approval-box>
              <DecisionCard
                decision={planDecision}
                canAnswer={runData.canApproveOrMerge}
                lockedReason="仅项目管理员或任务创建人可拍板（当前只读）"
                initialPicks={initialPicks}
                hideDefaultSubmit
                extraActions={({ picks, note, busy }) => (
                  <>
                    <Button
                      size="sm"
                      variant="default"
                      loading={pending || busy}
                      onClick={() =>
                        execAction(() => submitPlanFeedbackAction(taskId, buildPayload(picks, note)), {
                          success: "已提交反馈，正在让 Bot 更新下一版方案",
                          onSuccess: () => {
                            void reloadRun();
                          },
                        })
                      }
                      data-orca-submit-feedback
                    >
                      按反馈重新规划
                    </Button>
                    <Button
                      size="sm"
                      variant="primary"
                      loading={pending || busy}
                      onClick={() =>
                        execAction(() => approvePlanAndDevelopAction(taskId, buildPayload(picks, note)), {
                          success: "方案已拍板确认，正在派发隔离 Worktree Worker 开始开发",
                          onSuccess: () => {
                            void reloadRun();
                            refresh();
                          },
                        })
                      }
                      data-orca-approve-plan
                    >
                      <Check className="size-3.5" />
                      确认方案并开发
                    </Button>
                  </>
                )}
              />
              {!runData.canApproveOrMerge && (
                <div
                  className="mt-2.5 flex items-center gap-2 border-t border-line pt-2.5 text-[12.5px] text-ink-3"
                  data-orca-readonly-lock-banner
                >
                  <Lock className="size-3.5 shrink-0" />
                  <span>当前账号不是该项目的管理员，也不是该任务的创建人，无法拍板方案或派发开发。</span>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </>
  );
}
