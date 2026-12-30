// 四种协议的用量解析：服务没返回就没有 usage，不估算；以及工作流来源的无人值守判断
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { aiActionSourceMeta, isAiActionSource } from "@/lib/ai/actions/catalog";
import { streamChatCompletion } from "@/lib/ai/client";
import { isUnattendedContext, type AiToolContext } from "@/lib/ai/tools/context";

let server: Server;
let baseUrl = "";
/** 数组按 SSE 逐条返回，对象按 JSON 返回 */
let reply: unknown;

before(async () => {
  server = createServer((req, res) => {
    req.resume();
    const sse = Array.isArray(reply);
    res.writeHead(200, { "Content-Type": sse ? "text/event-stream" : "application/json" });
    res.end(sse ? (reply as unknown[]).map((d) => `data: ${typeof d === "string" ? d : JSON.stringify(d)}\n\n`).join("") : JSON.stringify(reply));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise((r) => server.close(r)));

async function chat(kind: string, body: unknown) {
  reply = body;
  const r = await streamChatCompletion({ kind, baseUrl, apiKey: null, allowPrivateNetwork: true }, { model: "m", messages: [{ role: "user", content: "hi" }] });
  assert.equal(r.content, "好");
  return r;
}

const openAiText = { choices: [{ delta: { content: "好" }, finish_reason: "stop" }] };
const claudeDelta = { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "好" } };
const geminiText = { candidates: [{ content: { parts: [{ text: "好" }] }, finishReason: "STOP" }] };

describe("用量解析", () => {
  for (const kind of ["OPENAI_COMPATIBLE", "HERMES"]) {
    it(`${kind}：JSON 与流式末尾只带用量的片段`, async () => {
      const usage = { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 };
      assert.deepEqual((await chat(kind, { choices: [{ message: { content: "好" } }], usage })).usage, { inputTokens: 11, outputTokens: 3 });
      assert.deepEqual((await chat(kind, [{ ...openAiText, usage: null }, { choices: [], usage }, "[DONE]"])).usage, { inputTokens: 11, outputTokens: 3 });
    });
  }

  it("Anthropic：JSON 与流式；输入含缓存部分，输出以 message_delta 的累计值为准", async () => {
    assert.deepEqual((await chat("ANTHROPIC", { content: [{ type: "text", text: "好" }], usage: { input_tokens: 5, cache_read_input_tokens: 100, output_tokens: 2 } })).usage, { inputTokens: 105, outputTokens: 2 });
    const started = { type: "message_start", message: { usage: { input_tokens: 9, output_tokens: 1 } } };
    assert.deepEqual((await chat("ANTHROPIC", [started, claudeDelta, { type: "message_delta", delta: {}, usage: { output_tokens: 8 } }, { type: "message_stop" }])).usage, { inputTokens: 9, outputTokens: 8 });
    // 开头的 output_tokens 只是占位，不当作总量
    assert.deepEqual((await chat("ANTHROPIC", [started, claudeDelta, { type: "message_stop" }])).usage, { inputTokens: 9, outputTokens: null });
  });

  it("Gemini：JSON 与流式，取最后一次累计值，输出含思考部分", async () => {
    const meta = { promptTokenCount: 6, candidatesTokenCount: 4, thoughtsTokenCount: 10 };
    assert.deepEqual((await chat("GEMINI", { ...geminiText, usageMetadata: meta })).usage, { inputTokens: 6, outputTokens: 14 });
    assert.deepEqual((await chat("GEMINI", [{ usageMetadata: { promptTokenCount: 6 } }, { ...geminiText, usageMetadata: meta }])).usage, { inputTokens: 6, outputTokens: 14 });
  });

  it("没有返回或取值不合法：结果里没有 usage", async () => {
    for (const [kind, body] of [
      ["OPENAI_COMPATIBLE", { choices: [{ message: { content: "好" } }] }],
      ["OPENAI_COMPATIBLE", [openAiText, "[DONE]"]],
      ["OPENAI_COMPATIBLE", { choices: [{ message: { content: "好" } }], usage: { prompt_tokens: "11", completion_tokens: -1 } }],
      ["HERMES", [openAiText, "[DONE]"]],
      ["ANTHROPIC", [claudeDelta, { type: "message_stop" }]],
      ["GEMINI", geminiText],
    ] as const) assert.equal("usage" in (await chat(kind, body)), false, `${kind} ${JSON.stringify(body)}`);
  });
});

describe("工作流来源", () => {
  const run = (trigger: "manual" | "schedule" | "event"): AiToolContext["workflowRun"] => ({ runId: "r", nodeRunId: "n", workflowId: "w", versionId: null, name: "周报", trigger });
  it("只有明确是手动触发才算有人值守；缺少运行信息按无人值守处理", () => {
    assert.equal(isUnattendedContext({ source: "workflow" }), true);
    assert.equal(isUnattendedContext({ source: "workflow", workflowRun: run("schedule") }), true);
    assert.equal(isUnattendedContext({ source: "workflow", workflowRun: run("event") }), true);
    assert.equal(isUnattendedContext({ source: "workflow", workflowRun: run("manual") }), false);
  });
  it("其他来源的判断不变", () => {
    assert.equal(isUnattendedContext({ source: "schedule" }), true);
    assert.equal(isUnattendedContext({ source: "im" }), false);
    assert.equal(isUnattendedContext({}), false);
    assert.equal(isUnattendedContext({ proactiveRun: { taskId: "t", created: 0 } }), true);
  });
  it("来源列表含工作流；未知来源仍显示为 IM 对话", () => {
    assert.equal(isAiActionSource("workflow"), true);
    assert.equal(aiActionSourceMeta("workflow").label, "AI 工作流");
    assert.equal(aiActionSourceMeta("?").key, "im");
  });
});
