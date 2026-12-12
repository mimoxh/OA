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
} as const satisfies Record<TaskCommandType, readonly TaskRunProgressField[]>;

export function taskRunProgressWrites(commandType: string): ReadonlySet<TaskRunProgressField> {
  if (!Object.hasOwn(TASK_COMMAND_RUN_PROGRESS_WRITES, commandType)) return new Set();
  return new Set(TASK_COMMAND_RUN_PROGRESS_WRITES[commandType as TaskCommandType]);
}

export function isSideTaskCommand(commandType: string): boolean {
  return commandType.startsWith("task.") && taskRunProgressWrites(commandType).size === 0;
}
