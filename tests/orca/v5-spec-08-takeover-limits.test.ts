// OA × Orca v5 #8「任务接手的状态上限与交付方式」：
// 负责人 Bot 经假 Bridge 回执推进任务，任务状态最多到 REVIEW（待验收），不会变成 DONE（包括 PR 合并回执）；协作人 Bot 的回执不改变任务状态；
// 项目没绑 Orca 仓库时 Bot 的交付以任务评论 / 附件出现；把 Bot 移出任务立即产生取消指令（假 Bridge 领取到），已有评论保留，任务里多一条记录。
// 每个用例各建自己的任务，互不依赖。
import "./setup-db";
import {
  addBotMember,
  approvePlan,
  createTaskAs,
  createUser,
  deliverDevelop,
  deliverMerge,
  deliverPlan,
  DEVELOP_RECEIPT,
  enableOrcaAndPms,
  mustCreateTask,
  PLAN_RECEIPT,
  RealtimeCapture,
  registerOwnerNode,
  requestMerge,
  seedProject,
  seedProjectBinding,
  taskDetailOf,
  taskRunOf,
  updateTaskAs,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

let rt: RealtimeCapture;
let node: OwnerNode;
let owner: V5User;
let projectManager: V5User;
let member: V5User;
let project: SeededProject;
let unboundProject: SeededProject;

const statusOf = async (taskId: string) => (await taskDetailOf(projectManager, taskId))!.task.status;

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  projectManager = await createUser("项目管理者");
  member = await createUser("普通成员");
  node = await registerOwnerNode(owner);
  project = await seedProject(projectManager, [
    { user: owner, role: "owner" },
    { user: member, role: "member" },
  ]);
  await seedProjectBinding(project, node);
  for (const bot of [node.bots.mimo, node.bots.docs]) {
    const added = await addBotMember(owner, project.id, bot.id);
    assert.equal(added.status, 200, added.text);
  }
  unboundProject = await seedProject(projectManager, [{ user: owner, role: "owner" }]);
  const addedUnbound = await addBotMember(owner, unboundProject.id, node.bots.mimo.id);
  assert.equal(addedUnbound.status, 200, addedUnbound.text);
});

after(async () => {
  await rt.close();
});

describe("#8 负责人 Bot：状态最多到待验收", () => {
  it("规划 → 拍板 → 开发完成回执后，任务状态为 REVIEW（待验收）", async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "负责人推进到待验收", assigneeId: node.bots.mimo.virtualUserId });
    await deliverPlan(node, id);
    await approvePlan(owner, id);
    await deliverDevelop(node, id);
    assert.equal(await statusOf(id), "REVIEW");
  });

  it("PR 合并回执后任务状态仍为 REVIEW，不会变成 DONE", { todo: "#8 接手状态上限" }, async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "合并回执不完成任务", assigneeId: node.bots.mimo.virtualUserId });
    await deliverPlan(node, id);
    await approvePlan(owner, id);
    await deliverDevelop(node, id);
    await requestMerge(owner, id);
    await deliverMerge(node, id);
    assert.equal(await statusOf(id), "REVIEW", "完成必须由所有者、被授权人或项目管理者确认");
  });

  it("重复设置同一 Bot 为负责人不重复派单", async () => {
    const { id, takeover } = await mustCreateTask(owner, project.id, { title: "重复设置幂等", assigneeId: node.bots.mimo.virtualUserId });
    assert.equal(takeover[0]?.status, "dispatched");
    const again = await updateTaskAs(owner, id, { assigneeId: node.bots.mimo.virtualUserId });
    assert.ok(again.ok, again.ok ? "" : again.error);
    assert.deepEqual(again.data.orcaTakeover, []);
    await node.bridge.nextTaskCommand(id, "task.plan_requested");
    assert.equal(await node.bridge.next((c) => c.taskId === id), undefined, "只有一条规划指令");
  });
});

describe("#8 协作人 Bot：回执不改变任务状态", () => {
  it("协作人 Bot 的规划回执不改变任务状态", async () => {
    const { id, takeover } = await mustCreateTask(owner, project.id, { title: "协作人规划", assigneeId: member.id, collaboratorIds: [node.bots.docs.virtualUserId] });
    assert.equal(takeover.find((t) => t.role === "collaborator")?.status, "dispatched");
    const before = await statusOf(id);
    await deliverPlan(node, id);
    assert.equal(await statusOf(id), before);
  });

  it("协作人 Bot 的开发进度与完成回执不改变任务状态", { todo: "#8 接手状态上限" }, async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "协作人开发", assigneeId: member.id, collaboratorIds: [node.bots.docs.virtualUserId] });
    await deliverPlan(node, id);
    await approvePlan(owner, id);
    const before = await statusOf(id);
    await deliverDevelop(node, id);
    assert.equal(await statusOf(id), before, "协作人 Bot 的回执不得推进任务状态");
  });
});

describe("#8 交付方式：项目没绑 Orca 仓库", () => {
  it("Bot 照常接手，交付以任务评论出现（经任务详情确认）", { todo: "#8 未绑定仓库的交付" }, async () => {
    const created = await createTaskAs(owner, unboundProject.id, { title: "未绑定仓库交付", assigneeId: node.bots.mimo.virtualUserId });
    assert.ok(created.ok, created.ok ? "" : `${created.code ?? ""} ${created.error}`);
    assert.equal(created.data.takeover[0]?.status, "dispatched");
    const cmd = await node.bridge.next((c) => c.taskId === created.data.id);
    assert.ok(cmd, "Bridge 应领取到该任务的接手指令");
    // 回执沿用现有规划完成回执契约（规划 / 方案 Markdown）
    const done = await node.bridge.complete(cmd.id, PLAN_RECEIPT);
    assert.equal(done.status, 200, done.text);
    const detail = await taskDetailOf(owner, created.data.id);
    assert.ok(detail!.task.comments.some((c) => c.content.includes("实施方案")), "方案应以任务评论形式交付");
  });
});

describe("#8 把 Bot 移出任务", () => {
  it("改派给人：立即产生取消指令（假 Bridge 领取到）", { todo: "#8 移出即停" }, async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "移出即停", assigneeId: node.bots.mimo.virtualUserId });
    await deliverPlan(node, id);
    await approvePlan(owner, id);
    const develop = await node.bridge.nextTaskCommand(id, "task.develop_approved");
    const progress = await node.bridge.progress(develop.id, { phaseStatus: "DEVELOPING", statusText: "Worker 开发中" });
    assert.equal(progress.status, 200, progress.text);
    const reassigned = await updateTaskAs(owner, id, { assigneeId: member.id });
    assert.ok(reassigned.ok, reassigned.ok ? "" : reassigned.error);
    const cancel = await node.bridge.next((c) => c.taskId === id && c.commandType === "task.cancel_requested");
    assert.ok(cancel, "Bridge 应立即领取到取消指令");
    assert.equal((await taskRunOf(owner, id)).body.run?.status, "CANCELED");
  });

  it("改派给人后，Bot 已交付的评论保留", async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "移出保留产出", assigneeId: node.bots.mimo.virtualUserId });
    await deliverPlan(node, id);
    await approvePlan(owner, id);
    await deliverDevelop(node, id);
    const before = (await taskDetailOf(owner, id))!.task.comments.filter((c) => c.authorId === node.bots.mimo.virtualUserId);
    assert.ok(before.some((c) => c.content.includes(String(DEVELOP_RECEIPT.prNumber))), "Bot 已回写 PR 评论");
    const reassigned = await updateTaskAs(owner, id, { assigneeId: member.id });
    assert.ok(reassigned.ok, reassigned.ok ? "" : reassigned.error);
    const after = (await taskDetailOf(owner, id))!.task.comments.map((c) => c.id);
    for (const c of before) assert.ok(after.includes(c.id), "Bot 的评论应保留");
  });

  it("改派给人后，任务里多一条 Bot 停止的记录（除改派动态外）", { todo: "#8 移出即停" }, async () => {
    const { id } = await mustCreateTask(owner, project.id, { title: "移出留痕", assigneeId: node.bots.mimo.virtualUserId });
    await deliverPlan(node, id);
    const before = (await taskDetailOf(projectManager, id))!.task.activity.length;
    const reassigned = await updateTaskAs(owner, id, { assigneeId: member.id });
    assert.ok(reassigned.ok, reassigned.ok ? "" : reassigned.error);
    const after = (await taskDetailOf(projectManager, id))!.task.activity.length;
    assert.ok(after >= before + 2, `活动记录应新增改派动态与 Bot 停止记录两条，实际新增 ${after - before} 条`);
  });
});
