// 工单 403：子工作流。用真实执行器跑父子流程；重点是防环、身份不提升、用量计入最外层、让出并发名额与状态传导
import "./setup-db";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import type { ApprovalInstance } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import { MAX_AI_CALLS, MAX_CONCURRENT_RUNS, MAX_NODE_EXECUTIONS } from "@/lib/workflow/core/limits";
import type { WorkflowDependency } from "@/lib/workflow/publish-shared";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { setWorkflowArchived, setWorkflowEnabled } from "@/lib/workflow/server/definitions";
import { NodeError, createWorkflowRun, type NodeAdapter, type NodeAdapters, type NodeExecution, type NodeResult } from "@/lib/workflow/server/engine";
import { DEFAULT_HOOKS } from "@/lib/workflow/server/identity";
import { NODE_ADAPTERS } from "@/lib/workflow/server/nodes";
import { lockSubflowVersion, subflowNode, type SubflowNode } from "@/lib/workflow/server/nodes/subflow";
import { definitionHash, onWorkflowVersionApproved } from "@/lib/workflow/server/publish-approval";
import { rerunWorkflow } from "@/lib/workflow/server/rerun";
import { cancelWorkflowRun, runWorkflowTick } from "@/lib/workflow/server/runner";
import { assertNoSubflowCycle, assertSubflowsAllowed, findSubflowReferencers } from "@/lib/workflow/server/subflow-guard";
import { ai, def, end, raw, set, start, str, type RawNode } from "./core/helpers";

const NOW = new Date("2027-01-04T02:00:00Z");
const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const USERS = ["owner", "worker", "outsider"];

// ───────────── 替身 ─────────────
// 定义格式还不认识 subflow（另一个工单负责），执行时借用同样有「未通过」出口的 skill 节点；防环与引用检查读原始 JSON，用真正的 subflow 类型

const borrowed = (id: string, target: string, topic = '"hi"') => raw(id, "skill", { skillId: target, args: [{ key: "topic", value: topic }] });
const subflow = (id: string, target: string) => raw(id, "subflow", { workflowId: target, args: [] });
const toSubflow = <X extends { node: unknown }>(x: X) => ({ ...x, node: convert(x.node) });
const convert = (n: unknown): SubflowNode => {
  const { config, ...rest } = n as RawNode;
  return { ...rest, type: "subflow", config: { workflowId: config.skillId as string, args: config.args as SubflowNode["config"]["args"] } };
};
const skill = {
  effect: (n: unknown, x: never) => subflowNode.effect(convert(n), x),
  validate: (n: unknown) => subflowNode.validate(convert(n)),
  resolveInput: (n: unknown, s: never) => subflowNode.resolveInput(convert(n), s),
  execute: (x: NodeExecution) => subflowNode.execute(toSubflow(x)),
  resume: (x: NodeExecution & { wait: { kind: string; refId: string | null } }) => subflowNode.resume!(toSubflow(x)),
} as unknown as NodeAdapters["skill"];

const done = (output: unknown): NodeResult => ({ status: "done", output });
let handlers: Record<string, (x: NodeExecution) => Promise<NodeResult> | NodeResult> = {};
let identities: string[] = [];
const fakeAi: NodeAdapter = {
  effect: () => "read",
  validate: () => null,
  resolveInput: () => ({}),
  async execute(x) {
    identities.push(`${x.node.id}:${x.identity.userId}:${x.run.mode}:${x.run.triggerKind}`);
    return (await handlers[x.node.id]?.(x)) ?? done({ text: x.node.id });
  },
};
const approval: NodeAdapter = {
  effect: () => "read",
  validate: () => null,
  resolveInput: () => ({}),
  execute: async (x) => (await handlers[x.node.id]?.(x)) ?? done({ status: "rejected", $rejected: true }),
  resume: async () => done({ status: "approved" }),
};
const adapters = { ...NODE_ADAPTERS, ai: fakeAi, approval, skill } as unknown as NodeAdapters;
const approve = (id: string) => raw(id, "approval", { flowKey: "f", title: "t", args: [] });
/** 一直等着，直到运行被取消 */
const hang = () => ({ status: "waiting", kind: "test", refId: null, resumeAt: new Date("2030-01-01T00:00:00Z") }) as const;

// ───────────── 数据 ─────────────

const line = (...nodes: RawNode[]) => def([start([{ key: "topic", type: str, required: false }]), ...nodes, end("nodes.start.topic")], ["start", ...nodes.map((n) => n.id), "end"].slice(1).map((id, i) => `${["start", ...nodes.map((n) => n.id)][i]}>${id}`));
const refsOf = (d: { nodes: RawNode[] }) => d.nodes.flatMap((n) => (n.type === "skill" ? [n.config.skillId as string] : n.type === "subflow" ? [n.config.workflowId as string] : []));

async function version(workflowId: string, d: { nodes: RawNode[] }, status = "APPROVED", runAs = "owner") {
  const count = await db.workflowVersion.count({ where: { workflowId } });
  const deps: WorkflowDependency[] = [];
  for (const id of refsOf(d)) {
    const versionId = (await db.workflow.findUnique({ where: { id } }))?.publishedVersionId;
    if (versionId) deps.push({ kind: "subflow", id, name: id, versionId, version: 1 });
  }
  return db.workflowVersion.create({ data: { workflowId, version: count + 1, status, definitionJson: JSON.stringify(d), contentHash: definitionHash(d), dependenciesJson: JSON.stringify(deps), runAsUserId: runAs, submittedById: runAs } });
}
async function flow(id: string, d: { nodes: RawNode[] } | null = null, members = ["worker"]) {
  await db.workflow.create({ data: { id, name: `流程${id}`, ownerId: "owner", enabled: true, members: { create: members.map((userId) => ({ userId, role: "EDITOR" })) } } });
  if (d) await publish(id, d);
}
async function publish(id: string, d: { nodes: RawNode[] }) {
  const v = await version(id, d);
  await db.workflow.update({ where: { id }, data: { publishedVersionId: v.id } });
  return v.id;
}
async function launch(workflowId: string, extra: { triggerKind?: string; mode?: "LIVE" | "TRIAL"; chainDepth?: number; runAs?: string } = {}) {
  const { publishedVersionId } = await db.workflow.findUniqueOrThrow({ where: { id: workflowId } });
  const v = await db.workflowVersion.findUniqueOrThrow({ where: { id: publishedVersionId! } });
  const { triggerKind = "MANUAL", mode = "LIVE", chainDepth = 0, runAs = "worker" } = extra;
  return (await createWorkflowRun(db, { workflowId, versionId: mode === "TRIAL" ? null : v.id, definitionJson: v.definitionJson, mode, triggerKind, chainDepth, runAsUserId: runAs, startedById: triggerKind === "MANUAL" ? runAs : null, input: { topic: "父" } })).id;
}
let clock = 0;
/** 每次轮询前进 1 秒；返回各次的结果 */
async function ticks(n: number) {
  for (let i = 0; i < n; i++) await runWorkflowTick(db, new Date(NOW.getTime() + ++clock * 2_000), { adapters });
}
const run = (id: string) => db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
const childOf = (parentRunId: string) => db.workflowRun.findFirstOrThrow({ where: { parentRunId }, orderBy: { createdAt: "desc" }, include: { nodeRuns: true } });
const nodeOf = async (runId: string, nodeId: string) => (await run(runId)).nodeRuns.filter((n) => n.nodeId === nodeId).sort((a, b) => a.attempt - b.attempt).at(-1)!;
const failureOf = async (runId: string, nodeId = "s") => parseNodeError((await nodeOf(runId, nodeId)).error);

before(async () => {
  for (const id of USERS) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(PERMS), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
});
beforeEach(async () => {
  handlers = {};
  identities = [];
  await db.workflow.deleteMany();
  await db.notification.deleteMany();
  await db.approvalTask.deleteMany();
});

// ───────────── 防环 ─────────────

describe("防环", () => {
  const cyclic = /循环/;
  it("直接自调用、A→B→A、A→B→C→A 都拒绝；没有回路的放行", async () => {
    await flow("a");
    await assert.rejects(assertNoSubflowCycle(db, "a", "a"), /自己/);
    await flow("b", line(subflow("s", "a")));
    await assert.rejects(assertNoSubflowCycle(db, "a", "b"), cyclic);
    await flow("c", line(subflow("s", "b")));
    await assert.rejects(assertNoSubflowCycle(db, "a", "c"), cyclic);
    await assertNoSubflowCycle(db, "c", "b");
    await flow("d", line(set("x")));
    await assertNoSubflowCycle(db, "a", "d");
  });

  it("只看生效与审批中的版本：别人的草稿和历史版本不影响", async () => {
    await flow("a");
    await flow("b", line(subflow("s", "a")));
    await publish("b", line(set("x")));
    await db.workflow.update({ where: { id: "b" }, data: { draftJson: JSON.stringify(line(subflow("s", "a"))) } });
    await assertNoSubflowCycle(db, "a", "b");
    await version("b", line(subflow("s", "a")), "PENDING");
    await assert.rejects(assertNoSubflowCycle(db, "a", "b"), cyclic);
    await assertNoSubflowCycle(db, "a", "b", { scope: "published" });
  });

  it("锁定的旧版本仍在用，也要沿着它查", async () => {
    await flow("a");
    await flow("c", line(set("x")));
    const old = await flow("b", line(subflow("s", "c"))).then(() => db.workflow.findUniqueOrThrow({ where: { id: "b" } }));
    await flow("p", line(subflow("s", "b")));
    await publish("b", line(set("x")));
    assert.ok(old.publishedVersionId);
    await assert.rejects(assertNoSubflowCycle(db, "c", "p"), cyclic);
  });

  it("嵌套超过 3 层：送审时就拒绝", async () => {
    await flow("f4", line(set("x")));
    for (const n of [3, 2, 1]) await flow(`f${n}`, line(subflow("s", `f${n + 1}`)));
    await flow("f0");
    await assertNoSubflowCycle(db, "f0", "f2");
    await assert.rejects(assertNoSubflowCycle(db, "f0", "f1"), /最多嵌套 3 层/);
  });

  it("两个流程同时送审互相引用：后提交的被拒绝", async () => {
    await flow("a");
    await flow("b");
    // 与 publish.ts 的 submit 相同：先写拿锁，再检查，再建审批中的版本
    const submit = (id: string, target: string) =>
      db.$transaction(async (tx) => {
        await tx.workflow.update({ where: { id }, data: { updatedAt: new Date() } });
        const d = line(subflow("s", target));
        await assertSubflowsAllowed(tx, id, d);
        await tx.workflowVersion.create({ data: { workflowId: id, version: 1, status: "PENDING", definitionJson: JSON.stringify(d), contentHash: definitionHash(d), runAsUserId: "owner", submittedById: "owner" } });
      });
    const results = await Promise.allSettled([submit("a", "b"), submit("b", "a")]);
    assert.deepEqual(results.map((r) => r.status).sort(), ["fulfilled", "rejected"]);
    assert.match(String((results.find((r) => r.status === "rejected") as PromiseRejectedResult).reason), cyclic);
    assert.equal(await db.workflowVersion.count({ where: { status: "PENDING" } }), 1);
  });

  it("两个互相引用的版本都已在审批中：先通过的生效，后通过的被拦下", async () => {
    await flow("a");
    await flow("b");
    const pending = [await version("a", line(subflow("s", "b")), "PENDING"), await version("b", line(subflow("s", "a")), "PENDING")];
    const flowRow = await db.approvalFlow.upsert({ where: { key: "t403" }, update: {}, create: { key: "t403", name: "t", formSchema: "[]", steps: "[]" } });
    const pass = async (v: { id: string }, n: number) => {
      const inst: ApprovalInstance = await db.approvalInstance.create({ data: { no: `T403-${n}`, flowId: flowRow.id, title: "t", applicantId: "owner", formData: "{}", bizType: "workflow_version", bizId: v.id } });
      await db.approvalTask.create({ data: { instanceId: inst.id, step: 0, stepName: "审批", approverId: "worker", status: "APPROVED" } });
      await db.$transaction((tx) => onWorkflowVersionApproved(tx, inst, "worker"));
    };
    await pass(pending[0], 1);
    await assert.rejects(pass(pending[1], 2), cyclic);
    assert.deepEqual((await db.workflow.findMany({ orderBy: { id: "asc" } })).map((w) => w.publishedVersionId), [pending[0].id, null]);
    assert.equal((await db.workflowVersion.findUniqueOrThrow({ where: { id: pending[1].id } })).status, "PENDING");
  });
});

// ───────────── 运行 ─────────────

describe("运行", () => {
  it("父子跑通：等待时让出名额，以父流程的身份运行，结果传回", async () => {
    await flow("ch", line(ai("inner")));
    await flow("pa", def([start([{ key: "topic", type: str }]), borrowed("s", "ch", 'nodes.start.topic + "→子"'), end("nodes.s.output.out")], ["start>s", "s>end"]));
    const id = await launch("pa");
    await ticks(1);
    const [parent, child] = [await run(id), await childOf(id)];
    assert.deepEqual([parent.status, parent.leaseToken, (await nodeOf(id, "s")).waitRefId], ["WAITING", null, child.id]);
    assert.deepEqual([child.status, child.runAsUserId, child.startedById, child.chainDepth, child.rootRunId, child.mode, child.versionId], ["QUEUED", "worker", "worker", 1, id, "LIVE", (await db.workflow.findUniqueOrThrow({ where: { id: "ch" } })).publishedVersionId]);
    assert.equal(child.parentNodeRunId, (await nodeOf(id, "s")).id);
    await ticks(2);
    // 发布子流程的是 owner；手动运行的父流程有人在场，子流程也按有人在场处理
    assert.deepEqual(identities, ["inner:worker:LIVE:MANUAL"]);
    assert.equal((await run(id)).status, "SUCCEEDED");
    assert.deepEqual(JSON.parse((await nodeOf(id, "s")).outputJson!), { status: "succeeded", runId: child.id, output: { out: "父→子" } });
    assert.deepEqual(JSON.parse((await nodeOf(id, "end")).outputJson!), { out: "父→子" });
  });

  it("全局只剩 1 个名额时父子仍能完成", async () => {
    await flow("ch", line(ai("inner")));
    await flow("pa", line(borrowed("s", "ch")));
    for (let i = 1; i < MAX_CONCURRENT_RUNS; i++) {
      await flow(`busy${i}`);
      await db.workflowRun.create({ data: { workflowId: `busy${i}`, definitionJson: "{}", mode: "LIVE", triggerKind: "MANUAL", runAsUserId: "owner", status: "RUNNING", leaseToken: "x", lockedUntil: new Date("2030-01-01T00:00:00Z") } });
    }
    const id = await launch("pa");
    await ticks(3);
    assert.equal((await run(id)).status, "SUCCEEDED");
  });

  it("自动触发的父流程：子流程同样按无人值守运行，失败只由父流程通知，不停用子流程", async () => {
    await flow("ch", line(ai("inner")));
    await flow("pa", line(borrowed("s", "ch")));
    handlers.inner = () => {
      throw new NodeError("permission_denied");
    };
    for (let i = 0; i < 3; i++) {
      await launch("pa", { triggerKind: "SCHEDULE" });
      await ticks(3);
    }
    assert.ok(identities.every((i) => i === "inner:worker:LIVE:SUBFLOW"));
    const enabled = Object.fromEntries((await db.workflow.findMany()).map((w) => [w.id, w.enabled]));
    assert.deepEqual(enabled, { ch: true, pa: false }, "连续 3 次缺权限，停用的是有触发的父流程");
    assert.ok((await db.notification.findMany()).every((n) => !n.title.includes("流程ch")));
  });

  it("父流程的身份无权运行子流程：节点失败，不借用子流程发布人的权限", async () => {
    await flow("ch", line(ai("inner")), []);
    await flow("pa", line(borrowed("s", "ch")));
    const id = await launch("pa");
    await ticks(1);
    assert.deepEqual([(await run(id)).status, (await failureOf(id))?.code], ["FAILED", "permission_denied"]);
    assert.deepEqual([await db.workflowRun.count({ where: { parentRunId: id } }), identities], [0, []]);
  });

  it("运行锁定的版本，不跟随子流程之后的发布；版本不可用、子流程停用或没有锁定时失败", async () => {
    await flow("ch", line(ai("v1")));
    await flow("pa", line(borrowed("s", "ch")));
    await publish("ch", line(ai("v2")));
    const first = await launch("pa");
    await ticks(3);
    assert.deepEqual([(await run(first)).status, identities.map((i) => i.split(":")[0])], ["SUCCEEDED", ["v1"]]);

    await db.workflow.update({ where: { id: "ch" }, data: { enabled: false } });
    const disabled = await launch("pa");
    await ticks(1);
    assert.match((await failureOf(disabled))!.message, /停用/);
    await db.workflow.update({ where: { id: "ch" }, data: { enabled: true } });

    await db.workflowVersion.updateMany({ where: { workflowId: "ch", version: 1 }, data: { contentHash: "x" } });
    const tampered = await launch("pa");
    await ticks(1);
    assert.match((await failureOf(tampered))!.message, /不一致/);

    await db.workflowVersion.updateMany({ where: { workflowId: "pa" }, data: { dependenciesJson: "[]" } });
    const unlocked = await launch("pa");
    await ticks(1);
    assert.match((await failureOf(unlocked))!.message, /锁定/);
  });

  it("试运行：用子流程已发布的版本，同样是试运行", async () => {
    await flow("ch", line(ai("inner")));
    await flow("pa", line(borrowed("s", "ch")));
    const id = await launch("pa", { mode: "TRIAL" });
    await ticks(3);
    assert.deepEqual([(await run(id)).status, identities], ["SUCCEEDED", ["inner:worker:TRIAL:MANUAL"]]);
  });

  it("嵌套第 3 层能跑，第 4 层拦下；失败逐层传回", async () => {
    await flow("f3", line(ai("deep")));
    for (const n of [2, 1, 0]) await flow(`f${n}`, line(borrowed("s", `f${n + 1}`)));
    const ok = await launch("f0");
    await ticks(8);
    assert.deepEqual([(await run(ok)).status, identities.length], ["SUCCEEDED", 1]);
    const deep = await launch("f0", { chainDepth: 1 });
    await ticks(8);
    assert.equal((await run(deep)).status, "FAILED");
    assert.equal(identities.length, 1, "第 4 层没有运行");
    const last = await db.workflowRun.findFirstOrThrow({ where: { workflowId: "f2" }, orderBy: { createdAt: "desc" } });
    assert.match((await failureOf(last.id))!.message, /最多嵌套 3 层/);
  });

  it("运行时再查一次循环", async () => {
    await flow("pa");
    await flow("ch", line(subflow("s", "pa")));
    await publish("pa", line(borrowed("s", "ch")));
    const id = await launch("pa");
    await ticks(1);
    assert.match((await failureOf(id))!.message, /循环/);
    assert.equal(await db.workflowRun.count({ where: { workflowId: "ch" } }), 0);
  });

  it("同一次节点执行重复调用只有一个子运行；建立子运行与转入等待是同一个事务", async () => {
    await flow("ch", line(ai("inner")));
    await flow("pa", line(borrowed("s", "ch")));
    const id = await launch("pa");
    await ticks(1);
    const row = await nodeOf(id, "s");
    const child = await childOf(id);
    // 执行器写完「等待」就中断：由另一个执行器接手
    await db.workflowRun.update({ where: { id }, data: { status: "RUNNING", leaseToken: "dead", lockedUntil: new Date(NOW.getTime() - 1) } });
    await ticks(4);
    assert.deepEqual([(await run(id)).status, await db.workflowRun.count({ where: { parentRunId: id } }), (await nodeOf(id, "s")).id], ["SUCCEEDED", 1, row.id]);
    await assert.rejects(db.workflowRun.create({ data: { workflowId: "ch", definitionJson: "{}", mode: "LIVE", triggerKind: "MANUAL", runAsUserId: "worker", parentNodeRunId: row.id } }), (e: { code?: string }) => e.code === "P2002");
    assert.equal(child.parentNodeRunId, row.id);
  });

  it("执行器在建立子运行之前中断：重做一次，仍只有一个子运行", async () => {
    await flow("ch", line(ai("inner")));
    await flow("pa", line(borrowed("s", "ch")));
    const id = await launch("pa");
    const first = (await run(id)).nodeRuns[0];
    await db.workflowNodeRun.update({ where: { id: first.id }, data: { status: "SUCCEEDED", outputJson: '{"topic":"父"}', startedAt: NOW, finishedAt: NOW } });
    await db.workflowNodeRun.create({ data: { runId: id, nodeId: "s", status: "RUNNING", inputJson: '{"topic":"hi"}', startedAt: NOW } });
    await db.workflowRun.update({ where: { id }, data: { status: "RUNNING", leaseToken: "dead", lockedUntil: new Date(NOW.getTime() - 1) } });
    await ticks(3);
    assert.deepEqual([(await run(id)).status, await db.workflowRun.count({ where: { parentRunId: id } })], ["SUCCEEDED", 1]);
  });
});

// ───────────── 状态传导 ─────────────

describe("状态传导", () => {
  it("取消父流程，各层未结束的子流程一起取消", async () => {
    await flow("gc", line(approve("wait")));
    await flow("ch", line(borrowed("s", "gc")));
    await flow("pa", line(borrowed("s", "ch")));
    handlers.wait = hang;
    const id = await launch("pa");
    await ticks(3);
    const child = await childOf(id);
    const grand = await childOf(child.id);
    assert.deepEqual([child.status, grand.status, grand.rootRunId], ["WAITING", "WAITING", id]);
    await cancelWorkflowRun(db, "worker", id, NOW);
    for (const r of [id, child.id, grand.id]) {
      const { status, nodeRuns } = await run(r);
      assert.equal(status, "CANCELLED");
      assert.ok(nodeRuns.every((n) => !["PENDING", "RUNNING", "WAITING"].includes(n.status)));
    }
  });

  it("父流程因别的分支失败而结束：等待中的子流程也取消", async () => {
    await flow("ch", line(approve("wait")));
    await flow("pa", def([start([]), borrowed("s", "ch"), ai("slow"), end()], ["start>s", "start>slow", "s>end", "slow>end"]));
    handlers.wait = hang;
    let fails = false;
    handlers.slow = () => {
      if (fails) throw new Error("坏了");
      fails = true;
      return { status: "waiting", kind: "test", refId: null, resumeAt: NOW };
    };
    (fakeAi as { resume?: unknown }).resume = async () => {
      throw new Error("坏了");
    };
    const id = await launch("pa");
    await ticks(3);
    assert.deepEqual([(await run(id)).status, (await childOf(id)).status], ["FAILED", "CANCELLED"]);
    delete (fakeAi as { resume?: unknown }).resume;
  });

  it("单独取消子流程：父节点失败", async () => {
    await flow("ch", line(approve("wait")));
    await flow("pa", line(borrowed("s", "ch")));
    handlers.wait = hang;
    const id = await launch("pa");
    await ticks(2);
    await cancelWorkflowRun(db, "worker", (await childOf(id)).id, new Date(NOW.getTime() + clock * 2_000));
    await ticks(1);
    assert.equal((await run(id)).status, "FAILED");
    assert.match((await failureOf(id))!.message, /取消/);
  });

  it("子流程失败，父节点失败并说明类别；结果不明原样传出，要人核对后才能继续", async () => {
    await flow("ch", line(ai("inner")));
    await flow("pa", line(borrowed("s", "ch")));
    handlers.inner = () => {
      throw new Error("内部明细");
    };
    const failed = await launch("pa");
    await ticks(3);
    const error = (await failureOf(failed))!;
    assert.deepEqual([(await run(failed)).status, error.code], ["FAILED", "node_failed"]);
    assert.match(error.message, /流程ch.*节点执行失败/);
    assert.ok(!error.message.includes("内部明细"));
    handlers.inner = () => {
      throw new NodeError("outcome_unknown");
    };
    const unknown = await launch("pa");
    await ticks(3);
    assert.equal((await failureOf(unknown))?.code, "outcome_unknown");
    await assert.rejects(rerunWorkflow(db, "worker", unknown, "from_failed"), /结果不明/);
  });

  it("子流程未通过，走父节点的「未通过」出口；没有接出口时父流程也未通过", async () => {
    await flow("ch", line(approve("ask")));
    await flow("pa", def([start([]), borrowed("s", "ch"), ai("yes"), ai("no"), end()], ["start>s", "s>yes", "s:rejected>no", "yes>end", "no>end"]));
    const id = await launch("pa");
    await ticks(3);
    assert.deepEqual([(await childOf(id)).status, (await run(id)).status, identities.map((i) => i.split(":")[0])], ["REJECTED", "SUCCEEDED", ["no"]]);
    await flow("pb", line(borrowed("s", "ch")));
    const bare = await launch("pb");
    await ticks(3);
    assert.equal((await run(bare)).status, "REJECTED");
  });

  it("取消后断点重跑：重新建立子运行，不去等已取消的那次", async () => {
    await flow("ch", line(approve("wait")));
    await flow("pa", line(borrowed("s", "ch")));
    handlers.wait = hang;
    const id = await launch("pa");
    await ticks(2);
    await cancelWorkflowRun(db, "worker", id, NOW);
    handlers.wait = () => done({ status: "approved" });
    const again = await rerunWorkflow(db, "worker", id, "from_failed", new Date(NOW.getTime() + clock * 2_000));
    await ticks(3);
    assert.equal((await run(again.id)).status, "SUCCEEDED");
    assert.notEqual((await childOf(again.id)).id, (await childOf(id)).id);
  });
});

// ───────────── 用量 ─────────────

describe("用量计入最外层", () => {
  it("节点执行与 AI 调用都计入最外层，子运行另记自己的", async () => {
    await flow("gc", line(ai("g")));
    await flow("ch", line(ai("c"), borrowed("s", "gc")));
    await flow("pa", line(ai("p"), borrowed("s", "ch")));
    for (const key of ["g", "c", "p"]) handlers[key] = async (x) => (await x.countAiCall(), done({ text: key }));
    const id = await launch("pa");
    await ticks(5);
    const child = await childOf(id);
    const grand = await childOf(child.id);
    const root = await run(id);
    assert.deepEqual([root.status, root.aiCallCount, child.id && (await run(child.id)).aiCallCount, (await run(grand.id)).aiCallCount], ["SUCCEEDED", 3, 1, 1]);
    assert.deepEqual([root.nodeExecCount, (await run(child.id)).nodeExecCount, (await run(grand.id)).nodeExecCount], [4 + 4 + 3, 4, 3]);
  });

  it("拆成子流程不能绕过上限", async () => {
    await flow("ch", line(ai("c")));
    await flow("pa", line(borrowed("s", "ch")));
    handlers.c = async (x) => (await x.countAiCall(), done({ text: "" }));
    const calls = await launch("pa");
    await db.workflowRun.update({ where: { id: calls }, data: { aiCallCount: MAX_AI_CALLS } });
    await ticks(3);
    assert.deepEqual([(await run(calls)).aiCallCount, (await childOf(calls)).aiCallCount, (await failureOf(calls))?.code], [MAX_AI_CALLS, 0, "ai_call_limit"]);
    const nodes = await launch("pa");
    await db.workflowRun.update({ where: { id: nodes }, data: { nodeExecCount: MAX_NODE_EXECUTIONS - 2 } });
    await ticks(3);
    assert.deepEqual([(await childOf(nodes)).error, (await run(nodes)).error], ["node_execution_limit", "node_execution_limit"]);
  });
});

// ───────────── 引用保护与锁定 ─────────────

describe("引用保护", () => {
  it("被生效或审批中的版本引用时不能停用、归档；解除引用后可以", async () => {
    await flow("ch", line(set("x")));
    await flow("pa", line(subflow("s", "ch")));
    await db.workflow.update({ where: { id: "pa" }, data: { name: "机密流程" } });
    assert.deepEqual((await findSubflowReferencers(db, "ch")).map((r) => [r.id, r.places]), [["pa", ["published"]]]);
    for (const change of [() => setWorkflowEnabled(db, "owner", "ch", false), () => setWorkflowArchived(db, "owner", "ch", true)])
      await assert.rejects(change, (e: Error) => /1 个流程/.test(e.message) && !e.message.includes("机密流程"));
    const { enabled, archivedAt } = await db.workflow.findUniqueOrThrow({ where: { id: "ch" } });
    assert.deepEqual([enabled, archivedAt], [true, null]);

    await publish("pa", line(set("x")));
    const pending = await version("pa", line(subflow("s", "ch")), "PENDING");
    assert.deepEqual((await findSubflowReferencers(db, "ch"))[0].places, ["pending"]);
    await db.workflowVersion.update({ where: { id: pending.id }, data: { status: "REJECTED" } });
    assert.deepEqual(await findSubflowReferencers(db, "ch"), []);
    await setWorkflowEnabled(db, "owner", "ch", false);
    await setWorkflowArchived(db, "owner", "ch", true);
  });

  it("草稿与已归档的流程不算；锁定的旧版本与没结束的运行算", async () => {
    await flow("ch", line(set("x")));
    await flow("mid", line(subflow("s", "ch")));
    await flow("pa", line(subflow("s", "mid")));
    await publish("mid", line(set("x")));
    assert.deepEqual((await findSubflowReferencers(db, "ch")).map((r) => [r.id, r.places]), [["mid", ["locked"]]]);
    const { publishedVersionId: versionId } = await db.workflow.findUniqueOrThrow({ where: { id: "pa" } });
    await db.workflowRun.create({ data: { workflowId: "pa", versionId, definitionJson: JSON.stringify(line(subflow("s", "mid"))), mode: "LIVE", triggerKind: "MANUAL", runAsUserId: "owner", status: "WAITING" } });
    await publish("pa", line(set("x")));
    assert.deepEqual((await findSubflowReferencers(db, "mid")).map((r) => [r.id, r.places]), [["pa", ["run"]]]);
    await db.workflowRun.updateMany({ data: { status: "SUCCEEDED" } });
    await db.workflow.update({ where: { id: "pa" }, data: { draftJson: JSON.stringify(line(subflow("s", "ch"))) } });
    assert.deepEqual(await findSubflowReferencers(db, "ch"), []);
    await publish("pa", line(subflow("s", "ch")));
    await db.workflow.update({ where: { id: "pa" }, data: { archivedAt: NOW } });
    assert.deepEqual(await findSubflowReferencers(db, "ch"), []);
  });

  it("子流程自己的触发因身份失效停用时，被引用的流程保持启用", async () => {
    await flow("ch", line(set("x")));
    await flow("pa", line(subflow("s", "ch")));
    for (const workflowId of ["ch", "pa"]) await db.workflowTrigger.create({ data: { workflowId, kind: "EVENT", createdById: "owner" } });
    for (const workflowId of ["ch", "pa"]) await db.$transaction((tx) => DEFAULT_HOOKS.disableTriggers(tx, { workflowId, reason: "account_inactive" }));
    assert.deepEqual((await db.workflow.findMany({ orderBy: { id: "asc" } })).map((w) => w.enabled), [true, false]);
    assert.equal(await db.workflowTrigger.count({ where: { enabled: true } }), 0);
  });
});

describe("送审时锁定版本", () => {
  const lock = (over: Partial<Parameters<typeof lockSubflowVersion>[1]> = {}) => lockSubflowVersion(db, { workflowId: "pa", userId: "worker", targetId: "ch", args: ["topic"], ...over });
  it("锁定当前生效的版本；回滚沿用来源版本锁定的", async () => {
    await flow("pa");
    await flow("ch", line(set("x")));
    const first = (await db.workflow.findUniqueOrThrow({ where: { id: "ch" } })).publishedVersionId!;
    const locked = { dependency: { kind: "subflow", id: "ch", name: "流程ch", versionId: first, version: 1 } };
    assert.deepEqual(await lock(), locked);
    const second = await publish("ch", line(set("y")));
    assert.deepEqual(await lock({ from: first }), locked);
    assert.deepEqual(await lock(), { dependency: { ...locked.dependency, versionId: second, version: 2 } });
  });
  it("无权运行、没发布、已停用、参数对不上、成环都说明原因", async () => {
    const problem = async (over: Parameters<typeof lock>[0] = {}) => ((await lock(over)) as { problem?: string }).problem ?? "";
    await flow("pa");
    await flow("ch");
    assert.match(await problem(), /没有发布/);
    await publish("ch", def([start([{ key: "topic", type: str }]), end()], ["start>end"]));
    assert.match(await problem({ userId: "outsider" }), /不存在，或你无权/);
    assert.equal(await problem({ targetId: "nope" }), await problem({ userId: "outsider" }), "不能用来探测流程是否存在");
    assert.match(await problem({ args: [] }), /topic/);
    assert.match(await problem({ args: ["topic", "other"] }), /other/);
    assert.match(await problem({ targetId: "pa" }), /自己/);
    await db.workflow.update({ where: { id: "ch" }, data: { enabled: false } });
    assert.match(await problem(), /停用/);
    await db.workflow.update({ where: { id: "ch" }, data: { enabled: true } });
    await publish("ch", line(subflow("s", "pa")));
    assert.match(await problem(), /循环/);
  });
});
