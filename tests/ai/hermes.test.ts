import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { db } from "@/lib/db";
import { toMessageDTO, userLiteSelect } from "@/lib/im/queries";
import { MessageContent } from "@/components/im/content-render";
import { aiReplyAttrs } from "@/lib/ai/shared";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import {
  createAgent,
  createAgentSchema,
  createHermesProfile,
  createHermesProfileSchema,
  createProvider,
  createProviderSchema,
  discoverHermesProfiles,
  ensureHermesProfiles,
  testHermesProfile,
  testProvider,
} from "@/lib/ai/admin";
import { decryptApiKey, encryptApiKey } from "@/lib/ai/secret";
import { hashInboundToken } from "@/lib/im/webhook-crypto";
import { listAiModels, streamChatCompletion, testAiConnection } from "@/lib/ai/client";
import { loadAiViewer } from "@/lib/ai/visibility";
import { STOPPED_SUFFIX, clearAiContext, dispatchAiReplies, effectiveModel, getAiChatContext, setAiConversationModel, stopAiGeneration } from "@/lib/ai/runtime";

// 测试用占位 Key：运行时拼接，不含任何真实服务商前缀
const fakeKey = (tail: string) => ["placeholder", "x".repeat(16), tail].join("-");
const KEY = fakeKey("ABCD");
// 多 profile 网关：每个 profile 有自己的 API_SERVER_KEY 与模型名
const PROFILE_KEYS: Record<string, string> = { default: KEY, research: fakeKey("RSCH"), writer: fakeKey("WRTR") };
const MODEL_OF: Record<string, string> = { default: "hermes-agent", research: "research", writer: "writer" };

type Hit = { path: string; headers: IncomingMessage["headers"]; body: Record<string, unknown> | null };
const hits: Hit[] = [];
const events: Record<string, unknown>[] = [];
let hermes: Server;
let rt: Server;
/** 多 profile 网关：URL 与 Hermes API Server 完全一致（默认 profile 在根路径，其他在 /p/<name>/） */
let gw: Server;
let dashboard: Server;
let gwBase = "";
let dashboardBase = "";
const gwHits: Hit[] = [];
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
      if (prefix === "tools") {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        const progress = (status: string) =>
          `event: hermes.tool.progress\ndata: ${JSON.stringify({ tool: "web_search", emoji: "🔍", label: "上海 天气", toolCallId: "t1", status })}\n\n`;
        res.write(progress("running"));
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "上海今天**晴**。" } }] })}\n\n`);
        res.write(progress("completed"));
        return res.end("data: [DONE]\n\n");
      }
      return sse(res, ["你好", "，我是", " Hermes"]);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => hermes.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(hermes.address() as AddressInfo).port}`;

  // ── 多 profile 网关 mock：每个 profile 有自己的 Key 与模型名，未知 profile 返回 profile_unknown ──
  gw = createServer(async (req, res) => {
    const url = req.url ?? "";
    const body = await readBody(req);
    gwHits.push({ path: url, headers: req.headers, body });
    const seg = url.split("?")[0].split("/").filter(Boolean);
    const prefixed = seg[0] === "p";
    const name = prefixed ? (seg[1] ?? "") : "default";
    const path = "/" + (prefixed ? seg.slice(2) : seg).join("/");
    const key = PROFILE_KEYS[name];
    if (!key) {
      res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: "Unknown or unconfigured profile", code: "profile_unknown" }));
      return;
    }
    if (path === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ status: "ok", profile: name }));
      return;
    }
    if (req.headers.authorization !== `Bearer ${key}`) {
      res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "invalid api key" } }));
      return;
    }
    if (path === "/v1/models") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ object: "list", data: [{ id: MODEL_OF[name] }] }));
      return;
    }
    if (path === "/v1/chat/completions") {
      sse(res, [`profile=${name}`]);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => gw.listen(0, "127.0.0.1", r));
  gwBase = `http://127.0.0.1:${(gw.address() as AddressInfo).port}`;

  // Hermes Dashboard 的公开接口：列出全部 profile（API Server 本身没有这个接口）
  dashboard = createServer((req, res) => {
    if (req.url === "/api/status") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ profiles: Object.keys(PROFILE_KEYS), parked_profiles: [], gateway_mode: "multiplex", gateway_shared_with: [] }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => dashboard.listen(0, "127.0.0.1", r));
  dashboardBase = `http://127.0.0.1:${(dashboard.address() as AddressInfo).port}`;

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
  await new Promise<void>((r) => gw.close(() => r()));
  await new Promise<void>((r) => dashboard.close(() => r()));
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
    assert.equal(chat.headers["x-hermes-session-id"], `oa:default:${convId}:${botUserId}:e1`);
    assert.equal(chat.headers["x-hermes-session-key"], `oa:default:${convId}:${botUserId}:e1`);
    assert.equal(chat.body?.model, "hermes-agent");
    const sent = chat.body?.messages as { role: string; content: string }[];
    assert.deepEqual(sent.map((m) => m.role), ["system", "user"]);
    assert.equal(sent[1].content, "你好");
    const reply = await lastBotMessage();
    assert.equal(reply.text, "你好，我是 Hermes");
    const attrs = aiReplyAttrs(JSON.parse(reply.content));
    assert.equal(attrs?.format, "markdown");
    assert.equal(attrs?.pending, undefined, "完成后不再显示输入中");
    const statuses = events.filter((e) => e.type === "ai.status").map((e) => e.status);
    assert.deepEqual(statuses, ["generating", "done"]);
    assert.ok(events.some((e) => e.type === "message.updated"));
  });

  it("库里遗留的人设 / 温度不发给 Hermes：系统消息只交代 OA 上下文，请求体不含 temperature", async () => {
    await db.aiAgent.updateMany({ where: { botUserId }, data: { systemPrompt: "你是旧人设PERSONA_MARK", temperature: 0.9 } });
    try {
      hits.length = 0;
      const msg = await say("查一下");
      await dispatchAiReplies(msg.id);
      const chat = hits.find((h) => h.path === "/ok/v1/chat/completions")!;
      assert.equal(chat.body?.temperature, undefined, "temperature 由 profile 决定，不下发");
      const sent = chat.body?.messages as { role: string; content: string }[];
      assert.ok(!JSON.stringify(sent).includes("PERSONA_MARK"), "不发送遗留的 systemPrompt");
      assert.equal(sent[0].role, "system");
      assert.match(sent[0].content, /企业 OA/);
      assert.match(sent[0].content, /Hermes 助手/);
    } finally {
      await db.aiAgent.updateMany({ where: { botUserId }, data: { systemPrompt: null, temperature: null } });
    }
  });

  it("新会话（工具栏）：新的 Hermes session；机器人回「新会话已启动」，不写系统消息、不暴露会话标识", async () => {
    const r = await clearAiContext(db, convId, botUserId, aliceId);
    assert.deepEqual(r, { ok: true });
    assert.equal(await db.message.count({ where: { conversationId: convId, type: "SYSTEM" } }), 0);
    const notice = await lastBotMessage();
    assert.equal(notice.text, "✨ 新会话已启动！");
    assert.equal(aiReplyAttrs(JSON.parse(notice.content))?.notice, true);
    hits.length = 0;
    const msg = await say("再来一次");
    await dispatchAiReplies(msg.id);
    const chat = hits.find((h) => h.path === "/ok/v1/chat/completions")!;
    assert.equal(chat.headers["x-hermes-session-id"], `oa:default:${convId}:${botUserId}:e2`);
  });

  it("Hermes 工具进度事件（hermes.tool.progress）显示为飞书同款进度行，不混进正文", async () => {
    await db.aiProvider.updateMany({ data: { baseUrl: `${base}/tools` } });
    try {
      const msg = await say("上海天气");
      await dispatchAiReplies(msg.id);
      const reply = await lastBotMessage();
      assert.equal(reply.text, "上海今天**晴**。");
      assert.deepEqual(aiReplyAttrs(JSON.parse(reply.content))?.progress, ['🔍 web_search："上海 天气"']);
    } finally {
      await db.aiProvider.updateMany({ data: { baseUrl: `${base}/ok/v1` } });
    }
  });

  it("斜杠命令：/help /new /reset /stop /model 由 OA 回复，对齐 Hermes 网关回执，不调用 Hermes", async () => {
    const before = (await db.aiConversationState.findFirstOrThrow({ where: { conversationId: convId, botUserId } })).sessionEpoch;
    hits.length = 0;
    const expect = async (input: string, re: RegExp) => {
      const msg = await say(input);
      await dispatchAiReplies(msg.id);
      const reply = await lastBotMessage();
      assert.match(reply.text, re, input);
      assert.equal(aiReplyAttrs(JSON.parse(reply.content))?.notice, true, input);
    };
    await expect("/help", /Hermes 命令[\s\S]*\/new[\s\S]*\/stop/);
    await expect("/new", /^✨ 新会话已启动！$/);
    await expect("/reset", /^✨ 会话已重置！重新开始。$/);
    await expect("/stop", /^没有可停止的活跃任务。$/);
    await expect("/model", /模型由 Hermes profile `default` 决定/);
    await expect("/retry", /需要 Hermes 消息网关/);
    assert.equal(hits.filter((h) => h.path.endsWith("/chat/completions")).length, 0);
    const after = (await db.aiConversationState.findFirstOrThrow({ where: { conversationId: convId, botUserId } })).sessionEpoch;
    assert.equal(after, before + 2);
    // 不认识的命令原样交给 Hermes（可能是 Hermes 侧的技能命令）
    const msg = await say("/my-skill 参数");
    await dispatchAiReplies(msg.id);
    const chat = hits.find((h) => h.path.endsWith("/chat/completions"))!;
    assert.equal((chat.body?.messages as { content: string }[]).at(-1)?.content, "/my-skill 参数");
    assert.equal(chat.headers["x-hermes-session-id"], `oa:default:${convId}:${botUserId}:e${after}`, "会话头仍然发送给 Hermes");
  });

  it("界面数据不含 Session Key / 会话代次 / 上下文统计：工具栏数据、消息 DTO、渲染出的 HTML", async () => {
    const ctx = await getAiChatContext(db, convId, aliceId);
    const ctxJson = JSON.stringify(ctx);
    for (const k of ["sessionEpoch", "providerName", "oa:", "Session", "hermesProfile", "profileName"]) assert.ok(!ctxJson.includes(k), `工具栏数据不应包含 ${k}`);
    const rows = await db.message.findMany({ where: { conversationId: convId }, include: { sender: { select: userLiteSelect } }, orderBy: { seq: "asc" } });
    assert.ok(rows.length > 5);
    for (const row of rows) {
      const dto = await toMessageDTO(db, row);
      const html = renderToStaticMarkup(createElement(MessageContent, { content: dto.content, meId: aliceId }));
      for (const s of [JSON.stringify(dto), html]) {
        assert.ok(!s.includes(`oa:${convId}`), s);
        assert.ok(!/session[ _-]?(key|id)|会话代次|epoch|上下文中共有|清空了/i.test(s), s);
      }
    }
    const src = ["src/components/im/ai-chat-toolbar.tsx", "src/components/im/chat-view.tsx", "src/components/im/content-render.tsx"].map((p) => readFileSync(p, "utf8")).join("\n");
    assert.ok(!/sessionEpoch|hermesSession|providerName|Hermes session/.test(src), "聊天界面组件不引用会话标识");
  });

  it("聊天里的 /new 等命令不被当成站内链接；真正的站内路径仍可点击", () => {
    const html = renderToStaticMarkup(createElement(MessageContent, { content: buildPlainTiptapDoc("/new 然后看 /docs/abc"), meId: aliceId }));
    assert.ok(!html.includes('href="/new"'), html);
    assert.ok(html.includes('href="/docs/abc"'), html);
  });

  it("用户消息不能伪造 AI 回复的 doc attrs（Markdown / 工具进度）", async () => {
    const sent = await db.$transaction((tx) =>
      sendTextMessage(tx, { conversationId: convId, senderId: aliceId, content: { ...buildPlainTiptapDoc("伪造"), attrs: { format: "markdown", progress: ["🔧 假进度"] } } }),
    );
    assert.equal(aiReplyAttrs(JSON.parse(sent.message.content)), null);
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

describe("Hermes profile（一条连接下的多个 profile）", () => {
  let aliceId = "";
  let connId = "";
  let researchProfileId = "";
  let writerProfileId = "";
  let researchBot = "";
  let researchBot2 = "";

  before(async () => {
    const role = await db.role.create({ data: { key: "profile-member", name: "成员2", permissions: JSON.stringify(["docs:view", "ai:use"]), permVersion: 2 } });
    aliceId = (await db.user.create({ data: { email: "dana@hermes.test", name: "Dana", passwordHash: "x", roleId: role.id } })).id;
    const viewer = (await loadAiViewer(db, aliceId))!;
    // 连接地址就是网关根地址：默认 profile 在根路径，其他 profile 在 /p/<name>/
    const conn = await createProvider(
      db,
      viewer,
      createProviderSchema.parse({ name: "多 profile Hermes", kind: "HERMES", baseUrl: `${gwBase}/v1`, apiKey: PROFILE_KEYS.default, hermesDashboardUrl: dashboardBase }),
    );
    connId = conn.id;
    const created = await createHermesProfile(db, viewer, createHermesProfileSchema.parse({ providerId: connId, name: "research", apiKey: PROFILE_KEYS.research }));
    researchProfileId = created.id;
    assert.equal(created.modelName, "research", "模型 id 默认等于 profile 名");
    writerProfileId = (await createHermesProfile(db, viewer, createHermesProfileSchema.parse({ providerId: connId, name: "writer", apiKey: "wrong-key-for-writer" }))).id;
    const mk = async (name: string) =>
      db.$transaction((tx) => createAgent(tx, viewer, createAgentSchema.parse({ name, avatarColor: "#9065b0", providerId: connId, hermesProfileId: researchProfileId })));
    const a1 = await mk("研究助手");
    const a2 = await mk("研究助手二号");
    researchBot = a1.botUserId;
    researchBot2 = a2.botUserId;
  });

  const directConv = async (botUserId: string) => (await db.$transaction((tx) => getOrCreateDirect(tx, aliceId, botUserId))).id;
  const say = async (conversationId: string, text: string) => {
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId, senderId: aliceId, content: buildPlainTiptapDoc(text) }));
    gwHits.length = 0;
    await dispatchAiReplies(sent.message.id);
    return db.message.findFirstOrThrow({ where: { conversationId, senderId: { not: aliceId } }, orderBy: { seq: "desc" } });
  };

  it("新建 Hermes 连接自动创建默认 profile，Key 存在 profile 上而不是连接上", async () => {
    const conn = await db.aiProvider.findUniqueOrThrow({ where: { id: connId }, include: { hermesProfiles: true } });
    assert.equal(conn.apiKeyEncrypted, null, "连接本身不保存 Key");
    const def = conn.hermesProfiles.find((p) => p.name === "default");
    assert.ok(def, "必须有默认 profile");
    assert.ok(def!.apiKeyEncrypted, "默认 profile 保存密文");
    assert.equal(def!.modelName, "hermes-agent");
    assert.equal(conn.hermesDashboardUrl, dashboardBase);
  });

  it("绑定 research 的助手：请求走 /p/research/，用该 profile 自己的 Key 与模型，会话键带 profile", async () => {
    const conv = await directConv(researchBot);
    const reply = await say(conv, "你好");
    const chat = gwHits.find((h) => h.path === "/p/research/v1/chat/completions")!;
    assert.ok(chat, `应请求 /p/research/，实际：${gwHits.map((h) => h.path).join(", ")}`);
    assert.equal(chat.headers.authorization, `Bearer ${PROFILE_KEYS.research}`);
    assert.equal(chat.body?.model, "research");
    assert.equal(chat.headers["x-hermes-session-id"], `oa:research:${conv}:${researchBot}:e1`);
    assert.equal(reply.text, "profile=research");
  });

  it("同一 profile 下的两个助手各自一条 Hermes session（记忆按助手隔离）", async () => {
    const conv1 = await directConv(researchBot);
    const conv2 = await directConv(researchBot2);
    await say(conv1, "一");
    const key1 = gwHits.find((h) => h.path === "/p/research/v1/chat/completions")!.headers["x-hermes-session-id"];
    await say(conv2, "二");
    const key2 = gwHits.find((h) => h.path === "/p/research/v1/chat/completions")!.headers["x-hermes-session-id"];
    assert.equal(key1, `oa:research:${conv1}:${researchBot}:e1`);
    assert.equal(key2, `oa:research:${conv2}:${researchBot2}:e1`);
    assert.notEqual(key1, key2);
  });

  it("profile 的 Key 不对：Hermes 返回 401，回复里提示检查该 profile 的 API_SERVER_KEY", async () => {
    const viewer = (await loadAiViewer(db, aliceId))!;
    const a = await db.$transaction((tx) => createAgent(tx, viewer, createAgentSchema.parse({ name: "写手助手", avatarColor: "#b09065", providerId: connId, hermesProfileId: writerProfileId })));
    const conv = await directConv(a.botUserId);
    const reply = await say(conv, "你好");
    assert.match(reply.text, /401/);
    assert.match(reply.text, /API_SERVER_KEY/);
    assert.ok(!reply.text.includes("wrong-key-for-writer"), "回复里不能出现 Key");
  });

  it("测试 profile：明确区分「需要该 profile 的 Key」与「profile 不存在」", async () => {
    const viewer = (await loadAiViewer(db, aliceId))!;
    const ok = await testHermesProfile(db, viewer, { id: researchProfileId, name: "research", providerId: connId });
    assert.equal(ok.ok, true, ok.message);
    assert.equal(ok.modelName, "research");
    assert.equal(ok.needsKey, false);
    assert.equal(ok.profileName, "research");

    const wrongKey = await testHermesProfile(db, viewer, { providerId: connId, name: "research", apiKey: PROFILE_KEYS.default });
    assert.equal(wrongKey.ok, false);
    assert.equal(wrongKey.needsKey, true, wrongKey.message);
    assert.match(wrongKey.message, /需要自己的 API_SERVER_KEY/);

    const unknown = await testHermesProfile(db, viewer, { providerId: connId, name: "nope" });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.unknownProfile, true, unknown.message);
    assert.match(unknown.message, /没有服务 profile「nope」/);
  });

  it("发现 profile：从 Dashboard 的 /api/status 拿到全部 profile，并标出每个 profile 的连通状态", async () => {
    const viewer = (await loadAiViewer(db, aliceId))!;
    const d = await discoverHermesProfiles(db, viewer, { providerId: connId });
    assert.equal(d.ok, true, d.message);
    assert.equal(d.source, "dashboard");
    assert.equal(d.gatewayMode, "multiplex");
    assert.equal(d.dashboardUrl, dashboardBase);
    assert.deepEqual(d.profiles.map((p) => p.name), ["default", "research", "writer"]);
    const byName = Object.fromEntries(d.profiles.map((p) => [p.name, p]));
    assert.equal(byName.default.status, "ok");
    assert.equal(byName.default.modelName, "hermes-agent");
    assert.equal(byName.default.known, true);
    assert.equal(byName.research.status, "ok");
    assert.equal(byName.research.modelName, "research");
    // writer 在 OA 里的 Key 是错的 → 需要正确的 Key
    assert.equal(byName.writer.status, "key_required");
    assert.equal(byName.writer.known, true);
  });

  it("Dashboard 不可用时退回手动填写，不报致命错误", async () => {
    const viewer = (await loadAiViewer(db, aliceId))!;
    const d = await discoverHermesProfiles(db, viewer, { baseUrl: gwBase, dashboardUrl: `${gwBase}/nothing` });
    assert.equal(d.ok, true);
    assert.equal(d.source, "manual");
    assert.deepEqual(d.profiles.map((p) => p.name), ["default"], "至少给出默认 profile 供手动确认");
  });

  it("队列数据：Hermes 助手的工具栏不提供模型切换；切换模型被拒绝", async () => {
    const conv = await directConv(researchBot);
    const ctx = await getAiChatContext(db, conv, aliceId);
    assert.equal(ctx.length, 1);
    assert.equal(ctx[0].kind, "hermes");
    assert.equal(ctx[0].canSwitchModel, false);
    assert.deepEqual(ctx[0].models, []);
    assert.equal(ctx[0].currentModel, "research");
    await assert.rejects(() => setAiConversationModel(db, conv, researchBot, aliceId, "writer"), /由 profile 决定/);
  });

  it("模型由 profile 决定：effectiveModel 忽略会话覆盖", () => {
    const agent = { modelOverride: "writer", hermesProfile: { modelName: "research" } } as never;
    const provider = { kind: "HERMES", defaultModel: null, models: "[]" } as never;
    assert.equal(effectiveModel(agent, provider, "writer"), "research");
  });

  it("未绑定 profile 的老式 Hermes Agent：运行时按迁移口径自动补绑默认 profile 再回复（db:push 升级的库）", async () => {
    await db.aiAgent.update({ where: { botUserId: researchBot2 }, data: { hermesProfileId: null } });
    const conv = await directConv(researchBot2);
    const reply = await say(conv, "你好");
    const chat = gwHits.find((h) => h.path === "/v1/chat/completions")!;
    assert.ok(chat, `补绑到默认 profile 后走根路径，实际：${gwHits.map((h) => h.path).join(", ")}`);
    assert.equal(chat.headers.authorization, `Bearer ${PROFILE_KEYS.default}`);
    assert.equal(reply.text, "profile=default");
    const rebound = await db.aiAgent.findUniqueOrThrow({ where: { botUserId: researchBot2 } });
    const def = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: connId, name: "default" } });
    assert.equal(rebound.hermesProfileId, def.id, "回写绑定，下次不再触发补建");
    await db.aiAgent.update({ where: { botUserId: researchBot2 }, data: { hermesProfileId: researchProfileId } });
  });

  it("共享 Agent 只能使用系统级连接；profile 必须属于所选连接", async () => {
    const viewer = (await loadAiViewer(db, aliceId))!;
    const adminRole = await db.role.create({ data: { key: "ai-admin", name: "AI 管理员", permissions: JSON.stringify(["admin"]), permVersion: 2 } });
    const adminViewer = (await loadAiViewer(db, (await db.user.create({ data: { email: "admin@hermes.test", name: "Admin", passwordHash: "x", roleId: adminRole.id } })).id))!;
    await assert.rejects(
      () => db.$transaction((tx) => createAgent(tx, adminViewer, createAgentSchema.parse({ name: "x", avatarColor: "#9065b0", providerId: connId, visibility: "ALL" }))),
      /系统级/,
    );
    await assert.rejects(
      () => db.$transaction((tx) => createAgent(tx, viewer, createAgentSchema.parse({ name: "x", avatarColor: "#9065b0", providerId: connId, hermesProfileId: "not-a-profile" }))),
      /profile/,
    );
  });
});

describe("ensureHermesProfiles（db:push 升级的库：补建 profile 并补绑旧数据）", () => {
  it("没有 profile 的 Hermes 连接按迁移口径补建；旧 Key 搬到 profile；未绑定的 Agent / MCP 凭据补绑；幂等且补完后照常回复", async () => {
    const role = await db.role.create({ data: { key: "legacy-member", name: "旧成员", permissions: JSON.stringify(["docs:view", "ai:use"]), permVersion: 2 } });
    const owner = await db.user.create({ data: { email: "frank@hermes.test", name: "Frank", passwordHash: "x", roleId: role.id } });
    // 直接建行，绕过 createProvider 的自动建 profile：模拟 `prisma db push` 升级后没有跑数据迁移的旧库
    const legacy = await db.aiProvider.create({
      data: { name: "旧 Hermes", kind: "HERMES", baseUrl: `${gwBase}/v1`, scope: "PERSONAL", apiKeyEncrypted: encryptApiKey(PROFILE_KEYS.default), models: "[]", defaultModel: "hermes-agent", allowPrivateNetwork: true, createdById: owner.id },
    });
    const legacy2 = await db.aiProvider.create({
      data: { name: "旧 Hermes 研究", kind: "HERMES", baseUrl: `${gwBase}/v1`, scope: "PERSONAL", apiKeyEncrypted: encryptApiKey(PROFILE_KEYS.research), models: '["research"]', defaultModel: "research", allowPrivateNetwork: true, createdById: owner.id },
    });
    const bot = await db.user.create({ data: { email: "bot-legacy@ai.bot.invalid", name: "旧助手", passwordHash: "x", isBot: true, roleId: role.id } });
    const agent = await db.aiAgent.create({ data: { botUserId: bot.id, providerId: legacy.id, systemPrompt: "旧人设", temperature: 0.5, createdById: owner.id } });
    const cred = await db.aiMcpCredential.create({ data: { providerId: legacy.id, tokenHash: hashInboundToken(`oamcp_${"L".repeat(43)}`), tokenHint: "LLLL" } });

    const first = await ensureHermesProfiles(db);
    assert.ok(first >= 5, `profile×2 + 连接置空×2 + Agent/凭据补绑，实际 ${first}`);
    assert.equal(await ensureHermesProfiles(db), 0, "幂等：无缺口时不再写入");

    const p1 = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: legacy.id } });
    assert.equal(p1.name, "default");
    assert.equal(p1.baseUrlOverride, null);
    assert.equal(decryptApiKey(p1.apiKeyEncrypted), PROFILE_KEYS.default);
    const p2 = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: legacy2.id } });
    assert.equal(p2.name, "research", "非默认模型推断 profile 名");
    assert.equal(p2.baseUrlOverride, `${gwBase}/v1`, "旧地址写入 override，请求逐字节一致");
    assert.equal(decryptApiKey(p2.apiKeyEncrypted), PROFILE_KEYS.research);
    assert.equal((await db.aiProvider.findUniqueOrThrow({ where: { id: legacy.id } })).apiKeyEncrypted, null, "连接级不再保存 Key");
    assert.equal((await db.aiProvider.findUniqueOrThrow({ where: { id: legacy2.id } })).apiKeyEncrypted, null);
    assert.equal((await db.aiAgent.findUniqueOrThrow({ where: { id: agent.id } })).hermesProfileId, p1.id);
    assert.equal((await db.aiMcpCredential.findUniqueOrThrow({ where: { id: cred.id } })).profileId, p1.id);

    // 补建后老助手照常回复：走默认 profile 的根路径与它自己的 Key
    const convId = (await db.$transaction((tx) => getOrCreateDirect(tx, owner.id, bot.id))).id;
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: convId, senderId: owner.id, content: buildPlainTiptapDoc("hi") }));
    gwHits.length = 0;
    await dispatchAiReplies(sent.message.id);
    const chat = gwHits.find((h) => h.path === "/v1/chat/completions")!;
    assert.ok(chat, `应请求根路径，实际：${gwHits.map((h) => h.path).join(", ")}`);
    assert.equal(chat.headers.authorization, `Bearer ${PROFILE_KEYS.default}`);
  });
});
