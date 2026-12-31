/**
 * 重跑、「结果不明」的人工处置，以及闲置单步运行的清理（不依赖 next/*）。
 *
 * - 重跑总是新建运行并用 retryOfId 关联，沿用原运行的流程快照、版本、运行身份与触发层数。
 * - 断点重跑把已有结果的节点记录复制到新运行，执行器看到结果就不会再执行它们。同一次运行只能续跑一次
 *   （dedupKey 唯一约束兜底），否则断点之后的写节点会做两遍；再次失败时从新的那次继续。
 * - 新运行的发起人沿用原值，不是点重跑的人：所有者可以代为重跑，但不会因此读到他人的输入输出。操作人记在审计里。
 * - 触发方式记为 MANUAL：有人在场，写操作走待拍板，失败也不停用别人依赖的触发。
 */
import "server-only";
import type { Prisma, WorkflowNodeRun } from "@/generated/prisma/client";
import type { DbClient, Tx } from "@/lib/db";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { audit } from "@/lib/services/notify";
import { parseDefinitionJson } from "../core/schema";
import type { WorkflowDefinition } from "../core/types";
import type { RerunMode, RunDetail, UnknownDecision } from "../definitions-shared";
import { nodeTitle } from "../editor/node-catalog";
import type { RunErrorCode } from "../run-errors";
import { WorkflowAccessError, assertWorkflowRunRead, canRecoverRun, type WorkflowAclRow, type WorkflowActor } from "./access";
import { WorkflowDefinitionError } from "./definitions";
import { STEP_TRIGGER, createWorkflowRun, toPayload, type RootClient } from "./engine";
import { checkRunIdentity } from "./identity";
import { definitionHash } from "./publish-approval";
import { queueRunUpdated } from "./run-events";
import { SUBFLOW_WAIT } from "./wait";

const ENDED = ["SUCCEEDED", "REJECTED", "FAILED", "CANCELLED"];
/** 停在半路的运行才有断点 */
const INTERRUPTED = ["FAILED", "CANCELLED"];
const EXPIRED = "这次运行的输入输出已超过保留期，不能重跑";

const continueKey = (runId: string) => `rerun:${runId}`;
const unknownRows = { status: "FAILED", error: { startsWith: `${"outcome_unknown" satisfies RunErrorCode}: ` } } as const satisfies Prisma.WorkflowNodeRunWhereInput;

// ───────────── 校验 ─────────────

const loadRun = (tx: Tx, runId: string, actorId: string) =>
  tx.workflowRun.findUniqueOrThrow({
    where: { id: runId },
    include: { version: { select: { status: true, contentHash: true } }, workflow: { select: { name: true, ownerId: true, enabled: true, archivedAt: true, members: { where: { userId: actorId }, select: { userId: true, role: true } } } } },
  });
type LoadedRun = Awaited<ReturnType<typeof loadRun>>;

/** 操作人的权限、流程与版本状态、运行身份，都按数据库现值 */
async function openForRecovery(tx: Tx, userId: string, runId: string): Promise<{ actor: WorkflowActor; run: LoadedRun }> {
  const { actor } = await assertWorkflowRunRead(tx, userId, runId, "meta");
  const run = await loadRun(tx, runId, actor.id);
  if (!canRecoverRun(actor, run.workflow, run)) throw new WorkflowAccessError(403, "role_insufficient", "只有发起人、运行身份本人、流程所有者或能运行该流程的管理员可以重跑和处置");
  // 执行器收尾后才清掉租约
  if (!ENDED.includes(run.status) || run.leaseToken) throw new Error("运行还没有结束");
  if (run.workflow.archivedAt) throw new WorkflowDefinitionError("archived", "流程已归档，恢复后才能重跑");
  if (run.mode === "LIVE") {
    if (!run.workflow.enabled) throw new Error("流程已停用，启用后才能重跑");
    if (run.version?.status !== "APPROVED" || definitionHash(JSON.parse(run.definitionJson)) !== run.version.contentHash) throw new Error("原运行的版本不可用，或内容与审批时不一致，不能重跑");
  }
  const checked = await checkRunIdentity(tx, { workflowId: run.workflowId, runAsUserId: run.runAsUserId, mode: run.mode === "TRIAL" ? "TRIAL" : "LIVE" });
  if (!checked.ok) throw new Error(`不能重跑：${checked.message}`);
  if (await tx.workflowRun.count({ where: { workflowId: run.workflowId, retryOfId: runId, status: { notIn: ENDED } } })) throw new Error("上一次重跑还没有结束");
  return { actor, run };
}

/** 运行详情里能做的重跑与等待处置的节点。流程停用、身份失效等在操作时再说明原因 */
export async function recoveryOf(client: DbClient, actor: WorkflowActor, workflow: WorkflowAclRow & { archivedAt: Date | null }, run: { id: string; status: string; mode: string; startedById: string | null; runAsUserId: string }): Promise<RunDetail["recover"]> {
  if (!ENDED.includes(run.status) || workflow.archivedAt || !canRecoverRun(actor, workflow, run)) return { fromFailed: false, full: false, unknown: [] };
  if (!INTERRUPTED.includes(run.status)) return { fromFailed: false, full: true, unknown: [] };
  const rows = await client.workflowNodeRun.findMany({ where: { runId: run.id, ...unknownRows }, orderBy: [{ startedAt: "asc" }, { id: "asc" }], select: { id: true, nodeId: true, iterationKey: true } });
  const continued = await client.workflowRun.count({ where: { dedupKey: continueKey(run.id) } });
  if (!rows.length) return { fromFailed: !continued, full: true, unknown: [] };
  const { definitionJson } = await client.workflowRun.findUniqueOrThrow({ where: { id: run.id }, select: { definitionJson: true } });
  const parsed = parseDefinitionJson(definitionJson);
  const titles = new Map(parsed.ok ? parsed.definition.nodes.map((n) => [n.id, nodeTitle(n)]) : []);
  return { fromFailed: false, full: true, unknown: rows.map((r) => ({ id: r.id, title: titles.get(r.nodeId) ?? r.nodeId, iterationKey: r.iterationKey })) };
}

// ───────────── 重跑 ─────────────

const keyOf = (nodeId: string, iterationKey: string) => `${nodeId}@${iterationKey}`;

/** 每个节点每一轮的最近一次执行 */
function latestRows(rows: readonly WorkflowNodeRun[]): Map<string, WorkflowNodeRun> {
  return new Map([...rows].sort((a, b) => a.attempt - b.attempt).map((r) => [keyOf(r.nodeId, r.iterationKey), r]));
}

/**
 * 断点重跑沿用的节点记录；没列出的由执行器重新执行。
 * - 成功的沿用。
 * - 没走完的循环恢复为执行中：已有结果的各轮照样跳过，从中断的那一轮继续。
 * - 停下时还在等外部结果的恢复为等待：单据已经提交过，不能再提交一次。等子流程的除外：子运行已随父运行取消，要重新建立。
 * - 失败或跳过的只有在同一轮的下游已经执行过时才沿用，即汇聚节点已忽略这条分支。
 */
function carriedRows(definition: WorkflowDefinition, rows: readonly WorkflowNodeRun[], now: Date): Prisma.WorkflowNodeRunCreateManyRunInput[] {
  const latest = latestRows(rows);
  const loops = new Set(definition.nodes.filter((n) => n.type === "loop").map((n) => n.id));
  const consumed = (row: WorkflowNodeRun): boolean => {
    const reached = new Set([row.nodeId]);
    for (const id of reached) for (const e of definition.edges) if (e.source === id) reached.add(e.target);
    reached.delete(row.nodeId);
    return [...reached].some((id) => {
      const status = latest.get(keyOf(id, row.iterationKey))?.status;
      return status !== undefined && status !== "SKIPPED" && status !== "PENDING";
    });
  };
  const resumed = (row: WorkflowNodeRun): Partial<WorkflowNodeRun> | null => {
    if (row.status === "SUCCEEDED") return {};
    if ((row.status === "FAILED" || row.status === "SKIPPED") && consumed(row)) return {};
    if (loops.has(row.nodeId)) return row.inputJson && row.status !== "SKIPPED" ? { status: "RUNNING", error: null, finishedAt: null } : null;
    return row.status === "CANCELLED" && row.waitKind && row.waitKind !== SUBFLOW_WAIT ? { status: "WAITING", resumeAt: now, finishedAt: null } : null;
  };
  return [...latest.values()].flatMap((row) => {
    const change = resumed(row);
    if (!change) return [];
    const { nodeId, iterationKey, status, inputJson, outputJson, payloadExpiresAt, waitKind, waitRefId, resumeAt, durationMs, error, startedAt, finishedAt } = row;
    // 沿用的正文按原来的时间到期，不因重跑延长
    return [{ nodeId, iterationKey, status, inputJson, outputJson, payloadExpiresAt, waitKind, waitRefId, resumeAt, durationMs, error, startedAt, finishedAt, ...change }];
  });
}

const expired = (row: { payloadExpiresAt: Date | null }, now: Date) => row.payloadExpiresAt !== null && row.payloadExpiresAt <= now;

async function startRerun(tx: Tx, actor: WorkflowActor, run: LoadedRun, mode: RerunMode, now: Date): Promise<{ id: string }> {
  const parsed = parseDefinitionJson(run.definitionJson);
  if (!parsed.ok) throw new Error("原运行的流程内容无法识别，不能重跑");
  const rows = await tx.workflowNodeRun.findMany({ where: { runId: run.id }, orderBy: [{ startedAt: "asc" }, { id: "asc" }] });
  const start = parsed.definition.nodes.find((n) => n.type === "start" && n.parentId === undefined);
  const first = latestRows(rows).get(keyOf(start?.id ?? "", ""));
  if (!first?.inputJson || expired(first, now)) throw new Error(EXPIRED);

  let carried: Prisma.WorkflowNodeRunCreateManyRunInput[] | undefined;
  if (mode === "from_failed") {
    if (!INTERRUPTED.includes(run.status)) throw new Error("运行没有失败，不需要断点重跑");
    if (await tx.workflowNodeRun.count({ where: { runId: run.id, ...unknownRows } })) throw new Error("还有结果不明的节点，请先逐个处置");
    if (await tx.workflowRun.count({ where: { dedupKey: continueKey(run.id) } })) throw new Error("已经从这次运行断点重跑过，请到新的运行里继续");
    if (first.status === "SUCCEEDED") {
      carried = carriedRows(parsed.definition, rows, now);
      if (carried.some((r) => expired({ payloadExpiresAt: r.payloadExpiresAt as Date | null }, now) || (r.status === "SUCCEEDED" && !r.outputJson))) throw new Error(EXPIRED);
    }
  }
  const { id } = await createWorkflowRun(tx, {
    workflowId: run.workflowId,
    versionId: run.versionId,
    definitionJson: run.definitionJson,
    mode: run.mode === "TRIAL" ? "TRIAL" : "LIVE",
    triggerKind: "MANUAL",
    runAsUserId: run.runAsUserId,
    startedById: run.startedById,
    input: JSON.parse(first.inputJson),
    chainDepth: run.chainDepth,
    retryOfId: run.id,
    ...(mode === "from_failed" ? { dedupKey: continueKey(run.id), carried } : {}),
  });
  await audit(tx, { entityType: "workflow", entityId: run.workflowId, action: mode === "full" ? "run_rerun_full" : "run_rerun_from_failed", detail: `「${run.workflow.name}」：运行 ${run.id} 重跑为 ${id}`, userId: actor.id });
  await queueRunUpdated(tx, id);
  await queueRunUpdated(tx, run.id);
  return { id };
}

/** from_failed：从失败处继续，已成功的节点不再执行；full：用原来的输入从头执行，之前的写入会再做一次 */
export async function rerunWorkflow(root: RootClient, userId: string, runId: string, mode: RerunMode, now = new Date()): Promise<{ id: string }> {
  return root.$transaction(async (tx) => {
    const { actor, run } = await openForRecovery(tx, userId, runId);
    return startRerun(tx, actor, run, mode, now);
  });
}

// ───────────── 结果不明 ─────────────

/**
 * 人工核对后处置「结果不明」的节点。effective：已经生效，用 output（不填为空）当作它的输出，不再执行；retry：没有生效，重新执行。
 * 这次运行里全部处置完后从断点继续，返回新的运行；还有没处置的返回 null。不能继续时处置一并回滚。
 */
export async function resolveUnknownNode(root: RootClient, userId: string, input: { runId: string; nodeRunId: string; decision: UnknownDecision; output?: unknown }, now = new Date()): Promise<{ runId: string | null }> {
  return root.$transaction(async (tx) => {
    const { actor, run } = await openForRecovery(tx, userId, input.runId);
    const effective = input.decision === "effective";
    const { count } = await tx.workflowNodeRun.updateMany({
      where: { id: input.nodeRunId, runId: run.id, ...unknownRows },
      // 重试的保留原来的错误说明，留作记录；清掉等待信息，免得被当成还在等结果
      data: effective ? { status: "SUCCEEDED", outputJson: toPayload(input.output, "节点输出"), error: null } : { status: "CANCELLED", waitKind: null, waitRefId: null },
    });
    if (!count) throw new Error("节点不需要处置，可能已经处置过，请刷新");
    const { nodeId, iterationKey } = await tx.workflowNodeRun.findUniqueOrThrow({ where: { id: input.nodeRunId }, select: { nodeId: true, iterationKey: true } });
    await audit(tx, { entityType: "workflow", entityId: run.workflowId, action: effective ? "run_outcome_effective" : "run_outcome_retry", detail: `「${run.workflow.name}」：运行 ${run.id} 的节点 ${nodeId}${iterationKey && `（轮次 ${iterationKey}）`}`, userId: actor.id });
    if (await tx.workflowNodeRun.count({ where: { runId: run.id, ...unknownRows } })) {
      await queueRunUpdated(tx, run.id);
      return { runId: null };
    }
    return { runId: (await startRerun(tx, actor, run, "from_failed", now)).id };
  });
}

// ───────────── 闲置的单步运行 ─────────────

/** 单步运行停下后这么久没人继续就取消 */
export const STEP_IDLE_MS = 24 * 3_600_000;
const STEP_BATCH = 50;

/** 取消停在两步之间太久的单步运行，返回取消的个数。在等外部结果的不算闲置 */
export async function cancelIdleStepRuns(client: RootClient, now: Date, idleMs = STEP_IDLE_MS): Promise<number> {
  const cutoff = new Date(now.getTime() - idleMs);
  const idle: Prisma.WorkflowRunWhereInput = {
    triggerKind: STEP_TRIGGER,
    status: "WAITING",
    createdAt: { lte: cutoff },
    nodeRuns: { none: { OR: [{ status: "WAITING" }, { startedAt: { gt: cutoff } }, { finishedAt: { gt: cutoff } }] } },
  };
  const found = await client.workflowRun.findMany({ where: idle, take: STEP_BATCH, select: { id: true, workflowId: true, workflow: { select: { name: true } } } });
  let cancelled = 0;
  for (const run of found) {
    const { flush } = await withRealtimeBuffer(() =>
      client.$transaction(async (tx) => {
        // 可能刚好有人点了继续
        const { count } = await tx.workflowRun.updateMany({ where: { id: run.id, ...idle }, data: { status: "CANCELLED", finishedAt: now } });
        if (!count) return;
        cancelled++;
        await tx.workflowNodeRun.updateMany({ where: { runId: run.id, status: "PENDING" }, data: { status: "CANCELLED", finishedAt: now } });
        await audit(tx, { entityType: "workflow", entityId: run.workflowId, action: "run_step_timeout", detail: `「${run.workflow.name}」：单步运行 ${run.id} 停下后无人继续` });
        await queueRunUpdated(tx, run.id);
      }),
    );
    await flush().catch((e) => console.error("[workflow] 通知下发失败", run.id, e));
  }
  return cancelled;
}
