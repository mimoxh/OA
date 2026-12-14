// v5 Phase 3 验收：普通群里的私有 Bot 跟「拉它进群的人」绑定——拉入人离开 / 被移出群、拉入人的授权降到 use 以下（收回）、
// 所有者账号停用时，Bot 自动退出该群：虚拟成员行与 OrcaGroupBotMember 行删除、记一条 Orca 审计（带原因）、
// 成员变更的实时事件只推给群里能看到该 Bot 的人；支线历史保留；所有者恢复账号后不会自动回群。
import "./setup-db";
import {
  actorOf,
  addGroupMembersAs,
  assertNoLeak,
  botMarkers,
  conversationOf,
  createGroupAs,
  createUser,
  deleteGrant,
  enableOrcaAndPms,
  eventsFor,
  grantAs,
  messageDoc,
  RealtimeCapture,
  registerOwnerNode,
  runActionAs,
  sendImMessage,
  type OwnerBot,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { setUsersActive } from "@/lib/auth/admin-guard";
import { leaveChat, removeChatMember } from "@/app/(app)/messages/actions";

let rt: RealtimeCapture;
let owner: V5User;
let grantee: V5User;
let bystander: V5User;
let groupOwner: V5User;
let member: V5User;
let superAdmin: V5User;
let node: OwnerNode;
let bot: OwnerBot;

async function memberIds(viewer: V5User, conversationId: string): Promise<string[]> {
  const res = await conversationOf(viewer, conversationId);
  assert.equal(res.status, 200, res.text);
  return (res.body.members ?? []).map((m) => m.id);
}

async function newGroup(name: string, members: V5User[]): Promise<string> {
  const res = await createGroupAs(groupOwner, name, members);
  assert.ok(res.ok, res.ok ? "" : res.error);
  return res.data.conversationId;
}

async function addBot(actor: V5User, conversationId: string, b: OwnerBot): Promise<void> {
  const res = await addGroupMembersAs(actor, conversationId, [b.virtualUserId]);
  assert.ok(res.ok, res.ok ? "" : res.error);
}

async function botRow(conversationId: string, botId: string) {
  return db.orcaGroupBotMember.findUnique({ where: { conversationId_botId: { conversationId, botId } } });
}

/** Bot 已从群里彻底退出：成员行、OrcaGroupBotMember 行都没了，有权者的成员列表里也没有它 */
async function assertBotGone(conversationId: string, b: OwnerBot, viewers: V5User[]): Promise<void> {
  assert.equal(await botRow(conversationId, b.id), null, "OrcaGroupBotMember 行应删除");
  const vm = await db.conversationMember.findUnique({ where: { conversationId_userId: { conversationId, userId: b.virtualUserId } } });
  assert.equal(vm, null, "Bot 的虚拟成员行应删除");
  for (const v of viewers) assert.equal((await memberIds(v, conversationId)).includes(b.virtualUserId), false, `${v.name} 的成员列表里不应再有 Bot`);
}

/** 带原因的 Orca 审计（Bot 专属，只有 Bot 的可见者能看到） */
async function assertCascadeAudit(botId: string, reason: string, since: Date): Promise<void> {
  const rows = await db.auditLog.findMany({ where: { entityType: "orca_bot", entityId: botId, action: "group_bot_removed", createdAt: { gte: since } } });
  assert.ok(rows.length >= 1, "应记一条 Bot 退群审计");
  assert.ok(rows.some((r) => (r.detail ?? "").includes(reason)), `审计应写明原因「${reason}」：${rows.map((r) => r.detail).join(" | ")}`);
}

function updatesFor(items: ReturnType<RealtimeCapture["drain"]>, userId: string, conversationId: string): number {
  return eventsFor(items, userId).filter((e) => e.includes('"conversation.updated"') && e.includes(conversationId)).length;
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("使用级被授权人");
  bystander = await createUser("无关被授权人");
  groupOwner = await createUser("群主");
  member = await createUser("普通成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner);
  bot = node.bots.mimo;
  await grantAs(owner, bot.id, grantee, "USE");
  await grantAs(owner, bot.id, bystander, "USE");
});

after(async () => {
  await rt.close();
});

describe("Bot 跟拉入人绑定：拉入人离开群", () => {
  it("(a) 使用级被授权人拉 Bot 进群后退群：Bot 退出，审计带原因，其他成员收不到任何 Bot 相关事件", async () => {
    const groupId = await newGroup("拉入人退群", [owner, grantee, member]);
    await addBot(grantee, groupId, bot);
    assert.equal((await botRow(groupId, bot.id))?.addedById, grantee.id);
    const since = new Date(Date.now() - 1000);
    rt.drain();
    const left = await runActionAs(grantee, () => leaveChat(groupId));
    assert.ok(left.ok, left.ok ? "" : left.error);
    await rt.settle();
    const pushes = rt.drain();
    await assertBotGone(groupId, bot, [owner]);
    await assertCascadeAudit(bot.id, "拉它进群的人已离开群聊", since);
    // 真人退群本身会给所有成员推一次刷新；Bot 退群的那次只推给群里能看到 Bot 的人
    const memberUpdates = updatesFor(pushes, member.id, groupId);
    const groupOwnerUpdates = updatesFor(pushes, groupOwner.id, groupId);
    assert.equal(updatesFor(pushes, owner.id, groupId), memberUpdates + 1, "所有者额外收到一次 Bot 退群刷新");
    assert.equal(groupOwnerUpdates, memberUpdates, "群主没有额外事件");
    for (const viewer of [member, groupOwner]) assertNoLeak(eventsFor(pushes, viewer.id), botMarkers(bot), `${viewer.name} 的推送`);
    // 离开的拉入人重新回到群里也看不到 Bot（它已经不在群里）
    const back = await addGroupMembersAs(groupOwner, groupId, [grantee.id]);
    assert.ok(back.ok, back.ok ? "" : back.error);
    assert.equal((await memberIds(grantee, groupId)).includes(bot.virtualUserId), false);
  });

  it("拉入人被群主移出群：Bot 一起退出", async () => {
    const groupId = await newGroup("拉入人被移出", [owner, grantee, member]);
    await addBot(grantee, groupId, bot);
    const since = new Date(Date.now() - 1000);
    const removed = await runActionAs(groupOwner, () => removeChatMember({ conversationId: groupId, userId: grantee.id }));
    assert.ok(removed.ok, removed.ok ? "" : removed.error);
    await assertBotGone(groupId, bot, [owner]);
    await assertCascadeAudit(bot.id, "拉它进群的人已离开群聊", since);
  });

  it("(d) 所有者本人拉进群的 Bot，在无关被授权人退群后仍在群里", async () => {
    const groupId = await newGroup("所有者拉入", [owner, bystander, member]);
    await addBot(owner, groupId, bot);
    rt.drain();
    const left = await runActionAs(bystander, () => leaveChat(groupId));
    assert.ok(left.ok, left.ok ? "" : left.error);
    await rt.settle();
    rt.drain();
    assert.ok(await botRow(groupId, bot.id), "OrcaGroupBotMember 行仍在");
    assert.ok((await memberIds(owner, groupId)).includes(bot.virtualUserId), "所有者仍看到 Bot");
  });

  it("addedById 为空按所有者是拉入人：所有者退群，Bot 退出", async () => {
    const groupId = await newGroup("存量拉入", [owner, member]);
    await addBot(owner, groupId, bot);
    await db.orcaGroupBotMember.update({ where: { conversationId_botId: { conversationId: groupId, botId: bot.id } }, data: { addedById: null } });
    const left = await runActionAs(owner, () => leaveChat(groupId));
    assert.ok(left.ok, left.ok ? "" : left.error);
    assert.equal(await botRow(groupId, bot.id), null);
    const vm = await db.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: groupId, userId: bot.virtualUserId } } });
    assert.equal(vm, null);
  });

  it("群解散时 Bot 的群成员行随群一起级联删除，支线随群删除", async () => {
    const groupId = await newGroup("解散", [grantee]);
    await addBot(grantee, groupId, bot);
    const sent = await sendImMessage(grantee, groupId, messageDoc("支线问一句", [{ id: bot.virtualUserId, label: bot.name }]));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    assert.equal(await db.orcaGroupBranch.count({ where: { conversationId: groupId } }), 1, "支线已建立");
    // 群主先走，被授权人成为唯一真人；被授权人退群 → 解散
    await db.conversationMember.update({ where: { conversationId_userId: { conversationId: groupId, userId: groupOwner.id } }, data: { role: "MEMBER" } });
    await db.conversationMember.update({ where: { conversationId_userId: { conversationId: groupId, userId: grantee.id } }, data: { role: "OWNER" } });
    assert.ok((await runActionAs(groupOwner, () => leaveChat(groupId))).ok);
    assert.ok((await runActionAs(grantee, () => leaveChat(groupId))).ok);
    assert.equal(await db.conversation.count({ where: { id: groupId } }), 0);
    assert.equal(await db.orcaGroupBotMember.count({ where: { conversationId: groupId } }), 0);
    assert.equal(await db.orcaGroupBranch.count({ where: { conversationId: groupId } }), 0);
  });
});

describe("Bot 跟拉入人绑定：拉入人失去 use 能力", () => {
  it("(b) 被授权人重新拉 Bot 进群；降到 USE 仍保留，授权降到 use 以下（收回）后 Bot 退出", async () => {
    const groupId = await newGroup("拉入人失权", [owner, grantee, member]);
    await grantAs(owner, bot.id, grantee, "MANAGE");
    await addBot(grantee, groupId, bot);
    await grantAs(owner, bot.id, grantee, "USE");
    assert.ok(await botRow(groupId, bot.id), "降到 USE 仍有 use 能力，Bot 留在群里");
    const since = new Date(Date.now() - 1000);
    rt.drain();
    const revoked = await deleteGrant(owner, bot.id, grantee.id);
    assert.equal(revoked.status, 200, revoked.text);
    await rt.settle();
    const pushes = rt.drain();
    await assertBotGone(groupId, bot, [owner]);
    await assertCascadeAudit(bot.id, "拉它进群的人的使用授权已被收回", since);
    assert.ok(updatesFor(pushes, owner.id, groupId) >= 1, "所有者收到刷新");
    for (const viewer of [member, groupOwner]) assert.deepEqual(eventsFor(pushes, viewer.id), [], `${viewer.name} 收不到任何事件`);
    await grantAs(owner, bot.id, grantee, "USE");
  });

  it("收回某人的授权不影响所有者本人拉进群的同一只 Bot", async () => {
    const tmp = await createUser("临时被授权人");
    await grantAs(owner, bot.id, tmp, "USE");
    const groupId = await newGroup("所有者拉入不受影响", [owner, tmp]);
    await addBot(owner, groupId, bot);
    const revoked = await deleteGrant(owner, bot.id, tmp.id);
    assert.equal(revoked.status, 200, revoked.text);
    assert.ok(await botRow(groupId, bot.id));
    assert.ok((await memberIds(owner, groupId)).includes(bot.virtualUserId));
  });
});

describe("Bot 跟拉入人绑定：所有者账号停用", () => {
  it("(c) 所有者拉 Bot 进群后账号被停用：Bot 退出；恢复账号不会自动回群", async () => {
    const owner2 = await createUser("会被停用的所有者");
    const node2 = await registerOwnerNode(owner2);
    const bot2 = node2.bots.mimo;
    const groupId = await newGroup("所有者停用", [owner2, member]);
    await addBot(owner2, groupId, bot2);
    const since = new Date(Date.now() - 1000);
    rt.drain();
    await setUsersActive(db, await actorOf(superAdmin), [owner2.id], false);
    await rt.settle();
    const pushes = rt.drain();
    assert.equal(await botRow(groupId, bot2.id), null, "OrcaGroupBotMember 行应删除");
    assert.equal(await db.conversationMember.count({ where: { conversationId: groupId, userId: bot2.virtualUserId } }), 0);
    await assertCascadeAudit(bot2.id, "AI 助手的所有者账号已停用", since);
    for (const viewer of [member, groupOwner, superAdmin]) assertNoLeak(eventsFor(pushes, viewer.id), botMarkers(bot2), `${viewer.name} 的推送`);

    await setUsersActive(db, await actorOf(superAdmin), [owner2.id], true);
    assert.equal(await botRow(groupId, bot2.id), null, "恢复后不自动回群");
    assert.equal((await memberIds(owner2, groupId)).includes(bot2.virtualUserId), false, "恢复后所有者的成员列表里也没有 Bot");
  });
});
