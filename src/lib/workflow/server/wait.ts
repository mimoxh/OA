/** 等待外部结果的节点。单独成文件：审批回调（approval-hooks.ts）与 AI 动作网关会引用它，不能带上执行器与动作目录 */
import "server-only";
import type { DbClient } from "@/lib/db";

/** 等人工审批的 waitKind，waitRefId 为 ApprovalInstance.id */
export const APPROVAL_WAIT = "approval";
/** 审批已到期、审批单已由工作流撤回。与撤回在同一个事务里写入，恢复时据此区分到期与本人撤回 */
export const APPROVAL_TIMEOUT_WAIT = "approval_timeout";
/** 等本人拍板的 waitKind，waitRefId 为 AiActionDraft.id */
export const DRAFT_WAIT = "ai_draft";
/** 等到某个时刻的 waitKind，waitRefId 为目标时刻（ISO 文本）。没有外部结果，到期由轮询唤醒 */
export const DELAY_WAIT = "delay";
/** 人工审批节点发起的审批单；bizId 为 WorkflowNodeRun.id */
export const APPROVAL_BIZ_TYPE = "workflow_node";

/** 外部结果已出：让等待它的节点在下一次轮询时恢复，返回唤醒的节点数 */
export async function wakeWaitingNodes(client: DbClient, kind: string, refId: string, now = new Date()): Promise<number> {
  const { count } = await client.workflowNodeRun.updateMany({ where: { status: "WAITING", waitKind: kind, waitRefId: refId, resumeAt: { gt: now } }, data: { resumeAt: now } });
  return count;
}
