/** 等待外部结果的节点。单独成文件：审批回调（approval-hooks.ts）与 AI 动作网关会引用它，不能带上执行器与动作目录 */
import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";

/** 等人工审批的 waitKind，waitRefId 为 ApprovalInstance.id */
export const APPROVAL_WAIT = "approval";
/** 审批已到期、审批单已由工作流撤回。与撤回在同一个事务里写入，恢复时据此区分到期与本人撤回 */
export const APPROVAL_TIMEOUT_WAIT = "approval_timeout";
/** 等本人拍板的 waitKind，waitRefId 为 AiActionDraft.id */
export const DRAFT_WAIT = "ai_draft";
/** 等子流程结束的 waitKind，waitRefId 为子运行的 WorkflowRun.id */
export const SUBFLOW_WAIT = "subflow";
/** 等到某个时刻的 waitKind，waitRefId 为目标时刻（ISO 文本）。没有外部结果，到期由轮询唤醒 */
export const DELAY_WAIT = "delay";
/** 人工审批节点发起的审批单；bizId 为 WorkflowNodeRun.id */
export const APPROVAL_BIZ_TYPE = "workflow_node";

/** 外部结果已出：让等待它的节点在下一次轮询时恢复，返回唤醒的节点数 */
export async function wakeWaitingNodes(client: DbClient, kind: string, refId: string, now = new Date()): Promise<number> {
  const { count } = await client.workflowNodeRun.updateMany({ where: { status: "WAITING", waitKind: kind, waitRefId: refId, resumeAt: { gt: now } }, data: { resumeAt: now } });
  return count;
}

// ───────────── 子流程的运行 ─────────────

const ACTIVE_RUN = ["QUEUED", "RUNNING", "WAITING"];

/** 子运行已结束：唤醒等它的父节点。不是子流程的运行没有节点在等，什么也不做 */
export const wakeParentRun = (client: DbClient, runId: string, now: Date) => wakeWaitingNodes(client, SUBFLOW_WAIT, runId, now);

/**
 * 取消父运行（或其中几个节点）发起的、还没结束的子运行，逐层向下。须与父运行停下在同一事务里。
 * 正在执行的保留租约，由执行器在下次续租时发现并收尾，与取消运行相同。
 */
export async function cancelSubflowRuns(tx: DbClient, parent: { runId: string } | { nodeRunIds: string[] }, now: Date): Promise<string[]> {
  const cancelled: string[] = [];
  let where: Prisma.WorkflowRunWhereInput = "runId" in parent ? { parentRunId: parent.runId } : { parentNodeRunId: { in: parent.nodeRunIds } };
  for (;;) {
    const ids = (await tx.workflowRun.findMany({ where: { ...where, status: { in: ACTIVE_RUN } }, select: { id: true } })).map((r) => r.id);
    if (!ids.length) return cancelled;
    await tx.workflowRun.updateMany({ where: { id: { in: ids } }, data: { status: "CANCELLED", finishedAt: now } });
    await tx.workflowNodeRun.updateMany({ where: { runId: { in: ids }, status: { in: ["PENDING", "WAITING"] } }, data: { status: "CANCELLED", finishedAt: now } });
    cancelled.push(...ids);
    where = { parentRunId: { in: ids } };
  }
}
