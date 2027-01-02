/** 本人待处理卡片的查询条件与数量。只依赖数据库类型：定时任务、收件箱与巡检设置都用到 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";

/** 待确认，或执行失败可以重试 */
export const PENDING_DRAFT_WHERE = { planId: null, status: { in: ["PENDING", "FAILED"] } } satisfies Prisma.AiActionDraftWhereInput;
/** 待批准，或中途失败可以继续 */
export const PENDING_PLAN_WHERE = { status: { in: ["PENDING", "PARTIAL_FAILED"] } } satisfies Prisma.AiActionPlanWhereInput;

/** 各巡检任务还有几张卡片等本人处理 */
export async function pendingByInspection(client: DbClient, userId: string, taskIds: string[]): Promise<Record<string, number>> {
  if (!taskIds.length) return {};
  const where = { userId, reminderId: { in: taskIds } };
  const groups = await Promise.all([
    client.aiActionDraft.groupBy({ by: ["reminderId"], where: { ...PENDING_DRAFT_WHERE, ...where }, _count: { _all: true } }),
    client.aiActionPlan.groupBy({ by: ["reminderId"], where: { ...PENDING_PLAN_WHERE, ...where }, _count: { _all: true } }),
  ]);
  const out: Record<string, number> = {};
  for (const g of groups.flat()) if (g.reminderId) out[g.reminderId] = (out[g.reminderId] ?? 0) + g._count._all;
  return out;
}

/** 「立即执行一次」后统计本次产出的待处理卡片（单步卡 + 复合计划卡） */
export async function countProduced(client: DbClient, userId: string, reminderId: string, since: Date): Promise<number> {
  const where = { userId, reminderId, createdAt: { gte: since } };
  const [drafts, plans] = await Promise.all([client.aiActionDraft.count({ where: { ...where, planId: null } }), client.aiActionPlan.count({ where })]);
  return drafts + plans;
}
