/**
 * 执行器的抢占与轮询，在实时服务里启动（不依赖 next/*）。每次轮询先处理到期的计划与业务事件（triggers.ts），再取运行。
 *
 * 可以有多个执行器同时轮询，互斥与并发上限都由数据库保证：抢占在一个事务里先写租约（拿到写锁）再计数，
 * 超过上限就回滚。租约到期没续的运行由任意执行器接手，恢复规则见 engine.ts。
 * 轮询还定时做一次维护：取消闲置的单步运行，清理过期正文（retention.ts）。
 */
import "server-only";
import { randomUUID } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { getDisabledApps } from "@/lib/apps-store";
import { db, type DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { MAX_CONCURRENT_RUNS, MAX_RUNS_PER_WORKFLOW } from "../core/limits";
import { WorkflowAccessError, assertWorkflowRunRead, canCancelRun } from "./access";
import { closeCancelledRun, executeRun, type EngineOptions, type RootClient, type RunOutcome } from "./engine";
import { DEFAULT_HOOKS } from "./identity";
import { NODE_ADAPTERS, workflowActionCatalog } from "./nodes";
import { runWorkflowMaintenance } from "./retention";
import { queueRunUpdated, runUpdatePublisher } from "./run-events";
import { runTriggerTick } from "./triggers";

export const LEASE_MS = 60_000;
const HEARTBEAT_MS = 5_000;
const POLL_MS = 2_000;
/** 清理闲置单步运行与过期正文的间隔，启动后先做一次 */
const MAINTENANCE_MS = 3_600_000;
const CANDIDATES = 20;

export type RunnerOptions = Partial<Pick<EngineOptions, "adapters" | "actions" | "hooks" | "heartbeatMs" | "onUpdate">>;

type Lease = { runId: string; leaseToken: string };

/** 可以取走的运行：排队中、等待到期，或执行器中断后租约过期 */
const claimable = (now: Date): Prisma.WorkflowRunWhereInput => ({
  OR: [
    { status: "QUEUED" },
    { status: "RUNNING", OR: [{ lockedUntil: null }, { lockedUntil: { lte: now } }] },
    { status: "WAITING", nodeRuns: { some: { status: "WAITING", resumeAt: { lte: now } } } },
  ],
});
const executing = (now: Date) => ({ status: "RUNNING", lockedUntil: { gt: now } }) satisfies Prisma.WorkflowRunWhereInput;

class LimitReached extends Error {
  constructor(readonly scope: "global" | "workflow") {
    super(scope);
  }
}

async function claim(client: RootClient, runId: string, now: Date): Promise<Lease | null> {
  const leaseToken = randomUUID();
  return client.$transaction(async (tx) => {
    const { count } = await tx.workflowRun.updateMany({ where: { id: runId, ...claimable(now) }, data: { status: "RUNNING", leaseToken, lockedUntil: new Date(now.getTime() + LEASE_MS) } });
    if (!count) return null;
    const { workflowId, startedAt } = await tx.workflowRun.findUniqueOrThrow({ where: { id: runId }, select: { workflowId: true, startedAt: true } });
    // 计数都含刚抢到的这一个
    if ((await tx.workflowRun.count({ where: executing(now) })) > MAX_CONCURRENT_RUNS) throw new LimitReached("global");
    if ((await tx.workflowRun.count({ where: { ...executing(now), workflowId } })) > MAX_RUNS_PER_WORKFLOW) throw new LimitReached("workflow");
    if (!startedAt) await tx.workflowRun.update({ where: { id: runId }, data: { startedAt: now } });
    return { runId, leaseToken };
  });
}

/** 在并发上限内抢占可执行的运行，先创建的优先。插件停用时不取 */
export async function claimWorkflowRuns(client: RootClient, now: Date): Promise<Lease[]> {
  if ((await getDisabledApps(client)).has("workflow")) return [];
  const candidates = await client.workflowRun.findMany({
    // 流程已有运行在执行的先排除，免得它的排队记录占满候选
    where: { ...claimable(now), workflow: { runs: { none: executing(now) } } },
    orderBy: [{ createdAt: "asc" }, { id: "asc" }],
    take: CANDIDATES,
    select: { id: true },
  });
  const leases: Lease[] = [];
  for (const { id } of candidates) {
    try {
      const lease = await claim(client, id, now);
      if (lease) leases.push(lease);
    } catch (e) {
      if (!(e instanceof LimitReached)) throw e;
      if (e.scope === "global") break;
    }
  }
  return leases;
}

/** 从 now 起按真实时间推进 */
function clockFrom(now: Date): () => Date {
  const offset = now.getTime() - Date.now();
  return () => new Date(Date.now() + offset);
}

function engineOptions(now: Date, opts: RunnerOptions): EngineOptions {
  return { adapters: opts.adapters ?? NODE_ADAPTERS, actions: opts.actions ?? workflowActionCatalog(), hooks: opts.hooks ?? DEFAULT_HOOKS, heartbeatMs: opts.heartbeatMs ?? HEARTBEAT_MS, leaseMs: LEASE_MS, now: clockFrom(now), onUpdate: opts.onUpdate };
}

/** 收尾已取消但执行器中断的运行，然后抢占；返回的每个运行都已开始执行 */
async function startRuns(client: RootClient, now: Date, opts: RunnerOptions): Promise<Promise<RunOutcome>[]> {
  const engine = engineOptions(now, opts);
  const orphans = await client.workflowRun.findMany({ where: { status: "CANCELLED", lockedUntil: { lte: now } }, take: CANDIDATES, select: { id: true, leaseToken: true } });
  for (const o of orphans) await closeCancelledRun(client, o.id, o.leaseToken, engine);
  return (await claimWorkflowRuns(client, now)).map((lease) => executeRun(client, lease, engine));
}

/** 轮询一次，等取到的运行都结束、转入等待或失去租约后返回 */
export async function runWorkflowTick(client: RootClient, now: Date, opts: RunnerOptions = {}): Promise<RunOutcome[]> {
  return Promise.all(await startRuns(client, now, opts));
}

/** 启动轮询，返回停止函数。取到的运行在后台执行，不阻塞下一次轮询；停止后不再取新的运行 */
export function startWorkflowRunner(opts: RunnerOptions & { client?: RootClient; intervalMs?: number; log?: (...args: unknown[]) => void } = {}): () => void {
  if (process.env.AI_WORKFLOW_RUNNER === "off") return () => {};
  const { client = db, intervalMs = POLL_MS, log = console.log } = opts;
  const options: RunnerOptions = { onUpdate: runUpdatePublisher(client), ...opts };
  let polling = false;
  let stopped = false;
  let maintainedAt = -Infinity;
  const poll = async () => {
    if (polling || stopped) return;
    polling = true;
    try {
      // 触发出错不影响已经排队的运行
      await runTriggerTick(client, new Date(), options.hooks).catch((e) => console.error("[workflow] 处理触发失败", e instanceof Error ? e.message : e));
      for (const run of await startRuns(client, new Date(), options)) {
        run.then(
          (r) => log(`[workflow] 运行 ${r.runId}：${r.status}`),
          (e) => console.error("[workflow] 执行运行出错", e),
        );
      }
      if (Date.now() - maintainedAt >= MAINTENANCE_MS) {
        maintainedAt = Date.now();
        await runWorkflowMaintenance(client, new Date(), log);
      }
    } catch (e) {
      console.error("[workflow] 轮询失败", e instanceof Error ? e.message : e);
    } finally {
      polling = false;
    }
  };
  const timer = setInterval(() => void poll(), intervalMs);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** 外部结果已出：让等待它的节点在下一次轮询时恢复，返回唤醒的节点数 */
export async function wakeWaitingNodes(client: DbClient, kind: string, refId: string, now = new Date()): Promise<number> {
  const { count } = await client.workflowNodeRun.updateMany({ where: { status: "WAITING", waitKind: kind, waitRefId: refId, resumeAt: { gt: now } }, data: { resumeAt: now } });
  return count;
}

/**
 * 取消运行：发起人、运行身份本人、流程所有者与 workflow:manage 可用。
 * 正在执行的由执行器在下次续租时发现并收尾，因此保留它的租约。
 */
export async function cancelWorkflowRun(root: RootClient, userId: string, runId: string, now = new Date()): Promise<void> {
  await root.$transaction(async (tx) => {
    const { actor } = await assertWorkflowRunRead(tx, userId, runId, "meta");
    const run = await tx.workflowRun.findUniqueOrThrow({ where: { id: runId }, select: { startedById: true, runAsUserId: true, workflowId: true, workflow: { select: { name: true, ownerId: true } } } });
    if (!canCancelRun(actor, run)) {
      throw new WorkflowAccessError(403, "role_insufficient", "只有发起人、流程所有者或工作流管理员可以取消运行");
    }
    const { count } = await tx.workflowRun.updateMany({ where: { id: runId, status: { in: ["QUEUED", "RUNNING", "WAITING"] } }, data: { status: "CANCELLED", finishedAt: now } });
    if (!count) throw new Error("运行已结束，不能取消");
    await tx.workflowNodeRun.updateMany({ where: { runId, status: { in: ["PENDING", "WAITING"] } }, data: { status: "CANCELLED", finishedAt: now } });
    await audit(tx, { entityType: "workflow", entityId: run.workflowId, action: "cancel_run", detail: `「${run.workflow.name}」：取消运行 ${runId}`, userId: actor.id });
    await queueRunUpdated(tx, runId);
  });
}
