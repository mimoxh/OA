/**
 * 收件箱里的工作流待办与执行回执，都直接来自本人名下、由工作流生成的草稿。
 * 查询一律限定 userId：超级管理员与流程的其他成员也看不到别人的。确认、取消与撤销由草稿服务再次校验本人。
 */
import type { AiActionDraft, Prisma } from "@/generated/prisma/client";
import { buildActionCard } from "@/lib/ai/actions/card";
import { AI_ACTION_UNDO_WINDOW_MS } from "@/lib/ai/actions/catalog";
import type { DbClient } from "@/lib/db";
import type { Card } from "@/lib/im/types";

export type WorkflowCardItem = { id: string; card: Card; workflowName: string | null; at: string };

const TODO_LIMIT = 200;
/** 不能再撤销的回执只留最近几条，免得把下面的通知挤远 */
const RECEIPT_LIMIT = 6;

const mine = (userId: string): Prisma.AiActionDraftWhereInput => ({ userId, source: "workflow", planId: null, actionName: { not: null } });
const todoWhere = (userId: string): Prisma.AiActionDraftWhereInput => ({ ...mine(userId), status: { in: ["PENDING", "FAILED"] } });

export const countWorkflowTodos = (client: DbClient, userId: string): Promise<number> => client.aiActionDraft.count({ where: todoWhere(userId) });

/** 等本人确认的写操作，最近的在前 */
export async function loadWorkflowTodos(client: DbClient, userId: string): Promise<WorkflowCardItem[]> {
  return toCards(client, userId, await client.aiActionDraft.findMany({ where: todoWhere(userId), orderBy: { createdAt: "desc" }, take: TODO_LIMIT }));
}

/** 执行回执，最近的在前：还在撤销时限内的全部列出，其余（含已撤销的）只留最近几条 */
export async function loadWorkflowReceipts(client: DbClient, userId: string, now = new Date()): Promise<WorkflowCardItem[]> {
  const undoable: Prisma.AiActionDraftWhereInput = { status: "CONFIRMED", undoJson: { not: null }, decidedAt: { gt: new Date(now.getTime() - AI_ACTION_UNDO_WINDOW_MS) } };
  const orderBy = { decidedAt: "desc" } as const;
  const open = await client.aiActionDraft.findMany({ where: { ...mine(userId), ...undoable }, orderBy });
  const rest = await client.aiActionDraft.findMany({ where: { ...mine(userId), status: { in: ["CONFIRMED", "UNDONE"] }, id: { notIn: open.map((d) => d.id) } }, orderBy, take: RECEIPT_LIMIT });
  return toCards(client, userId, [...open, ...rest].sort((a, b) => (b.decidedAt?.getTime() ?? 0) - (a.decidedAt?.getTime() ?? 0)));
}

async function toCards(client: DbClient, userId: string, drafts: AiActionDraft[]): Promise<WorkflowCardItem[]> {
  if (!drafts.length) return [];
  const [owner, nodeRuns] = await Promise.all([
    client.user.findUnique({ where: { id: userId }, select: { name: true } }),
    client.workflowNodeRun.findMany({ where: { id: { in: drafts.flatMap((d) => d.workflowNodeRunId ?? []) } }, select: { id: true, run: { select: { workflow: { select: { name: true } } } } } }),
  ]);
  const names = new Map(nodeRuns.map((n) => [n.id, n.run.workflow.name]));
  return drafts.map((d) => ({
    id: d.id,
    card: buildActionCard(d, owner?.name ?? ""),
    workflowName: (d.workflowNodeRunId && names.get(d.workflowNodeRunId)) || null,
    at: (d.decidedAt ?? d.createdAt).toISOString(),
  }));
}
