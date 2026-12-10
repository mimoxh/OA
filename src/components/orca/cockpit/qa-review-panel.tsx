"use client";

/** QA 无明确结论（NEEDS_REVIEW）时的人工复核面板：人工放行继续建 PR，或打回重修。 */
import { useState } from "react";
import { Lock, ShieldAlert, ShieldCheck, Undo2 } from "lucide-react";
import type { ActionResult } from "@/lib/action";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import type { CockpitCtx } from "./cockpit-context";

type QaReviewResult = { commandId: string | null; status: string };

/** 人工复核走 /api/orca/tasks/[taskId]/qa-review：与后端 reviewQaNeedsReview 同一条服务链路。 */
async function postQaReview(taskId: string, decision: "PASS" | "BLOCK", note: string): Promise<ActionResult<QaReviewResult>> {
  let res: Response;
  try {
    res = await fetch(`/api/orca/tasks/${encodeURIComponent(taskId)}/qa-review`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      cache: "no-store",
      body: JSON.stringify({ decision, ...(note ? { note } : {}) }),
    });
  } catch {
    return { ok: false, error: "网络错误，请稍后重试" };
  }
  const data = (await res.json().catch(() => null)) as { error?: string; code?: string; commandId?: string | null; status?: string } | null;
  if (!res.ok) return { ok: false, error: data?.error ?? "QA 人工复核提交失败", code: data?.code };
  return { ok: true, data: { commandId: data?.commandId ?? null, status: data?.status ?? "" } };
}

export function isAwaitingQaHumanReview(run: { status: string; qaVerdict: string | null }): boolean {
  return run.qaVerdict === "NEEDS_REVIEW" && run.status === "QA_REVIEWING";
}

export function QaReviewPanel({ ctx }: { ctx: CockpitCtx }) {
  const { runData, taskId, pending, execAction, reloadRun } = ctx;
  const [note, setNote] = useState("");
  if (!isAwaitingQaHumanReview(runData)) return null;

  const submit = (decision: "PASS" | "BLOCK") =>
    execAction(() => postQaReview(taskId, decision, note.trim()), {
      success: decision === "PASS" ? "已人工放行，继续推送分支并创建 PR" : "已打回重修，原开发 Worker 将按意见修复",
      onSuccess: () => {
        setNote("");
        void reloadRun();
      },
    });

  return (
    <div className="min-w-0 space-y-3 px-4 py-4" data-orca-qa-review>
      <div className="flex min-w-0 flex-wrap items-center gap-2 text-[13px] font-semibold text-ink">
        <ShieldAlert className="size-4 shrink-0 text-[var(--dot-yellow)]" />
        <span>QA 待人工复核</span>
        <span className="inline-flex items-center gap-1.5 text-[12px] font-normal text-ink-2">
          <span className="size-[7px] shrink-0 rounded-full bg-[var(--dot-yellow)]" />
          独立 QA 没有给出明确结论
        </span>
      </div>

      <div className="min-w-0 max-w-full rounded-[8px] border border-line bg-panel-soft/70 p-3 text-[12.5px]" data-orca-qa-review-summary>
        <div className="min-w-0 break-all [overflow-wrap:anywhere]">
          <span className="text-ink-3">分支：</span>
          <code className="break-all font-mono text-ink [overflow-wrap:anywhere]">{runData.workBranch || "—"}</code>
          <span className="mx-1 text-ink-4">→</span>
          <code className="break-all font-mono text-ink-2 [overflow-wrap:anywhere]">{runData.baseBranch}</code>
        </div>
        {runData.testSummary && (
          <div className="mt-1.5 min-w-0 break-words [overflow-wrap:anywhere]">
            <span className="text-ink-3">测试摘要：</span>
            <span className="text-ink-2">{runData.testSummary}</span>
          </div>
        )}
        <div className="mt-1.5 min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
          <span className="text-ink-3">QA 摘要：</span>
          <span className="text-ink-2">{runData.qaSummary || "QA Worker 没有输出可用的结论，请查看 QA 会话后人工判断。"}</span>
        </div>
      </div>

      {runData.canApproveOrMerge ? (
        <div className="min-w-0 max-w-full space-y-2.5 rounded-[9px] border border-line-strong bg-panel-soft/70 p-3.5" data-orca-qa-review-actions>
          <Textarea
            rows={3}
            value={note}
            maxLength={4000}
            onChange={(e) => setNote(e.target.value)}
            placeholder="复核意见（放行可留空；打回时请写明需要修复的问题）…"
            aria-label="QA 人工复核意见"
            data-orca-qa-review-note
          />
          <div className="flex flex-wrap items-center justify-end gap-2">
            <Button size="sm" variant="default" loading={pending} onClick={() => submit("BLOCK")} data-orca-qa-review-block>
              <Undo2 className="size-3.5" />
              打回重修（BLOCK）
            </Button>
            <Button size="sm" variant="primary" loading={pending} onClick={() => submit("PASS")} data-orca-qa-review-pass>
              <ShieldCheck className="size-3.5" />
              人工放行并继续建 PR（PASS）
            </Button>
          </div>
          <p className="min-w-0 break-words text-[11.5px] text-ink-3 [overflow-wrap:anywhere]">
            放行后沿用原工作区继续推送分支并创建 / 更新 PR；打回后唤醒原开发 Worker 按复核意见修复并重新 QA。
          </p>
        </div>
      ) : (
        <div className="flex items-center gap-2 text-[12.5px] text-ink-3" data-orca-qa-review-locked>
          <Lock className="size-3.5 shrink-0" />
          <span>仅项目管理员（或超级管理员）及该任务创建人可执行 QA 人工复核。</span>
        </div>
      )}
    </div>
  );
}
