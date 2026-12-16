import "./setup-db";
import { nextClockTick, nextTurn } from "../wait";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { clearAiContext, dispatchAiReplies } from "@/lib/ai/runtime";
import { executeToolCall, loadToolContext, MAX_TOOL_ROUNDS, toolSpecsFor, type AiToolContext } from "@/lib/ai/tools";
import { AI_TOOL_NAMES, aiReplyAttrs } from "@/lib/ai/shared";
import type { AiToolCall } from "@/lib/ai/client";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";

type ChatBody = { model: string; messages: { role: string; content: string | null; tool_call_id?: string }[]; tools?: { function: { name: string } }[]; stream?: boolean };
const requests: { headers: IncomingMessage["headers"]; body: ChatBody }[] = [];
let scenario: "plain" | "crm" | "docs" | "loop" = "plain";
let llm: Server;
let rt: Server;
let base = "";
const ids: Record<string, string> = {};
let botUserId = "";
// 测试用占位 Key：运行时拼接，不含任何真实服务商前缀
const OPENAI_KEY = ["placeholder", "x".repeat(16), "5678"].join("-");

function sse(res: ServerResponse, payloads: object[]) {
  res.writeHead(200, { "Content-Type": "text/event-stream" });
  for (const p of payloads) res.write(`data: ${JSON.stringify(p)}\n\n`);
  res.end("data: [DONE]\n\n");
}
const text = (s: string) => ({ choices: [{ delta: { content: s }, finish_reason: null }] });
const finish = (r: string) => ({ choices: [{ delta: {}, finish_reason: r }] });
/** 工具调用分成多段 delta（名称、参数分片），覆盖 OpenAI 流式工具调用合并 */
const toolCall = (id: string, name: string, args: string) => [
  { choices: [{ delta: { tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: "" } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(0, 5) } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: args.slice(5) } }] } }] },
  finish("tool_calls"),
];

before(async () => {
  llm = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    if (req.url === "/v1/models") return res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ data: [{ id: "gpt-test" }] }));
    const body = JSON.parse(raw) as ChatBody;
    requests.push({ headers: req.headers, body });
    const toolMsgs = body.messages.filter((m) => m.role === "tool");
    if (scenario === "crm" && !toolMsgs.length) return sse(res, toolCall("call_crm", "query_accessible_crm", '{"entity":"customers"}'));
    if (scenario === "docs" && !toolMsgs.length) return sse(res, toolCall("call_docs", "search_accessible_docs", '{"query":"机密"}'));
    if (scenario === "loop" && body.tools?.length) return sse(res, toolCall(`call_${requests.length}`, "get_my_workbench_summary", "{}"));
    if (toolMsgs.length) {
      const last = JSON.parse(toolMsgs[toolMsgs.length - 1].content!) as { items?: { name?: string; title?: string }[] };
      const names = (last.items ?? []).map((i) => i.name ?? i.title).join("、");
      return sse(res, [text("查到："), text(names || "无"), finish("stop")]);
    }
    sse(res, [text("收到"), finish("stop")]);
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;

  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const adminRole = await role("admin", ["admin"], { system: true });
  const salesRole = await role("sales", ["crm:view", "docs:view", "oa:view", "ai:use"], { dataScopes: JSON.stringify({ crm: "SELF" }) });
  const plainRole = await role("plain", ["oa:view", "ai:use"]);
  const user = async (key: string, roleId: string) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@tools.test`, name: key, passwordHash: "x", roleId } })).id;
  };
  await user("admin", adminRole.id);
  await user("sam", salesRole.id);
  await user("sue", salesRole.id);
  await user("pat", plainRole.id);

  await db.customer.create({ data: { code: "C-SAM", name: "Sam 的客户", ownerId: ids.sam } });
  await db.customer.create({ data: { code: "C-SUE", name: "Sue 的客户", ownerId: ids.sue } });
  const pub = await db.space.create({ data: { name: "公开空间", visibility: "PUBLIC", createdById: ids.admin } });
  const priv = await db.space.create({ data: { name: "机密空间", visibility: "PRIVATE", createdById: ids.sue, members: { create: { userId: ids.sue, role: "owner" } } } });
  const personal = await db.space.create({ data: { name: "Sue 的个人空间", visibility: "PRIVATE", createdById: ids.sue, ownerId: ids.sue } });
  ids.pubDoc = (await db.document.create({ data: { spaceId: pub.id, title: "公开制度", text: "机密等级说明（公开）", createdById: ids.admin } })).id;
  ids.privDoc = (await db.document.create({ data: { spaceId: priv.id, title: "机密方案", text: "机密：报价底线", createdById: ids.sue } })).id;
  ids.personalDoc = (await db.document.create({ data: { spaceId: personal.id, title: "个人笔记", text: "机密：个人备忘", createdById: ids.sue } })).id;

  // 管理员创建的全员共享 Agent：工具必须以提问人身份执行，而不是创建者（超级管理员）
  const admin = (await loadAiViewer(db, ids.admin))!;
  const p = await createProvider(
    db,
    admin,
    createProviderSchema.parse({ name: "mock OpenAI", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: `${base}/v1`, apiKey: OPENAI_KEY, models: ["gpt-test"], allowPrivateNetwork: true }),
  );
  const a = await db.$transaction((tx) =>
    createAgent(tx, admin, createAgentSchema.parse({ name: "OA 助手", avatarColor: "#337ea9", providerId: p.id, visibility: "ALL", enabledTools: AI_TOOL_NAMES, systemPrompt: "你是测试助手" })),
  );
  botUserId = a.botUserId;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => llm.close(() => r()));
  await new Promise<void>((r) => rt.close(() => r()));
});

async function ask(userKey: string, question: string) {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], botUserId));
  const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: ids[userKey], content: buildPlainTiptapDoc(question) }));
  requests.length = 0;
  await dispatchAiReplies(sent.message.id);
  const reply = await db.message.findFirstOrThrow({ where: { conversationId: conv.id, senderId: botUserId }, orderBy: { seq: "desc" } });
  return { conv, reply };
}

describe("OpenAI 兼容：对话历史与工具循环", () => {
  it("OpenAI 兼容接口带上最近历史；清空上下文后不再带入之前的消息", async () => {
    scenario = "plain";
    await ask("pat", "第一句");
    const { conv } = await ask("pat", "第二句");
    const msgs = requests[0].body.messages;
    assert.equal(requests[0].headers.authorization, `Bearer ${OPENAI_KEY}`);
    assert.equal(requests[0].headers["x-hermes-session-id"], undefined, "OpenAI 兼容服务不发送 Hermes 会话头");
    assert.equal(msgs[0].role, "system");
    assert.match(msgs[0].content!, /你是测试助手/);
    assert.deepEqual(msgs.slice(1).map((m) => [m.role, m.content]), [
      ["user", "第一句"],
      ["assistant", "收到"],
      ["user", "第二句"],
    ]);
    await clearAiContext(db, conv.id, botUserId, ids.pat);
    await nextClockTick();
    await ask("pat", "第三句");
    assert.deepEqual(requests[0].body.messages.slice(1).map((m) => m.content), ["第三句"]);
  });

  it("斜杠命令：/new 之后不带入旧历史；命令与回执不进入上下文；未知命令提示 /help", async () => {
    scenario = "plain";
    await ask("pat", "/new");
    await nextClockTick();
    await ask("pat", "命令前");
    const { reply: help } = await ask("pat", "/help");
    assert.match(help.text, /可用命令/);
    assert.equal(requests.length, 0, "命令不调用模型");
    const { reply: unknown } = await ask("pat", "/foo");
    assert.equal(unknown.text, "未知命令 `/foo`。输入 /help 查看可用命令。");
    const { reply: model } = await ask("pat", "/model");
    assert.equal(model.text, "当前：`gpt-test`");
    await ask("pat", "命令后");
    assert.deepEqual(requests[0].body.messages.slice(1).map((m) => m.content), ["命令前", "收到", "命令后"]);
    const { reply: fresh } = await ask("pat", "/new");
    assert.equal(fresh.text, "✨ 新会话已启动！");
    await nextClockTick();
    await ask("pat", "新会话第一句");
    assert.deepEqual(requests[0].body.messages.slice(1).map((m) => m.content), ["新会话第一句"]);
  });

  it("工具按提问人的权限提供：无 crm:view / docs:view 的成员拿不到对应工具", async () => {
    scenario = "plain";
    await ask("pat", "你能做什么");
    const names = (requests[0].body.tools ?? []).map((t) => t.function.name).sort();
    assert.deepEqual(names, [
      "delete_im_reminder",
      "draft_approval",
      "draft_calendar_event",
      "get_my_workbench_summary",
      "list_im_reminders",
      "query_accessible_approvals",
      "schedule_im_reminder",
      "send_im_message",
      "update_im_reminder",
    ]);
  });

  it("CRM 工具：销售（仅本人数据范围）只能查到自己的客户，即使 Agent 由超级管理员创建", async () => {
    scenario = "crm";
    const { reply } = await ask("sam", "我的客户有哪些");
    assert.equal(requests.length, 2);
    const toolMsg = requests[1].body.messages.find((m) => m.role === "tool")!;
    assert.equal(toolMsg.tool_call_id, "call_crm");
    const result = JSON.parse(toolMsg.content!) as { count: number; items: { name: string }[] };
    assert.deepEqual(result.items.map((i) => i.name), ["Sam 的客户"]);
    assert.equal(result.count, 1);
    assert.ok(!toolMsg.content!.includes("Sue 的客户"));
    assert.deepEqual(aiReplyAttrs(JSON.parse(reply.content))?.progress, ["👥 查询可见客户 / 商机"]);
    assert.equal(reply.text, "查到：Sam 的客户", "工具进度不写进正文");
  });

  it("文档工具：私有空间与他人个人空间的文档对非成员不可见", async () => {
    scenario = "docs";
    const { reply } = await ask("sam", "搜一下机密");
    assert.deepEqual(aiReplyAttrs(JSON.parse(reply.content))?.progress, ['🔍 搜索可见文档："机密"']);
    const toolMsg = requests[1].body.messages.find((m) => m.role === "tool")!;
    const result = JSON.parse(toolMsg.content!) as { items: { title: string }[] };
    assert.deepEqual(result.items.map((i) => i.title), ["公开制度"]);
  });

  it(`工具循环最多 ${MAX_TOOL_ROUNDS} 轮，之后不再提供工具并给出最终回答`, async () => {
    scenario = "loop";
    const { reply } = await ask("sam", "一直调用工具");
    assert.equal(requests.length, MAX_TOOL_ROUNDS + 1);
    assert.ok(requests.slice(0, MAX_TOOL_ROUNDS).every((r) => r.body.tools?.length));
    assert.equal(requests[MAX_TOOL_ROUNDS].body.tools, undefined);
    assert.equal(requests[MAX_TOOL_ROUNDS].body.messages.filter((m) => m.role === "tool").length, MAX_TOOL_ROUNDS);
    assert.deepEqual(aiReplyAttrs(JSON.parse(reply.content))?.progress, Array(MAX_TOOL_ROUNDS).fill("📋 我的工作台摘要"));
  });
});

describe("工具执行：只读、按真人权限、不越权", () => {
  const call = (name: string, args: string): AiToolCall => ({ id: "c1", type: "function", function: { name, arguments: args } });

  it("读取文档：无权查看与不存在返回同一提示；超级管理员也读不到他人的个人空间文档", async () => {
    const sam = (await loadToolContext(db, ids.sam))!;
    for (const id of [ids.privDoc, ids.personalDoc, "nope"]) {
      const r = await executeToolCall(call("read_accessible_doc", JSON.stringify({ documentId: id })), AI_TOOL_NAMES, sam);
      assert.equal(r.ok, false);
      assert.deepEqual(r.result, { error: "文档不存在或当前用户无权查看" });
    }
    const ok = await executeToolCall(call("read_accessible_doc", JSON.stringify({ documentId: ids.pubDoc })), AI_TOOL_NAMES, sam);
    assert.equal(ok.ok, true);
    const admin = (await loadToolContext(db, ids.admin))!;
    const r = await executeToolCall(call("read_accessible_doc", JSON.stringify({ documentId: ids.personalDoc })), AI_TOOL_NAMES, admin);
    assert.equal(r.ok, false);
    const sue = (await loadToolContext(db, ids.sue))!;
    assert.equal((await executeToolCall(call("read_accessible_doc", JSON.stringify({ documentId: ids.privDoc })), AI_TOOL_NAMES, sue)).ok, true);
  });

  it("模型伪造调用未提供的工具：没有权限 / 未启用 / 参数非法都作为错误结果返回", async () => {
    const pat = (await loadToolContext(db, ids.pat))!;
    assert.ok(!toolSpecsFor(AI_TOOL_NAMES, pat).some((t) => t.function.name === "query_accessible_crm"));
    const denied = await executeToolCall(call("query_accessible_crm", '{"entity":"customers"}'), AI_TOOL_NAMES, pat);
    assert.deepEqual(denied, { name: "query_accessible_crm", ok: false, result: { error: "当前用户没有「CRM 客户」的查看权限" } });
    const sam = (await loadToolContext(db, ids.sam))!;
    const disabled = await executeToolCall(call("query_accessible_crm", '{"entity":"customers"}'), ["search_accessible_docs"], sam);
    assert.match(String((disabled.result as { error: string }).error), /未启用/);
    const unknown = await executeToolCall(call("delete_everything", "{}"), AI_TOOL_NAMES, sam);
    assert.equal(unknown.ok, false);
    const bad = await executeToolCall(call("query_accessible_crm", "{not json"), AI_TOOL_NAMES, sam);
    assert.deepEqual(bad.result, { error: "工具参数不是合法的 JSON" });
  });

  it("应用停用后工具不可用", async () => {
    await db.appSetting.upsert({ where: { key: "crm" }, create: { key: "crm", enabled: false }, update: { enabled: false } });
    try {
      const sam = (await loadToolContext(db, ids.sam))!;
      assert.ok(!toolSpecsFor(AI_TOOL_NAMES, sam).some((t) => t.function.name === "query_accessible_crm"));
      const r = await executeToolCall(call("query_accessible_crm", '{"entity":"customers"}'), AI_TOOL_NAMES, sam);
      assert.match(String((r.result as { error: string }).error), /应用已停用/);
    } finally {
      await db.appSetting.update({ where: { key: "crm" }, data: { enabled: true } });
    }
  });

  it("工具执行超时返回错误而不是挂起", async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    const never = () => new Promise<never>(() => undefined);
    const ctx: AiToolContext = {
      client: { customer: { count: never, findMany: never } } as unknown as AiToolContext["client"],
      user: { id: ids.sam, name: "sam", permissions: ["crm:view"], dataScopes: ALL_DATA_SCOPES, departmentId: null, superAdmin: false },
      disabledApps: new Set(),
    };
    let settled = false;
    const pending = executeToolCall(call("query_accessible_crm", '{"entity":"customers"}'), AI_TOOL_NAMES, ctx, 50).finally(() => {
      settled = true;
    });
    t.mock.timers.tick(49);
    await nextTurn();
    assert.equal(settled, false, "超时之前工具仍在执行");
    t.mock.timers.tick(1);
    await nextTurn();
    assert.equal(settled, true, "超时一到立即返回");
    const r = await pending;
    assert.equal(r.ok, false);
    assert.match(String((r.result as { error: string }).error), /超时/);
  });

  it("机器人账号与停用账号不能作为工具身份", async () => {
    assert.equal(await loadToolContext(db, botUserId), null);
    await db.user.update({ where: { id: ids.pat }, data: { active: false } });
    try {
      assert.equal(await loadToolContext(db, ids.pat), null);
    } finally {
      await db.user.update({ where: { id: ids.pat }, data: { active: true } });
    }
  });
});
