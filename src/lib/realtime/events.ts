/**
 * 实时事件（经 publish 投递、客户端用 subscribeRealtime 接收）中由多个模块共用的事件类型。
 * 只含类型与类型守卫，客户端与服务端共用。
 */

export type RealtimeTableKind = "doc" | "base";

export const BASE_CHANGED_EVENT = "base.changed";
export const REF_CHANGED_EVENT = "ref.changed";

/** 一张表的行发生变化：rowIds 为受影响的行；为空数组表示表结构或视图变化，需要整表重新加载 */
export interface BaseChangedPayload {
  tableKind: RealtimeTableKind;
  tableRef: string;
  rowIds: string[];
}

export interface BaseChangedEvent extends BaseChangedPayload {
  type: typeof BASE_CHANGED_EVENT;
  at?: string;
}

/** 被引用的业务对象（如 { type: "doc", id }）的标题、状态等发生变化，引用它的链接卡片需要刷新 */
export interface RefChangedPayload {
  type: string;
  id: string;
}

/** 事件自身的 type 已用作事件名，所以被引用对象放在 ref 字段里 */
export interface RefChangedEvent {
  type: typeof REF_CHANGED_EVENT;
  ref: RefChangedPayload;
  at?: string;
}

export const WORKFLOW_RUN_EVENT = "workflow.run";

/**
 * AI 工作流的运行有变化：只提示重新读取，不带任何节点输入输出。
 * 收到的人不一定能读内容，读取时由服务端再次校验（src/lib/workflow/server/run-events.ts 决定发给谁）。
 */
export interface WorkflowRunEvent {
  type: typeof WORKFLOW_RUN_EVENT;
  runId: string;
  workflowId: string;
  status: string;
}

type AnyEvent = { type: string } & Record<string, unknown>;

export function isBaseChangedEvent(e: AnyEvent): e is AnyEvent & BaseChangedEvent {
  return (
    e.type === BASE_CHANGED_EVENT &&
    (e.tableKind === "doc" || e.tableKind === "base") &&
    typeof e.tableRef === "string" &&
    Array.isArray(e.rowIds) &&
    e.rowIds.every((id) => typeof id === "string")
  );
}

export function isWorkflowRunEvent(e: AnyEvent): e is AnyEvent & WorkflowRunEvent {
  return e.type === WORKFLOW_RUN_EVENT && typeof e.runId === "string" && typeof e.workflowId === "string" && typeof e.status === "string";
}

export function isRefChangedEvent(e: AnyEvent): e is AnyEvent & RefChangedEvent {
  if (e.type !== REF_CHANGED_EVENT) return false;
  const ref = e.ref as { type?: unknown; id?: unknown } | null | undefined;
  return typeof ref === "object" && ref !== null && typeof ref.type === "string" && typeof ref.id === "string";
}
