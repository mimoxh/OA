// v5 Phase 3 #13 内部测试：原生群聊双向收发的投递目标、回写幂等、拍板卡版本、未 @ Bot 的拒绝与插件关闭
import "./setup-db";
import {
  createUser,
  enableOrcaAndPms,
  messageDoc,
  messagesOf,
  conversationsOf,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  sendImMessage,
  type OwnerNode,
  type V3Payload,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";

const GROUP_NAME = "开发组";

let rt: RealtimeCapture;
let owner: V5User;
let node: OwnerNode;
let groupId = "";

async function texts(): Promise<string[]> {
  const res = await messagesOf(owner, groupId);
  assert.equal(res.status, 200, res.text);
  return res.body.messages.map((m) => m.text);
}

async function resync(edit: (payload: V3Payload) => void) {
  const payload = JSON.parse(JSON.stringify(node.payload)) as V3Payload;
  edit(payload);
  const res = await node.bridge.sync(payload);
  assert.equal(res.status, 200, res.text);
}

const toMimo = (text: string) => messageDoc(text, [{ id: node.bots.mimo.virtualUserId, label: node.bots.mimo.name }]);

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("群组所有者");
  node = await registerOwnerNode(owner, { botGroupChats: true });
  const list = await conversationsOf(owner);
  groupId = list.body.conversations.find((c) => c.type === "GROUP" && c.name === GROUP_NAME)!.id;
});

after(async () => {
  await rt.close();
});

describe("#13 OA → Orca", () => {
  it("不 @ 群里的 Bot 的消息被拒绝：零写入、零推送", async () => {
    const before = (await texts()).length;
    rt.drain();
    const sent = await sendImMessage(owner, groupId, messageDoc("没有 @ 任何 Bot 的消息"));
    assert.equal(sent.ok, false);
    assert.equal((await texts()).length, before);
    await rt.settle();
    assert.deepEqual(rt.drain(), []);
  });

  it("@ Bot 的消息投递到该 Bot 在本群的 Orca 群会话（带 orcaSessionId，不新建话题），完成回执的回复只回写一次", async () => {
    const sent = await sendImMessage(owner, groupId, toMimo("内部测试：今天的构建状态？"));
    assert.ok(sent.ok, sent.ok ? "" : sent.error);
    const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes("内部测试：今天的构建状态？"));
    assert.ok(cmd);
    assert.equal(cmd.commandType, "session.send_message");
    assert.equal(cmd.payload.mode, "orca_group");
    assert.equal(cmd.payload.orcaSessionId, "bot-group-member-0");
    assert.equal(cmd.payload.conversationId, groupId);

    const reply = "内部测试回复：构建全绿";
    rt.drain();
    const done = await node.bridge.complete(cmd.id, {
      replyText: reply,
      session: {
        orcaSessionId: "bot-group-member-0",
        state: "waiting",
        entries: [
          { seq: 0, kind: "message", role: "user", content: "内部测试：今天的构建状态？" },
          { seq: 1, kind: "message", role: "assistant", content: reply },
        ],
      },
    });
    assert.equal(done.status, 200, done.text);
    assert.equal((await texts()).filter((t) => t === reply).length, 1, "回复写回一次");
    // OA 发出的原消息不会被当成 Orca 侧消息再回写一遍
    assert.equal((await texts()).filter((t) => t.includes("内部测试：今天的构建状态？")).length, 1);
    await rt.settle();
    for (const id of recipientsOf(rt.drain())) assert.equal(id, owner.id);

    // 重同步同样的条目不重复写
    await resync((p) => {
      const s = p.sessions.find((x) => x.orcaSessionId === "bot-group-member-0")!;
      s.entries = [
        { seq: 0, kind: "message", role: "user", content: "内部测试：今天的构建状态？" },
        { seq: 1, kind: "message", role: "assistant", content: reply },
      ];
    });
    assert.equal((await texts()).filter((t) => t === reply).length, 1, "重同步不重复写回");
  });

  it("回写的消息发送者是 Bot 的虚拟用户", async () => {
    const res = await messagesOf(owner, groupId);
    const msg = res.body.messages.find((m) => m.text === "内部测试回复：构建全绿");
    assert.equal(msg?.sender?.id, node.bots.mimo.virtualUserId);
  });
});

describe("#13 拍板卡", () => {
  it("挂在群会话上的待拍板事项写成一张卡；同一版本重同步不重复，版本升级后再发一张", async () => {
    const attach = (version: number) =>
      resync((p) => {
        const mimo = p.bots.find((b) => b.orcaBotId === node.bots.mimo.orcaBotId)!;
        for (const item of mimo.items) {
          if (item.uid !== "item-needs-you") continue;
          (item as { chat: unknown }).chat = { id: "bot-group-member-0", title: GROUP_NAME };
          (item as { version: number }).version = version;
        }
      });
    const cards = async () => (await messagesOf(owner, groupId)).body.messages.filter((m) => m.type === "CARD" && m.text.includes("确认按基础计划启动 Worker 吗？"));
    await attach(1);
    assert.equal((await cards()).length, 1);
    await attach(1);
    assert.equal((await cards()).length, 1, "同一版本不重复");
    await attach(2);
    assert.equal((await cards()).length, 2, "新版本再发一张");
    const card = (await cards())[0].content as { link?: string };
    assert.match(card.link ?? "", /^\/messages\?orcaBot=/, "卡片链到 Bot 会话里拍板");
  });
});

describe("#13 插件关闭", () => {
  it("插件关闭后原生群聊不可发送，同步也不回写", async () => {
    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    try {
      const sent = await sendImMessage(owner, groupId, toMimo("插件关闭时的消息"));
      assert.equal(sent.ok, false);
      const count = await db.message.count({ where: { conversationId: groupId } });
      await resync((p) => {
        const s = p.sessions.find((x) => x.orcaSessionId === "bot-group-member-1")!;
        s.entries = [{ seq: 0, kind: "message", role: "assistant", content: "插件关闭时的回写" }];
      }).catch(() => undefined);
      assert.equal(await db.message.count({ where: { conversationId: groupId } }), count);
    } finally {
      await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
    }
  });
});
