import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import { createAgent, createAgentSchema, createProvider, createProviderSchema, testProvider } from "@/lib/ai/admin";
import { listAiModels, streamChatCompletion, testAiConnection } from "@/lib/ai/client";
import { loadAiViewer } from "@/lib/ai/visibility";
import { STOPPED_SUFFIX, clearAiContext, dispatchAiReplies, getAiChatContext, stopAiGeneration } from "@/lib/ai/runtime";

// 测试用占位 Key：运行时拼接，不含任何真实服务商前缀
const fakeKey = (tail: string) => ["placeholder", "x".repeat(16), tail].join("-");
const KEY = fakeKey("ABCD");

type Hit = { path: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> | null };
const hits: Hit[] = [];
const events: Record<string, unknown>[] = [];
let hermes: Server;
let rt: Server;
let base = "";
let closedPort = 0;
let slowAborted = false;

function sse(res: ServerResponse, chunks: string[], end = true) {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
  for (const c of chunks) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: c }, finish_reason: null }] })}\n\n`);
  if (end) {
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  }
}

async function readBody(req: IncomingMessage) {
  let raw = "";
  for await (const c of req) raw += c;
  try {
    return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

before(async () => {
  hermes = createServer(async (req, res) => {
    const url = req.url ?? "";
    const body = await readBody(req);
    hits.push({ path: url, headers: req.headers, body });
    const [, prefix, ...rest] = url.split("/");
    const path = "/" + rest.join("/");
    const authed = req.headers.authorization === `Bearer ${KEY}`;
    if (prefix === "redirect") return res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data" }).end();
    if (path === "/health") {
      if (prefix === "nohealth") return res.writeHead(404).end("not found");
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok" }));
    }
    if (!authed) return res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "invalid api key" } }));
    if (path === "/v1/models") {
      return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: "hermes-agent" }, { id: "hermes-agent" }] }));
    }
    if (path === "/v1/chat/completions") {
      if (prefix === "json") {
        return res
          .writeHead(200, { "Content-Type": "application/json" })
          .end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "JSON 回复" }, finish_reason: "stop" }] }));
      }
      if (prefix === "slow") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        let i = 0;
        const timer = setInterval(() => {
          if (res.destroyed) return;
          res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `片段${i++} ` } }] })}\n\n`);
          if (i >= 100) {
            clearInterval(timer);
            res.end("data: [DONE]\n\n");
          }
        }, 60);
        res.on("close", () => {
          clearInterval(timer);
          if (i < 100) slowAborted = true;
        });
        return;
      }
      return sse(res, ["你好", "，我是", " Hermes"]);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => hermes.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(hermes.address() as AddressInfo).port}`;

  rt = createServer(async (req, res) => {
    const body = (await readBody(req)) as { batch?: { event: Record<string, unknown> }[] } | null;
    for (const item of body?.batch ?? []) events.push(item.event);
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;

  const tmp = createServer();
  await new Promise<void>((r) => tmp.listen(0, "127.0.0.1", r));
  closedPort = (tmp.address() as AddressInfo).port;
  await new Promise<void>((r) => tmp.close(() => r()));
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => hermes.close(() => r()));
  await new Promise<void>((r) => rt.close(() => r()));
});

const cfg = (prefix: string, extra: Partial<{ apiKey: string | null; allowPrivateNetwork: boolean; kind: string }> = {}) => ({
  kind: "HERMES",
  baseUrl: `${base}/${prefix}/v1/`,
  apiKey: KEY,
  allowPrivateNetwork: true,
  ...extra,
});

describe("Hermes / OpenAI 兼容客户端（mock HTTP）", () => {
  it("测试连接：探测 /health 后拉取 /v1/models，带 Bearer，地址末尾 /v1 被规范化，模型去重", async () => {
    hits.length = 0;
    const r = await testAiConnection(cfg("ok"));
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(r.models, ["hermes-agent"]);
    assert.equal(r.health, "ok");
    assert.deepEqual(hits.map((h) => h.path), ["/ok/health", "/ok/v1/models"]);
    assert.equal(hits[1].headers.authorization, `Bearer ${KEY}`);
  });

  it("没有 /health 的网关也能连通", async () => {
    const r = await testAiConnection(cfg("nohealth"));
    assert.equal(r.ok, true, r.message);
    assert.equal(r.health, null);
  });

  it("API Key 错误：中文提示指向 API_SERVER_KEY", async () => {
    const r = await testAiConnection(cfg("ok", { apiKey: "wrong" }));
    assert.equal(r.ok, false);
    assert.match(r.message, /401/);
    assert.match(r.message, /API_SERVER_KEY/);
    assert.ok(!r.message.includes("wrong"));
  });

  it("连接被拒绝：提示开启 API_SERVER_ENABLED 与 8642 端口", async () => {
    const r = await testAiConnection({ kind: "HERMES", baseUrl: `http://127.0.0.1:${closedPort}`, apiKey: KEY, allowPrivateNetwork: true });
    assert.equal(r.ok, false);
    assert.match(r.message, /API_SERVER_ENABLED=true/);
    assert.match(r.message, /8642/);
  });

  it("不跟随重定向（防止被 30x 引到元数据地址）", async () => {
    await assert.rejects(() => listAiModels(cfg("redirect")), /重定向/);
  });

  it("内网地址：Hermes 默认允许；OpenAI 兼容未勾选时拦截且不发请求", async () => {
    hits.length = 0;
    const r = await testAiConnection(cfg("ok", { kind: "OPENAI_COMPATIBLE", allowPrivateNetwork: false }));
    assert.equal(r.ok, false);
    assert.match(r.message, /允许内网地址/);
    assert.equal(hits.length, 0);
  });

  it("169.254.169.254 即使允许内网也被拦截，且不发请求", async () => {
    hits.length = 0;
    const r = await testAiConnection({ kind: "HERMES", baseUrl: "http://169.254.169.254", apiKey: null, allowPrivateNetwork: true });
    assert.equal(r.ok, false);
    assert.match(r.message, /元数据|链路本地/);
    assert.equal(hits.length, 0);
  });

  it("SSE 流式：逐段回调并拼接；请求体 stream=true", async () => {
    hits.length = 0;
    const deltas: string[] = [];
    const res = await streamChatCompletion(cfg("ok"), { model: "hermes-agent", messages: [{ role: "user", content: "hi" }], onDelta: (d) => deltas.push(d) });
    assert.equal(res.streamed, true);
    assert.equal(res.content, "你好，我是 Hermes");
    assert.deepEqual(deltas, ["你好", "，我是", " Hermes"]);
    assert.equal(res.finishReason, "stop");
    assert.equal(hits[0].body?.stream, true);
  });

  it("服务端不支持流式时回退 JSON", async () => {
    const res = await streamChatCompletion(cfg("json"), { model: "hermes-agent", messages: [{ role: "user", content: "hi" }] });
    assert.equal(res.streamed, false);
    assert.equal(res.content, "JSON 回复");
  });
});

describe("Hermes Agent 运行时（IM 单聊 → 流式回复）", () => {
  let aliceId = "";
  let botUserId = "";
  let convId = "";

  before(async () => {
    const role = await db.role.create({ data: { key: "member", name: "成员", permissions: JSON.stringify(["docs:view", "ai:use"]), permVersion: 2 } });
    const alice = await db.user.create({ data: { email: "alice@hermes.test", name: "Alice", passwordHash: "x", roleId: role.id } });
    aliceId = alice.id;
    const viewer = (await loadAiViewer(db, alice.id))!;
    const p = await createProvider(db, viewer, createProviderSchema.parse({ name: "Hermes", kind: "HERMES", baseUrl: `${base}/ok/v1`, apiKey: KEY }));
    const a = await db.$transaction((tx) => createAgent(tx, viewer, createAgentSchema.parse({ name: "Hermes 助手", avatarColor: "#9065b0", providerId: p.id })));
    botUserId = a.botUserId;
    convId = (await db.$transaction((tx) => getOrCreateDirect(tx, alice.id, botUserId))).id;
  });

  async function say(text: string) {
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: convId, senderId: aliceId, content: buildPlainTiptapDoc(text) }));
    return sent.message;
  }
  const lastBotMessage = () => db.message.findFirstOrThrow({ where: { conversationId: convId, senderId: botUserId }, orderBy: { seq: "desc" } });

  it("单聊自动回复：Bearer + 会话头 X-Hermes-Session-Id（epoch 1），只发本轮消息，最终内容写回占位消息", async () => {
    hits.length = 0;
    events.length = 0;
    const msg = await say("你好");
    await dispatchAiReplies(msg.id);
    const chat = hits.find((h) => h.path === "/ok/v1/chat/completions")!;
    assert.ok(chat, "应调用 chat/completions");
    assert.equal(chat.headers.authorization, `Bearer ${KEY}`);
    assert.equal(chat.headers["x-hermes-session-id"], `oa:${convId}:${botUserId}:e1`);
    assert.equal(chat.headers["x-hermes-session-key"], `oa:${convId}:${botUserId}:e1`);
    assert.equal(chat.body?.model, "hermes-agent");
    const sent = chat.body?.messages as { role: string; content: string }[];
    assert.deepEqual(sent.map((m) => m.role), ["system", "user"]);
    assert.equal(sent[1].content, "你好");
    assert.equal((await lastBotMessage()).text, "你好，我是 Hermes");
    const statuses = events.filter((e) => e.type === "ai.status").map((e) => e.status);
    assert.deepEqual(statuses, ["generating", "done"]);
    assert.ok(events.some((e) => e.type === "message.updated"));
  });

  it("清空上下文：epoch +1 → 新的 Hermes session，并写入系统提示消息", async () => {
    const r = await clearAiContext(db, convId, botUserId, aliceId);
    assert.equal(r.sessionEpoch, 2);
    const sys = await db.message.findFirstOrThrow({ where: { conversationId: convId, type: "SYSTEM" }, orderBy: { seq: "desc" } });
    assert.match(sys.text, /清空了「Hermes 助手」的上下文/);
    hits.length = 0;
    const msg = await say("再来一次");
    await dispatchAiReplies(msg.id);
    const chat = hits.find((h) => h.path === "/ok/v1/chat/completions")!;
    assert.equal(chat.headers["x-hermes-session-id"], `oa:${convId}:${botUserId}:e2`);
  });

  it("停止生成：中断流式请求，保留已生成内容并标记（已停止生成）", async () => {
    await db.aiProvider.updateMany({ data: { baseUrl: `${base}/slow` } });
    events.length = 0;
    slowAborted = false;
    const msg = await say("讲个长故事");
    const running = dispatchAiReplies(msg.id);
    // 等到已经收到部分内容
    for (let i = 0; i < 100; i++) {
      const m = await db.message.findFirst({ where: { conversationId: convId, senderId: botUserId, seq: { gt: msg.seq } } });
      if (m && m.text.includes("片段1")) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const ctx = await getAiChatContext(db, convId, aliceId);
    assert.equal(ctx[0].generating, true);
    assert.equal(await stopAiGeneration(db, convId, aliceId), 1);
    await running;
    const final = await lastBotMessage();
    assert.ok(final.text.startsWith("片段0"), final.text);
    assert.ok(final.text.endsWith(STOPPED_SUFFIX), final.text);
    assert.ok(!final.text.includes("片段99"));
    assert.ok(events.some((e) => e.type === "ai.status" && e.status === "stopped"));
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(slowAborted, true, "上游 SSE 连接应被中断");
    assert.equal((await getAiChatContext(db, convId, aliceId))[0].generating, false);
  });

  it("非会话成员不能停止生成", async () => {
    const role = await db.role.findUniqueOrThrow({ where: { key: "member" } });
    const eve = await db.user.create({ data: { email: "eve@hermes.test", name: "Eve", passwordHash: "x", roleId: role.id } });
    await assert.rejects(() => stopAiGeneration(db, convId, eve.id));
  });

  it("保存后的测试连接使用已保存的 Key（前端不回传明文）", async () => {
    await db.aiProvider.updateMany({ data: { baseUrl: `${base}/ok` } });
    const p = await db.aiProvider.findFirstOrThrow();
    const viewer = (await loadAiViewer(db, aliceId))!;
    const r = await testProvider(db, viewer, { id: p.id, kind: "HERMES", baseUrl: p.baseUrl });
    assert.equal(r.ok, true, r.message);
  });
});
