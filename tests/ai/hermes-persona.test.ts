import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import {
  agentView,
  createAgent,
  createAgentSchema,
  createHermesProfile,
  createHermesProfileSchema,
  createProvider,
  createProviderSchema,
  setAgentPersona,
  updateAgent,
  updateAgentSchema,
} from "@/lib/ai/admin";
import { HERMES_PERSONA_MAX, HERMES_PERSONA_PRESETS, normalizePersonaPrompt, personaLength, withPersona } from "@/lib/ai/persona";
import { loadAiViewer, type AiViewer } from "@/lib/ai/visibility";
import { dispatchAiReplies, getAiChatContext } from "@/lib/ai/runtime";

const fakeKey = (tail: string) => ["placeholder", "x".repeat(16), tail].join("-");
const KEYS: Record<string, string> = { default: fakeKey("DEFT"), research: fakeKey("RSCH") };

type Hit = { path: string; headers: IncomingMessage["headers"]; body: { messages?: { role: string; content: string }[] } | null };
const hits: Hit[] = [];
let gw: Server;
let rt: Server;
let gwBase = "";

async function readBody(req: IncomingMessage) {
  let raw = "";
  for await (const c of req) raw += c;
  try {
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

let alice: AiViewer;
let bob: AiViewer;
let admin: AiViewer;
let manager: AiViewer;
let connId = "";
let researchProfileId = "";
let agentA = { id: "", botUserId: "" };
let agentB = { id: "", botUserId: "" };
let shared = { id: "", botUserId: "" };

before(async () => {
  // 多 profile Hermes 网关 mock：记录每次请求，回复里带上 profile 名
  gw = createServer(async (req, res) => {
    const url = req.url ?? "";
    const body = await readBody(req);
    hits.push({ path: url, headers: req.headers, body });
    const seg = url.split("?")[0].split("/").filter(Boolean);
    const prefixed = seg[0] === "p";
    const name = prefixed ? (seg[1] ?? "") : "default";
    const path = "/" + (prefixed ? seg.slice(2) : seg).join("/");
    if (req.headers.authorization !== `Bearer ${KEYS[name]}`) return res.writeHead(401).end("{}");
    if (path === "/v1/chat/completions") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `profile=${name}` } }] })}\n\n`);
      return res.end("data: [DONE]\n\n");
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
  gwBase = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;

  const staff = await db.role.create({ data: { key: "persona-staff", name: "员工", permissions: JSON.stringify(["docs:view", "ai:use"]), permVersion: 2 } });
  const mgr = await db.role.create({ data: { key: "persona-mgr", name: "AI 管理员", permissions: JSON.stringify(["ai:use", "settings:ai"]), permVersion: 2 } });
  const sup = await db.role.create({ data: { key: "persona-admin", name: "超级管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const mk = async (email: string, name: string, roleId: string) =>
    (await loadAiViewer(db, (await db.user.create({ data: { email, name, passwordHash: "x", roleId } })).id))!;
  alice = await mk("alice@persona.test", "Alice", staff.id);
  bob = await mk("bob@persona.test", "Bob", staff.id);
  manager = await mk("mgr@persona.test", "Manager", mgr.id);
  admin = await mk("admin@persona.test", "超管", sup.id);

  connId = (await createProvider(db, alice, createProviderSchema.parse({ name: "Alice Hermes", kind: "HERMES", baseUrl: `${gwBase}/v1`, apiKey: KEYS.default }))).id;
  researchProfileId = (await createHermesProfile(db, alice, createHermesProfileSchema.parse({ providerId: connId, name: "research", apiKey: KEYS.research }))).id;
  const mkAgent = (name: string, personaPrompt?: string) =>
    db.$transaction((tx) =>
      createAgent(tx, alice, createAgentSchema.parse({ name, avatarColor: "#9065b0", providerId: connId, hermesProfileId: researchProfileId, personaPrompt })),
    );
  const a = await mkAgent("翻译官", "你是一名翻译官PERSONA_A，只输出译文。");
  const b = await mkAgent("段子手");
  agentA = { id: a.id, botUserId: a.botUserId };
  agentB = { id: b.id, botUserId: b.botUserId };

  const sys = await createProvider(db, manager, createProviderSchema.parse({ name: "系统 Hermes", kind: "HERMES", baseUrl: `${gwBase}/v1`, apiKey: KEYS.default, scope: "SYSTEM" }));
  const s = await db.$transaction((tx) => createAgent(tx, manager, createAgentSchema.parse({ name: "公司助手", avatarColor: "#337ea9", providerId: sys.id, visibility: "ALL" })));
  shared = { id: s.id, botUserId: s.botUserId };
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => gw.close(() => r()));
  await new Promise<void>((r) => rt.close(() => r()));
});

async function ask(viewer: AiViewer, botUserId: string, text: string) {
  const convId = (await db.$transaction((tx) => getOrCreateDirect(tx, viewer.id, botUserId))).id;
  const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: convId, senderId: viewer.id, content: buildPlainTiptapDoc(text) }));
  hits.length = 0;
  await dispatchAiReplies(sent.message.id);
  const chat = hits.find((h) => h.path.endsWith("/v1/chat/completions"));
  assert.ok(chat, `应调用 Hermes chat/completions，实际：${hits.map((h) => h.path).join(", ")}`);
  return { convId, chat: chat!, messages: chat!.body?.messages ?? [] };
}

describe("Hermes 人设：工具函数", () => {
  it("规范化：统一换行、保留多行、去首尾空白与控制字符；空内容视为未设置", () => {
    assert.equal(normalizePersonaPrompt("  第一行\r\n第二行\u0007  "), "第一行\n第二行");
    assert.equal(normalizePersonaPrompt("   \n  "), null);
    assert.equal(normalizePersonaPrompt(null), null);
    assert.equal(personaLength(" 😀ab "), 3);
    assert.equal(normalizePersonaPrompt("字".repeat(HERMES_PERSONA_MAX))?.length, HERMES_PERSONA_MAX);
    assert.throws(() => normalizePersonaPrompt("字".repeat(HERMES_PERSONA_MAX + 1)), /不能超过/);
  });

  it("提供 3–5 个预设，内容非空且不超过上限", () => {
    assert.ok(HERMES_PERSONA_PRESETS.length >= 3 && HERMES_PERSONA_PRESETS.length <= 5);
    for (const p of HERMES_PERSONA_PRESETS) assert.ok(p.label && p.prompt && personaLength(p.prompt) <= HERMES_PERSONA_MAX);
    assert.equal(new Set(HERMES_PERSONA_PRESETS.map((p) => p.key)).size, HERMES_PERSONA_PRESETS.length);
  });

  it("withPersona：人设在前、OA 上下文在后；为空时原样返回", () => {
    assert.equal(withPersona(null, "BASE"), "BASE");
    assert.equal(withPersona("  ", "BASE"), "BASE");
    assert.equal(withPersona("P", "BASE"), "【助手人设】\nP\n\nBASE");
  });
});

describe("Hermes 人设：保存与读取", () => {
  it("新建时保存人设；管理者能在设置视图中读到，非 Hermes 字段（模型 / 温度 / 系统提示词）仍为空", async () => {
    const row = await db.aiAgent.findUniqueOrThrow({ where: { id: agentA.id } });
    assert.equal(row.personaPrompt, "你是一名翻译官PERSONA_A，只输出译文。");
    assert.equal(row.systemPrompt, null);
    assert.equal(row.temperature, null);
    assert.equal(row.modelOverride, null);
    const full = await db.aiAgent.findUniqueOrThrow({
      where: { id: agentA.id },
      include: {
        botUser: true,
        provider: { select: { name: true, kind: true, scope: true, defaultModel: true, models: true } },
        hermesProfile: { select: { name: true, modelName: true, _count: { select: { agents: true } } } },
      },
    });
    assert.equal(agentView(full as never, alice).personaPrompt, row.personaPrompt);
    assert.equal(agentView(full as never, bob).personaPrompt, null, "非管理者看不到人设");
  });

  it("编辑助手时不传 personaPrompt 保持不变；传空串清除；传新值覆盖", async () => {
    const base = { id: agentB.id, name: "段子手", avatarColor: "#9065b0", providerId: connId, hermesProfileId: researchProfileId };
    await db.$transaction((tx) => updateAgent(tx, alice, updateAgentSchema.parse({ ...base, personaPrompt: "你说话幽默PERSONA_B" })));
    assert.equal((await db.aiAgent.findUniqueOrThrow({ where: { id: agentB.id } })).personaPrompt, "你说话幽默PERSONA_B");
    await db.$transaction((tx) => updateAgent(tx, alice, updateAgentSchema.parse({ ...base, title: "改个副标题" })));
    assert.equal((await db.aiAgent.findUniqueOrThrow({ where: { id: agentB.id } })).personaPrompt, "你说话幽默PERSONA_B", "不传则保持");
    await db.$transaction((tx) => updateAgent(tx, alice, updateAgentSchema.parse({ ...base, personaPrompt: "" })));
    assert.equal((await db.aiAgent.findUniqueOrThrow({ where: { id: agentB.id } })).personaPrompt, null, "空串清除");
    await assert.rejects(
      () => db.$transaction((tx) => updateAgent(tx, alice, updateAgentSchema.parse({ ...base, personaPrompt: "字".repeat(HERMES_PERSONA_MAX + 1) }))),
      /不能超过/,
    );
  });

  it("聊天页快捷入口 setAgentPersona：保存、读取（工具栏数据）、清除", async () => {
    const r = await setAgentPersona(db, alice, agentB.botUserId, "  你说话幽默PERSONA_B\n多用比喻  ");
    assert.equal(r.personaPrompt, "你说话幽默PERSONA_B\n多用比喻");
    const convId = (await db.$transaction((tx) => getOrCreateDirect(tx, alice.id, agentB.botUserId))).id;
    const [bot] = await getAiChatContext(db, convId, alice.id);
    assert.equal(bot.canEditPersona, true);
    assert.equal(bot.personaPrompt, "你说话幽默PERSONA_B\n多用比喻");
    assert.ok(!JSON.stringify(bot).includes("oa:"), "工具栏数据不含会话标识");
    assert.equal((await setAgentPersona(db, alice, agentB.botUserId, "")).personaPrompt, null);
    assert.equal((await db.aiAgent.findUniqueOrThrow({ where: { id: agentB.id } })).personaPrompt, null);
    await setAgentPersona(db, alice, agentB.botUserId, "你说话幽默PERSONA_B");
  });

  it("非 Hermes 助手不支持人设：快捷入口拒绝，表单传入也不保存", async () => {
    const p = await createProvider(
      db,
      alice,
      createProviderSchema.parse({ name: "OpenAI 兼容", kind: "OPENAI_COMPATIBLE", baseUrl: `${gwBase}/v1`, models: ["m1"], allowPrivateNetwork: true }),
    );
    const a = await db.$transaction((tx) => createAgent(tx, alice, createAgentSchema.parse({ name: "通用", avatarColor: "#448361", providerId: p.id, personaPrompt: "不应保存" })));
    assert.equal((await db.aiAgent.findUniqueOrThrow({ where: { id: a.id } })).personaPrompt, null);
    await assert.rejects(() => setAgentPersona(db, alice, a.botUserId, "x"), /只有 Hermes/);
  });
});

describe("Hermes 人设：权限（无权时与「不存在」同样拒绝）", () => {
  it("私有助手只有创建者能改：其他成员、超级管理员都被拒绝，人设不变", async () => {
    await assert.rejects(() => setAgentPersona(db, bob, agentA.botUserId, "篡改"), /不存在或无权/);
    await assert.rejects(() => setAgentPersona(db, admin, agentA.botUserId, "篡改"), /不存在或无权/);
    const base = { id: agentA.id, name: "翻译官", avatarColor: "#9065b0", providerId: connId, hermesProfileId: researchProfileId };
    await assert.rejects(() => db.$transaction((tx) => updateAgent(tx, admin, updateAgentSchema.parse({ ...base, personaPrompt: "篡改" }))), /不存在或无权/);
    assert.equal((await db.aiAgent.findUniqueOrThrow({ where: { id: agentA.id } })).personaPrompt, "你是一名翻译官PERSONA_A，只输出译文。");
  });

  it("共享助手需要 settings:ai：普通成员被拒绝且看不到人设；AI 管理员与超级管理员可以改", async () => {
    await assert.rejects(() => setAgentPersona(db, alice, shared.botUserId, "篡改"), /不存在或无权/);
    const convId = (await db.$transaction((tx) => getOrCreateDirect(tx, alice.id, shared.botUserId))).id;
    const [bot] = await getAiChatContext(db, convId, alice.id);
    assert.equal(bot.canEditPersona, false);
    assert.equal(bot.personaPrompt, null);
    assert.equal((await setAgentPersona(db, manager, shared.botUserId, "你是公司前台SHARED")).personaPrompt, "你是公司前台SHARED");
    assert.equal((await setAgentPersona(db, admin, shared.botUserId, "你是公司前台SHARED2")).personaPrompt, "你是公司前台SHARED2");
  });

  it("不存在的助手同样拒绝", async () => {
    await assert.rejects(() => setAgentPersona(db, alice, "not-a-bot", "x"), /不存在或无权/);
  });
});

describe("Hermes 人设：注入网关请求", () => {
  it("有人设：每次请求的 system 消息以人设开头，OA 上下文仍在；会话键格式不变", async () => {
    const { convId, chat, messages } = await ask(alice, agentA.botUserId, "hello");
    assert.equal(chat.path, "/p/research/v1/chat/completions");
    assert.deepEqual(messages.map((m) => m.role), ["system", "user"]);
    assert.ok(messages[0].content.startsWith("【助手人设】\n你是一名翻译官PERSONA_A，只输出译文。\n\n"));
    assert.match(messages[0].content, /企业 OA/);
    assert.equal(chat.headers["x-hermes-session-id"], `oa:research:${convId}:${agentA.botUserId}:e1`);
    const again = await ask(alice, agentA.botUserId, "again");
    assert.match(again.messages[0].content, /PERSONA_A/, "每轮都注入，不依赖 Hermes 会话缓存");
  });

  it("同一 profile 下两个助手的人设互相独立，session 也各自独立", async () => {
    const a = await ask(alice, agentA.botUserId, "一");
    const b = await ask(alice, agentB.botUserId, "二");
    assert.match(a.messages[0].content, /PERSONA_A/);
    assert.doesNotMatch(a.messages[0].content, /PERSONA_B/);
    assert.match(b.messages[0].content, /PERSONA_B/);
    assert.doesNotMatch(b.messages[0].content, /PERSONA_A/);
    assert.equal(a.chat.path, b.chat.path, "同一 profile");
    assert.notEqual(a.chat.headers["x-hermes-session-id"], b.chat.headers["x-hermes-session-id"]);
    assert.equal(b.chat.headers["x-hermes-session-id"], `oa:research:${b.convId}:${agentB.botUserId}:e1`);
  });

  it("修改人设后下一轮立即生效，会话代次不变（保留 Hermes 记忆）；清除后不再注入任何人设", async () => {
    await setAgentPersona(db, alice, agentA.botUserId, "你是诗人PERSONA_NEW");
    const changed = await ask(alice, agentA.botUserId, "写诗");
    assert.match(changed.messages[0].content, /PERSONA_NEW/);
    assert.doesNotMatch(changed.messages[0].content, /PERSONA_A/);
    assert.equal(changed.chat.headers["x-hermes-session-id"], `oa:research:${changed.convId}:${agentA.botUserId}:e1`);

    await setAgentPersona(db, alice, agentA.botUserId, "");
    const cleared = await ask(alice, agentA.botUserId, "你好");
    assert.equal(cleared.messages[0].role, "system");
    assert.doesNotMatch(cleared.messages[0].content, /助手人设|PERSONA/);
    assert.match(cleared.messages[0].content, /企业 OA/);
  });

  it("共享助手的人设对所有可见成员生效（成员本人不能改，但对话时会注入）", async () => {
    const { messages, chat, convId } = await ask(bob, shared.botUserId, "你好");
    assert.match(messages[0].content, /^【助手人设】\n你是公司前台SHARED2/);
    assert.equal(chat.headers["x-hermes-session-id"], `oa:default:${convId}:${shared.botUserId}:e1`);
  });
});
