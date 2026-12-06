// 独立任务（Task.projectId 为空）：数据库可以保存；只面向项目内任务的入口把它当作不存在；回滚脚本把它挂回「个人待办」项目
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { getTaskHref } from "@/lib/pms/links";
import { parkIndependentTasks } from "@/lib/pms/park-independent-tasks";
import { ensurePersonalTodoProject, findPersonalTodoProject, personalTodoCode } from "@/lib/pms/personal";
import * as pms from "@/lib/pms/service";
import { IN_PROJECT } from "@/lib/pms/task-project";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 8, minute));
const task = (id: string) => db.task.findUniqueOrThrow({ where: { id } });
const actor = async (key: string) => (await f.ctx(key)).user;

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: ["pms:view", "pms:write", "ai:use"] },
    { key: "bob", perms: ["pms:view", "pms:write", "ai:use"] },
  ]);
  Object.assign(ids, f.ids);
  const project = await db.project.create({
    data: {
      code: "P-A",
      name: "官网改版",
      ownerId: ids.alice,
      status: "ACTIVE",
      taskTypesReady: true,
      members: { create: [{ userId: ids.alice, role: "owner" }, { userId: ids.bob, role: "member" }] },
      taskTypes: { create: [{ name: "需求" }] },
      milestones: { create: [{ name: "一期" }] },
    },
    include: { taskTypes: true, milestones: true },
  });
  ids.project = project.id;
  ids.type = project.taskTypes[0].id;
  ids.milestone = project.milestones[0].id;
  ids.inProject = (await db.task.create({ data: { projectId: ids.project, no: 1, title: "项目内任务", reporterId: ids.alice, assigneeId: ids.alice, createdAt: at(0) } })).id;

  ids.solo = (
    await db.task.create({
      data: {
        no: 1,
        title: "独立任务",
        reporterId: ids.alice,
        assigneeId: ids.alice,
        sourceConversationId: "conv-1",
        sourceMessageId: "msg-1",
        createdAt: at(1),
        collaborators: { create: [{ userId: ids.bob }] },
      },
    })
  ).id;
  ids.soloChild = (await db.task.create({ data: { no: 2, title: "独立任务的子任务", reporterId: ids.bob, parentId: ids.solo, createdAt: at(2) } })).id;
  ids.bobSolo = (await db.task.create({ data: { no: 1, title: "带着别的项目的类型与里程碑", reporterId: ids.bob, typeId: ids.type, milestoneId: ids.milestone, createdAt: at(3) } })).id;
  ids.strayChild = (await db.task.create({ data: { no: 7, title: "父任务在项目里的独立子任务", reporterId: ids.bob, parentId: ids.inProject, createdAt: at(4) } })).id;
  ids.log = (await db.timeLog.create({ data: { taskId: ids.solo, userId: ids.bob, hours: 1 } })).id;
});

after(() => f.close());

describe("独立任务的存储与链接", () => {
  it("projectId 可以为空，新列取默认值；独立任务的编号不受项目内唯一约束限制", async () => {
    const solo = await db.task.findUniqueOrThrow({ where: { id: ids.solo }, include: { project: true, collaborators: true } });
    assert.equal(solo.projectId, null);
    assert.equal(solo.project, null);
    assert.deepEqual([solo.ext, solo.sourceVisible, solo.sourceConversationId, solo.sourceMessageId], ["{}", true, "conv-1", "msg-1"]);
    assert.deepEqual(solo.collaborators.map((c) => c.userId), [ids.bob]);
    const inProject = await task(ids.inProject);
    assert.deepEqual([inProject.ext, inProject.sourceVisible, inProject.sourceConversationId, inProject.sourceMessageId], ["{}", true, null, null]);
    assert.equal((await task(ids.bobSolo)).no, solo.no, "两个独立任务可以有相同的编号");
    await assert.rejects(db.task.create({ data: { projectId: ids.project, no: 1, title: "项目内编号重复", reporterId: ids.alice } }));
    await assert.rejects(db.taskCollaborator.create({ data: { taskId: ids.solo, userId: ids.bob } }), "同一个人不能重复成为协作人");
  });

  it("getTaskHref 给项目内任务与独立任务不同的链接", async () => {
    assert.equal(getTaskHref(await task(ids.inProject)), `/pms/projects/${ids.project}?task=${ids.inProject}`);
    assert.equal(getTaskHref(await task(ids.solo)), `/pms/tasks/${ids.solo}`);
  });

  it("IN_PROJECT 条件把独立任务排除在项目任务的列表与计数之外", async () => {
    assert.equal(await db.task.count({ where: { assigneeId: ids.alice } }), 2);
    assert.equal(await db.task.count({ where: { ...IN_PROJECT, assigneeId: ids.alice } }), 1);
    assert.deepEqual((await db.task.findMany({ where: { ...IN_PROJECT }, select: { id: true } })).map((t) => t.id), [ids.inProject]);
  });
});

describe("只面向项目内任务的入口把独立任务当作不存在", () => {
  it("任务服务的修改、移动、删除、评论、工时都拒绝独立任务，数据保持原样", async () => {
    const alice = await actor("alice");
    const before = await task(ids.solo);
    await assert.rejects(pms.updateTask(db, alice, ids.solo, { title: "改名" }), /任务不存在/);
    await assert.rejects(pms.moveTask(db, alice, ids.solo, "DONE", 10), /任务不存在/);
    await assert.rejects(pms.deleteTask(db, alice, ids.solo), /任务不存在/);
    await assert.rejects(pms.addTaskComment(db, alice, ids.solo, "评论"), /任务不存在/);
    await assert.rejects(pms.addTimeLog(db, alice, ids.solo, { hours: 1 }), /任务不存在/);
    await assert.rejects(pms.deleteTimeLog(db, alice, ids.log), /任务不存在/, "删除别人在独立任务上的工时");
    assert.deepEqual(await task(ids.solo), before);
    assert.equal(await db.task.count({ where: { parentId: ids.solo } }), 1);
    assert.equal(await db.comment.count({ where: { targetType: "task", targetId: ids.solo } }), 0);
    assert.equal(await db.timeLog.count({ where: { taskId: ids.solo } }), 1);
  });

  it("项目内任务照常可以修改，通知链接指向项目页", async () => {
    const alice = await actor("alice");
    const { after: updated } = await pms.updateTask(db, alice, ids.inProject, { title: "项目内任务（改）", assigneeId: ids.bob });
    assert.equal(updated.title, "项目内任务（改）");
    const note = await db.notification.findFirstOrThrow({ where: { userId: ids.bob, type: "task" }, orderBy: { createdAt: "desc" } });
    assert.equal(note.link, `/pms/projects/${ids.project}?task=${ids.inProject}`);
    await pms.updateTask(db, alice, ids.inProject, { assigneeId: ids.alice });
  });

  it("AI 的任务列表与工作台摘要不包含独立任务，按 id 修改、评论、登记工时时与不存在的任务同样回答", async () => {
    const ctx = await f.ctx("alice");
    const list = await f.call(ctx, "pms_list_tasks", {});
    assert.equal(list.ok, true, JSON.stringify(list.result));
    assert.equal(list.result.count, 1);
    assert.deepEqual(list.result.items.map((t: { id: string }) => t.id), [ids.inProject]);
    assert.equal(list.result.items[0].href, `/pms/projects/${ids.project}?task=${ids.inProject}`);
    const byKeyword = await f.call(ctx, "pms_list_tasks", { keyword: "独立任务" });
    assert.equal(byKeyword.result.count, 0);
    assert.deepEqual(byKeyword.result.items, []);

    const summary = await f.call(ctx, "get_my_workbench_summary", {});
    assert.equal(summary.ok, true, JSON.stringify(summary.result));
    assert.equal(summary.result.myTasks.count, 1);
    assert.equal(summary.result.myTasks.items.length, 1);

    const missing = await f.call(ctx, "pms_update_task", { taskId: "no_such_task", status: "DONE" });
    for (const [name, args] of [
      ["pms_update_task", { taskId: ids.solo, status: "DONE" }],
      ["pms_add_task_comment", { taskId: ids.solo, content: "评论" }],
      ["pms_log_work_hours", { taskId: ids.solo, hours: 1 }],
    ] as const) {
      const r = await f.call(ctx, name, args);
      assert.equal(r.ok, false, name);
      assert.equal(r.result.error, missing.result.error, name);
      assert.match(r.result.error, /任务不存在或当前用户无权查看/);
    }
    assert.equal((await task(ids.solo)).status, "TODO");
  });
});

describe("回滚脚本 parkIndependentTasks", () => {
  let aliceTodo: string;

  before(async () => {
    aliceTodo = (await ensurePersonalTodoProject(db, ids.alice)).id;
    for (const no of [1, 2]) await db.task.create({ data: { projectId: aliceTodo, no, title: `已有待办 ${no}`, reporterId: ids.alice } });
  });

  it("演练模式只统计，不写库、不建项目", async () => {
    const result = await parkIndependentTasks(db, { dryRun: true });
    assert.deepEqual({ ...result, narrowedTaskIds: [...result.narrowedTaskIds].sort() }, { parked: 4, projectsCreated: 1, clearedRefs: 2, narrowedTaskIds: [ids.solo, ids.soloChild].sort() });
    assert.equal(await db.task.count({ where: { projectId: null } }), 4);
    assert.equal(await findPersonalTodoProject(db, ids.bob), null);
  });

  it("把独立任务挂回创建人的「个人待办」项目：接着已有编号往下排，子任务跟随父任务，清空不属于目标项目的类型与里程碑", async () => {
    const before = await task(ids.solo);
    const result = await db.$transaction((tx) => parkIndependentTasks(tx));
    assert.deepEqual({ ...result, narrowedTaskIds: [...result.narrowedTaskIds].sort() }, { parked: 4, projectsCreated: 1, clearedRefs: 2, narrowedTaskIds: [ids.solo, ids.soloChild].sort() });
    assert.equal(await db.task.count({ where: { projectId: null } }), 0);

    const solo = await task(ids.solo);
    assert.deepEqual([solo.projectId, solo.no], [aliceTodo, 3]);
    assert.deepEqual(solo.updatedAt, before.updatedAt, "挂回项目不改更新时间");
    assert.deepEqual([solo.title, solo.assigneeId, solo.sourceConversationId, solo.sourceMessageId, solo.sourceVisible, solo.ext], ["独立任务", ids.alice, "conv-1", "msg-1", true, "{}"]);
    assert.equal(await db.taskCollaborator.count({ where: { taskId: ids.solo } }), 1, "协作人记录保留");
    assert.equal(await db.timeLog.count({ where: { taskId: ids.solo } }), 1);

    const child = await task(ids.soloChild);
    assert.deepEqual([child.projectId, child.no, child.parentId], [aliceTodo, 4, ids.solo], "子任务与父任务在同一个项目");

    const bobTodo = await db.project.findUniqueOrThrow({ where: { code: personalTodoCode(ids.bob) }, include: { members: true } });
    assert.deepEqual([bobTodo.ownerId, bobTodo.visibility], [ids.bob, "PRIVATE"]);
    assert.deepEqual(bobTodo.members.map((m) => [m.userId, m.role]), [[ids.bob, "owner"]]);
    const bobSolo = await task(ids.bobSolo);
    assert.deepEqual([bobSolo.projectId, bobSolo.no, bobSolo.typeId, bobSolo.milestoneId], [bobTodo.id, 1, null, null]);

    const stray = await task(ids.strayChild);
    assert.deepEqual([stray.projectId, stray.no, stray.parentId], [ids.project, 2, ids.inProject], "父任务在项目里的子任务回到父任务所在的项目");

    const aliceMembers = await db.projectMember.findMany({ where: { projectId: aliceTodo } });
    assert.deepEqual(aliceMembers.map((m) => m.userId), [ids.alice], "不会把负责人或协作人加进别人的「个人待办」");
  });

  it("再次执行不做任何事；挂回后任务服务可以正常处理这些任务", async () => {
    const snapshot = await db.task.findMany({ orderBy: { id: "asc" } });
    assert.deepEqual(await db.$transaction((tx) => parkIndependentTasks(tx)), { parked: 0, projectsCreated: 0, narrowedTaskIds: [], clearedRefs: 0 });
    assert.deepEqual(await db.task.findMany({ orderBy: { id: "asc" } }), snapshot);
    assert.equal(await db.project.count({ where: { code: { startsWith: "TODO-" } } }), 2);

    const alice = await actor("alice");
    const { after: done } = await pms.updateTask(db, alice, ids.solo, { status: "DONE" });
    assert.equal(done.status, "DONE");
    const list = await f.call(await f.ctx("alice"), "pms_list_tasks", { includeDone: true });
    assert.ok(list.result.items.some((t: { id: string }) => t.id === ids.solo));
  });
});
