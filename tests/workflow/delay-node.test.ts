// 工单 402：等待节点。schema 里还没有 delay 类型，这里把适配器挂在 mcp 节点上（配置放在 toolName），执行器、抢占与取消都走真实代码
import "./setup-db";
import assert from "node:assert/strict";
import { execFile, fork } from "node:child_process";
import { once } from "node:events";
import path from "node:path";
import { before, beforeEach, describe, it } from "node:test";
import { promisify } from "node:util";
import { db } from "@/lib/db";
import { MAX_DELAY_MS, delayProblem, delayTarget, type DelayConfig } from "@/lib/workflow/core/delay";
import { MAX_CONCURRENT_RUNS } from "@/lib/workflow/core/limits";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { createWorkflowRun, type NodeAdapters } from "@/lib/workflow/server/engine";
import { NODE_ADAPTERS } from "@/lib/workflow/server/nodes";
import { delayNode } from "@/lib/workflow/server/nodes/delay";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { rerunWorkflow } from "@/lib/workflow/server/rerun";
import { cancelWorkflowRun, claimWorkflowRuns, runWorkflowTick } from "@/lib/workflow/server/runner";
import { DELAY_WAIT, wakeWaitingNodes } from "@/lib/workflow/server/wait";
import { def, end, raw, set, start, str } from "./core/helpers";

/** 上海时间 2027-01-04 10:00 */
const NOW = new Date("2027-01-04T02:00:00Z");
const [MINUTE, HOUR, DAY] = [60_000, 3_600_000, 86_400_000];
const after = (ms: number) => new Date(NOW.getTime() + ms);

const asDelay = (n: { config: { toolName: string } }) => ({ config: JSON.parse(n.config.toolName) as DelayConfig });
let resumed = 0;
const adapters: NodeAdapters = {
  ...NODE_ADAPTERS,
  mcp: {
    ...delayNode,
    validate: (n) => delayNode.validate(asDelay(n)),
    resolveInput: (n, s) => delayNode.resolveInput(asDelay(n), s),
    resume: (x) => (resumed++, delayNode.resume(x)),
  },
};

before(async () => {
  await db.role.create({ data: { id: "role-editor", key: "editor", name: "editor", permissions: JSON.stringify(["workflow:view", "workflow:edit", "workflow:run"]), permVersion: 2 } });
  await db.user.create({ data: { id: "editor", email: "e@x.test", name: "editor", passwordHash: "h", roleId: "role-editor" } });
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
});
beforeEach(async () => {
  resumed = 0;
  await db.workflow.deleteMany();
  for (let i = 0; i < 8; i++) await db.workflow.create({ data: { id: `wf${i}`, name: `流程${i}`, ownerId: "editor", enabled: true } });
});

const flow = (config: DelayConfig, field = false) => def([start(field ? [{ key: "when", type: str }] : []), raw("w", "mcp", { serverId: "delay", toolName: JSON.stringify(config), args: [] }), set("next"), end("nodes.w.until")], ["start>w", "w>next", "next>end"]);
const minutes = (amount: number): DelayConfig => ({ mode: "duration", amount, unit: "minute" });
async function enqueue(definition: object, { workflowId = "wf0", mode = "LIVE" as "LIVE" | "TRIAL", input = {}, versionId = null as string | null } = {}) {
  return (await createWorkflowRun(db, { workflowId, versionId, definitionJson: JSON.stringify(definition), mode, triggerKind: "MANUAL", runAsUserId: "editor", startedById: "editor", input })).id;
}
const tick = (ms = 0) => runWorkflowTick(db, after(ms), { adapters });
async function inspect(id: string) {
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
  const w = row.nodeRuns.find((n) => n.nodeId === "w")!;
  return { status: row.status, lockedUntil: row.lockedUntil, w, output: JSON.parse(w.outputJson ?? "null"), error: parseNodeError(w.error)?.message ?? "", nexts: row.nodeRuns.filter((n) => n.nodeId === "next").length };
}
/** 目标时刻（毫秒）；算不出时为原因 */
const target = (input: Parameters<typeof delayTarget>[0]) => {
  const r = delayTarget(input, NOW.getTime());
  return "target" in r ? new Date(r.target).toISOString() : r.problem;
};

describe("目标时刻", () => {
  it("时长按分钟、小时、天计算", () => {
    assert.equal(target({ mode: "duration", amount: 5, unit: "minute" }), after(5 * MINUTE).toISOString());
    assert.equal(target({ mode: "duration", amount: 2, unit: "hour" }), after(2 * HOUR).toISOString());
    assert.equal(target({ mode: "duration", amount: 3, unit: "day" }), after(3 * DAY).toISOString());
  });
  it("没写时区的时刻按上海时间理解，写了的按写的", () => {
    assert.equal(target({ mode: "until", until: "2027-01-05 09:30" }), "2027-01-05T01:30:00.000Z");
    assert.equal(target({ mode: "until", until: "2027-01-05" }), "2027-01-04T16:00:00.000Z");
    assert.equal(target({ mode: "until", until: "2027-01-05T09:30:00Z" }), "2027-01-05T09:30:00.000Z");
    assert.equal(target({ mode: "until", until: after(HOUR).getTime() }), after(HOUR).toISOString());
  });
  it("与宿主机时区无关：在洛杉矶时区的进程里结果相同", async () => {
    const script = `const { delayTarget, delayIso } = require("./src/lib/workflow/core/delay.ts");
      const { target } = delayTarget({ mode: "until", until: "2027-01-05 09:30" }, ${NOW.getTime()});
      console.log(new Date(2027, 0, 5).getTimezoneOffset(), target, delayIso(target));`;
    const { stdout } = await promisify(execFile)(process.execPath, ["--import", "tsx", "-e", script], { env: { ...process.env, NODE_OPTIONS: "", TZ: "America/Los_Angeles" } });
    assert.equal(stdout.trim(), `480 ${Date.parse("2027-01-05T01:30:00Z")} 2027-01-05T09:30:00+08:00`);
  });
  it("刚好 30 天可以，再多就拒绝", () => {
    assert.equal(MAX_DELAY_MS, 30 * DAY);
    assert.equal(target({ mode: "duration", amount: 30, unit: "day" }), after(30 * DAY).toISOString());
    assert.equal(target({ mode: "until", until: "2027-02-03 10:00" }), after(30 * DAY).toISOString());
    assert.match(target({ mode: "until", until: "2027-02-03 10:01" }), /2027-02-03 10:01.*最长 30 天/);
    assert.match(target({ mode: "duration", amount: 31, unit: "day" }), /最长 30 天/);
  });
  it("过去的时刻与认不出的内容说明原因", () => {
    assert.match(target({ mode: "until", until: "2027-01-04 09:59" }), /2027-01-04 09:59:00 已经过去/);
    for (const until of ["明天", "2027-02-30", "", null, true, {}]) assert.match(target({ mode: "until", until }), /认不出/, JSON.stringify(until));
  });
  it("运行前就能查出的配置问题", () => {
    for (const amount of [1, 43_200]) assert.equal(delayProblem(minutes(amount)), null);
    for (const amount of [0, -1, 1.5, NaN]) assert.match(delayProblem(minutes(amount)) ?? "", /正整数/);
    assert.match(delayProblem(minutes(43_201)) ?? "", /最长 30 天/);
    assert.match(delayProblem({ mode: "duration", amount: 721, unit: "hour" }) ?? "", /最长 30 天/);
    assert.match(delayProblem({ mode: "until", until: " " }) ?? "", /请填写/);
    for (const until of ["2027-01-05 09:30", "nodes.start.when"]) assert.equal(delayProblem({ mode: "until", until }), null);
  });
});

describe("正式运行", () => {
  it("等到目标时刻才继续；提前唤醒会接着等同一个时刻", async () => {
    const id = await enqueue(flow(minutes(5)));
    await tick();
    const first = await inspect(id);
    const due = first.w.resumeAt!.getTime();
    assert.deepEqual([first.status, first.w.status, first.w.waitKind, first.nexts], ["WAITING", "WAITING", DELAY_WAIT, 0]);
    assert.ok(due >= after(5 * MINUTE).getTime() && due < after(5 * MINUTE + 30_000).getTime());
    assert.equal(new Date(first.w.waitRefId!).getTime(), due);
    assert.deepEqual(await tick(4 * MINUTE), []);
    assert.equal(await wakeWaitingNodes(db, DELAY_WAIT, first.w.waitRefId!, after(4 * MINUTE)), 1);
    await tick(4 * MINUTE);
    const early = await inspect(id);
    assert.deepEqual([early.status, early.w.resumeAt!.getTime(), early.nexts], ["WAITING", due, 0]);
    await tick(6 * MINUTE);
    const r = await inspect(id);
    assert.deepEqual([r.status, r.nexts], ["SUCCEEDED", 1]);
    assert.match(r.output.until, /^2027-01-04T10:05:\d\d\+08:00$/);
  });

  it("等到表达式给出的时刻，按上海时间", async () => {
    const id = await enqueue(flow({ mode: "until", until: "nodes.start.when" }, true), { input: { when: "2027-01-04 18:00" } });
    await tick();
    assert.equal((await inspect(id)).w.resumeAt!.toISOString(), "2027-01-04T10:00:00.000Z");
    await tick(8 * HOUR);
    const r = await inspect(id);
    assert.deepEqual([r.status, r.output.until], ["SUCCEEDED", "2027-01-04T18:00:00+08:00"]);
  });

  it("固定时刻可以直接写，不用加引号", async () => {
    const id = await enqueue(flow({ mode: "until", until: "2027-01-05 09:00" }));
    await tick();
    assert.equal((await inspect(id)).w.resumeAt!.toISOString(), "2027-01-05T01:00:00.000Z");
  });

  for (const [name, when, message] of [["已经过去", "2027-01-04 09:00", /已经过去/], ["超过 30 天", "2027-03-01", /最长 30 天/], ["认不出", "下周", /认不出/]] as const)
    it(`时刻${name}：节点失败并写明原因，不等待`, async () => {
      const id = await enqueue(flow({ mode: "until", until: "nodes.start.when" }, true), { input: { when } });
      await tick();
      const r = await inspect(id);
      assert.deepEqual([r.status, r.w.status, r.nexts], ["FAILED", "FAILED", 0]);
      assert.match(r.error, message);
    });

  it("时长超过 30 天的流程不能运行", async () => {
    const id = await enqueue(flow({ mode: "duration", amount: 31, unit: "day" }));
    await tick();
    const r = await inspect(id);
    assert.equal(r.status, "FAILED");
    assert.match(r.error, /最长 30 天/);
  });

  it("等待期间不占并发名额：占满全局名额的运行都在等，其他流程与同一流程照常执行", async () => {
    const waiting = [];
    for (let i = 0; i < MAX_CONCURRENT_RUNS; i++) waiting.push(await enqueue(flow(minutes(60)), { workflowId: `wf${i}` }));
    await tick();
    for (const id of waiting) assert.deepEqual([(await inspect(id)).status, (await inspect(id)).lockedUntil], ["WAITING", null]);
    const quick = def([start([]), end()], ["start>end"]);
    const others = [];
    for (let i = 0; i < MAX_CONCURRENT_RUNS; i++) others.push(await enqueue(quick, { workflowId: `wf${i === 0 ? 0 : i + 3}` }));
    assert.deepEqual((await tick(MINUTE)).map((r) => [r.runId, r.status]).sort(), others.map((id) => [id, "SUCCEEDED"]).sort());
    for (const id of waiting) assert.equal((await inspect(id)).status, "WAITING");
  });

  it("停机跨过目标时刻：恢复后立即继续，两个执行器同时轮询也只执行一次", async () => {
    for (let round = 0; round < 5; round++) {
      const id = await enqueue(flow(minutes(5)));
      await tick();
      resumed = 0;
      const results = (await Promise.all([tick(3 * DAY), tick(3 * DAY)])).flat();
      assert.deepEqual(results, [{ runId: id, status: "SUCCEEDED" }]);
      const r = await inspect(id);
      assert.deepEqual([resumed, r.nexts, r.w.attempt], [1, 1, 1]);
      assert.match(r.output.until, /^2027-01-04T10:05/, "输出仍是原定的时刻");
      assert.deepEqual(await tick(4 * DAY), []);
    }
  });

  it("两个执行器进程抢同一个到期的等待，只有一方成功", async () => {
    const other = fork(path.join(__dirname, "claim-process.ts"), { env: process.env });
    const reply = () => once(other, "message").then(([m]) => m as string[]);
    try {
      await reply();
      for (let round = 0; round < 8; round++) {
        await db.workflowRun.deleteMany();
        const id = await enqueue(flow(minutes(5)));
        await tick();
        const theirs = reply();
        other.send(after(HOUR).toISOString());
        const mine = (await claimWorkflowRuns(db, after(HOUR))).map((c) => c.runId);
        assert.deepEqual([...mine, ...(await theirs)], [id]);
      }
    } finally {
      other.kill();
    }
  });

  it("恢复途中执行器中断：租约过期后由别人接手，仍只继续一次", async () => {
    const id = await enqueue(flow(minutes(5)));
    await tick();
    assert.equal((await claimWorkflowRuns(db, after(HOUR))).length, 1);
    assert.deepEqual(await tick(HOUR), [], "租约还在时别人拿不到");
    assert.deepEqual(await tick(2 * HOUR), [{ runId: id, status: "SUCCEEDED" }]);
    assert.equal((await inspect(id)).nexts, 1);
  });

  it("等待中取消：立即结束，到期后不会复活", async () => {
    const id = await enqueue(flow(minutes(5)));
    await tick();
    await cancelWorkflowRun(db, "editor", id, after(MINUTE));
    const now = await inspect(id);
    assert.deepEqual([now.status, now.w.status], ["CANCELLED", "CANCELLED"]);
    assert.equal(await wakeWaitingNodes(db, DELAY_WAIT, now.w.waitRefId!, after(2 * MINUTE)), 0);
    assert.deepEqual([await tick(HOUR), await tick(40 * DAY)], [[], []]);
    assert.deepEqual([(await inspect(id)).status, (await inspect(id)).nexts, resumed], ["CANCELLED", 0, 0]);
  });

  it("取消后断点重跑：接着等原定的时刻，不重新计时", async () => {
    const definition = flow(minutes(60));
    const definitionJson = JSON.stringify(definition);
    const version = await db.workflowVersion.create({ data: { workflowId: "wf0", version: 1, status: "APPROVED", definitionJson, contentHash: definitionHash(definition), runAsUserId: "editor", submittedById: "editor" } });
    const id = await enqueue(definition, { versionId: version.id });
    await tick();
    const due = (await inspect(id)).w.waitRefId;
    await cancelWorkflowRun(db, "editor", id, after(MINUTE));
    const again = (await rerunWorkflow(db, "editor", id, "from_failed", after(2 * MINUTE))).id;
    await tick(2 * MINUTE);
    const r = await inspect(again);
    assert.deepEqual([r.status, r.w.resumeAt!.toISOString()], ["WAITING", due]);
    await tick(2 * HOUR);
    assert.equal((await inspect(again)).status, "SUCCEEDED");
  });
});

describe("试运行", () => {
  it("不等待，一次走完，写明将等到什么时候", async () => {
    const id = await enqueue(flow({ mode: "duration", amount: 3, unit: "day" }), { mode: "TRIAL" });
    assert.deepEqual((await tick()).map((r) => r.status), ["SUCCEEDED"]);
    const r = await inspect(id);
    assert.deepEqual([r.w.status, r.w.waitKind, r.w.resumeAt, r.output.simulated], ["SUCCEEDED", null, null, true]);
    assert.match(r.output.until, /^2027-01-07T10:00:\d\d\+08:00$/);
    assert.match(r.output.message, /^将等待至 2027-01-07 10:00:\d\d$/);
  });
  it("时刻不对时照样报错", async () => {
    const id = await enqueue(flow({ mode: "until", until: "2027-01-01 00:00" }), { mode: "TRIAL" });
    await tick();
    const r = await inspect(id);
    assert.equal(r.status, "FAILED");
    assert.match(r.error, /已经过去/);
  });
});
