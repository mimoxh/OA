// 表格里点 × 移除协作人（清空时前端写 null）→ 服务端真的移除、停掉 Bot 的执行并告诉操作人；规划失败后的一键重试只重新入队一次。
import "./setup-db";
import {
  actorOf, addBotMember, createUser, enableOrcaAndPms, mustCreateTask, mustSucceed, RealtimeCapture, registerOwnerNode, runActionAs, seedProject, seedProjectBinding, updateTaskAs,
  type OwnerNode, type SeededProject, type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { retryOrcaRunAction } from "@/app/(app)/orca/actions";
import { updateRow } from "@/lib/base/server/service";
import { db } from "@/lib/db";
import { describeTakeoverOutcome } from "@/lib/orca/task-takeover-shared";

let rt: RealtimeCapture;
let node: OwnerNode;
let owner: V5User;
let manager: V5User;
let member: V5User;
let project: SeededProject;
let unbound: SeededProject;

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  manager = await createUser("项目管理者");
  member = await createUser("普通成员");
  node = await registerOwnerNode(owner);
  const members = [{ user: owner, role: "owner" as const }, { user: member, role: "member" as const }];
  project = await seedProject(manager, members);
  unbound = await seedProject(manager, members);
  await seedProjectBinding(project, node);
  for (const p of [project, unbound]) mustSucceed(await addBotMember(owner, p.id, node.bots.mimo.id), "把 Bot 拉进项目");
});
after(async () => {
  await rt.close();
});

const patchRow = async (user: V5User, taskId: string, properties: Record<string, unknown>) =>
  updateRow({ client: db, user: await actorOf(user) } as never, "pms", "task", taskId, { properties } as never);
const collaborators = async (taskId: string) => (await db.taskCollaborator.findMany({ where: { taskId } })).map((c) => c.userId);
const runStatus = async (taskId: string) => (await db.taskOrcaRun.findUnique({ where: { taskId } }))?.status;
const planCommands = (taskId: string) => db.orcaCommand.findMany({ where: { taskId, commandType: "task.plan_requested" }, orderBy: { createdAt: "asc" } });

describe("表格协作人单元格：移除最后一位", () => {
  it("清空写 null 也会移除，不再静默无效", async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "移除成员", assigneeId: owner.id, collaboratorIds: [member.id] });
    const row = await patchRow(owner, id, { sys_collaborators: null });
    assert.deepEqual(await collaborators(id), []);
    assert.deepEqual(row.properties.sys_collaborators, []);
    assert.equal(row.orcaTakeover, undefined, "移除的不是 Bot，没有取消提示");
  });

  it("移除正在执行的 Bot：运行取消、向节点发停止指令，并带回可提示的取消结果", async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "移除执行中的 Bot", assigneeId: owner.id, collaboratorIds: [node.bots.mimo.virtualUserId] });
    await node.bridge.nextTaskCommand(id, "task.plan_requested");
    const row = await patchRow(owner, id, { sys_collaborators: null });
    assert.deepEqual(await collaborators(id), []);
    assert.equal(await runStatus(id), "CANCELED");
    assert.ok(await node.bridge.nextTaskCommand(id, "task.cancel_requested"));
    assert.equal(row.orcaTakeover?.length, 1);
    assert.equal(row.orcaTakeover![0].status, "canceled");
    const toast = describeTakeoverOutcome(row.orcaTakeover!, { context: "update" });
    assert.equal(toast.message, `任务已更新，已取消 Orca · ${node.bots.mimo.name} 在本任务上的执行`);
  });

  it("项目没绑仓库：未完成的评论交付被取消，同样有提示；已经没在执行的 Bot 移除时没有提示", async () => {
    const { id } = await mustCreateTask(owner, unbound.id, { title: "评论交付", assigneeId: owner.id, collaboratorIds: [node.bots.mimo.virtualUserId] });
    const row = await patchRow(owner, id, { sys_collaborators: null });
    assert.equal(row.orcaTakeover?.[0]?.status, "canceled");
    const { id: idle } = await mustCreateTask(owner, project.id, { title: "已失败", assigneeId: owner.id, collaboratorIds: [node.bots.mimo.virtualUserId] });
    const cmd = await node.bridge.nextTaskCommand(idle, "task.plan_requested");
    await node.bridge.fail(cmd.id, { error: "失败" });
    assert.equal((await patchRow(owner, idle, { sys_collaborators: null })).orcaTakeover, undefined);
  });

  it("操作人看不到这只私有 Bot：改派后运行照停，但响应里没有任何 Bot 线索", async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "私有 Bot", assigneeId: node.bots.mimo.virtualUserId });
    const res = await updateTaskAs(manager, id, { assigneeId: member.id });
    assert.ok(res.ok, res.ok ? "" : res.error);
    assert.equal(await runStatus(id), "CANCELED");
    assert.deepEqual(res.data.orcaTakeover, []);
  });
});

describe("规划失败 → 一键重试", () => {
  async function failedPlan(title: string) {
    const { id } = await mustCreateTask(owner, project.id, { title, assigneeId: node.bots.mimo.virtualUserId });
    const cmd = await node.bridge.nextTaskCommand(id, "task.plan_requested");
    const res = await node.bridge.fail(cmd.id, { error: "no_active_sender_terminal" });
    assert.equal(res.status, 200, res.text);
    assert.equal(await runStatus(id), "FAILED");
    return id;
  }

  it("重新入队一条新的 task.plan_requested，Bridge 能领到，不误报已有进行中的流程", async () => {
    const id = await failedPlan("重试一次");
    const res = await runActionAs(owner, () => retryOrcaRunAction(id));
    assert.ok(res.ok, res.ok ? "" : res.error);
    const cmds = await planCommands(id);
    assert.deepEqual(cmds.map((c) => c.status), ["FAILED", "QUEUED"]);
    assert.equal(await runStatus(id), "QUEUED");
    assert.equal((await node.bridge.nextTaskCommand(id, "task.plan_requested")).id, cmds[1].id);
  });

  it("连点两次：只有一次生效，另一次得到明确的冲突提示", async () => {
    const id = await failedPlan("连点两次");
    const actor = await actorOf(owner);
    const { retryOrcaRun } = await import("@/lib/orca/task-loop");
    const results = await Promise.allSettled([retryOrcaRun(db, actor as never, id), retryOrcaRun(db, actor as never, id)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
    assert.equal(rejected.reason.status, 409);
    assert.equal((await planCommands(id)).length, 2, "失败的一条 + 重试的一条");
  });

  it("Bridge 写入的话题检查点随重领的指令带回，且不冲掉运行的轮次标记", async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "检查点", assigneeId: node.bots.mimo.virtualUserId });
    const cmd = await node.bridge.nextTaskCommand(id, "task.plan_requested");
    const token = JSON.parse((await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: id } })).checkpointJson ?? "{}").roundToken;
    assert.equal((await node.bridge.progress(cmd.id, { statusText: "等待", checkpoint: { topicSessionId: "topic-1" } })).status, 200);
    await node.bridge.progress(cmd.id, { statusText: "仍在等待" });
    await db.orcaCommand.update({ where: { id: cmd.id }, data: { claimLeaseUntil: new Date(Date.now() - 1000) } });
    const again = await node.bridge.nextTaskCommand(id, "task.plan_requested");
    assert.equal(again.id, cmd.id);
    assert.equal((again.checkpoint as { topicSessionId?: string }).topicSessionId, "topic-1");
    assert.equal(JSON.parse((await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: id } })).checkpointJson ?? "{}").roundToken, token);
  });
});
