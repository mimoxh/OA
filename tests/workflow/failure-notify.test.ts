// 工单 107：无人值守运行失败时通知所有者。节点是假的，执行器、通知与身份检查都是真的
import "./setup-db";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import type { Card } from "@/lib/im/types";
import { RUN_ERROR_LABELS, type RunErrorCode } from "@/lib/workflow/run-errors";
import { NodeError, createWorkflowRun, type NodeAdapter, type NodeAdapters, type NodeResult } from "@/lib/workflow/server/engine";
import { cancelWorkflowRun, runWorkflowTick } from "@/lib/workflow/server/runner";
import { ai, def, end, start } from "./core/helpers";

const NOW = new Date("2027-01-04T02:00:00Z");
const MIN = 60_000;
const at = (ms: number) => new Date(NOW.getTime() + ms);
const PERMS = ["workflow:view", "workflow:edit", "workflow:run"];
const SECRET = "客户张三欠款 sk-secret-123";

const done = (output: unknown): NodeResult => ({ status: "done", output });
let act: () => Promise<NodeResult> | NodeResult = () => done({});
let effect: "read" | "write" = "read";
const pure = { effect: () => "read" as const, validate: () => null };
const adapters: NodeAdapters = {
  start: { ...pure, resolveInput: () => ({}), execute: async (x) => done(x.input) },
  end: { ...pure, resolveInput: () => ({}), execute: async (x) => done(x.input) },
  ai: { effect: () => effect, validate: () => null, resolveInput: () => ({ prompt: SECRET }), execute: async () => act(), dryRun: async () => act() } satisfies NodeAdapter,
};
const FLOW = JSON.stringify(def([start([]), ai("a"), end()], ["start>a", "a>end"]));

type Extra = { workflowId?: string; mode?: "LIVE" | "TRIAL"; triggerKind?: string; runAs?: string; definitionJson?: string };
async function enqueue({ workflowId = "wf1", mode = "LIVE", triggerKind = "SCHEDULE", runAs = "worker", definitionJson = FLOW }: Extra = {}) {
  return (await createWorkflowRun(db, { workflowId, versionId: null, definitionJson, mode, triggerKind, runAsUserId: runAs, startedById: triggerKind === "SCHEDULE" ? null : runAs, input: {} })).id;
}
const tick = (now = NOW) => runWorkflowTick(db, now, { adapters });
/** 让一次运行以 code 失败 */
async function fail(code: RunErrorCode = "node_failed", now = NOW, extra: Extra = {}) {
  act = () => {
    throw new NodeError(code, SECRET);
  };
  const id = await enqueue(extra);
  await tick(now);
  // 单步运行每次只走一个节点，放行到走完
  while ((await db.workflowRun.updateMany({ where: { id, status: "WAITING" }, data: { status: "QUEUED" } })).count) await tick(now);
  const run = await db.workflowRun.findUniqueOrThrow({ where: { id } });
  assert.deepEqual([run.status, run.error], ["FAILED", code]);
  return id;
}
const notices = () => db.notification.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const cards = async () => (await db.message.findMany({ where: { type: "CARD" }, orderBy: [{ createdAt: "asc" }, { seq: "asc" }] })).map((m) => JSON.parse(m.content) as Card);
const setPerms = (user: string, perms: string[]) => db.role.update({ where: { id: `role-${user}` }, data: { permissions: JSON.stringify(perms) } });

const USERS = ["owner", "worker", "manager"];
before(async () => {
  for (const id of USERS) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: "[]", permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
});
beforeEach(async () => {
  act = () => done({});
  effect = "read";
  await db.workflow.deleteMany();
  await db.notification.deleteMany();
  await db.message.deleteMany();
  for (const id of USERS) await db.user.update({ where: { id }, data: { active: true } });
  for (const id of ["owner", "worker"]) await setPerms(id, PERMS);
  await setPerms("manager", ["workflow:view", "workflow:manage"]);
  for (const id of ["wf1", "wf2"]) await db.workflow.create({ data: { id, name: `流程${id}`, ownerId: "owner", enabled: true, members: { create: { userId: "worker", role: "EDITOR" } } } });
});

describe("哪些失败会通知", () => {
  it("节点错误、超限：各发一条给所有者，只有流程名、错误类别与运行链接", async () => {
    for (const code of ["node_failed", "expression_error", "payload_too_large", "loop_limit", "ai_call_limit"] as const) {
      await db.notification.deleteMany();
      const id = await fail(code);
      const [n, ...more] = await notices();
      assert.equal(more.length, 0, code);
      assert.deepEqual([n.userId, n.type, n.title], ["owner", "system", "工作流「流程wf1」运行失败"]);
      assert.ok(n.body!.includes(RUN_ERROR_LABELS[code]) && n.body!.includes(`（${code}）`), n.body!);
      assert.ok(n.link!.endsWith(`/workflows/wf1/runs/${id}`), n.link!);
    }
  });

  it("运行超时、结果不明、流程不合法：同样通知", async () => {
    act = () => done({});
    const timedOut = await enqueue();
    await db.workflowNodeRun.create({ data: { runId: timedOut, nodeId: "a", status: "CANCELLED", startedAt: NOW, durationMs: 30 * MIN } });
    await tick();

    effect = "write";
    const unknown = await enqueue();
    await db.workflowNodeRun.updateMany({ where: { runId: unknown, nodeId: "start" }, data: { status: "SUCCEEDED", outputJson: "{}" } });
    await db.workflowNodeRun.create({ data: { runId: unknown, nodeId: "a", status: "RUNNING", startedAt: NOW, inputJson: "{}" } });
    await db.workflowRun.update({ where: { id: unknown }, data: { status: "RUNNING", lockedUntil: at(-1) } });
    await tick();

    effect = "read";
    await enqueue({ definitionJson: JSON.stringify(def([start([]), ai("a")], ["start>a"])) });
    await tick();

    const codes = (await db.workflowRun.findMany({ orderBy: { createdAt: "asc" } })).map((r) => r.error);
    assert.deepEqual(codes, ["active_time_limit", "outcome_unknown", "invalid_definition"]);
    const bodies = (await notices()).map((n) => n.body!);
    assert.equal(bodies.length, 3);
    codes.forEach((code, i) => assert.ok(bodies[i].includes(`（${code}）`), bodies[i]));
  });

  it("手动、试运行与单步运行失败，以及取消、成功：都不通知", async () => {
    for (const code of ["node_failed", "permission_denied"] as const) {
      await fail(code, NOW, { triggerKind: "MANUAL" });
      await fail(code, NOW, { triggerKind: "MANUAL", mode: "TRIAL" });
      await fail(code, NOW, { triggerKind: "STEP", mode: "TRIAL" });
    }
    act = () => done({});
    await enqueue();
    await tick();
    const cancelled = await enqueue();
    await cancelWorkflowRun(db, "owner", cancelled);
    await tick();
    assert.deepEqual(await notices(), []);
  });

  it("新的无人值守触发方式不用登记就会通知", async () => {
    await fail("node_failed", NOW, { triggerKind: "EVENT" });
    await fail("expression_error", NOW, { triggerKind: "WEBHOOK" });
    assert.equal((await notices()).length, 2);
  });

  it("通知与机器人卡片都不含节点输入与错误明细", async () => {
    await fail();
    await fail("node_failed", at(MIN));
    const sent = JSON.stringify([await notices(), await db.message.findMany(), await db.conversation.findMany()]);
    assert.doesNotMatch(sent, /张三|sk-secret/);
  });
});

describe("1 小时内合并", () => {
  it("同一流程同一类别只有一条，写明累计次数，链接指向第一次；机器人卡片同步更新", async () => {
    const first = await fail();
    assert.doesNotMatch((await notices())[0].body!, /累计/);
    await fail("node_failed", at(10 * MIN));
    await fail("node_failed", at(59 * MIN));
    const [n, ...more] = await notices();
    assert.equal(more.length, 0);
    assert.match(n.body!, /累计 3 次/);
    assert.ok(n.link!.endsWith(first));
    assert.deepEqual((await cards()).map((c) => [c.body, c.link]), [[n.body, n.link]]);
  });

  it("从第一次算起超过 1 小时后重新通知，次数重新累计", async () => {
    await fail();
    await fail("node_failed", at(59 * MIN));
    await fail("node_failed", at(61 * MIN));
    await fail("node_failed", at(62 * MIN));
    const bodies = (await notices()).map((n) => n.body!);
    assert.equal(bodies.length, 2);
    for (const b of bodies) assert.match(b, /累计 2 次/);
  });

  it("换了错误类别或换了流程另发一条；手动运行的失败不计入次数", async () => {
    await fail();
    await fail("expression_error", at(MIN));
    await fail("node_failed", at(2 * MIN), { workflowId: "wf2" });
    await fail("node_failed", at(3 * MIN), { triggerKind: "MANUAL" });
    assert.equal((await notices()).length, 3);
    await fail("node_failed", at(4 * MIN));
    const all = await notices();
    assert.equal(all.length, 3);
    assert.match(all[0].body!, /累计 2 次/);
    for (const n of all.slice(1)) assert.doesNotMatch(n.body!, /累计/);
  });
});

describe("收件人与已有通知", () => {
  it("所有者停用后改发给 workflow:manage 持有者，之前发给所有者的不算已通知", async () => {
    await fail();
    await db.user.update({ where: { id: "owner" }, data: { active: false } });
    await fail("node_failed", at(MIN));
    await fail("node_failed", at(2 * MIN));
    const all = await notices();
    assert.deepEqual(all.map((n) => n.userId), ["owner", "manager"]);
    assert.match(all[1].body!, /累计 2 次/);
  });

  it("身份失效只发原有的停用触发通知", async () => {
    act = () => done({});
    await enqueue();
    await db.user.update({ where: { id: "worker" }, data: { active: false } });
    await tick();
    assert.deepEqual((await notices()).map((n) => [n.userId, /已停用触发$/.test(n.title)]), [["owner", true]]);
  });

  it("节点缺权限：前两次合并为一条，第 3 次停用触发时只另发停用通知", async () => {
    for (let i = 0; i < 3; i++) await fail("permission_denied", at(i * MIN));
    const all = await notices();
    assert.deepEqual(all.map((n) => n.title.split("」")[1]), ["运行失败", "已停用触发"]);
    assert.match(all[0].body!, /累计 2 次/);
  });
});
