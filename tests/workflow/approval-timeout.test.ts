// 工单 113：审批节点超时，以及试运行模拟通过 / 驳回 / 超时
import "./setup-db";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";
import { actOnApproval, withdrawApproval } from "@/lib/services/approval";
import { MAX_APPROVAL_TIMEOUT_HOURS } from "@/lib/workflow/core/limits";
import { parseDefinition } from "@/lib/workflow/core/schema";
import type { WorkflowNode } from "@/lib/workflow/core/types";
import { outletsOf } from "@/lib/workflow/editor/node-catalog";
import { updateNode } from "@/lib/workflow/editor/operations";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { NODE_ADAPTERS } from "@/lib/workflow/server/nodes";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { cancelWorkflowRun, runWorkflowTick } from "@/lib/workflow/server/runner";
import { getWorkflowRun, startTrialRun } from "@/lib/workflow/server/runs";
import { brief, def, end, raw, set, start } from "./core/helpers";

const HOUR = 3_600_000;
const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "oa:view"];

before(async () => {
  for (const id of ["editor", "boss"]) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(PERMS), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
  for (const key of ["workflow", "oa"]) await db.appSetting.upsert({ where: { key }, create: { key, enabled: true }, update: { enabled: true } });
  await db.approvalFlow.create({ data: { key: "expense", name: "报销", formSchema: JSON.stringify([{ name: "reason", label: "事由", type: "text", required: true }]), steps: JSON.stringify([{ name: "主管", approverType: "user", approverId: "boss" }]) } });
});
beforeEach(async () => {
  await db.workflow.deleteMany();
  await db.approvalTask.deleteMany();
  await db.approvalInstance.deleteMany();
  await db.notification.deleteMany();
  await db.auditLog.deleteMany();
});

const approval = (config: object = {}) => raw("w", "approval", { flowKey: "expense", title: "报销", args: [{ key: "reason", value: '"差旅"' }], ...config });
/** 通过走 ok，未通过走 no，超时走 late */
const flow = (config: object = {}, exits: ("rejected" | "timeout")[] = ["rejected"]) => {
  const ids = { rejected: "no", timeout: "late" };
  return def([start([]), approval(config), set("ok"), ...exits.map((e) => set(ids[e])), end()], ["start>w", "w>ok", "ok>end", ...exits.flatMap((e) => [`w:${e}>${ids[e]}`, `${ids[e]}>end`])]);
};
type Definition = ReturnType<typeof flow>;
const TIMED = { timeoutHours: 2, onTimeout: "timeout" };

const tick = (hours = 0) => runWorkflowTick(db, new Date(Date.now() + hours * HOUR));
async function inspect(id: string) {
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
  const w = row.nodeRuns.find((n) => n.nodeId === "w")!;
  return { status: row.status, w, output: JSON.parse(w.outputJson ?? "null"), error: parseNodeError(w.error), at: Object.fromEntries(row.nodeRuns.map((n) => [n.nodeId, n.status])) };
}
async function live(definition: Definition) {
  const wf = await db.workflow.create({ data: { name: "流程", ownerId: "editor", enabled: true, draftJson: JSON.stringify(definition) } });
  const v = await db.workflowVersion.create({ data: { workflowId: wf.id, version: 1, status: "APPROVED", definitionJson: JSON.stringify(definition), contentHash: definitionHash(definition), runAsUserId: "editor", submittedById: "editor" } });
  const { id } = await createWorkflowRun(db, { workflowId: wf.id, versionId: v.id, definitionJson: JSON.stringify(definition), mode: "LIVE", triggerKind: "SCHEDULE", runAsUserId: "editor", startedById: null, input: {} });
  await tick();
  assert.equal((await inspect(id)).status, "WAITING");
  return id;
}
const instance = () => db.approvalInstance.findFirstOrThrow({ include: { tasks: true } });
async function decide(action: "APPROVE" | "REJECT" = "APPROVE") {
  const { tasks } = await instance();
  const { flush } = await withRealtimeBuffer(() => db.$transaction((tx) => actOnApproval(tx, { taskId: tasks[0].id, userId: "boss", action, comment: "看过了" })));
  await flush();
}
const withdrawals = () => db.auditLog.findMany({ where: { entityType: "approval", action: "withdraw" } });

describe("定义", () => {
  it("超时为 1 小时到 30 天的整数，并要选定怎么处理", () => {
    const check = (config: object) => brief(flow(config), { mode: "publish" });
    for (const timeoutHours of [1, 24, MAX_APPROVAL_TIMEOUT_HOURS]) assert.deepEqual(check({ timeoutHours, onTimeout: "reject" }), []);
    assert.equal(MAX_APPROVAL_TIMEOUT_HOURS, 720);
    assert.deepEqual(check({ timeoutHours: 721, onTimeout: "reject" }), ["w|config.timeoutHours|out_of_range"]);
    for (const timeoutHours of [0, -1, 1.5, "2"]) assert.equal(parseDefinition(flow({ timeoutHours, onTimeout: "reject" })).ok, false, String(timeoutHours));
    assert.equal(parseDefinition(flow({ timeoutHours: 1, onTimeout: "skip" })).ok, false);
    assert.deepEqual(check({ timeoutHours: 2 }), ["w|config.onTimeout|required"]);
    assert.deepEqual(check({ onTimeout: "fail" }), ["w|config.timeoutHours|required"]);
  });
  it("没设超时的旧节点解析后内容与哈希都不变", () => {
    const old = flow();
    const parsed = parseDefinition(old);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.definition, old);
    assert.equal(definitionHash(parsed.definition), definitionHash(old));
  });
  it("只有选了走「超时」出口才有这个出口；改成别的处理方式时去掉它的连线", () => {
    assert.deepEqual(brief(flow(TIMED, ["rejected", "timeout"]), { mode: "publish" }), []);
    for (const config of [{}, { timeoutHours: 2, onTimeout: "reject" }]) assert.deepEqual(brief(flow(config, ["timeout"])).map((x) => x.split("|")[2]), ["invalid_edge"]);
    const parsed = parseDefinition(flow(TIMED, ["rejected", "timeout"]));
    assert.ok(parsed.ok);
    const w = parsed.definition.nodes.find((n) => n.id === "w") as Extract<WorkflowNode, { type: "approval" }>;
    assert.deepEqual(outletsOf(w).map((o) => [o.id, o.label]), [[null, "通过"], ["rejected", "未通过"], ["timeout", "超时"]]);
    const next = updateNode(parsed.definition, { ...w, config: { ...w.config, onTimeout: "reject" } });
    assert.deepEqual(next.edges.filter((e) => e.source === "w").map((e) => e.sourceHandle ?? null), [null, "rejected"]);
  });
});

describe("到期", () => {
  it("走「超时」出口；审批单标为已撤回，审批人不能再操作", async () => {
    const id = await live(flow(TIMED, ["rejected", "timeout"]));
    await tick(1.9);
    assert.deepEqual([(await inspect(id)).status, (await instance()).status], ["WAITING", "PENDING"]);
    await tick(2.01);
    const r = await inspect(id);
    assert.deepEqual([r.status, r.output.status, r.at.ok, r.at.no, r.at.late], ["SUCCEEDED", "timeout", "SKIPPED", "SKIPPED", "SUCCEEDED"]);
    const inst = await instance();
    assert.deepEqual([inst.status, inst.tasks.map((t) => t.status)], ["WITHDRAWN", ["SKIPPED"]]);
    await assert.rejects(decide(), /已处理|已结束/);
    const [log] = await withdrawals();
    assert.match(log.detail ?? "", /2 小时/);
  });
  it("没接「超时」出口：不会走到「未通过」，运行以未通过结束", async () => {
    const id = await live(flow(TIMED));
    await tick(3);
    const r = await inspect(id);
    assert.deepEqual([r.status, r.at.ok, r.at.no], ["REJECTED", "SKIPPED", "SKIPPED"]);
    assert.equal((await getWorkflowRun(db, "editor", id)).content?.nodes.find((n) => n.nodeId === "w")?.status, "REJECTED");
  });
  it("按驳回处理：走「未通过」出口，状态与真的驳回相同", async () => {
    const id = await live(flow({ timeoutHours: 1, onTimeout: "reject" }));
    await tick(1.5);
    const r = await inspect(id);
    assert.deepEqual([r.status, r.output.status, r.at.ok, r.at.no], ["SUCCEEDED", "rejected", "SKIPPED", "SUCCEEDED"]);
    assert.match(r.output.comment, /1 小时/);
    assert.equal((await instance()).status, "WITHDRAWN");
  });
  it("按失败处理：节点失败，运行停下，审批单同样撤回", async () => {
    const id = await live(flow({ timeoutHours: 1, onTimeout: "fail" }));
    await tick(1.5);
    const r = await inspect(id);
    assert.deepEqual([r.status, r.error?.code, r.at.ok, r.at.no], ["FAILED", "node_failed", undefined, undefined]);
    assert.match(r.error!.message, /1 小时/);
    assert.equal((await instance()).status, "WITHDRAWN");
  });
  it("到期前的结果照旧：通过、驳回、本人撤回", async () => {
    for (const [act, exit] of [[() => decide(), "ok"], [() => decide("REJECT"), "no"], [async () => void (await db.$transaction(async (tx) => withdrawApproval(tx, { instanceId: (await instance()).id, userId: "editor" }))), "no"]] as const) {
      await db.approvalTask.deleteMany();
      await db.approvalInstance.deleteMany();
      const id = await live(flow(TIMED, ["rejected", "timeout"]));
      await act();
      await tick(5);
      const r = await inspect(id);
      assert.deepEqual([r.status, r.at[exit], r.at.late], ["SUCCEEDED", "SUCCEEDED", "SKIPPED"], exit);
    }
  });
  it("没设超时的一直等", async () => {
    const id = await live(flow());
    for (const hours of [24, 24 * 31, 24 * 400]) await tick(hours);
    assert.deepEqual([(await inspect(id)).status, (await instance()).status], ["WAITING", "PENDING"]);
    await decide();
    await tick(24 * 401);
    assert.equal((await inspect(id)).status, "SUCCEEDED");
  });
});

describe("并发与恢复", () => {
  it("到期与批准同时发生：只有一个生效，另一方得到明确的结果", async () => {
    for (let i = 0; i < 12; i++) {
      await db.approvalTask.deleteMany();
      await db.approvalInstance.deleteMany();
      const id = await live(flow(TIMED, ["rejected", "timeout"]));
      const act = () => decide().then(() => true, (e: Error) => (assert.match(e.message, /已处理|已结束/), false));
      // 轮流让一方先开始
      const early = i % 2 ? act() : null;
      const expiry = tick(3);
      const approved = await (early ?? act());
      await expiry;
      await tick(4);
      const r = await inspect(id);
      const inst = await instance();
      assert.deepEqual([inst.status, r.output.status, r.at.ok, r.at.late], approved ? ["APPROVED", "approved", "SUCCEEDED", "SKIPPED"] : ["WITHDRAWN", "timeout", "SKIPPED", "SUCCEEDED"]);
    }
  });
  it("判断到期后、撤回之前被批准：按批准继续，不覆盖审批结果", async () => {
    const id = await live(flow(TIMED, ["rejected", "timeout"]));
    const stale = await db.approvalInstance.findFirstOrThrow();
    await decide();
    const { w } = await inspect(id);
    let reads = 0;
    // 第一次读到的还是待审批
    const client = new Proxy(db, { get: (t, k) => (k === "approvalInstance" ? { findUnique: (q: never) => (reads++ ? t.approvalInstance.findUnique(q) : Promise.resolve(stale)) } : Reflect.get(t, k)) });
    const node = flow(TIMED).nodes.find((n) => n.id === "w");
    const r = await NODE_ADAPTERS.approval!.resume!({ client, node, nodeRunId: w.id, wait: { kind: w.waitKind, refId: w.waitRefId }, now: () => new Date(Date.now() + 3 * HOUR) } as never);
    assert.equal(r.status === "done" && (r.output as { status: string }).status, "approved");
    assert.deepEqual([(await instance()).status, (await inspect(id)).w.waitKind, (await withdrawals()).length], ["APPROVED", "approval", 0]);
  });
  it("到期后、处理前就批准了：以批准为准，不再撤回", async () => {
    const id = await live(flow(TIMED, ["rejected", "timeout"]));
    await decide();
    await tick(10);
    assert.deepEqual([(await inspect(id)).output.status, (await instance()).status, (await withdrawals()).length], ["approved", "APPROVED", 0]);
  });
  it("停机跨过到期时间：恢复后按超时处理一次", async () => {
    const id = await live(flow(TIMED, ["rejected", "timeout"]));
    await tick(24 * 5);
    await tick(24 * 5 + 1);
    const r = await inspect(id);
    assert.deepEqual([r.status, r.at.late, (await withdrawals()).length], ["SUCCEEDED", "SUCCEEDED", 1]);
  });
  it("撤回后、记下结果前中断：恢复后仍算超时，不当成本人撤回", async () => {
    const id = await live(flow(TIMED, ["rejected", "timeout"]));
    await tick(3);
    const { w } = await inspect(id);
    await db.workflowNodeRun.deleteMany({ where: { runId: id, nodeId: { in: ["ok", "no", "late", "end"] } } });
    await db.workflowNodeRun.update({ where: { id: w.id }, data: { status: "WAITING", outputJson: null, finishedAt: null, resumeAt: new Date() } });
    await db.workflowRun.update({ where: { id }, data: { status: "RUNNING", finishedAt: null, leaseToken: "dead", lockedUntil: new Date() } });
    await tick(4);
    const r = await inspect(id);
    assert.deepEqual([r.status, r.output.status, r.at.late, (await withdrawals()).length], ["SUCCEEDED", "timeout", "SUCCEEDED", 1]);
  });
  it("运行已取消：到期后不再处理审批单", async () => {
    const id = await live(flow(TIMED));
    await cancelWorkflowRun(db, "editor", id);
    await tick(3);
    assert.deepEqual([(await inspect(id)).status, (await withdrawals()).length], ["CANCELLED", 0]);
  });
});

describe("试运行模拟", () => {
  const trial = async (config: object, exits: ("rejected" | "timeout")[] = ["rejected", "timeout"]) => {
    const wf = await db.workflow.create({ data: { name: "流程", ownerId: "editor", draftJson: JSON.stringify(flow(config, exits)) } });
    const { id } = await startTrialRun(db, "editor", wf.id, { input: {}, baseRevision: 0, step: false });
    await tick();
    assert.deepEqual([await db.approvalInstance.count(), await db.approvalTask.count(), await db.notification.count()], [0, 0, 0]);
    return inspect(id);
  };
  it("通过、驳回、超时各走各的出口；不建审批单，不发通知", async () => {
    for (const [trialResult, status, exit] of [[undefined, "approved", "ok"], ["approved", "approved", "ok"], ["rejected", "rejected", "no"], ["timeout", "timeout", "late"]] as const) {
      const r = await trial({ ...TIMED, ...(trialResult ? { trialResult } : {}) });
      assert.deepEqual([r.status, r.output.status, r.output.simulated, Object.keys(r.at).filter((k) => ["ok", "no", "late"].includes(k) && r.at[k] === "SUCCEEDED")], ["SUCCEEDED", status, true, [exit]], String(trialResult));
    }
  });
  it("模拟超时按节点的设置处理：驳回或失败；没设超时则说明原因", async () => {
    const r = await trial({ timeoutHours: 2, onTimeout: "reject", trialResult: "timeout" }, ["rejected"]);
    assert.deepEqual([r.output.status, r.at.no], ["rejected", "SUCCEEDED"]);
    assert.match((await trial({ timeoutHours: 2, onTimeout: "fail", trialResult: "timeout" }, ["rejected"])).error!.message, /2 小时/);
    assert.match((await trial({ trialResult: "timeout" }, ["rejected"])).error!.message, /没有设置超时/);
  });
  it("正式运行不理会模拟设置", async () => {
    await live(flow({ trialResult: "approved" }));
    assert.equal((await instance()).status, "PENDING");
  });
});
