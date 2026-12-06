// 独立任务（projectId 为空）的服务端规则：编号、参与人权限、来源会话可见性、隐私、移动项目与「个人待办」迁移

import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import type { DbClient } from "@/lib/db";
import { createGroup } from "@/lib/im/service";
import { ensurePersonalTodoProject, migrateLegacyPersonalTodoProjects, personalTodoCode } from "@/lib/pms/personal";
import * as pms from "@/lib/pms/service";
import { canViewTask, taskVisibleWhere } from "@/lib/pms/task-access";
import { taskCode } from "@/lib/pms/task-project";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const task = (id: string) => db.task.findUniqueOrThrow({ where: { id } });
const actor = async (key: string) => (await f.ctx(key)).user;

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "bob", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "carol", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "dave", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "mgr", perms: ["pms:view", "pms:manage", "ai:use"], scopes: { pms: "ALL" } },
  ]);
  Object.assign(ids, f.ids);
  const project = await db.project.create({
    data: {
      code: "P-SA",
      name: "独立任务测试项目",
      ownerId: ids.alice,
      status: "ACTIVE",
      members: { create: [{ userId: ids.alice, role: "owner" }] },
      taskTypes: { create: [{ name: "需求" }] },
      milestones: { create: [{ name: "一期" }] },
    },
    include: { taskTypes: true, milestones: true },
  });
  ids.project = project.id;
  ids.type = project.taskTypes[0].id;
  ids.milestone = project.milestones[0].id;
  // 绕过服务直接插入的项目内任务：服务编号必须接着它往下排
  for (const no of [1, 2, 3]) await db.task.create({ data: { projectId: ids.project, no, title: `直接插入 ${no}`, reporterId: ids.alice } });
  ids.otherProject = (await db.project.create({ data: { code: "P-OT", name: "别人的项目", ownerId: ids.admin, status: "ACTIVE" } })).id;
});

after(() => f.close());

describe("独立任务编号", () => {
  it("createTask 传 null 创建独立任务：TSK-1、TSK-2 递增，全局序列行同步", async () => {
    const alice = await actor("alice");
    const t1 = await pms.createTask(db, alice, null, { title: "独立任务一" });
    assert.equal(t1.projectId, null);
    assert.equal(t1.no, 1);
    assert.equal(taskCode({ no: t1.no, project: null }), "TSK-1");
    const t2 = await pms.createTask(db, alice, null, { title: "独立任务二" });
    assert.equal(t2.no, 2);
    assert.equal(taskCode({ no: t2.no, project: null }), "TSK-2");
    assert.equal(taskCode({ no: 5, project: { code: "ALP" } }), "ALP-5");
    const seq = await db.sequence.findUniqueOrThrow({ where: { key: "base:pms.task:code" } });
    assert.equal(seq.value, 2);
    ids.solo1 = t1.id;
  });

  it("项目内任务接着直接插入的最大编号往下排，序列按项目分开", async () => {
    const alice = await actor("alice");
    const t = await pms.createTask(db, alice, ids.project, { title: "项目内新任务" });
    assert.equal(t.no, 4);
    assert.ok(await db.sequence.findUnique({ where: { key: `base:pms.task:code:${ids.project}` } }));
  });

  it("并发创建 5 个独立任务拿到 5 个不同的编号", async () => {
    const alice = await actor("alice");
    const created = await Promise.all([1, 2, 3, 4, 5].map((i) => pms.createTask(db, alice, null, { title: `并发 ${i}` })));
    assert.equal(new Set(created.map((t) => t.no)).size, 5);
  });
});

describe("协作人与扩展字段", () => {
  it("协作人与负责人可以编辑、评论、登记工时与合并自定义字段；无关人按任务不存在处理", async () => {
    const alice = await actor("alice");
    const bob = await actor("bob");
    const carol = await actor("carol");
    const dave = await actor("dave");
    const t = await pms.createTask(db, alice, null, { title: "协作任务", collaboratorIds: [ids.bob], assigneeId: ids.carol });
    ids.collab = t.id;
    assert.equal((await db.taskCollaborator.findUniqueOrThrow({ where: { taskId_userId: { taskId: t.id, userId: ids.bob } } })).userId, ids.bob);
    assert.ok(await db.notification.findFirst({ where: { userId: ids.bob, title: { contains: "邀请你协作任务" } } }), "协作人收到通知");

    const { after: a1 } = await pms.updateTask(db, bob, t.id, { status: "IN_PROGRESS", ext: { f1: "x" } });
    assert.equal(a1.status, "IN_PROGRESS");
    assert.deepEqual(JSON.parse(a1.ext), { f1: "x" });
    const { after: a2 } = await pms.updateTask(db, carol, t.id, { ext: { f1: null, f2: 3 } });
    assert.deepEqual(JSON.parse(a2.ext), { f2: 3 }, "null 删除键、其余合并");
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: t.id, detail: "更新了自定义字段" } }));

    await pms.addTaskComment(db, bob, t.id, "协作人评论");
    await pms.addTimeLog(db, carol, t.id, { hours: 2 });
    assert.equal(await db.comment.count({ where: { targetType: "task", targetId: t.id } }), 1);
    assert.equal(await db.timeLog.count({ where: { taskId: t.id } }), 1);

    await assert.rejects(pms.updateTask(db, dave, t.id, { title: "改名" }), /任务不存在/);
    assert.equal(await canViewTask(db, dave, t.id), false);
    assert.equal(await canViewTask(db, bob, t.id), true);
    assert.equal(await canViewTask(db, carol, t.id), true);
  });

  it("协作人整体替换：新增的收到通知，移除的失去编辑权", async () => {
    const alice = await actor("alice");
    const bob = await actor("bob");
    await pms.updateTask(db, alice, ids.collab, { collaboratorIds: [ids.dave] });
    assert.deepEqual((await db.taskCollaborator.findMany({ where: { taskId: ids.collab } })).map((c) => c.userId), [ids.dave]);
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: ids.collab, detail: "更新了协作人" } }));
    await assert.rejects(pms.updateTask(db, bob, ids.collab, { title: "x" }), /任务不存在/);
    await assert.rejects(pms.updateTask(db, alice, ids.collab, { collaboratorIds: ["no_such_user"] }), /有协作人不存在或已停用/);
  });
});

describe("来源会话可见性", () => {
  it("来源会话成员只读：能看不能改；创建人关闭可见后不可见；非参与人不能改可见性", async () => {
    const alice = await actor("alice");
    const dave = await actor("dave");
    const bob = await actor("bob");
    const conv = await db.$transaction((tx) => createGroup(tx, ids.alice, "需求讨论", [ids.dave]));
    const t = await pms.createTask(db, alice, null, { title: "会话转的任务", sourceConversationId: conv.id, sourceMessageId: "msg-1" });
    ids.convTask = t.id;
    assert.equal(await canViewTask(db, dave, t.id), true, "会话成员可见");
    await assert.rejects(pms.updateTask(db, dave, t.id, { title: "x" }), /只有任务的创建人、负责人或协作人可以编辑/);
    await assert.rejects(pms.addTaskComment(db, dave, t.id, "评论"), /只有任务的创建人、负责人或协作人可以编辑/);

    await assert.rejects(pms.updateTask(db, bob, t.id, { sourceVisible: false }), /任务不存在/, "非参与人先过不了编辑权");
    await pms.updateTask(db, alice, t.id, { sourceVisible: false });
    assert.equal((await task(t.id)).sourceVisible, false);
    assert.equal(await canViewTask(db, dave, t.id), false, "关闭后会话成员不可见");
    assert.equal(await canViewTask(db, alice, t.id), true, "创建人仍可见");
  });

  it("不在来源会话中不能把它设为来源", async () => {
    const alice = await actor("alice");
    const bob = await actor("bob");
    const conv = await db.$transaction((tx) => createGroup(tx, ids.alice, "小群", [ids.dave]));
    await assert.rejects(pms.createTask(db, bob, null, { title: "x", sourceConversationId: conv.id }), /你不在来源会话中/);
    void alice;
  });
});

describe("独立任务的隐私：管理员与全部数据范围也不可见", () => {
  it("mgr（ALL + pms:manage）与超管都看不到、改不动、删不掉 alice 的私有独立任务", async () => {
    for (const key of ["mgr", "admin"]) {
      const user = await actor(key);
      assert.equal(await canViewTask(db, user, ids.collab), false, `${key} 不可见`);
      const visible = await db.task.findMany({ where: { AND: [await taskVisibleWhere(db, user), { id: ids.collab }] }, select: { id: true } });
      assert.equal(visible.length, 0, `${key} 的可见范围不含该任务`);
      await assert.rejects(pms.updateTask(db, user, ids.collab, { title: "x" }), /任务不存在/);
      await assert.rejects(pms.deleteTask(db, user, ids.collab), /任务不存在/);
    }
    const mgr = await actor("mgr");
    const inProject = await db.task.findFirstOrThrow({ where: { projectId: ids.project }, select: { id: true } });
    assert.equal(await canViewTask(db, mgr, inProject.id), true, "项目内任务仍按项目数据范围可见");
  });
});

describe("删除与子任务", () => {
  it("协作人不能删除，创建人可以；子任务与评论一并删除", async () => {
    const alice = await actor("alice");
    const carol = await actor("carol");
    const t = await pms.createTask(db, alice, null, { title: "待删除", collaboratorIds: [ids.carol] });
    const sub = await pms.createTask(db, alice, null, { title: "待删除的子任务", parentId: t.id });
    assert.equal(sub.projectId, null, "子任务跟随父任务是独立任务");
    await pms.addTaskComment(db, alice, t.id, "评论");
    await assert.rejects(pms.deleteTask(db, carol, t.id), /只有创建人可以删除独立任务/);
    const r = await pms.deleteTask(db, alice, t.id);
    assert.deepEqual(r, { projectId: null, parentId: null });
    assert.equal(await db.task.count({ where: { id: { in: [t.id, sub.id] } } }), 0);
    assert.equal(await db.comment.count({ where: { targetType: "task", targetId: { in: [t.id, sub.id] } } }), 0);
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: t.id, action: "task_deleted" } }), "独立任务写任务级删除动态");
  });

  it("独立任务不能设置里程碑或任务类型", async () => {
    const alice = await actor("alice");
    await assert.rejects(pms.createTask(db, alice, null, { title: "x", milestoneId: ids.milestone }), /独立任务不能设置里程碑或任务类型/);
    await assert.rejects(pms.createTask(db, alice, null, { title: "x", typeId: ids.type }), /独立任务不能设置里程碑或任务类型/);
    await assert.rejects(pms.updateTask(db, alice, ids.collab, { milestoneId: ids.milestone }), /独立任务不能设置里程碑或任务类型/);
  });
});

describe("moveTaskToProject", () => {
  it("独立任务连带子任务移入项目重新编号，移出后清空类型与里程碑；审计齐全", async () => {
    const alice = await actor("alice");
    const t = await pms.createTask(db, alice, null, { title: "要移动的任务" });
    const sub = await pms.createTask(db, alice, null, { title: "要移动的子任务", parentId: t.id });
    const { after } = await pms.moveTaskToProject(db, alice, t.id, ids.project);
    assert.equal(after.projectId, ids.project);
    assert.equal(after.no, 5, "接着项目已有编号（1-3 直接插入 + 4 服务创建）");
    assert.deepEqual([(await task(sub.id)).projectId, (await task(sub.id)).no], [ids.project, 6]);
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "project", entityId: ids.project, action: "task_moved", detail: "要移动的任务" } }));

    // 在项目里设置里程碑与类型后移出：引用清空，重新拿独立任务编号
    await pms.updateTask(db, alice, t.id, { milestoneId: ids.milestone, typeId: ids.type });
    const out = await pms.moveTaskToProject(db, alice, t.id, null);
    assert.equal(out.after.projectId, null);
    const moved = await task(t.id);
    assert.deepEqual([moved.milestoneId, moved.typeId], [null, null]);
    assert.equal((await task(sub.id)).projectId, null);
    assert.ok(moved.no > 2, "重新按独立任务序列编号");
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: t.id, detail: { contains: "成为独立任务" } } }));
    ids.movedTask = t.id;
    ids.movedSub = sub.id;
  });

  it("子任务不能直接移动；非目标项目成员不能移入；移入同一项目是空操作", async () => {
    const alice = await actor("alice");
    await assert.rejects(pms.moveTaskToProject(db, alice, ids.movedSub, ids.project), /子任务跟随父任务/);
    await assert.rejects(pms.moveTaskToProject(db, alice, ids.movedTask, ids.otherProject), /只有目标项目的成员可以把任务移入该项目/);
    const same = await pms.moveTaskToProject(db, alice, ids.movedTask, null);
    assert.equal(same.before.id, same.after.id);
    await assert.rejects(pms.moveTaskToProject(db, alice, "no_such_task", null), /任务不存在/);
  });
});

describe("migrateLegacyPersonalTodoProjects", () => {
  it("把「个人待办」项目的任务迁为独立任务：无文档空间的项目删除，有的保留；幂等", async () => {
    const alice = await actor("alice");
    const aliceTodo = (await ensurePersonalTodoProject(db, ids.alice)).id;
    const type = await db.taskType.findFirstOrThrow({ where: { projectId: aliceTodo } });
    const at = (minute: number) => new Date(Date.UTC(2026, 0, 5, 8, minute));
    const mk = (no: number, title: string, extra: object = {}) =>
      db.task.create({ data: { projectId: aliceTodo, no, title, reporterId: ids.alice, assigneeId: ids.alice, createdAt: at(no), ...extra } });
    const l1 = await mk(1, "遗留待办一", { typeId: type.id });
    const l2 = await mk(2, "遗留待办二");
    const l3 = await mk(3, "遗留子任务", { parentId: l2.id, typeId: type.id });
    await db.comment.create({ data: { targetType: "task", targetId: l1.id, authorId: ids.alice, content: "遗留评论" } });
    await db.timeLog.create({ data: { taskId: l1.id, userId: ids.alice, hours: 1 } });
    await pms.updateTask(db, alice, l1.id, { status: "DONE" });

    const bobTodo = (await ensurePersonalTodoProject(db, ids.bob)).id;
    const space = await db.space.create({ data: { name: "鲍勃的项目空间", createdById: ids.bob } });
    await db.project.update({ where: { id: bobTodo }, data: { spaceId: space.id } });
    const l4 = await db.task.create({ data: { projectId: bobTodo, no: 1, title: "鲍勃的遗留待办", reporterId: ids.bob, createdAt: at(4) } });

    const result = await migrateLegacyPersonalTodoProjects(db);
    assert.deepEqual(result, { projects: 2, tasks: 4, removedProjects: 1 });

    const all = await db.task.findMany({ where: { id: { in: [l1.id, l2.id, l3.id, l4.id] } }, orderBy: { createdAt: "asc" } });
    assert.equal(all.length, 4);
    for (const t of all) {
      assert.equal(t.projectId, null, `${t.title} 成为独立任务`);
      assert.equal(t.typeId, null);
      assert.equal(t.milestoneId, null);
    }
    const nos = all.map((t) => t.no);
    assert.equal(new Set(nos).size, 4, "编号互不重复");
    const alice3 = all.filter((t) => t.id !== l4.id).map((t) => t.no);
    assert.deepEqual([...alice3].sort((a, b) => a - b), alice3, "同一批任务的编号按创建时间递增");
    assert.equal((await task(l3.id)).parentId, l2.id, "父子关系不变");
    assert.equal(await db.comment.count({ where: { targetType: "task", targetId: l1.id } }), 1);
    assert.equal(await db.timeLog.count({ where: { taskId: l1.id } }), 1);
    assert.equal((await task(l1.id)).status, "DONE", "状态不变");

    assert.equal(await db.project.count({ where: { id: aliceTodo } }), 0, "无文档空间的项目删除");
    assert.equal(await db.project.count({ where: { id: bobTodo } }), 1, "有文档空间的项目保留");
    assert.equal(await db.task.count({ where: { projectId: bobTodo } }), 0);

    const snapshot = await db.task.findMany({ orderBy: { id: "asc" } });
    assert.deepEqual(await migrateLegacyPersonalTodoProjects(db), { projects: 0, tasks: 0, removedProjects: 0 });
    assert.deepEqual(await db.task.findMany({ orderBy: { id: "asc" } }), snapshot, "第二次执行不再改动");
    assert.equal(await db.project.count({ where: { code: personalTodoCode(ids.bob) } }), 1);
  });

  it("在事务客户端中也能执行", async () => {
    const carolTodo = (await ensurePersonalTodoProject(db, ids.carol)).id;
    await db.task.create({ data: { projectId: carolTodo, no: 1, title: "卡萝的遗留", reporterId: ids.carol } });
    const result = await db.$transaction((tx) => migrateLegacyPersonalTodoProjects(tx as unknown as DbClient));
    assert.deepEqual(result, { projects: 1, tasks: 1, removedProjects: 1 });
    assert.deepEqual(await db.$transaction((tx) => migrateLegacyPersonalTodoProjects(tx as unknown as DbClient)), { projects: 0, tasks: 0, removedProjects: 0 });
  });
});
