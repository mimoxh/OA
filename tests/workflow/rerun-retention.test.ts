// PRJ001-31 B9：断点重跑 / 整流程重跑、「结果不明」的人工处置、闲置单步运行清理、保留期清理，以及谁能看到什么
import "./setup-db";
import assert from "node:assert/strict";
import { afterEach, before, beforeEach, describe, it } from "node:test";
import { AUDIT_ACTION_LABELS, AUDIT_ENTITY_LABELS } from "@/lib/audit-labels";
import { db } from "@/lib/db";
import { evaluateExpression, parseExpression } from "@/lib/workflow/core/expression";
import { NodeError, createWorkflowRun, type NodeAdapter, type NodeAdapters, type NodeExecution, type NodeResult } from "@/lib/workflow/server/engine";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { cancelIdleStepRuns, rerunWorkflow, resolveUnknownNode, STEP_IDLE_MS } from "@/lib/workflow/server/rerun";
import { purgeExpiredPayloads, runWorkflowMaintenance } from "@/lib/workflow/server/retention";
import { listRunAudits } from "@/lib/workflow/server/run-audits";
import { cancelWorkflowRun, runWorkflowTick, startWorkflowRunner } from "@/lib/workflow/server/runner";
import { getWorkflowRun, getWorkflowRunNode } from "@/lib/workflow/server/runs";
import { waitUntil } from "../wait";
import { ai, cond, def, each, end, num, set, start, until, type RawNode } from "./core/helpers";

const DAY = 86_400_000;
const PERMS = ["workflow:view", "workflow:edit", "workflow:run"];
const USERS = ["owner", "worker", "runner", "manager", "outsider"] as const;
const WF = "wf";

// ───────────── 假节点：ai 都按有副作用处理 ─────────────

type Scope = Parameters<NodeAdapter["resolveInput"]>[1];
const calc = (expr: string, scope: Scope) => evaluateExpression(parseExpression(expr), scope);
const done = (output: unknown): NodeResult => ({ status: "done", output });
type Handler = (x: NodeExecution) => Promise<NodeResult> | NodeResult;
let executed: string[] = [];
let handlers: Record<string, Handler> = {};
const pure = { effect: () => "read" as const, validate: () => null };
const adapters: NodeAdapters = {
  start: { ...pure, resolveInput: () => ({}), execute: async (x) => done(x.input) },
  end: { ...pure, resolveInput: (n, s) => Object.fromEntries(n.config.outputs.map((o) => [o.key, calc(o.value, s)])), execute: async (x) => done(x.input) },
  condition: { ...pure, resolveInput: (n, s) => ({ branch: n.config.branches.find((b) => calc(b.when, s))?.id ?? "else" }), execute: async (x) => done(x.input) },
  transform: { ...pure, resolveInput: (n, s) => Object.fromEntries(n.config.fields.map((f) => [f.key, calc(f.value, s)])), execute: async (x) => done(x.input) },
  ai: {
    effect: () => "write",
    validate: () => null,
    resolveInput: (n) => ({ prompt: n.config.prompt }),
    execute: async (x) => {
      const key = x.node.id + (x.iterationKey && `@${x.iterationKey}`);
      executed.push(key);
      return (await (handlers[key] ?? handlers[x.node.id])?.(x)) ?? done({ text: key });
    },
    dryRun: async () => done({ text: "模拟" }),
    resume: async (x) => {
      executed.push(`resume:${x.node.id}:${x.wait.refId}`);
      return done({ text: "已恢复" });
    },
  },
};
const boom: Handler = () => {
  throw new NodeError("node_failed", "机密明细");
};
const unknown: Handler = () => {
  throw new NodeError("outcome_unknown", "网关超时");
};

// ───────────── 数据 ─────────────

/** 开始节点带一个列表 rows，供循环遍历 */
const rows = () => start([{ key: "rows", type: { type: "array", items: num } }]);
const setPerms = (user: string, perms: string[]) => db.role.update({ where: { id: `role-${user}` }, data: { permissions: JSON.stringify(perms) } });
const chain = (...ids: string[]) => def([start([{ key: "topic", type: num, required: false }]), ...ids.map((id) => ai(id)), end()], [...ids, "end"].map((id, i) => `${["start", ...ids][i]}>${id}`));

before(async () => {
  for (const id of USERS) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: "[]", permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
});
beforeEach(async () => {
  executed = [];
  handlers = {};
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
  await db.workflow.deleteMany();
  await db.auditLog.deleteMany();
  for (const id of USERS) {
    await setPerms(id, id === "manager" ? ["workflow:view", "workflow:manage"] : PERMS);
    await db.user.update({ where: { id }, data: { active: true } });
  }
  await db.workflow.create({
    data: { id: WF, name: "对账", ownerId: "owner", enabled: true, members: { create: [{ userId: "worker", role: "EDITOR" }, { userId: "runner", role: "RUNNER" }] } },
  });
});
afterEach(() => {
  delete process.env.AI_WORKFLOW_RETENTION;
});

let version = 0;
type Extra = { mode?: "LIVE" | "TRIAL"; triggerKind?: string; input?: unknown; chainDepth?: number };
async function enqueue(definition: { nodes: RawNode[] }, { mode = "LIVE", triggerKind = "MANUAL", input = {}, chainDepth }: Extra = {}): Promise<string> {
  const definitionJson = JSON.stringify(definition);
  const v = mode === "LIVE" ? await db.workflowVersion.create({ data: { workflowId: WF, version: ++version, definitionJson, contentHash: definitionHash(definition), runAsUserId: "worker", status: "APPROVED", submittedById: "worker" } }) : null;
  const { id } = await createWorkflowRun(db, { workflowId: WF, versionId: v?.id ?? null, definitionJson, mode, triggerKind, runAsUserId: "worker", startedById: ["MANUAL", "STEP"].includes(triggerKind) ? "worker" : null, input, chainDepth });
  return id;
}
const tick = async (now = new Date()) => (await runWorkflowTick(db, now, { adapters })).map((r) => r.status);
/** 跑完一次并返回 id；之后 executed 清空 */
async function finished(definition: { nodes: RawNode[] }, extra: Extra = {}): Promise<string> {
  const id = await enqueue(definition, extra);
  await tick();
  executed = [];
  return id;
}
const run = (id: string) => db.workflowRun.findUniqueOrThrow({ where: { id } });
const rowOf = (runId: string, nodeId: string, iterationKey = "") => db.workflowNodeRun.findFirstOrThrow({ where: { runId, nodeId, iterationKey }, orderBy: { attempt: "desc" } });
const outputOf = async (runId: string, nodeId = "end") => JSON.parse((await rowOf(runId, nodeId)).outputJson ?? "null");
const audits = async () => (await db.auditLog.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] })).map((a) => [a.action, a.userId]);
const failure = (p: Promise<unknown>) => p.then(() => "没有报错", (e: Error & { code?: string }) => e.code ?? e.message);
const resolve = async (runId: string, nodeId: string, decision: "effective" | "retry", user = "worker", output?: unknown) => resolveUnknownNode(db, user, { runId, nodeRunId: (await rowOf(runId, nodeId)).id, decision, output });

describe("断点重跑", () => {
  it("只重做失败的节点及其后续；已成功的写节点不再执行，后续节点拿到它原来的输出", async () => {
    handlers.b = boom;
    const definition = def([start([]), ai("a"), ai("b"), ai("c"), end("nodes.a.text")], ["start>a", "a>b", "b>c", "c>end"]);
    const id = await finished(definition);
    assert.equal((await run(id)).status, "FAILED");
    const original = await db.workflowNodeRun.findMany({ where: { runId: id }, orderBy: { id: "asc" } });

    handlers = { a: () => done({ text: "又写了一次" }) };
    const next = await rerunWorkflow(db, "worker", id, "from_failed");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed, ["b", "c"]);
    assert.deepEqual(await outputOf(next.id), { out: "a" });
    assert.deepEqual(await db.workflowNodeRun.findMany({ where: { runId: id }, orderBy: { id: "asc" } }), original, "原运行的记录不变");
    const [from, to] = [await run(id), await run(next.id)];
    assert.deepEqual([to.retryOfId, to.versionId, to.definitionJson, to.runAsUserId, to.startedById, to.mode], [id, from.versionId, from.definitionJson, "worker", "worker", "LIVE"]);
    assert.deepEqual(await audits(), [["run_rerun_from_failed", "worker"]]);
  });

  it("沿用原运行的版本：之后发布了新版本也不影响", async () => {
    handlers.a = boom;
    const id = await finished(chain("a"));
    const newer = chain("z");
    const v = await db.workflowVersion.create({ data: { workflowId: WF, version: ++version, definitionJson: JSON.stringify(newer), contentHash: definitionHash(newer), runAsUserId: "owner", status: "APPROVED", submittedById: "owner" } });
    await db.workflow.update({ where: { id: WF }, data: { publishedVersionId: v.id } });
    handlers = {};
    await rerunWorkflow(db, "worker", id, "from_failed");
    await tick();
    assert.deepEqual(executed, ["a"]);
  });

  it("循环中途失败：前几轮和本轮已成功的写节点都不重做", async () => {
    const definition = def([rows(), each("l", "nodes.start.rows", "nodes.y.text"), ai("x", "写", "l"), ai("y", "写", "l"), end("nodes.l.results")], ["start>l", "x>y", "l>end"]);
    handlers["y@1"] = boom;
    const id = await finished(definition, { input: { rows: [1, 2, 3] } });
    assert.equal((await run(id)).error, "node_failed");
    handlers = {};
    const next = await rerunWorkflow(db, "worker", id, "from_failed");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed, ["y@1", "x@2", "y@2"]);
    assert.deepEqual(await outputOf(next.id), { out: ["y@0", "y@1", "y@2"] });
  });

  it("条件循环与嵌套循环同样从中断处继续", async () => {
    const definition = def([rows(), each("o", "nodes.start.rows"), until("w", "loops.w.index < 1", 5, "nodes.x.text", "o"), ai("x", "写", "w"), end()], ["start>o", "o>end"]);
    handlers["x@1.1"] = boom;
    const id = await finished(definition, { input: { rows: [1, 2] } });
    assert.equal((await run(id)).error, "node_failed");
    handlers = {};
    await rerunWorkflow(db, "worker", id, "from_failed");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed, ["x@1.1"]);
  });

  it("已被汇聚节点忽略的失败分支保持原样，只重做真正中断的节点", async () => {
    const join = { ...ai("join"), onBranchFailure: "continue" };
    const definition = def([start([]), ai("bad"), ai("skipped"), ai("good"), join, ai("last"), end()], ["start>bad", "bad>skipped", "skipped>join", "start>good", "good>join", "join>last", "last>end"]);
    handlers = { bad: boom, last: boom };
    const id = await finished(definition);
    handlers = {};
    await rerunWorkflow(db, "worker", id, "from_failed");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed, ["last"]);
  });

  it("没走的条件分支仍然不走", async () => {
    const definition = def([start([]), cond("c", "false"), ai("yes"), ai("no"), end()], ["start>c", "c:yes>yes", "c:else>no", "yes>end", "no>end"]);
    handlers.no = boom;
    const id = await finished(definition);
    handlers = {};
    await rerunWorkflow(db, "worker", id, "from_failed");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed, ["no"]);
  });

  it("运行停下时还在等外部结果的节点接着等原来的单据，不重新提交", async () => {
    handlers = { wait: () => ({ status: "waiting", kind: "test", refId: "单据1", resumeAt: new Date(Date.now() + DAY) }), bad: boom };
    const id = await finished(def([start([]), ai("wait"), ai("bad"), end()], ["start>wait", "start>bad", "wait>end", "bad>end"]));
    assert.equal((await rowOf(id, "wait")).status, "CANCELLED");
    handlers = {};
    await rerunWorkflow(db, "worker", id, "from_failed");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed.sort(), ["bad", "resume:wait:单据1"]);
  });

  it("因运行时间用完而失败的可以接着跑：沿用的节点不占新运行的时间", async () => {
    handlers.b = boom;
    const id = await finished(chain("a", "b"));
    await db.workflowNodeRun.updateMany({ where: { runId: id, nodeId: "a" }, data: { durationMs: 31 * 60_000 } });
    handlers = {};
    await rerunWorkflow(db, "worker", id, "from_failed");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
  });

  it("同一次运行只能续跑一次，免得后续的写节点做两遍；要再续就从新的那次继续", async () => {
    handlers.a = boom;
    const id = await finished(chain("a", "b"));
    const second = await rerunWorkflow(db, "worker", id, "from_failed");
    assert.match(await failure(rerunWorkflow(db, "worker", id, "from_failed")), /还没有结束/);
    await tick();
    assert.match(await failure(rerunWorkflow(db, "worker", id, "from_failed")), /已经/);
    handlers = {};
    const third = await rerunWorkflow(db, "worker", second.id, "from_failed");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.equal((await run(third.id)).retryOfId, second.id);
    assert.equal(await db.workflowRun.count(), 3);
  });

  it("成功或还没结束的运行不能断点重跑", async () => {
    const ok = await finished(chain("a"));
    assert.match(await failure(rerunWorkflow(db, "worker", ok, "from_failed")), /没有失败/);
    const queued = await enqueue(chain("a"));
    for (const mode of ["from_failed", "full"] as const) assert.match(await failure(rerunWorkflow(db, "worker", queued, mode)), /还没有结束/);
  });

  it("沿用的输出超过保留期或已清理：不能断点重跑；沿用的正文不延长保留期", async () => {
    handlers.b = boom;
    const id = await finished(chain("a", "b"));
    const expires = (await rowOf(id, "a")).payloadExpiresAt;
    const next = await rerunWorkflow(db, "worker", id, "from_failed");
    assert.deepEqual((await rowOf(next.id, "a")).payloadExpiresAt, expires);
    await tick();
    await db.workflowNodeRun.updateMany({ where: { runId: next.id, nodeId: "a" }, data: { payloadExpiresAt: new Date(0) } });
    assert.match(await failure(rerunWorkflow(db, "worker", next.id, "from_failed")), /保留期/);
    await db.workflowNodeRun.updateMany({ where: { runId: next.id }, data: { inputJson: null, outputJson: null, payloadExpiresAt: null } });
    for (const mode of ["from_failed", "full"] as const) assert.match(await failure(rerunWorkflow(db, "worker", next.id, mode)), /保留期/);
  });
});

describe("整流程重跑", () => {
  it("从开始节点重新执行全部节点，关联原运行；触发层数沿用，按人工发起处理", async () => {
    const id = await finished(chain("a", "b"), { triggerKind: "EVENT", input: { topic: 7 }, chainDepth: 2 });
    const next = await rerunWorkflow(db, "worker", id, "full");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed, ["a", "b"]);
    const to = await run(next.id);
    assert.deepEqual([to.retryOfId, to.triggerKind, to.chainDepth, to.startedById], [id, "MANUAL", 2, null]);
    assert.deepEqual(await outputOf(next.id, "start"), { topic: 7 });
    assert.deepEqual(await audits(), [["run_rerun_full", "worker"]]);
  });

  it("上一次重跑还没结束时不能再发起", async () => {
    const id = await finished(chain("a"));
    await rerunWorkflow(db, "worker", id, "full");
    assert.match(await failure(rerunWorkflow(db, "worker", id, "full")), /还没有结束/);
  });

  it("试运行也能重跑，仍是试运行，且只有发起人可以", async () => {
    const id = await finished(chain("a"), { mode: "TRIAL" });
    assert.equal(await failure(rerunWorkflow(db, "owner", id, "full")), "role_insufficient");
    const next = await rerunWorkflow(db, "worker", id, "full");
    assert.equal((await run(next.id)).mode, "TRIAL");
  });
});

describe("重跑前的身份与权限", () => {
  it("发起人、运行身份本人与所有者可以；其他成员、管理员与外人不行", async () => {
    handlers.a = boom;
    const id = await finished(chain("a"), { triggerKind: "SCHEDULE" });
    assert.equal(await failure(rerunWorkflow(db, "runner", id, "full")), "role_insufficient");
    assert.equal(await failure(rerunWorkflow(db, "manager", id, "full")), "role_insufficient");
    assert.equal(await failure(rerunWorkflow(db, "outsider", id, "full")), "not_found");
    await setPerms("worker", ["workflow:view"]);
    assert.equal(await failure(rerunWorkflow(db, "worker", id, "full")), "role_insufficient");
    await setPerms("worker", PERMS);
    assert.equal(await db.workflowRun.count(), 1);

    // 所有者代为重跑，仍用原来的身份运行，也不会因此看到正文
    const next = await rerunWorkflow(db, "owner", id, "from_failed");
    assert.deepEqual([(await run(next.id)).runAsUserId, (await getWorkflowRun(db, "owner", next.id)).content], ["worker", null]);
    assert.equal(await failure(getWorkflowRunNode(db, "owner", next.id, (await rowOf(next.id, "start")).id)), "payload_forbidden");
  });

  it("管理员同时是能运行流程的成员时可以", async () => {
    await setPerms("manager", ["workflow:view", "workflow:run", "workflow:manage"]);
    await db.workflowMember.create({ data: { workflowId: WF, userId: "manager", role: "RUNNER" } });
    const id = await finished(chain("a"));
    assert.ok((await rerunWorkflow(db, "manager", id, "full")).id);
  });

  it("运行身份已失效、流程停用或归档、版本内容被改过：都不能重跑，不产生运行", async () => {
    handlers.a = boom;
    const id = await finished(chain("a"));
    const refused = async (why: RegExp) => {
      for (const mode of ["from_failed", "full"] as const) assert.match(await failure(rerunWorkflow(db, "owner", id, mode)), why);
    };
    await db.user.update({ where: { id: "worker" }, data: { active: false } });
    await refused(/账号已停用/);
    await db.user.update({ where: { id: "worker" }, data: { active: true } });
    await setPerms("worker", ["workflow:view"]);
    await refused(/不再有运行流程的权限/);
    await setPerms("worker", PERMS);
    await db.workflow.update({ where: { id: WF }, data: { enabled: false } });
    await refused(/已停用/);
    await db.workflow.update({ where: { id: WF }, data: { enabled: true, archivedAt: new Date() } });
    await refused(/archived/);
    await db.workflow.update({ where: { id: WF }, data: { archivedAt: null } });
    await db.workflowVersion.updateMany({ data: { contentHash: "x" } });
    await refused(/版本/);
    assert.deepEqual([await db.workflowRun.count(), await audits()], [1, []]);
  });
});

describe("「结果不明」的人工处置", () => {
  it("处置前不能断点重跑", async () => {
    handlers.a = unknown;
    const id = await finished(chain("a", "b"));
    assert.match(await failure(rerunWorkflow(db, "worker", id, "from_failed")), /结果不明/);
    const view = await getWorkflowRun(db, "worker", id);
    assert.deepEqual([view.recover.fromFailed, view.recover.full, view.recover.unknown.map((n) => n.title)], [false, true, ["a"]]);
  });

  it("标记为已生效：不再执行该节点，用填写的输出继续后面的节点", async () => {
    handlers.a = unknown;
    const id = await finished(def([start([]), ai("a"), ai("b"), end("nodes.a.text")], ["start>a", "a>b", "b>end"]));
    handlers = {};
    const { runId } = await resolve(id, "a", "effective", "worker", { text: "单号 9" });
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed, ["b"]);
    assert.equal((await run(runId!)).retryOfId, id);
    assert.deepEqual(await outputOf(runId!), { out: "单号 9" });
    assert.deepEqual(await audits(), [["run_outcome_effective", "worker"], ["run_rerun_from_failed", "worker"]]);
    assert.equal(JSON.stringify(await db.auditLog.findMany()).includes("单号"), false, "审计不含正文");
  });

  it("不填输出就按空结果跳过", async () => {
    handlers.a = unknown;
    const id = await finished(chain("a", "b"));
    handlers = {};
    const { runId } = await resolve(id, "a", "effective");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual([executed, await outputOf(runId!, "a")], [["b"], null]);
  });

  it("确认未生效：重试该节点再继续，之前成功的不重做", async () => {
    handlers.b = unknown;
    const id = await finished(chain("a", "b", "c"));
    handlers = {};
    const { runId } = await resolve(id, "b", "retry", "owner");
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed, ["b", "c"]);
    assert.equal((await run(runId!)).runAsUserId, "worker");
    assert.deepEqual(await audits(), [["run_outcome_retry", "owner"], ["run_rerun_from_failed", "owner"]]);
  });

  it("有几个结果不明的节点时逐个处置，全部处置完才继续", async () => {
    // 两个节点都开始后再给出结果，确保同时结果不明
    let open = () => {};
    const both = new Promise<void>((r) => (open = r));
    let entered = 0;
    handlers.a = handlers.b = async (x) => {
      if (++entered === 2) open();
      await both;
      return unknown(x);
    };
    const id = await finished(def([start([]), ai("a"), ai("b"), end()], ["start>a", "start>b", "a>end", "b>end"]));
    handlers = {};
    assert.equal((await resolve(id, "a", "effective")).runId, null);
    assert.equal(await db.workflowRun.count(), 1);
    assert.ok((await resolve(id, "b", "retry")).runId);
    assert.deepEqual(await tick(), ["SUCCEEDED"]);
    assert.deepEqual(executed, ["b"]);
  });

  it("越权、重复处置、不是结果不明的节点、别的运行的节点都被拒绝，不留审计", async () => {
    handlers.a = unknown;
    const id = await finished(chain("a"));
    for (const decision of ["effective", "retry"] as const) {
      assert.equal(await failure(resolve(id, "a", decision, "runner")), "role_insufficient");
      assert.equal(await failure(resolve(id, "a", decision, "manager")), "role_insufficient");
      assert.equal(await failure(resolve(id, "a", decision, "outsider")), "not_found");
    }
    assert.match(await failure(resolve(id, "start", "effective")), /不需要处置/);
    handlers.a = boom;
    const other = await finished(chain("a"));
    assert.match(await failure(resolveUnknownNode(db, "worker", { runId: other, nodeRunId: (await rowOf(id, "a")).id, decision: "retry" })), /不需要处置/);
    assert.deepEqual(await audits(), []);
    assert.equal((await rowOf(id, "a")).status, "FAILED");
    await resolve(id, "a", "effective");
    await tick();
    assert.match(await failure(resolve(id, "a", "retry")), /不需要处置/);
  });

  it("不能继续时整个处置回滚，可以之后再处置", async () => {
    handlers.a = unknown;
    const id = await finished(chain("a"));
    await db.user.update({ where: { id: "worker" }, data: { active: false } });
    assert.match(await failure(resolve(id, "a", "retry", "owner")), /账号已停用/);
    assert.deepEqual([(await rowOf(id, "a")).status, await audits()], ["FAILED", []]);
  });
});

describe("闲置的单步运行", () => {
  it("停在两步之间超过时限就取消并写审计；刚停下的、等外部结果的不动", async () => {
    const [idle, fresh, waiting] = [await enqueue(chain("a"), { mode: "TRIAL", triggerKind: "STEP" }), await enqueue(chain("a"), { mode: "TRIAL", triggerKind: "STEP" }), await enqueue(chain("a"), { mode: "TRIAL", triggerKind: "STEP" })];
    for (let i = 0; i < 3; i++) await tick();
    const now = new Date();
    const old = new Date(now.getTime() - STEP_IDLE_MS - 1000);
    for (const id of [idle, waiting]) {
      await db.workflowRun.update({ where: { id }, data: { createdAt: old, startedAt: old } });
      await db.workflowNodeRun.updateMany({ where: { runId: id }, data: { startedAt: old, finishedAt: old } });
    }
    await db.workflowNodeRun.create({ data: { runId: waiting, nodeId: "a", status: "WAITING", waitKind: "test", resumeAt: new Date(now.getTime() + DAY) } });
    assert.equal(await cancelIdleStepRuns(db, now), 1);
    assert.deepEqual([(await run(idle)).status, (await run(fresh)).status, (await run(waiting)).status], ["CANCELLED", "WAITING", "WAITING"]);
    assert.ok((await run(idle)).finishedAt);
    assert.deepEqual(await audits(), [["run_step_timeout", null]]);
    assert.equal(await cancelIdleStepRuns(db, now), 0);
  });
});

describe("谁能看到什么", () => {
  it("workflow:manage 看他人的运行只有状态、触发方式、耗时与错误类别", async () => {
    handlers.a = unknown;
    const id = await finished(chain("a"), { triggerKind: "SCHEDULE", input: { topic: 42 } });
    await rerunWorkflow(db, "worker", id, "full");
    const view = await getWorkflowRun(db, "manager", id);
    assert.deepEqual([view.status, view.triggerKind, view.error, view.content], ["FAILED", "SCHEDULE", "outcome_unknown", null]);
    assert.deepEqual([view.recover, view.canReadAudits], [{ fromFailed: false, full: false, unknown: [] }, false]);
    assert.equal(JSON.stringify(view).includes("网关超时"), false);
    assert.equal(await failure(getWorkflowRunNode(db, "manager", id, (await rowOf(id, "a")).id)), "payload_forbidden");
    assert.equal(await failure(listRunAudits(db, "manager", id, "")), "payload_forbidden");
    assert.equal(await failure(listRunAudits(db, "runner", id, "")), "payload_forbidden");
    assert.equal(await failure(listRunAudits(db, "outsider", id, "")), "not_found");
  });

  it("原运行与重跑互相能找到；沿用的节点有标记", async () => {
    handlers.b = boom;
    const id = await finished(chain("a", "b"));
    const next = await rerunWorkflow(db, "worker", id, "from_failed");
    await tick();
    const [from, to] = [await getWorkflowRun(db, "worker", id), await getWorkflowRun(db, "worker", next.id)];
    assert.deepEqual([from.retryOfId, from.reruns.map((r) => r.id), from.recover.fromFailed], [null, [next.id], false]);
    assert.deepEqual([to.retryOfId, to.reruns, to.recover.fromFailed], [id, [], true]);
    assert.deepEqual(to.content!.nodes.map((n) => [n.nodeId, n.carried]), [["start", true], ["a", true], ["b", false]]);
  });

  it("操作记录按运行筛选，可按动作、人名搜索，不带别的运行", async () => {
    const id = await finished(chain("a"));
    const other = await finished(chain("a"));
    const next = await rerunWorkflow(db, "owner", id, "full");
    await cancelWorkflowRun(db, "worker", next.id);
    await rerunWorkflow(db, "worker", other, "full");
    const list = async (runId: string, q = "") => (await listRunAudits(db, "worker", runId, q)).map((a) => [a.action, a.user?.name]);
    assert.deepEqual(await list(id), [["整流程重跑", "owner"]]);
    assert.deepEqual(await list(next.id), [["取消运行", "worker"], ["整流程重跑", "owner"]]);
    assert.deepEqual(await list(next.id, "取消"), [["取消运行", "worker"]]);
    assert.deepEqual(await list(next.id, "OWNER"), [["整流程重跑", "owner"]]);
    assert.deepEqual(await list(next.id, "没有"), []);
    assert.equal((await listRunAudits(db, "owner", id, "")).length, 1, "所有者可以查看");
  });

  it("新的审计动作都有中文名", () => {
    for (const a of ["run_rerun_from_failed", "run_rerun_full", "run_outcome_effective", "run_outcome_retry", "run_step_timeout", "payload_purged"]) assert.ok(AUDIT_ACTION_LABELS[a], a);
    assert.ok(AUDIT_ENTITY_LABELS.workflow_retention);
  });
});

describe("保留期清理", () => {
  const later = (days: number) => new Date(Date.now() + days * DAY);
  const bodies = (runId: string) => db.workflowNodeRun.count({ where: { runId, OR: [{ inputJson: { not: null } }, { outputJson: { not: null } }] } });

  it("默认只统计，不改任何数据", async () => {
    const id = await finished(chain("a"));
    const before = await db.workflowNodeRun.findMany();
    assert.deepEqual(await purgeExpiredPayloads(db, later(29)), { dryRun: true, nodeRuns: 0, metadataExpiredRuns: 0 });
    assert.deepEqual(await purgeExpiredPayloads(db, later(31)), { dryRun: true, nodeRuns: 3, metadataExpiredRuns: 0 });
    assert.deepEqual([await db.workflowNodeRun.findMany(), await audits(), await bodies(id)], [before, [], 3]);
  });

  it("执行时只清空过期的输入输出，运行与节点的元数据原样保留", async () => {
    handlers.b = boom;
    const id = await finished(chain("a", "b"));
    const before = await db.workflowNodeRun.findMany({ where: { runId: id }, orderBy: { id: "asc" } });
    const runBefore = await run(id);
    const fresh = await finished(chain("a"));
    await db.workflowNodeRun.updateMany({ where: { runId: fresh }, data: { payloadExpiresAt: later(60) } });
    const active = await enqueue(chain("a"));
    await db.workflowNodeRun.updateMany({ where: { runId: active }, data: { payloadExpiresAt: new Date(0) } });

    assert.equal((await purgeExpiredPayloads(db, later(31), { dryRun: false })).nodeRuns, 3);
    assert.deepEqual(await db.workflowNodeRun.findMany({ where: { runId: id }, orderBy: { id: "asc" } }), before.map((r) => ({ ...r, inputJson: null, outputJson: null })));
    assert.deepEqual(await run(id), runBefore);
    assert.deepEqual([await bodies(fresh), await bodies(active)], [3, 1], "没到期的与还没结束的运行不动");
    assert.deepEqual(await audits(), [["payload_purged", null]]);
    assert.equal((await purgeExpiredPayloads(db, later(31), { dryRun: false })).nodeRuns, 0);
    assert.equal((await audits()).length, 1, "没有可清理的不写审计");
  });

  it("没开始执行就取消的运行没有到期时间，按创建时间算", async () => {
    const id = await enqueue(chain("a"));
    await cancelWorkflowRun(db, "worker", id);
    assert.equal((await purgeExpiredPayloads(db, later(29), { dryRun: false })).nodeRuns, 0);
    assert.equal((await purgeExpiredPayloads(db, later(31), { dryRun: false })).nodeRuns, 1);
  });

  it("保留天数可以调整；超过 180 天的运行只计数，不删除", async () => {
    await finished(chain("a"));
    assert.equal((await purgeExpiredPayloads(db, later(181), { dryRun: false })).metadataExpiredRuns, 1);
    assert.equal(await db.workflowRun.count(), 1);
    assert.equal((await purgeExpiredPayloads(db, later(11), { metadataDays: 10 })).metadataExpiredRuns, 1);
  });

  it("数量超过一批时全部清完", async () => {
    const id = await finished(chain("a"));
    await db.workflowNodeRun.createMany({ data: Array.from({ length: 1200 }, (_, i) => ({ runId: id, nodeId: "x", iterationKey: `${i}`, status: "SUCCEEDED", outputJson: "1", payloadExpiresAt: new Date(0) })) });
    assert.equal((await purgeExpiredPayloads(db, new Date(), { dryRun: false })).nodeRuns, 1200);
  });

  it("定时维护默认只统计，AI_WORKFLOW_RETENTION=purge 才真正清理", async () => {
    const id = await finished(chain("a"));
    const logs: unknown[] = [];
    await runWorkflowMaintenance(db, later(31), (m) => logs.push(m));
    assert.equal(await bodies(id), 3);
    assert.match(String(logs[0]), /3/);
    process.env.AI_WORKFLOW_RETENTION = "purge";
    await runWorkflowMaintenance(db, later(31), () => {});
    assert.equal(await bodies(id), 0);
  });

  it("由执行器的轮询带起，AI_WORKFLOW_RUNNER=off 时不运行", async () => {
    const id = await finished(chain("a"));
    await db.workflowNodeRun.updateMany({ data: { payloadExpiresAt: new Date(0) } });
    process.env.AI_WORKFLOW_RETENTION = "purge";
    process.env.AI_WORKFLOW_RUNNER = "off";
    try {
      startWorkflowRunner({ client: db, adapters, intervalMs: 5, log: () => {} })();
    } finally {
      delete process.env.AI_WORKFLOW_RUNNER;
    }
    assert.equal(await bodies(id), 3);
    const stop = startWorkflowRunner({ client: db, adapters, intervalMs: 5, log: () => {} });
    try {
      await waitUntil(async () => (await bodies(id)) === 0, "轮询清理过期正文");
    } finally {
      stop();
    }
  });

  it("沿用的上游输出过期后，变量快照里也不再给出", async () => {
    const id = await finished(def([start([]), set("a", "7"), set("b", "nodes.a.v"), end()], ["start>a", "a>b", "b>end"]));
    await db.workflowNodeRun.updateMany({ where: { runId: id, nodeId: "a" }, data: { payloadExpiresAt: new Date(0) } });
    const view = await getWorkflowRunNode(db, "worker", id, (await rowOf(id, "b")).id);
    assert.deepEqual(view.variables.map((v) => v.name), ["nodes.start"]);
  });
});
