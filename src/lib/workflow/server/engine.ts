/**
 * 执行一次运行：QUEUED → RUNNING ⇄ WAITING → SUCCEEDED / REJECTED / FAILED / CANCELLED。抢占与轮询见 runner.ts。
 *
 * - 进度只存在 WorkflowNodeRun 里：每一步都由「流程快照 + 节点记录」推算下一步，换一个执行器接手也能继续。
 * - 每个节点分三段：短事务写「开始」并重验身份 → 事务外执行 → 短事务写结果。两次写入都核对 leaseToken，
 *   租约被别人接手后什么也写不进去。
 * - 每个事务的第一条语句都是带 leaseToken 条件的更新：先拿到 SQLite 写锁，后面的读取才不会过期。
 * - 执行器中途消失时，只读节点重做；有副作用的节点标「结果不明」并停下，不自动重试。
 * - 任一节点失败，不再开始新节点，等正在执行的节点收尾后整个运行失败。
 *   例外是失败的分支汇入了 onBranchFailure 为 continue 的节点：分支余下的节点跳过，其他分支照常走完。
 * - 审批、写动作与 Skill 可能「未通过」（core/exits.ts）：只走「未通过」出口，审批超时可以另走「超时」。没有接这个出口时后续跳过，
 *   其他分支走完后运行以 REJECTED 结束；循环体内只结束这一轮。
 * - 子流程（nodes/subflow.ts）是另一次运行：AI 调用与节点执行同时计入最外层运行（rootRunId），上限按最外层算；
 *   父运行停下时没结束的子运行一起取消，子运行结束时唤醒父节点。子运行失败不在这里通知，由父运行处理。
 */
import "server-only";
import type { Prisma, WorkflowNodeRun } from "@/generated/prisma/client";
import type { DbClient, Tx, db } from "@/lib/db";
import type { Permission } from "@/lib/permissions";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { ExpressionError, evaluateExpression, parseExpression, type ExpressionContext } from "../core/expression";
import { exitTaken, statusExit } from "../core/exits";
import { analyzeGraph } from "../core/graph";
import { MAX_ACTIVE_MS, MAX_AI_CALLS, MAX_FOREACH_ITEMS, MAX_NODE_ATTEMPTS, MAX_NODE_EXECUTIONS, MAX_NODE_PAYLOAD_BYTES, MAX_PARALLEL_NODES, MAX_WHILE_ITERATIONS, NODE_PAYLOAD_RETENTION_DAYS } from "../core/limits";
import { parseDefinitionJson, utf8Bytes } from "../core/schema";
import type { ActionCatalog, WorkflowDefinition, WorkflowEdge, WorkflowNode, WorkflowNodeType } from "../core/types";
import { validateDefinition } from "../core/validate";
import { RUN_ERROR_LABELS, formatNodeError, parseNodeError, type RunErrorCode } from "../run-errors";
import { handleRunFailed } from "./failure-notify";
import { checkRunIdentity, handleAccessFailure, type RunIdentity, type RunMode, type WorkflowHooks } from "./identity";
import { cancelSubflowRuns, wakeParentRun } from "./wait";

export type RootClient = typeof db;

// ───────────── 节点接口 ─────────────

/** read：可以安全重做；write：有副作用，不能重做 */
export type NodeEffect = "read" | "write";

/** resumeAt 到期或被 wakeWaitingNodes 唤醒后调用 resume */
export type NodeResult = { status: "done"; output: unknown } | { status: "waiting"; kind: string; refId: string | null; resumeAt: Date };

export type NodeExecution<N = WorkflowNode> = {
  client: RootClient;
  node: N;
  input: unknown;
  /** 节点开始前刚重验过的身份 */
  identity: RunIdentity;
  run: { id: string; workflowId: string; workflowName: string; versionId: string | null; mode: RunMode; triggerKind: string };
  nodeRunId: string;
  /** 循环中的第几轮，如 "2"、"0.1"；不在循环里为空串 */
  iterationKey: string;
  /** 运行被取消、超时或租约丢失时中止 */
  signal: AbortSignal;
  now: () => Date;
  /** 每次调用模型前先调用，超过上限时抛错 */
  countAiCall: () => Promise<void>;
};

/** 节点配置的问题。field 是出错的字段，如 config.url */
export type NodeProblem = { field: string; message: string };

/** 判断副作用时能查的：哪次运行、固定在哪个版本 */
export type EffectContext = { client: DbClient; run: { mode: string; versionId: string | null } };

/** 节点适配器。循环由执行器处理，没有适配器 */
export type NodeAdapter<N = WorkflowNode> = {
  effect(node: N, x: EffectContext): NodeEffect | Promise<NodeEffect>;
  /** 需要的 OA 权限；对应的应用也必须启用 */
  requires?(node: N): readonly Permission[];
  /** 运行前检查配置，返回问题说明；没有问题为 null */
  validate(node: N): string | null;
  /** 求出节点输入，会原样保存。开始节点不调用，输入就是运行的输入 */
  resolveInput(node: N, scope: ExpressionContext): unknown;
  execute(x: NodeExecution<N>): Promise<NodeResult>;
  /** 试运行时代替有副作用的 execute，不得产生副作用 */
  dryRun?(x: NodeExecution<N>): Promise<NodeResult>;
  /** 必须可重复调用：恢复中途中断会再调用一次 */
  resume?(x: NodeExecution<N> & { wait: { kind: string; refId: string | null } }): Promise<NodeResult>;
};

export type NodeAdapters = { [T in Exclude<WorkflowNodeType, "loop">]?: NodeAdapter<Extract<WorkflowNode, { type: T }>> };

/** 节点可以抛出它来指明错误类别；其他错误一律记为 node_failed */
export class NodeError extends Error {
  constructor(
    readonly code: RunErrorCode,
    message: string = RUN_ERROR_LABELS[code],
  ) {
    super(message);
    this.name = "NodeError";
  }
}

const toNodeError = (e: unknown): NodeError =>
  e instanceof NodeError ? e : e instanceof ExpressionError ? new NodeError("expression_error", e.message) : new NodeError("node_failed", e instanceof Error ? e.message : String(e));

// ───────────── 新建运行 ─────────────

const PAYLOAD_TTL_MS = NODE_PAYLOAD_RETENTION_DAYS * 86_400_000;

/** 转为落库的 JSON，超过上限抛 payload_too_large */
export function toPayload(value: unknown, label: string): string {
  const json = JSON.stringify(value ?? null);
  if (utf8Bytes(json) > MAX_NODE_PAYLOAD_BYTES) throw new NodeError("payload_too_large", `${label}超过 ${MAX_NODE_PAYLOAD_BYTES / 1024} KB`);
  return json;
}

export type NewRun = {
  workflowId: string;
  versionId: string | null;
  definitionJson: string;
  mode: RunMode;
  triggerKind: string;
  runAsUserId: string;
  startedById: string | null;
  input: unknown;
  dedupKey?: string;
  chainDepth?: number;
  /** 重跑来源 */
  retryOfId?: string;
  /** 子流程的运行：父运行、发起它的节点执行、最外层运行 */
  parentRunId?: string;
  parentNodeRunId?: string;
  rootRunId?: string;
  /** 断点重跑沿用的节点记录，含已成功的开始节点；这时不用 input */
  carried?: Prisma.WorkflowNodeRunCreateManyRunInput[];
};

/** 排入一次运行。只写数据，权限由调用方校验。运行的输入存在开始节点的 PENDING 记录里 */
export async function createWorkflowRun(client: DbClient, { input, carried, ...run }: NewRun): Promise<{ id: string }> {
  const parsed = parseDefinitionJson(run.definitionJson);
  const start = parsed.ok ? parsed.definition.nodes.find((n) => n.type === "start" && n.parentId === undefined) : undefined;
  if (!start) throw new NodeError("invalid_definition");
  return client.workflowRun.create({ data: { ...run, nodeRuns: carried ? { createMany: { data: carried } } : { create: { nodeId: start.id, inputJson: toPayload(input, "运行输入") } } }, select: { id: true } });
}

// ───────────── 执行 ─────────────

/** 单步执行的运行用的 triggerKind：每次取走只开始一个节点，然后转为 WAITING，等人放行（见 runs.ts） */
export const STEP_TRIGGER = "STEP";

export type EngineOptions = {
  adapters: NodeAdapters;
  /** 可用的 OA 动作；不传则含动作节点的流程不能运行 */
  actions?: ActionCatalog;
  hooks: WorkflowHooks;
  now: () => Date;
  leaseMs: number;
  heartbeatMs: number;
  /** 节点或运行的状态写库之后调用 */
  onUpdate?: (runId: string) => void;
};

export type RunOutcome = { runId: string; status: "SUCCEEDED" | "REJECTED" | "FAILED" | "CANCELLED" | "WAITING" | "LEASE_LOST" };

type LoopNode = Extract<WorkflowNode, { type: "loop" }>;
type Row = Pick<WorkflowNodeRun, "id" | "nodeId" | "iterationKey" | "attempt" | "status" | "inputJson" | "waitKind" | "waitRefId" | "resumeAt" | "durationMs" | "error"> & { output?: unknown };
type RunRow = Prisma.WorkflowRunGetPayload<{ include: { workflow: { select: { name: true } }; nodeRuns: true } }>;
type LayerNode = { node: WorkflowNode; incoming: WorkflowEdge[] };
/** 循环节点保存的输入：遍历存 items；条件循环存每轮的结果，第 n 轮的 previous 是 results[n - 1]，写入时不受 64 KB 限制 */
export type LoopInput = { items?: unknown[]; results?: unknown[] };
type LoopProgress = { items: unknown[] | null; index: number; results: unknown[] };

/** 停下的原因；第一个生效 */
type Halt = { kind: "failed"; code: RunErrorCode } | { kind: "cancelled" } | { kind: "lost" };

/** 运行已不归本执行器：租约被接手，或运行被取消 */
class LeaseLost extends Error {}
/** 不属于某个节点的失败 */
class RunStop extends Error {
  constructor(readonly code: RunErrorCode) {
    super(code);
  }
}
class Aborted extends Error {}

/** 有副作用的节点在中止后还有这么久给出结果，否则记为「结果不明」 */
const WRITE_ABORT_GRACE_MS = 10_000;
/** 只有这些失败可以由汇聚节点忽略；结果不明、身份与权限问题须停下来由人处理 */
const TOLERABLE: ReadonlySet<RunErrorCode> = new Set(["node_failed", "expression_error", "payload_too_large", "loop_limit", "ai_call_limit", "interrupted"]);
/** 恢复后仍在等待时，至少隔这么久再查 */
const MIN_WAIT_MS = 1_000;

const keyOf = (nodeId: string, iterationKey: string) => `${nodeId}@${iterationKey}`;
const TX = { maxWait: 15_000, timeout: 15_000 };

function adapterOf(adapters: NodeAdapters, node: WorkflowNode | undefined): NodeAdapter | undefined {
  return !node || node.type === "loop" ? undefined : (adapters[node.type] as NodeAdapter | undefined);
}

/** 节点在这次运行里的副作用；找不到节点或适配器时按有副作用处理 */
async function effectOf(adapters: NodeAdapters, node: WorkflowNode | undefined, x: EffectContext): Promise<NodeEffect> {
  if (node?.type === "loop" || x.run.mode === "TRIAL") return "read";
  return (node && (await adapterOf(adapters, node)?.effect(node, x))) ?? "write";
}

/** 运行结束时给没收尾的节点定状态 */
async function settleLeftovers(tx: Tx, run: { id: string; mode: string; versionId: string | null; definitionJson: string }, adapters: NodeAdapters, now: Date): Promise<void> {
  const open = await tx.workflowNodeRun.findMany({ where: { runId: run.id, status: { in: ["PENDING", "RUNNING", "WAITING"] } }, select: { id: true, nodeId: true, status: true } });
  if (!open.length) return;
  await cancelSubflowRuns(tx, { runId: run.id }, now);
  const parsed = parseDefinitionJson(run.definitionJson);
  const nodes = new Map(parsed.ok ? parsed.definition.nodes.map((n) => [n.id, n]) : []);
  const unknown: string[] = [];
  for (const r of open) if (r.status === "RUNNING" && (await effectOf(adapters, nodes.get(r.nodeId), { client: tx, run })) === "write") unknown.push(r.id);
  await tx.workflowNodeRun.updateMany({ where: { id: { in: open.map((r) => r.id).filter((id) => !unknown.includes(id)) } }, data: { status: "CANCELLED", finishedAt: now } });
  await tx.workflowNodeRun.updateMany({ where: { id: { in: unknown } }, data: { status: "FAILED", finishedAt: now, error: formatNodeError("outcome_unknown", RUN_ERROR_LABELS.outcome_unknown) } });
}

/** 已取消、但执行器没来得及收尾的运行 */
export async function closeCancelledRun(client: RootClient, runId: string, leaseToken: string | null, opts: Pick<EngineOptions, "adapters" | "now">): Promise<void> {
  await client.$transaction(async (tx) => {
    const { count } = await tx.workflowRun.updateMany({ where: { id: runId, leaseToken, status: "CANCELLED" }, data: { leaseToken: null, lockedUntil: null } });
    if (!count) return;
    await settleLeftovers(tx, await tx.workflowRun.findUniqueOrThrow({ where: { id: runId }, select: { id: true, mode: true, versionId: true, definitionJson: true } }), opts.adapters, opts.now());
  }, TX);
}

/** 断点重跑时从原运行沿用的记录，不是在这次运行里执行的 */
export const isCarried = (run: { retryOfId: string | null; createdAt: Date }, row: { finishedAt: Date | null }): boolean => run.retryOfId !== null && row.finishedAt !== null && row.finishedAt < run.createdAt;

/** 节点记录的执行时间合计：并行的只算一次；等待过的节点只算实际执行的时长 */
function activeMs(rows: readonly WorkflowNodeRun[], loops: ReadonlySet<string>): number {
  let total = 0;
  const spans: [number, number][] = [];
  for (const r of rows) {
    if (loops.has(r.nodeId) || r.durationMs === null) continue;
    if (r.waitKind || !r.startedAt) total += r.durationMs;
    else spans.push([r.startedAt.getTime(), r.startedAt.getTime() + r.durationMs]);
  }
  let covered = -Infinity;
  for (const [from, to] of spans.sort((a, b) => a[0] - b[0])) {
    total += Math.max(0, to - Math.max(from, covered));
    covered = Math.max(covered, to);
  }
  return total;
}

/** 执行已抢到的运行，直到结束、转入等待或失去租约。返回后不再写库 */
export async function executeRun(client: RootClient, lease: { runId: string; leaseToken: string }, opts: EngineOptions): Promise<RunOutcome> {
  const run = await client.workflowRun.findUniqueOrThrow({ where: { id: lease.runId }, include: { workflow: { select: { name: true } }, nodeRuns: true } });
  const session = new RunSession(client, run, lease.leaseToken, opts);
  return { runId: run.id, status: await session.execute() };
}

class RunSession {
  private readonly mode: RunMode;
  private nodes = new Map<string, WorkflowNode>();
  /** 循环 id（顶层为 null）→ 该层节点，按拓扑序 */
  private layers = new Map<string | null, LayerNode[]>();
  /** 失败后运行仍可继续的节点，见 GraphAnalysis.mayFail */
  private mayFail: ReadonlySet<string> = new Set();
  /** 每个节点每一轮的最近一次执行 */
  private readonly rows = new Map<string, Row>();
  private readonly loops = new Map<string, LoopProgress>();
  /** 又走完一轮、还没写库的条件循环 */
  private rounds = new Map<string, { row: Row; results: unknown[] }>();
  /** 已判定跳过、还没写库的节点 */
  private skipped: { nodeId: string; iterationKey: string }[] = [];
  private readonly inflight = new Map<string, Promise<void>>();
  private readonly abort = new AbortController();
  private halt: Halt | null = null;
  /** 这次取走后还能开始几个节点 */
  private starts = Infinity;

  constructor(
    private readonly client: RootClient,
    private readonly run: RunRow,
    private readonly leaseToken: string,
    private readonly opts: EngineOptions,
  ) {
    this.mode = run.mode === "TRIAL" ? "TRIAL" : "LIVE";
  }

  async execute(): Promise<RunOutcome["status"]> {
    const heartbeat = setInterval(() => void this.renew(), this.opts.heartbeatMs);
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let waiting = false;
    try {
      if (await this.open()) {
        const left = MAX_ACTIVE_MS - activeMs(this.run.nodeRuns.filter((r) => !isCarried(this.run, r)), new Set([...this.nodes.values()].filter((n) => n.type === "loop").map((n) => n.id)));
        const timeUp = () => this.stop({ kind: "failed", code: "active_time_limit" });
        if (left <= 0) timeUp();
        else deadline = setTimeout(timeUp, left);
        waiting = await this.advance();
      }
    } catch (e) {
      await this.onError(e);
    }
    await Promise.all(this.inflight.values());
    clearTimeout(deadline);
    try {
      return await this.close(waiting);
    } catch (e) {
      await this.onError(e);
      if (this.stoppedBy("cancelled")) return await this.close(false);
      return "LEASE_LOST";
    } finally {
      clearInterval(heartbeat);
    }
  }

  // ───────────── 租约与停止 ─────────────

  /** 续租并确认运行仍归自己。running：还要求没被取消；写节点结果时不要求，已发生的结果要如实记录 */
  private async guard(tx: DbClient, running: boolean, data: Prisma.WorkflowRunUpdateManyMutationInput = {}): Promise<void> {
    const { count } = await tx.workflowRun.updateMany({
      where: { id: this.run.id, leaseToken: this.leaseToken, ...(running ? { status: "RUNNING" } : {}) },
      data: { lockedUntil: new Date(this.opts.now().getTime() + this.opts.leaseMs), ...data },
    });
    if (!count) throw new LeaseLost();
  }

  private transaction<T>(running: boolean, fn: (tx: Tx) => Promise<T>, data?: Prisma.WorkflowRunUpdateManyMutationInput): Promise<T> {
    return this.client.$transaction(async (tx) => {
      await this.guard(tx, running, data);
      return fn(tx);
    }, TX);
  }

  private async renew(): Promise<void> {
    if (this.stoppedBy("lost")) return;
    try {
      // 已停下但还有节点在收尾时也要续租，否则会被别的执行器接手重做
      await this.guard(this.client, !this.stoppedBy("cancelled"));
    } catch (e) {
      // 数据库暂时不可用时等下一次；真丢了租约，写入时也会被拒绝
      if (e instanceof LeaseLost) await this.onError(e);
      else console.error("[workflow] 续租失败", this.run.id, e);
    }
  }

  private stop(halt: Halt): void {
    this.halt ??= halt;
    this.abort.abort();
  }

  /** 读方法，避免 TypeScript 按赋值前的状态收窄 */
  private stoppedBy(kind: Halt["kind"]): boolean {
    return this.halt?.kind === kind;
  }

  private async onError(e: unknown): Promise<void> {
    if (e instanceof RunStop) return this.stop({ kind: "failed", code: e.code });
    if (!(e instanceof LeaseLost)) {
      console.error("[workflow] 执行运行出错", this.run.id, e);
      return this.stop({ kind: "failed", code: "internal_error" });
    }
    const now = await this.client.workflowRun.findUnique({ where: { id: this.run.id }, select: { status: true, leaseToken: true } }).catch(() => null);
    const cancelled = now?.status === "CANCELLED" && now.leaseToken === this.leaseToken;
    // 之前若因别的原因停下，也以数据库里的状态为准
    this.halt = { kind: cancelled ? "cancelled" : "lost" };
    this.abort.abort();
  }

  // ───────────── 开始与收尾 ─────────────

  /** 载入快照与进度，处理上一个执行器中断的节点。返回能否继续 */
  private async open(): Promise<boolean> {
    const parsed = parseDefinitionJson(this.run.definitionJson);
    if (!parsed.ok) throw new RunStop("invalid_definition");
    this.nodes = new Map(parsed.definition.nodes.map((n) => [n.id, n]));
    for (const r of [...this.run.nodeRuns].sort((a, b) => a.attempt - b.attempt)) {
      this.rows.set(keyOf(r.nodeId, r.iterationKey), { ...r, output: r.status === "SUCCEEDED" && r.outputJson ? JSON.parse(r.outputJson) : undefined });
    }
    // 快照不会变，检查过一次就够；没通过检查的图不能进入调度（有环会卡住）
    if (this.run.nodeRuns.every((r) => r.status === "PENDING") && !(await this.validate(parsed.definition))) return false;
    ({ layers: this.layers, mayFail: this.mayFail } = buildLayers(parsed.definition));
    if (this.run.triggerKind === STEP_TRIGGER) {
      // 因等待到期而被取走的，只恢复等待的节点
      const now = this.opts.now();
      this.starts = this.run.nodeRuns.some((r) => r.status === "WAITING" && (!r.resumeAt || r.resumeAt <= now)) ? 0 : 1;
    }
    return this.recover();
  }

  private async validate(definition: WorkflowDefinition): Promise<boolean> {
    const reject = async (code: RunErrorCode, nodeId: string | undefined, message: string) => {
      if (nodeId) await this.transaction(true, (tx) => this.saveRow(tx, nodeId, "", this.failure(new NodeError(code, message))));
      this.stop({ kind: "failed", code });
      return false;
    };
    const { issues } = validateDefinition(definition, { mode: "trial", actions: this.opts.actions });
    if (issues.length) return reject("invalid_definition", issues[0].nodeId, issues[0].message);
    for (const node of definition.nodes) {
      if (node.type === "loop") continue;
      const adapter = adapterOf(this.opts.adapters, node);
      const problem = adapter?.validate(node);
      if (problem) return reject("invalid_definition", node.id, problem);
      if (!adapter || (this.mode === "TRIAL" && !adapter.dryRun && (await adapter.effect(node, { client: this.client, run: this.run })) === "write")) return reject("node_not_available", node.id, RUN_ERROR_LABELS.node_not_available);
    }
    return true;
  }

  private async recover(): Promise<boolean> {
    const broken = [...this.rows.values()].filter((r) => r.status === "RUNNING" && this.nodes.get(r.nodeId)?.type !== "loop");
    // 已记为失败、但执行器没来得及结束运行的节点，不能重做
    const codes = [...this.rows.values()].flatMap((r) => {
      const code = r.status === "FAILED" ? (parseNodeError(r.error)?.code ?? "node_failed") : null;
      return code && !this.tolerates(r.nodeId, code) ? [code] : [];
    });
    if (broken.length) {
      await this.transaction(true, async (tx) => {
        for (const row of broken) {
          const error = (await effectOf(this.opts.adapters, this.nodes.get(row.nodeId), { client: tx, run: this.run })) === "write" ? "outcome_unknown" : row.attempt >= MAX_NODE_ATTEMPTS ? "interrupted" : null;
          if (error && !this.tolerates(row.nodeId, error)) codes.push(error);
          await this.updateRow(tx, row, error ? this.failure(new NodeError(error)) : { status: "CANCELLED", finishedAt: this.opts.now() });
        }
      });
    }
    const code = codes.includes("outcome_unknown") ? "outcome_unknown" : codes[0];
    if (code) this.stop({ kind: "failed", code });
    return !code;
  }

  private async close(waiting: boolean): Promise<RunOutcome["status"]> {
    if (this.stoppedBy("lost")) return "LEASE_LOST";
    if (this.stoppedBy("cancelled")) {
      await closeCancelledRun(this.client, this.run.id, this.leaseToken, this.opts);
      this.opts.onUpdate?.(this.run.id);
      return "CANCELLED";
    }
    const code = this.halt?.kind === "failed" ? this.halt.code : null;
    const status = code ? "FAILED" : waiting ? "WAITING" : this.endedRejected() ? "REJECTED" : "SUCCEEDED";
    const now = this.opts.now();
    const { flush } = await withRealtimeBuffer(() =>
      this.transaction(
        true,
        async (tx) => {
          await this.saveSkipped(tx);
          if (status === "WAITING") return this.cancelAbandoned(tx);
          await settleLeftovers(tx, this.run, this.opts.adapters, now);
          if (this.run.parentRunId) await wakeParentRun(tx, this.run.id, now);
          else if (code && !(await handleAccessFailure(tx, this.run, code, this.opts.hooks))) await handleRunFailed(tx, this.run, code);
        },
        { status, error: code, leaseToken: null, lockedUntil: null, ...(status === "WAITING" ? {} : { finishedAt: now }) },
      ),
    );
    this.opts.onUpdate?.(this.run.id);
    await flush().catch((e) => console.error("[workflow] 通知下发失败", this.run.id, e));
    return status;
  }

  /** 顶层有节点未通过（含超时），又没有接它走的那个出口 */
  private endedRejected(): boolean {
    const layer = this.layers.get(null) ?? [];
    const edges = layer.flatMap(({ incoming }) => incoming);
    return layer.some(({ node }) => {
      const exit = exitTaken(node, this.rows.get(keyOf(node.id, ""))?.output);
      return exit !== null && !edges.some((e) => e.source === node.id && e.sourceHandle === exit);
    });
  }

  /** 所在循环已失败、但其他分支还在继续时，循环体里等待的节点不会再恢复；留着会在到期后反复唤醒运行 */
  private async cancelAbandoned(tx: Tx): Promise<void> {
    const abandoned = ({ nodeId, iterationKey }: Row): boolean => {
      const parentId = this.nodes.get(nodeId)?.parentId;
      const loop = parentId === undefined ? undefined : this.rows.get(keyOf(parentId, iterationKey.split(".").slice(0, -1).join(".")));
      return !!loop && (loop.status === "FAILED" || abandoned(loop));
    };
    const rows = [...this.rows.values()].filter((row) => row.status === "WAITING" && abandoned(row));
    if (!rows.length) return;
    await cancelSubflowRuns(tx, { nodeRunIds: rows.map((r) => r.id) }, this.opts.now());
    for (const row of rows) await this.updateRow(tx, row, { status: "CANCELLED", finishedAt: this.opts.now() });
  }

  // ───────────── 推进 ─────────────

  /** 一直推进到没有可执行的节点；返回是否还没走完（有节点在等外部结果，或单步执行停在下一个节点之前） */
  private async advance(): Promise<boolean> {
    while (!this.halt) {
      const plan: Plan = { ready: [], due: [], finished: [], waiting: false };
      try {
        this.walk(null, "", { nodes: {}, loops: {} }, plan);
      } catch (e) {
        if (!(e instanceof NodeError)) throw e;
        this.halt ??= { kind: "failed", code: e.code };
        break;
      }
      if (this.rounds.size) await this.saveRounds();
      if (this.skipped.length > 200) await this.transaction(true, (tx) => this.saveSkipped(tx));
      if (plan.finished.length) {
        for (const f of plan.finished) await this.finishLoop(f);
        continue;
      }
      const launch = (key: string, work: () => Promise<void>) => {
        if (this.inflight.has(key) || this.inflight.size >= MAX_PARALLEL_NODES) return false;
        this.inflight.set(key, work().catch((e) => this.onError(e)).finally(() => this.inflight.delete(key)));
        return true;
      };
      for (const { row } of plan.due) launch(keyOf(row.nodeId, row.iterationKey), () => this.resumeNode(row));
      for (const r of plan.ready) if (this.starts > 0 && launch(keyOf(r.node.id, r.iterationKey), () => this.startNode(r))) this.starts--;
      if (!this.inflight.size) return plan.waiting || plan.ready.length > 0;
      await Promise.race(this.inflight.values());
    }
    return false;
  }

  /**
   * 走一层节点，把可以做的事放进 plan。节点等全部入边有结果；至少一条走通就执行，否则跳过。
   * 返回 null 表示这一层还没走完，走完则返回可供循环求值的变量。这一层因节点失败而走不下去时抛出那个失败。
   */
  private walk(layer: string | null, iterationKey: string, outer: ExpressionContext, plan: Plan): ExpressionContext | null {
    const nodes: Record<string, unknown> = { ...outer.nodes };
    const scope: ExpressionContext = { nodes, loops: outer.loops };
    /** 已有结果的节点：true 执行成功，false 跳过，NodeError 为失败，或因上游失败而跳过 */
    const settled = new Map<string, boolean | NodeError>();
    let complete = true;
    for (const { node, incoming } of this.layers.get(layer)!) {
      const row = this.rows.get(keyOf(node.id, iterationKey));
      const status = row?.status;
      if (status === "SUCCEEDED") {
        nodes[node.id] = row!.output;
        settled.set(node.id, true);
        continue;
      }
      const failure = incoming.map((e) => settled.get(e.source)).find((s) => s instanceof NodeError);
      if (status === "SKIPPED") {
        settled.set(node.id, failure ?? false);
        continue;
      }
      if (status === "FAILED") {
        const error = parseNodeError(row!.error);
        const failed = new NodeError(error?.code ?? "node_failed", error?.message);
        if (!this.mayFail.has(node.id)) throw failed;
        settled.set(node.id, failed);
        continue;
      }
      if (row && (status === "RUNNING" || status === "WAITING")) {
        complete = false;
        if (node.type === "loop") this.walkLoop(node, row, scope, plan);
        else if (status === "WAITING") {
          plan.waiting = true;
          if (!row.resumeAt || row.resumeAt <= this.opts.now()) plan.due.push({ row });
        }
        continue;
      }
      if (!incoming.every((e) => settled.has(e.source))) {
        complete = false;
        continue;
      }
      const taken = incoming.some((e) => settled.get(e.source) === true && this.passes(e, nodes[e.source]));
      const tolerant = node.onBranchFailure === "continue";
      if (failure && tolerant && !taken) throw failure;
      if (incoming.length && (!taken || (failure && !tolerant))) {
        this.rows.set(keyOf(node.id, iterationKey), { id: "", nodeId: node.id, iterationKey, attempt: 1, status: "SKIPPED", inputJson: null, waitKind: null, waitRefId: null, resumeAt: null, durationMs: null, error: null });
        this.skipped.push({ nodeId: node.id, iterationKey });
        settled.set(node.id, failure ?? false);
        continue;
      }
      complete = false;
      plan.ready.push({ node, iterationKey, scope });
    }
    return complete ? scope : null;
  }

  /** 执行过的节点是否走通这条出边 */
  private passes({ source, sourceHandle }: WorkflowEdge, output: unknown): boolean {
    const node = this.nodes.get(source)!;
    if (node.type === "http" && node.config.statusBranches) return statusExit(node.config.statusBranches, output) === (sourceHandle ?? null);
    if (node.type === "condition") return (output as { branch?: unknown }).branch === sourceHandle;
    return exitTaken(node, output) === (sourceHandle ?? null);
  }

  private walkLoop(node: LoopNode, row: Row, outer: ExpressionContext, plan: Plan): void {
    const { config } = node;
    const key = keyOf(node.id, row.iterationKey);
    const progress = this.loops.get(key) ?? loadProgress(row);
    this.loops.set(key, progress);
    try {
      for (;;) {
        const { index, items } = progress;
        if (items && index >= items.length) return void plan.finished.push({ row, output: { count: index, results: progress.results } });
        const variables = items ? { index, item: items[index] } : { index, previous: progress.results.at(-1) ?? null };
        const iterationKey = row.iterationKey ? `${row.iterationKey}.${index}` : `${index}`;
        const scope = this.walk(node.id, iterationKey, { nodes: outer.nodes, loops: { ...outer.loops, [node.id]: variables } }, plan);
        if (!scope) return;
        const evaluate = (source: string) => evaluateExpression(parseExpression(source), scope);
        const more = config.mode === "forEach" || evaluate(config.continueWhen) === true;
        const result = config.result.trim() ? evaluate(config.result) : null;
        const count = index + 1;
        // 用完流程自己设的次数是正常结束；到了系统上限仍要继续则失败，不当作已经循环完
        if (config.mode === "while") {
          if (more && count >= MAX_WHILE_ITERATIONS) throw new NodeError("loop_limit", `已循环 ${count} 次，继续的条件仍然成立，最多 ${MAX_WHILE_ITERATIONS} 次`);
          if (!more || count >= config.maxIterations) return void plan.finished.push({ row, output: { count, last: result } });
        }
        progress.index = count;
        progress.results.push(result);
        if (!items) this.rounds.set(row.id, { row, results: progress.results });
      }
    } catch (e) {
      if (!(e instanceof ExpressionError || e instanceof NodeError)) throw e;
      plan.finished.push({ row, error: toNodeError(e) });
    }
  }

  // ───────────── 单个节点 ─────────────

  private inputOf({ node, iterationKey, scope }: Ready): unknown {
    if (node.type === "start") return JSON.parse(this.rows.get(keyOf(node.id, iterationKey))?.inputJson ?? "{}");
    if (node.type !== "loop") return adapterOf(this.opts.adapters, node)!.resolveInput(node, scope);
    if (node.config.mode === "while") return {};
    const items = evaluateExpression(parseExpression(node.config.items), scope);
    if (!Array.isArray(items)) throw new NodeError("expression_error", "要遍历的内容不是列表");
    if (items.length > MAX_FOREACH_ITEMS) throw new NodeError("loop_limit", `要遍历 ${items.length} 项，最多 ${MAX_FOREACH_ITEMS} 项`);
    return { items };
  }

  private async startNode(ready: Ready): Promise<void> {
    const { node, iterationKey } = ready;
    let inputJson: string | null = null;
    let problem: NodeError | null = null;
    try {
      inputJson = toPayload(this.inputOf(ready), "节点输入");
    } catch (e) {
      problem = toNodeError(e);
    }

    const { row, identity, error } = await this.transaction(
      true,
      async (tx) => {
        const { rootRunId } = this.run;
        if (rootRunId) await tx.workflowRun.updateMany({ where: { id: rootRunId }, data: { nodeExecCount: { increment: 1 } } });
        const { nodeExecCount } = await tx.workflowRun.findUniqueOrThrow({ where: { id: rootRunId ?? this.run.id }, select: { nodeExecCount: true } });
        if (nodeExecCount > MAX_NODE_EXECUTIONS) throw new RunStop("node_execution_limit");
        const checked = await this.checkIdentity(tx, node);
        const error = checked instanceof NodeError ? checked : problem;
        const row = await this.saveRow(tx, node.id, iterationKey, { inputJson, startedAt: this.opts.now(), ...(error ? this.failure(error) : { status: "RUNNING" }) });
        return { row, identity: checked instanceof NodeError ? null : checked, error };
      },
      { nodeExecCount: { increment: 1 } },
    );
    this.opts.onUpdate?.(this.run.id);
    if (error) return this.fail(error, node.id);
    // 循环节点开始后由 walkLoop 推进循环体
    if (node.type === "loop") return;

    const adapter = adapterOf(this.opts.adapters, node)!;
    const x = this.execution(node, row, identity!);
    const effect = await effectOf(this.opts.adapters, node, x);
    await this.settleNode(row, effect, async () => (this.mode === "TRIAL" && (await adapter.effect(node, x)) === "write" ? adapter.dryRun!(x) : adapter.execute(x)));
  }

  private async resumeNode(row: Row): Promise<void> {
    const node = this.nodes.get(row.nodeId)!;
    const adapter = adapterOf(this.opts.adapters, node);
    // 恢复期间记录保持 WAITING：中途中断就再恢复一次
    const identity = await this.transaction(true, async (tx) => {
      const checked = await this.checkIdentity(tx, node);
      if (checked instanceof NodeError) await this.updateRow(tx, row, this.failure(checked));
      return checked;
    });
    if (identity instanceof NodeError) return this.fail(identity, row.nodeId);
    await this.settleNode(row, "read", async () => {
      if (!adapter?.resume) throw new NodeError("internal_error", "节点不支持恢复");
      return adapter.resume({ ...this.execution(node, row, identity), wait: { kind: row.waitKind ?? "", refId: row.waitRefId } });
    });
  }

  /** 身份失效抛 RunStop；只是节点缺权限则返回错误 */
  private async checkIdentity(tx: Tx, node: WorkflowNode): Promise<RunIdentity | NodeError> {
    const { workflowId, runAsUserId, parentRunId } = this.run;
    // 试运行里的子流程跑的是审批过的版本，不是草稿，只要求能运行
    const checked = await checkRunIdentity(tx, { workflowId, runAsUserId, mode: parentRunId ? "LIVE" : this.mode }, adapterOf(this.opts.adapters, node)?.requires?.(node));
    if (checked.ok) return checked.identity;
    if (checked.scope === "run") throw new RunStop(checked.code);
    return new NodeError(checked.code, checked.message);
  }

  private execution(node: WorkflowNode, row: Row, identity: RunIdentity): NodeExecution {
    const { id, workflowId, versionId, triggerKind, workflow } = this.run;
    return {
      client: this.client,
      node,
      input: JSON.parse(row.inputJson ?? "null"),
      identity,
      run: { id, workflowId, workflowName: workflow.name, versionId, mode: this.mode, triggerKind },
      nodeRunId: row.id,
      iterationKey: row.iterationKey,
      signal: this.abort.signal,
      now: this.opts.now,
      countAiCall: () => this.countAiCall(),
    };
  }

  private async countAiCall(): Promise<void> {
    const { id, rootRunId } = this.run;
    // 超过上限时抛错，自己的计数一并回滚
    await this.transaction(
      true,
      async (tx) => {
        const { count } = await tx.workflowRun.updateMany({ where: { id: rootRunId ?? id, aiCallCount: { lt: MAX_AI_CALLS } }, data: { aiCallCount: { increment: 1 } } });
        if (!count) throw new NodeError("ai_call_limit", `单次运行最多调用 AI ${MAX_AI_CALLS} 次${rootRunId ? "，子流程与父流程合计" : ""}`);
      },
      rootRunId ? { aiCallCount: { increment: 1 } } : {},
    );
  }

  /** 在事务外执行，再写回结果 */
  private async settleNode(row: Row, effect: NodeEffect, work: () => Promise<NodeResult>): Promise<void> {
    const from = this.opts.now().getTime();
    const spent = () => ({ durationMs: (row.durationMs ?? 0) + this.opts.now().getTime() - from });
    let data: Prisma.WorkflowNodeRunUncheckedUpdateInput;
    let output: unknown;
    let error: NodeError | null = null;
    try {
      const result = await this.untilAborted(effect, work);
      if (result.status === "done") {
        const outputJson = toPayload(result.output, "节点输出");
        // 后续节点看到的与落库的一致，不受节点之后改动对象的影响
        output = JSON.parse(outputJson);
        data = { status: "SUCCEEDED", outputJson, finishedAt: this.opts.now(), resumeAt: null, ...spent() };
      } else {
        const resumeAt = new Date(Math.max(result.resumeAt.getTime(), this.opts.now().getTime() + (row.status === "WAITING" ? MIN_WAIT_MS : 0)));
        data = { status: "WAITING", waitKind: result.kind, waitRefId: result.refId, resumeAt, ...spent() };
      }
    } catch (e) {
      if (e instanceof LeaseLost) throw e;
      // 只读节点被中止：由 close 统一标为取消
      if (effect === "read" && this.abort.signal.aborted) return;
      error = e instanceof Aborted ? new NodeError("outcome_unknown") : toNodeError(e);
      data = { ...this.failure(error), ...spent() };
    }
    await this.transaction(false, (tx) => this.updateRow(tx, row, data, output));
    this.opts.onUpdate?.(this.run.id);
    if (error) this.fail(error, row.nodeId);
  }

  /** 中止后不等只读节点；有副作用的节点再给一段时间，免得把已完成的写入记成「结果不明」 */
  private async untilAborted(effect: NodeEffect, work: () => Promise<NodeResult>): Promise<NodeResult> {
    const { signal } = this.abort;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => void (timer = setTimeout(() => reject(new Aborted()), effect === "write" ? WRITE_ABORT_GRACE_MS : 0));
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      return await Promise.race([(async () => work())(), aborted]);
    } finally {
      signal.removeEventListener("abort", onAbort);
      clearTimeout(timer);
    }
  }

  private async finishLoop({ row, output, error }: Finished): Promise<void> {
    let failure = error ?? null;
    let outputJson: string | null = null;
    try {
      if (!failure) outputJson = toPayload(output, "循环的输出");
    } catch (e) {
      failure = toNodeError(e);
    }
    await this.transaction(true, (tx) => this.updateRow(tx, row, failure ? this.failure(failure) : { status: "SUCCEEDED", outputJson, finishedAt: this.opts.now() }, output));
    this.opts.onUpdate?.(this.run.id);
    if (failure) this.fail(failure, row.nodeId);
  }

  /** 条件循环每走完一轮就保存结果，之后的 previous 才能查到，换执行器接手也不必重算 */
  private async saveRounds(): Promise<void> {
    const batch = [...this.rounds.values()];
    this.rounds.clear();
    await this.transaction(true, async (tx) => {
      for (const { row, results } of batch) await this.updateRow(tx, row, { inputJson: JSON.stringify({ results } satisfies LoopInput) });
    });
  }

  /** 节点失败：除非汇聚节点允许这条分支失败，否则不再开始新节点，但不打断正在执行的 */
  private fail(error: NodeError, nodeId: string): void {
    if (!this.tolerates(nodeId, error.code)) this.halt ??= { kind: "failed", code: error.code };
  }

  /** 节点自己或包着它的某个循环处在允许失败的分支上 */
  private tolerates(nodeId: string, code: RunErrorCode): boolean {
    if (!TOLERABLE.has(code)) return false;
    for (let id: string | undefined = nodeId; id !== undefined; id = this.nodes.get(id)?.parentId) if (this.mayFail.has(id)) return true;
    return false;
  }

  // ───────────── 节点记录 ─────────────

  private failure(error: NodeError) {
    return { status: "FAILED", error: formatNodeError(error.code, error.message), finishedAt: this.opts.now() };
  }

  /** 新建一次执行；开始节点首次执行时沿用带输入的 PENDING 记录 */
  private async saveRow(tx: Tx, nodeId: string, iterationKey: string, data: Omit<Prisma.WorkflowNodeRunUncheckedUpdateInput, "inputJson"> & { inputJson?: string | null }): Promise<Row> {
    const last = this.rows.get(keyOf(nodeId, iterationKey));
    const payloadExpiresAt = new Date(this.opts.now().getTime() + PAYLOAD_TTL_MS);
    const row =
      last?.status === "PENDING"
        ? await tx.workflowNodeRun.update({ where: { id: last.id }, data: { ...data, payloadExpiresAt } })
        : await tx.workflowNodeRun.create({ data: { ...(data as Omit<Prisma.WorkflowNodeRunUncheckedCreateInput, "runId" | "nodeId">), payloadExpiresAt, runId: this.run.id, nodeId, iterationKey, attempt: (last?.attempt ?? 0) + 1 } });
    this.rows.set(keyOf(nodeId, iterationKey), row);
    return row;
  }

  private async updateRow(tx: Tx, row: Row, data: Prisma.WorkflowNodeRunUncheckedUpdateInput, output?: unknown): Promise<void> {
    const saved = await tx.workflowNodeRun.update({ where: { id: row.id }, data });
    this.rows.set(keyOf(row.nodeId, row.iterationKey), { ...saved, output });
  }

  private async saveSkipped(tx: Tx): Promise<void> {
    const batch = this.skipped;
    if (!batch.length) return;
    await tx.workflowNodeRun.createMany({ data: batch.map((s) => ({ ...s, runId: this.run.id, status: "SKIPPED" })) });
    this.skipped = [];
  }
}

type Ready = { node: WorkflowNode; iterationKey: string; scope: ExpressionContext };
type Finished = { row: Row; output?: unknown; error?: NodeError };
type Plan = {
  ready: Ready[];
  /** 等待到期、可以恢复的节点 */
  due: { row: Row }[];
  /** 全部轮次已走完，或求值失败的循环 */
  finished: Finished[];
  waiting: boolean;
};

function loadProgress(row: Row): LoopProgress {
  const { items = null, results = [] } = JSON.parse(row.inputJson ?? "{}") as LoopInput;
  return { items, index: results.length, results };
}

function buildLayers(definition: WorkflowDefinition): { layers: Map<string | null, LayerNode[]>; mayFail: Set<string> } {
  const layers = new Map<string | null, LayerNode[]>();
  const mayFail = new Set<string>();
  for (const id of [null, ...definition.nodes.filter((n) => n.type === "loop").map((n) => n.id)]) {
    const nodes = new Map(definition.nodes.filter((n) => (n.parentId ?? null) === id).map((n) => [n.id, n]));
    const edges = definition.edges.filter((e) => nodes.has(e.source));
    const { order, mayFail: canFail } = analyzeGraph({ nodeIds: [...nodes.keys()], edges: edges.map((e) => ({ source: e.source, target: e.target, handle: e.sourceHandle ?? null })), entries: [], handlesOf: () => null, continuesOnFailure: (n) => nodes.get(n)!.onBranchFailure === "continue" });
    if (!order) throw new RunStop("invalid_definition");
    layers.set(id, order.map((nodeId) => ({ node: nodes.get(nodeId)!, incoming: edges.filter((e) => e.target === nodeId) })));
    for (const nodeId of order) if (canFail(nodeId)) mayFail.add(nodeId);
  }
  return { layers, mayFail };
}
