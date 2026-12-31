// 工作流 v2 #108：每月与 cron 定时、事件条件、固定输入、触发历史
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";
import { db } from "@/lib/db";
import { emitWorkflowEvent } from "@/lib/workflow/server/events";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { runWorkflowMaintenance } from "@/lib/workflow/server/retention";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { upcomingTimes, type TriggerInput } from "@/lib/workflow/server/trigger-config";
import { createWorkflowTrigger, deleteWorkflowTrigger, listTriggerHistory, listWorkflowTriggers, loadTriggerFormOptions, runTriggerTick, updateWorkflowTrigger } from "@/lib/workflow/server/triggers";
import { cronProblem, monthlyCron, nextCronTimes } from "@/lib/workflow/core/cron";
import { def, end, num, start, str } from "./core/helpers";

const NOW = new Date("2027-01-04T02:00:00Z"); // 上海 2027-01-04（周一）10:00
const MIN = 60_000;
const DAY = 86_400_000;
const at = (ms: number, from = NOW) => new Date(from.getTime() + ms);
const times = (expr: string, tz: string, from: string, n = 5) => nextCronTimes(expr, tz, new Date(from), n).map((d) => d.toISOString().slice(0, 16));
const NY = "America/New_York";

describe("cron 与每月", () => {
  it("每月 31 日跳过小月；最后一天在平年、闰年 2 月都正确", () => {
    assert.deepEqual(times(monthlyCron("09:00", 31), "Asia/Shanghai", "2027-01-04T02:00:00Z"), ["2027-01-31T01:00", "2027-03-31T01:00", "2027-05-31T01:00", "2027-07-31T01:00", "2027-08-31T01:00"]);
    assert.deepEqual(times(monthlyCron("09:00", "last"), "UTC", "2028-01-31T10:00:00Z", 2), ["2028-02-29T09:00", "2028-03-31T09:00"]);
    assert.deepEqual(times(monthlyCron("09:00", "last"), "UTC", "2027-01-31T10:00:00Z", 2), ["2027-02-28T09:00", "2027-03-31T09:00"]);
  });

  it("夏令时开始：落在跳过时段的时间顺延，不漏；半小时夏令时同样", () => {
    assert.deepEqual(times("30 2 * * *", NY, "2027-03-13T12:00:00Z", 2), ["2027-03-14T07:30", "2027-03-15T06:30"]);
    assert.deepEqual(times("30 1-3 * * *", NY, "2027-03-14T05:20:00Z", 3), ["2027-03-14T06:30", "2027-03-14T07:30", "2027-03-15T05:30"]);
    assert.deepEqual(times("0 2 * * *", "Australia/Lord_Howe", "2027-10-01T16:00:00Z", 2), ["2027-10-02T15:30", "2027-10-03T15:00"]);
  });

  it("夏令时结束：重复的一小时里定点只跑一次，每半小时的照常跑", () => {
    assert.deepEqual(times("30 1 * * *", NY, "2027-11-06T12:00:00Z", 2), ["2027-11-07T05:30", "2027-11-08T06:30"]);
    // 从刚触发过的那一刻继续算，也不会在第二个 1:30 再跑
    assert.deepEqual(times("30 1 * * *", NY, "2027-11-07T05:30:00Z", 1), ["2027-11-08T06:30"]);
    assert.deepEqual(times("*/30 * * * *", NY, "2027-11-07T05:10:00Z", 4), ["2027-11-07T05:30", "2027-11-07T06:00", "2027-11-07T06:30", "2027-11-07T07:00"]);
  });

  it("只接受 5 段；间隔少于 5 分钟、永远不会执行、随机写法都拒绝", () => {
    for (const ok of ["*/5 * * * *", "0 9 * * 1-5", "0 9 L * *", "0 0 29 2 *", "0 9 * * MON,THU", "0,55 9 * * *"]) assert.equal(cronProblem(ok), null, ok);
    for (const bad of ["", "0 9 * *", "0 0 9 * * *", "@daily", "61 * * * *", "H 9 * * *", "H(0-9) 9 * * *", "0 9 * * abc"]) assert.match(cronProblem(bad) ?? "", /cron/, bad);
    for (const fast of ["* * * * *", "*/4 * * * *", "0,3 9 * * *", "0,58 * * * *", "0,58 23,0 * * *"]) assert.match(cronProblem(fast) ?? "", /不能少于 5 分钟/, fast);
    assert.match(cronProblem("0 0 31 2 *") ?? "", /cron|不会执行/);
  });

  it("接下来 5 次：各种频率都能预览，一次性的只有一次", () => {
    const preview = (c: Parameters<typeof upcomingTimes>[0]) => upcomingTimes(c, NOW).map((d) => d.toISOString().slice(0, 16));
    assert.deepEqual(preview({ schedule: "MONTHLY", day: 1, timeOfDay: "09:00", timezone: "Asia/Shanghai" }), ["2027-02-01T01:00", "2027-03-01T01:00", "2027-04-01T01:00", "2027-05-01T01:00", "2027-06-01T01:00"]);
    assert.deepEqual(preview({ schedule: "INTERVAL", intervalMinutes: 30, timezone: "UTC" }), ["2027-01-04T02:30", "2027-01-04T03:00", "2027-01-04T03:30", "2027-01-04T04:00", "2027-01-04T04:30"]);
    assert.equal(preview({ schedule: "CRON", expression: "0 9 * * 1", timezone: "Asia/Shanghai" }).length, 5);
    assert.equal(preview({ schedule: "ONCE", runAt: at(MIN).toISOString(), timezone: "UTC" }).length, 1);
  });
});

let f: Fixture;
const ids: Record<string, string> = {};
let seq = 0;
const EDITOR = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "pms:view"];
const OPTIONAL = ["event", "taskId", "from", "to", "scheduledAt", "topic"].map((key) => ({ key, type: str, required: false }));

before(async () => {
  f = await setupGateway([
    { key: "owner", perms: EDITOR, scopes: { pms: "SELF" } },
    { key: "worker", perms: EDITOR, scopes: { pms: "SELF" } },
    { key: "viewer", perms: ["workflow:view"] },
    { key: "outsider", perms: EDITOR, scopes: { pms: "SELF" } },
    { key: "manager", perms: ["workflow:view", "workflow:manage"] },
  ]);
  Object.assign(ids, f.ids);
  for (const code of ["TA", "TB"]) ids[code] = (await db.project.create({ data: { code, name: `项目${code}`, ownerId: ids.worker, status: "ACTIVE", members: { create: { userId: ids.worker, role: "owner" } } } })).id;
});
after(() => f.close());
beforeEach(async () => {
  await db.appSetting.deleteMany();
  await db.workflow.deleteMany();
  await db.workflowEvent.deleteMany();
  await db.task.deleteMany();
});

type Fields = Parameters<typeof start>[0];
async function addVersion(workflowId: string, version: number, fields: Fields, runAs = "worker") {
  const d = def([start(fields), end()], ["start>end"]);
  const v = await db.workflowVersion.create({ data: { workflowId, version, definitionJson: JSON.stringify(d), contentHash: definitionHash(d), runAsUserId: ids[runAs], submittedById: ids[runAs], status: "APPROVED" } });
  await db.workflow.update({ where: { id: workflowId }, data: { publishedVersionId: v.id } });
}
async function flow(fields: Fields = OPTIONAL, runAs = "worker") {
  const members = [{ userId: ids.worker, role: "EDITOR" }, { userId: ids.viewer, role: "VIEWER" }, ...(runAs === "outsider" ? [{ userId: ids.outsider, role: "EDITOR" }] : [])];
  const { id } = await db.workflow.create({ data: { name: `流程${++seq}`, ownerId: ids.owner, enabled: true, members: { create: members } } });
  await addVersion(id, 1, fields, runAs);
  return id;
}
const add = async (w: string, input: TriggerInput) => (await createWorkflowTrigger(db, ids.owner, w, input, NOW)).id;
type Conditions = Extract<TriggerInput, { kind: "EVENT" }>["conditions"];
const listen = (w: string, event: "task.created" | "task.status_changed" | "task.assignee_changed", conditions?: Conditions, fixedInput?: Record<string, unknown>) => add(w, { kind: "EVENT", config: { event }, conditions, fixedInput });
const every5 = (w: string, fixedInput?: Record<string, unknown>) => add(w, { kind: "SCHEDULE", config: { schedule: "INTERVAL", intervalMinutes: 5 }, fixedInput });
const tick = (now = NOW) => runTriggerTick(db, now);
const trigger = (id: string) => db.workflowTrigger.findUniqueOrThrow({ where: { id } });
const runs = (workflowId: string) => db.workflowRun.findMany({ where: { workflowId }, orderBy: { createdAt: "asc" }, include: { nodeRuns: true } });
const inputs = async (w: string) => (await runs(w)).map((r) => JSON.parse(r.nodeRuns.find((n) => n.nodeId === "start")!.inputJson!));
const history = (w: string) => db.workflowTriggerHistory.findMany({ where: { workflowId: w }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const statuses = async (w: string) => (await history(w)).map((h) => h.status);
const task = (data: object = {}) => db.task.create({ data: { projectId: ids.TA, no: ++seq, title: `任务${seq}`, reporterId: ids.worker, ...data } });
const emit = (type: "task.status_changed" | "task.assignee_changed", entityId: string, from: string | null, to: string | null) => db.$transaction((tx) => emitWorkflowEvent(tx, { type, entityId, actorId: ids.worker, from, to }));
const created = (entityId: string) => db.$transaction((tx) => emitWorkflowEvent(tx, { type: "task.created", entityId, actorId: ids.worker }));

describe("每月与 cron 触发器", () => {
  it("保存后按计划触发并推进到下一次", async () => {
    const w = await flow();
    const monthly = await add(w, { kind: "SCHEDULE", config: { schedule: "MONTHLY", day: "last", timeOfDay: "09:00" } });
    const cron = await add(w, { kind: "SCHEDULE", config: { schedule: "CRON", expression: " 0  9 * * 1 " } });
    assert.equal((await trigger(monthly)).nextRunAt?.toISOString(), "2027-01-31T01:00:00.000Z");
    assert.equal((await trigger(cron)).nextRunAt?.toISOString(), "2027-01-11T01:00:00.000Z");
    await tick(new Date("2027-01-11T01:00:05Z"));
    assert.deepEqual([(await inputs(w)).length, (await trigger(cron)).nextRunAt?.toISOString()], [1, "2027-01-18T01:00:00.000Z"]);
    const items = await listWorkflowTriggers(db, ids.viewer, w);
    assert.deepEqual(items.map((t) => t.config), [{ schedule: "MONTHLY", day: "last", timeOfDay: "09:00", timezone: "Asia/Shanghai" }, { schedule: "CRON", expression: "0 9 * * 1", timezone: "Asia/Shanghai" }]);
  });

  it("不合法的拒绝保存", async () => {
    const w = await flow();
    const cron = (expression: string) => add(w, { kind: "SCHEDULE", config: { schedule: "CRON", expression } });
    await assert.rejects(cron("*/3 * * * *"), /不能少于 5 分钟/);
    await assert.rejects(cron("0 0 31 2 *"), /cron|不会执行/);
    for (const day of [0, 32]) await assert.rejects(add(w, { kind: "SCHEDULE", config: { schedule: "MONTHLY", day, timeOfDay: "09:00" } }), /1–31/);
    assert.equal(await db.workflowTrigger.count(), 0);
  });
});

describe("事件条件", () => {
  it("全部成立才触发；不成立只记历史，不改「上次」", async () => {
    const w = await flow();
    const id = await listen(w, "task.status_changed", [{ field: "to", op: "eq", value: "DONE" }, { field: "projectId", op: "eq", value: ids.TA }, { field: "title", op: "contains", value: "发布" }]);
    const hit = await task({ title: "准备发布", status: "DONE" });
    const cases: [string, string][] = [[(await task({ title: "准备发布", projectId: ids.TB, status: "DONE" })).id, "DONE"], [(await task({ title: "别的", status: "DONE" })).id, "DONE"], [hit.id, "REVIEW"]];
    for (const [taskId, to] of cases) await emit("task.status_changed", taskId, "TODO", to);
    await tick();
    assert.deepEqual([(await runs(w)).length, await statuses(w), (await trigger(id)).lastStatus], [0, ["unmet", "unmet", "unmet"], null]);
    await emit("task.status_changed", hit.id, "TODO", "DONE");
    await tick();
    assert.deepEqual(await inputs(w), [{ event: "task.status_changed", taskId: hit.id, from: "TODO", to: "DONE" }]);
  });

  it("不等于、为空、不为空、不包含；没有条件的照常触发", async () => {
    const t = await task({ title: "改版", priority: "HIGH", assigneeId: null });
    const yes: Conditions[] = [[], [{ field: "priority", op: "neq", value: "LOW" }], [{ field: "assigneeId", op: "empty" }], [{ field: "projectId", op: "not_empty" }], [{ field: "title", op: "not_contains", value: "发布" }], [{ field: "assigneeId", op: "neq", value: ids.owner }]];
    const no: Conditions[] = [[{ field: "priority", op: "eq", value: "LOW" }], [{ field: "assigneeId", op: "not_empty" }], [{ field: "projectId", op: "empty" }], [{ field: "assigneeId", op: "eq", value: ids.owner }]];
    const flows: [string, number][] = [];
    for (const [list, expected] of [[yes, 1], [no, 0]] as const) for (const c of list) { const w = await flow(); await listen(w, "task.created", c); flows.push([w, expected]); }
    await created(t.id);
    await tick();
    for (const [w, expected] of flows) assert.equal((await runs(w)).length, expected);
  });

  it("只收结构化的字段、关系、值：表达式、不属于这个事件的字段、不适用的关系都拒绝", async () => {
    const w = await flow();
    const bad = [{ expression: "event.to == 'DONE'" }, { field: "to", op: "eq", value: "DONE", when: "true" }, { field: "description", op: "contains", value: "x" }, { field: "title", op: "matches", value: ".*" }, { field: "status", op: "contains", value: "DO" }, { field: "status", op: "eq", value: "GONE" }, { field: "projectId", op: "eq" }, { field: "title", op: "contains", value: " " }];
    for (const c of bad) await assert.rejects(listen(w, "task.status_changed", [c] as never), /条件/, JSON.stringify(c));
    await assert.rejects(listen(w, "task.created", [{ field: "to", op: "eq", value: "DONE" }]), /条件/);
    await assert.rejects(listen(w, "task.created", Array.from({ length: 11 }, () => ({ field: "projectId" as const, op: "empty" as const }))), /条件/);
    assert.equal(await db.workflowTrigger.count(), 0);
  });

  it("库里的条件无法识别时不触发，记为失败", async () => {
    const w = await flow();
    const id = await listen(w, "task.created");
    await db.workflowTrigger.update({ where: { id }, data: { conditionsJson: '[{"field":"x"}]' } });
    await created((await task()).id);
    await tick();
    assert.deepEqual([(await runs(w)).length, await statuses(w), (await listWorkflowTriggers(db, ids.owner, w))[0].config], [0, ["failed"], null]);
  });
});

describe("升级前的事件触发器", () => {
  it("eventType 为空的按 configJson 继续触发；编辑后补上 eventType", async () => {
    const w = await flow();
    const id = (await db.workflowTrigger.create({ data: { workflowId: w, kind: "EVENT", configJson: '{"event":"task.created"}', createdById: ids.owner } })).id;
    const t = await task();
    await created(t.id);
    await emit("task.status_changed", t.id, "TODO", "DONE");
    assert.equal(await db.workflowEvent.count(), 1, "没人听的事件不写");
    await tick();
    assert.deepEqual(await inputs(w), [{ event: "task.created", taskId: t.id }]);
    assert.deepEqual((await listWorkflowTriggers(db, ids.owner, w))[0].config, { event: "task.created" });
    await updateWorkflowTrigger(db, ids.owner, w, id, { kind: "EVENT", config: { event: "task.status_changed" } }, NOW);
    assert.deepEqual([(await trigger(id)).eventType, (await trigger(id)).configJson], ["task.status_changed", '{"event":"task.status_changed"}']);
    await updateWorkflowTrigger(db, ids.owner, w, id, { kind: "SCHEDULE", config: { schedule: "DAILY", timeOfDay: "09:00" } }, NOW);
    assert.deepEqual([(await trigger(id)).eventType, (await trigger(id)).conditionsJson], [null, null]);
  });
});

describe("固定输入", () => {
  const FIELDS = [...OPTIONAL.slice(0, 5), { key: "topic", type: str, required: true }, { key: "count", type: num, required: false }];

  it("和系统字段一起传入，运行成功", async () => {
    const w = await flow(FIELDS);
    await every5(w, { topic: "周报", count: 3 });
    const due = at(5 * MIN);
    await tick(due);
    assert.deepEqual(await inputs(w), [{ topic: "周报", count: 3, scheduledAt: due.toISOString() }]);
    assert.deepEqual((await runWorkflowTick(db, due)).map((r) => r.status), ["SUCCEEDED"]);
  });

  it("保存时按已发布版本的开始节点校验：缺必填、类型不符、没有的字段、系统字段", async () => {
    const w = await flow(FIELDS);
    await assert.rejects(every5(w), /topic 为必填/);
    await assert.rejects(every5(w, { topic: "a", count: "3" }), /count 应为/);
    await assert.rejects(every5(w, { topic: "a", other: 1 }), /没有输入 other/);
    for (const key of ["event", "taskId", "scheduledAt"]) await assert.rejects(every5(w, { topic: "a", [key]: "x" }), new RegExp(`系统字段 ${key}`));
    await assert.rejects(listen(w, "task.status_changed", [], { topic: "a", to: "DONE" }), /系统字段 to/);
    assert.equal(await db.workflowTrigger.count(), 0);
    // 必填的由系统传入时不要求再填
    await every5(await flow([{ key: "scheduledAt", type: str, required: true }]));
    await assert.rejects(listen(await flow([{ key: "scheduledAt", type: str, required: true }]), "task.created"), /scheduledAt 为必填/);
  });

  it("流程改版后不再满足：列表给出原因；补齐后消失", async () => {
    const w = await flow(FIELDS);
    const id = await every5(w, { topic: "周报" });
    const problems = async () => (await listWorkflowTriggers(db, ids.viewer, w))[0].inputProblems;
    assert.deepEqual(await problems(), []);
    await addVersion(w, 2, [...FIELDS, { key: "dept", type: str, required: true }]);
    assert.match((await problems()).join(), /dept 为必填/);
    await updateWorkflowTrigger(db, ids.owner, w, id, { kind: "SCHEDULE", config: { schedule: "INTERVAL", intervalMinutes: 5 }, fixedInput: { topic: "周报", dept: "研发" } }, NOW);
    const [item] = await listWorkflowTriggers(db, ids.viewer, w);
    assert.deepEqual([item.inputProblems, item.fixedInput], [[], { topic: "周报", dept: "研发" }]);
  });
});

describe("触发历史", () => {
  it("已触发、已错过、重复、失败各写一行，已触发与重复关联运行", async () => {
    const w = await flow();
    const id = await every5(w);
    const due = at(5 * MIN);
    await tick(due);
    await db.workflowTrigger.update({ where: { id }, data: { nextRunAt: due } });
    await tick(at(1000, due));
    await tick(at(30 * MIN));
    await db.workflowVersion.updateMany({ data: { status: "REJECTED" } });
    await tick(at(35 * MIN));
    const [run] = await runs(w);
    assert.deepEqual((await history(w)).map((h) => [h.status, h.runId, h.scheduledAt?.toISOString()]), [
      ["fired", run.id, due.toISOString()],
      ["duplicate", run.id, due.toISOString()],
      ["missed", null, at(10 * MIN).toISOString()],
      ["failed", null, at(35 * MIN).toISOString()],
    ]);
  });

  it("与运行同一事务：历史写不进去时运行也不留下，恢复后不丢", async () => {
    const w = await flow();
    await listen(w, "task.created");
    await created((await task()).id);
    await db.$executeRawUnsafe(`CREATE TRIGGER block_history BEFORE INSERT ON "WorkflowTriggerHistory" BEGIN SELECT RAISE(ABORT, 'blocked'); END`);
    try {
      await tick();
      assert.equal((await runs(w)).length, 0);
    } finally {
      await db.$executeRawUnsafe(`DROP TRIGGER block_history`);
    }
    await tick();
    assert.deepEqual([(await runs(w)).length, await statuses(w)], [1, ["fired"]]);
  });

  it("运行身份看不到的任务不留历史；历史里不带任务", async () => {
    const hidden = await flow(OPTIONAL, "outsider");
    const seen = await flow();
    await listen(hidden, "task.created", [{ field: "title", op: "contains", value: "没有" }]);
    await listen(seen, "task.created");
    const t = await task();
    await created(t.id);
    await tick();
    assert.deepEqual([await statuses(hidden), await statuses(seen)], [[], ["fired"]]);
    assert.ok(!JSON.stringify(await listTriggerHistory(db, ids.viewer, seen)).includes(t.id));
  });

  it("能看流程的人可见，其他人与只有 workflow:manage 的人不可见；分页；触发器删除后仍在", async () => {
    const w = await flow();
    const id = await every5(w);
    await tick(at(5 * MIN));
    await deleteWorkflowTrigger(db, ids.owner, w, id);
    for (const who of ["outsider", "manager"]) await assert.rejects(listTriggerHistory(db, ids[who], w), /无权访问/);
    const { items, nextCursor } = await listTriggerHistory(db, ids.viewer, w);
    assert.deepEqual([items.map((h) => [h.status, h.kind, h.runId]), nextCursor], [[["fired", "SCHEDULE", (await runs(w))[0].id]], null]);

    await db.workflowTriggerHistory.createMany({ data: Array.from({ length: 35 }, () => ({ workflowId: w, triggerId: id, kind: "SCHEDULE", status: "missed", createdAt: NOW })) });
    const first = await listTriggerHistory(db, ids.viewer, w);
    const second = await listTriggerHistory(db, ids.viewer, w, first.nextCursor);
    assert.deepEqual([first.items.length, second.items.length, second.nextCursor], [30, 6, null]);
    assert.equal(new Set([...first.items, ...second.items].map((h) => h.id)).size, 36);
    // 别的流程的游标翻不到这里的历史
    const other = await flow();
    assert.deepEqual((await listTriggerHistory(db, ids.viewer, other, first.nextCursor)).items, []);
  });

  it("保留 90 天，条件不成立保留 7 天", async () => {
    const w = await flow();
    const row = (status: string, days: number) => ({ workflowId: w, triggerId: "t", kind: "EVENT", status, createdAt: at(-days * DAY) });
    await db.workflowTriggerHistory.createMany({ data: [row("fired", 91), row("fired", 89), row("unmet", 8), row("unmet", 6), row("missed", 8)] });
    await runWorkflowMaintenance(db, NOW, () => {});
    assert.deepEqual((await statuses(w)).sort(), ["fired", "missed", "unmet"]);
  });
});

describe("表单可选项", () => {
  it("只给能看流程的人；项目按本人的数据范围", async () => {
    const w = await flow();
    const names = async (who: string) => (await loadTriggerFormOptions(db, ids[who], w)).projects.map((p) => p.name).sort();
    assert.deepEqual([await names("worker"), await names("viewer"), await names("owner")], [["项目TA", "项目TB"], [], []]);
    await assert.rejects(loadTriggerFormOptions(db, ids.outsider, w), /无权访问/);
  });
});
