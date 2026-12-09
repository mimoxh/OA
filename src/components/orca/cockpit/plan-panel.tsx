"use client";

/** 阶段一 & 二：需求规格、实施方案（v1/v2 切换）与交互式待拍板决策卡。 */
import { Check, Lock, Sparkles } from "lucide-react";
import { approvePlanAndDevelopAction, submitPlanFeedbackAction } from "@/app/(app)/orca/actions";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { Button } from "@/components/ui/button";
import { Input, Textarea } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import type { CockpitCtx } from "./cockpit-context";

export function PlanPanel({ ctx }: { ctx: CockpitCtx }) {
  const { shownSpec, shownPlan, activeQuestions, runData, currentRevision, selectedPlanVer, setSelectedPlanVer, isViewingLatestPlan, getPickedOptions, toggleOption, questionNotes, setQuestionNotes, extraFeedback, setExtraFeedback, buildDecisionPayload, execAction, pending, reloadRun, refresh, taskId } = ctx;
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
                          "rounded-[6px] border px-2 py-0.5 font-mono text-[11.5px] tabular-nums transition-colors duration-[70ms]",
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
                <div className="min-w-0 overflow-x-auto break-words rounded-[8px] border border-line bg-panel-soft/60 px-3.5 py-2.5 text-[13.5px] text-ink [overflow-wrap:anywhere] [&_code]:break-all">
                  <SimpleMarkdown source={shownSpec} compact />
                </div>
              </div>
            )}

            {shownPlan && (
              <div className="min-w-0 space-y-1.5">
                <div className="text-[11.5px] font-medium text-ink-3">技术实施方案</div>
                <div className="min-w-0 overflow-x-auto break-words rounded-[8px] border border-line bg-canvas px-3.5 py-2.5 text-[13.5px] text-ink [overflow-wrap:anywhere] [&_code]:break-all">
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
                        <div key={q.id} className="rounded-[8px] border border-line bg-canvas p-3" data-orca-question={q.id}>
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
                                          isPicked ? "bg-canvas/20 text-white" : "bg-canvas text-ink-3",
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
                              refresh();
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
                  <div className="flex items-center gap-2 rounded-[7px] border border-line bg-canvas px-3 py-2 text-[12.5px] text-ink-3" data-orca-readonly-lock-banner>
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
