"use client";

/** 阶段三 & 四：PR 与研发产出物交付舱 + 接受合并 / 打回修改。 */
import { CheckCircle2, ExternalLink, GitCommitHorizontal, GitMerge, GitPullRequest, Lock, ShieldCheck } from "lucide-react";
import { requestChangesOnPrAction, requestMergePrAction } from "@/app/(app)/orca/actions";
import { ORCA_MERGE_STRATEGIES, ORCA_MERGE_STRATEGY_LABELS, ORCA_QA_VERDICT_META, type OrcaMergeStrategy } from "@/lib/orca/types";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, Textarea } from "@/components/ui/input";
import type { CockpitCtx } from "./cockpit-context";

export function PrPanel({ ctx }: { ctx: CockpitCtx }) {
  const { runData, mergeStrategy, setMergeStrategy, changesOpen, setChangesOpen, changesFeedback, setChangesFeedback, execAction, pending, reloadRun, taskId } = ctx;
  return (
    <>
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
    </>
  );
}
