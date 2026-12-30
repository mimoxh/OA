import type { OrcaCommandType } from "./types";

export const TASK_RUN_PROGRESS_FIELDS = ["status", "statusText", "checkpoint", "workBranch", "remoteDispatchId", "remoteWorktreeRef", "qaDispatchId", "stageSession"] as const;
export type TaskRunProgressField = (typeof TASK_RUN_PROGRESS_FIELDS)[number];
export type TaskCommandType = Extract<OrcaCommandType, `task.${string}`>;

const PLAN = ["status", "statusText", "checkpoint", "stageSession"] as const;
const DEVELOP = TASK_RUN_PROGRESS_FIELDS;
const STATUS_ONLY = ["status", "statusText", "checkpoint"] as const;
const NONE = [] as const;

export const TASK_COMMAND_RUN_PROGRESS_WRITES = {
  "task.plan_requested": PLAN,
  "task.plan_feedback": PLAN,
  "task.develop_approved": DEVELOP,
  "task.direct_develop": DEVELOP,
  "task.changes_requested": DEVELOP,
  "task.merge_requested": STATUS_ONLY,
  "task.bot_led_handoff": STATUS_ONLY,
  "task.bot_consult": NONE,
  "task.cleanup_worktree": NONE,
  "task.cancel_requested": NONE,
  "task.deliver_requested": NONE,
} as const satisfies Record<TaskCommandType, readonly TaskRunProgressField[]>;

export type TaskRunReceiptKind = "progress" | "complete" | "fail";
/**
 * 回执对 TaskOrcaRun（含其 checkpoint 与事件）的写范围：
 * - main：主流程状态机写入；
 * - side：只允许该旁路指令在 task-loop 中显式登记的窄写（清理：worktreeCleaned 与 failedStep "cleanup"；会诊：报告或转交事件 / 评论 / statusText；停止：status_note 事件），绝不改 status。
 *   唯一例外：只为会诊建的运行从没派过单，会诊转交到 Orca 后由 DRAFT 变为 HANDED_OFF；
 * - none：只结算指令自身记录，运行的状态、字段、checkpoint 与事件 0 写入。未登记的 task.* 一律 none。
 */
export type TaskRunReceiptScope = "main" | "side" | "none";
const MAIN_RECEIPTS = { progress: "main", complete: "main", fail: "main" } as const;
const SIDE_RECEIPTS = { progress: "none", complete: "side", fail: "side" } as const;
/** 不关联 TaskOrcaRun 的任务指令（未绑定项目的转交 / 评论交付）：回执由各自模块处理，运行 0 写入 */
const NO_RUN_RECEIPTS = { progress: "none", complete: "none", fail: "none" } as const;
export const TASK_COMMAND_RUN_RECEIPT_SCOPES = {
  "task.plan_requested": MAIN_RECEIPTS,
  "task.plan_feedback": MAIN_RECEIPTS,
  "task.develop_approved": MAIN_RECEIPTS,
  "task.direct_develop": MAIN_RECEIPTS,
  "task.changes_requested": MAIN_RECEIPTS,
  "task.merge_requested": MAIN_RECEIPTS,
  "task.bot_led_handoff": MAIN_RECEIPTS,
  "task.bot_consult": SIDE_RECEIPTS,
  "task.cleanup_worktree": SIDE_RECEIPTS,
  "task.cancel_requested": SIDE_RECEIPTS,
  "task.deliver_requested": NO_RUN_RECEIPTS,
} as const satisfies Record<TaskCommandType, Record<TaskRunReceiptKind, TaskRunReceiptScope>>;
export function taskRunReceiptScope(commandType: string, kind: TaskRunReceiptKind): TaskRunReceiptScope {
  if (!Object.hasOwn(TASK_COMMAND_RUN_RECEIPT_SCOPES, commandType)) return "none";
  return TASK_COMMAND_RUN_RECEIPT_SCOPES[commandType as TaskCommandType][kind];
}

/** 完成回执允许持久化（创建 / 更新 / 关联）OrcaSession 的指令：7 个主流程指令、会诊自有会话与未绑定交付的 Orca 话题。清理 / 停止以及未登记的 task.* 一律 0 会话写入。 */
export const TASK_COMMAND_COMPLETE_SESSION_WRITES = {
  "task.plan_requested": true,
  "task.plan_feedback": true,
  "task.develop_approved": true,
  "task.direct_develop": true,
  "task.changes_requested": true,
  "task.merge_requested": true,
  "task.bot_led_handoff": true,
  "task.bot_consult": true,
  "task.cleanup_worktree": false,
  "task.cancel_requested": false,
  "task.deliver_requested": true,
} as const satisfies Record<TaskCommandType, boolean>;
export function taskCompleteReceiptWritesSession(commandType: string): boolean {
  if (!Object.hasOwn(TASK_COMMAND_COMPLETE_SESSION_WRITES, commandType)) return false;
  return TASK_COMMAND_COMPLETE_SESSION_WRITES[commandType as TaskCommandType];
}

export function taskRunProgressWrites(commandType: string): ReadonlySet<TaskRunProgressField> {
  if (taskRunReceiptScope(commandType, "progress") !== "main") return new Set();
  if (!Object.hasOwn(TASK_COMMAND_RUN_PROGRESS_WRITES, commandType)) return new Set();
  return new Set(TASK_COMMAND_RUN_PROGRESS_WRITES[commandType as TaskCommandType]);
}
