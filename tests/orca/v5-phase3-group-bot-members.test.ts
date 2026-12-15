// v5 Phase 3 #14 内部测试：私有 Bot 作为普通群成员的边界——谁能移出、成员数 / 回执 / 退群 / 转让只算真人、
// 实时推送只给能看到它的人、授权收回与插件关闭后立即隐藏。
import "./setup-db";
import {
  addGroupMembersAs,
  conversationOf,
  conversationsOf,
  createGroupAs,
  createUser,
  deleteGrant,
  enableOrcaAndPms,
  grantAs,
  messageDoc,
  messagesOf,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  runActionAs,
  sendImMessage,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { getMessageReceipts } from "@/lib/im/queries";
import { listGroupAddableOrcaBots } from "@/lib/orca/group-branch";
import { leaveChat, removeChatMember, transferChatOwner } from "@/app/(app)/messages/actions";

let rt: RealtimeCapture;
let owner: V5User;
let grantee: V5User;
let groupOwner: V5User;
let member: V5User;
let node: OwnerNode;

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

async function addBot(actor: V5User, conversationId: string, botUserId: string): Promise<void> {
  const res = await addGroupMembersAs(actor, conversationId, [botUserId]);
  assert.ok(res.ok, res.ok ? "" : res.error);
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("使用级被授权人");
  groupOwner = await createUser("群主");
  member = await createUser("普通成员");
  node = await registerOwnerNode(owner);
  await grantAs(owner, node.bots.mimo.id, grantee, "USE");
});

after(async () => {
  await rt.close();
});

describe("#14 拉人与移出", () => {
  it("拉入候选只含当前用户有使用能力的 Bot", async () => {
    const ownerBots: string[] = (await listGroupAddableOrcaBots(db, owner.id)).map((b) => b.botId);
    assert.ok(ownerBots.includes(node.bots.mimo.id));
    assert.ok(ownerBots.includes(node.bots.release.id));
    const granteeBots: string[] = (await listGroupAddableOrcaBots(db, grantee.id)).map((b) => b.botId);
    assert.deepEqual(granteeBots, [node.bots.mimo.id]);
    assert.deepEqual(await listGroupAddableOrcaBots(db, member.id), []);
    assert.deepEqual(await listGroupAddableOrcaBots(db, groupOwner.id), []);
  });

  it("私有 Bot 进群不发公开系统消息，实时刷新只推给群里能看到它的人", async () => {
    const groupId = await newGroup("拉人推送群", [owner, grantee, member]);
    const before = (await messagesOf(groupOwner, groupId)).body.messages.length;
    rt.drain();
    await addBot(owner, groupId, node.bots.mimo.virtualUserId);
    await rt.settle();
    const recipients = recipientsOf(rt.drain());
    assert.ok(recipients.has(owner.id));
    assert.ok(recipients.has(grantee.id));
    assert.equal(recipients.has(groupOwner.id), false, "群主收不到推送");
    assert.equal(recipients.has(member.id), false, "普通成员收不到推送");
    assert.equal((await messagesOf(groupOwner, groupId)).body.messages.length, before, "没有公开的系统消息");
    const row = await db.orcaGroupBotMember.findUnique({ where: { conversationId_botId: { conversationId: groupId, botId: node.bots.mimo.id } } });
    assert.equal(row?.addedById, owner.id);
  });

  it("群主 / 普通成员移出 Bot 被拒（与成员不存在同样措辞），使用级被授权人可以移出", async () => {
    const groupId = await newGroup("移出群", [owner, grantee, member]);
    await addBot(owner, groupId, node.bots.mimo.virtualUserId);
    for (const actor of [groupOwner, member]) {
      const res = await runActionAs(actor, () => removeChatMember({ conversationId: groupId, userId: node.bots.mimo.virtualUserId }));
      assert.equal(res.ok, false);
      assert.equal(res.ok ? "" : res.error, "成员不在群聊中");
    }
    assert.ok((await memberIds(owner, groupId)).includes(node.bots.mimo.virtualUserId));
    const removed = await runActionAs(grantee, () => removeChatMember({ conversationId: groupId, userId: node.bots.mimo.virtualUserId }));
    assert.ok(removed.ok, removed.ok ? "" : removed.error);
    assert.equal((await memberIds(owner, groupId)).includes(node.bots.mimo.virtualUserId), false);
    assert.equal(await db.orcaGroupBotMember.count({ where: { conversationId: groupId } }), 0);
  });
});

describe("#14 成员数、回执、退群、转让只算真人", () => {
  it("群主的成员数与已读回执里没有 Bot", async () => {
    const groupId = await newGroup("回执群", [owner, member]);
    await addBot(owner, groupId, node.bots.mimo.virtualUserId);
    const sent = await sendImMessage(member, groupId, messageDoc("大家好"));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    const detail = await conversationOf(groupOwner, groupId);
    assert.equal(detail.body.conversation.memberCount, 3);
    const ownerDetail = await conversationOf(owner, groupId);
    assert.equal(ownerDetail.body.conversation.memberCount, 4);
    const seq = (await messagesOf(groupOwner, groupId)).body.messages.at(-1)!.seq;
    for (const viewer of [groupOwner, owner]) {
      const receipts = await getMessageReceipts(viewer.id, groupId, seq);
      assert.ok(receipts);
      const ids = [...receipts.read, ...receipts.unread].map((u) => u.id);
      assert.equal(ids.includes(node.bots.mimo.virtualUserId), false, `${viewer.name} 的回执不含 Bot`);
    }
  });

  it("群主不能把群主转让给 Bot；群里只剩 Bot 时最后一个真人退出即解散", async () => {
    const groupId = await newGroup("解散群", [owner]);
    await addBot(owner, groupId, node.bots.mimo.virtualUserId);
    const transfer = await runActionAs(groupOwner, () => transferChatOwner({ conversationId: groupId, userId: node.bots.mimo.virtualUserId }));
    assert.equal(transfer.ok, false);
    assert.ok((await runActionAs(owner, () => leaveChat(groupId))).ok);
    // 只剩群主 + Bot：群主是最后一个真人，可直接退出并解散
    const leave = await runActionAs(groupOwner, () => leaveChat(groupId));
    assert.ok(leave.ok, leave.ok ? "" : leave.error);
    assert.equal(await db.conversation.count({ where: { id: groupId } }), 0);
    assert.equal(await db.orcaGroupBotMember.count({ where: { conversationId: groupId } }), 0);
  });
});

describe("#14 失权与插件关闭后立即隐藏", () => {
  it("收回授权后原被授权人看不到 Bot；插件关闭时所有者也看不到", async () => {
    const tmp = await createUser("临时被授权人");
    await grantAs(owner, node.bots.docs.id, tmp, "USE");
    const groupId = await newGroup("失权群", [owner, tmp]);
    // 由所有者拉入：被授权人自己拉入的 Bot 会随其授权收回一起退群（见 v5-phase3-group-bot-cascade.test.ts）
    await addBot(owner, groupId, node.bots.docs.virtualUserId);
    assert.ok((await memberIds(tmp, groupId)).includes(node.bots.docs.virtualUserId));
    const revoked = await deleteGrant(owner, node.bots.docs.id, tmp.id);
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal((await memberIds(tmp, groupId)).includes(node.bots.docs.virtualUserId), false);
    const list = await conversationsOf(tmp);
    assert.equal(list.body.conversations.find((c) => c.id === groupId)?.memberCount, 3);
    assert.ok((await memberIds(owner, groupId)).includes(node.bots.docs.virtualUserId));

    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    try {
      assert.equal((await memberIds(owner, groupId)).includes(node.bots.docs.virtualUserId), false);
      const add = await addGroupMembersAs(owner, groupId, [node.bots.mimo.virtualUserId]);
      assert.equal(add.ok, false, "插件关闭时不能拉 Bot 进群");
    } finally {
      await enableOrcaAndPms();
    }
  });
});
