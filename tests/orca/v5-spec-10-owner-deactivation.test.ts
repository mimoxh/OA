// OA × Orca v5 #10「所有者账号停用的级联处理」：
// 新接口 setUsersActive(client, actor, userIds, active)，放在不依赖 next 的成员管理服务模块。
// 约定位置：src/lib/auth/admin-guard.ts（现有不依赖 next/* 的成员 / 角色后台写操作模块；停用逻辑今天在 src/app/(app)/settings/actions.ts 的 setMemberActive 事务里，实现时抽出）。
// 停用所有者后：他的 Bot 对所有人不可见（含原被授权人），授权清空，Bot 退出所有项目，在跑任务取消、负责人改回未分配，项目管理者收到通知；
// 整个过程中超管入口看不到这些 Bot 的内容。恢复后：所有者能再看到 Bot；原授权与项目成员关系不自动恢复。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  assertNoLeak,
  botChats,
  botMarkers,
  callRoute,
  conversationsOf,
  createUser,
  enableOrcaAndPms,
  grantAs,
  listBotMembers,
  listGrants,
  mustCreateTask,
  notificationsOf,
  RealtimeCapture,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  taskDetailOf,
  taskRunOf,
  type OwnerBot,
  type OwnerNode,
  type SeededProject,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db, type DbClient } from "@/lib/db";
import type { CurrentUser } from "@/lib/auth/dal";
import * as memberAdmin from "@/lib/auth/admin-guard";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { resolveMessagesRedirect } from "@/lib/im/messages-nav";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { GET as botsListRoute } from "@/app/api/orca/bots/route";
import { GET as botDetailRoute } from "@/app/api/orca/bots/[id]/route";
import { GET as searchRoute } from "@/app/api/search/route";

type SetUsersActive = (client: DbClient, actor: CurrentUser, userIds: string[], active: boolean) => Promise<unknown>;

/** 约定的新接口；尚未实现时以断言失败（功能缺失）呈现，而不是导入错误 */
function setUsersActive(): SetUsersActive {
  const fn = (memberAdmin as unknown as Record<string, unknown>).setUsersActive;
  assert.equal(typeof fn, "function", "src/lib/auth/admin-guard.ts 应导出 setUsersActive(client, actor, userIds, active)");
  return fn as SetUsersActive;
}

let rt: RealtimeCapture;
let node: OwnerNode;
let bot: OwnerBot;
let owner: V5User;
let grantee: V5User;
let projectManager: V5User;
let superAdmin: V5User;
let project: SeededProject;
let taskId = "";
let notificationsBefore = 0;

let deactivated: Promise<void> | null = null;
let restored: Promise<void> | null = null;

/** 停用所有者（整组只执行一次；接口缺失时各用例都在此失败） */
async function ensureOwnerDeactivated(): Promise<void> {
  const fn = setUsersActive();
  deactivated ??= (async () => {
    await fn(db, await actorOf(superAdmin), [owner.id], false);
  })();
  await deactivated;
}

async function ensureOwnerRestored(): Promise<void> {
  await ensureOwnerDeactivated();
  const fn = setUsersActive();
  restored ??= (async () => {
    await fn(db, await actorOf(superAdmin), [owner.id], true);
  })();
  await restored;
}

/** 超管经各入口都看不到这些 Bot 的名称与内容 */
async function assertSuperAdminSeesNothing(): Promise<void> {
  const list = await callRoute<{ bots: { id: string }[] }>(superAdmin, botsListRoute, { url: "/api/orca/bots" });
  assertNoLeak(list.body, botMarkers(bot), "超管的 Bot 列表");
  const detail = await callRoute(superAdmin, botDetailRoute, { url: `/api/orca/bots/${bot.id}`, params: { id: bot.id } });
  assert.equal(detail.status, 404, detail.text);
  const search = await callRoute(superAdmin, searchRoute, { url: `/api/search?q=${encodeURIComponent(bot.name)}` });
  assertNoLeak(search.body, botMarkers(bot), "超管的全局搜索");
  const audit = await loadAuditListForViewer(db, await actorOf(superAdmin), { page: 1, pageSize: 500 });
  assertNoLeak(audit, botMarkers(bot), "超管的审计列表");
  assertNoLeak(await loadContactsOrcaBots(db, await actorOf(superAdmin)), botMarkers(bot), "超管的通讯录");
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("被授权人");
  projectManager = await createUser("项目管理者");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner);
  bot = node.bots.mimo;
  await grantAs(owner, bot.id, grantee, "USE");
  assert.ok(await resolveMessagesRedirect(db, await actorOf(grantee), { orcaBot: bot.id }), "被授权人打开过 Bot 单聊");
  project = await seedProject(projectManager, [
    { user: owner, role: "owner" },
    { user: grantee, role: "member" },
  ]);
  await seedProjectBinding(project, node);
  const added = await addBotMember(owner, project.id, bot.id);
  assert.equal(added.status, 200, added.text);
  const task = await mustCreateTask(owner, project.id, { title: "所有者停用-任务", assigneeId: bot.virtualUserId });
  assert.equal(task.takeover[0]?.status, "dispatched");
  taskId = task.id;
  const plan = await node.bridge.nextTaskCommand(taskId, "task.plan_requested");
  const progress = await node.bridge.progress(plan.id, { phaseStatus: "PLANNING", statusText: "正在规划" });
  assert.equal(progress.status, 200, progress.text);
  notificationsBefore = (await notificationsOf(projectManager)).length;
});

after(async () => {
  await rt.close();
});

describe("#10 前置（停用前的现状）", () => {
  it("被授权人能看到 Bot；任务由 Bot 接手且规划进行中；超管看不到 Bot", async () => {
    const contacts = await loadContactsOrcaBots(db, await actorOf(grantee));
    assert.ok(contacts.some((c) => c.botId === bot.id));
    const detail = await taskDetailOf(owner, taskId);
    assert.equal(detail?.task.assigneeId, bot.virtualUserId);
    assert.equal((await taskRunOf(owner, taskId)).body.run?.status, "PLANNING");
    await assertSuperAdminSeesNothing();
  });
});

describe("#10 停用所有者", () => {
  it("他的 Bot 对所有人不可见（含原被授权人），超管入口同样看不到", { todo: "#10 所有者停用级联" }, async () => {
    await ensureOwnerDeactivated();
    const contacts = await loadContactsOrcaBots(db, await actorOf(grantee));
    assert.equal(contacts.some((c) => c.botId === bot.id), false, "原被授权人的通讯录里没有该 Bot");
    const conversations = await conversationsOf(grantee);
    assert.equal(conversations.body.conversations.some((c) => c.orca?.botId === bot.id), false, "原被授权人的会话列表里没有 Bot 单聊");
    assert.equal((await botChats(grantee, bot.id)).status, 404, "原被授权人访问 Bot 话题被拒");
    const list = await callRoute<{ bots: { id: string }[] }>(grantee, botsListRoute, { url: "/api/orca/bots" });
    assert.equal(list.body.bots.some((b) => b.id === bot.id), false);
    await assertSuperAdminSeesNothing();
  });

  it("在跑的任务被取消，负责人改回未分配", { todo: "#10 所有者停用级联" }, async () => {
    await ensureOwnerDeactivated();
    const claimed = await node.bridge.claim();
    const run = await taskRunOf(projectManager, taskId);
    assert.ok(
      claimed.some((c) => c.taskId === taskId && c.commandType === "task.cancel_requested") || run.body.run?.status === "CANCELED",
      `运行应被取消，当前 ${run.body.run?.status ?? "无运行"}`,
    );
    const detail = await taskDetailOf(projectManager, taskId);
    assert.equal(detail?.task.assigneeId, null);
  });

  it("项目管理者收到通知，通知里没有 Bot 的 id / 名称", { todo: "#10 所有者停用级联" }, async () => {
    await ensureOwnerDeactivated();
    const list = await notificationsOf(projectManager);
    assert.ok(list.length > notificationsBefore, "项目管理者应收到通知");
    for (const n of list.slice(0, list.length - notificationsBefore)) assertNoLeak(n, botMarkers(bot), "给项目管理者的通知");
  });
});

describe("#10 恢复所有者", () => {
  it("恢复后所有者能再看到 Bot；原授权清空且不自动恢复；Bot 不再是项目成员；超管仍看不到", { todo: "#10 所有者停用级联" }, async () => {
    await ensureOwnerRestored();
    const contacts = await loadContactsOrcaBots(db, await actorOf(owner));
    assert.ok(contacts.some((c) => c.botId === bot.id), "所有者能再看到自己的 Bot");
    const grants = await listGrants(owner, bot.id);
    assert.equal(grants.status, 200, grants.text);
    assert.deepEqual(grants.body.grants, [], "原授权不自动恢复");
    const granteeContacts = await loadContactsOrcaBots(db, await actorOf(grantee));
    assert.equal(granteeContacts.some((c) => c.botId === bot.id), false);
    const members = await listBotMembers(owner, project.id);
    assert.equal(members.body.members.some((m) => m.botId === bot.id), false, "项目成员关系不自动恢复");
    await assertSuperAdminSeesNothing();
  });
});
