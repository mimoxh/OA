/* eslint-disable @typescript-eslint/no-explicit-any -- 断言工具返回的任意 JSON */
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { personalTodoCode } from "@/lib/pms/personal";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { confirmDraft } from "@/lib/ai/drafts";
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
        members: { create: [{ userId: ids.alice, role: "owner" }, { userId: ids.bob, role: "member" }, { userId: ids.vic, role: "viewer" }] },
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

describe("项目与任务域：创建独立任务", () => {
  it("未指定项目：创建独立任务（TSK 编号）并判 L1 直执，不建「个人待办」项目；撤销删除任务", async () => {
    const ctx = await f.ctx("alice");
    assert.equal(await db.project.count({ where: { code: personalTodoCode(ids.alice) } }), 0);
    const r = await f.call(ctx, "pms_create_task", { title: "买咖啡豆", dueDate: "2026-12-31", priority: "LOW" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.status, "executed");
    assert.equal(r.result.risk, "L1");
    const t = await db.task.findFirstOrThrow({ where: { title: "买咖啡豆" } });
    assert.equal(t.projectId, null);
    assert.equal(t.assigneeId, ids.alice);
    assert.equal(t.priority, "LOW");
    assert.equal(r.result.data.code, "TSK-1");
    assert.equal(r.result.summary, "已创建独立任务 TSK-1");
    const r2 = await f.call(ctx, "pms_create_task", { title: "约体检" });
    assert.equal(r2.result.status, "executed");
    assert.equal(r2.result.data.code, "TSK-2");
    assert.equal(await db.project.count({ where: { code: { startsWith: "TODO-" } } }), 0, "不再创建个人待办项目");
    assert.equal((await f.card(r.result.draftId)).draft!.action!.risk, "L1");

    await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal(await db.task.count({ where: { title: "买咖啡豆" } }), 0, "撤销后任务删除");
    assert.equal(await db.task.count({ where: { title: "约体检" } }), 1);
    ids.tsk2 = (await db.task.findFirstOrThrow({ where: { title: "约体检" } })).id;
  });

  it("独立任务只有参与人可见：同事与全部数据范围的管理员都搜不到；本人的列表标注「独立任务」", async () => {
    for (const key of ["bob", "mgr"]) {
      const r = await f.call(await f.ctx(key), "pms_list_tasks", { keyword: "约体检" });
      assert.equal(r.result.count, 0, `${key} 搜不到`);
    }
    const mine = await f.call(await f.ctx("alice"), "pms_list_tasks", { keyword: "约体检" });
    assert.equal(mine.result.count, 1);
    assert.equal(mine.result.items[0].project, "独立任务");
    assert.equal(mine.result.items[0].ref, "TSK-2");
    const only = await f.call(await f.ctx("alice"), "pms_list_tasks", { standalone: true });
    assert.ok(only.result.items.every((t: any) => t.project === "独立任务"));
    assert.ok(only.result.items.some((t: any) => t.title === "约体检"));
  });

  it("指派他人或带协作人的独立任务判 L2，确认后对方可见", async () => {
    const ctx = await f.ctx("alice");
    const other = await f.call(ctx, "pms_create_task", { title: "替我买票", assignee: "bob" });
    assert.equal(other.ok, true, JSON.stringify(other.result));
    assert.equal(other.result.risk, "L2");
    assert.equal(other.result.status, "pending_confirmation");
    const collab = await f.call(ctx, "pms_create_task", { title: "一起写方案", collaborators: ["bob"] });
    assert.equal(collab.result.risk, "L2");
    assert.equal(await db.task.count({ where: { title: { in: ["替我买票", "一起写方案"] } } }), 0, "确认前不落库");

    assert.equal((await confirmDraft(db, other.result.draftId, ids.alice)).status, "CONFIRMED");
    assert.equal((await confirmDraft(db, collab.result.draftId, ids.alice)).status, "CONFIRMED");
    const t = await db.task.findFirstOrThrow({ where: { title: "替我买票" } });
    assert.equal(t.projectId, null);
    assert.equal(t.assigneeId, ids.bob);
    const bobList = await f.call(await f.ctx("bob"), "pms_list_tasks", { keyword: "替我买票" });
    assert.equal(bobList.result.count, 1, "负责人 bob 可见");
    const collabTask = await db.task.findFirstOrThrow({ where: { title: "一起写方案" }, include: { collaborators: true } });
    assert.deepEqual(collabTask.collaborators.map((c) => c.userId), [ids.bob]);
    const bobList2 = await f.call(await f.ctx("bob"), "pms_list_tasks", { keyword: "一起写方案" });
    assert.equal(bobList2.result.count, 1, "协作人 bob 可见");
    assert.equal((await f.call(await f.ctx("mgr"), "pms_list_tasks", { keyword: "替我买票" })).result.count, 0, "管理员仍不可见");
    // 确认后清理，避免影响后续编号断言
    await db.task.delete({ where: { id: collabTask.id } });
  });

  it("团队项目 / 批量拆解判 L2，确认后按页面同样的规则创建", async () => {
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

  it("非项目管理者显式指派负责人 / 协作人被判拒绝；不显式指派则创建为未指派", async () => {
    const ctx = await f.ctx("bob");
    const assign = await f.call(ctx, "pms_create_task", { title: "越权指派", project: "Alpha", assignee: "alice" });
    assert.equal(assign.ok, false);
    assert.match(assign.result.error, /仅项目管理者可安排任务负责人/);
    const collab = await f.call(ctx, "pms_create_task", { title: "越权协作", project: "Alpha", collaborators: ["alice"] });
    assert.equal(collab.ok, false);
    assert.match(collab.result.error, /协作者/);
    const plain = await f.call(ctx, "pms_create_task", { title: "未指派任务", project: "Alpha" });
    assert.equal(plain.ok, true, JSON.stringify(plain.result));
    assert.equal((await confirmDraft(db, plain.result.draftId, ids.bob)).status, "CONFIRMED");
    const t = await db.task.findFirstOrThrow({ where: { title: "未指派任务" } });
    assert.equal(t.assigneeId, null, "非管理者默认不指派");
    assert.equal(t.reporterId, ids.bob);
    // 更新路径同样拒绝
    const upd = await f.call(ctx, "pms_update_task", { taskId: t.id, assignee: "bob" });
    assert.equal(upd.ok, false);
    assert.match(upd.result.error, /仅项目管理者可安排任务负责人/);
    await db.task.delete({ where: { id: t.id } });
  });

  it("只读成员与非成员不能在项目中创建任务；独立任务不能设置里程碑", async () => {
    const vic = await f.call(await f.ctx("vic"), "pms_create_task", { title: "x", project: "Alpha" });
    assert.equal(vic.ok, false);
    assert.match(vic.result.error, /只有项目「Alpha」的成员可以编辑任务/);
    const gamma = await f.call(await f.ctx("alice"), "pms_create_task", { title: "x", project: "GAM" });
    assert.equal(gamma.ok, false);
    const ms = await f.call(await f.ctx("alice"), "pms_create_task", { title: "x", milestone: "M1" });
    assert.equal(ms.ok, false);
    assert.match(ms.result.error, /独立任务没有里程碑/);
  });

  it("pms_update_task 按 TSK 编号改状态判 L1 且可撤销；评论与登记工时可用", async () => {
    const ctx = await f.ctx("alice");
    const r = await f.call(ctx, "pms_update_task", { taskId: "TSK-2", status: "IN_PROGRESS" });
    assert.equal(r.ok, true, JSON.stringify(r.result));
    assert.equal(r.result.status, "executed");
    assert.equal(r.result.risk, "L1");
    assert.equal((await task(ids.tsk2)).status, "IN_PROGRESS");
    await undoActionDraft(db, r.result.draftId, ids.alice);
    assert.equal((await task(ids.tsk2)).status, "TODO");

    const c = await f.call(ctx, "pms_add_task_comment", { taskId: "TSK-2", content: "备注一下" });
    assert.equal(c.ok, true, JSON.stringify(c.result));
    assert.equal(await db.comment.count({ where: { targetType: "task", targetId: ids.tsk2 } }), 1);
    const h = await f.call(ctx, "pms_log_work_hours", { taskId: "TSK-2", hours: 1.5 });
    assert.equal(h.ok, true, JSON.stringify(h.result));
    assert.equal(await db.timeLog.count({ where: { taskId: ids.tsk2 } }), 1);
  });

  it("pms_update_task 移入项目判 L2：确认后重新编号为项目序号，再移出变回独立任务", async () => {
    const ctx = await f.ctx("alice");
    const move = await f.call(ctx, "pms_update_task", { taskId: "TSK-2", project: "Alpha" });
    assert.equal(move.ok, true, JSON.stringify(move.result));
    assert.equal(move.result.risk, "L2");
    assert.equal(move.result.status, "pending_confirmation");
    const card = await f.card(move.result.draftId);
    assert.deepEqual(card.draft!.action!.diff!.find((d: any) => d.label === "项目"), { label: "项目", before: "独立任务", after: "Alpha" });
    assert.equal((await confirmDraft(db, move.result.draftId, ids.alice)).status, "CONFIRMED");
    const moved = await task(ids.tsk2);
    assert.equal(moved.projectId, ids.alpha);
    assert.ok(moved.no >= 4, `移入后接着 Alpha 的编号，实际 ${moved.no}`);

    const back = await f.call(ctx, "pms_update_task", { taskId: `ALP-${moved.no}`, project: "" });
    assert.equal(back.ok, true, JSON.stringify(back.result));
    assert.equal((await confirmDraft(db, back.result.draftId, ids.alice)).status, "CONFIRMED");
    const out = await task(ids.tsk2);
    assert.equal(out.projectId, null);
    assert.ok(out.no > 2, "重新拿独立任务编号");
    ids.tsk2no = String(out.no);

    const submove = await f.call(ctx, "pms_update_task", { taskId: "TSK-2", project: "Alpha" });
    assert.equal(submove.ok, false, "编号已失效，旧的 TSK-2 不再指向该任务或命中别的任务");
  });

  it("非目标项目管理者确认 AI 移入带负责人任务：执行失败、任务不变且恰好一条 denied 审计", async () => {
    const deniedCount = (taskId: string) => db.auditLog.count({ where: { entityType: "task", entityId: taskId, action: "denied" } });
    const t = await db.task.create({
      data: { projectId: null, no: 9101, title: "AI 越权移入项目", status: "TODO", priority: "MEDIUM", assigneeId: ids.bob, reporterId: ids.bob },
    });
    const before = await deniedCount(t.id);
    const move = await f.call(await f.ctx("bob"), "pms_update_task", { taskId: t.id, project: "Alpha" });
    assert.equal(move.ok, true, JSON.stringify(move.result));
    assert.equal(move.result.status, "pending_confirmation");
    const out = await confirmDraft(db, move.result.draftId, ids.bob);
    assert.equal(out.status, "FAILED");
    assert.equal(await deniedCount(t.id), before + 1, "AI 移入项目越权恰好一条审计");
    const unchanged = await task(t.id);
    assert.equal(unchanged.projectId, null);
    assert.equal(unchanged.assigneeId, ids.bob);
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
