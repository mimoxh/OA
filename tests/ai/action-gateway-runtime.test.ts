// 内置 AI 多轮 function calling 经 Unified Action Gateway 执行：L0 查询 → L1 直执回执卡 → 最终回答
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { aiReplyAttrs } from "@/lib/ai/shared";
import type { Card } from "@/lib/im/types";
import { setupGateway, type Fixture } from "./gateway-fixture";

type ChatBody = { messages: { role: string; content: string | null }[]; tools?: { function: { name: string; parameters: Record<string, unknown> } }[] };
let f: Fixture;
let llm: Server;
const requests: ChatBody[] = [];
let script: { name: string; args: object }[] = [];

function sse(res: ServerResponse, payloads: object[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const p of payloads) res.write(`data: ${JSON.stringify(p)}\n\n`);
  res.end("data: [DONE]\n\n");
}

before(async () => {
  llm = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw) as ChatBody;
    requests.push(body);
    const round = body.messages.filter((m) => m.role === "tool").length;
    const next = script[round];
    if (next) {
      return sse(res, [
        { choices: [{ delta: { tool_calls: [{ index: 0, id: `call_${round}`, type: "function", function: { name: next.name, arguments: JSON.stringify(next.args) } }] } }] },
        { choices: [{ delta: {}, finish_reason: "tool_calls" }] },
      ]);
    }
    sse(res, [{ choices: [{ delta: { content: "已处理完毕" }, finish_reason: null }] }, { choices: [{ delta: {}, finish_reason: "stop" }] }]);
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  f = await setupGateway([{ key: "alice", perms: ["pms:view", "docs:view", "docs:edit", "ai:use"], scopes: { pms: "SELF" } }]);
  const agent = await db.aiAgent.findUniqueOrThrow({ where: { id: f.agentId } });
  await db.aiProvider.update({ where: { id: agent.providerId }, data: { baseUrl: `http://127.0.0.1:${(llm.address() as AddressInfo).port}/v1` } });
});

after(async () => {
  await new Promise<void>((r) => llm.close(() => r()));
  await f.close();
});

async function ask(text: string) {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, f.ids.alice, f.bot));
  const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: f.ids.alice, content: buildPlainTiptapDoc(text) }));
  requests.length = 0;
  await dispatchAiReplies(sent.message.id);
  const reply = await db.message.findFirstOrThrow({ where: { conversationId: conv.id, senderId: f.bot, type: "TEXT" }, orderBy: { seq: "desc" } });
  const cards = await db.message.findMany({ where: { conversationId: conv.id, senderId: f.bot, type: "CARD" }, orderBy: { seq: "asc" } });
  return { conv, reply, cards: cards.map((c) => JSON.parse(c.content) as Card) };
}

describe("内置 AI 经网关执行业务动作", () => {
  it("模型拿到网关动作的 JSON Schema；多轮调用：查询 → L1 直执生成回执卡 → 回答", async () => {
    script = [
      { name: "pms_list_tasks", args: {} },
      { name: "pms_create_task", args: { title: "整理周报", dueDate: "2026-12-31" } },
    ];
    const { reply, cards } = await ask("帮我记一个待办：整理周报");
    const tools = requests[0].tools!;
    const create = tools.find((t) => t.function.name === "pms_create_task")!;
    assert.ok(create, "动作作为 function 提供给模型");
    assert.equal((create.function.parameters as { type: string }).type, "object");
    assert.ok(!tools.some((t) => t.function.name === "draft_todo_task"), "被取代的旧工具不重复提供");
    assert.equal(requests.length, 3, "两轮工具 + 一轮回答");
    const toolMsgs = requests[2].messages.filter((m) => m.role === "tool");
    assert.match(toolMsgs[1].content!, /"status":"executed"/);
    assert.equal(reply.text, "已处理完毕");
    assert.equal(aiReplyAttrs(JSON.parse(reply.content))?.progress?.length, 2);
    const receipt = cards.at(-1)!;
    assert.equal(receipt.draft!.action!.risk, "L1");
    assert.equal(receipt.status!.label, "已执行");
    assert.ok(receipt.draft!.action!.undoUntil);
    assert.equal(await db.task.count({ where: { title: "整理周报", assigneeId: f.ids.alice } }), 1);
  });

  it("工具参数非法时把原因返回给模型，不落库", async () => {
    script = [{ name: "pms_update_task", args: { taskId: "", status: "FINISHED" } }];
    const before = await db.aiActionDraft.count();
    await ask("把任务改成完成");
    const toolMsg = requests[1].messages.find((m) => m.role === "tool")!;
    assert.match(toolMsg.content!, /参数不合法/);
    assert.equal(await db.aiActionDraft.count(), before);
  });
});
