/** 会「未通过」的节点：审批、OA 写动作与 Skill。校验、执行器与编辑器共用 */
import type { WorkflowNode, WorkflowNodeType } from "./schema";

/** 「未通过」出口的 sourceHandle；不带 sourceHandle 的连线是通过后走的 */
export const REJECTED_HANDLE = "rejected";
/** 审批「超时」出口的 sourceHandle，只有 onTimeout 为 timeout 的审批节点才有 */
export const TIMEOUT_HANDLE = "timeout";
/** 从「超时」出口走的审批，输出的 status */
export const TIMEOUT_STATUS = "timeout";
/** 未通过的节点在输出里带这个标记。字段名不允许以 $ 开头，不会与用户的字段冲突，表达式也引用不到 */
export const REJECTED_KEY = "$rejected";

const DECISION_TYPES: ReadonlySet<WorkflowNodeType> = new Set(["approval", "action", "skill"]);
/** 这类节点可以有「未通过」出口；只读动作没有，由调用方按动作目录判断 */
export const canReject = (type: WorkflowNodeType) => DECISION_TYPES.has(type);

export const isRejected = (output: unknown): boolean => typeof output === "object" && output !== null && (output as Record<string, unknown>)[REJECTED_KEY] === true;

/** 除「通过」以外的出口。node 已确定可能未通过 */
export const otherExits = (node: WorkflowNode): string[] => (node.type === "approval" && node.config.onTimeout === "timeout" ? [REJECTED_HANDLE, TIMEOUT_HANDLE] : [REJECTED_HANDLE]);

/** 执行过的节点走哪个出口；通过，或没有这类出口时为 null。超时也算未通过，只是出口不同 */
export function exitTaken(node: WorkflowNode, output: unknown): string | null {
  if (!canReject(node.type) || !isRejected(output)) return null;
  return otherExits(node).includes(TIMEOUT_HANDLE) && (output as { status?: unknown }).status === TIMEOUT_STATUS ? TIMEOUT_HANDLE : REJECTED_HANDLE;
}
