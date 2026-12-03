/* eslint-disable @typescript-eslint/no-explicit-any -- 断言上游 / MCP 的任意 JSON 响应体 */
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import { createAgent, createAgentSchema, createProvider, createProviderSchema, loadAiSettings, testProvider } from "@/lib/ai/admin";
import { AiServiceError, listAiModels, streamChatCompletion, testAiConnection, toAnthropicMessages, toGeminiContents, toGeminiSchema, type AiChatMessage, type AiToolSpec } from "@/lib/ai/client";
import { loadAiViewer } from "@/lib/ai/visibility";
import { STOPPED_SUFFIX, dispatchAiReplies, stopAiGeneration } from "@/lib/ai/runtime";
import { aiReplyAttrs } from "@/lib/ai/shared";

const fakeKey = (tail: string) => ["placeholder", "x".repeat(16), tail].join("-");
const A_KEY = fakeKey("ANTH");
const G_KEY = fakeKey("GEMI");

type Hit = { method: string; path: string; headers: IncomingMessage["headers"]; body: Record<string, any> | null };
const hits: Hit[] = [];
let server: Server;
let base = "";
let slowAborted = false;

async function readBody(req: IncomingMessage) {
  let raw = "";
  for await (const c of req) raw += c;
  return raw ? (JSON.parse(raw) as Record<string, any>) : null;
}

const sseOpen = (res: ServerResponse) => res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache" });
const anthropicEvent = (res: ServerResponse, data: Record<string, unknown>) => res.write(`event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`);
const geminiChunk = (res: ServerResponse, data: Record<string, unknown>) => res.write(`data: ${JSON.stringify(data)}\n\n`);

function anthropicText(res: ServerResponse, chunks: string[], stop = "end_turn") {
  sseOpen(res);
  anthropicEvent(res, { type: "message_start", message: { id: "msg_1", role: "assistant", content: [] } });
  anthropicEvent(res, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  anthropicEvent(res, { type: "ping" });
  for (const t of chunks) anthropicEvent(res, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: t } });
  anthropicEvent(res, { type: "content_block_stop", index: 0 });
  anthropicEvent(res, { type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 5 } });
  anthropicEvent(res, { type: "message_stop" });
  res.end();
}

function anthropicToolUse(res: ServerResponse) {
  sseOpen(res);
  anthropicEvent(res, { type: "message_start", message: { id: "msg_2", role: "assistant", content: [] } });
  anthropicEvent(res, { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
  anthropicEvent(res, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "我查一下。" } });
  anthropicEvent(res, { type: "content_block_stop", index: 0 });
  anthropicEvent(res, { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_01", name: "query_accessible_crm", input: {} } });
  anthropicEvent(res, { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "" } });
  anthropicEvent(res, { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"entity": "cus' } });
  anthropicEvent(res, { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: 'tomers"}' } });
  anthropicEvent(res, { type: "content_block_stop", index: 1 });
  anthropicEvent(res, { type: "message_delta", delta: { stop_reason: "tool_use" } });
  anthropicEvent(res, { type: "message_stop" });
  res.end();
}

function slow(res: ServerResponse, write: (i: number) => void) {
  sseOpen(res);
  let i = 0;
  const timer = setInterval(() => {
    if (res.destroyed) return;
    write(i++);
    if (i >= 100) {
      clearInterval(timer);
      res.end();
    }
  }, 50);
  res.on("close", () => {
    clearInterval(timer);
    if (i < 100) slowAborted = true;
  });
}

const hasToolResult = (body: Record<string, any>) => (body.messages as { content: { type: string }[] }[]).some((m) => m.content.some((b) => b.type === "tool_result"));
const hasFunctionResponse = (body: Record<string, any>) => (body.contents as { parts: Record<string, unknown>[] }[]).some((c) => c.parts.some((p) => p.functionResponse));

before(async () => {
  server = createServer(async (req, res) => {
    const url = req.url ?? "";
    const body = await readBody(req);
    hits.push({ method: req.method ?? "", path: url, headers: req.headers, body });
    const [, prefix, ...rest] = url.split("/");
    const path = "/" + rest.join("/");

    if (prefix.startsWith("a-")) {
      if (req.headers["x-api-key"] !== A_KEY || req.headers["anthropic-version"] !== "2023-06-01") {
        return res.writeHead(401, { "Content-Type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: "invalid x-api-key" } }));
      }
      if (path === "/v1/models") {
        return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-sonnet-4-5", type: "model" }, { id: "claude-haiku-4-5", type: "model" }], has_more: false }));
      }
      if (path === "/v1/messages") {
        if (prefix === "a-overload") return res.writeHead(529, { "Content-Type": "application/json" }).end(JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "Overloaded" } }));
        if (prefix === "a-json") {
          return res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify({ content: [{ type: "text", text: "JSON 回复" }, { type: "tool_use", id: "toolu_9", name: "get_my_workbench_summary", input: {} }], stop_reason: "tool_use" }),
          );
        }
        if (prefix === "a-err") {
          sseOpen(res);
          anthropicEvent(res, { type: "message_start", message: { id: "m", content: [] } });
          anthropicEvent(res, { type: "error", error: { type: "overloaded_error", message: "Overloaded" } });
          return res.end();
        }
        if (prefix === "a-slow") return slow(res, (i) => anthropicEvent(res, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: `片段${i} ` } }));
        if (body?.tools && !hasToolResult(body)) return anthropicToolUse(res);
        return anthropicText(res, ["你负责的客户", "是**甲公司**。"]);
      }
    }

    if (prefix.startsWith("g-")) {
      if (req.headers["x-goog-api-key"] !== G_KEY) {
        return res.writeHead(400, { "Content-Type": "application/json" }).end(
          JSON.stringify({ error: { code: 400, message: "API key not valid. Please pass a valid API key.", status: "INVALID_ARGUMENT", details: [{ reason: "API_KEY_INVALID" }] } }),
        );
      }
      if (path.startsWith("/v1beta/models?")) {
        return res.writeHead(200, { "Content-Type": "application/json" }).end(
          JSON.stringify({
            models: [
              { name: "models/gemini-2.5-flash", supportedGenerationMethods: ["generateContent", "countTokens"] },
              { name: "models/gemini-2.5-pro", supportedGenerationMethods: ["generateContent"] },
              { name: "models/text-embedding-004", supportedGenerationMethods: ["embedContent"] },
            ],
          }),
        );
      }
      const m = path.match(/^\/v1beta\/models\/([^:]+):(streamGenerateContent|generateContent)(\?.*)?$/);
      if (m) {
        if (m[1] === "missing-model") return res.writeHead(404, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { code: 404, message: "models/missing-model is not found" } }));
        if (prefix === "g-json") {
          return res.writeHead(200, { "Content-Type": "application/json" }).end(
            JSON.stringify([{ candidates: [{ content: { parts: [{ text: "数组" }] } }] }, { candidates: [{ content: { parts: [{ text: "回复" }] }, finishReason: "STOP" }] }]),
          );
        }
        if (prefix === "g-blocked") {
          sseOpen(res);
          geminiChunk(res, { promptFeedback: { blockReason: "SAFETY" } });
          return res.end();
        }
        if (prefix === "g-slow") return slow(res, (i) => geminiChunk(res, { candidates: [{ content: { role: "model", parts: [{ text: `片段${i} ` }] } }] }));
        sseOpen(res);
        if (body?.tools && !hasFunctionResponse(body)) {
          geminiChunk(res, {
            candidates: [
              {
                content: { role: "model", parts: [{ text: "思考中", thought: true }, { functionCall: { name: "query_accessible_crm", args: { entity: "customers" } }, thoughtSignature: "sig-abc" }] },
                finishReason: "STOP",
              },
            ],
          });
          return res.end();
        }
        geminiChunk(res, { candidates: [{ content: { role: "model", parts: [{ text: "你负责的客户" }] } }] });
        geminiChunk(res, { candidates: [{ content: { role: "model", parts: [{ text: "是**甲公司**。" }] }, finishReason: "STOP" }] });
        return res.end();
      }
    }
    res.writeHead(404).end("not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => server.close(() => r()));
});

const anthropic = (prefix: string, apiKey: string | null = A_KEY) => ({ kind: "ANTHROPIC", baseUrl: `${base}/${prefix}`, apiKey, allowPrivateNetwork: true });
const gemini = (prefix: string, apiKey: string | null = G_KEY) => ({ kind: "GEMINI", baseUrl: `${base}/${prefix}`, apiKey, allowPrivateNetwork: true });
const crmTool: AiToolSpec = {
  type: "function",
  function: {
    name: "query_accessible_crm",
    description: "查询可见客户",
    parameters: { type: "object", properties: { entity: { type: "string", enum: ["customers"] }, limit: { type: "integer", minimum: 1 } }, required: ["entity"], additionalProperties: false },
  },
};
const lastHit = () => hits.at(-1)!;

describe("Anthropic Messages 适配", () => {
  it("测试连接 / 模型列表：x-api-key + anthropic-version，不发 Bearer；地址末尾 /v1 被规范化", async () => {
    hits.length = 0;
    const r = await testAiConnection({ ...anthropic("a-ok"), baseUrl: `${base}/a-ok/v1/` });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(r.models, ["claude-sonnet-4-5", "claude-haiku-4-5"]);
    assert.match(r.message, /Anthropic可用/);
    assert.equal(hits[0].path, "/a-ok/v1/models");
    assert.equal(hits[0].headers["x-api-key"], A_KEY);
    assert.equal(hits[0].headers["anthropic-version"], "2023-06-01");
    assert.equal(hits[0].headers.authorization, undefined);
  });

  it("Key 错误：中文提示，不回显 Key", async () => {
    const r = await testAiConnection(anthropic("a-ok", "wrong-key"));
    assert.equal(r.ok, false);
    assert.match(r.message, /Anthropic拒绝了请求（401）：API Key 无效/);
    assert.ok(!r.message.includes("wrong-key"));
  });

  it("流式：text_delta 逐段回调；system 单独传，max_tokens 必填，温度限制在 0–1", async () => {
    const deltas: string[] = [];
    const res = await streamChatCompletion(anthropic("a-ok"), {
      model: "claude-sonnet-4-5",
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "我的客户" },
      ],
      temperature: 1.6,
      onDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(deltas, ["你负责的客户", "是**甲公司**。"]);
    assert.equal(res.content, "你负责的客户是**甲公司**。");
    assert.equal(res.finishReason, "stop");
    assert.equal(res.streamed, true);
    const body = lastHit().body!;
    assert.equal(lastHit().path, "/a-ok/v1/messages");
    assert.equal(body.system, "你是助手");
    assert.equal(body.max_tokens, 4096);
    assert.equal(body.stream, true);
    assert.equal(body.temperature, 1);
    assert.deepEqual(body.messages, [{ role: "user", content: [{ type: "text", text: "我的客户" }] }]);
  });

  it("工具调用：tool_use + input_json_delta 拼接为参数，stop_reason tool_use → tool_calls；工具定义转为 input_schema", async () => {
    const res = await streamChatCompletion(anthropic("a-ok"), { model: "claude-sonnet-4-5", messages: [{ role: "user", content: "查客户" }], tools: [crmTool] });
    assert.equal(res.finishReason, "tool_calls");
    assert.equal(res.content, "我查一下。");
    assert.deepEqual(res.toolCalls, [{ id: "toolu_01", type: "function", function: { name: "query_accessible_crm", arguments: '{"entity": "customers"}' } }]);
    assert.deepEqual(lastHit().body!.tools, [{ name: "query_accessible_crm", description: "查询可见客户", input_schema: crmTool.function.parameters }]);
  });

  it("消息转换：工具结果放进 user 的 tool_result，相邻同角色合并，开头的机器人消息丢弃", () => {
    const msgs: AiChatMessage[] = [
      { role: "system", content: "S" },
      { role: "assistant", content: "旧的回复" },
      { role: "user", content: "问" },
      { role: "assistant", content: "我查一下", tool_calls: [{ id: "t1", type: "function", function: { name: "query_accessible_crm", arguments: '{"entity":"customers"}' } }] },
      { role: "tool", tool_call_id: "t1", content: '{"count":1}' },
      { role: "user", content: "继续" },
    ];
    const { system, messages } = toAnthropicMessages(msgs);
    assert.equal(system, "S");
    assert.deepEqual(messages, [
      { role: "user", content: [{ type: "text", text: "问" }] },
      { role: "assistant", content: [{ type: "text", text: "我查一下" }, { type: "tool_use", id: "t1", name: "query_accessible_crm", input: { entity: "customers" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: '{"count":1}' }, { type: "text", text: "继续" }] },
    ]);
  });

  it("错误：流中的 error 事件、529 过载；不支持流式时回退 JSON", async () => {
    await assert.rejects(streamChatCompletion(anthropic("a-err"), { model: "m", messages: [{ role: "user", content: "x" }] }), (e: unknown) => e instanceof AiServiceError && /Anthropic 返回错误：Overloaded/.test(e.message));
    await assert.rejects(streamChatCompletion(anthropic("a-overload"), { model: "m", messages: [{ role: "user", content: "x" }] }), /Anthropic暂时过载（529）/);
    const json = await streamChatCompletion(anthropic("a-json"), { model: "m", messages: [{ role: "user", content: "x" }] });
    assert.equal(json.streamed, false);
    assert.equal(json.content, "JSON 回复");
    assert.equal(json.finishReason, "tool_calls");
    assert.equal(json.toolCalls[0].function.name, "get_my_workbench_summary");
  });
});

describe("Google Gemini 适配", () => {
  it("测试连接 / 模型列表：x-goog-api-key，只保留可对话的模型并去掉 models/ 前缀；地址末尾 /v1beta 被规范化", async () => {
    hits.length = 0;
    const r = await testAiConnection({ ...gemini("g-ok"), baseUrl: `${base}/g-ok/v1beta` });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(r.models, ["gemini-2.5-flash", "gemini-2.5-pro"]);
    assert.equal(hits[0].path, "/g-ok/v1beta/models?pageSize=1000");
    assert.equal(hits[0].headers["x-goog-api-key"], G_KEY);
    assert.equal(hits[0].headers.authorization, undefined);
    assert.ok(!hits[0].path.includes(G_KEY), "Key 不放在 URL 里");
  });

  it("Key 无效（400 API_KEY_INVALID）提示 Key 问题；模型不存在 404 提示模型名", async () => {
    const r = await testAiConnection(gemini("g-ok", "bad"));
    assert.equal(r.ok, false);
    assert.match(r.message, /Gemini拒绝了请求（400）：API Key 无效/);
    await assert.rejects(streamChatCompletion(gemini("g-ok"), { model: "missing-model", messages: [{ role: "user", content: "x" }] }), /模型名称不存在/);
  });

  it("流式：streamGenerateContent?alt=sse 逐段回调；systemInstruction / generationConfig", async () => {
    const deltas: string[] = [];
    const res = await streamChatCompletion(gemini("g-ok"), {
      model: "models/gemini-2.5-flash",
      messages: [
        { role: "system", content: "你是助手" },
        { role: "user", content: "我的客户" },
      ],
      temperature: 0.3,
      onDelta: (d) => deltas.push(d),
    });
    assert.deepEqual(deltas, ["你负责的客户", "是**甲公司**。"]);
    assert.equal(res.finishReason, "stop");
    assert.equal(lastHit().path, "/g-ok/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse");
    const body = lastHit().body!;
    assert.deepEqual(body.systemInstruction, { parts: [{ text: "你是助手" }] });
    assert.deepEqual(body.generationConfig, { temperature: 0.3 });
    assert.deepEqual(body.contents, [{ role: "user", parts: [{ text: "我的客户" }] }]);
  });

  it("工具调用：functionCall 解析为 tool_calls（保留 thoughtSignature，忽略 thought 文本）；参数 Schema 转为 Gemini 格式", async () => {
    const res = await streamChatCompletion(gemini("g-ok"), { model: "gemini-2.5-flash", messages: [{ role: "user", content: "查客户" }], tools: [crmTool] });
    assert.equal(res.finishReason, "tool_calls");
    assert.equal(res.content, "");
    assert.equal(res.toolCalls.length, 1);
    assert.equal(res.toolCalls[0].function.name, "query_accessible_crm");
    assert.deepEqual(JSON.parse(res.toolCalls[0].function.arguments), { entity: "customers" });
    assert.equal(res.toolCalls[0].thoughtSignature, "sig-abc");
    const decl = lastHit().body!.tools[0].functionDeclarations[0];
    assert.deepEqual(decl.parameters, { type: "OBJECT", properties: { entity: { type: "STRING", enum: ["customers"] }, limit: { type: "INTEGER", minimum: 1 } }, required: ["entity"] });
    assert.deepEqual(toGeminiSchema({ type: "object", properties: { fields: { type: "object", additionalProperties: { type: "string" } } } }).properties, {
      fields: { type: "STRING", description: "以 JSON 对象字符串填写" },
    });
  });

  it("消息转换：assistant → model，工具结果是带函数名的 functionResponse，thoughtSignature 原样带回；本地生成的调用 id 不发给 Gemini", () => {
    const { contents } = toGeminiContents([
      { role: "user", content: "查客户" },
      { role: "assistant", content: null, tool_calls: [{ id: "oa_call_0", type: "function", function: { name: "query_accessible_crm", arguments: '{"entity":"customers"}' }, thoughtSignature: "sig-abc" }] },
      { role: "tool", tool_call_id: "oa_call_0", content: '{"count":1}' },
      { role: "assistant", content: null, tool_calls: [{ id: "fc-7", type: "function", function: { name: "read_accessible_doc", arguments: "{}" } }] },
      { role: "tool", tool_call_id: "fc-7", content: "纯文本" },
    ]);
    assert.deepEqual(contents, [
      { role: "user", parts: [{ text: "查客户" }] },
      { role: "model", parts: [{ functionCall: { name: "query_accessible_crm", args: { entity: "customers" } }, thoughtSignature: "sig-abc" }] },
      { role: "user", parts: [{ functionResponse: { name: "query_accessible_crm", response: { count: 1 } } }] },
      { role: "model", parts: [{ functionCall: { id: "fc-7", name: "read_accessible_doc", args: {} } }] },
      { role: "user", parts: [{ functionResponse: { id: "fc-7", name: "read_accessible_doc", response: { result: "纯文本" } } }] },
    ]);
  });

  it("错误与回退：被安全策略拦截；JSON 数组回退", async () => {
    await assert.rejects(streamChatCompletion(gemini("g-blocked"), { model: "gemini-2.5-flash", messages: [{ role: "user", content: "x" }] }), /Gemini 拒绝了该请求（SAFETY）/);
    const json = await streamChatCompletion(gemini("g-json"), { model: "gemini-2.5-flash", messages: [{ role: "user", content: "x" }] });
    assert.equal(json.streamed, false);
    assert.equal(json.content, "数组回复");
    assert.equal(json.finishReason, "stop");
  });

  it("模型列表直接拉取", async () => {
    assert.deepEqual(await listAiModels(gemini("g-ok")), ["gemini-2.5-flash", "gemini-2.5-pro"]);
  });
});

describe("运行时：Anthropic / Gemini Agent 在 IM 中调用内置工具", () => {
  const ids: Record<string, string> = {};
  let rt: Server;

  before(async () => {
    rt = createServer((_req, res) => res.writeHead(200).end("{}"));
    await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
    process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;
    const adminRole = await db.role.create({ data: { key: "admin", name: "admin", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
    const sales = await db.role.create({ data: { key: "sales", name: "sales", permissions: JSON.stringify(["crm:view", "ai:use"]), permVersion: 2, dataScopes: JSON.stringify({ crm: "SELF" }) } });
    ids.admin = (await db.user.create({ data: { email: "admin@ag.test", name: "管理员", passwordHash: "x", roleId: adminRole.id } })).id;
    ids.alice = (await db.user.create({ data: { email: "alice@ag.test", name: "Alice", passwordHash: "x", roleId: sales.id } })).id;
    ids.bob = (await db.user.create({ data: { email: "bob@ag.test", name: "Bob", passwordHash: "x", roleId: sales.id } })).id;
    await db.customer.create({ data: { code: "C-1", name: "甲公司", ownerId: ids.alice } });
    await db.customer.create({ data: { code: "C-2", name: "乙公司", ownerId: ids.bob } });
    const admin = (await loadAiViewer(db, ids.admin))!;
    for (const [kind, prefix, key, model] of [
      ["ANTHROPIC", "a-ok", A_KEY, "claude-sonnet-4-5"],
      ["GEMINI", "g-ok", G_KEY, "gemini-2.5-flash"],
    ] as const) {
      const p = await createProvider(db, admin, createProviderSchema.parse({ name: kind, kind, scope: "SYSTEM", baseUrl: `${base}/${prefix}`, apiKey: key, models: [model], allowPrivateNetwork: true }));
      ids[`p_${kind}`] = p.id;
      const a = await db.$transaction((tx) =>
        createAgent(tx, admin, createAgentSchema.parse({ name: `${kind} 助手`, avatarColor: "#337ea9", providerId: p.id, visibility: "ALL", enabledTools: ["query_accessible_crm"] })),
      );
      ids[`bot_${kind}`] = a.botUserId;
    }
  });

  after(async () => {
    await new Promise<void>((r) => rt.close(() => r()));
  });

  async function ask(kind: string, userKey: string, text: string) {
    const bot = ids[`bot_${kind}`];
    const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], bot));
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: ids[userKey], content: buildPlainTiptapDoc(text) }));
    return { conv, bot, sent: sent.message };
  }
  const lastReply = (convId: string, bot: string) => db.message.findFirstOrThrow({ where: { conversationId: convId, senderId: bot }, orderBy: { seq: "desc" } });

  it("API Key 加密保存，设置页只显示掩码；已保存的 Key 用于测试连接", async () => {
    for (const [kind, key] of [
      ["ANTHROPIC", A_KEY],
      ["GEMINI", G_KEY],
    ] as const) {
      const row = await db.aiProvider.findUniqueOrThrow({ where: { id: ids[`p_${kind}`] } });
      assert.ok(row.apiKeyEncrypted && !row.apiKeyEncrypted.includes(key));
      const admin = (await loadAiViewer(db, ids.admin))!;
      const settings = JSON.stringify(await loadAiSettings(db, admin));
      assert.ok(!settings.includes(key));
      assert.ok(settings.includes(`••••${key.slice(-4)}`));
      const r = await testProvider(db, admin, { id: row.id, kind, baseUrl: row.baseUrl });
      assert.equal(r.ok, true, r.message);
    }
  });

  for (const kind of ["ANTHROPIC", "GEMINI"] as const) {
    it(`${kind}：模型调用工具 → OA 以提问人身份执行 → 结果回传模型 → 流式最终回复`, async () => {
      hits.length = 0;
      const { conv, bot, sent } = await ask(kind, "alice", "我负责哪些客户？");
      await dispatchAiReplies(sent.id);
      const reply = await lastReply(conv.id, bot);
      assert.equal(reply.text, "你负责的客户是**甲公司**。");
      assert.deepEqual(aiReplyAttrs(JSON.parse(reply.content))?.progress, ["👥 查询可见客户 / 商机"]);
      const calls = hits.filter((h) => h.method === "POST");
      assert.equal(calls.length, 2);
      if (kind === "ANTHROPIC") {
        const second = calls[1].body!;
        const toolResult = second.messages.flatMap((m: { content: Record<string, any>[] }) => m.content).find((b: Record<string, any>) => b.type === "tool_result");
        assert.equal(toolResult.tool_use_id, "toolu_01");
        const out = JSON.parse(toolResult.content);
        assert.deepEqual(out.items.map((c: { name: string }) => c.name), ["甲公司"], "只返回提问人数据范围内的客户");
        assert.match(second.system, /Alice/);
      } else {
        const second = calls[1].body!;
        const parts = second.contents.flatMap((c: { parts: Record<string, any>[] }) => c.parts);
        const fc = parts.find((p: Record<string, any>) => p.functionCall);
        assert.equal(fc.thoughtSignature, "sig-abc");
        assert.equal(fc.functionCall.id, undefined);
        const fr = parts.find((p: Record<string, any>) => p.functionResponse).functionResponse;
        assert.equal(fr.name, "query_accessible_crm");
        assert.deepEqual(fr.response.items.map((c: { name: string }) => c.name), ["甲公司"]);
      }
    });
  }

  for (const [kind, prefix] of [
    ["ANTHROPIC", "a-slow"],
    ["GEMINI", "g-slow"],
  ] as const) {
    it(`${kind}：停止生成中断上游流，保留已生成内容`, async () => {
      await db.aiProvider.update({ where: { id: ids[`p_${kind}`] }, data: { baseUrl: `${base}/${prefix}` } });
      try {
        slowAborted = false;
        const { conv, bot, sent } = await ask(kind, "alice", "讲个长故事");
        const running = dispatchAiReplies(sent.id);
        for (let i = 0; i < 100; i++) {
          const m = await db.message.findFirst({ where: { conversationId: conv.id, senderId: bot, seq: { gt: sent.seq } } });
          if (m?.text.includes("片段1")) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        assert.equal(await stopAiGeneration(db, conv.id, ids.alice), 1);
        await running;
        const final = await lastReply(conv.id, bot);
        assert.ok(final.text.startsWith("片段0"), final.text);
        assert.ok(final.text.endsWith(STOPPED_SUFFIX), final.text);
        await new Promise((r) => setTimeout(r, 100));
        assert.equal(slowAborted, true);
      } finally {
        const p = kind === "ANTHROPIC" ? "a-ok" : "g-ok";
        await db.aiProvider.update({ where: { id: ids[`p_${kind}`] }, data: { baseUrl: `${base}/${p}` } });
      }
    });
  }

  it("模型服务出错时回复显示中文原因", async () => {
    await db.aiProvider.update({ where: { id: ids.p_ANTHROPIC }, data: { baseUrl: `${base}/a-overload` } });
    try {
      const { conv, bot, sent } = await ask("ANTHROPIC", "bob", "你好");
      await dispatchAiReplies(sent.id);
      assert.match((await lastReply(conv.id, bot)).text, /Anthropic暂时过载（529）/);
    } finally {
      await db.aiProvider.update({ where: { id: ids.p_ANTHROPIC }, data: { baseUrl: `${base}/a-ok` } });
    }
  });
});
