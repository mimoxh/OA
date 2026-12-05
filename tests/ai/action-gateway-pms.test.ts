/* eslint-disable @typescript-eslint/no-explicit-any -- 断言工具返回的任意 JSON */
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { projectScopeWhere } from "@/lib/auth/data-scope";
import { personalTodoCode, PERSONAL_TODO_PROJECT_NAME } from "@/lib/pms/personal";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { confirmDraft } from "@/lib/ai/drafts";
import { loadToolContext } from "@/lib/ai/tools";
import { setupGateway, type Fixture } from "./gateway-fixture";

let f: Fixture;
const ids: Record<string, string> = {};
const task = (id: string) => db.task.findUniqueOrThrow({ where: { id } });

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "bob", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "vic", perms: ["pms:view", "ai:use"], scopes: { pms: "SELF" } },
    { key: "mgr", perms: ["pms:view", "pms:manage", "ai:use"], scopes: { pms: "ALL" } },
  ]);
  Object.assign(ids, f.ids);
  ids.alpha = (
    await db.project.create({
      data: {
        code: "ALP",
        name: "Alpha",
        ownerId: ids.admin,
        status: "ACTIVE",
        members: { create: [{ userId: ids.alice, role: "member" }, { userId: ids.bob, role: "member" }, { userId: ids.vic, role: "viewer" }] },
      },
    })
  ).id;
  ids.gamma = (await db.project.create({ data: { code: "GAM", name: "Gamma", ownerId: ids.admin, status: "ACTIVE" } })).id;
  ids.ms = (await db.milestone.create({ data: { projectId: ids.alpha, name: "M1 内测" } })).id;
  const mk = async (no: number, title: string, assigneeId: string, projectId = ids.alpha, extra: object = {}) =>
    (await db.task.create({ data: { projectId, no, title, status: "TODO", priority: "MEDIUM", assigneeId, reporterId: ids.admin, ...extra } })).id;
  ids.aliceTask = await mk(1, "实现登录", ids.alice);
  ids.bobTask = await mk(2, "设计数据库", ids.bob);
  ids.lateTask = await mk(3, "补充文档", ids.alice, ids.alpha, { dueDate: new Date("2020-01-01") });
  ids.gammaTask = await mk(1, "机密任务", ids.admin, ids.gamma);
});

after(() => f.close());

describe("项目与任务域：查询（L0）", () => {
  it("pms_list_tasks 默认列出我的未完成任务；按项目 / 逾期过滤；看不到范围外项目的任务", async () => {
    const ctx = await f.ctx("alice");
    const mine = await f.call(ctx, "pms_list_tasks");
    assert.equal(mine.ok, true, JSON.stringify(mine.result));
    assert.deepEqual(mine.result.items.map((t: any) => t.title).sort(), ["实现登录", "补充文档"]);
    const late = await f.call(ctx, "pms_list_tasks", { overdue: true });
    assert.deepEqual(late.result.items.map((t: any) => t.title), ["补充文档"]);
    assert.equal(late.result.items[0].overdue, true);
    const alpha = await f.call(ctx, "pms_list_tasks", { project: "Alpha" });
    assert.equal(alpha.result.count, 3);
    const gamma = await f.call(ctx, "pms_list_tasks", { project: "Gamma" });
    assert.equal(gamma.ok, false, "SELF 范围看不到 Gamma");
    const kw = await f.call(ctx, "pms_list_tasks", { keyword: "机密" });
    assert.equal(kw.result.count, 0);
  });

  it("pms_get_project_detail 返回成员、里程碑与状态统计；不可见项目拒绝", async () => {
    const r = await f.call(await f.ctx("alice"), "pms_get_project_detail", { project: "ALP" });
    assert.equal(r.ok, true);
    assert.equal(r.result.taskStats.TODO, 3);
    assert.ok(r.result.members.some((m: any) => m.name === "vic" && m.role === "viewer"));
    assert.deepEqual(r.result.milestones.map((m: any) => m.name), ["M1 内测"]);
    assert.equal((await f.call(await f.ctx("alice"), "pms_get_project_detail", { project: "Gamma" })).ok, false);
    const list = await f.call(await f.ctx("mgr"), "pms_get_project_detail", {});
    assert.equal(list.result.count, 2, "ALL 范围看到全部项目");
  });
});

describe("项目与任务域：创建任务与「个人待办」", () => {
  it("未指定项目：懒建本人私有「个人待办」并判 L1 直执，再次创建复用同一项目；撤销删除任务", async () => {
    const ctx = await f.ctx("alice");
    assert.equal(await db.project.count({ where: { code: personalTodoCode(ids.alice) } }), 0);
    const r = await f.call(ctx, "pms_create_task", { title: "买咖啡豆", dueDate: "2026-12-31", priority: "LOW" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.status, "executed");
    assert.equal(r.result.risk, "L1");
    const project = await db.project.findUniqueOrThrow({ where: { code: personalTodoCode(ids.alice) }, include: { members: true } });
    assert.equal(project.name, PERSONAL_TODO_PROJECT_NAME);
    assert.equal(project.visibility, "PRIVATE");
    assert.equal(project.ownerId, ids.alice);
    const t = await db.task.findFirstOrThrow({ where: { title: "买咖啡豆" } });
    assert.equal(t.projectId, project.id);
    assert.equal(t.assigneeId, ids.alice);
    assert.equal(t.priority, "LOW");
    const r2 = await f.call(ctx, "pms_create_task", { title: "约体检" });
    assert.equal(r2.result.status, "executed");
    assert.equal(await db.project.count({ where: { code: personalTodoCode(ids.alice) } }), 1, "复用同一个个人待办项目");
    assert.equal((await f.card(r.result.draftId)).draft!.action!.risk, "L1");

    await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal(await db.task.count({ where: { title: "买咖啡豆" } }), 0, "撤销后任务删除");
    assert.equal(await db.task.count({ where: { title: "约体检" } }), 1);
  });

  it("「个人待办」只有本人可见：同事、全部数据范围的管理员都看不到；也不能指派给他人", async () => {
    for (const key of ["bob", "mgr"]) {
      const c = (await loadToolContext(db, ids[key]))!;
      const visible = await db.project.findMany({ where: await projectScopeWhere(db, c.user), select: { code: true } });
      assert.ok(!visible.some((p) => p.code === personalTodoCode(ids.alice)), `${key} 看不到`);
      const r = await f.call(await f.ctx(key), "pms_list_tasks", { keyword: "约体检" });
      assert.equal(r.result.count, 0, `${key} 搜不到`);
    }
    const r = await f.call(await f.ctx("alice"), "pms_create_task", { title: "替我买票", assignee: "bob" });
    assert.equal(r.ok, false);
    assert.match(r.result.error, /只能指派给自己/);
  });

  it("团队项目 / 指派他人 / 批量拆解判 L2，确认后按页面同样的规则创建", async () => {
    const ctx = await f.ctx("alice");
    const team = await f.call(ctx, "pms_create_task", { title: "写接口文档", project: "Alpha", milestone: "M1" });
    assert.equal(team.result.status, "pending_confirmation");
    assert.equal(team.result.risk, "L2");
    const other = await f.call(ctx, "pms_create_task", { title: "评审设计", project: "Alpha", assignee: "bob" });
    assert.equal(other.result.risk, "L2");
    const batch = await f.call(ctx, "pms_create_task", { title: "发布 1.0", project: "Alpha", subtasks: [{ title: "回归测试" }, { title: "发版说明", assignee: "bob" }] });
    assert.equal(batch.result.risk, "L2");
    assert.equal(await db.task.count({ where: { title: { in: ["写接口文档", "评审设计", "发布 1.0"] } } }), 0, "确认前不落库");

    assert.equal((await confirmDraft(db, team.result.draftId, ids.alice)).status, "CONFIRMED");
    const t = await db.task.findFirstOrThrow({ where: { title: "写接口文档" } });
    assert.equal(t.milestoneId, ids.ms);
    assert.equal(t.reporterId, ids.alice);
    assert.equal((await confirmDraft(db, other.result.draftId, ids.alice)).status, "CONFIRMED");
    assert.ok(await db.notification.findFirst({ where: { userId: ids.bob, title: { contains: "评审设计" } } }), "指派他人发通知");
    assert.equal((await confirmDraft(db, batch.result.draftId, ids.alice)).status, "CONFIRMED");
    const parent = await db.task.findFirstOrThrow({ where: { title: "发布 1.0" }, include: { subtasks: true } });
    assert.deepEqual(parent.subtasks.map((s) => s.title).sort(), ["发版说明", "回归测试"]);
  });

  it("只读成员与非成员不能在项目中创建任务", async () => {
    const vic = await f.call(await f.ctx("vic"), "pms_create_task", { title: "x", project: "Alpha" });
    assert.equal(vic.ok, false);
    assert.match(vic.result.error, /只有项目「Alpha」的成员可以编辑任务/);
    const gamma = await f.call(await f.ctx("alice"), "pms_create_task", { title: "x", project: "GAM" });
    assert.equal(gamma.ok, false);
  });
});

describe("项目与任务域：更新与评论", () => {
  it("修改本人负责任务的状态判 L1：直接执行 + 快照撤销恢复原值", async () => {
    const r = await f.call(await f.ctx("alice"), "pms_update_task", { taskId: "ALP-1", status: "DONE", priority: "HIGH" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.status, "executed");
    let t = await task(ids.aliceTask);
    assert.equal(t.status, "DONE");
    assert.ok(t.completedAt);
    const card = await f.card(r.result.draftId);
    assert.deepEqual(card.draft!.action!.diff!.map((d) => [d.label, d.before, d.after]), [["状态", "待办", "已完成"], ["优先级", "中", "高"]]);
    await undoActionDraft(db, r.result.draftId, ids.alice);
    t = await task(ids.aliceTask);
    assert.equal(t.status, "TODO");
    assert.equal(t.priority, "MEDIUM");
    assert.equal(t.completedAt, null);
  });

  it("执行后任务又被修改时拒绝撤销；超过 10 分钟拒绝撤销", async () => {
    const r = await f.call(await f.ctx("alice"), "pms_update_task", { taskId: ids.aliceTask, dueDate: "2027-01-15" });
    assert.equal(r.result.status, "executed");
    await assert.rejects(undoActionDraft(db, r.result.draftId, ids.alice, new Date(Date.now() + 10 * 60_000 + 5_000)), /已超过 10 分钟/);
    await db.task.update({ where: { id: ids.aliceTask }, data: { dueDate: new Date("2027-02-01") } });
    await assert.rejects(undoActionDraft(db, r.result.draftId, ids.alice), /又被修改过/);
    assert.equal((await task(ids.aliceTask)).dueDate?.toISOString(), "2027-02-01T00:00:00.000Z");
  });

  it("修改他人任务或把任务指派给他人判 L2（Diff 确认）；卡片生成后任务被改动则确认失败", async () => {
    const ctx = await f.ctx("alice");
    const other = await f.call(ctx, "pms_update_task", { taskId: "ALP-2", status: "IN_PROGRESS" });
    assert.equal(other.result.risk, "L2");
    const reassign = await f.call(ctx, "pms_update_task", { taskId: ids.aliceTask, assignee: "bob" });
    assert.equal(reassign.result.risk, "L2");
    const card = await f.card(reassign.result.draftId);
    assert.deepEqual(card.draft!.action!.diff![0], { label: "负责人", before: "alice", after: "bob" });
    assert.equal((await confirmDraft(db, other.result.draftId, ids.alice)).status, "CONFIRMED");
    assert.equal((await task(ids.bobTask)).status, "IN_PROGRESS");
    await db.task.update({ where: { id: ids.aliceTask }, data: { assigneeId: ids.vic } });
    const out = await confirmDraft(db, reassign.result.draftId, ids.alice);
    assert.equal(out.status, "FAILED");
    assert.match(out.error!, /已被修改/);
    await db.task.update({ where: { id: ids.aliceTask }, data: { assigneeId: ids.alice } });
  });

  it("本人参与项目中的评论判 L1（可撤销删除）；非成员管理员评论判 L2", async () => {
    const r = await f.call(await f.ctx("alice"), "pms_add_task_comment", { taskId: ids.bobTask, content: "@bob 接口已联调" });
    assert.equal(r.result.status, "executed");
    const c = await db.comment.findFirstOrThrow({ where: { targetType: "task", targetId: ids.bobTask } });
    assert.equal(c.authorId, ids.alice);
    assert.ok(await db.notification.findFirst({ where: { userId: ids.bob, type: "mention" } }));
    await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal(await db.comment.count({ where: { id: c.id } }), 0);
    const mgr = await f.call(await f.ctx("mgr"), "pms_add_task_comment", { taskId: ids.bobTask, content: "请加快进度" });
    assert.equal(mgr.result.risk, "L2");
  });

  it("并发：重复确认只执行一次；重复撤销只撤销一次", async () => {
    const ctx = await f.ctx("alice");
    const r = await f.call(ctx, "pms_create_task", { title: "并发确认任务", project: "Alpha" });
    const confirms = await Promise.allSettled([1, 2, 3].map(() => confirmDraft(db, r.result.draftId, ids.alice)));
    assert.equal(confirms.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(await db.task.count({ where: { title: "并发确认任务" } }), 1);
    const l1 = await f.call(ctx, "pms_create_task", { title: "并发撤销待办" });
    const undos = await Promise.allSettled([1, 2, 3].map(() => undoActionDraft(db, l1.result.draftId, ids.alice)));
    assert.equal(undos.filter((x) => x.status === "fulfilled").length, 1);
    assert.equal(await db.task.count({ where: { title: "并发撤销待办" } }), 0);
    assert.equal((await db.aiActionDraft.findUniqueOrThrow({ where: { id: l1.result.draftId } })).status, "UNDONE");
  });
});
