/**
 * 业务事件 Outbox 的写入端：业务服务在自己的事务里调用 emitWorkflowEvent，业务回滚则事件一起消失。
 * 消费与触发在 triggers.ts。这里会被 PMS 与 Orca 的服务引用，不要引用执行器与节点。
 */
import "server-only";
import { AsyncLocalStorage } from "node:async_hooks";
import type { Prisma } from "@/generated/prisma/client";
import { getDisabledApps } from "@/lib/apps-store";
import type { DbClient } from "@/lib/db";
import { WORKFLOW_EVENT_LABELS, type WorkflowEventType } from "../definitions-shared";

export const WORKFLOW_EVENT_TYPES = Object.keys(WORKFLOW_EVENT_LABELS) as WorkflowEventType[];
export type { WorkflowEventType };

/** 流程触发流程最多几层：人为操作触发的运行是 0 层，它造成的事件触发的运行是 1 层，依此类推 */
export const MAX_CHAIN_DEPTH = 3;

/** 只存对象 id 与变更字段；标题等内容由运行身份按自己的权限读取 */
type NewEvent = { entityId: string; actorId: string | null } & ({ type: "task.created" } | { type: "task.status_changed" | "task.assignee_changed"; from: string | null; to: string | null });

/** 流程此刻可以被触发 */
export const TRIGGERABLE_WORKFLOW = { enabled: true, archivedAt: null, publishedVersionId: { not: null } } as const satisfies Prisma.WorkflowWhereInput;

/** 在听某类事件的触发器。configJson 由 trigger-config.ts 写入，事件触发器只有 event 一个字段 */
export const listeningTo = (type: string) => ({ kind: "EVENT", enabled: true, configJson: JSON.stringify({ event: type }), workflow: TRIGGERABLE_WORKFLOW }) satisfies Prisma.WorkflowTriggerWhereInput;

const origin = new AsyncLocalStorage<string>();

/** fn 里发出的事件都算这次节点执行（WorkflowNodeRun.id）造成的；没有节点执行时原样调用 */
export function withWorkflowOrigin<T>(nodeRunId: string | null | undefined, fn: () => Promise<T>): Promise<T> {
  return nodeRunId ? origin.run(nodeRunId, fn) : fn();
}

/** 须用业务写入的事务 client 调用。值没有变化、没有流程在听或插件停用时不写 */
export async function emitWorkflowEvent(tx: DbClient, event: NewEvent): Promise<void> {
  if (event.type !== "task.created" && event.from === event.to) return;
  if (!(await tx.workflowTrigger.findFirst({ where: listeningTo(event.type), select: { id: true } }))) return;
  if ((await getDisabledApps(tx)).has("workflow")) return;
  const nodeRunId = origin.getStore();
  const cause = nodeRunId ? await tx.workflowNodeRun.findUnique({ where: { id: nodeRunId }, select: { run: { select: { id: true, chainDepth: true } } } }) : null;
  const chainDepth = cause ? cause.run.chainDepth + 1 : 0;
  if (chainDepth > MAX_CHAIN_DEPTH) return;
  await tx.workflowEvent.create({
    data: {
      type: event.type,
      entityId: event.entityId,
      changeJson: JSON.stringify(event.type === "task.created" ? {} : { from: event.from, to: event.to }),
      actorId: event.actorId,
      chainDepth,
      originRunId: cause?.run.id ?? null,
    },
  });
}
