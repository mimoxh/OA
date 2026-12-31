// 工单 106：输出上限与温度按模型适配、每次调用各记一行用量。假的模型服务走真实请求，断言实际请求体
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { AiServiceError, streamChatCompletion, type AiEndpointConfig } from "@/lib/ai/client";
import { maxTokensProblem, modelLimits } from "@/lib/ai/model-limits";
import { db } from "@/lib/db";
import { parseDefinition } from "@/lib/workflow/core/schema";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { generateWorkflowDraft, GENERATE_EXAMPLE } from "@/lib/workflow/server/generate";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { cancelWorkflowRun, runWorkflowTick } from "@/lib/workflow/server/runner";
import { waitUntil } from "../wait";
import { ai, def, end, raw, start, str } from "./core/helpers";

const NOW = new Date("2027-01-04T02:00:00Z");
const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "ai:use"];
const CLAUDE_5 = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"];
const SECRET_PROMPT = "机密提示词";
const SECRET_REPLY = "机密回答";

type Body = Record<string, unknown> & { model?: string; max_tokens?: number; temperature?: number; generationConfig?: Record<string, unknown> };
type Reply = { text?: string; stop?: string; usage?: [input: number, output: number] } | { status: number } | "hang" | "cut" | "eof";
let server: Server;
let baseUrl = "";
let calls: Body[] = [];
/** 依次返回；用完后一直返回最后一条 */
let replies: Reply[] = [];

const sse = (res: ServerResponse, event: unknown) => res.write(`data: ${JSON.stringify(event)}\n\n`);

/** /v1/messages 用 SSE 回 Anthropic 格式，其余回 OpenAI 的 JSON */
function respond(res: ServerResponse, anthropic: boolean, reply: Reply) {
  if (reply === "hang") return;
  if (reply === "cut" || reply === "eof") {
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    if (anthropic) {
      sse(res, { type: "message_start", message: { usage: { input_tokens: 11, output_tokens: 1 } } });
      sse(res, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "写到一半" } });
    } else sse(res, { choices: [{ delta: { content: "写到一半" } }] });
    if (reply === "eof") return void res.end();
    // 等片段发出去再断开
    return void setImmediate(() => res.destroy());
  }
  if ("status" in reply) return void res.writeHead(reply.status, { "Content-Type": "application/json" }).end(JSON.stringify({ error: { message: "请求不合法" } }));
  const { text = SECRET_REPLY, stop, usage } = reply;
  if (!anthropic) {
    res.writeHead(200, { "Content-Type": "application/json" });
    return void res.end(JSON.stringify({ choices: [{ message: { content: text }, finish_reason: stop ?? "stop" }], ...(usage ? { usage: { prompt_tokens: usage[0], completion_tokens: usage[1] } } : {}) }));
  }
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  sse(res, { type: "message_start", message: usage ? { usage: { input_tokens: usage[0], output_tokens: 1 } } : {} });
  sse(res, { type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
  sse(res, { type: "message_delta", delta: { stop_reason: stop ?? "end_turn" }, ...(usage ? { usage: { output_tokens: usage[1] } } : {}) });
  sse(res, { type: "message_stop" });
  res.end();
}

before(async () => {
  server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    calls.push(JSON.parse(text) as Body);
    respond(res, req.url === "/v1/messages", replies.length > 1 ? replies.shift()! : replies[0]);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await db.role.create({ data: { id: "role", key: "k", name: "r", permissions: JSON.stringify(PERMS), permVersion: 2 } });
  await db.user.create({ data: { id: "owner", email: "owner@x.test", name: "owner", passwordHash: "h", roleId: "role" } });
  await db.workflow.create({ data: { id: "wf", name: "周报", ownerId: "owner", enabled: true } });
  const models = JSON.stringify([...CLAUDE_5, "claude-opus-4-6", "claude-sonnet-4-5", "m1"]);
  for (const [id, kind] of [["helper", "OPENAI_COMPATIBLE"], ["claude", "ANTHROPIC"]]) {
    await db.aiProvider.create({ data: { id: `p-${id}`, name: id, kind, baseUrl, models, defaultModel: id === "claude" ? CLAUDE_5[0] : "m1", allowPrivateNetwork: true, scope: "SYSTEM" } });
    await db.user.create({ data: { id: `bot-${id}`, email: `bot-${id}@x.test`, name: id, passwordHash: "h", isBot: true, roleId: "role" } });
    await db.aiAgent.create({ data: { id, botUserId: `bot-${id}`, providerId: `p-${id}`, createdById: "owner", visibility: "ALL", temperature: 0.2 } });
  }
});
after(() => {
  server.closeAllConnections();
  return new Promise((r) => server.close(r));
});
beforeEach(async () => {
  calls = [];
  replies = [{}];
  await db.workflowRun.deleteMany();
  await db.workflowAiUsage.deleteMany();
});

const FIELDS = { mode: "fields", fields: [{ key: "level", type: str }] };
const flow = (config: Record<string, unknown> = {}) => def([start([]), raw("ai", "ai", { agentId: "claude", prompt: SECRET_PROMPT, output: { mode: "text" }, ...config }), end()], ["start>ai", "ai>end"]);
const queue = (config?: Record<string, unknown>) =>
  createWorkflowRun(db, { workflowId: "wf", versionId: null, definitionJson: JSON.stringify(flow(config)), mode: "LIVE", triggerKind: "MANUAL", runAsUserId: "owner", startedById: "owner", input: {} });
async function run(config?: Record<string, unknown>) {
  const { id } = await queue(config);
  await runWorkflowTick(db, NOW);
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
  const node = row.nodeRuns.find((n) => n.nodeId === "ai");
  return { id, status: row.status, nodeRunId: node?.id, error: parseNodeError(node?.error ?? null)?.message ?? "", aiCallCount: row.aiCallCount };
}
const usageRows = () => db.workflowAiUsage.findMany({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
const brief = async () => (await usageRows()).map((u) => [u.purpose, u.status, u.inputTokens, u.outputTokens]);

describe("请求体", () => {
  const cfg = (kind: string): AiEndpointConfig => ({ kind, baseUrl, apiKey: "k", allowPrivateNetwork: true });
  const messages = [{ role: "user" as const, content: "你好" }];

  it("传入的 maxTokens 原样发出；不传时与原来一致", async () => {
    await streamChatCompletion(cfg("ANTHROPIC"), { model: "claude-opus-5-6", messages, maxTokens: 64_000 });
    await streamChatCompletion(cfg("OPENAI_COMPATIBLE"), { model: "m1", messages, maxTokens: 64_000 });
    await streamChatCompletion(cfg("OPENAI_COMPATIBLE"), { model: "gpt-5", messages, maxTokens: 64_000 });
    assert.deepEqual(calls.map((c) => [c.max_tokens, c.max_completion_tokens]), [[64_000, undefined], [64_000, undefined], [undefined, 64_000]]);
    calls = [];
    await streamChatCompletion(cfg("ANTHROPIC"), { model: "claude-opus-4-6", messages, temperature: 1.5 });
    await streamChatCompletion(cfg("OPENAI_COMPATIBLE"), { model: "m1", messages, temperature: 1.5 });
    assert.deepEqual(calls, [
      { model: "claude-opus-4-6", max_tokens: 4096, messages: [{ role: "user", content: [{ type: "text", text: "你好" }] }], stream: true, temperature: 1 },
      { model: "m1", messages, stream: true, temperature: 1.5 },
    ]);
  });

  it("Gemini 的上限与温度放在 generationConfig", async () => {
    await streamChatCompletion(cfg("GEMINI"), { model: "gemini-2.5-pro", messages, maxTokens: 9000, temperature: 0.3 });
    assert.deepEqual(calls[0].generationConfig, { maxOutputTokens: 9000, temperature: 0.3 });
  });

  it("三个 Claude 5.x 模型不带 temperature 字段，换个写法或经其他服务转发也一样；其他模型照常发送", async () => {
    for (const model of [...CLAUDE_5, "claude-opus-5-6-20261101", "anthropic/claude-sonnet-5.6"]) {
      for (const kind of ["ANTHROPIC", "OPENAI_COMPATIBLE"]) {
        calls = [];
        await streamChatCompletion(cfg(kind), { model, messages, temperature: 0.2 });
        assert.ok(!("temperature" in calls[0]), `${kind} ${model}`);
        assert.ok(!("thinking" in calls[0]) && !("output_config" in calls[0]), "不加思考强度参数");
      }
    }
    for (const model of ["claude-opus-4-6", "claude-sonnet-4-5", "gpt-4o", "m1"]) {
      calls = [];
      await streamChatCompletion(cfg("ANTHROPIC"), { model, messages, temperature: 0.2 });
      assert.equal(calls[0].temperature, 0.2, model);
    }
  });

  it("超过已知模型的上限：不发请求；不认识的模型不拦", async () => {
    await assert.rejects(streamChatCompletion(cfg("ANTHROPIC"), { model: "claude-opus-5-6", messages, maxTokens: 128_001 }), (e) => e instanceof AiServiceError && /128000/.test(e.message));
    assert.equal(calls.length, 0);
    assert.equal(maxTokensProblem("claude-opus-5-6", 128_000), null);
    assert.equal(maxTokensProblem("自建模型", 900_000), null);
    assert.deepEqual(modelLimits("自建模型"), { maxOutputTokens: null, temperature: true });
  });
});

describe("AI 节点的设置", () => {
  it("maxTokens 与 temperature 进请求体；节点没设温度时用助手的", async () => {
    assert.equal((await run({ modelId: "claude-opus-4-6", maxTokens: 64_000, temperature: 0.7 })).status, "SUCCEEDED");
    await run({ modelId: "claude-opus-4-6" });
    await run({ maxTokens: 64_000, temperature: 0.7 });
    assert.deepEqual(calls.map((c) => [c.model, c.max_tokens, c.temperature]), [["claude-opus-4-6", 64_000, 0.7], ["claude-opus-4-6", 4096, 0.2], ["claude-opus-5-6", 64_000, undefined]]);
  });

  it("超过模型上限：不请求、不计调用次数、不记用量，无论模型写在节点上还是来自助手", async () => {
    for (const config of [{ modelId: "claude-sonnet-4-5", maxTokens: 64_001 }, { maxTokens: 200_000 }]) {
      const r = await run(config);
      assert.equal(r.status, "FAILED");
      assert.match(r.error, /输出上限.*(64000|128000)/);
      assert.equal(r.aiCallCount, 0);
    }
    assert.deepEqual([calls.length, (await usageRows()).length], [0, 0]);
  });

  it("新字段都是选填：旧定义解析后内容与哈希不变；取值越界时拒绝", () => {
    const old = def([start([]), ai("a"), end()], ["start>a", "a>end"]);
    const parsed = parseDefinition(old);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.definition, old);
    assert.equal(definitionHash(parsed.definition), "b60aae0f6881249e49f8bd0b2040978e4cc2814a3976e1789082c09c4942f379");
    assert.ok(parseDefinition(flow({ maxTokens: 1, temperature: 0, timeoutSec: 1800 })).ok);
    for (const bad of [{ maxTokens: 0 }, { maxTokens: 1.5 }, { temperature: 2.1 }, { temperature: -1 }, { timeoutSec: 0 }, { timeoutSec: 1801 }]) assert.equal(parseDefinition(flow(bad)).ok, false, JSON.stringify(bad));
  });
});

describe("每次调用各记一行用量", () => {
  it("成功：记下归属、模型、用量与耗时，不存提示词与回答", async () => {
    replies = [{ usage: [12, 7] }];
    const r = await run();
    const [u, ...more] = await usageRows();
    assert.equal(more.length, 0);
    assert.deepEqual(u, { id: u.id, createdAt: u.createdAt, durationMs: u.durationMs, workflowId: "wf", runId: r.id, nodeRunId: r.nodeRunId, userId: "owner", providerId: "p-claude", model: "claude-opus-5-6", purpose: "node", status: "SUCCEEDED", inputTokens: 12, outputTokens: 7 });
    assert.ok(u.durationMs >= 0);
    assert.doesNotMatch(JSON.stringify(u), new RegExp(`${SECRET_PROMPT}|${SECRET_REPLY}`));
  });

  it("服务没有返回用量时记为空", async () => {
    await run({ agentId: "helper" });
    assert.deepEqual(await brief(), [["node", "SUCCEEDED", null, null]]);
  });

  it("4xx", async () => {
    replies = [{ status: 400 }];
    assert.match((await run()).error, /400.*请求不合法/);
    assert.deepEqual(await brief(), [["node", "HTTP_ERROR", null, null]]);
  });

  it("超时：按节点设置的秒数中断，说明原因", async () => {
    replies = ["hang"];
    assert.match((await run({ timeoutSec: 1 })).error, /1 秒内没有完成/);
    assert.deepEqual(await brief(), [["node", "TIMEOUT", null, null]]);
  });

  it("中途断开：不把半截回复当成结果；只记服务已经报告的用量", async () => {
    for (const reply of ["cut", "eof"] as const) {
      await db.workflowAiUsage.deleteMany();
      replies = [reply];
      const r = await run();
      assert.equal(r.status, "FAILED", reply);
      assert.match(r.error, /中断/);
      assert.deepEqual(await brief(), [["node", "DISCONNECTED", 11, null]], reply);
    }
    await db.workflowAiUsage.deleteMany();
    replies = ["cut"];
    await run({ agentId: "helper" });
    assert.deepEqual(await brief(), [["node", "DISCONNECTED", null, null]]);
  });

  it("格式修复重试另记一行 repair，失败的那次也有", async () => {
    replies = [{ text: "不是 JSON", usage: [10, 5] }, { status: 429 }];
    await run({ output: FIELDS });
    assert.deepEqual(await brief(), [["node", "SUCCEEDED", 10, 5], ["repair", "HTTP_ERROR", null, null]]);
  });

  it("到上限被截断与模型拒绝：提示与状态不同，都记下用量", async () => {
    replies = [{ stop: "max_tokens", usage: [3, 4096] }, { stop: "refusal", usage: [3, 0] }];
    const [cut, refused] = [await run(), await run()];
    assert.match(cut.error, /截断/);
    assert.doesNotMatch(cut.error, /拒绝/);
    assert.match(refused.error, /拒绝/);
    assert.doesNotMatch(refused.error, /截断/);
    assert.deepEqual(await brief(), [["node", "TRUNCATED", 3, 4096], ["node", "REFUSED", 3, 0]]);
  });

  it("运行被取消：请求中断，仍记一行", async () => {
    replies = ["hang"];
    const { id } = await queue();
    const ticking = runWorkflowTick(db, NOW, { heartbeatMs: 20 });
    await waitUntil(() => calls.length, "模型收到请求");
    await cancelWorkflowRun(db, "owner", id);
    await ticking;
    await waitUntil(async () => (await usageRows()).length, "写入用量");
    assert.deepEqual(await brief(), [["node", "CANCELLED", null, null]]);
  });

  it("等待模型期间继续续租", async () => {
    replies = ["hang"];
    const { id } = await queue({ timeoutSec: 2 });
    const lease = async () => (await db.workflowRun.findUniqueOrThrow({ where: { id } })).lockedUntil!.getTime();
    const ticking = runWorkflowTick(db, NOW, { heartbeatMs: 20 });
    await waitUntil(() => calls.length, "模型收到请求");
    const before = await lease();
    await waitUntil(async () => (await lease()) > before, "租约延长");
    await ticking;
  });

  it("生成草稿：每次请求一行 generate，没有运行与节点", async () => {
    replies = [{ text: "不是 JSON", usage: [100, 5] }, { text: JSON.stringify(GENERATE_EXAMPLE) }];
    const r = await generateWorkflowDraft(db, "owner", "wf", { agentId: "claude", prompt: SECRET_PROMPT });
    assert.ok(r.ok, JSON.stringify(r));
    replies = [{ status: 400 }];
    await assert.rejects(generateWorkflowDraft(db, "owner", "wf", { agentId: "claude", prompt: SECRET_PROMPT }), /400/);
    assert.deepEqual(await brief(), [["generate", "SUCCEEDED", 100, 5], ["generate", "SUCCEEDED", null, null], ["generate", "HTTP_ERROR", null, null]]);
    for (const u of await usageRows()) assert.deepEqual([u.workflowId, u.runId, u.nodeRunId, u.userId], ["wf", null, null, "owner"]);
  });
});
