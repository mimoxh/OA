// 独立任务（Task.projectId 为空）：数据库可以保存；工作台等入口按统一的任务可见范围与项目任务一起统计；回滚脚本把它挂回「个人待办」项目
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { getTaskHref } from "@/lib/pms/links";
import { parkIndependentTasks } from "@/lib/pms/park-independent-tasks";
import { ensurePersonalTodoProject, findPersonalTodoProject, personalTodoCode } from "@/lib/pms/personal";
import * as pms from "@/lib/pms/service";
import { taskVisibleWhere } from "@/lib/pms/task-access";
import { taskCode } from "@/lib/pms/task-project";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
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

  it("工作台「我的任务」按 taskVisibleWhere 统计：项目任务与独立任务（TSK-*）都在，链接各走各的", async () => {
    const open = { AND: [await taskVisibleWhere(db, await actor("alice")), { assigneeId: ids.alice, status: { not: "DONE" as const } }] };
    assert.equal(await db.task.count({ where: open }), 2);
    const rows = await db.task.findMany({ where: open, include: { project: { select: { code: true } } }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(
      rows.map((t) => [t.id, taskCode(t), getTaskHref(t)]),
      [
        [ids.inProject, "P-A-1", `/pms/projects/${ids.project}?task=${ids.inProject}`],
        [ids.solo, "TSK-1", `/pms/tasks/${ids.solo}`],
      ],
    );
    const bobOpen = { AND: [await taskVisibleWhere(db, await actor("bob")), { assigneeId: ids.alice, status: { not: "DONE" as const } }] };
    assert.equal(await db.task.count({ where: bobOpen }), 2, "bob 是项目成员、也是独立任务的协作人");
  });
});

describe("独立任务的参与人可以正常编辑与协作", () => {
  it("创建人 / 协作人可以修改、评论、登记与删除工时；改动可还原", async () => {
    const alice = await actor("alice");
    const bob = await actor("bob");
    const before = await task(ids.solo);

    const { after: updated } = await pms.updateTask(db, bob, ids.solo, { status: "IN_PROGRESS" });
    assert.equal(updated.status, "IN_PROGRESS", "协作人可以改状态");
    await pms.updateTask(db, alice, ids.solo, { status: "REVIEW" });
    assert.equal((await task(ids.solo)).status, "REVIEW");

    await pms.addTaskComment(db, bob, ids.solo, "协作人评论");
    assert.equal(await db.comment.count({ where: { targetType: "task", targetId: ids.solo } }), 1);
    const log = await pms.addTimeLog(db, bob, ids.solo, { hours: 1 });
    assert.equal(await db.timeLog.count({ where: { taskId: ids.solo } }), 2);
    await pms.deleteTimeLog(db, bob, log.id);
    assert.equal(await db.timeLog.count({ where: { taskId: ids.solo } }), 1, "本人可以删除自己登记的工时");

    // 还原状态，保持回滚脚本块的夹具形状
    await pms.updateTask(db, alice, ids.solo, { status: "TODO" });
    const restored = await task(ids.solo);
    assert.equal(restored.status, before.status);
    assert.equal(restored.title, before.title);
  });

  it("子任务跟随父任务参与人：子任务创建人 bob 与父任务参与人 alice 都能编辑", async () => {
    const alice = await actor("alice");
    const bob = await actor("bob");
    const { after: byReporter } = await pms.updateTask(db, bob, ids.soloChild, { title: "独立任务的子任务" });
    assert.equal(byReporter.title, "独立任务的子任务");
    const { after: byParent } = await pms.updateTask(db, alice, ids.soloChild, { priority: "HIGH" });
    assert.equal(byParent.priority, "HIGH", "父任务的负责人可以编辑子任务");
    await pms.updateTask(db, bob, ids.soloChild, { priority: "MEDIUM" });
  });

  it("独立任务不能通过服务设置里程碑或任务类型（已有的遗留引用不清除）", async () => {
    const bob = await actor("bob");
    await assert.rejects(pms.updateTask(db, bob, ids.bobSolo, { milestoneId: ids.milestone }), /独立任务不能设置里程碑或任务类型/);
    const stray = await task(ids.bobSolo);
    assert.equal(stray.typeId, ids.type, "直接插入的遗留数据保持原样");
  });

  it("AI 的任务列表与工作台摘要包含可见的独立任务，可按 TSK 编号修改、评论、登记工时", async () => {
    const ctx = await f.ctx("alice");
    const list = await f.call(ctx, "pms_list_tasks", {});
    assert.equal(list.ok, true, JSON.stringify(list.result));
    assert.equal(list.result.count, 2, "项目内任务 + 我负责的独立任务");
    const solo = list.result.items.find((t: { id: string }) => t.id === ids.solo);
    assert.ok(solo, "独立任务在列表中");
    assert.equal(solo.project, "独立任务");
    assert.equal(solo.ref, "TSK-1");
    assert.equal(solo.href, `/pms/tasks/${ids.solo}`);
    const byKeyword = await f.call(ctx, "pms_list_tasks", { keyword: "独立任务" });
    assert.equal(byKeyword.result.count, 2, "独立任务与子任务标题都命中");

    const summary = await f.call(ctx, "get_my_workbench_summary", {});
    assert.equal(summary.ok, true, JSON.stringify(summary.result));
    assert.equal(summary.result.myTasks.count, 2);

    const upd = await f.call(ctx, "pms_update_task", { taskId: "TSK-1", status: "IN_PROGRESS" });
    assert.equal(upd.ok, true, JSON.stringify(upd.result));
    assert.equal(upd.result.status, "executed");
    assert.equal((await task(ids.solo)).status, "IN_PROGRESS");
    await undoActionDraft(db, upd.result.draftId, ids.alice);
    assert.equal((await task(ids.solo)).status, "TODO", "撤销恢复状态");

    const c = await f.call(ctx, "pms_add_task_comment", { taskId: ids.solo, content: "AI 评论" });
    assert.equal(c.ok, true, JSON.stringify(c.result));
    const h = await f.call(ctx, "pms_log_work_hours", { taskId: "TSK-1", hours: 1 });
    assert.equal(h.ok, true, JSON.stringify(h.result));
    const added = await db.timeLog.findFirstOrThrow({ where: { taskId: ids.solo, userId: ids.alice } });
    await db.timeLog.delete({ where: { id: added.id } });
    await db.comment.deleteMany({ where: { targetType: "task", targetId: ids.solo } });

    // bob 看不到 alice 之外别人无关的独立任务：strayChild / bobSolo 是 bob 自己创建的
    const bobList = await f.call(await f.ctx("bob"), "pms_list_tasks", { keyword: "独立任务" });
    assert.ok(bobList.result.items.some((t: { id: string }) => t.id === ids.solo), "bob 是协作人，可见");
  });

  it("找不到或无权查看的任务仍是同一个回答", async () => {
    const ctx = await f.ctx("alice");
    const missing = await f.call(ctx, "pms_update_task", { taskId: "no_such_task", status: "DONE" });
    assert.equal(missing.ok, false);
    assert.match(missing.result.error, /任务不存在或当前用户无权查看/);
    // bobSolo 是 bob 的私有独立任务，alice 无权查看
    const denied = await f.call(ctx, "pms_update_task", { taskId: ids.bobSolo, status: "DONE" });
    assert.equal(denied.ok, false);
    assert.equal(denied.result.error, missing.result.error);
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
