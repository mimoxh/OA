/** 流程列表与成员管理的常量和类型，页面与服务端共用 */
import { describeSchedule } from "@/lib/ai/agent-proactive-shared";
import { TASK_PRIORITY, TASK_STATUS, type StatusMeta } from "@/lib/labels";
import type { ActionModule } from "./core/action-modules";
import type { TypeDecl, WorkflowDefinition } from "./core/types";
import type { DatabaseAccessMode, DatabaseKind } from "./connect/databases-shared";
import type { SkillKind, SkillOptions, SkillParam } from "./connect/skills-shared";
import type { ParamField } from "./editor/param-fields";
import type { RiskLevel } from "./publish-shared";
import type { RunErrorCode } from "./run-errors";

/** draft：从未发布；enabled / disabled：已发布，触发开启 / 关闭 */
export type WorkflowStatus = "draft" | "enabled" | "disabled" | "archived";

export const WORKFLOW_STATUS: Record<WorkflowStatus, StatusMeta> = {
  enabled: { label: "已启用", color: "green" },
  disabled: { label: "已停用", color: "gray" },
  draft: { label: "未发布", color: "yellow" },
  archived: { label: "已归档", color: "gray" },
};

export const WORKFLOW_RUN_STATUS: Record<string, StatusMeta> = {
  QUEUED: { label: "排队中", color: "gray" },
  RUNNING: { label: "运行中", color: "blue" },
  WAITING: { label: "等待中", color: "yellow" },
  SUCCEEDED: { label: "成功", color: "green" },
  REJECTED: { label: "未通过", color: "yellow" },
  FAILED: { label: "失败", color: "red" },
  CANCELLED: { label: "已取消", color: "gray" },
};

export const WORKFLOW_NODE_STATUS: Record<string, StatusMeta> = {
  ...WORKFLOW_RUN_STATUS,
  PENDING: { label: "未开始", color: "gray" },
  SKIPPED: { label: "已跳过", color: "gray" },
};

export const WORKFLOW_RUN_TRIGGER: Record<string, string> = { MANUAL: "手动", STEP: "单步", SCHEDULE: "定时", EVENT: "事件", WEBHOOK: "Webhook", SUBFLOW: "子流程" };

/** 单步执行停在两个节点之间；运行本身的状态是 WAITING */
export const RUN_PAUSED: StatusMeta = { label: "等待下一步", color: "yellow" };

export const WORKFLOW_RUN_MODE: Record<string, string> = { TRIAL: "试运行", LIVE: "正式运行" };

export const WORKFLOW_ROLE_LABELS = { OWNER: "所有者", EDITOR: "编辑者", RUNNER: "运行者", VIEWER: "查看者" } as const;

/** 可指派的成员角色 */
export const WORKFLOW_MEMBER_ROLE_OPTIONS = [
  { value: "VIEWER", label: "查看者", hint: "查看流程、版本与运行" },
  { value: "RUNNER", label: "运行者", hint: "另可手动运行已发布的流程" },
  { value: "EDITOR", label: "编辑者", hint: "另可编辑草稿、试运行、发布与启停" },
] as const;

export const WORKFLOW_NAME_MAX = 100;
export const WORKFLOW_DESCRIPTION_MAX = 500;

type Person = { id: string; name: string; avatarColor: string };

export type WorkflowListItem = {
  id: string;
  name: string;
  /** 只能看元数据时为 null */
  description: string | null;
  status: WorkflowStatus;
  owner: Person;
  /** 不是成员时为 null（凭 workflow:manage 看到） */
  role: keyof typeof WORKFLOW_ROLE_LABELS | null;
  /** 当前生效的版本号，未发布为 null */
  version: number | null;
  lastRun: { status: string; at: Date } | null;
  updatedAt: Date;
  can: { view: boolean; toggle: boolean; archive: boolean; members: boolean };
};

export type WorkflowMemberItem = Person & {
  role: keyof typeof WORKFLOW_ROLE_LABELS;
  /** 账号在用且有 workflow:view；为 false 时虽是成员也打不开 */
  canOpen: boolean;
};

// ───────────── 编辑器的可选项 ─────────────

/** AI 节点可选的助手 */
export type AgentOption = {
  id: string;
  name: string;
  /** 助手自己的默认模型 */
  model: string | null;
  /** 可以改用的模型 */
  models: string[];
};

/** AI 节点可以直选的模型服务。只有名称与模型：地址和密钥不能给编辑器 */
export type ProviderOption = {
  id: string;
  name: string;
  /** 服务的默认模型 */
  model: string;
  models: string[];
};

/** OA 动作节点可选的动作 */
export type ActionOption = { key: string; /** 所属的业务模块 */ module: ActionModule; label: string; description: string; effect: "read" | "write"; /** 可能的风险等级，只读为空 */ risks: RiskLevel[]; params: { key: string; type: TypeDecl; required: boolean; description: string | null }[]; /** 与 params 一一对应，带上填写用的控件 */ fields: ParamField[] };

/** 人工审批节点可选的流程与它的表单字段 */
export type ApprovalFlowOption = { key: string; name: string; fields: { name: string; label: string; type: string; required: boolean; options?: string[] }[] };

/** SQL 节点可选的外部数据库，不含地址 */
export type DatabaseOption = { id: string; name: string; kind: DatabaseKind; accessMode: DatabaseAccessMode };

/** 子流程节点可选的流程：本人此刻能运行的已发布版本，与它的输入 */
export type SubflowOption = { id: string; name: string; version: number; fields: { key: string; label: string | null; type: TypeDecl; required: boolean }[] };

export type EditorOptions = Omit<SkillOptions, "tools"> & {
  /** 能否使用 SQL 节点（workflow:manage）；不能时下面两项为空 */
  canUseSql: boolean;
  databases: DatabaseOption[];
  /** SQL 节点能查询的 OA 数据 */
  oaTables: { name: string; label: string; columns: readonly string[] }[];
  subflows: SubflowOption[];
  providers: ProviderOption[];
  /** 已启用的 MCP 工具，带上填写参数用的控件 */
  tools: (SkillOptions["tools"][number] & { fields: ParamField[] })[];
  /** 内容与 revision 取最新修订；草稿没有固定修订时，发布时固定 */
  skills: { id: string; name: string; revision: number; description: string | null; kind: SkillKind; params: SkillParam[] }[];
  approvalFlows: ApprovalFlowOption[];
};

// ───────────── 触发 ─────────────

/** 可以监听的事件 */
export const WORKFLOW_EVENT_LABELS = { "task.created": "任务新建", "task.status_changed": "任务状态变更", "task.assignee_changed": "任务负责人变更" } as const;
export type WorkflowEventType = keyof typeof WORKFLOW_EVENT_LABELS;

export const TRIGGER_KIND_LABELS: Record<string, string> = { SCHEDULE: "定时触发", EVENT: "事件触发", WEBHOOK: "Webhook 触发" };
/** 触发器表单里可选的；Webhook 单独管理（server/webhooks.ts） */
export const TRIGGER_FORM_KINDS = ["SCHEDULE", "EVENT"] as const;

export const TRIGGER_STATUS: Record<string, StatusMeta> = {
  fired: { label: "已触发", color: "green" },
  unmet: { label: "条件不成立", color: "gray" },
  missed: { label: "已错过", color: "yellow" },
  duplicate: { label: "重复", color: "gray" },
  failed: { label: "触发失败", color: "red" },
};

/** 配置已按触发方式解析；配置或条件无法识别时为 null */
export type WorkflowTriggerItem = {
  id: string;
  enabled: boolean;
  nextRunAt: Date | null;
  lastStatus: string | null;
  lastError: string | null;
  fixedInput: Record<string, unknown> | null;
  /** 固定输入与系统字段不满足当前版本开始节点的地方 */
  inputProblems: string[];
} & ({ kind: "SCHEDULE"; config: WorkflowSchedule | null } | { kind: "EVENT"; config: { event: WorkflowEventType } | null; conditions: TriggerCondition[] });
export type WorkflowSchedule = { timezone: string } & (
  | { schedule: "ONCE"; runAt: string }
  | { schedule: "DAILY"; timeOfDay: string }
  | { schedule: "WEEKLY"; timeOfDay: string; weekdays: number[] }
  | { schedule: "MONTHLY"; timeOfDay: string; day: number | "last" }
  | { schedule: "CRON"; expression: string }
  | { schedule: "INTERVAL"; intervalMinutes: number }
);
export const SCHEDULE_LABELS: Record<WorkflowSchedule["schedule"], string> = { ONCE: "一次", DAILY: "每天", WEEKLY: "每周", MONTHLY: "每月", INTERVAL: "间隔", CRON: "cron 表达式" };

export function describeTriggerSchedule(c: WorkflowSchedule): string {
  if (c.schedule === "MONTHLY") return describeSchedule({ scheduleKind: "DAILY", runAt: null, timeOfDay: c.timeOfDay, weekdays: [], intervalMinutes: null, timezone: c.timezone }).replace("每天", c.day === "last" ? "每月最后一天" : `每月 ${c.day} 日`);
  if (c.schedule === "CRON") return `cron ${c.expression}`;
  const { schedule, ...rest } = { timeOfDay: null, weekdays: [], intervalMinutes: null, runAt: null, ...c };
  return describeSchedule({ ...rest, scheduleKind: schedule });
}

/** 触发时由系统传入的运行输入，固定输入不能使用同名字段 */
export function systemInputKeys(kind: "SCHEDULE" | "EVENT", event?: WorkflowEventType): string[] {
  if (kind === "SCHEDULE") return ["scheduledAt"];
  return event === "task.created" ? ["event", "taskId"] : ["event", "taskId", "from", "to"];
}
/** 不论哪种触发方式都不能由固定输入填写 */
export const RESERVED_INPUT_KEYS = ["event", "taskId", "scheduledAt"];

// 事件条件：只有「字段、关系、值」，全部成立才触发。字段取处理事件时任务的现值，from / to 为变更前后的值

export const CONDITION_OPS = { eq: "等于", neq: "不等于", contains: "包含", not_contains: "不包含", empty: "为空", not_empty: "不为空" } as const;
export type ConditionOp = keyof typeof CONDITION_OPS;
export type ConditionField = "from" | "to" | "status" | "priority" | "projectId" | "assigneeId" | "title";
type ConditionValueKind = "status" | "priority" | "project" | "member" | "text";
export type TriggerCondition = { field: ConditionField; op: ConditionOp; /** 为空、不为空时没有 */ value?: string };
export const MAX_CONDITIONS = 10;
export const CONDITION_VALUE_MAX = 200;

export const OPS_OF_KIND: Record<ConditionValueKind, readonly ConditionOp[]> = {
  status: ["eq", "neq"],
  priority: ["eq", "neq"],
  project: ["eq", "neq", "empty", "not_empty"],
  member: ["eq", "neq", "empty", "not_empty"],
  text: ["contains", "not_contains", "eq", "neq"],
};
export const opNeedsValue = (op: ConditionOp) => op !== "empty" && op !== "not_empty";
/** 固定几种取值的字段 */
export const CONDITION_ENUMS: Partial<Record<ConditionValueKind, Record<string, StatusMeta>>> = { status: TASK_STATUS, priority: TASK_PRIORITY };

/** 某类事件可以用的条件字段 */
export function conditionFields(event: WorkflowEventType): { key: ConditionField; label: string; kind: ConditionValueKind }[] {
  const change = (label: string, kind: ConditionValueKind) => [{ key: "from" as const, label: `变更前${label}`, kind }, { key: "to" as const, label: `变更后${label}`, kind }];
  return [
    ...(event === "task.status_changed" ? change("状态", "status") : event === "task.assignee_changed" ? change("负责人", "member") : []),
    { key: "projectId", label: "项目", kind: "project" },
    { key: "title", label: "标题", kind: "text" },
    { key: "priority", label: "优先级", kind: "priority" },
    ...(event === "task.status_changed" ? [] : [{ key: "status" as const, label: "状态", kind: "status" as const }]),
    ...(event === "task.assignee_changed" ? [] : [{ key: "assigneeId" as const, label: "负责人", kind: "member" as const }]),
  ];
}

/** 触发表单的可选项 */
export type TriggerFormOptions = {
  projects: { id: string; name: string }[];
  members: { id: string; name: string }[];
  /** 触发时所用版本的开始节点输入 */
  fields: { key: string; label: string | null; type: string; required: boolean }[];
};

export type TriggerHistoryItem = { id: string; kind: string; status: string; runId: string | null; scheduledAt: Date | null; eventType: string | null; detail: string | null; createdAt: Date };
export type TriggerHistoryPage = { items: TriggerHistoryItem[]; nextCursor: string | null };

// ───────────── 运行 ─────────────

export type RunListItem = { id: string; mode: string; triggerKind: string; /** 重跑来源的运行 */ retryOfId: string | null; status: string; paused: boolean; mine: boolean; startedBy: Person | null; createdAt: Date; startedAt: Date | null; finishedAt: Date | null };

/** nextCursor 为 null 表示已经到底 */
export type RunPage = { items: RunListItem[]; nextCursor: string | null };
/** 运行记录页的页头与筛选项 */
export type RunsOverview = { name: string; canOpen: boolean; starters: { id: string; name: string }[] };

export type RunNodeItem = {
  id: string;
  nodeId: string;
  /** 循环中的第几轮，如 "2"、"0.1"；不在循环里为空串 */
  iterationKey: string;
  attempt: number;
  status: string;
  durationMs: number | null;
  startedAt: Date | null;
  error: { code: RunErrorCode; message: string } | null;
  /** 断点重跑时沿用原运行的结果，这次没有执行 */
  carried: boolean;
};

/** 「结果不明」、等人处置的节点 */
export type UnknownNode = { id: string; title: string; iterationKey: string };
export type UnknownDecision = "effective" | "retry";
export type RerunMode = "from_failed" | "full";

export type RunAuditItem = { id: string; action: string; detail: string | null; user: Person | null; createdAt: Date };

export type RunDetail = RunListItem & {
  workflowId: string;
  workflowName: string;
  /** 只有类别；明细在节点上 */
  error: RunErrorCode | null;
  nodeExecCount: number;
  aiCallCount: number;
  can: { open: boolean; cancel: boolean; step: boolean };
  /** 能做的重跑，与等待处置的节点；没有权限时都为空 */
  recover: { fromFailed: boolean; full: boolean; unknown: UnknownNode[] };
  /** 由这次运行重跑出来的，新的在前 */
  reruns: { id: string; status: string; createdAt: Date }[];
  canReadAudits: boolean;
  /** 本次运行的流程快照与节点；只给发起人与运行身份本人，其他人为 null */
  content: { definition: WorkflowDefinition | null; nodes: RunNodeItem[] } | null;
};

/** 节点的输入输出。变量是该节点能引用到的上游结果 */
export type RunNodeDetail = {
  id: string;
  /** 超过保留期，正文不再提供 */
  expired: boolean;
  input: unknown;
  output: unknown;
  /** AI 节点的调用信息：用助手时有 agent，直选时有 provider，都是名称；usage 为 null 表示模型服务没有返回用量 */
  ai: { agent?: string; provider?: string; model: string; calls: number; usage: { inputTokens: number | null; outputTokens: number | null } | null } | null;
  variables: { name: string; value: unknown }[];
};
