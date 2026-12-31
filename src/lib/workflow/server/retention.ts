/**
 * 运行数据的保留期与定时维护（不依赖 next/*），由执行器的轮询带起（runner.ts），AI_WORKFLOW_RUNNER=off 时不运行。
 *
 * 到期只清空节点的输入输出，「未通过」的标记留下；运行与节点的状态、耗时、错误类别一直保留，超过元数据保留期的只计数。
 * 默认只统计不清理，确认数量后设 AI_WORKFLOW_RETENTION=purge 才真正清空，清空后无法恢复。
 */
import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { audit } from "@/lib/services/notify";
import { REJECTED_KEY, isRejected } from "../core/exits";
import { NODE_PAYLOAD_RETENTION_DAYS, RUN_METADATA_RETENTION_DAYS } from "../core/limits";
import type { RootClient } from "./engine";
import { cancelIdleStepRuns } from "./rerun";
import { purgeTriggerHistory } from "./triggers";

const DAY = 86_400_000;
/** 未通过的节点清空后只剩标记：执行器把它也记为 SUCCEEDED，没有标记就会显示成「成功」 */
const REJECTED_ONLY = JSON.stringify({ [REJECTED_KEY]: true });
const BATCH = 500;
/** 一次最多清理的批数，剩下的下次再清，不长时间占用执行器 */
const MAX_BATCHES = 40;

export type RetentionResult = {
  dryRun: boolean;
  /** 清空了（dryRun 时为可以清空）输入输出的节点记录数 */
  nodeRuns: number;
  /** 超过元数据保留期的运行数，不删除 */
  metadataExpiredRuns: number;
};
export type RetentionOptions = { /** 只统计不清理，默认 true */ dryRun?: boolean; payloadDays?: number; metadataDays?: number };

/** 清空过期的节点输入输出。没结束的运行还要用上游输出，不清理 */
export async function purgeExpiredPayloads(client: RootClient, now: Date, { dryRun = true, payloadDays = NODE_PAYLOAD_RETENTION_DAYS, metadataDays = RUN_METADATA_RETENTION_DAYS }: RetentionOptions = {}): Promise<RetentionResult> {
  const before = (days: number) => new Date(now.getTime() - days * DAY);
  const ended = { status: { in: ["SUCCEEDED", "REJECTED", "FAILED", "CANCELLED"] } } satisfies Prisma.WorkflowRunWhereInput;
  const due: Prisma.WorkflowNodeRunWhereInput = {
    AND: [
      { OR: [{ inputJson: { not: null } }, { AND: [{ outputJson: { not: null } }, { outputJson: { not: REJECTED_ONLY } }] }] },
      // 没开始执行的节点没有到期时间，按运行的创建时间算
      { OR: [{ payloadExpiresAt: { lte: now } }, { payloadExpiresAt: null, run: { createdAt: { lte: before(payloadDays) } } }] },
      { run: ended },
    ],
  };
  const metadataExpiredRuns = await client.workflowRun.count({ where: { ...ended, createdAt: { lte: before(metadataDays) } } });
  if (dryRun) return { dryRun, nodeRuns: await client.workflowNodeRun.count({ where: due }), metadataExpiredRuns };

  let nodeRuns = 0;
  for (let i = 0; i < MAX_BATCHES; i++) {
    const ids = (await client.workflowNodeRun.findMany({ where: due, take: BATCH, select: { id: true } })).map((r) => r.id);
    if (!ids.length) break;
    const marked = await client.workflowNodeRun.findMany({ where: { id: { in: ids }, outputJson: { contains: `"${REJECTED_KEY}":true` } }, select: { id: true, outputJson: true } });
    const rejected = marked.filter((r) => isRejected(JSON.parse(r.outputJson!))).map((r) => r.id);
    const purge = (where: Prisma.WorkflowNodeRunWhereInput, outputJson: string | null) => client.workflowNodeRun.updateMany({ where, data: { inputJson: null, outputJson } });
    if (rejected.length) nodeRuns += (await purge({ id: { in: rejected } }, REJECTED_ONLY)).count;
    nodeRuns += (await purge({ id: { in: ids, notIn: rejected } }, null)).count;
    if (ids.length < BATCH) break;
  }
  if (nodeRuns) await audit(client, { entityType: "workflow_retention", entityId: "node_payload", action: "payload_purged", detail: `清空 ${nodeRuns} 条过期节点记录的输入输出，执行记录保留` });
  return { dryRun, nodeRuns, metadataExpiredRuns };
}

/** 定时维护：取消闲置的单步运行，删除过期的触发历史，清理过期正文。一项出错不影响另一项 */
export async function runWorkflowMaintenance(client: RootClient, now: Date, log: (message: string) => void): Promise<void> {
  try {
    const cancelled = await cancelIdleStepRuns(client, now);
    if (cancelled) log(`[workflow] 取消了 ${cancelled} 个闲置的单步运行`);
  } catch (e) {
    console.error("[workflow] 清理闲置的单步运行失败", e instanceof Error ? e.message : e);
  }
  try {
    const deleted = await purgeTriggerHistory(client, now);
    if (deleted) log(`[workflow] 删除了 ${deleted} 条过期的触发历史`);
  } catch (e) {
    console.error("[workflow] 清理触发历史失败", e instanceof Error ? e.message : e);
  }
  try {
    const { dryRun, nodeRuns } = await purgeExpiredPayloads(client, now, { dryRun: process.env.AI_WORKFLOW_RETENTION !== "purge" });
    if (nodeRuns) log(dryRun ? `[workflow] 有 ${nodeRuns} 条节点记录的输入输出已过保留期，没有清理；设置 AI_WORKFLOW_RETENTION=purge 后才会清空` : `[workflow] 清空了 ${nodeRuns} 条过期节点记录的输入输出`);
  } catch (e) {
    console.error("[workflow] 清理过期的输入输出失败", e instanceof Error ? e.message : e);
  }
}
