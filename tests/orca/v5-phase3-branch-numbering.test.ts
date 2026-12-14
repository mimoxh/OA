// v5 Phase 3 验收（Change 1）：普通群私密支线消息有自己的编号，不占用群的公开序号。
// 看不到支线的人（群主、普通成员、超管）拿到的群消息序号严格是 1..lastSeq、无缺口，lastSeq / lastMessageAt / 未读 / 实时事件都与支线不存在时一致；
// 所有者与被授权人在同一个群的消息列表里按 (seq, 支线标记, 支线序号) 看到支线消息；伴生会话 id 对任何人都 404；
// 搜索只对有权者命中支线消息（指向公开群、定位到锚点序号）；任何人的会话列表里都没有伴生会话。
import "./setup-db";
import {
  addGroupMembersAs,
  callRoute,
  conversationOf,
  conversationsOf,
  createGroupAs,
  createUser,
  enableOrcaAndPms,
  eventsFor,
  grantAs,
  messageDoc,
  messagesOf,
  RealtimeCapture,
  registerOwnerNode,
  runActionAs,
  sendImMessage,
  type CapturedPush,
  type OwnerBot,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import type { MessageDTO } from "@/lib/im/types";
import { markConversationRead } from "@/app/(app)/messages/actions";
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
let companionId = "";
let captured: CapturedPush[] = [];

const BRANCH_TEXTS = ["支线编号一号", "支线编号二号-检索词甲乙", "支线编号三号"];
const REPLY_TEXTS = ["Bot 回复一号", "Bot 回复二号"];
const PUBLIC_TEXTS = ["公开消息一号", "公开消息二号", "公开消息三号"];
const OTHERS = [
  ["群主", () => groupOwner],
  ["普通成员", () => member],
  ["超管", () => superAdmin],
] as const;

const toBot = (text: string) => messageDoc(text, [{ id: bot.virtualUserId, label: bot.name }]);

function compositeKey(m: MessageDTO): [number, number, number] {
  return [m.seq, m.orcaBranch ? 1 : 0, m.orcaBranch?.seq ?? 0];
}

function compareKey(a: MessageDTO, b: MessageDTO): number {
  const ka = compositeKey(a);
  const kb = compositeKey(b);
  return ka[0] - kb[0] || ka[1] - kb[1] || ka[2] - kb[2];
}

async function listOf(viewer: V5User): Promise<MessageDTO[]> {
  const res = await messagesOf(viewer, groupId);
  assert.equal(res.status, 200, res.text);
  return res.body.messages;
}

async function mustSend(sender: V5User, content: unknown) {
  const sent = await sendImMessage(sender, groupId, content);
  assert.ok(sent.ok, sent.ok ? "" : sent.error);
  return sent.data;
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("编号所有者");
  grantee = await createUser("编号被授权人");
  groupOwner = await createUser("编号群主");
  member = await createUser("编号普通成员");
  superAdmin = await createUser("编号超管", { superAdmin: true });
  node = await registerOwnerNode(owner);
  bot = node.bots.mimo;
  await grantAs(owner, bot.id, grantee, "USE");
  const group = await createGroupAs(groupOwner, "v5 支线编号群", [owner, grantee, member, superAdmin]);
  assert.ok(group.ok, group.ok ? "" : group.error);
  groupId = group.data.conversationId;
  const added = await addGroupMembersAs(owner, groupId, [bot.virtualUserId]);
  assert.ok(added.ok, added.ok ? "" : added.error);

  rt.drain();
  await mustSend(owner, messageDoc(PUBLIC_TEXTS[0]));
  await mustSend(owner, messageDoc(PUBLIC_TEXTS[1]));
  for (const t of BRANCH_TEXTS) await mustSend(owner, toBot(t));
  for (const [i, t] of BRANCH_TEXTS.slice(0, 2).entries()) {
    const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes(t));
    assert.ok(cmd, "Bridge 应领取到支线指令");
    const done = await node.bridge.complete(cmd.id, { replyText: REPLY_TEXTS[i] });
    assert.equal(done.status, 200, done.text);
  }
  await mustSend(owner, messageDoc(PUBLIC_TEXTS[2]));
  await rt.settle();
  captured = rt.drain();
  const branch = await db.orcaGroupBranch.findUnique({ where: { conversationId_botId: { conversationId: groupId, botId: bot.id } } });
  assert.ok(branch, "第一条支线消息应建立伴生会话");
  companionId = branch.branchConversationId;
});

after(async () => {
  await rt.close();
});

describe("Change 1 · 看不到支线的人：公开序号连续、摘要与事件不受支线影响", () => {
  for (const [label, viewerOf] of OTHERS) {
    it(`${label}：消息序号严格 1..N，lastSeq / lastMessageAt / 未读与公开消息一致，实时事件不涉及支线`, async () => {
      const viewer = viewerOf();
      const conv = await db.conversation.findUniqueOrThrow({ where: { id: groupId }, select: { lastSeq: true, lastMessageAt: true } });
      const messages = await listOf(viewer);
      const n = conv.lastSeq;
      assert.equal(n, 4, "公开消息：建群系统消息 + 3 条公开消息");
      assert.deepEqual(messages.map((m) => m.seq), Array.from({ length: n }, (_, i) => i + 1), `${label} 的序号连续无缺口`);
      assert.equal(messages.some((m) => m.orcaBranch), false);
      assert.deepEqual(messages.slice(1).map((m) => m.text), PUBLIC_TEXTS);
      const lastPublic = messages.at(-1)!;
      assert.equal(conv.lastMessageAt?.toISOString(), lastPublic.createdAt, "会话 lastMessageAt 是最后一条公开消息的时间");

      const row = (await conversationsOf(viewer)).body.conversations.find((c) => c.id === groupId);
      assert.ok(row);
      const memberRow = await db.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: groupId, userId: viewer.id } } });
      assert.equal(row.lastSeq, n);
      assert.equal(row.lastMessageAt, lastPublic.createdAt);
      assert.equal(row.lastMessage?.text, PUBLIC_TEXTS[2]);
      assert.equal(row.unread, n - memberRow.lastReadSeq, `${label} 的未读只算公开消息`);
      const detail = await conversationOf(viewer, groupId);
      assert.equal(detail.status, 200, detail.text);
      assert.equal(detail.body.conversation.lastSeq, n);
      assert.equal(detail.body.conversation.unread, n - memberRow.lastReadSeq);

      const events = eventsFor(captured, viewer.id);
      for (const e of events) {
        for (const marker of [companionId, bot.id, bot.virtualUserId, ...BRANCH_TEXTS, ...REPLY_TEXTS]) {
          assert.equal(e.includes(marker), false, `${label} 的实时事件不应出现「${marker}」`);
        }
      }
      const newSeqs = captured
        .filter((i) => i.userIds.includes(viewer.id) && i.event.type === "message.new")
        .map((i) => (i.event.message as MessageDTO).seq);
      assert.deepEqual(newSeqs, [2, 3, 4], `${label} 只收到 3 条公开消息的 message.new`);
    });
  }
});

describe("Change 1 · 所有者与被授权人：支线消息按组合键排在公开消息之间", () => {
  for (const [label, viewerOf] of [
    ["所有者", () => owner],
    ["被授权人", () => grantee],
  ] as const) {
    it(`${label}：同一个群的消息列表含 5 条支线消息，orcaBranch.seq 为 1..5，排在公开消息二号与三号之间`, async () => {
      const messages = await listOf(viewerOf());
      assert.ok(messages.every((m) => m.conversationId === groupId), "支线消息也挂在公开群上");
      assert.deepEqual([...messages].sort(compareKey).map((m) => m.id), messages.map((m) => m.id), "按组合键有序");
      const branch = messages.filter((m) => m.orcaBranch);
      const expected = [...BRANCH_TEXTS, ...REPLY_TEXTS];
      assert.equal(branch.length, expected.length);
      for (const [i, t] of expected.entries()) assert.ok(branch[i].text.endsWith(t), `第 ${i + 1} 条支线消息应为「${t}」，实际「${branch[i].text}」`);
      assert.deepEqual(branch.map((m) => m.orcaBranch?.seq), [1, 2, 3, 4, 5]);
      const i2 = messages.findIndex((m) => m.text === PUBLIC_TEXTS[1]);
      const i3 = messages.findIndex((m) => m.text === PUBLIC_TEXTS[2]);
      const idx = branch.map((b) => messages.indexOf(b));
      assert.ok(idx.every((i) => i > i2 && i < i3), "支线消息位于公开消息二号与三号之间");
      for (const b of branch) assert.equal(b.seq, messages[i2].seq, "支线消息的 seq 是锚点（发送时的公开 lastSeq）");
    });
  }

  it("被授权人的未读 = 公开未读 + 所有者 3 条支线消息 + Bot 2 条回复；标记已读后为 0", async () => {
    const memberRow = await db.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: groupId, userId: grantee.id } } });
    const conv = await db.conversation.findUniqueOrThrow({ where: { id: groupId }, select: { lastSeq: true } });
    const publicUnread = conv.lastSeq - memberRow.lastReadSeq;
    const row = (await conversationsOf(grantee)).body.conversations.find((c) => c.id === groupId);
    assert.ok(row);
    assert.equal(row.unread, publicUnread + 5);
    assert.equal(row.lastSeq, conv.lastSeq, "lastSeq 仍是公开序号");
    const read = await runActionAs(grantee, () => markConversationRead({ conversationId: groupId, seq: conv.lastSeq }));
    assert.ok(read.ok, read.ok ? "" : read.error);
    assert.equal((await conversationsOf(grantee)).body.conversations.find((c) => c.id === groupId)?.unread, 0);
    assert.equal((await conversationOf(grantee, groupId)).body.conversation.unread, 0);
  });

  it("所有者的未读只算 Bot 的 2 条回复（自己发的不算）", async () => {
    const row = (await conversationsOf(owner)).body.conversations.find((c) => c.id === groupId);
    assert.ok(row);
    assert.equal(row.unread, 2);
  });
});

describe("Change 1 · 伴生会话 id 对任何人都 404", () => {
  for (const [label, viewerOf] of [
    ["所有者", () => owner],
    ["被授权人", () => grantee],
    ["超管", () => superAdmin],
  ] as const) {
    it(`${label}：会话详情 / 消息列表 404，发消息被拒且零写入`, async () => {
      const before = await db.conversation.findUniqueOrThrow({ where: { id: companionId }, select: { lastSeq: true } });
      const count = await db.message.count({ where: { conversationId: companionId } });
      assert.equal((await conversationOf(viewerOf(), companionId)).status, 404);
      assert.equal((await messagesOf(viewerOf(), companionId)).status, 404);
      const sent = await sendImMessage(viewerOf(), companionId, messageDoc("直接写伴生会话"));
      assert.equal(sent.ok, false);
      const sentAt = await sendImMessage(viewerOf(), companionId, toBot("直接 @ 伴生会话"));
      assert.equal(sentAt.ok, false);
      assert.equal((await db.conversation.findUniqueOrThrow({ where: { id: companionId }, select: { lastSeq: true } })).lastSeq, before.lastSeq);
      assert.equal(await db.message.count({ where: { conversationId: companionId } }), count);
    });
  }
});

describe("Change 1 · 搜索", () => {
  const KEYWORD = "检索词甲乙";

  it("所有者：群内搜索与全局搜索都能找到支线消息，命中指向公开群、定位到锚点序号", async () => {
    const anchor = (await listOf(owner)).find((m) => m.text.includes(KEYWORD))!.seq;
    const inGroup = await callRoute<{ items: { id: string; conversationId: string; seq: number; text: string }[] }>(owner, groupSearchRoute, {
      url: `/api/im/conversations/${groupId}/search?q=${encodeURIComponent(KEYWORD)}`,
      params: { id: groupId },
    });
    assert.equal(inGroup.status, 200, inGroup.text);
    assert.equal(inGroup.body.items.length, 1);
    assert.equal(inGroup.body.items[0].conversationId, groupId);
    assert.equal(inGroup.body.items[0].seq, anchor);
    const global = await callRoute<{ results: { type: string; title: string; href: string }[] }>(owner, searchRoute, { url: `/api/search?q=${encodeURIComponent(KEYWORD)}` });
    const hit = global.body.results.find((r) => r.type === "message" && r.title.includes(KEYWORD));
    assert.ok(hit, "全局搜索应命中支线消息");
    assert.equal(hit.href, `/messages/${groupId}?seq=${anchor}`);
    assert.equal(hit.href.includes(companionId), false);
  });

  for (const [label, viewerOf] of [
    ["普通成员", () => member],
    ["超管", () => superAdmin],
  ] as const) {
    it(`${label}：群内与全局搜索都搜不到支线消息`, async () => {
      const inGroup = await callRoute<{ items: unknown[] }>(viewerOf(), groupSearchRoute, {
        url: `/api/im/conversations/${groupId}/search?q=${encodeURIComponent(KEYWORD)}`,
        params: { id: groupId },
      });
      assert.equal(inGroup.status, 200, inGroup.text);
      assert.deepEqual(inGroup.body.items, []);
      const global = await callRoute(viewerOf(), searchRoute, { url: `/api/search?q=${encodeURIComponent(KEYWORD)}` });
      assert.equal(JSON.stringify(global.body).includes(KEYWORD), false);
      assert.equal(JSON.stringify(global.body).includes(companionId), false);
    });
  }
});

describe("Change 1 · 会话列表", () => {
  it("任何人的会话列表里都没有伴生会话", async () => {
    for (const viewer of [owner, grantee, groupOwner, member, superAdmin]) {
      const list = await conversationsOf(viewer);
      assert.equal(list.status, 200, list.text);
      assert.equal(list.body.conversations.some((c) => c.id === companionId), false, `${viewer.name} 的会话列表`);
    }
  });
});
