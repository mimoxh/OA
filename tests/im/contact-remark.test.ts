import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, createGroup, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import { getConversation, listConversations, searchConversationMessages } from "@/lib/im/queries";
import { CONTACT_REMARK_MAX, getRemark, getRemarkMap, normalizeContactRemark, remarkTargetIdsMatching, setContactRemark } from "@/lib/im/remarks";
import { createWebhookBot } from "@/lib/im/webhook-admin";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer, type AiViewer } from "@/lib/ai/visibility";
import { withRealtimeBuffer } from "@/lib/realtime/buffer";

let rt: Server;
const events: { userIds: string[]; event: Record<string, unknown> }[] = [];

let alice: AiViewer;
let carol: AiViewer;
let bobId = "";
let daveId = "";
let aliceHook = "";
let bobHook = "";
let sharedAgent = "";
let bobPrivateAgent = "";

async function readBody(req: IncomingMessage) {
  let raw = "";
  for await (const c of req) raw += c;
  return raw ? JSON.parse(raw) : null;
}

before(async () => {
  rt = createServer(async (req, res) => {
    const body = (await readBody(req)) as { batch?: { userIds: string[]; event: Record<string, unknown> }[] } | null;
    for (const item of body?.batch ?? []) events.push(item);
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;

  const adminRole = await db.role.create({ data: { key: "admin", name: "超级管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const staff = await db.role.create({ data: { key: "staff", name: "员工", permissions: JSON.stringify(["docs:view", "ai:use"]), permVersion: 2 } });
  const mk = (email: string, name: string, roleId = staff.id, active = true) => db.user.create({ data: { email, name, passwordHash: "x", roleId, active } });
  const a = await mk("alice@remark.test", "Alice");
  const b = await mk("bob@remark.test", "王小明");
  const c = await mk("carol@remark.test", "Carol");
  const admin = await mk("admin@remark.test", "管理员", adminRole.id);
  daveId = (await mk("dave@remark.test", "已离职", staff.id, false)).id;
  bobId = b.id;
  alice = (await loadAiViewer(db, a.id))!;
  carol = (await loadAiViewer(db, c.id))!;
  const bob = (await loadAiViewer(db, b.id))!;
  const adminViewer = (await loadAiViewer(db, admin.id))!;

  const hook = (owner: string, name: string) =>
    db.$transaction((tx) => createWebhookBot(tx, owner, { name, avatarColor: "#2383e2", description: "", outboundUrl: "https://hooks.example.com/x", triggerMode: "mention_only" }));
  aliceHook = (await hook(a.id, "Alice 的机器人")).botUserId;
  bobHook = (await hook(b.id, "Bob 的机器人")).botUserId;

  const sys = await createProvider(db, adminViewer, createProviderSchema.parse({ name: "系统 Hermes", kind: "HERMES", baseUrl: "http://127.0.0.1:8642/v1", scope: "SYSTEM" }));
  sharedAgent = (await db.$transaction((tx) => createAgent(tx, adminViewer, createAgentSchema.parse({ name: "公司助手", avatarColor: "#9065b0", providerId: sys.id, visibility: "ALL" })))).botUserId;
  const own = await createProvider(db, bob, createProviderSchema.parse({ name: "Bob Hermes", kind: "HERMES", baseUrl: "http://127.0.0.1:8642/v1" }));
  bobPrivateAgent = (await db.$transaction((tx) => createAgent(tx, bob, createAgentSchema.parse({ name: "Bob 私人助手", avatarColor: "#9065b0", providerId: own.id })))).botUserId;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => rt.close(() => r()));
});

describe("联系人备注：规范化", () => {
  it("去首尾空白、压缩连续空白、去掉控制 / 零宽字符；空内容表示清除", () => {
    assert.equal(normalizeContactRemark("  老王  "), "老王");
    assert.equal(normalizeContactRemark("产品\n\t部   老王"), "产品 部 老王");
    assert.equal(normalizeContactRemark("老\u200b王\u0000"), "老 王");
    assert.equal(normalizeContactRemark("   "), "");
    assert.equal(normalizeContactRemark(null), "");
    assert.throws(() => normalizeContactRemark(123), /格式/);
  });

  it(`按字符计数，最多 ${CONTACT_REMARK_MAX} 个字（emoji 记 1 个）`, () => {
    assert.equal(normalizeContactRemark("字".repeat(CONTACT_REMARK_MAX)).length, CONTACT_REMARK_MAX);
    assert.equal(Array.from(normalizeContactRemark("😀".repeat(CONTACT_REMARK_MAX))).length, CONTACT_REMARK_MAX);
    assert.throws(() => normalizeContactRemark("字".repeat(CONTACT_REMARK_MAX + 1)), new RegExp(`不能超过 ${CONTACT_REMARK_MAX}`));
  });
});

describe("联系人备注：增删改与隔离", () => {
  it("设置、修改、清除（空串 / null）同事备注；只推送给备注人本人", async () => {
    events.length = 0;
    const { flush } = await withRealtimeBuffer(() => setContactRemark(db, alice, bobId, "  老王 "));
    await flush();
    assert.equal(await getRemark(db, alice.id, bobId), "老王");
    assert.deepEqual(events.map((e) => e.userIds), [[alice.id]], "实时事件只发给本人");
    assert.deepEqual(events[0].event, { type: "contact.remark", targetId: bobId, remark: "老王" });

    await setContactRemark(db, alice, bobId, "产品部老王");
    assert.deepEqual(await getRemarkMap(db, alice.id), { [bobId]: "产品部老王" });

    assert.deepEqual(await setContactRemark(db, alice, bobId, ""), { targetId: bobId, remark: null });
    assert.equal(await getRemark(db, alice.id, bobId), null);
    await setContactRemark(db, alice, bobId, "老王");
    await setContactRemark(db, alice, bobId, null);
    assert.equal(await db.contactRemark.count({ where: { ownerId: alice.id } }), 0, "清除即删除记录");
    await setContactRemark(db, alice, bobId, "老王");
  });

  it("备注是私有的：同一个人在不同用户眼里各自不同，互不影响", async () => {
    await setContactRemark(db, carol, bobId, "王总");
    assert.equal(await getRemark(db, alice.id, bobId), "老王");
    assert.equal(await getRemark(db, carol.id, bobId), "王总");
    assert.deepEqual(await getRemarkMap(db, (await db.user.findFirstOrThrow({ where: { email: "admin@remark.test" } })).id), {}, "管理员也看不到别人的备注");
    await setContactRemark(db, carol, bobId, "");
    assert.equal(await getRemark(db, alice.id, bobId), "老王", "别人清除不影响我");
  });

  it("XSS：备注按纯文本原样保存（展示时由 React 转义），不做 HTML 解析", async () => {
    await setContactRemark(db, alice, bobId, `<img src=x onerror=alert(1)>`);
    assert.equal(await getRemark(db, alice.id, bobId), `<img src=x onerror=alert(1)>`);
    await setContactRemark(db, alice, bobId, "老王");
  });

  it("三类联系人：同事、AI 助手（共享 / Hermes）、Webhook 机器人都能备注", async () => {
    await setContactRemark(db, alice, sharedAgent, "公司小助手");
    await setContactRemark(db, alice, aliceHook, "部署机器人");
    assert.deepEqual(await getRemarkMap(db, alice.id), { [bobId]: "老王", [sharedAgent]: "公司小助手", [aliceHook]: "部署机器人" });
  });

  it("尊重可见性：不能备注自己、停用成员、别人的 Webhook 机器人、别人的私有 AI 助手、不存在的用户", async () => {
    await assert.rejects(() => setContactRemark(db, alice, alice.id, "我"), /自己/);
    await assert.rejects(() => setContactRemark(db, alice, daveId, "离职同事"), /无权/);
    await assert.rejects(() => setContactRemark(db, alice, bobHook, "Bob 的"), /无权/);
    await assert.rejects(() => setContactRemark(db, alice, bobPrivateAgent, "Bob 的"), /无权/);
    await assert.rejects(() => setContactRemark(db, alice, "not-a-user", "x"), /无权/);
    await assert.rejects(() => setContactRemark(db, alice, "", "x"), /请选择/);
    assert.equal(await db.contactRemark.count({ where: { ownerId: alice.id, targetId: { in: [daveId, bobHook, bobPrivateAgent] } } }), 0);
  });

  it("对方不再可见后仍可清除旧备注", async () => {
    await setContactRemark(db, alice, aliceHook, "旧机器人");
    await db.webhookConnector.updateMany({ where: { botUserId: aliceHook }, data: { enabled: false } });
    await assert.rejects(() => setContactRemark(db, alice, aliceHook, "新备注"), /无权/);
    await setContactRemark(db, alice, aliceHook, "");
    assert.equal(await getRemark(db, alice.id, aliceHook), null);
    await db.webhookConnector.updateMany({ where: { botUserId: aliceHook }, data: { enabled: true } });
  });
});

describe("联系人备注：会话列表与搜索", () => {
  let groupId = "";
  let directId = "";

  before(async () => {
    directId = (await db.$transaction((tx) => getOrCreateDirect(tx, alice.id, bobId))).id;
    groupId = (await db.$transaction((tx) => createGroup(tx, alice.id, "项目群", [bobId, carol.id]))).id;
    const say = (conversationId: string, senderId: string, text: string) =>
      db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId, content: buildPlainTiptapDoc(text) }));
    await say(groupId, bobId, "周报已经提交");
    await say(groupId, carol.id, "收到");
    await say(directId, bobId, "明天见");
  });

  it("单聊会话带当前用户的备注（peerRemark），原名保留在 name；别人看到的是自己的备注", async () => {
    const mine = (await listConversations(alice.id)).find((c) => c.id === directId)!;
    assert.equal(mine.peerRemark, "老王");
    assert.equal(mine.name, "王小明");
    const detail = await getConversation(alice.id, directId);
    assert.equal(detail?.conversation.peerRemark, "老王");
    const bobs = (await listConversations(bobId)).find((c) => c.id === directId)!;
    assert.equal(bobs.peerRemark, null, "Bob 没给 Alice 设备注");
    const group = (await listConversations(alice.id)).find((c) => c.id === groupId)!;
    assert.equal(group.peerRemark, null, "群聊不带 peerRemark");
    assert.equal(group.lastMessage?.senderId, carol.id, "最后一条消息带发送人 id，便于客户端按备注显示");
  });

  it("按备注或原名都能搜到联系人（备注只在本人的搜索里生效）", async () => {
    assert.deepEqual(await remarkTargetIdsMatching(db, alice.id, "老王"), [bobId]);
    assert.deepEqual(await remarkTargetIdsMatching(db, carol.id, "老王"), []);
    assert.deepEqual(await remarkTargetIdsMatching(db, alice.id, "  "), []);
  });

  it("会话内搜消息：关键词匹配正文、发送人原名或我给发送人的备注", async () => {
    const texts = async (viewerId: string, q: string) => (await searchConversationMessages(viewerId, groupId, { q }))!.items.map((m) => m.text);
    assert.deepEqual(await texts(alice.id, "周报"), ["周报已经提交"]);
    assert.deepEqual(await texts(alice.id, "老王"), ["周报已经提交"], "按备注搜到发送人的消息");
    assert.deepEqual(await texts(alice.id, "王小明"), ["周报已经提交"], "按原名也能搜到");
    assert.deepEqual(await texts(carol.id, "老王"), [], "别人的备注不参与 Carol 的搜索");
    assert.deepEqual(await texts(alice.id, "不存在的词"), []);
  });
});
