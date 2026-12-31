/** 节点的出口：「未通过」（审批、OA 写动作与 Skill）与 HTTP 状态码分支。校验、执行器与编辑器共用 */
import { ELSE_HANDLE, type WorkflowNode, type WorkflowNodeType } from "./schema";

/** 「未通过」出口的 sourceHandle；不带 sourceHandle 的连线是通过后走的 */
export const REJECTED_HANDLE = "rejected";
/** 未通过的节点在输出里带这个标记。字段名不允许以 $ 开头，不会与用户的字段冲突，表达式也引用不到 */
export const REJECTED_KEY = "$rejected";

const DECISION_TYPES: ReadonlySet<WorkflowNodeType> = new Set(["approval", "action", "skill"]);
/** 这类节点可以有「未通过」出口；只读动作没有，由调用方按动作目录判断 */
export const canReject = (type: WorkflowNodeType) => DECISION_TYPES.has(type);

export const isRejected = (output: unknown): boolean => typeof output === "object" && output !== null && (output as Record<string, unknown>)[REJECTED_KEY] === true;

// ───────────── HTTP 状态码分支 ─────────────

type HttpConfig = Extract<WorkflowNode, { type: "http" }>["config"];
export type StatusBranch = NonNullable<HttpConfig["statusBranches"]>[number];

/** 能写成规则的状态码。3xx 不会跟随、直接报错，走不到分支 */
export const isStatusPattern = (s: string) => /^[45](\d\d|xx)$/.test(s);
export const isSuccessStatus = (status: number) => status >= 200 && status <= 299;

/** 非 2xx 的响应走哪个出口：404 这样的精确规则优先于 4xx，与书写顺序无关；都不匹配走「其他」 */
export function matchStatusBranch(status: number, rules: readonly StatusBranch[]): string {
  const find = (pattern: string) => rules.find((r) => r.status === pattern);
  return (find(String(status)) ?? find(`${Math.floor(status / 100)}xx`))?.id ?? ELSE_HANDLE;
}

/** 开启了状态码分支的 HTTP 节点走通的出口；null 为「成功」 */
export const statusExit = (rules: readonly StatusBranch[], output: unknown): string | null => {
  const { status } = output as { status: number };
  return isSuccessStatus(status) ? null : matchStatusBranch(status, rules);
};
