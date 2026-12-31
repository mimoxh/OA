/**
 * 试运行与运行记录（不依赖 next/*）：发起、单步、列表、详情与节点数据。取消见 runner.ts。
 *
 * 状态、耗时与错误类别按「元数据」读取；流程快照与节点输入输出只给发起人与运行身份本人（access.ts 的 payload）。
 */
import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { audit } from "@/lib/services/notify";
import { REJECTED_KEY, canReject } from "../core/exits";
import { parseDefinitionJson } from "../core/schema";
import type { WorkflowDefinition } from "../core/types";
import { validateDefinition } from "../core/validate";
import type { RunDetail, RunListItem, RunNodeDetail, RunPage, RunsOverview } from "../definitions-shared";
import { RERUN_FILTER, type RunFilter } from "../run-filter";
import { RUN_ERROR_LABELS, parseNodeError, type RunErrorCode } from "../run-errors";
import { WorkflowAccessError, assertSqlAllowed, assertWorkflowAccess, assertWorkflowRunRead, canCancelRun, canOnWorkflow, canReadRunAudits, canReadRunPayload } from "./access";
import { WorkflowDefinitionError } from "./definitions";
import { STEP_TRIGGER, createWorkflowRun, isCarried, type LoopInput, type RootClient } from "./engine";
import { AI_META_KEY, readRunInput, workflowActionCatalog, type AiNodeMeta } from "./nodes";
import { definitionHash } from "./publish-approval";
import { recoveryOf } from "./rerun";
import { queueRunUpdated } from "./run-events";

const ACTIVE = ["QUEUED", "RUNNING", "WAITING"];
const PERSON = { id: true, name: true, avatarColor: true } as const;

/** 单步执行停在两个节点之间：没有节点在等外部结果 */
const isPaused = (run: { status: string; triggerKind: string; waiting: number }) => run.status === "WAITING" && run.triggerKind === STEP_TRIGGER && !run.waiting;
const waitingNodes = { nodeRuns: { where: { status: "WAITING" } } } as const;

/**
 * 以本人身份运行当前草稿。baseRevision 是画布保存后的修订号，对不上说明草稿已被别人改过，不运行。
 * 运行保存的是草稿的快照，之后再改草稿不影响它。
 */
export async function startTrialRun(root: RootClient, userId: string, workflowId: string, input: { input: unknown; baseRevision: number; step: boolean }): Promise<{ id: string }> {
  return root.$transaction(async (tx) => {
    const { actor } = await assertWorkflowAccess(tx, userId, workflowId, "trial");
    const workflow = await tx.workflow.findUniqueOrThrow({ where: { id: workflowId }, select: { name: true, draftJson: true, draftRevision: true, archivedAt: true } });
    if (workflow.archivedAt) throw new WorkflowDefinitionError("archived", "流程已归档，恢复后才能试运行");
    if (workflow.draftRevision !== input.baseRevision) throw new WorkflowDefinitionError("draft_conflict", "草稿已被其他人更新，请刷新后再试运行");
    const parsed = parseDefinitionJson(workflow.draftJson);
    const checked = parsed.ok ? validateDefinition(parsed.definition, { mode: "trial", actions: workflowActionCatalog() }) : parsed;
    if (!checked.ok) throw new WorkflowDefinitionError("invalid_definition", `流程还不能试运行：${checked.issues[0].message}`, checked.issues);
    assertSqlAllowed(actor, checked.definition);
    const start = checked.definition.nodes.find((n) => n.type === "start")!;
    const { value, problems } = readRunInput(start.config.fields, input.input);
    if (problems.length) throw new WorkflowDefinitionError("invalid_input", `运行输入不正确：${problems.join("；")}`);
    const run = await createWorkflowRun(tx, {
      workflowId,
      versionId: null,
      definitionJson: JSON.stringify(checked.definition),
      mode: "TRIAL",
      triggerKind: input.step ? STEP_TRIGGER : "MANUAL",
      runAsUserId: actor.id,
      startedById: actor.id,
      input: value,
    });
    await audit(tx, { entityType: "workflow", entityId: workflowId, action: "trial_run", detail: `「${workflow.name}」：试运行 ${run.id}`, userId: actor.id });
    await queueRunUpdated(tx, run.id);
    return run;
  });
}

/** 以本人身份手动运行已发布的版本。流程须已启用；写操作照常生效 */
export async function startPublishedRun(root: RootClient, userId: string, workflowId: string, input: unknown): Promise<{ id: string }> {
  return root.$transaction(async (tx) => {
    const { actor } = await assertWorkflowAccess(tx, userId, workflowId, "run");
    const workflow = await tx.workflow.findUniqueOrThrow({ where: { id: workflowId }, select: { name: true, enabled: true, archivedAt: true, publishedVersionId: true } });
    if (workflow.archivedAt) throw new WorkflowDefinitionError("archived", "流程已归档，恢复后才能运行");
    if (!workflow.publishedVersionId) throw new WorkflowDefinitionError("not_published", "流程还没有发布，不能运行");
    if (!workflow.enabled) throw new WorkflowDefinitionError("invalid_input", "流程已停用，启用后才能运行");
    const version = await tx.workflowVersion.findFirst({ where: { id: workflow.publishedVersionId, workflowId, status: "APPROVED" } });
    const parsed = version && parseDefinitionJson(version.definitionJson);
    if (!version || !parsed?.ok || definitionHash(JSON.parse(version.definitionJson)) !== version.contentHash) throw new WorkflowDefinitionError("invalid_definition", "版本不可用，或内容与审批时不一致，不能运行");
    const start = parsed.definition.nodes.find((n) => n.type === "start")!;
    const { value, problems } = readRunInput(start.config.fields, input);
    if (problems.length) throw new WorkflowDefinitionError("invalid_input", `运行输入不正确：${problems.join("；")}`);
    const run = await createWorkflowRun(tx, { workflowId, versionId: version.id, definitionJson: version.definitionJson, mode: "LIVE", triggerKind: "MANUAL", runAsUserId: actor.id, startedById: actor.id, input: value });
    await audit(tx, { entityType: "workflow", entityId: workflowId, action: "manual_run", detail: `「${workflow.name}」v${version.version}：运行 ${run.id}`, userId: actor.id });
    await queueRunUpdated(tx, run.id);
    return run;
  });
}

/** 单步停下的试运行继续：one 再走一个节点，rest 一直运行到结束。只有发起人可以，且仍须能试运行 */
export async function stepWorkflowRun(root: RootClient, userId: string, runId: string, how: "one" | "rest"): Promise<void> {
  await root.$transaction(async (tx) => {
    const { workflowId } = await assertWorkflowRunRead(tx, userId, runId, "meta");
    const { actor } = await assertWorkflowAccess(tx, userId, workflowId, "trial");
    const run = await tx.workflowRun.findUniqueOrThrow({ where: { id: runId }, select: { startedById: true, status: true, triggerKind: true, _count: { select: waitingNodes } } });
    if (run.startedById !== actor.id) throw new WorkflowAccessError(403, "role_insufficient", "只有发起人可以继续单步执行");
    if (!ACTIVE.includes(run.status)) throw new Error("运行已经结束");
    if (!isPaused({ ...run, waiting: run._count.nodeRuns })) throw new Error("运行正在执行，停下后才能继续");
    await tx.workflowRun.update({ where: { id: runId }, data: { status: "QUEUED", ...(how === "rest" ? { triggerKind: "MANUAL" } : {}) } });
    await queueRunUpdated(tx, runId);
  });
}

// ───────────── 读取 ─────────────

const RUN_FIELDS = {
  id: true,
  mode: true,
  status: true,
  triggerKind: true,
  retryOfId: true,
  startedById: true,
  runAsUserId: true,
  createdAt: true,
  startedAt: true,
  finishedAt: true,
  _count: { select: waitingNodes },
} as const satisfies Prisma.WorkflowRunSelect;
type RunRow = Prisma.WorkflowRunGetPayload<{ select: typeof RUN_FIELDS }>;

/** startedById 没有外键，账号可能已被删除 */
async function peopleOf(client: DbClient, rows: readonly RunRow[]) {
  const users = await client.user.findMany({ where: { id: { in: rows.flatMap((r) => r.startedById ?? []) } }, select: PERSON });
  return new Map(users.map((u) => [u.id, u]));
}

const listItem = (r: RunRow, actorId: string, people: Awaited<ReturnType<typeof peopleOf>>): RunListItem => ({
  id: r.id,
  mode: r.mode,
  triggerKind: r.triggerKind,
  retryOfId: r.retryOfId,
  status: r.status,
  paused: isPaused({ ...r, waiting: r._count.nodeRuns }),
  mine: r.startedById === actorId,
  startedBy: people.get(r.startedById ?? "") ?? null,
  createdAt: r.createdAt,
  startedAt: r.startedAt,
  finishedAt: r.finishedAt,
});

export type { RunFilter };
const RUN_PAGE_SIZE = 20;

/** 游标是上一页最后一条的排序键「创建毫秒_id」，不用再查那一条，它被删掉也能接着翻 */
const cursorOf = (r: Pick<RunRow, "id" | "createdAt">) => `${r.createdAt.getTime()}_${r.id}`;

function afterCursor(cursor: string): Prisma.WorkflowRunWhereInput {
  const [, ms, id] = /^(\d{1,15})_(.+)$/.exec(cursor) ?? [];
  if (!id) throw new WorkflowDefinitionError("invalid_input", "翻页位置不正确，请刷新后重试");
  const createdAt = new Date(Number(ms));
  return { OR: [{ createdAt: { lt: createdAt } }, { createdAt, id: { lt: id } }] };
}

function runFilterWhere({ status, trigger, startedBy, from, before }: RunFilter): Prisma.WorkflowRunWhereInput {
  return {
    ...(status ? { status } : {}),
    ...(trigger === RERUN_FILTER ? { retryOfId: { not: null } } : trigger ? { triggerKind: trigger, retryOfId: null } : {}),
    ...(startedBy ? { startedById: startedBy } : {}),
    ...(from || before ? { createdAt: { gte: from, lt: before } } : {}),
  };
}

/** 流程的运行，新的在前。按 (createdAt, id) 接着上一页取，翻页途中有新运行也不会重复或遗漏 */
export async function listWorkflowRuns(client: DbClient, userId: string, workflowId: string, filter: RunFilter = {}, cursor: string | null = null, pageSize = RUN_PAGE_SIZE): Promise<RunPage> {
  const { actor } = await assertWorkflowAccess(client, userId, workflowId, "view_meta");
  const rows = await client.workflowRun.findMany({
    where: { AND: [{ workflowId }, runFilterWhere(filter), cursor === null ? {} : afterCursor(cursor)] },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    // 多取一条，用来判断还有没有下一页
    take: pageSize + 1,
    select: RUN_FIELDS,
  });
  const shown = rows.slice(0, pageSize);
  const people = await peopleOf(client, shown);
  return { items: shown.map((r) => listItem(r, actor.id, people)), nextCursor: rows.length > pageSize ? cursorOf(shown.at(-1)!) : null };
}

/** 运行记录页的页头与「发起人」选项，只含元数据 */
export async function workflowRunsOverview(client: DbClient, userId: string, workflowId: string): Promise<RunsOverview> {
  const { actor } = await assertWorkflowAccess(client, userId, workflowId, "view_meta");
  const { name, ...acl } = await client.workflow.findUniqueOrThrow({ where: { id: workflowId }, select: { name: true, ownerId: true, members: { where: { userId: actor.id }, select: { userId: true, role: true } } } });
  const started = await client.workflowRun.groupBy({ by: ["startedById"], where: { workflowId, startedById: { not: null } } });
  const starters = await client.user.findMany({ where: { id: { in: started.map((r) => r.startedById!) } }, orderBy: [{ name: "asc" }, { id: "asc" }], select: { id: true, name: true } });
  return { name, canOpen: canOnWorkflow(actor, acl, "view"), starters };
}

/** 执行过的在前，按开始时间；同一毫秒开始的按记录先后 */
const byStart = (a: { startedAt: Date | null }, b: { startedAt: Date | null }) => (a.startedAt?.getTime() ?? Infinity) - (b.startedAt?.getTime() ?? Infinity) || 0;

export async function getWorkflowRun(client: DbClient, userId: string, runId: string): Promise<RunDetail> {
  const { actor, workflowId } = await assertWorkflowRunRead(client, userId, runId, "meta");
  const { workflow, ...run } = await client.workflowRun.findUniqueOrThrow({
    where: { id: runId },
    select: { ...RUN_FIELDS, error: true, nodeExecCount: true, aiCallCount: true, workflow: { select: { name: true, ownerId: true, archivedAt: true, members: { where: { userId: actor.id }, select: { userId: true, role: true } } } } },
  });
  const item = listItem(run, actor.id, await peopleOf(client, [run]));
  const reruns = await client.workflowRun.findMany({ where: { workflowId, retryOfId: runId }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true, status: true, createdAt: true } });
  return {
    ...item,
    workflowId,
    workflowName: workflow.name,
    error: run.error === null ? null : Object.hasOwn(RUN_ERROR_LABELS, run.error) ? (run.error as RunErrorCode) : "internal_error",
    nodeExecCount: run.nodeExecCount,
    aiCallCount: run.aiCallCount,
    can: {
      open: canOnWorkflow(actor, workflow, "view"),
      cancel: ACTIVE.includes(run.status) && canCancelRun(actor, { ...run, workflow }),
      step: item.paused && item.mine && canOnWorkflow(actor, workflow, "trial"),
    },
    recover: await recoveryOf(client, actor, workflow, run),
    reruns,
    canReadAudits: canReadRunAudits(actor, workflow, run),
    content: canReadRunPayload(actor, workflow, run) ? await contentOf(client, run) : null,
  };
}

async function contentOf(client: DbClient, run: Pick<RunRow, "id" | "retryOfId" | "createdAt">): Promise<RunDetail["content"]> {
  const { definitionJson, nodeRuns } = await client.workflowRun.findUniqueOrThrow({
    where: { id: run.id },
    select: {
      definitionJson: true,
      nodeRuns: { where: { status: { not: "PENDING" } }, orderBy: { id: "asc" }, select: { id: true, nodeId: true, iterationKey: true, attempt: true, status: true, durationMs: true, startedAt: true, finishedAt: true, error: true } },
    },
  });
  const parsed = parseDefinitionJson(definitionJson);
  // 执行器把未通过也记为 SUCCEEDED（有结果），显示时区分开；输出过期清空时标记会留下（retention.ts）
  const rejectable = parsed.ok ? parsed.definition.nodes.filter((n) => canReject(n.type)).map((n) => n.id) : [];
  const marked = rejectable.length ? await client.workflowNodeRun.findMany({ where: { runId: run.id, nodeId: { in: rejectable }, status: "SUCCEEDED", outputJson: { contains: `"${REJECTED_KEY}":true` } }, select: { id: true } }) : [];
  const rejected = new Set(marked.map((r) => r.id));
  return { definition: parsed.ok ? parsed.definition : null, nodes: nodeRuns.sort(byStart).map(({ finishedAt, ...n }) => ({ ...n, status: rejected.has(n.id) ? "REJECTED" : n.status, error: parseNodeError(n.error), carried: isCarried(run, { finishedAt }) })) };
}

/** 一次节点执行的输入、输出与当时可用的变量 */
export async function getWorkflowRunNode(client: DbClient, userId: string, runId: string, nodeRunId: string, now = new Date()): Promise<RunNodeDetail> {
  await assertWorkflowRunRead(client, userId, runId, "payload");
  const row = await client.workflowNodeRun.findFirst({ where: { id: nodeRunId, runId } });
  if (!row) throw new WorkflowAccessError(404, "not_found", "节点记录不存在");
  if (row.payloadExpiresAt && row.payloadExpiresAt <= now) return { id: row.id, expired: true, input: null, output: null, ai: null, variables: [] };
  const { definitionJson } = await client.workflowRun.findUniqueOrThrow({ where: { id: runId }, select: { definitionJson: true } });
  const parsed = parseDefinitionJson(definitionJson);
  return {
    id: row.id,
    expired: false,
    input: row.inputJson ? JSON.parse(row.inputJson) : null,
    ...splitMeta(row.outputJson),
    variables: parsed.ok ? await variablesAt(client, runId, parsed.definition, row, now) : [],
  };
}

/** 去掉节点输出里供系统使用的标记 */
function splitMeta(outputJson: string | null): { output: unknown; ai: AiNodeMeta | null } {
  const output: unknown = outputJson ? JSON.parse(outputJson) : null;
  if (typeof output !== "object" || output === null || !(Object.hasOwn(output, AI_META_KEY) || Object.hasOwn(output, REJECTED_KEY))) return { output, ai: null };
  const { [AI_META_KEY]: ai = null, ...rest } = output as Record<string, unknown>;
  delete rest[REJECTED_KEY];
  return { output: rest, ai: ai as AiNodeMeta | null };
}

/** 节点在那一轮能引用到的值：所在各层循环的本轮变量，以及本层与外层执行过的上游节点 */
async function variablesAt(client: DbClient, runId: string, definition: WorkflowDefinition, at: { nodeId: string; iterationKey: string }, now: Date): Promise<RunNodeDetail["variables"]> {
  const nodes = new Map(definition.nodes.map((n) => [n.id, n]));
  const loops: { id: string; index: number; iterationKey: string }[] = [];
  const upstream: { nodeId: string; iterationKey: string }[] = [];
  let path = at.iterationKey ? at.iterationKey.split(".") : [];
  for (let id: string | undefined = at.nodeId; id !== undefined; ) {
    for (const nodeId of ancestorsOf(definition, id)) upstream.push({ nodeId, iterationKey: path.join(".") });
    const parentId: string | undefined = nodes.get(id)?.parentId;
    if (parentId !== undefined) {
      const index = Number(path.at(-1));
      path = path.slice(0, -1);
      loops.push({ id: parentId, index, iterationKey: path.join(".") });
    }
    id = parentId;
  }
  const load = (keys: readonly { nodeId: string; iterationKey: string }[], select: { inputJson?: true; outputJson?: true }) =>
    keys.length ? client.workflowNodeRun.findMany({ where: { runId, OR: keys.map(({ nodeId, iterationKey }) => ({ nodeId, iterationKey })), NOT: { payloadExpiresAt: { lte: now } }, ...(select.outputJson ? { status: "SUCCEEDED" } : {}) }, orderBy: [{ startedAt: "asc" }, { id: "asc" }], select: { nodeId: true, ...select } }) : [];
  const [loopRows, nodeRows] = await Promise.all([load(loops.map((l) => ({ nodeId: l.id, iterationKey: l.iterationKey })), { inputJson: true }), load(upstream, { outputJson: true })]);
  return [
    ...loops.map(({ id, index }) => {
      const { items, results } = JSON.parse(loopRows.findLast((r) => r.nodeId === id)?.inputJson ?? "{}") as LoopInput;
      const node = nodes.get(id);
      // 旧的运行没有保存每轮结果，只有第一轮能确定
      const previous = node?.type === "loop" && node.config.mode === "while" && (index === 0 || results) ? { previous: results?.[index - 1] ?? null } : {};
      return { name: `loops.${id}`, value: { index, ...(items ? { item: items[index] ?? null } : {}), ...previous } };
    }),
    ...nodeRows.map((r) => ({ name: `nodes.${r.nodeId}`, value: splitMeta(r.outputJson ?? null).output })),
  ];
}

function ancestorsOf(definition: WorkflowDefinition, nodeId: string): Set<string> {
  const found = new Set<string>();
  const queue = [nodeId];
  for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
    for (const e of definition.edges) {
      if (e.target !== id || found.has(e.source)) continue;
      found.add(e.source);
      queue.push(e.source);
    }
  }
  return found;
}
