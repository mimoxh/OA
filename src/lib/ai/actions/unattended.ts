/**
 * 无人值守的工作流（定时 / 事件触发）自动执行 L1 的条件、频控与熔断。网关是唯一调用方。
 *
 * - 条件：运行信息齐全且有已发布版本、不在定时巡检中、动作在目录里标了 unattendedL1；缺一项都退回待拍板。
 * - 频控：在执行的同一事务里先占位再计数，超出时整个事务回滚，由网关改发待拍板卡。
 * - 熔断：按流程版本记录，持续到重新启用触发（审计动作 enable）或换了版本（回滚也会生成新版本），不随时间自动恢复。
 *   状态存在审计日志（对象为流程版本）：Web、协同、实时是三个进程，不能放内存。
 *
 * 频控不看 autoApproved，那是个人信任策略的额度。
 */
import type { AiActionDraft, Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { audit, notify } from "@/lib/services/notify";
import { workflowHref } from "@/lib/workflow/href";
import { hasWorkflowRun, type AiToolContext } from "../tools/context";
import { aiActionMeta } from "./catalog";

export const AUTO_RUN_LIMITS = { workflowPerMinute: 10, userPerMinute: 20, userPerDay: 200 } as const;
export const AUTO_RUN_BREAKER = { undos: 3, undoWindowMs: 3600_000, failures: 5 } as const;
const MINUTE = 60_000;
const DAY = 86_400_000;
/** 熔断状态的审计对象，entityId 为 WorkflowVersion.id */
const BREAKER_ENTITY = "workflow_version";

type WorkflowRunInfo = NonNullable<AiToolContext["workflowRun"]>;
export type AutoRun = Omit<WorkflowRunInfo, "versionId" | "trigger"> & { versionId: string; trigger: "schedule" | "event"; userId: string };

/** 不能自动执行：本次改为待拍板，message 为给用户看的原因 */
export class AutoRunHeld extends Error {}

export const TRIGGER_LABELS: Record<AutoRun["trigger"], string> = { schedule: "定时触发", event: "事件触发" };

/** 本次 L1 可以自动执行时返回运行信息，否则 null。风险等级由网关判断 */
export function autoRunOf(ctx: AiToolContext, actionName: string): AutoRun | null {
  const run = ctx.workflowRun;
  if (ctx.source !== "workflow" || ctx.proactiveRun || !hasWorkflowRun(run) || !run.versionId) return null;
  if (run.trigger !== "schedule" && run.trigger !== "event") return null;
  if (aiActionMeta(actionName)?.unattendedL1 !== true) return null;
  return { ...run, versionId: run.versionId, trigger: run.trigger, userId: ctx.user.id };
}

// ── 草稿与运行的关联 ──
// 经 AiActionDraft.workflowNodeRunId（唯一）关联到 WorkflowNodeRun：一次节点执行最多产生一条草稿，重复调用由网关返回原来的结果。

/** 本次节点执行已经产生的草稿 */
export async function draftOfNodeRun(ctx: Pick<AiToolContext, "client" | "source" | "workflowRun">): Promise<AiActionDraft | null> {
  const id = ctx.source === "workflow" && ctx.workflowRun?.nodeRunId;
  return id ? ctx.client.aiActionDraft.findUnique({ where: { workflowNodeRunId: id } }) : null;
}

/** 无人值守的正式运行 */
const UNATTENDED_RUN = { mode: "LIVE", triggerKind: { not: "MANUAL" }, versionId: { not: null } } as const satisfies Prisma.WorkflowRunWhereInput;

/** 自动执行过的草稿数（含已撤销的）；不含手动运行与确认后执行的。where 须限定时间范围 */
async function countAutoRuns(tx: DbClient, where: Prisma.AiActionDraftWhereInput, of: { workflowId?: string; versionId?: string } = {}): Promise<number> {
  const drafts = await tx.aiActionDraft.findMany({ where: { ...where, source: "workflow", executionMode: "direct", workflowNodeRunId: { not: null } }, select: { workflowNodeRunId: true } });
  if (!drafts.length) return 0;
  const nodeRuns = await tx.workflowNodeRun.findMany({ where: { id: { in: drafts.flatMap((d) => d.workflowNodeRunId ?? []) }, run: { AND: [UNATTENDED_RUN, of] } }, select: { id: true } });
  return nodeRuns.length;
}

// ── 频控 ──

/** 在占位之后、执行之前调用，与占位同一事务 */
export async function assertAutoRunAllowed(tx: DbClient, run: AutoRun, now: Date): Promise<void> {
  if (await suspendedSince(tx, run)) throw new AutoRunHeld("该流程因多次被撤销或执行失败已暂停自动执行");
  const within = (windowMs: number) => ({ createdAt: { gt: new Date(now.getTime() - windowMs) } });
  const { workflowPerMinute, userPerMinute, userPerDay } = AUTO_RUN_LIMITS;
  if ((await countAutoRuns(tx, within(MINUTE), { workflowId: run.workflowId })) > workflowPerMinute) throw new AutoRunHeld(`该流程每分钟最多自动执行 ${workflowPerMinute} 次`);
  const { userId } = run;
  if ((await countAutoRuns(tx, { ...within(MINUTE), userId })) > userPerMinute) throw new AutoRunHeld(`同一运行身份每分钟最多自动执行 ${userPerMinute} 次`);
  if ((await countAutoRuns(tx, { ...within(DAY), userId })) > userPerDay) throw new AutoRunHeld(`同一运行身份每天最多自动执行 ${userPerDay} 次`);
}

// ── 熔断 ──

type BreakerKey = { workflowId: string; versionId: string };

/** 最近一次启用触发的时间：在此之前的熔断、撤销与失败都不再算 */
async function enabledAt(tx: DbClient, workflowId: string): Promise<Date> {
  const row = await tx.auditLog.findFirst({ where: { entityType: "workflow", entityId: workflowId, action: "enable" }, orderBy: { createdAt: "desc" }, select: { createdAt: true } });
  return row?.createdAt ?? new Date(0);
}

async function suspendedSince(tx: DbClient, { workflowId, versionId }: BreakerKey): Promise<boolean> {
  const since = await enabledAt(tx, workflowId);
  return !!(await tx.auditLog.findFirst({ where: { entityType: BREAKER_ENTITY, entityId: versionId, action: "auto_suspended", createdAt: { gt: since } }, select: { id: true } }));
}

/** 记录一次执行失败。执行的事务已回滚，须在新的事务里调用 */
export async function recordAutoRunFailure(tx: DbClient, run: AutoRun, actionLabel: string): Promise<void> {
  await audit(tx, { entityType: BREAKER_ENTITY, entityId: run.versionId, action: "auto_failed", detail: `「${run.name}」：${actionLabel}（无人值守，${TRIGGER_LABELS[run.trigger]}，运行 ${run.runId}）`, userId: run.userId });
  const since = await enabledAt(tx, run.workflowId);
  const failures = await tx.auditLog.findMany({ where: { entityType: BREAKER_ENTITY, entityId: run.versionId, action: "auto_failed", createdAt: { gt: since } }, orderBy: { createdAt: "desc" }, take: AUTO_RUN_BREAKER.failures, select: { createdAt: true } });
  if (failures.length < AUTO_RUN_BREAKER.failures) return;
  // 最近这几次失败之间没有成功过才算连续。同一版本的运行身份固定，按人缩小范围
  const first = failures[failures.length - 1].createdAt;
  if (!(await countAutoRuns(tx, { userId: run.userId, createdAt: { gte: first } }, { versionId: run.versionId }))) await suspend(tx, run, `连续 ${AUTO_RUN_BREAKER.failures} 次自动执行失败`);
}

/** 撤销一条草稿后调用；不是自动执行的不处理 */
export async function recordAutoRunUndo(tx: DbClient, draft: Pick<AiActionDraft, "source" | "executionMode" | "workflowNodeRunId">, now: Date): Promise<void> {
  if (draft.source !== "workflow" || draft.executionMode !== "direct" || !draft.workflowNodeRunId) return;
  const run = await tx.workflowRun.findFirst({ where: { AND: [UNATTENDED_RUN, { nodeRuns: { some: { id: draft.workflowNodeRunId } } }] }, select: { workflowId: true, versionId: true } });
  if (!run?.versionId) return;
  const key = { workflowId: run.workflowId, versionId: run.versionId };
  const since = new Date(Math.max(now.getTime() - AUTO_RUN_BREAKER.undoWindowMs, (await enabledAt(tx, key.workflowId)).getTime()));
  const undos = await countAutoRuns(tx, { status: "UNDONE", undoneAt: { gt: since } }, key);
  if (undos >= AUTO_RUN_BREAKER.undos) await suspend(tx, key, `1 小时内有 ${AUTO_RUN_BREAKER.undos} 次自动执行被撤销`);
}

async function suspend(tx: DbClient, key: BreakerKey, reason: string): Promise<void> {
  if (await suspendedSince(tx, key)) return;
  const workflow = await tx.workflow.findUnique({ where: { id: key.workflowId }, select: { name: true, ownerId: true } });
  if (!workflow) return;
  await audit(tx, { entityType: BREAKER_ENTITY, entityId: key.versionId, action: "auto_suspended", detail: `「${workflow.name}」：${reason}` });
  await notify(tx, {
    userIds: [workflow.ownerId],
    type: "workflow",
    title: `工作流「${workflow.name}」已暂停自动执行`,
    body: `${reason}，之后的写操作都改为待拍板。检查流程后重新启用触发或发布新版本即可恢复。`,
    link: workflowHref(),
  });
}
