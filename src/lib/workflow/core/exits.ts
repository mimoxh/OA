/** 会「未通过」的节点：审批、OA 写动作与 Skill。校验、执行器与编辑器共用 */
import type { WorkflowNodeType } from "./schema";

/** 「未通过」出口的 sourceHandle；不带 sourceHandle 的连线是通过后走的 */
export const REJECTED_HANDLE = "rejected";
/** 未通过的节点在输出里带这个标记。字段名不允许以 $ 开头，不会与用户的字段冲突，表达式也引用不到 */
export const REJECTED_KEY = "$rejected";

const DECISION_TYPES: ReadonlySet<WorkflowNodeType> = new Set(["approval", "action", "skill"]);
/** 这类节点可以有「未通过」出口；只读动作没有，由调用方按动作目录判断 */
export const canReject = (type: WorkflowNodeType) => DECISION_TYPES.has(type);

export const isRejected = (output: unknown): boolean => typeof output === "object" && output !== null && (output as Record<string, unknown>)[REJECTED_KEY] === true;
