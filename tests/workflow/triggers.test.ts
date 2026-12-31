// PRJ001-31 B7：定时触发、同事务事件 Outbox、防环与运行身份失效后停用触发
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it, mock } from "node:test";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";
import { buildV3Payloads } from "../orca/v3-fixture";
import { nextClockTick, waitUntil } from "../wait";
import { runActionCall, undoActionDraft } from "@/lib/ai/actions/gateway";
import { confirmDraft } from "@/lib/ai/drafts";
import { loadToolContext } from "@/lib/ai/tools/context";
import { db } from "@/lib/db";
import { cascadeBotLeavesProject } from "@/lib/orca/bot-member-cascade";
import { handleTaskCommandComplete } from "@/lib/orca/task-loop";
import { ensureOrcaBotVirtualUser } from "@/lib/orca/virtual-user";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import * as pms from "@/lib/pms/service";
import { setWorkflowEnabled } from "@/lib/workflow/server/definitions";
import { emitWorkflowEvent, type WorkflowEventType } from "@/lib/workflow/server/events";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { runWorkflowTick, startWorkflowRunner } from "@/lib/workflow/server/runner";
import type { TriggerInput } from "@/lib/workflow/server/trigger-config";
import { createWorkflowTrigger, runTriggerTick, setWorkflowTriggerEnabled } from "@/lib/workflow/server/triggers";
import { def, end, start, str } from "./core/helpers";

// 上海时间 2027-01-04（周一）10:00
const NOW = new Date("2027-01-04T02:00:00Z");
const MIN = 60_000;
const DAY = 86_400_000;
const at = (ms: number, from = NOW) => new Date(from.getTime() + ms);
const DEFINITION = def([start(["taskId", "from", "to", "scheduledAt"].map((key) => ({ key, type: str, required: false }))), end()], ["start>end"]);

let f: Fixture;
const ids: Record<string, string> = {};
let seq = 0;

const EDITOR = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "pms:view", "ai:use"];
before(async () => {
  f = await setupGateway([
    { key: "owner", perms: EDITOR, scopes: { pms: "SELF" } },
    { key: "worker", perms: EDITOR, scopes: { pms: "SELF" } },
    { key: "outsider", perms: EDITOR, scopes: { pms: "SELF" } },
    { key: "manager", perms: ["workflow:view", "workflow:manage"] },
    { key: "pm", perms: ["pms:view"], scopes: { pms: "SELF" } },
  ]);
  Object.assign(ids, f.ids);
  ids.project = (await db.project.create({ data: { code: "TRG", name: "触发项目", ownerId: ids.pm, status: "ACTIVE", members: { create: [{ userId: ids.pm, role: "owner" }, { userId: ids.worker, role: "member" }] } } })).id;
});
after(() => f.close());

const setApp = (key: string, enabled: boolean) => db.appSetting.upsert({ where: { key }, create: { key, enabled }, update: { enabled } });

beforeEach(async () => {
  await db.appSetting.deleteMany();
  await setApp("pms", true);
  await db.workflow.deleteMany();
  await db.workflowEvent.deleteMany();
  await db.aiActionDraft.deleteMany();
  await db.notification.deleteMany();
  await db.auditLog.deleteMany();
  await db.user.updateMany({ where: { isBot: false }, data: { active: true } });
});

/** 已发布、已启用的流程，运行身份默认是 worker（EDITOR 成员） */
async function flow(runAs = "worker", owner = "owner") {
  const wf = await db.workflow.create({ data: { name: `流程${++seq}`, ownerId: ids[owner], enabled: true, ...(runAs === owner ? {} : { members: { create: { userId: ids[runAs], role: "EDITOR" } } }) } });
  const v = await db.workflowVersion.create({ data: { workflowId: wf.id, version: 1, definitionJson: JSON.stringify(DEFINITION), contentHash: definitionHash(DEFINITION), runAsUserId: ids[runAs], submittedById: ids[runAs], status: "APPROVED" } });
  await db.workflow.update({ where: { id: wf.id }, data: { publishedVersionId: v.id } });
  return { id: wf.id, versionId: v.id, owner: ids[owner] };
}
type Flow = Awaited<ReturnType<typeof flow>>;
const addTrigger = async (w: Flow, input: TriggerInput, now = NOW) => (await createWorkflowTrigger(db, w.owner, w.id, input, now)).id;
const schedule = (w: Flow, config: Extract<TriggerInput, { kind: "SCHEDULE" }>["config"], now?: Date) => addTrigger(w, { kind: "SCHEDULE", config }, now);
const listen = (w: Flow, event: WorkflowEventType) => addTrigger(w, { kind: "EVENT", config: { event } });
const trigger = (id: string) => db.workflowTrigger.findUniqueOrThrow({ where: { id } });
const tick = (now = NOW) => runTriggerTick(db, now);
const runs = (workflowId?: string) => db.workflowRun.findMany({ where: { workflowId }, orderBy: { createdAt: "asc" }, include: { nodeRuns: true } });
const inputs = async (workflowId?: string) => (await runs(workflowId)).map((r) => JSON.parse(r.nodeRuns.find((n) => n.nodeId === "start")!.inputJson!));
const events = () => db.workflowEvent.findMany({ orderBy: { createdAt: "asc" } });
const eventTypes = async () => (await events()).map((e) => e.type);
const actions = async () => (await db.auditLog.findMany({ where: { entityType: "workflow" }, orderBy: { createdAt: "asc" } })).map((a) => a.action);
const notified = async () => (await db.notification.findMany({ where: { title: { contains: "工作流" } } })).map((n) => n.userId);
const pmActor = async () => (await loadToolContext(db, ids.pm))!.user as unknown as pms.ServiceActor;
const newTask = async (input: Partial<pms.TaskInput> = {}, projectId: string | null = ids.project) => {
  const actor = await pmActor();
  return db.$transaction((tx) => pms.createTask(tx, actor, projectId, { title: `任务${++seq}`, ...input }));
};
const edit = async (id: string, input: pms.TaskInput) => {
  const actor = await pmActor();
  return db.$transaction((tx) => pms.updateTask(tx, actor, id, input));
};

describe("定时触发", () => {
  it("到期只执行一次，运行用已发布版本与固定的运行身份；下一次按时区推进", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "DAILY", timeOfDay: "10:05" });
    const due = at(5 * MIN);
    assert.deepEqual([(await trigger(id)).nextRunAt, JSON.parse((await trigger(id)).configJson).timezone], [due, "Asia/Shanghai"]);
    await tick(at(4 * MIN));
    assert.equal((await runs()).length, 0);
    await tick(due);
    await tick(at(1000, due));
    const [r, ...rest] = await runs();
    assert.equal(rest.length, 0);
    assert.deepEqual([r.mode, r.triggerKind, r.versionId, r.runAsUserId, r.startedById, r.chainDepth, r.dedupKey], ["LIVE", "SCHEDULE", w.versionId, ids.worker, null, 0, `${id}:${due.toISOString()}`]);
    assert.deepEqual(await inputs(), [{ scheduledAt: due.toISOString() }]);
    const t = await trigger(id);
    assert.deepEqual([t.nextRunAt, t.lastStatus, t.lastError, t.lockedUntil], [at(DAY, due), "fired", null, null]);
    assert.deepEqual((await runWorkflowTick(db, due)).map((x) => x.status), ["SUCCEEDED"]);
  });

  it("一次、每周、间隔与其他时区的下一次时间；一次性计划执行后停用", async () => {
    const w = await flow();
    const next = async (config: Parameters<typeof schedule>[1]) => (await trigger(await schedule(w, config))).nextRunAt?.toISOString();
    assert.equal(await next({ schedule: "WEEKLY", weekdays: [3], timeOfDay: "09:00" }), "2027-01-06T01:00:00.000Z");
    assert.equal(await next({ schedule: "INTERVAL", intervalMinutes: 5 }), "2027-01-04T02:05:00.000Z");
    assert.equal(await next({ schedule: "DAILY", timeOfDay: "09:00", timezone: "America/New_York" }), "2027-01-04T14:00:00.000Z");
    await db.workflowTrigger.deleteMany();
    const once = await schedule(w, { schedule: "ONCE", runAt: "2027-01-04 10:01" });
    await tick(at(MIN));
    const t = await trigger(once);
    assert.deepEqual([(await runs()).length, t.enabled, t.nextRunAt, t.lastStatus], [1, false, null, "fired"]);
  });

  it("不合法的配置拒绝保存：间隔少于 5 分钟、时间已过、时区与事件不存在", async () => {
    const w = await flow();
    await assert.rejects(schedule(w, { schedule: "INTERVAL", intervalMinutes: 4 }), /不能少于 5 分钟/);
    await assert.rejects(schedule(w, { schedule: "ONCE", runAt: "2027-01-04 09:59" }), /已经过去/);
    await assert.rejects(schedule(w, { schedule: "ONCE", runAt: "明天" }), /执行时间不正确/);
    await assert.rejects(schedule(w, { schedule: "WEEKLY", weekdays: [], timeOfDay: "09:00" }), /至少选择一天/);
    await assert.rejects(schedule(w, { schedule: "DAILY", timeOfDay: "09:00", timezone: "Mars/Base" }), /时区不正确/);
    await assert.rejects(listen(w, "task.deleted" as WorkflowEventType), /不支持的事件/);
    await assert.rejects(createWorkflowTrigger(db, ids.outsider, w.id, { kind: "EVENT", config: { event: "task.created" } }), /不存在或无权访问/);
    assert.equal(await db.workflowTrigger.count(), 0);
  });

  it("停机错过的计划不补跑，记为 missed，从现在起继续", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "INTERVAL", intervalMinutes: 10 });
    const once = await schedule(w, { schedule: "ONCE", runAt: "2027-01-04 10:10" });
    await tick(at(35 * MIN));
    assert.equal((await runs()).length, 0);
    const t = await trigger(id);
    assert.deepEqual([t.lastStatus, t.nextRunAt, t.enabled], ["missed", at(40 * MIN), true]);
    assert.match(t.lastError!, /2027-01-04 10:10 的计划已错过/);
    assert.deepEqual([(await trigger(once)).lastStatus, (await trigger(once)).enabled], ["missed", false]);
    await tick(at(40 * MIN));
    assert.equal((await runs()).length, 1);
  });

  it("两个执行器同时抢占只有一个成功；被锁住的不取，锁过期后可以接手", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "DAILY", timeOfDay: "10:05" });
    const due = at(5 * MIN);
    await db.workflowTrigger.update({ where: { id }, data: { lockedUntil: at(1000, due) } });
    await tick(due);
    assert.equal((await runs()).length, 0);
    await Promise.all([tick(at(2000, due)), tick(at(2000, due))]);
    assert.equal((await runs()).length, 1);
    // 别的执行器读到的是旧的计划时间：去重键也不允许重复建运行
    await db.workflowTrigger.update({ where: { id }, data: { nextRunAt: due } });
    await tick(at(3000, due));
    assert.equal((await runs()).length, 1);
  });

  it("流程停用时不触发；重新启用后从现在起排，不算错过", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "DAILY", timeOfDay: "10:05" });
    const expired = await schedule(w, { schedule: "ONCE", runAt: "2020-01-01 10:00" }, new Date(0));
    await setWorkflowEnabled(db, w.owner, w.id, false);
    await tick(at(5 * MIN));
    await setWorkflowEnabled(db, w.owner, w.id, true);
    const t = await trigger(id);
    assert.ok(t.nextRunAt! > new Date());
    assert.deepEqual([(await runs()).length, t.lastStatus, t.enabled, (await trigger(expired)).enabled], [0, null, true, false]);
  });

  it("没有可用版本或内容被改过：不运行，触发器记下原因", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "INTERVAL", intervalMinutes: 5 });
    await db.workflowVersion.update({ where: { id: w.versionId }, data: { definitionJson: JSON.stringify({ ...DEFINITION, edges: [] }) } });
    await tick(at(5 * MIN));
    assert.deepEqual([(await runs()).length, (await trigger(id)).lastStatus, (await trigger(id)).nextRunAt], [0, "failed", at(10 * MIN)]);
  });

  it("接入执行器轮询，AI_WORKFLOW_RUNNER=off 一并关闭", async () => {
    const w = await flow();
    const id = await listen(w, "task.created");
    const task = await newTask();
    process.env.AI_WORKFLOW_RUNNER = "off";
    try {
      const timer = mock.method(globalThis, "setInterval");
      startWorkflowRunner({ client: db, intervalMs: 5, log: () => {} });
      assert.equal(timer.mock.callCount(), 0);
    } finally {
      mock.restoreAll();
      delete process.env.AI_WORKFLOW_RUNNER;
    }
    const stop = startWorkflowRunner({ client: db, intervalMs: 5, log: () => {} });
    try {
      await waitUntil(async () => (await runs(w.id))[0]?.status === "SUCCEEDED", "事件触发的运行执行完");
    } finally {
      stop();
    }
    assert.deepEqual([(await inputs())[0].taskId, (await trigger(id)).lastStatus], [task.id, "fired"]);
  });
});

describe("升级前停用过工作流的实例", () => {
  const LEFTOVER = { mode: "LIVE", triggerKind: "SCHEDULE", definitionJson: JSON.stringify(DEFINITION), startedById: null };
  const system = () => db.notification.findMany({ where: { type: "system" }, orderBy: { userId: "asc" } });
  const superAdmins = async () =>
    (await db.user.findMany({ where: { active: true, isBot: false }, include: { role: true }, orderBy: { id: "asc" } })).filter((u) => u.role.permissions.includes('"admin"')).map((u) => u.id);
  let boss: string;
  before(async () => {
    const role = await db.role.create({ data: { key: "legacy-admin", name: "超管", permissions: JSON.stringify(["admin"]), permVersion: 2 } });
    const user = (key: string, extra = {}) => db.user.create({ data: { email: `${key}@legacy.test`, name: key, passwordHash: "h", roleId: role.id, ...extra } });
    boss = (await user("boss")).id;
    await user("bot-admin", { isBot: true });
  });
  // 后面的用例要核对通知了谁，不能多出一个超级管理员
  after(() => db.role.update({ where: { key: "legacy-admin" }, data: { permissions: "[]" } }));

  it("首次轮询暂停全部触发器并通知超级管理员：到期的计划与积压的事件都不执行，开关记录保留", async () => {
    const w = await flow();
    const timed = await schedule(w, { schedule: "DAILY", timeOfDay: "10:05" });
    const listening = await listen(w, "task.created");
    await newTask();
    await setApp("workflow", false);
    await tick(at(5 * MIN));
    assert.deepEqual([(await runs()).length, (await trigger(timed)).enabled, (await trigger(listening)).enabled], [0, false, false]);
    assert.equal(await db.workflowEvent.count({ where: { processedAt: null } }), 0);
    const sent = await system();
    assert.deepEqual(sent.map((n) => n.userId), await superAdmins());
    assert.ok(sent.some((n) => n.userId === boss));
    assert.match(sent[0].body!, /2 个触发器/);
    assert.equal((await db.appSetting.findUniqueOrThrow({ where: { key: "workflow" } })).enabled, false);
    // 流程本身没有停用，仍可手动运行
    assert.equal((await db.workflow.findUniqueOrThrow({ where: { id: w.id } })).enabled, true);
  });

  it("只处理一次：之后人工启用的触发器照常执行，不重复通知；两个执行器同时发现也只通知一次", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "DAILY", timeOfDay: "10:05" });
    await setApp("workflow", false);
    await Promise.all([tick(), tick()]);
    const count = (await system()).length;
    assert.equal(count, (await superAdmins()).length);
    await setWorkflowTriggerEnabled(db, w.owner, w.id, id, true, NOW);
    await tick(at(5 * MIN));
    assert.deepEqual([(await runs()).length, (await trigger(id)).enabled, (await system()).length], [1, true, count]);
  });

  it("停用前由触发器排下的运行一并取消；手动发起的留着", async () => {
    const w = await flow();
    const run = (data: object) => db.workflowRun.create({ data: { workflowId: w.id, versionId: w.versionId, runAsUserId: ids.worker, ...LEFTOVER, ...data }, select: { id: true } });
    const queued = await run({});
    const waiting = await run({ status: "WAITING", triggerKind: "EVENT", nodeRuns: { create: { nodeId: "x", status: "WAITING", resumeAt: NOW } } });
    const manual = await run({ triggerKind: "MANUAL", startedById: ids.worker });
    await setApp("workflow", false);
    await tick();
    const status = async (r: { id: string }) => (await db.workflowRun.findUniqueOrThrow({ where: { id: r.id } })).status;
    assert.deepEqual([await status(queued), await status(waiting), await status(manual)], ["CANCELLED", "CANCELLED", "QUEUED"]);
    assert.equal((await db.workflowNodeRun.findFirstOrThrow({ where: { runId: waiting.id } })).status, "CANCELLED");
    assert.match((await system())[0].body!, /2 个/);
  });

  it("回退到旧版重新停用后再升级，会再暂停一次", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "DAILY", timeOfDay: "10:05" });
    await setApp("workflow", false);
    await tick();
    await setWorkflowTriggerEnabled(db, w.owner, w.id, id, true, NOW);
    await setApp("workflow", true);
    await nextClockTick();
    await setApp("workflow", false);
    await tick();
    assert.equal((await trigger(id)).enabled, false);
  });

  it("没有停用记录或记录为启用：触发器不受影响，不发通知", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "DAILY", timeOfDay: "10:05" });
    await tick();
    await setApp("workflow", true);
    await tick();
    assert.deepEqual([(await trigger(id)).enabled, (await system()).length], [true, 0]);
  });
});

describe("事件 Outbox", () => {
  it("创建、状态变更、负责人变更各触发一次；值没变或改其他字段不发", async () => {
    const [created, status, assignee] = [await flow(), await flow(), await flow()];
    await listen(created, "task.created");
    await listen(status, "task.status_changed");
    await listen(assignee, "task.assignee_changed");
    const t = await newTask();
    await edit(t.id, { status: "IN_PROGRESS" });
    await edit(t.id, { status: "IN_PROGRESS", title: "改标题" });
    await edit(t.id, { assigneeId: ids.worker });
    assert.deepEqual(await eventTypes(), ["task.created", "task.status_changed", "task.assignee_changed"]);
    // 事件只有 id 与变更字段，没有标题
    assert.ok((await events()).every((e) => e.actorId === ids.pm && !JSON.stringify(e).includes(t.title)));
    await tick();
    await tick();
    assert.deepEqual(await inputs(created.id), [{ event: "task.created", taskId: t.id }]);
    assert.deepEqual(await inputs(status.id), [{ event: "task.status_changed", taskId: t.id, from: "TODO", to: "IN_PROGRESS" }]);
    assert.deepEqual(await inputs(assignee.id), [{ event: "task.assignee_changed", taskId: t.id, from: null, to: ids.worker }]);
    assert.ok((await events()).every((e) => e.processedAt && e.attempts === 1));
  });

  it("业务事务回滚，事件一起消失", async () => {
    await listen(await flow(), "task.created");
    const actor = await pmActor();
    await assert.rejects(
      db.$transaction(async (tx) => {
        await pms.createTask(tx, actor, ids.project, { title: "回滚" });
        assert.equal(await tx.workflowEvent.count(), 1);
        throw new Error("业务失败");
      }),
      /业务失败/,
    );
    assert.equal(await db.workflowEvent.count(), 0);
  });

  it("没有启用的触发器或流程停用时不写事件；旧的停用记录不影响", async () => {
    await newTask();
    const w = await flow();
    const id = await listen(w, "task.created");
    await setWorkflowTriggerEnabled(db, w.owner, w.id, id, false);
    await newTask();
    await setWorkflowTriggerEnabled(db, w.owner, w.id, id, true);
    await setWorkflowEnabled(db, w.owner, w.id, false);
    await newTask();
    await setWorkflowEnabled(db, w.owner, w.id, true);
    assert.equal(await db.workflowEvent.count(), 0);
    await setApp("workflow", false);
    await newTask();
    assert.equal(await db.workflowEvent.count(), 1);
  });

  it("重复消费同一事件、两个执行器同时消费，都只建一个运行", async () => {
    await listen(await flow(), "task.created");
    await newTask();
    await Promise.all([tick(), tick()]);
    await db.workflowEvent.updateMany({ data: { processedAt: null } });
    await tick();
    assert.equal((await runs()).length, 1);
  });

  it("处理出错的事件最多试 5 次，不挡住后面的事件；处理完的保留 7 天", async () => {
    await listen(await flow(), "task.created");
    await db.workflowEvent.create({ data: { type: "task.assignee_changed", entityId: "x", changeJson: "坏数据", createdAt: at(-6 * DAY) } });
    const bad = await flow();
    await listen(bad, "task.assignee_changed");
    const t = await newTask();
    await db.workflowEvent.updateMany({ where: { changeJson: "坏数据" }, data: { entityId: t.id } });
    for (let i = 0; i < 7; i++) await tick();
    const rows = await events();
    assert.deepEqual(rows.map((e) => [e.type, e.attempts, !!e.processedAt]), [["task.assignee_changed", 5, false], ["task.created", 1, true]]);
    assert.equal((await runs()).length, 1);
    await db.workflowEvent.create({ data: { type: "task.created", entityId: t.id, createdAt: at(8 * DAY) } });
    await db.workflowEvent.updateMany({ where: { id: { in: rows.map((r) => r.id) } }, data: { createdAt: at(0) } });
    await tick(at(8 * DAY));
    assert.equal(await db.workflowEvent.count(), 1);
  });

  it("运行身份看不到的任务不触发，也不留下痕迹；缺 pms:view 时记下原因", async () => {
    const w = await flow("outsider");
    const id = await listen(w, "task.created");
    await newTask();
    await tick();
    assert.deepEqual([(await runs()).length, (await trigger(id)).lastStatus], [0, null]);
    const role = { where: { key: "r-outsider" } };
    await db.role.update({ ...role, data: { permissions: JSON.stringify(EDITOR.filter((p) => p !== "pms:view")) } });
    await newTask();
    await tick();
    await db.role.update({ ...role, data: { permissions: JSON.stringify(EDITOR) } });
    assert.deepEqual([(await runs()).length, (await trigger(id)).lastStatus, (await trigger(id)).enabled], [0, "failed", true]);
    assert.match((await trigger(id)).lastError!, /pms:view/);
  });

  it("AI 草稿创建任务也触发", async () => {
    await listen(await flow(), "task.created");
    const draft = await db.aiActionDraft.create({ data: { kind: "create_task", userId: ids.worker, payload: JSON.stringify({ title: "草稿任务", description: null, priority: "MEDIUM", dueDate: null, projectId: null, projectName: null }) } });
    assert.equal((await confirmDraft(db, draft.id, ids.worker)).error, null);
    await tick();
    assert.equal((await inputs())[0].event, "task.created");
  });
});

describe("防环", () => {
  /** 流程 w 的一次运行正在执行的节点 */
  async function nodeOf(w: Flow, chainDepth: number) {
    const run = await db.workflowRun.create({ data: { workflowId: w.id, versionId: w.versionId, definitionJson: "{}", mode: "LIVE", triggerKind: "EVENT", runAsUserId: ids.worker, status: "SUCCEEDED", chainDepth } });
    const node = await db.workflowNodeRun.create({ data: { runId: run.id, nodeId: "n" } });
    return { run, node };
  }
  /** 以某次运行的节点身份经网关执行动作，默认创建任务 */
  async function createFrom(w: Flow, chainDepth: number, action: "pms_create_task" | "pms_update_task" = "pms_create_task", args: Record<string, unknown> = { title: `流程建的任务${++seq}` }) {
    const { run, node } = await nodeOf(w, chainDepth);
    const ctx = await f.ctx("worker");
    ctx.source = "workflow";
    ctx.workflowRun = { runId: run.id, nodeRunId: node.id, workflowId: w.id, versionId: w.versionId, name: "流程", trigger: "event" };
    const result = (await runActionCall(ctx, action, args)) as { status: string; draftId: string };
    return { run, ...result };
  }

  it("流程造成的事件带来源与层数：不触发自己，触发别的流程", async () => {
    const [self, other] = [await flow(), await flow()];
    await listen(self, "task.created");
    await listen(other, "task.created");
    const r = await createFrom(self, 0);
    assert.equal(r.status, "executed");
    const [e] = await events();
    assert.deepEqual([e.originRunId, e.chainDepth], [r.run.id, 1]);
    await tick();
    assert.equal((await runs(self.id)).length, 1, "只有原来那次运行");
    assert.deepEqual((await runs(other.id)).map((x) => x.chainDepth), [1]);
  });

  it("第 3 层还能触发，它造成的事件不再触发", async () => {
    const [cause, other] = [await flow(), await flow()];
    await listen(other, "task.created");
    await createFrom(cause, 2);
    await tick();
    assert.deepEqual((await runs(other.id)).map((x) => x.chainDepth), [3]);
    await createFrom(cause, 3);
    assert.equal(await db.workflowEvent.count(), 1, "超过 3 层的事件不写");
    await db.workflowEvent.create({ data: { type: "task.created", entityId: (await newTask()).id, chainDepth: 4 } });
    const count = (await runs(other.id)).length;
    await db.workflowEvent.deleteMany({ where: { chainDepth: { lt: 4 } } });
    await tick();
    assert.equal((await runs(other.id)).length, count);
  });

  it("待拍板卡由人确认、自动执行被撤销，同样算流程造成的", async () => {
    const w = await flow();
    await listen(w, "task.status_changed");
    const task = async (assignee: string) => (await db.task.create({ data: { projectId: ids.project, no: 5000 + ++seq, title: "t", reporterId: ids.worker, assigneeId: ids[assignee] } })).id;
    // 改别人负责的任务是 L2，要等人确认
    const pending = await createFrom(w, 0, "pms_update_task", { taskId: await task("pm"), status: "IN_PROGRESS" });
    assert.equal(pending.status, "pending_confirmation");
    assert.equal((await confirmDraft(db, pending.draftId, ids.worker)).error, null);
    assert.deepEqual((await events()).map((e) => e.originRunId), [pending.run.id]);

    await db.workflowEvent.deleteMany();
    const done = await createFrom(w, 0, "pms_update_task", { taskId: await task("worker"), status: "IN_PROGRESS" });
    assert.equal(done.status, "executed");
    await undoActionDraft(db, done.draftId, ids.worker);
    assert.deepEqual((await events()).map((e) => e.originRunId), [done.run.id, done.run.id]);
  });
});

describe("运行身份失效", () => {
  const leave = (user: string) => db.user.update({ where: { id: ids[user] }, data: { active: false } });

  for (const kind of ["SCHEDULE", "EVENT"] as const) {
    it(`${kind}：离职后停用全部触发器与流程，通知所有者，写 trigger_auto_disabled`, async () => {
      const w = await flow();
      const a = kind === "SCHEDULE" ? await schedule(w, { schedule: "INTERVAL", intervalMinutes: 5 }) : await listen(w, "task.created");
      const b = await listen(w, "task.created");
      await newTask();
      if (kind === "SCHEDULE") await db.workflowEvent.deleteMany();
      await leave("worker");
      await db.auditLog.deleteMany();
      await tick(at(5 * MIN));
      assert.deepEqual([(await trigger(a)).enabled, (await trigger(b)).enabled], [false, false]);
      assert.equal((await db.workflow.findUniqueOrThrow({ where: { id: w.id } })).enabled, false);
      assert.deepEqual([await actions(), await notified(), (await runs()).length], [["trigger_auto_disabled"], [ids.owner], 0]);
    });
  }

  it("排队后、执行前失效：执行器停用触发器", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "INTERVAL", intervalMinutes: 5 });
    await tick(at(5 * MIN));
    await db.workflowMember.deleteMany({ where: { workflowId: w.id } });
    assert.deepEqual((await runWorkflowTick(db, at(5 * MIN))).map((r) => r.status), ["FAILED"]);
    assert.equal((await trigger(id)).enabled, false);
  });

  it("失效的就是所有者：通知 workflow:manage 持有者", async () => {
    const w = await flow("owner");
    await schedule(w, { schedule: "INTERVAL", intervalMinutes: 5 });
    await leave("owner");
    await tick(at(5 * MIN));
    assert.deepEqual((await notified()).sort(), [ids.manager, ids.admin].sort());
  });

  it("手动重新启用触发器写 workflow / enable 审计，并从现在起排期", async () => {
    const w = await flow();
    const id = await schedule(w, { schedule: "INTERVAL", intervalMinutes: 5 });
    await db.workflowTrigger.update({ where: { id }, data: { enabled: false } });
    await db.auditLog.deleteMany();
    await setWorkflowTriggerEnabled(db, ids.manager, w.id, id, true, at(DAY));
    const row = await db.auditLog.findFirstOrThrow({ where: { entityType: "workflow", entityId: w.id } });
    assert.deepEqual([row.action, row.userId, (await trigger(id)).nextRunAt], ["enable", ids.manager, at(DAY + 5 * MIN)]);
    await assert.rejects(setWorkflowTriggerEnabled(db, ids.outsider, w.id, id, false), /不存在或无权访问/);
  });
});

describe("Orca 写入的任务变更", () => {
  let bot: { id: string; userId: string };
  let repoId: string;
  before(async () => {
    await setApp("orca", true);
    const node = await db.orcaBridgeNode.create({ data: { name: "节点", tokenHash: "trg", tokenPrefix: "oa_orca_trg", platform: "win32", lastSyncedAt: new Date(), createdById: ids.admin } });
    await ingestBridgeSyncV3(db, node, buildV3Payloads().windows, new Date());
    const row = await db.orcaBot.findFirstOrThrow({ where: { instanceId: { not: null } } });
    bot = { id: row.id, userId: (await ensureOrcaBotVirtualUser(db, row)).userId };
    repoId = (await db.orcaRepo.findFirstOrThrow()).id;
  });

  async function orcaTask(status: "TODO" | "IN_PROGRESS") {
    const task = await db.task.create({ data: { projectId: ids.project, no: 9000 + ++seq, title: `研发${seq}`, status, reporterId: ids.pm, assigneeId: bot.userId } });
    await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: ids.project, targetRepoId: repoId, assignedBotId: bot.id, baseBranch: "main", workBranch: "oa-x", workMode: "WORKER_DIRECT", status: "DEVELOPING" } });
    const complete = (commandType: string, result: Record<string, unknown>) => handleTaskCommandComplete(db, { id: `c${seq}`, taskId: task.id, projectId: ids.project, commandType, payloadJson: "{}", requestedById: ids.pm, host: null }, result);
    return { id: task.id, complete };
  }

  it("研发完成推进到待验收、合并推进到完成，各触发一次", async () => {
    const w = await flow();
    await listen(w, "task.status_changed");
    const t = await orcaTask("IN_PROGRESS");
    await t.complete("task.changes_requested", { prNumber: 7, qaVerdict: "PASS" });
    await tick();
    await t.complete("task.merge_requested", { worktreeCleaned: true });
    await t.complete("task.merge_requested", { worktreeCleaned: true });
    await tick();
    assert.deepEqual((await inputs(w.id)).map((x) => [x.taskId, x.from, x.to]), [[t.id, "IN_PROGRESS", "REVIEW"], [t.id, "REVIEW", "DONE"]]);
  });

  it("Bot 退出项目清空负责人时触发；运行身份看不到这个 Bot 就只看到引入人", async () => {
    const w = await flow();
    await listen(w, "task.assignee_changed");
    const t = await orcaTask("TODO");
    await db.projectOrcaBot.upsert({ where: { projectId_botId: { projectId: ids.project, botId: bot.id } }, create: { projectId: ids.project, botId: bot.id, createdById: ids.pm }, update: {} });
    await cascadeBotLeavesProject(db, { projectId: ids.project, botId: bot.id, actorId: ids.pm, reason: "grant_revoked" });
    assert.ok((await events()).some((e) => e.entityId === t.id && JSON.parse(e.changeJson).from === bot.userId));
    await tick();
    const seen = (await inputs(w.id)).find((x) => x.taskId === t.id)!;
    assert.equal(seen.to, null);
    assert.notEqual(seen.from, null);
    assert.ok(!JSON.stringify(await inputs(w.id)).includes(bot.userId), "不含 Bot 的用户 id");
  });

  it("引入人把任务交给自己带来的私有 Bot：看不到 Bot 的身份不触发", async () => {
    const w = await flow();
    await listen(w, "task.assignee_changed");
    await db.projectOrcaBot.upsert({ where: { projectId_botId: { projectId: ids.project, botId: bot.id } }, create: { projectId: ids.project, botId: bot.id, createdById: ids.pm }, update: {} });
    const t = await newTask({ assigneeId: ids.pm });
    await db.$transaction((tx) => emitWorkflowEvent(tx, { type: "task.assignee_changed", entityId: t.id, from: ids.pm, to: bot.userId, actorId: ids.pm }));
    await tick();
    assert.equal((await runs(w.id)).length, 0);
  });
});
