/** 等待外部结果的节点。单独成文件：审批回调（approval-hooks.ts）会引用它，不能带上执行器与动作目录 */
import "server-only";
import type { DbClient } from "@/lib/db";

/** 等人工审批的 waitKind，waitRefId 为 ApprovalInstance.id */
export const APPROVAL_WAIT = "approval";
/** 人工审批节点发起的审批单；bizId 为 WorkflowNodeRun.id */
export const APPROVAL_BIZ_TYPE = "workflow_node";

/** 外部结果已出：让等待它的节点在下一次轮询时恢复，返回唤醒的节点数 */
export async function wakeWaitingNodes(client: DbClient, kind: string, refId: string, now = new Date()): Promise<number> {
  const { count } = await client.workflowNodeRun.updateMany({ where: { status: "WAITING", waitKind: kind, waitRefId: refId, resumeAt: { gt: now } }, data: { resumeAt: now } });
  return count;
}
