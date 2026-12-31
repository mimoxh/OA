// PRJ001-31 A4：执行器抢占 / 续租 / 恢复 / 并发上限，逐节点身份重验，状态机与运行限额
import "./setup-db";
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { once } from "node:events";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterEach, before, beforeEach, describe, it, mock } from "node:test";
import { db } from "@/lib/db";
import { MAX_AI_CALLS, MAX_NODE_EXECUTIONS } from "@/lib/workflow/core/limits";
import { evaluateExpression, parseExpression } from "@/lib/workflow/core/expression";
import { RUN_ERROR_LABELS, parseNodeError } from "@/lib/workflow/run-errors";
import { NodeError, createWorkflowRun, type NodeAdapter, type NodeAdapters, type NodeExecution, type NodeResult } from "@/lib/workflow/server/engine";
import { LEASE_MS, cancelWorkflowRun, claimWorkflowRuns, runWorkflowTick, startWorkflowRunner, type RunnerOptions } from "@/lib/workflow/server/runner";
import { wakeWaitingNodes } from "@/lib/workflow/server/wait";
import { waitUntil } from "../wait";
import { ai, cond, def, each, end, set, start, until, type RawNode } from "./core/helpers";

const NOW = new Date("2027-01-04T02:00:00Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);
const RUN_PERMS = ["workflow:view", "workflow:edit", "workflow:run"];

// ───────────── 假节点 ─────────────

type Scope = Parameters<NodeAdapter["resolveInput"]>[1];
const calc = (expr: string, scope: Scope) => evaluateExpression(parseExpression(expr), scope);
const done = (output: unknown): NodeResult => ({ status: "done", output });
type Handler = (x: NodeExecution) => Promise<NodeResult> | NodeResult;

/** 执行过的 ai 节点，按顺序；每个节点的行为由 handlers 指定 */
let executed: string[] = [];
let handlers: Record<string, Handler> = {};
let writeNodes = new Set<string>();
let needs: Record<string, readonly string[]> = {};

const pure = { effect: () => "read" as const, validate: () => null };
const adapters: NodeAdapters = {
  start: { ...pure, resolveInput: () => ({}), execute: async (x) => done(x.input) },
  end: { ...pure, resolveInput: (n, s) => Object.fromEntries(n.config.outputs.map((o) => [o.key, calc(o.value, s)])), execute: async (x) => done(x.input) },
  condition: {
    ...pure,
    resolveInput: (n, s) => ({ branch: n.config.branches.find((b) => calc(b.when, s))?.id ?? "else" }),
    execute: async (x) => done(x.input),
  },
  transform: { ...pure, resolveInput: (n, s) => Object.fromEntries(n.config.fields.map((f) => [f.key, calc(f.value, s)])), execute: async (x) => done(x.input) },
  ai: {
    effect: (n) => (writeNodes.has(n.id) ? "write" : "read"),
    requires: (n) => (needs[n.id] ?? []) as never,
    validate: (n) => (n.config.prompt === "BAD" ? "提示词不可用" : null),
    resolveInput: (n) => ({ prompt: n.config.prompt }),
    execute: async (x) => {
      executed.push(x.node.id + (x.iterationKey && `@${x.iterationKey}`));
      return (await handlers[x.node.id]?.(x)) ?? done({ text: x.node.id });
    },
    dryRun: async (x) => {
      executed.push(`dry:${x.node.id}`);
      return done({ text: "模拟" });
    },
    resume: async (x) => {
      executed.push(`resume:${x.node.id}`);
      return (await handlers[`resume:${x.node.id}`]?.(x)) ?? done({ text: "已恢复" });
    },
  },
};

// ───────────── 数据 ─────────────

const chain = (...ids: string[]) => def([start([]), ...ids.map((id) => ai(id)), end()], ["start", ...ids, "end"].slice(1).map((id, i) => `${["start", ...ids][i]}>${id}`));
let seq = 0;
type Extra = { workflowId?: string; mode?: "LIVE" | "TRIAL"; triggerKind?: string; runAs?: string; input?: unknown; versionId?: string };
async function enqueue(definition: { nodes: RawNode[] }, extra: Extra = {}) {
  const { id } = await createWorkflowRun(db, {
    workflowId: extra.workflowId ?? "wf1",
    versionId: extra.versionId ?? null,
    definitionJson: JSON.stringify(definition),
    mode: extra.mode ?? "LIVE",
    triggerKind: extra.triggerKind ?? "MANUAL",
    runAsUserId: extra.runAs ?? "worker",
    startedById: extra.triggerKind && extra.triggerKind !== "MANUAL" ? null : (extra.runAs ?? "worker"),
    input: extra.input ?? {},
  });
  await db.workflowRun.update({ where: { id }, data: { createdAt: new Date(NOW.getTime() - 60_000 + ++seq) } });
  return id;
}
const tick = (now = NOW, opts: RunnerOptions = {}) => runWorkflowTick(db, now, { adapters, ...opts });
const run = (id: string) => db.workflowRun.findUniqueOrThrow({ where: { id } });
const nodeRuns = (runId: string) => db.workflowNodeRun.findMany({ where: { runId }, orderBy: [{ startedAt: "asc" }, { attempt: "asc" }] });
const nodeRun = async (runId: string, nodeId: string, iterationKey = "") => (await nodeRuns(runId)).filter((r) => r.nodeId === nodeId && r.iterationKey === iterationKey).at(-1);
const output = async (runId: string, nodeId = "end") => JSON.parse((await nodeRun(runId, nodeId))?.outputJson ?? "null");
const errorOf = async (runId: string, nodeId: string, iter = "") => parseNodeError((await nodeRun(runId, nodeId, iter))?.error ?? null);
const setApp = (key: string, enabled: boolean) => db.appSetting.upsert({ where: { key }, create: { key, enabled }, update: { enabled } });
const setPerms = (user: string, perms: string[]) => db.role.update({ where: { id: `role-${user}` }, data: { permissions: JSON.stringify(perms) } });
const notices = async () => (await db.notification.findMany({ orderBy: { createdAt: "asc" } })).map((n) => n.userId);
const audits = async () => (await db.auditLog.findMany({ where: { entityType: "workflow" }, orderBy: { createdAt: "asc" } })).map((a) => a.action);

const gates: (() => void)[] = [];
function gate() {
  let open!: () => void;
  const opened = new Promise<void>((r) => (open = r));
  gates.push(open);
  return { open, opened };
}
const deferred = () => {
  const entered = gate();
  const release = gate();
  return { entered: entered.opened, release: release.open, handler: (async () => (entered.open(), await release.opened, done({ text: "late" }))) as Handler };
};

const USERS = ["owner", "worker", "manager", "outsider"];
before(async () => {
  for (const id of USERS) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: "[]", permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
});

beforeEach(async () => {
  executed = [];
  handlers = {};
  writeNodes = new Set();
  needs = {};
  await setApp("workflow", true);
  await setApp("pms", true);
  await db.workflow.deleteMany();
  await db.notification.deleteMany();
  await db.auditLog.deleteMany();
  for (const id of USERS) await db.user.update({ where: { id }, data: { active: true, isBot: false } });
  for (const id of ["owner", "worker", "outsider"]) await setPerms(id, RUN_PERMS);
  await setPerms("manager", ["workflow:view", "workflow:manage"]);
  for (const id of ["wf1", "wf2", "wf3", "wf4", "wf5"])
    await db.workflow.create({ data: { id, name: `流程${id}`, ownerId: "owner", enabled: true, members: { create: { userId: "worker", role: "EDITOR" } } } });
});

// 断言失败时也放行，否则没结束的运行会让进程退不出来
afterEach(() => gates.splice(0).forEach((open) => open()));

describe("状态机与图执行", () => {
  it("顺序执行到成功：输入来自开始节点，每个节点有输入、输出与耗时", async () => {
    const id = await enqueue(def([start([{ key: "count", type: { type: "number" } }]), set("a", "nodes.start.count + 1"), end("nodes.a.v")], ["start>a", "a>end"]), { input: { count: 2 } });
    assert.deepEqual(await tick(), [{ runId: id, status: "SUCCEEDED" }]);
    assert.deepEqual(await output(id), { out: 3 });
    const r = await run(id);
    assert.deepEqual([r.status, r.error, r.leaseToken, r.lockedUntil, r.nodeExecCount], ["SUCCEEDED", null, null, null, 3]);
    assert.ok(r.startedAt && r.finishedAt);
    for (const n of await nodeRuns(id)) assert.ok(n.status === "SUCCEEDED" && n.inputJson && n.outputJson && n.durationMs !== null && n.payloadExpiresAt, n.nodeId);
  });

  it("条件只走一支，没走的节点标为跳过；汇聚节点照常执行", async () => {
    const id = await enqueue(def([start([]), cond("c", "false"), ai("a"), ai("b"), ai("j"), end()], ["start>c", "c:yes>a", "c:else>b", "a>j", "b>j", "j>end"]));
    await tick();
    assert.deepEqual(executed, ["b", "j"]);
    assert.equal((await nodeRun(id, "a"))?.status, "SKIPPED");
    assert.equal((await run(id)).status, "SUCCEEDED");
  });

  it("并行节点同时最多 4 个", async () => {
    let live = 0;
    const seen: number[] = [];
    const release = gate();
    const ids = ["a", "b", "c", "d", "e", "f"];
    for (const n of ids) handlers[n] = async () => (seen.push(++live), await release.opened, live--, done({ text: n }));
    const id = await enqueue(def([start([]), ...ids.map((n) => ai(n)), end()], ids.flatMap((n) => [`start>${n}`, `${n}>end`])));
    const running = tick();
    await waitUntil(() => live === 4, "4 个节点同时在执行");
    release.open();
    await running;
    assert.equal(Math.max(...seen), 4);
    assert.equal(seen.length, 6);
    assert.equal((await run(id)).status, "SUCCEEDED");
  });

  it("节点失败：运行只存错误类别代码，明细写在节点上，后续节点不执行", async () => {
    handlers.a = () => {
      throw new Error("客户张三的合同金额异常");
    };
    const id = await enqueue(chain("a", "b"));
    await tick();
    const r = await run(id);
    assert.deepEqual([r.status, r.error], ["FAILED", "node_failed"]);
    assert.deepEqual(await errorOf(id, "a"), { code: "node_failed", message: "客户张三的合同金额异常" });
    assert.equal(await nodeRun(id, "b"), undefined);
    assert.deepEqual(await notices(), []);
  });

  it("运行快照不合法、节点没有执行器、节点自检不通过：一个节点都不执行", async () => {
    const noStart = await enqueue({ ...chain("a"), edges: [] } as ReturnType<typeof chain>);
    const missing = await enqueue(def([start([]), ai("a"), end()], ["start>a", "a>end"]), { workflowId: "wf2" });
    const bad = await enqueue(def([start([]), ai("a", "BAD"), end()], ["start>a", "a>end"]), { workflowId: "wf3" });
    await tick(NOW, { adapters: { ...adapters } });
    const again = await enqueue(chain("a"), { workflowId: "wf4" });
    await tick(NOW, { adapters: { ...adapters, ai: undefined } });
    assert.equal((await run(noStart)).error, "invalid_definition");
    assert.equal((await run(missing)).status, "SUCCEEDED");
    assert.equal((await run(bad)).error, "invalid_definition");
    assert.deepEqual(await errorOf(bad, "a"), { code: "invalid_definition", message: "提示词不可用" });
    assert.equal((await run(again)).error, "node_not_available");
    assert.deepEqual(executed, ["a"]);
  });

  it("试运行：有副作用的节点只做模拟", async () => {
    writeNodes.add("a");
    const id = await enqueue(chain("a"), { mode: "TRIAL" });
    await tick();
    assert.deepEqual(executed, ["dry:a"]);
    assert.equal((await run(id)).status, "SUCCEEDED");
  });

  it("等待：释放名额，到期或被唤醒后继续；没到时间不会被取走", async () => {
    handlers.a = () => ({ status: "waiting", kind: "test", refId: "ref1", resumeAt: at(3_600_000) });
    const id = await enqueue(chain("a", "b"));
    assert.deepEqual(await tick(), [{ runId: id, status: "WAITING" }]);
    const r = await run(id);
    assert.deepEqual([r.status, r.leaseToken, r.lockedUntil], ["WAITING", null, null]);
    // 等待中的运行不占单流程名额
    const other = await enqueue(chain("c"));
    assert.deepEqual(await tick(at(1000)), [{ runId: other, status: "SUCCEEDED" }]);
    assert.equal(await wakeWaitingNodes(db, "test", "ref1", at(2000)), 1);
    assert.deepEqual(await tick(at(2000)), [{ runId: id, status: "SUCCEEDED" }]);
    assert.deepEqual(executed, ["a", "c", "resume:a", "b"]);
  });
});

it("循环因一个分支失败而结束、其他分支还在等待：循环体里等待的节点取消，不会反复唤醒运行", async () => {
  const waiting = (refId: string, ms: number): Handler => () => ({ status: "waiting", kind: "test", refId, resumeAt: at(ms) });
  handlers = { w: waiting("in", 1_000), out: waiting("out", 60_000), bad: () => Promise.reject(new Error("坏了")) };
  const id = await enqueue(
    def([start([]), until("l", "false"), ai("w", "p", "l"), ai("bad", "p", "l"), ai("out"), { ...ai("j"), onBranchFailure: "continue" }, end()], ["start>l", "start>out", "l>j", "out>j", "j>end"]),
  );
  assert.deepEqual(await tick(), [{ runId: id, status: "WAITING" }]);
  assert.deepEqual([(await nodeRun(id, "l"))?.status, (await nodeRun(id, "w", "0"))?.status], ["FAILED", "CANCELLED"]);
  assert.deepEqual(await tick(at(2_000)), []);
  assert.deepEqual(await tick(at(60_000)), [{ runId: id, status: "SUCCEEDED" }]);
});

describe("循环与限额", () => {
  const loopDef = (count: number, extra: RawNode[] = [], edges: string[] = []) =>
    def([start([{ key: "xs", type: { type: "array", items: { type: "number" } } }]), each("l", "nodes.start.xs", "nodes.b.v"), set("b", "loops.l.item * 10 + loops.l.index", { type: "number" }, "l"), ...extra, end("nodes.l.results")], ["start>l", "l>end", ...edges]);
  const items = (n: number) => ({ xs: Array.from({ length: n }, (_, i) => i) });

  it("遍历按顺序收集结果；100 项可以，101 项失败而不是截断，空列表得到空结果", async () => {
    const small = await enqueue(loopDef(3), { input: items(3) });
    const full = await enqueue(loopDef(100), { input: items(100), workflowId: "wf2" });
    const over = await enqueue(loopDef(101), { input: items(101), workflowId: "wf3" });
    await tick();
    const empty = await enqueue(loopDef(0), { input: items(0) });
    await tick();
    assert.deepEqual(await output(small), { out: [0, 11, 22] });
    assert.equal((await output(full)).out.length, 100);
    assert.deepEqual([(await run(over)).status, (await run(over)).error], ["FAILED", "loop_limit"]);
    assert.equal(await nodeRun(over, "b", "0"), undefined);
    assert.deepEqual(await output(empty), { out: [] });
  });

  it("条件循环：至少一轮，previous 为上一轮结果，到次数上限为止；嵌套循环各自计数", async () => {
    const id = await enqueue(def([start([]), until("w", "nodes.b.v < 100", 4, "nodes.b.v"), set("b", "default(loops.w.previous, 1) * 3", { type: "number" }, "w"), end("nodes.w.last")], ["start>w", "w>end"]));
    const nested = await enqueue(
      def([start([]), until("o", "loops.o.index < 1", 5, "nodes.i.count"), until("i", "loops.i.index < 1", 5, "1", "o"), ai("x", "p", "i"), end("nodes.o.count")], ["start>o", "o>end"]),
      { workflowId: "wf2" },
    );
    await tick();
    assert.deepEqual(await output(id), { out: 81 });
    assert.deepEqual(executed, ["x@0.0", "x@0.1", "x@1.0", "x@1.1"]);
    assert.deepEqual(await output(nested), { out: 2 });
  });

  it("单次运行最多 500 次节点执行", async () => {
    const body = Array.from({ length: 6 }, (_, i) => set(`n${i}`, "1", { type: "number" }, "l"));
    const id = await enqueue(loopDef(100, body), { input: items(100) });
    await tick();
    const r = await run(id);
    assert.deepEqual([r.status, r.error, r.nodeExecCount], ["FAILED", "node_execution_limit", MAX_NODE_EXECUTIONS]);
    assert.equal(await db.workflowNodeRun.count({ where: { runId: id, status: { in: ["RUNNING", "PENDING", "WAITING"] } } }), 0);
  });

  it("节点输出超过 64 KB 失败，不落库", async () => {
    handlers.a = () => done({ text: "x".repeat(65 * 1024) });
    const id = await enqueue(chain("a"));
    await tick();
    assert.equal((await run(id)).error, "payload_too_large");
    assert.equal((await nodeRun(id, "a"))?.outputJson, null);
  });

  it("AI 调用次数落库计数，超过上限失败", async () => {
    handlers.a = async (x) => {
      for (let i = 0; i <= MAX_AI_CALLS; i++) await x.countAiCall();
      return done({ text: "" });
    };
    const id = await enqueue(chain("a"));
    await tick();
    assert.deepEqual([(await run(id)).error, (await run(id)).aiCallCount], ["ai_call_limit", MAX_AI_CALLS]);
  });

  it("活动时间 30 分钟：已用时间按节点执行记录累计，等待时间不算", async () => {
    handlers.a = () => ({ status: "waiting", kind: "test", refId: "r", resumeAt: at(5 * 3_600_000) });
    const waited = await enqueue(chain("a"));
    await tick();
    assert.deepEqual(await tick(at(5 * 3_600_000)), [{ runId: waited, status: "SUCCEEDED" }]);

    const id = await enqueue(chain("b", "c"));
    await db.workflowRun.update({ where: { id }, data: { status: "RUNNING", startedAt: at(-40 * 60_000), lockedUntil: at(-1) } });
    await db.workflowNodeRun.updateMany({ where: { runId: id, nodeId: "start" }, data: { status: "SUCCEEDED", outputJson: "{}", startedAt: at(-40 * 60_000), finishedAt: at(-40 * 60_000), durationMs: 0 } });
    await db.workflowNodeRun.create({ data: { runId: id, nodeId: "b", status: "SUCCEEDED", outputJson: "{}", startedAt: at(-40 * 60_000), finishedAt: at(-9 * 60_000), durationMs: 31 * 60_000 } });
    await tick();
    assert.equal((await run(id)).error, "active_time_limit");
    assert.ok(!executed.includes("c"));
  });
});

describe("抢占、续租与并发上限", () => {
  it("两个执行器进程同时抢占：每个运行只有一方成功，合计不超过全局 3 个", async () => {
    const other = fork(path.join(__dirname, "claim-process.ts"), { env: process.env });
    const reply = () => once(other, "message").then(([m]) => m as string[]);
    try {
      await reply();
      for (let round = 0; round < 15; round++) {
        await db.workflowRun.deleteMany();
        for (const w of ["wf1", "wf2", "wf3", "wf4", "wf5"]) await enqueue(chain("a"), { workflowId: w });
        const theirs = reply();
        other.send(NOW.toISOString());
        const mine = (await claimWorkflowRuns(db, NOW)).map((c) => c.runId);
        const all = [...mine, ...(await theirs)];
        assert.equal(new Set(all).size, all.length, "同一运行被抢到两次");
        assert.equal(all.length, 3);
      }
    } finally {
      other.kill();
    }
  });

  it("同一运行的两次轮询同时进行，节点只执行一次", async () => {
    const id = await enqueue(chain("a"));
    assert.deepEqual((await Promise.all([tick(), tick()])).flat(), [{ runId: id, status: "SUCCEEDED" }]);
    assert.deepEqual(executed, ["a"]);
  });

  it("租约过期并被接手后，旧执行器写不回结果，也不再往下执行", async () => {
    const slow = deferred();
    handlers.a = slow.handler;
    const id = await enqueue(chain("a", "b"));
    const old = tick();
    await slow.entered;
    handlers.a = () => done({ text: "new" });
    assert.deepEqual(await tick(at(LEASE_MS + 1000)), [{ runId: id, status: "SUCCEEDED" }]);
    slow.release();
    assert.deepEqual(await old, [{ runId: id, status: "LEASE_LOST" }]);
    assert.deepEqual(executed, ["a", "a", "b"]);
    assert.deepEqual(await output(id, "a"), { text: "new" });
    assert.deepEqual((await nodeRuns(id)).filter((r) => r.nodeId === "a").map((r) => [r.attempt, r.status]), [[1, "CANCELLED"], [2, "SUCCEEDED"]]);
    assert.equal((await run(id)).status, "SUCCEEDED");
  });

  it("长节点执行期间持续续租", async () => {
    const slow = deferred();
    handlers.a = slow.handler;
    const id = await enqueue(chain("a"));
    const running = tick(NOW, { heartbeatMs: 20 });
    await slow.entered;
    const first = (await run(id)).lockedUntil!.getTime();
    await waitUntil(async () => (await run(id)).lockedUntil!.getTime() > first, "租约被延长");
    slow.release();
    await running;
  });

  it("一个节点已失败、同批的慢节点还没收尾时继续续租，慢节点的结果照常记录", async () => {
    const slow = deferred();
    handlers.a = slow.handler;
    handlers.b = async () => {
      await slow.entered;
      throw new Error("坏了");
    };
    const id = await enqueue(def([start([]), ai("a"), ai("b"), end()], ["start>a", "start>b", "a>end", "b>end"]));
    const running = tick(NOW, { heartbeatMs: 20 });
    await waitUntil(async () => (await nodeRun(id, "b"))?.status === "FAILED", "b 失败");
    const failedAt = (await run(id)).lockedUntil!.getTime();
    await waitUntil(async () => (await run(id)).lockedUntil!.getTime() > failedAt, "失败后仍在续租", 3_000);
    slow.release();
    assert.deepEqual(await running, [{ runId: id, status: "FAILED" }]);
    assert.equal((await nodeRun(id, "a"))?.status, "SUCCEEDED");
  });

  it("全局最多 3 个运行，单流程最多 1 个，计数来自数据库", async () => {
    const wf1a = await enqueue(chain("a"));
    const wf1b = await enqueue(chain("a"));
    const others = [];
    for (const w of ["wf2", "wf3", "wf4"]) others.push(await enqueue(chain("a"), { workflowId: w }));
    // 两个执行器各自抢占，合计仍受限
    const claimed = (await Promise.all([claimWorkflowRuns(db, NOW), claimWorkflowRuns(db, NOW)])).flat().map((c) => c.runId);
    assert.deepEqual(claimed.sort(), [wf1a, others[0], others[1]].sort());
    assert.equal((await run(wf1b)).status, "QUEUED");
    assert.deepEqual(await claimWorkflowRuns(db, at(1000)), []);
    // 全局有空位时，同一流程的第二个运行仍要等
    await db.workflowRun.updateMany({ where: { id: { in: [others[0], others[1]] } }, data: { status: "SUCCEEDED", lockedUntil: null } });
    assert.deepEqual((await claimWorkflowRuns(db, at(1000))).map((c) => c.runId), [others[2]]);
  });

  it("插件停用时不取运行；执行中停用则在下一个节点前停止，不打扰所有者", async () => {
    const id = await enqueue(chain("a", "b"));
    await setApp("workflow", false);
    assert.deepEqual(await tick(), []);
    await setApp("workflow", true);
    handlers.a = async () => (await setApp("workflow", false), done({ text: "" }));
    await tick();
    assert.deepEqual([(await run(id)).error, executed], ["plugin_disabled", ["a"]]);
    assert.deepEqual(await notices(), []);
  });
});

describe("崩溃恢复", () => {
  /** 执行到节点 a 开始后进程消失：租约过期，a 没有结果 */
  async function crashed(definition = chain("a", "b"), attempt = 1) {
    const id = await enqueue(definition);
    await db.workflowRun.update({ where: { id }, data: { status: "RUNNING", startedAt: at(-90_000), leaseToken: "dead", lockedUntil: at(-1) } });
    await db.workflowNodeRun.updateMany({ where: { runId: id, nodeId: "start" }, data: { status: "SUCCEEDED", outputJson: "{}", startedAt: at(-90_000), finishedAt: at(-90_000), durationMs: 0 } });
    await db.workflowNodeRun.create({ data: { runId: id, nodeId: "a", attempt, status: "RUNNING", inputJson: "{}", startedAt: at(-80_000) } });
    return id;
  }

  it("只读节点重做，已成功的不重复执行", async () => {
    const id = await crashed();
    assert.deepEqual(await tick(), [{ runId: id, status: "SUCCEEDED" }]);
    assert.deepEqual(executed, ["a", "b"]);
    assert.equal((await nodeRuns(id)).filter((r) => r.nodeId === "start").length, 1);
  });

  it("有副作用、已开始却没有结果：标「结果不明」，不重试，运行停下", async () => {
    writeNodes.add("a");
    const id = await crashed();
    assert.deepEqual(await tick(), [{ runId: id, status: "FAILED" }]);
    assert.deepEqual(executed, []);
    assert.equal((await run(id)).error, "outcome_unknown");
    assert.equal((await errorOf(id, "a"))?.code, "outcome_unknown");
    assert.match(RUN_ERROR_LABELS.outcome_unknown, /结果不明/);
    assert.deepEqual(await tick(at(LEASE_MS * 2)), []);
  });

  it("只读节点反复中断：最多尝试 3 次，不会无限重做", async () => {
    const id = await crashed(chain("a", "b"), 3);
    await tick();
    assert.deepEqual([(await run(id)).error, executed], ["interrupted", []]);
  });

  it("循环中途恢复：从中断的那一轮继续，前几轮不重做", async () => {
    const definition = def([start([{ key: "xs", type: { type: "array", items: { type: "number" } } }]), each("l", "nodes.start.xs", "nodes.x.text"), ai("x", "p", "l"), end("nodes.l.results")], ["start>l", "l>end"]);
    const id = await enqueue(definition, { input: { xs: [7, 8, 9] } });
    const slow = deferred();
    handlers.x = (x) => (x.iterationKey === "1" ? slow.handler(x) : done({ text: `r${x.iterationKey}` }));
    const old = tick();
    await slow.entered;
    executed = [];
    handlers.x = (x) => done({ text: `r${x.iterationKey}` });
    await tick(at(LEASE_MS + 1000));
    slow.release();
    await old;
    assert.deepEqual(executed, ["x@1", "x@2"]);
    assert.deepEqual(await output(id), { out: ["r0", "r1", "r2"] });
  });
});

describe("运行身份：每个节点执行前重验", () => {
  const versioned = async () => (await db.workflowVersion.create({ data: { workflowId: "wf1", version: ++seq, definitionJson: "{}", contentHash: "h", runAsUserId: "worker", submittedById: "worker" } })).id;

  const revoke: Record<string, [string, () => Promise<unknown>]> = {
    停用账号: ["account_inactive", () => db.user.update({ where: { id: "worker" }, data: { active: false } })],
    变成机器人账号: ["account_inactive", () => db.user.update({ where: { id: "worker" }, data: { isBot: true } })],
    "收回 workflow:run": ["run_permission_revoked", () => setPerms("worker", ["workflow:view"])],
    移出流程成员: ["membership_revoked", () => db.workflowMember.deleteMany({ where: { workflowId: "wf1" } })],
    降为查看者: ["membership_revoked", () => db.workflowMember.updateMany({ where: { workflowId: "wf1" }, data: { role: "VIEWER" } })],
  };
  for (const [name, [code, act]] of Object.entries(revoke)) {
    it(`两个节点之间${name}：后一个节点不执行，运行停止，停用触发、通知所有者并写审计`, async () => {
      handlers.a = async () => (await act(), done({ text: "" }));
      const id = await enqueue(chain("a", "b"), { triggerKind: "SCHEDULE" });
      await tick();
      const r = await run(id);
      assert.deepEqual([r.status, r.error, executed], ["FAILED", code, ["a"]]);
      assert.equal((await nodeRun(id, "a"))?.status, "SUCCEEDED");
      assert.equal(await nodeRun(id, "b"), undefined);
      assert.equal((await db.workflow.findUniqueOrThrow({ where: { id: "wf1" } })).enabled, false);
      assert.deepEqual(await notices(), ["owner"]);
      assert.deepEqual(await audits(), ["trigger_auto_disabled"]);
    });
  }

  it("手动运行的发起人失效：只停这次运行，不动别人依赖的触发", async () => {
    handlers.a = async () => (await db.user.update({ where: { id: "worker" }, data: { active: false } }), done({ text: "" }));
    await enqueue(chain("a", "b"));
    await tick();
    assert.equal((await db.workflow.findUniqueOrThrow({ where: { id: "wf1" } })).enabled, true);
    assert.deepEqual(await notices(), ["owner"]);
    assert.deepEqual(await audits(), ["run_identity_stopped"]);
  });

  it("失效的就是所有者：改为通知 workflow:manage 持有者", async () => {
    await db.user.update({ where: { id: "owner" }, data: { active: false } });
    await enqueue(chain("a"), { runAs: "owner", triggerKind: "SCHEDULE" });
    await tick();
    assert.deepEqual([executed, await notices()], [[], ["manager"]]);
  });

  it("两个节点之间收回节点所需权限 / 停用所属应用：后一个节点失败，触发保持启用，通知所有者", async () => {
    needs.b = ["pms:view"];
    await setPerms("worker", [...RUN_PERMS, "pms:view"]);
    handlers.a = async () => (await setPerms("worker", RUN_PERMS), done({ text: "" }));
    const denied = await enqueue(chain("a", "b"), { triggerKind: "SCHEDULE" });
    await tick();
    assert.deepEqual([(await run(denied)).error, (await errorOf(denied, "b"))?.code, (await nodeRun(denied, "b"))?.status], ["permission_denied", "permission_denied", "FAILED"]);

    await setPerms("worker", [...RUN_PERMS, "pms:view"]);
    handlers.a = async () => (await setApp("pms", false), done({ text: "" }));
    const off = await enqueue(chain("a", "b"), { triggerKind: "SCHEDULE" });
    await tick();
    assert.equal((await run(off)).error, "app_disabled");
    assert.deepEqual(executed, ["a", "a"]);
    assert.deepEqual(await notices(), ["owner", "owner"]);
    assert.equal((await db.workflow.findUniqueOrThrow({ where: { id: "wf1" } })).enabled, true);
    assert.deepEqual(await audits(), []);
  });

  it("连续 3 次因权限失败才触发停用回调；中间成功一次重新计数，手动运行与其他版本不计", async () => {
    const calls: string[] = [];
    const hooks: RunnerOptions["hooks"] = { disableTriggers: async (_tx, x) => void calls.push(`${x.workflowId}:${x.reason}`) };
    const v1 = await versioned();
    const v2 = await versioned();
    let t = 0;
    const runOnce = async (ok: boolean, extra: Extra = {}) => {
      needs.a = ok ? [] : ["pms:view"];
      await enqueue(chain("a"), { triggerKind: "SCHEDULE", versionId: v1, ...extra });
      await tick(at(++t * 1000), { hooks });
    };
    await runOnce(false);
    await runOnce(false);
    await runOnce(true);
    await runOnce(false);
    await runOnce(false, { triggerKind: "MANUAL" });
    await runOnce(false, { versionId: v2 });
    await runOnce(false);
    assert.deepEqual(calls, []);
    await runOnce(false);
    assert.deepEqual(calls, ["wf1:permission_denied"]);
    assert.deepEqual(await audits(), ["trigger_auto_disabled"]);
  });

  it("节点自己报告的越权（如数据范围不够）按同一规则处理；节点拿到的是最新权限与数据范围", async () => {
    let seen: unknown;
    handlers.a = (x) => {
      seen = [x.identity.userId, x.identity.permissions.includes("workflow:run"), typeof x.identity.dataScopes];
      throw new NodeError("permission_denied", "查看范围不含该项目");
    };
    const id = await enqueue(chain("a"));
    await tick();
    assert.deepEqual(seen, ["worker", true, "object"]);
    assert.equal((await run(id)).error, "permission_denied");
    assert.deepEqual(await notices(), ["owner"]);
  });

  it("试运行按编辑权限校验", async () => {
    await setPerms("worker", ["workflow:view", "workflow:edit"]);
    const ok = await enqueue(chain("a"), { mode: "TRIAL" });
    await tick();
    assert.equal((await run(ok)).status, "SUCCEEDED");
    await setPerms("worker", ["workflow:view", "workflow:run"]);
    const no = await enqueue(chain("a"), { mode: "TRIAL" });
    await tick();
    assert.equal((await run(no)).error, "run_permission_revoked");
  });

  it("恢复等待中的节点前同样重验", async () => {
    handlers.a = () => ({ status: "waiting", kind: "test", refId: "r", resumeAt: at(1000) });
    const id = await enqueue(chain("a"));
    await tick();
    await db.user.update({ where: { id: "worker" }, data: { active: false } });
    await tick(at(1000));
    assert.deepEqual([(await run(id)).error, (await nodeRun(id, "a"))?.status, executed], ["account_inactive", "CANCELLED", ["a"]]);
  });
});

describe("取消与启停", () => {
  it("排队与等待中的运行直接取消；执行中的读节点中止，后续不执行", async () => {
    const queued = await enqueue(chain("a"));
    await cancelWorkflowRun(db, "worker", queued, NOW);
    assert.deepEqual(await tick(), []);
    assert.equal((await run(queued)).status, "CANCELLED");

    const slow = deferred();
    handlers.a = slow.handler;
    const id = await enqueue(chain("a", "b"));
    const running = tick(NOW, { heartbeatMs: 20 });
    await slow.entered;
    await cancelWorkflowRun(db, "owner", id, NOW);
    assert.deepEqual(await running, [{ runId: id, status: "CANCELLED" }]);
    slow.release();
    const r = await run(id);
    assert.deepEqual([r.status, r.lockedUntil, (await nodeRun(id, "a"))?.status, executed], ["CANCELLED", null, "CANCELLED", ["a"]]);
    assert.deepEqual(await audits(), ["cancel_run", "cancel_run"]);
  });

  it("取消时写节点正在执行：等它给出结果并如实记录", async () => {
    writeNodes.add("a");
    const slow = deferred();
    let signal: AbortSignal | undefined;
    handlers.a = (x) => ((signal = x.signal), slow.handler(x));
    const id = await enqueue(chain("a", "b"));
    const running = tick(NOW, { heartbeatMs: 20 });
    await slow.entered;
    await cancelWorkflowRun(db, "worker", id, NOW);
    await waitUntil(() => signal!.aborted, "执行器发现运行已取消");
    slow.release();
    await running;
    assert.deepEqual([(await run(id)).status, (await nodeRun(id, "a"))?.status, executed], ["CANCELLED", "SUCCEEDED", ["a"]]);
  });

  it("取消后执行器崩溃：下一轮把写节点收尾为「结果不明」", async () => {
    writeNodes.add("a");
    const id = await enqueue(chain("a"));
    await db.workflowRun.update({ where: { id }, data: { status: "CANCELLED", leaseToken: "dead", lockedUntil: at(-1) } });
    await db.workflowNodeRun.create({ data: { runId: id, nodeId: "a", status: "RUNNING", startedAt: at(-1000) } });
    await tick();
    assert.equal((await errorOf(id, "a"))?.code, "outcome_unknown");
    assert.equal((await run(id)).lockedUntil, null);
  });

  it("谁能取消：发起人、所有者、workflow:manage；其他成员被拒绝，范围外与不存在一致，已结束的不能取消", async () => {
    const code = (p: Promise<unknown>) => p.then(() => null, (e: { code?: string; message: string }) => `${e.code}:${e.message}`);
    await db.workflowMember.create({ data: { workflowId: "wf1", userId: "outsider", role: "RUNNER" } });
    const id = await enqueue(chain("a"));
    assert.match((await code(cancelWorkflowRun(db, "outsider", id, NOW)))!, /^role_insufficient/);
    await db.workflowMember.deleteMany({ where: { userId: "outsider" } });
    assert.equal(await code(cancelWorkflowRun(db, "outsider", id, NOW)), await code(cancelWorkflowRun(db, "outsider", "nope", NOW)));
    assert.equal((await run(id)).status, "QUEUED");
    assert.equal(await code(cancelWorkflowRun(db, "manager", id, NOW)), null);
    assert.match((await code(cancelWorkflowRun(db, "manager", id, NOW)))!, /已结束/);
  });

  it("AI_WORKFLOW_RUNNER=off 不启动；启动后自动取走排队的运行，停止后不再取", async () => {
    mock.timers.enable({ apis: ["setInterval"] });
    const opts = { client: db, adapters, log: () => {} };
    try {
      process.env.AI_WORKFLOW_RUNNER = "off";
      const off = startWorkflowRunner(opts);
      const first = await enqueue(chain("a"));
      mock.timers.tick(10_000);
      // 轮询若已发生，会先取走它，这里就取不到
      assert.deepEqual(await tick(), [{ runId: first, status: "SUCCEEDED" }]);
      off();

      delete process.env.AI_WORKFLOW_RUNNER;
      const stop = startWorkflowRunner(opts);
      const second = await enqueue(chain("a"));
      mock.timers.tick(2_000);
      await waitUntil(async () => (await run(second)).status === "SUCCEEDED", "轮询取走排队的运行");
      stop();
      const third = await enqueue(chain("a"));
      mock.timers.tick(10_000);
      assert.deepEqual(await tick(), [{ runId: third, status: "SUCCEEDED" }]);
    } finally {
      delete process.env.AI_WORKFLOW_RUNNER;
      mock.timers.reset();
    }
  });
});

it("实时服务会打包执行器：src/lib/workflow 及其依赖不引入 next/*", () => {
  const root = path.resolve(__dirname, "../..");
  const seen = new Set<string>();
  const resolve = (from: string, spec: string) => {
    const base = spec.startsWith("@/") ? path.join(root, "src", spec.slice(2)) : path.resolve(path.dirname(from), spec);
    return [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((f) => existsSync(f) && statSync(f).isFile());
  };
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/^(?:import|export)\s+(?!type\b)[^;]*?from\s+"([^"]+)"|^import\s+"([^"]+)"/gm)) {
      const spec = m[1] ?? m[2];
      assert.doesNotMatch(spec, /^next(\/|$)/, path.relative(root, file));
      const target = /^(@\/|\.)/.test(spec) ? resolve(file, spec) : undefined;
      if (target && /\.tsx?$/.test(target) && !target.includes("generated")) visit(target);
    }
  };
  visit(path.join(root, "src/lib/workflow/server/runner.ts"));
  assert.ok(seen.size > 10);
});

