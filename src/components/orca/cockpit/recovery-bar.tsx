"use client";

/** 失败步骤恢复条：retry_step / cleanup_worktree，展示 queued / host-offline / nothing_to_clean 反馈。 */
import { useState } from "react";
import { Eraser, RotateCcw, Wrench } from "lucide-react";
import { recoverOrcaRunAction } from "@/app/(app)/orca/actions";
import { Button } from "@/components/ui/button";
import type { CockpitCtx } from "./cockpit-context";

const STEP_LABEL: Record<string, string> = {
  push: "推送分支",
  pr: "创建 PR",
  merge: "合并 PR",
  cleanup: "清理临时 Worktree",
};

export function RecoveryBar({ ctx }: { ctx: CockpitCtx }) {
  const { runData, taskId, pending, execAction, reloadRun } = ctx;
  const recovery = runData.recovery;
  const [feedback, setFeedback] = useState<string | null>(null);
  if (!recovery?.failedStep) return null;

  const locked = !runData.canApproveOrMerge;

  const runRecover = (action: "retry_step" | "cleanup_worktree") => {
    void execAction(
      async () => {
        const res = await recoverOrcaRunAction(taskId, action);
        if (!res.ok) {
          if (res.code === "nothing_to_clean") setFeedback("没有需要清理的临时 Worktree");
          else if (res.code === "version_conflict") setFeedback("数据已变化，请刷新后重试");
          else setFeedback(res.error);
        } else {
          const data = res.data as { hostOffline?: boolean; queued?: boolean } | undefined;
          if (data?.hostOffline) setFeedback("主机离线：指令已入队，桥端上线后执行");
          else if (data?.queued) setFeedback("已入队，等待桥端执行");
          else setFeedback(null);
        }
        return res;
      },
      {
        success: action === "retry_step" ? "已重新入队失败步骤" : "已排队清理临时 Worktree",
        onSuccess: () => void reloadRun(),
      },
    );
  };

  return (
    <div className="space-y-2 px-4 py-3" data-orca-recovery>
      <div className="flex flex-wrap items-center gap-2 rounded-[8px] border border-danger/30 bg-danger/5 px-3 py-2">
        <Wrench className="size-3.5 shrink-0 text-[var(--dot-red)]" />
        <span className="text-[12.5px] text-ink">
          步骤「{STEP_LABEL[recovery.failedStep] ?? recovery.failedStep}」失败，可直接恢复，无需整单重试
        </span>
        <span className="flex-1" />
        {recovery.canRetryStep && (
          <Button size="xs" variant="default" loading={pending} disabled={locked} onClick={() => runRecover("retry_step")} data-orca-recovery-retry>
            <RotateCcw className="size-3" />
            重试该步骤
          </Button>
        )}
        {recovery.canCleanupWorktree && (
          <Button size="xs" variant="ghost" loading={pending} disabled={locked} onClick={() => runRecover("cleanup_worktree")} data-orca-recovery-cleanup>
            <Eraser className="size-3" />
            清理临时 Worktree
          </Button>
        )}
      </div>
      {feedback && (
        <div className="text-[12px] text-ink-3" data-orca-recovery-feedback>
          {feedback}
        </div>
      )}
    </div>
  );
}
