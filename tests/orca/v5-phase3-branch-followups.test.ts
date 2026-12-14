// v5 Phase 3 验收：普通群私密支线里 Bot 主动发出的后续消息回写进支线。
// 一次 @ 往返之后，Bridge 重新同步时该支线 Orca 话题里多了两条 Bot 消息 → 所有者与被授权人按顺序看到这两条（支线消息，Bot 虚拟用户发出），
// 其他成员什么都看不到、收不到任何事件；同样的同步再跑一次不再写入；OA 发出的用户消息与已经回写过的回复不会重复写入。
import "./setup-db";
import {
  createGroupAs,
  addGroupMembersAs,
  createUser,
  enableOrcaAndPms,
  eventsFor,
  grantAs,
  messageDoc,
  messagesOf,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  sendImMessage,
  type OwnerBot,
  type OwnerNode,
  type V3Payload,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";

const BRANCH_SESSION = "orca-branch-followup-session";
const REPLY = "支线回复：先看预算";
const FOLLOW_1 = "补充一：预算表已更新";
const FOLLOW_2 = "补充二：周五前可以给结论";

let rt: RealtimeCapture;
let owner: V5User;
let grantee: V5User;
let groupOwner: V5User;
let member: V5User;
let superAdmin: V5User;
let node: OwnerNode;
let bot: OwnerBot;
let groupId = "";
let triggerText = "";

const toBot = (text: string) => messageDoc(text, [{ id: bot.virtualUserId, label: bot.name }]);

async function texts(viewer: V5User): Promise<string[]> {
  const res = await messagesOf(viewer, groupId);
  assert.equal(res.status, 200, res.text);
  return res.body.messages.map((m) => m.text);
}

/** extra：字符串 = Bot（助手）消息；对象可指定角色（用户消息 = 从 OA 发出的那一条） */
async function resync(extra: (string | { role: "user" | "assistant"; content: string })[]): Promise<void> {
  const payload = JSON.parse(JSON.stringify(node.payload)) as V3Payload;
  const template = payload.sessions.find((s) => s.orcaBotId === bot.orcaBotId && s.sessionKind === "bot_chat");
  assert.ok(template, "夹具里应有该 Bot 的会话");
  const entries: NonNullable<V3Payload["sessions"][number]["entries"]> = [
    { seq: 0, kind: "message", role: "user", content: triggerText },
    { seq: 1, kind: "message", role: "assistant", content: REPLY },
    ...extra.map((x, i) => ({ seq: 2 + i, kind: "message" as const, role: typeof x === "string" ? ("assistant" as const) : x.role, content: typeof x === "string" ? x : x.content })),
  ];
  payload.sessions.push({
    ...template,
    orcaSessionId: BRANCH_SESSION,
    title: "[群聊私密] 支线后续",
    isHomeChat: false,
    chatKind: null,
    entries,
    lastSaid: entries.at(-1)!.content,
  } as V3Payload["sessions"][number]);
  const res = await node.bridge.sync(payload);
  assert.equal(res.status, 200, res.text);
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("使用级被授权人");
  groupOwner = await createUser("群主");
  member = await createUser("普通成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner);
  bot = node.bots.mimo;
  await grantAs(owner, bot.id, grantee, "USE");
  const created = await createGroupAs(groupOwner, "支线后续群", [owner, grantee, member, superAdmin]);
  assert.ok(created.ok, created.ok ? "" : created.error);
  groupId = created.data.conversationId;
  const added = await addGroupMembersAs(owner, groupId, [bot.virtualUserId]);
  assert.ok(added.ok, added.ok ? "" : added.error);

  // 一次 @ 往返：所有者 @ Bot → Bridge 领取指令 → 回执带回复与 Orca 话题 id
  const sent = await sendImMessage(owner, groupId, toBot("预算怎么样"));
  assert.ok(sent.ok, sent.ok ? "" : sent.error);
  const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes("预算怎么样"));
  assert.ok(cmd, "Bridge 应领取到支线指令");
  triggerText = String(cmd.payload.messageText);
  const done = await node.bridge.complete(cmd.id, { replyText: REPLY, orcaSessionId: BRANCH_SESSION });
  assert.equal(done.status, 200, done.text);
  const row = await db.orcaGroupBotMember.findUniqueOrThrow({ where: { conversationId_botId: { conversationId: groupId, botId: bot.id } } });
  assert.equal(row.orcaSessionId, BRANCH_SESSION);
});

after(async () => {
  await rt.close();
});

describe("支线里 Bot 主动发出的后续消息", () => {
  it("重新同步带出两条新的 Bot 消息：所有者与被授权人按顺序看到，其他人看不到、收不到事件", async () => {
    rt.drain();
    await resync([FOLLOW_1, FOLLOW_2]);
    await rt.settle();
    const pushes = rt.drain();
    for (const viewer of [owner, grantee]) {
      const list = await texts(viewer);
      const i1 = list.indexOf(FOLLOW_1);
      const i2 = list.indexOf(FOLLOW_2);
      assert.ok(i1 >= 0 && i2 > i1, `${viewer.name} 应按顺序看到两条后续：${JSON.stringify(list)}`);
      assert.equal(list.filter((t) => t === REPLY).length, 1, `${viewer.name} 看到的回复不重复`);
      assert.equal(list.filter((t) => t.includes("来自 OA 群聊")).length, 0, "OA 发出的用户消息不回写");
    }
    const res = await messagesOf(owner, groupId);
    const follow = res.body.messages.filter((m) => m.text === FOLLOW_1 || m.text === FOLLOW_2);
    for (const m of follow) {
      assert.equal(m.sender?.id, bot.virtualUserId, "以 Bot 虚拟用户身份写入");
      assert.ok(m.orcaBranch, "是支线消息");
      assert.equal(m.conversationId, groupId);
    }
    for (const viewer of [groupOwner, member, superAdmin]) {
      const list = await texts(viewer);
      for (const t of [REPLY, FOLLOW_1, FOLLOW_2]) assert.equal(list.includes(t), false, `${viewer.name} 不应看到「${t}」`);
      assert.deepEqual(eventsFor(pushes, viewer.id), [], `${viewer.name} 收不到任何事件`);
    }
    const recipients = recipientsOf(pushes);
    assert.ok(recipients.has(owner.id) && recipients.has(grantee.id), "所有者与被授权人收到推送");
  });

  it("同样的同步再跑一次不再写入", async () => {
    const branch = await db.orcaGroupBranch.findUniqueOrThrow({ where: { conversationId_botId: { conversationId: groupId, botId: bot.id } } });
    const before = await db.message.count({ where: { conversationId: branch.branchConversationId } });
    rt.drain();
    await resync([FOLLOW_1, FOLLOW_2]);
    await rt.settle();
    assert.equal(await db.message.count({ where: { conversationId: branch.branchConversationId } }), before, "没有新消息");
    const pushes = rt.drain();
    for (const viewer of [groupOwner, member, superAdmin]) assert.deepEqual(eventsFor(pushes, viewer.id), []);
    const list = await texts(owner);
    assert.equal(list.filter((t) => t === FOLLOW_1).length, 1);
    assert.equal(list.filter((t) => t === FOLLOW_2).length, 1);
  });

  it("同步先于回执到达：这一轮的回复只出现一次，再同步也不重复", async () => {
    const sent = await sendImMessage(owner, groupId, toBot("再问一次进度"));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes("再问一次进度"));
    assert.ok(cmd, "Bridge 应领取到第二轮支线指令");
    const reply2 = "第二轮回复：进度正常";
    const extra = [FOLLOW_1, FOLLOW_2, { role: "user" as const, content: String(cmd.payload.messageText) }, reply2];
    await resync(extra);
    const done = await node.bridge.complete(cmd.id, { replyText: reply2 });
    assert.equal(done.status, 200, done.text);
    await resync(extra);
    for (const viewer of [owner, grantee]) {
      const list = await texts(viewer);
      assert.equal(list.filter((t) => t === reply2).length, 1, `${viewer.name} 看到的第二轮回复不重复：${JSON.stringify(list)}`);
      assert.equal(list.filter((t) => t === FOLLOW_1).length, 1);
    }
    for (const viewer of [groupOwner, member, superAdmin]) assert.equal((await texts(viewer)).includes(reply2), false);
  });
});
