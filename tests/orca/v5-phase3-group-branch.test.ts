// v5 Phase 3 #15 内部测试：普通群私密支线的边界规则——回复 / 话题继承、公开话题拒绝、一条消息一个 Bot、
// 编辑不改可见范围、表情 / 撤回 / 回执不能触达看不到的支线消息、Orca 话题续聊、支线拍板卡、
// 会话摘要与补推、Webhook 不外发、授权收回 / 插件关闭后立即隐藏。
import "./setup-db";
import {
  addGroupMembersAs,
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
  type OwnerBot,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { getMessageReceipts } from "@/lib/im/queries";
import { dispatchMessageWebhooks } from "@/lib/im/webhook-outbound";
import { listMissedPush } from "@/lib/push/missed";
import { mirrorGroupBranchDecisions } from "@/lib/orca/group-branch-dispatch";
import { editMessageAction, recallMessageAction, sendMessage, toggleMessageReaction } from "@/app/(app)/messages/actions";

let rt: RealtimeCapture;
let owner: V5User;
let grantee: V5User;
let member: V5User;
let node: OwnerNode;
let bot: OwnerBot;
let other: OwnerBot;
let groupId = "";
let seq = 0;

const toBot = (text: string, b: OwnerBot = bot) => messageDoc(text, [{ id: b.virtualUserId, label: b.name }]);

async function send(user: V5User, content: unknown, extra: { replyToId?: string; threadRootId?: string } = {}) {
  seq += 1;
  return runActionAs(user, () => sendMessage({ conversationId: groupId, clientMsgId: `branch-${seq}`, content, ...extra }));
}

async function mustSend(user: V5User, content: unknown, extra: { replyToId?: string; threadRootId?: string } = {}) {
  const res = await send(user, content, extra);
  assert.ok(res.ok, res.ok ? "" : res.error);
  return res.data;
}

async function texts(viewer: V5User): Promise<string[]> {
  const res = await messagesOf(viewer, groupId);
  assert.equal(res.status, 200, res.text);
  return res.body.messages.map((m) => m.text);
}

async function branchOf(messageId: string) {
  return (await db.message.findUniqueOrThrow({ where: { id: messageId }, select: { orcaBranchBotId: true } })).orcaBranchBotId;
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("被授权人");
  member = await createUser("普通成员");
  node = await registerOwnerNode(owner);
  bot = node.bots.mimo;
  other = node.bots.docs;
  await grantAs(owner, bot.id, grantee, "USE");
  const group = await createGroupAs(owner, "支线内部测试群", [grantee, member]);
  assert.ok(group.ok, group.ok ? "" : group.error);
  groupId = group.data.conversationId;
  for (const b of [bot, other]) {
    const added = await addGroupMembersAs(owner, groupId, [b.virtualUserId]);
    assert.ok(added.ok, added.ok ? "" : added.error);
  }
});

after(async () => {
  await rt.close();
});

describe("#15 回复与话题", () => {
  it("回复支线消息（不 @ Bot）继承支线；看不到支线的人回复它被拒", async () => {
    const root = await mustSend(owner, toBot("支线根消息"));
    assert.equal(await branchOf(root.id), bot.id);
    const reply = await mustSend(grantee, messageDoc("被授权人的跟进"), { replyToId: root.id });
    assert.equal(await branchOf(reply.id), bot.id);
    assert.equal((await texts(member)).includes("被授权人的跟进"), false);
    const denied = await send(member, messageDoc("我也想回"), { replyToId: root.id });
    assert.equal(denied.ok, false);
    assert.equal(denied.ok ? "" : denied.error, "回复的消息不存在");
  });

  it("支线话题里的回复属于支线；公开话题里不能 @ 私有 Bot，也不能引用支线消息", async () => {
    const branchRoot = await mustSend(owner, toBot("支线话题根"));
    const inThread = await mustSend(owner, messageDoc("支线话题回复"), { threadRootId: branchRoot.id });
    assert.equal(await branchOf(inThread.id), bot.id);
    const publicRoot = await mustSend(member, messageDoc("公开话题根"));
    const atBot = await send(owner, toBot("想在公开话题里问 Bot"), { threadRootId: publicRoot.id });
    assert.equal(atBot.ok, false);
    const quote = await send(owner, messageDoc("引用支线"), { threadRootId: publicRoot.id, replyToId: branchRoot.id });
    assert.equal(quote.ok, false);
    const root = await db.message.findUniqueOrThrow({ where: { id: publicRoot.id }, select: { threadCount: true } });
    assert.equal(root.threadCount, 0, "公开话题的回复数不受影响");
  });

  it("一条消息只能 @ 一个私有 Bot", async () => {
    const res = await send(owner, messageDoc("两个一起问", [{ id: bot.virtualUserId, label: bot.name }, { id: other.virtualUserId, label: other.name }]));
    assert.equal(res.ok, false);
  });
});

describe("#15 编辑、表情、撤回、回执", () => {
  it("编辑不能改变可见范围；保持不变的编辑可以", async () => {
    const pub = await mustSend(owner, messageDoc("公开消息"));
    const toBranch = await runActionAs(owner, () => editMessageAction({ messageId: pub.id, content: toBot("改成问 Bot") }));
    assert.equal(toBranch.ok, false);
    const branch = await mustSend(owner, toBot("支线原文"));
    const toPublic = await runActionAs(owner, () => editMessageAction({ messageId: branch.id, content: messageDoc("改成公开") }));
    assert.equal(toPublic.ok, false);
    const keep = await runActionAs(owner, () => editMessageAction({ messageId: branch.id, content: toBot("支线改写") }));
    assert.ok(keep.ok, keep.ok ? "" : keep.error);
  });

  it("看不到支线的人不能对支线消息加表情；表情与撤回事件只推给支线受众", async () => {
    const branch = await mustSend(owner, toBot("可以加表情的支线"));
    const denied = await runActionAs(member, () => toggleMessageReaction({ messageId: branch.id, emoji: "👍" }));
    assert.equal(denied.ok, false);
    assert.equal(denied.ok ? "" : denied.error, "消息不存在");
    rt.drain();
    assert.ok((await runActionAs(grantee, () => toggleMessageReaction({ messageId: branch.id, emoji: "👍" }))).ok);
    assert.ok((await runActionAs(owner, () => recallMessageAction(branch.id))).ok);
    await rt.settle();
    const recipients = recipientsOf(rt.drain());
    assert.ok(recipients.has(owner.id) && recipients.has(grantee.id));
    assert.equal(recipients.has(member.id), false);
  });

  it("支线消息的回执：看不到的人拿不到，看得到的人只看到支线受众", async () => {
    const branch = await mustSend(owner, toBot("回执支线"));
    // v5 Phase 3：支线消息在伴生会话里、seq 是锚点（与公开消息同号），回执按消息 id 取
    const byId = { messageId: branch.id };
    assert.equal(await getMessageReceipts(member.id, groupId, branch.seq, db, byId), null);
    const receipts = await getMessageReceipts(owner.id, groupId, branch.seq, db, byId);
    assert.ok(receipts);
    const ids = [...receipts.read, ...receipts.unread].map((u) => u.id);
    assert.deepEqual(ids, [grantee.id]);
  });
});

describe("#15 Orca 话题续聊与支线拍板卡", () => {
  it("首轮回执记住 Orca 话题，后续 @ 同一 Bot 续聊该话题；话题上的待拍板事项写成支线拍板卡", async () => {
    await mustSend(owner, toBot("第一轮提问"));
    const first = await node.bridge.next((c) => JSON.stringify(c.payload).includes("第一轮提问"));
    assert.ok(first);
    assert.equal(first.payload.mode, "im_branch");
    assert.equal(first.payload.orcaSessionId ?? null, null);
    const done = await node.bridge.complete(first.id, { replyText: "第一轮回答", orcaSessionId: "branch-topic-1" });
    assert.equal(done.status, 200, done.text);
    const row = await db.orcaGroupBotMember.findUniqueOrThrow({ where: { conversationId_botId: { conversationId: groupId, botId: bot.id } } });
    assert.equal(row.orcaSessionId, "branch-topic-1");

    await mustSend(grantee, toBot("第二轮提问"));
    const second = await node.bridge.next((c) => JSON.stringify(c.payload).includes("第二轮提问"));
    assert.ok(second);
    assert.equal(second.payload.orcaSessionId, "branch-topic-1");
    await node.bridge.complete(second.id, { replyText: "第二轮回答" });

    await db.orcaBotItem.create({
      data: { botId: bot.id, uid: "branch-item-1", number: 7, title: "选哪个方案", status: "needs_you", chatOrcaId: "branch-topic-1", version: 1 },
    });
    assert.equal(await mirrorGroupBranchDecisions(db), 1);
    assert.equal(await mirrorGroupBranchDecisions(db), 0, "幂等");
    // v5 Phase 3：支线拍板卡写在群 × Bot 的伴生会话里
    const companion = await db.orcaGroupBranch.findUniqueOrThrow({ where: { conversationId_botId: { conversationId: groupId, botId: bot.id } } });
    const card = await db.message.findFirstOrThrow({ where: { conversationId: companion.branchConversationId, type: "CARD" }, orderBy: { seq: "desc" } });
    assert.equal(card.orcaBranchBotId, bot.id);
    for (const t of ["第一轮回答", "第二轮回答"]) {
      assert.ok((await texts(grantee)).includes(t));
      assert.equal((await texts(member)).includes(t), false);
    }
    assert.equal((await messagesOf(member, groupId)).body.messages.some((m) => m.id === card.id), false, "普通成员看不到支线拍板卡");
  });
});

describe("#15 会话摘要、补推、外发", () => {
  it("普通成员的会话摘要停在最后一条可见消息；补推不含支线；Webhook 不外发支线消息", async () => {
    const since = new Date(Date.now() - 60_000);
    await mustSend(member, messageDoc("最后一条公开消息"));
    const branch = await mustSend(owner, toBot("摘要后的支线"));
    const row = (await conversationsOf(member)).body.conversations.find((c) => c.id === groupId)!;
    assert.equal(row.lastMessage?.text, "最后一条公开消息");
    const lastPublic = (await messagesOf(member, groupId)).body.messages.at(-1)!;
    assert.equal(row.lastSeq, lastPublic.seq);
    const missed = await listMissedPush(member.id, since);
    assert.equal(JSON.stringify(missed).includes("摘要后的支线"), false);
    assert.deepEqual(await dispatchMessageWebhooks(branch.id), []);
  });
});

describe("#15 授权收回与插件关闭", () => {
  it("收回授权后原被授权人看不到支线；插件关闭时所有者也看不到、不能 @ Bot", async () => {
    await mustSend(owner, toBot("收回前的支线"));
    assert.ok((await texts(grantee)).some((x) => x.includes("收回前的支线")));
    const revoked = await deleteGrant(owner, bot.id, grantee.id);
    assert.equal(revoked.status, 200, revoked.text);
    assert.equal((await texts(grantee)).some((x) => x.includes("收回前的支线")), false);
    assert.equal((await send(grantee, toBot("失权后再问"))).ok, false);

    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    try {
      assert.equal((await texts(owner)).some((x) => x.includes("收回前的支线")), false);
      assert.equal((await send(owner, toBot("插件关闭时提问"))).ok, false);
    } finally {
      await enableOrcaAndPms();
    }
    assert.ok((await texts(owner)).some((x) => x.includes("收回前的支线")));
  });
});
