/**
 * 子流程节点：为另一个流程的已发布版本建立一次子运行，等它结束后取回结果。
 *
 * - 身份：沿用父运行的运行身份，不用子流程发布人的，并要求它此刻能运行子流程。
 * - 版本：正式运行只用送审时锁定的版本；试运行的草稿没有锁定，用此刻生效的版本，同样是试运行。
 * - 只建一次：建立子运行与节点转入等待在同一事务里，WorkflowRun.parentNodeRunId 唯一。中断在提交之前就什么也没发生，
 *   因此按只读节点处理，可以重做。
 * - 等待时父运行让出并发名额，子运行结束时唤醒它（wait.ts 的 wakeParentRun），定时轮询兜底。
 * - 未通过的子流程走「未通过」出口。失败时只传出错误类别，明细留在子运行里。
 */
import type { DbClient } from "@/lib/db";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import type { ExpressionContext } from "../../core/expression";
import type { WorkflowDependency } from "../../publish-shared";
import { RUN_ERROR_LABELS, type RunErrorCode } from "../../run-errors";
import { startFieldsOf } from "../definitions";
import { createWorkflowRun, type NodeAdapter, type NodeExecution, type NodeResult } from "../engine";
import { checkRunIdentity, isUnattended } from "../identity";
import { definitionHash } from "../publish-approval";
import { queueRunUpdated } from "../run-events";
import { MAX_SUBFLOW_DEPTH, SubflowError, assertNoSubflowCycle, lockedVersionOf } from "../subflow-guard";
import { SUBFLOW_WAIT } from "../wait";
import { readRunInput } from "./start";
import { NodeError, done, evaluateArgs, rejected } from "./value";

/** 接进 core/schema.ts 之后换成 Extract<WorkflowNode, { type: "subflow" }> */
export type SubflowNode = {
  id: string;
  type: "subflow";
  name: string;
  parentId?: string;
  position: { x: number; y: number };
  config: { /** 草稿可以先不选，运行前必须选 */ workflowId?: string; args: { key: string; value: string }[] };
};
type SubflowDependency = Extract<WorkflowDependency, { kind: "subflow" }>;

/** 子运行结束会立即唤醒，这里只是兜底 */
const POLL_MS = 5 * 60_000;
/** 等待状态落库前就结束的唤醒不到，第一次早点查 */
const FIRST_POLL_MS = 15_000;
const TX = { maxWait: 15_000, timeout: 15_000 };
/** 子运行的这些错误说的是「不能运行子流程」，对父流程来说只是这个节点缺权限 */
const IDENTITY_ERRORS: ReadonlySet<RunErrorCode> = new Set(["account_inactive", "run_permission_revoked", "membership_revoked"]);

/** 可以运行的子流程版本。versionId 为空时取生效的 */
async function usableVersion(client: DbClient, workflowId: string, versionId: string | null) {
  const workflow = await client.workflow.findUnique({ where: { id: workflowId }, select: { name: true, enabled: true, archivedAt: true, publishedVersionId: true } });
  if (!workflow) return { problem: "子流程不存在" };
  if (workflow.archivedAt) return { problem: "子流程已归档" };
  if (!workflow.publishedVersionId) return { problem: "子流程还没有发布" };
  if (!workflow.enabled) return { problem: "子流程已停用" };
  const version = await client.workflowVersion.findFirst({ where: { id: versionId ?? workflow.publishedVersionId, workflowId, status: "APPROVED" } });
  if (!version || definitionHash(JSON.parse(version.definitionJson)) !== version.contentHash) return { problem: "子流程的版本不可用，或内容与审批时不一致" };
  return { name: workflow.name, version };
}

/**
 * 送审时检查一个子流程节点并锁定版本，由 publish.ts 的 resolveDependencies 调用。userId 是提交人，即运行身份；
 * args 是节点填写的参数名；from 是回滚时来源版本锁定的版本 id。无权运行与不存在的说法相同。
 */
export async function lockSubflowVersion(
  client: DbClient,
  { workflowId, userId, targetId, args, from = null }: { workflowId: string; userId: string; targetId: string; args: readonly string[]; from?: string | null },
): Promise<{ dependency: SubflowDependency } | { problem: string }> {
  if (targetId !== workflowId) {
    const allowed = await checkRunIdentity(client, { workflowId: targetId, runAsUserId: userId, mode: "LIVE" });
    if (!allowed.ok) return { problem: "子流程不存在，或你无权运行它" };
  }
  try {
    await assertNoSubflowCycle(client, workflowId, targetId, { versionId: from });
  } catch (e) {
    if (e instanceof SubflowError) return { problem: e.message };
    throw e;
  }
  const usable = await usableVersion(client, targetId, from);
  if ("problem" in usable) return { problem: usable.problem! };
  const { name, version } = usable;
  const fields = startFieldsOf(version.definitionJson) ?? [];
  const extra = args.find((key) => !fields.some((f) => f.key === key));
  if (extra !== undefined) return { problem: `子流程「${name}」没有输入 ${extra}` };
  const missing = fields.find((f) => f.required && !args.includes(f.key));
  if (missing) return { problem: `子流程「${name}」缺少必填的输入 ${missing.key}` };
  return { dependency: { kind: "subflow", id: targetId, name, versionId: version.id, version: version.version } };
}

const waitFor = (childId: string, now: Date, ms: number) => ({ status: "waiting", kind: SUBFLOW_WAIT, refId: childId, resumeAt: new Date(now.getTime() + ms) }) as const;

export const subflowNode: NodeAdapter<SubflowNode> = {
  effect: () => "read",
  validate: (node) => (node.config.workflowId ? null : "请选择子流程"),
  resolveInput: (node, scope: ExpressionContext) => evaluateArgs(node.config.args, scope),
  async execute(x) {
    const { result, flush } = await withRealtimeBuffer(() => launch(x));
    await flush().catch((e) => console.error("[workflow] 通知下发失败", e));
    return result;
  },
  async resume({ client, wait, now }) {
    const child = wait.refId ? await client.workflowRun.findUnique({ where: { id: wait.refId }, select: { id: true, status: true, error: true, definitionJson: true, workflow: { select: { name: true } } } }) : null;
    if (!child) throw new NodeError("node_failed", "子流程的运行已不存在");
    const { id, status, error, workflow } = child;
    if (status === "FAILED") {
      const code = error !== null && Object.hasOwn(RUN_ERROR_LABELS, error) ? (error as RunErrorCode) : "node_failed";
      throw new NodeError(IDENTITY_ERRORS.has(code) ? "permission_denied" : code, `子流程「${workflow.name}」运行失败：${RUN_ERROR_LABELS[code]}`);
    }
    if (status === "CANCELLED") throw new NodeError("node_failed", `子流程「${workflow.name}」的运行已被取消`);
    if (status !== "SUCCEEDED" && status !== "REJECTED") return waitFor(id, now(), POLL_MS);
    const output = { status: status.toLowerCase(), runId: id, output: await outputsOf(client, id, child.definitionJson) };
    return status === "REJECTED" ? rejected(output) : done(output);
  },
};

function launch({ client, node, run, nodeRunId, identity, input, now }: NodeExecution<SubflowNode>): Promise<NodeResult> {
  return client.$transaction(async (tx) => {
    // 第一条语句就写：先拿到 SQLite 写锁。父运行已停下，或节点已被别的执行器接手时不能再建
    const { count } = await tx.workflowNodeRun.updateMany({ where: { id: nodeRunId, status: "RUNNING", run: { status: "RUNNING" } }, data: { waitKind: SUBFLOW_WAIT } });
    if (!count) throw new NodeError("interrupted");
    const parent = await tx.workflowRun.findUniqueOrThrow({ where: { id: run.id }, select: { chainDepth: true, rootRunId: true, startedById: true, version: { select: { dependenciesJson: true } } } });
    const chainDepth = parent.chainDepth + 1;
    if (chainDepth > MAX_SUBFLOW_DEPTH) throw new NodeError("node_failed", `子流程最多嵌套 ${MAX_SUBFLOW_DEPTH} 层（含由事件触发的层数）`);

    const targetId = node.config.workflowId ?? "";
    const versionId = parent.version ? lockedVersionOf(parent.version.dependenciesJson, targetId) : null;
    if (!versionId && (parent.version || run.mode !== "TRIAL")) throw new NodeError("node_failed", "没有锁定子流程的版本，只有发布并通过审批的版本才能调用子流程");
    // 试运行同样只要求能运行子流程：执行的是审批过的内容
    const allowed = await checkRunIdentity(tx, { workflowId: targetId, runAsUserId: identity.userId, mode: "LIVE" });
    if (!allowed.ok) throw new NodeError("permission_denied", "运行身份无权运行子流程，或子流程不存在");
    const usable = await usableVersion(tx, targetId, versionId);
    if ("problem" in usable) throw new NodeError("node_failed", usable.problem);
    const { name, version } = usable;
    try {
      await assertNoSubflowCycle(tx, run.workflowId, targetId, { scope: "locked", versionId: version.id });
    } catch (e) {
      throw e instanceof SubflowError ? new NodeError("node_failed", e.message) : e;
    }
    const { value, problems } = readRunInput(startFieldsOf(version.definitionJson) ?? [], input);
    if (problems.length) throw new NodeError("node_failed", `子流程「${name}」的输入不正确：${problems.join("；")}`);

    const child = await createWorkflowRun(tx, {
      workflowId: targetId,
      versionId: version.id,
      definitionJson: version.definitionJson,
      mode: run.mode,
      // 是否有人在场看父运行：有人在场时写操作仍由本人拍板，见 identity.ts 的 isUnattended
      triggerKind: isUnattended(run) ? "SUBFLOW" : "MANUAL",
      runAsUserId: identity.userId,
      startedById: parent.startedById,
      input: value,
      chainDepth,
      parentRunId: run.id,
      parentNodeRunId: nodeRunId,
      rootRunId: parent.rootRunId ?? run.id,
    });
    const waiting = waitFor(child.id, now(), FIRST_POLL_MS);
    await tx.workflowNodeRun.update({ where: { id: nodeRunId }, data: { status: "WAITING", waitRefId: child.id, resumeAt: waiting.resumeAt } });
    await queueRunUpdated(tx, child.id);
    return waiting;
  }, TX);
}

/** 执行过的结束节点的输出，合并成一个对象 */
async function outputsOf(client: DbClient, runId: string, definitionJson: string): Promise<Record<string, unknown>> {
  const { nodes } = JSON.parse(definitionJson) as { nodes: { id: string; type: string }[] };
  const ends = nodes.filter((n) => n.type === "end").map((n) => n.id);
  const rows = await client.workflowNodeRun.findMany({ where: { runId, nodeId: { in: ends }, status: "SUCCEEDED" }, orderBy: [{ startedAt: "asc" }, { id: "asc" }], select: { outputJson: true } });
  return Object.assign({}, ...rows.map((r) => JSON.parse(r.outputJson ?? "{}") as Record<string, unknown>));
}
