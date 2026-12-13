// OA × Orca v5 #13「Orca 原生群聊双向收发（@Bot、#任务、拍板卡）」：
// 所有者在去重后的 OA 群聊（#12）里 @Bot 发消息 → 假 Bridge 领取到发往该 Bot 的指令；Bridge 同步回的群消息出现在 OA 群聊里；
// #任务 引用随指令下发、拍板卡回写进群聊，均可经入口看到；推送只给所有者；非所有者调用发送接口被拒绝，零写入、零推送。
// 发消息走真实的 IM 发送动作（sendMessage，含其 after 回调）。
import "./setup-db";
import {
  addBotMember,
  botChats,
  conversationsOf,
  createUser,
  enableOrcaAndPms,
  grantAs,
  messageDoc,
  messagesOf,
  mustCreateTask,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  seedProject,
  seedProjectBinding,
  sendImMessage,
  taskDetailOf,
  type OwnerNode,
  type V3Payload,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";

const GROUP_NAME = "开发组";
const DECISION_QUESTION = "确认按基础计划启动 Worker 吗？";

let rt: RealtimeCapture;
let owner: V5User;
let grantee: V5User;
let member: V5User;
let superAdmin: V5User;
let node: OwnerNode;
let taskId = "";
let taskCode = "";

/** 所有者会话列表里由 Orca 原生群组去重而来的 OA 群聊 */
async function ownerGroupId(): Promise<string> {
  const res = await conversationsOf(owner);
  assert.equal(res.status, 200, res.text);
  const group = res.body.conversations.find((c) => c.type === "GROUP" && c.name === GROUP_NAME);
  assert.ok(group, "所有者应有 Orca 原生群组对应的 OA 群聊（#12）");
  return group.id;
}

/** 在夹具载荷上改取值后重新同步（键与结构不变） */
async function resync(edit: (payload: V3Payload) => void): Promise<void> {
  const payload = JSON.parse(JSON.stringify(node.payload)) as V3Payload;
  edit(payload);
  const res = await node.bridge.sync(payload);
  assert.equal(res.status, 200, res.text);
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("被授权人");
  member = await createUser("普通成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner, { botGroupChats: true });
  await grantAs(owner, node.bots.mimo.id, grantee, "USE");
  const project = await seedProject(owner, [{ user: member, role: "member" }]);
  await seedProjectBinding(project, node);
  const added = await addBotMember(owner, project.id, node.bots.mimo.id);
  assert.equal(added.status, 200, added.text);
  const task = await mustCreateTask(owner, project.id, { title: "群聊引用的任务" });
  taskId = task.id;
  taskCode = (await taskDetailOf(owner, taskId))!.task.code;
});

after(async () => {
  await rt.close();
});

describe("#13 前置（现状）", () => {
  it("群成员会话已同步在 Bot 名下", async () => {
    const res = await botChats(owner, node.bots.mimo.id);
    assert.equal(res.status, 200, res.text);
    assert.ok(res.body.groups.length >= 1);
  });
});

describe("#13 所有者在 Orca 原生群聊里收发", () => {
  it("@Bot 发消息：假 Bridge 领取到发往该 Bot 的指令，推送只给所有者", { todo: "#13 原生群聊双向收发" }, async () => {
    const groupId = await ownerGroupId();
    const bot = node.bots.mimo;
    rt.drain();
    const sent = await sendImMessage(owner, groupId, messageDoc("请汇报发布进度", [{ id: bot.virtualUserId, label: bot.name }]));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes("请汇报发布进度"));
    assert.ok(cmd, "Bridge 应领取到群聊消息对应的指令");
    assert.ok(cmd.payload.orcaBotId === bot.orcaBotId || cmd.payload.botId === bot.id, "指令发往被 @ 的 Bot");
    await rt.settle();
    for (const id of recipientsOf(rt.drain())) assert.equal(id, owner.id, "推送只给所有者");
  });

  it("Bridge 同步回的群消息出现在 OA 群聊里，推送只给所有者", { todo: "#13 原生群聊双向收发" }, async () => {
    const groupId = await ownerGroupId();
    rt.drain();
    await resync((payload) => {
      const session = payload.sessions.find((s) => s.orcaSessionId === "bot-group-member-0")!;
      session.entries = [{ seq: 0, kind: "message", role: "assistant", content: "群聊回写：发布窗口定在周五" }];
      session.lastSaid = "群聊回写：发布窗口定在周五";
    });
    const messages = await messagesOf(owner, groupId);
    assert.equal(messages.status, 200, messages.text);
    assert.ok(messages.body.messages.some((m) => m.text.includes("群聊回写：发布窗口定在周五")));
    await rt.settle();
    for (const id of recipientsOf(rt.drain())) assert.equal(id, owner.id, "推送只给所有者");
  });

  it("#任务 引用随指令下发：领取到的指令带上该任务", { todo: "#13 原生群聊双向收发" }, async () => {
    const groupId = await ownerGroupId();
    const bot = node.bots.mimo;
    const sent = await sendImMessage(owner, groupId, messageDoc(`请处理 #${taskCode}`, [{ id: bot.virtualUserId, label: bot.name }]));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes(`#${taskCode}`));
    assert.ok(cmd, "Bridge 应领取到该指令");
    assert.ok(Array.isArray(cmd.payload.taskIds) && (cmd.payload.taskIds as string[]).includes(taskId), "指令载荷带上被引用任务的 id");
  });

  it("拍板卡回写：群会话上的待拍板事项出现在 OA 群聊里", { todo: "#13 原生群聊双向收发" }, async () => {
    const groupId = await ownerGroupId();
    await resync((payload) => {
      const mimo = payload.bots.find((b) => b.orcaBotId === node.bots.mimo.orcaBotId)!;
      for (const item of mimo.items) if (item.uid === "item-needs-you") (item as { chat: unknown }).chat = { id: "bot-group-member-0", title: GROUP_NAME };
    });
    const messages = await messagesOf(owner, groupId);
    assert.ok(messages.body.messages.some((m) => m.text.includes(DECISION_QUESTION)), "群聊里应出现拍板卡");
  });
});

describe("#13 非所有者", () => {
  it("被授权人、普通成员、超管调用发送接口被拒绝：零写入（所有者视角消息不变）、零推送", { todo: "#13 原生群聊双向收发" }, async () => {
    const groupId = await ownerGroupId();
    const before = (await messagesOf(owner, groupId)).body.messages.length;
    rt.drain();
    for (const viewer of [grantee, member, superAdmin]) {
      const sent = await sendImMessage(viewer, groupId, messageDoc(`越权群消息-${viewer.name}`));
      assert.equal(sent.ok, false, `${viewer.name} 应被拒绝`);
    }
    assert.equal((await messagesOf(owner, groupId)).body.messages.length, before);
    await rt.settle();
    assert.deepEqual(rt.drain(), [], "零推送");
  });
});
