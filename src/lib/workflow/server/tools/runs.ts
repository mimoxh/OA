/**
 * 运行记录。状态、耗时与错误类别是元数据，能看流程的人与 workflow:manage 都能读；
 * 节点的记录、错误明细与输入输出只给发起人与运行身份本人，其他人连有哪些节点执行过也看不到。
 */
import "server-only";
import type { DbClient } from "@/lib/db";
import { WORKFLOW_RUN_STATUS, type RunDetail, type RunListItem, type RunNodeDetail, type RunNodeItem } from "../../definitions-shared";
import { RUN_TRIGGER_FILTERS, type RunFilter } from "../../run-filter";
import { assertWorkflowAccess, runNotFound } from "../access";
import { WorkflowDefinitionError } from "../definitions";
import { getWorkflowRun, getWorkflowRunNode, listWorkflowRuns } from "../runs";
import { redact } from "./redact";

export const RUNS_PAGE_MAX = 50;
const RUNS_PAGE_DEFAULT = 20;

/** from（含）、before（不含）是 ISO 时间；cursor 是上一页的 nextCursor */
export type RunsToolFilter = { status?: string; trigger?: string; startedBy?: string; from?: string; before?: string; cursor?: string | null; limit?: number };

const iso = (d: Date | null) => d?.toISOString() ?? null;
const invalid = (message: string) => new WorkflowDefinitionError("invalid_input", message);

const runItem = (r: RunListItem) => ({
  id: r.id,
  mode: r.mode,
  trigger: r.triggerKind,
  retryOfId: r.retryOfId,
  status: r.status,
  paused: r.paused,
  startedBy: r.startedBy?.name ?? null,
  createdAt: r.createdAt.toISOString(),
  startedAt: iso(r.startedAt),
  finishedAt: iso(r.finishedAt),
});
export type RunToolItem = ReturnType<typeof runItem>;

function time(name: string, text: string): Date {
  const at = new Date(text);
  if (Number.isNaN(at.getTime())) throw invalid(`${name} 不是有效的时间`);
  return at;
}

/** 不认识的取值报错，不当作没有筛选 */
function readFilter({ status, trigger, startedBy, from, before }: RunsToolFilter): RunFilter {
  if (status && !Object.hasOwn(WORKFLOW_RUN_STATUS, status)) throw invalid(`status 只能是 ${Object.keys(WORKFLOW_RUN_STATUS).join("、")}`);
  if (trigger && !RUN_TRIGGER_FILTERS.some((t) => t.value === trigger)) throw invalid(`trigger 只能是 ${RUN_TRIGGER_FILTERS.map((t) => t.value).join("、")}`);
  return { status, trigger, startedBy, ...(from ? { from: time("from", from) } : {}), ...(before ? { before: time("before", before) } : {}) };
}

/** 流程的运行，新的在前，只有元数据 */
export async function listWorkflowRunsTool(client: DbClient, userId: string, workflowId: string, filter: RunsToolFilter = {}): Promise<{ items: RunToolItem[]; nextCursor: string | null }> {
  await assertWorkflowAccess(client, userId, workflowId, "view_meta");
  const { limit = RUNS_PAGE_DEFAULT, cursor } = filter;
  if (!Number.isInteger(limit) || limit < 1 || limit > RUNS_PAGE_MAX) throw invalid(`limit 须为 1 到 ${RUNS_PAGE_MAX} 的整数`);
  const page = await listWorkflowRuns(client, userId, workflowId, readFilter(filter), cursor ?? null, limit);
  return { items: page.items.map(runItem), nextCursor: page.nextCursor };
}

export type RunToolNode = Pick<RunNodeItem, "nodeId" | "iterationKey" | "attempt" | "status" | "durationMs" | "error"> & { nodeRunId: string };
export type RunToolDetail = RunToolItem & {
  workflowId: string;
  /** 错误类别 */
  error: RunDetail["error"];
  nodeExecCount: number;
  aiCallCount: number;
  /** 能否读节点的记录；为 false 时 nodes 为 null */
  payload: boolean;
  nodes: RunToolNode[] | null;
  /** 只在指定 nodeRunId 时有。超过保留期的 expired 为 true，没有内容 */
  node?: Pick<RunNodeDetail, "expired" | "input" | "output"> & { nodeRunId: string };
};

/** 一次运行。nodeRunId 指定时另带那次节点执行的输入输出，没有权限会报错。凭据遮住 */
export async function getWorkflowRunTool(client: DbClient, userId: string, workflowId: string, runId: string, { nodeRunId }: { nodeRunId?: string } = {}): Promise<RunToolDetail> {
  await assertWorkflowAccess(client, userId, workflowId, "view_meta");
  const run = await getWorkflowRun(client, userId, runId);
  // 看得到但属于别的流程，也按不存在处理
  if (run.workflowId !== workflowId) throw runNotFound();
  const detail: RunToolDetail = {
    ...runItem(run),
    workflowId,
    error: run.error,
    nodeExecCount: run.nodeExecCount,
    aiCallCount: run.aiCallCount,
    payload: run.content !== null,
    nodes: run.content && run.content.nodes.map(({ id, nodeId, iterationKey, attempt, status, durationMs, error }) => ({ nodeRunId: id, nodeId, iterationKey, attempt, status, durationMs, error: redact(error) })),
  };
  if (nodeRunId === undefined) return detail;
  const { expired, input, output } = await getWorkflowRunNode(client, userId, runId, nodeRunId);
  return { ...detail, node: { nodeRunId, expired, input: redact(input), output: redact(output) } };
}
