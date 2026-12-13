// OA × Orca v5 #15「普通群里与私有 Bot 的私密支线」：
// 私有 Bot 在普通群里（#14）时，发给 Bot 的消息、Bot 的回复只有所有者和被授权人在消息列表里看到；
// 其他成员（含群主、超管）的消息列表、未读数、群内搜索与全局搜索都不含这些消息，实时推送接收人只有有权的人；
// 其他成员直接调接口给该 Bot 发消息 → 被拒绝，零写入（经所有者视角确认）、零推送。发消息走真实的 IM 发送动作（sendMessage）。
import "./setup-db";
import {
  addGroupMembersAs,
  callRoute,
  conversationsOf,
  createGroupAs,
  createUser,
  enableOrcaAndPms,
  grantAs,
  messageDoc,
  messagesOf,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  sendImMessage,
  type OwnerBot,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { GET as groupSearchRoute } from "@/app/api/im/conversations/[id]/search/route";
import { GET as searchRoute } from "@/app/api/search/route";

let rt: RealtimeCapture;
let owner: V5User;
let grantee: V5User;
let groupOwner: V5User;
let member: V5User;
let superAdmin: V5User;
let node: OwnerNode;
let bot: OwnerBot;
let groupId = "";
let botInGroup: Promise<void> | null = null;

const OTHERS = [
  ["群主", () => groupOwner],
  ["普通成员", () => member],
  ["超管", () => superAdmin],
] as const;

/** 前提（#14）：所有者把私有 Bot 拉进普通群；做不到时依赖它的用例都在这里失败 */
async function ensureBotInGroup(): Promise<void> {
  botInGroup ??= (async () => {
    const res = await addGroupMembersAs(owner, groupId, [bot.virtualUserId]);
    assert.ok(res.ok, `私有 Bot 应能进入普通群（#14）：${res.ok ? "" : res.error}`);
  })();
  await botInGroup;
}

async function texts(viewer: V5User): Promise<string[]> {
  const res = await messagesOf(viewer, groupId);
  assert.equal(res.status, 200, res.text);
  return res.body.messages.map((m) => m.text);
}

async function unreadOf(viewer: V5User): Promise<number> {
  const res = await conversationsOf(viewer);
  return res.body.conversations.find((c) => c.id === groupId)?.unread ?? 0;
}

const toBot = (text: string) => messageDoc(text, [{ id: bot.virtualUserId, label: bot.name }]);

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("被授权人");
  groupOwner = await createUser("群主");
  member = await createUser("普通成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner);
  bot = node.bots.mimo;
  await grantAs(owner, bot.id, grantee, "USE");
  const group = await createGroupAs(groupOwner, "v5 私密支线群", [owner, grantee, member, superAdmin]);
  assert.ok(group.ok, group.ok ? "" : group.error);
  groupId = group.data.conversationId;
});

after(async () => {
  await rt.close();
});

describe("#15 前置（现状）", () => {
  it("普通群消息对全体成员可见（对照组）", async () => {
    const sent = await sendImMessage(groupOwner, groupId, messageDoc("大家好，这是普通群消息"));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    for (const viewer of [owner, grantee, member, superAdmin]) assert.ok((await texts(viewer)).includes("大家好，这是普通群消息"));
  });
});

describe("#15 发给私有 Bot 的消息与 Bot 的回复只对有权者可见", () => {
  it("发给 Bot 的消息只出现在所有者与被授权人的消息列表里；推送接收人只有有权的人", { todo: "#15 普通群私密支线" }, async () => {
    await ensureBotInGroup();
    const text = "请帮我私下评估一下预算";
    const unreadBefore = new Map(await Promise.all(OTHERS.map(async ([, v]) => [v().id, await unreadOf(v())] as const)));
    rt.drain();
    const sent = await sendImMessage(owner, groupId, toBot(text));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    await rt.settle();
    for (const id of recipientsOf(rt.drain())) assert.ok([owner.id, grantee.id].includes(id), `推送接收人 ${id} 无权看到该支线`);
    for (const viewer of [owner, grantee]) assert.ok((await texts(viewer)).some((t) => t.includes(text)), `${viewer.name} 应看到`);
    for (const [label, viewerOf] of OTHERS) {
      assert.equal((await texts(viewerOf())).some((t) => t.includes(text)), false, `${label} 不应看到`);
      assert.equal(await unreadOf(viewerOf()), unreadBefore.get(viewerOf().id), `${label} 的未读数不受影响`);
    }
  });

  it("其他成员在群内搜索与全局搜索里搜不到这些消息", { todo: "#15 普通群私密支线" }, async () => {
    await ensureBotInGroup();
    const text = "支线关键词甲乙丙";
    const sent = await sendImMessage(owner, groupId, toBot(text));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    for (const [label, viewerOf] of OTHERS) {
      const inGroup = await callRoute<{ items: { text: string }[] }>(viewerOf(), groupSearchRoute, {
        url: `/api/im/conversations/${groupId}/search?q=${encodeURIComponent(text)}`,
        params: { id: groupId },
      });
      assert.equal(inGroup.status, 200, inGroup.text);
      assert.deepEqual(inGroup.body.items, [], `${label} 的群内搜索`);
      const global = await callRoute<{ results: { title: string }[] }>(viewerOf(), searchRoute, { url: `/api/search?q=${encodeURIComponent(text)}` });
      assert.equal(global.body.results.some((r) => r.title.includes(text)), false, `${label} 的全局搜索`);
    }
  });

  it("Bot 的回复只出现在所有者与被授权人的消息列表里", { todo: "#15 普通群私密支线" }, async () => {
    await ensureBotInGroup();
    const sent = await sendImMessage(owner, groupId, toBot("请回复我"));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes("请回复我"));
    assert.ok(cmd, "Bridge 应领取到发往该 Bot 的指令");
    const reply = "私密回复：预算可控";
    const done = await node.bridge.complete(cmd.id, { replyText: reply });
    assert.equal(done.status, 200, done.text);
    for (const viewer of [owner, grantee]) assert.ok((await texts(viewer)).some((t) => t.includes(reply)), `${viewer.name} 应看到回复`);
    for (const [label, viewerOf] of OTHERS) assert.equal((await texts(viewerOf())).some((t) => t.includes(reply)), false, `${label} 不应看到回复`);
  });
});

describe("#15 其他成员不能给该 Bot 发消息", () => {
  it("直接调接口 @ 该 Bot 发消息被拒绝：零写入（所有者视角）、零推送", { todo: "#15 普通群私密支线" }, async () => {
    await ensureBotInGroup();
    rt.drain();
    for (const [label, viewerOf] of OTHERS) {
      const text = `越权支线消息-${label}`;
      const sent = await sendImMessage(viewerOf(), groupId, toBot(text));
      assert.equal(sent.ok, false, `${label} 应被拒绝`);
      assert.equal((await texts(owner)).some((t) => t.includes(text)), false, "所有者视角零写入");
    }
    await rt.settle();
    assert.deepEqual(rt.drain(), [], "零推送");
  });
});
