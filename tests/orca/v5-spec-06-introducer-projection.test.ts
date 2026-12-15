// OA × Orca v5 #6「Bot 项目成员记录引入人，对他人投影为引入人」：
// 引入人 = 把 Bot 加进项目的人（ProjectOrcaBot.createdById）。这里由被授权的项目共同管理者引入（引入人 ≠ 所有者，便于区分）。
// 既非所有者也非被授权人的查看者，在任务详情、项目任务列表、评论作者、活动记录里，凡是该 Bot 的位置都显示为引入人
// { id: <引入人 id>, name: <引入人姓名>, aiAssisted: true }，返回体任何位置都不出现 Bot 的 id 或名称；所有者与被授权人看到 Bot 本身。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  callRoute,
  listBotMembers,
  approvePlan,
  assertNoLeak,
  botMarkers,
  createUser,
  deliverDevelop,
  deliverPlan,
  enableOrcaAndPms,
  grantAs,
  mustCreateTask,
  RealtimeCapture,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  taskDetailOf,
  updateTaskAs,
  type OwnerBot,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { queryRows } from "@/lib/base/server/service";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { DELETE as botMembersDeleteRoute } from "@/app/api/orca/projects/[projectId]/bot-members/route";

let rt: RealtimeCapture;
let node: OwnerNode;
let bot: OwnerBot;
let owner: V5User;
let introducer: V5User;
let projectManager: V5User;
let member: V5User;
let superAdmin: V5User;
let project: SeededProject;
let taskId = "";
let collabTaskId = "";

type Person = { id?: string; name?: string; aiAssisted?: boolean } | null | undefined;

/** spec 字面约定的引入人投影 */
function assertIntroducer(person: Person, where: string): void {
  assert.ok(person, `${where}：应有人员信息`);
  assert.equal(person.id, introducer.id, `${where}：id 应为引入人`);
  assert.equal(person.name, introducer.name, `${where}：name 应为引入人姓名`);
  assert.equal(person.aiAssisted, true, `${where}：应带「由 AI 协助」标记`);
}

/** 既非所有者也非被授权人的查看者（取值延迟到用例执行时：用户在 before 里才建出来） */
const OTHERS = [
  ["项目管理者", () => projectManager],
  ["普通成员", () => member],
  ["超管", () => superAdmin],
] as const;

async function taskRow(viewer: V5User) {
  const page = await queryRows({ client: db, user: await actorOf(viewer) }, "pms", "task", { scope: { projectId: project.id }, limit: 100 });
  return { page, row: page.rows.find((r) => r.id === taskId) };
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  introducer = await createUser("引入人");
  projectManager = await createUser("项目管理者");
  member = await createUser("普通成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner);
  bot = node.bots.mimo;
  await grantAs(owner, bot.id, introducer, "USE");
  project = await seedProject(projectManager, [
    { user: introducer, role: "owner" },
    { user: owner, role: "member" },
    { user: member, role: "member" },
  ]);
  await seedProjectBinding(project, node);
  const added = await addBotMember(introducer, project.id, bot.id);
  assert.equal(added.status, 200, added.text);

  // 先建任务再指派给 Bot（产生指派动态），走完规划 → 拍板 → 开发，Bot 交回 PR 并在任务里留下评论
  taskId = (await mustCreateTask(introducer, project.id, { title: "引入人投影任务" })).id;
  const assigned = await updateTaskAs(introducer, taskId, { assigneeId: bot.virtualUserId });
  assert.ok(assigned.ok, assigned.ok ? "" : assigned.error);
  assert.equal(assigned.data.orcaTakeover[0]?.status, "dispatched");
  await deliverPlan(node, taskId);
  await approvePlan(introducer, taskId);
  await deliverDevelop(node, taskId);

  // 第二个任务：人类负责人 + Bot 协作人
  const collab = await mustCreateTask(introducer, project.id, { title: "引入人投影-协作任务", assigneeId: member.id, collaboratorIds: [bot.virtualUserId] });
  assert.equal(collab.takeover.find((t) => t.role === "collaborator")?.status, "dispatched");
  collabTaskId = collab.id;
});

after(async () => {
  await rt.close();
});

describe("#6 所有者与被授权人看到 Bot 本身", () => {
  for (const [label, viewer] of [["所有者", () => owner], ["被授权的引入人", () => introducer]] as const) {
    it(`${label}：负责人与评论作者都是 Bot`, async () => {
      const detail = await taskDetailOf(viewer(), taskId);
      assert.ok(detail);
      assert.equal(detail.task.assigneeId, bot.virtualUserId);
      const botComment = detail.task.comments.find((c) => c.authorId === bot.virtualUserId);
      assert.ok(botComment, "Bot 交付的评论作者是 Bot");
      assert.ok(botComment.author?.name.includes(bot.name));
      const { row } = await taskRow(viewer());
      assert.equal(row?.properties.sys_assignee, bot.virtualUserId);
      const collab = await taskDetailOf(viewer(), collabTaskId);
      assert.ok(collab?.task.collaboratorIds.includes(bot.virtualUserId), "协作人是 Bot 本身");
    });
  }
});

describe("#6 其他人：返回体任何位置都没有 Bot 的 id 或名称", () => {
  for (const [label, viewerOf] of OTHERS) {
    it(`${label}：任务详情与项目任务列表零泄露`, async () => {
      const detail = await taskDetailOf(viewerOf(), taskId);
      assert.ok(detail, `${label} 能看到该任务`);
      assertNoLeak(detail, botMarkers(bot), `${label} 的任务详情`);
      const { page } = await taskRow(viewerOf());
      assertNoLeak(page, botMarkers(bot), `${label} 的项目任务列表`);
    });
  }
});

describe("#6 其他人：凡是 Bot 的位置都显示为引入人", () => {
  for (const [label, viewerOf] of OTHERS) {
    it(`${label}：任务详情负责人是引入人 { id, name, aiAssisted: true }`, async () => {
      const detail = await taskDetailOf(viewerOf(), taskId);
      assert.ok(detail);
      assert.equal(detail.task.assigneeId, introducer.id, "负责人 id 是引入人");
      assertIntroducer((detail.task as { assignee?: Person }).assignee, "任务详情负责人");
    });

    it(`${label}：项目任务列表里该任务的负责人是引入人`, async () => {
      const { row } = await taskRow(viewerOf());
      assert.ok(row, `${label} 的任务列表应有该任务`);
      assert.equal(row.properties.sys_assignee, introducer.id);
    });

    it(`${label}：Bot 交付的评论作者显示为引入人`, async () => {
      const ownerView = await taskDetailOf(owner, taskId);
      const botCommentIds = new Set(ownerView!.task.comments.filter((c) => c.authorId === bot.virtualUserId).map((c) => c.id));
      assert.ok(botCommentIds.size > 0, "所有者视角应有 Bot 的评论");
      const detail = await taskDetailOf(viewerOf(), taskId);
      const projected = detail!.task.comments.filter((c) => botCommentIds.has(c.id));
      assert.equal(projected.length, botCommentIds.size, "评论本身保留");
      for (const c of projected) {
        assert.equal(c.authorId, introducer.id, "评论作者 id 是引入人");
        assertIntroducer(c.author as Person, "评论作者");
      }
    });

    it(`${label}：Bot 作为协作人的位置显示为引入人`, async () => {
      const detail = await taskDetailOf(viewerOf(), collabTaskId);
      assert.ok(detail);
      assertNoLeak(detail, botMarkers(bot), `${label} 的协作任务详情`);
      assert.ok(detail.task.collaboratorIds.includes(introducer.id), "协作人里应出现引入人");
    });

    it(`${label}：活动记录里提到 Bot 的地方显示为引入人姓名`, async () => {
      const ownerView = await taskDetailOf(owner, taskId);
      const botActivityIds = new Set(ownerView!.task.activity.filter((a) => (a.detail ?? "").includes(bot.name)).map((a) => a.id));
      assert.ok(botActivityIds.size > 0, "所有者视角应有提到 Bot 的指派动态");
      const detail = await taskDetailOf(viewerOf(), taskId);
      for (const a of detail!.task.activity.filter((x) => botActivityIds.has(x.id))) {
        assert.ok((a.detail ?? "").includes(introducer.name), `动态「${a.detail}」应显示引入人姓名`);
      }
    });
  }
});

// 负责人新决定 B：对 Bot 有 use 能力的项目成员（所有者 / 使用级 / 管理级被授权人）都能把它带进项目，不再要求项目管理权；
// 引入人 = 加 Bot 的那个人。非项目成员、对 Bot 没有 use 能力的人加 Bot 一律拒绝（零写入、零推送，所有者可见拒绝审计）。
describe("负责人新决定 B：普通项目成员把自己能用的 Bot 带进项目", () => {
  let bOwner: V5User;
  let bMember: V5User;
  let bOther: V5User;
  let bOutsider: V5User;
  let bNoCap: V5User;
  let bNode: OwnerNode;
  let bProject: SeededProject;

  const ownerDenied = async (actor: V5User) =>
    (await loadAuditListForViewer(db, await actorOf(bOwner), { action: "denied", operator: actor.id, page: 1, pageSize: 200 })).total;
  const projectBotIds = async (viewer: V5User): Promise<string[]> => ((await listBotMembers(viewer, bProject.id)).body.members ?? []).map((m) => m.botId as string);

  before(async () => {
    bOwner = await createUser("B所有者");
    bMember = await createUser("B使用级成员");
    bOther = await createUser("B其他成员");
    bOutsider = await createUser("B非成员被授权人");
    bNoCap = await createUser("B无能力成员");
    bNode = await registerOwnerNode(bOwner);
    for (const u of [bMember, bOutsider]) await grantAs(bOwner, bNode.bots.mimo.id, u, "USE");
    // 所有者是项目管理者（只有项目管理者能设负责人），使用级被授权人与其他人是普通成员
    bProject = await seedProject(bOwner, [
      { user: bMember, role: "member" },
      { user: bOther, role: "member" },
      { user: bNoCap, role: "member" },
    ]);
    await seedProjectBinding(bProject, bNode);
  });

  it("使用级被授权的普通成员加 Bot 成功，他人视角里 Bot 显示为该成员（引入人）+「由 AI 协助」", async () => {
    const bot = bNode.bots.mimo;
    const added = await addBotMember(bMember, bProject.id, bot.id);
    assert.equal(added.status, 200, added.text);
    assert.ok((await projectBotIds(bMember)).includes(bot.id), "引入人的项目 Bot 成员列表含该 Bot");
    const task = await mustCreateTask(bOwner, bProject.id, { title: "决定B-引入人投影", assigneeId: bot.virtualUserId });
    const detail = await taskDetailOf(bOther, task.id);
    assert.ok(detail);
    assert.equal(detail.task.assigneeId, bMember.id, "他人看到的负责人是引入人（加 Bot 的普通成员）");
    const assignee = (detail.task as { assignee?: Person }).assignee;
    assert.equal(assignee?.id, bMember.id);
    assert.equal(assignee?.name, bMember.name);
    assert.equal(assignee?.aiAssisted, true);
    assertNoLeak(detail, botMarkers(bot), "他人的任务详情");
  });

  it("对该 Bot 有 use 能力但不是项目成员：403，零写入、零推送，所有者审计可见拒绝记录", async () => {
    const bot = bNode.bots.docs;
    await grantAs(bOwner, bot.id, bOutsider, "USE");
    const deniedBefore = await ownerDenied(bOutsider);
    rt.drain();
    const res = await addBotMember(bOutsider, bProject.id, bot.id);
    assert.ok([403, 404].includes(res.status), res.text);
    await rt.settle();
    assert.equal(rt.drain().filter((i) => i.event.type === "orca.project.bots").length, 0, "零推送");
    assert.equal((await projectBotIds(bOwner)).includes(bot.id), false, "零写入");
    assert.equal(await ownerDenied(bOutsider), deniedBefore + 1, "所有者审计可见拒绝记录");
  });

  it("项目成员但对该 Bot 没有 use 能力：404，零写入、零推送、零泄露，所有者审计可见拒绝记录", async () => {
    const bot = bNode.bots.release;
    const deniedBefore = await ownerDenied(bNoCap);
    rt.drain();
    const res = await addBotMember(bNoCap, bProject.id, bot.id);
    assert.equal(res.status, 404, res.text);
    assertNoLeak(res.body, botMarkers(bot), "拒绝响应");
    await rt.settle();
    assert.equal(rt.drain().filter((i) => i.event.type === "orca.project.bots").length, 0, "零推送");
    assert.equal((await projectBotIds(bOwner)).includes(bot.id), false, "零写入");
    assert.equal(await ownerDenied(bNoCap), deniedBefore + 1, "所有者审计可见拒绝记录");
  });

  it("移除：引入人（普通成员）可以移除自己带进来的 Bot", async () => {
    const bot = bNode.bots.frontend;
    await grantAs(bOwner, bot.id, bMember, "USE");
    const added = await addBotMember(bMember, bProject.id, bot.id);
    assert.equal(added.status, 200, added.text);
    const removed = await callRoute(bMember, botMembersDeleteRoute, { url: `/api/orca/projects/${bProject.id}/bot-members`, method: "DELETE", params: { projectId: bProject.id }, body: { botId: bot.id } });
    assert.equal(removed.status, 200, removed.text);
    assert.equal((await projectBotIds(bOwner)).includes(bot.id), false);
  });
});
