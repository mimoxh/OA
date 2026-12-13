// OA × Orca v5 #7「引入人离开项目或授权被收回时的级联处理」：
// 引入人被移出项目（现有移除项目成员入口），或所有者收回引入人（被授权人）的授权后：该 Bot 退出项目（项目 Bot 成员列表里消失）、
// 它在跑的任务被取消（假 Bridge 领取到取消，或任务 Orca 状态显示已取消）、它负责的任务改回未分配、项目管理者收到一条通知（不含 Bot 信息）；
// 所有者本人作为引入人时，收回别人的授权不影响所有者引入的成员关系。
// 两个场景的动作都在 before 里经真实入口完成（今天就能成功），各用例只观察结果。
import "./setup-db";
import {
  addBotMember,
  assertNoLeak,
  botMarkers,
  createUser,
  deleteGrant,
  enableOrcaAndPms,
  eventsFor,
  grantAs,
  listBotMembers,
  mustCreateTask,
  notificationsOf,
  RealtimeCapture,
  registerOwnerNode,
  runActionAs,
  seedProject,
  seedProjectBinding,
  taskDetailOf,
  taskRunOf,
  type CapturedPush,
  type OwnerBot,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { removeProjectMember } from "@/app/(app)/pms/actions";

type Scenario = {
  label: string;
  project: SeededProject;
  bot: OwnerBot;
  introducer: V5User;
  /** 能看到该 Bot、留在项目里的观察者 */
  observer: V5User;
  taskId: string;
  planCommandId: string;
  notificationsBefore: number;
  activityBefore: number;
  claimedAfter: { commandType: string; taskId: string | null }[];
  pushed: CapturedPush[];
};

let rt: RealtimeCapture;
let node: OwnerNode;
let owner: V5User;
let grantee: V5User;
let otherGrantee: V5User;
let projectManager: V5User;
let member: V5User;
let removal: Scenario;
let revocation: Scenario;
let ownIntroduced: { project: SeededProject; bot: OwnerBot; taskId: string };

/** 把 Bot 设为负责人并让假 Bridge 领取规划指令、回报规划中（运行进行中） */
async function startRun(assigner: V5User, project: SeededProject, bot: OwnerBot, title: string): Promise<{ taskId: string; planCommandId: string }> {
  const task = await mustCreateTask(assigner, project.id, { title, assigneeId: bot.virtualUserId });
  assert.equal(task.takeover[0]?.status, "dispatched", "Bot 应自动接手");
  const plan = await node.bridge.nextTaskCommand(task.id, "task.plan_requested");
  const progress = await node.bridge.progress(plan.id, { phaseStatus: "PLANNING", statusText: "正在规划" });
  assert.equal(progress.status, 200, progress.text);
  return { taskId: task.id, planCommandId: plan.id };
}

async function activityCount(viewer: V5User, taskId: string): Promise<number> {
  return (await taskDetailOf(viewer, taskId))!.task.activity.length;
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("被授权引入人");
  otherGrantee = await createUser("另一位被授权人");
  projectManager = await createUser("项目管理者");
  member = await createUser("普通成员");
  node = await registerOwnerNode(owner);

  // 场景一：所有者是引入人（项目共同管理者），被项目管理者移出项目；被授权人留在项目里做观察者
  {
    const bot = node.bots.mimo;
    await grantAs(owner, bot.id, grantee, "USE");
    const project = await seedProject(projectManager, [
      { user: owner, role: "owner" },
      { user: grantee, role: "member" },
      { user: member, role: "member" },
    ]);
    await seedProjectBinding(project, node);
    const added = await addBotMember(owner, project.id, bot.id);
    assert.equal(added.status, 200, added.text);
    const run = await startRun(owner, project, bot, "引入人离开-任务");
    const notificationsBefore = (await notificationsOf(projectManager)).length;
    const activityBefore = await activityCount(projectManager, run.taskId);
    // 仅为调用现有「移除项目成员」动作取成员行 id（setup 读库，不作断言来源）
    const membership = await db.projectMember.findUniqueOrThrow({ where: { projectId_userId: { projectId: project.id, userId: owner.id } }, select: { id: true } });
    rt.drain();
    const removed = await runActionAs(projectManager, () => removeProjectMember(membership.id));
    assert.ok(removed.ok, removed.ok ? "" : removed.error);
    await rt.settle();
    const pushed = rt.drain();
    const claimedAfter = (await node.bridge.claim()).map((c) => ({ commandType: c.commandType, taskId: c.taskId }));
    removal = { label: "引入人被移出项目", project, bot, introducer: owner, observer: grantee, ...run, notificationsBefore, activityBefore, claimedAfter, pushed };
  }

  // 场景二：被授权人是引入人（项目共同管理者），所有者收回他的授权；所有者作为项目成员观察
  {
    const bot = node.bots.docs;
    await grantAs(owner, bot.id, grantee, "USE");
    const project = await seedProject(projectManager, [
      { user: grantee, role: "owner" },
      { user: owner, role: "member" },
      { user: member, role: "member" },
    ]);
    await seedProjectBinding(project, node);
    const added = await addBotMember(grantee, project.id, bot.id);
    assert.equal(added.status, 200, added.text);
    const run = await startRun(grantee, project, bot, "授权收回-任务");
    const notificationsBefore = (await notificationsOf(projectManager)).length;
    const activityBefore = await activityCount(projectManager, run.taskId);
    rt.drain();
    const revoked = await deleteGrant(owner, bot.id, grantee.id);
    assert.equal(revoked.status, 200, revoked.text);
    await rt.settle();
    const pushed = rt.drain();
    const claimedAfter = (await node.bridge.claim()).map((c) => ({ commandType: c.commandType, taskId: c.taskId }));
    revocation = { label: "引入人的授权被收回", project, bot, introducer: grantee, observer: owner, ...run, notificationsBefore, activityBefore, claimedAfter, pushed };
  }

  // 场景三：所有者本人引入；收回别人的授权
  {
    const bot = node.bots.release;
    await grantAs(owner, bot.id, otherGrantee, "USE");
    const project = await seedProject(projectManager, [{ user: owner, role: "owner" }, { user: member, role: "member" }]);
    await seedProjectBinding(project, node);
    const added = await addBotMember(owner, project.id, bot.id);
    assert.equal(added.status, 200, added.text);
    const run = await startRun(owner, project, bot, "所有者引入-任务");
    const revoked = await deleteGrant(owner, bot.id, otherGrantee.id);
    assert.equal(revoked.status, 200, revoked.text);
    ownIntroduced = { project, bot, taskId: run.taskId };
  }
});

after(async () => {
  await rt.close();
});

function scenarioSuite(label: string, pick: () => Scenario) {
  describe(`#7 ${label}`, () => {
    it("该 Bot 退出项目：留在项目里、能看到该 Bot 的人在项目 Bot 成员列表里看不到它", async () => {
      const s = pick();
      const res = await listBotMembers(s.observer, s.project.id);
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.members.some((m) => m.botId === s.bot.id), false, "Bot 应已退出项目");
    });

    it("它在跑的任务被取消（假 Bridge 领取到取消，或任务 Orca 状态为已取消）", async () => {
      const s = pick();
      const canceledByBridge = s.claimedAfter.some((c) => c.commandType === "task.cancel_requested" && c.taskId === s.taskId);
      const run = await taskRunOf(projectManager, s.taskId);
      assert.equal(run.status, 200, run.text);
      assert.ok(canceledByBridge || run.body.run?.status === "CANCELED", `运行应被取消，当前 ${run.body.run?.status ?? "无运行"}`);
    });

    it("它负责的任务负责人改回未分配", async () => {
      const s = pick();
      const detail = await taskDetailOf(projectManager, s.taskId);
      assert.equal(detail?.task.assigneeId, null);
    });

    it("项目管理者收到一条通知，通知里没有 Bot 的 id / 名称", async () => {
      const s = pick();
      // 两个场景的项目管理者是同一人且都在 before 里先后执行：只数指向本场景项目的通知（新项目，级联前为 0 条）
      const list = (await notificationsOf(projectManager)).filter((n) => (n.link ?? "").includes(s.project.id));
      assert.ok(list.length <= s.notificationsBefore + 1);
      assert.equal(list.length, 1, "应恰好新增一条通知");
      assertNoLeak(list[0], botMarkers(s.bot), "给项目管理者的通知");
    });

    it("任务里多一条记录（活动记录）", async () => {
      const s = pick();
      assert.ok((await activityCount(projectManager, s.taskId)) > s.activityBefore, "级联应在任务活动里留下记录");
    });

    it("级联期间推给无权者（项目管理者、普通成员）的事件里没有 Bot 的 id / 名称", async () => {
      const s = pick();
      for (const viewer of [projectManager, member]) for (const json of eventsFor(s.pushed, viewer.id)) assertNoLeak(json, botMarkers(s.bot), "推给无权者的事件");
    });
  });
}

scenarioSuite("引入人被移出项目", () => removal);
scenarioSuite("所有者收回引入人（被授权人）的授权", () => revocation);

describe("#7 所有者本人作为引入人", () => {
  it("收回别人的授权不影响所有者引入的成员关系与在跑任务", async () => {
    const members = await listBotMembers(owner, ownIntroduced.project.id);
    assert.equal(members.status, 200, members.text);
    assert.ok(members.body.members.some((m) => m.botId === ownIntroduced.bot.id), "Bot 仍在项目中");
    const detail = await taskDetailOf(owner, ownIntroduced.taskId);
    assert.equal(detail?.task.assigneeId, ownIntroduced.bot.virtualUserId, "负责人仍是该 Bot");
    const run = await taskRunOf(owner, ownIntroduced.taskId);
    assert.notEqual(run.body.run?.status, "CANCELED");
  });
});
