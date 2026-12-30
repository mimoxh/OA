// PRJ001-31 A5：阶段 A 的节点。用假的模型服务走完整条运行，不替换任何节点适配器
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { AI_ACTION_DEFS, AI_PLAN_ACTION } from "@/lib/ai/actions/catalog";
import { db } from "@/lib/db";
import { MAX_AI_CALLS } from "@/lib/workflow/core/limits";
import type { ActionCatalog } from "@/lib/workflow/core/types";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { AI_META_KEY, NODE_ADAPTERS, workflowActionCatalog } from "@/lib/workflow/server/nodes";
import { runWorkflowTick, type RunnerOptions } from "@/lib/workflow/server/runner";
import { action, cond, def, end, raw, set, start, str, num, type RawNode } from "./core/helpers";

const NOW = new Date("2027-01-04T02:00:00Z");
const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "ai:use", "pms:view"];

// ───────────── 假模型服务 ─────────────

type ChatBody = { model: string; temperature?: number; tools?: unknown; messages: { role: string; content: string }[] };
type Reply = string | { status?: number; content?: string; finish?: string; usage?: unknown };
let server: Server;
let baseUrl = "";
let calls: ChatBody[] = [];
/** 依次返回；用完后一直返回最后一条 */
let replies: Reply[] = [];

before(async () => {
  server = createServer(async (req, res) => {
    let text = "";
    for await (const c of req) text += c;
    calls.push(JSON.parse(text) as ChatBody);
    const next = replies.length > 1 ? replies.shift()! : replies[0];
    const r = typeof next === "string" ? { content: next } : next;
    res.writeHead(r.status ?? 200, { "Content-Type": "application/json" });
    if (r.status) return res.end(JSON.stringify({ error: { message: "模型服务繁忙" } }));
    res.end(JSON.stringify({ choices: [{ message: { content: r.content }, finish_reason: r.finish ?? "stop" }], ...(r.usage === undefined ? {} : { usage: r.usage }) }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  for (const id of ["owner", "worker"]) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: "[]", permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
  for (const key of ["workflow", "pms"]) await db.appSetting.upsert({ where: { key }, create: { key, enabled: true }, update: { enabled: true } });
  await db.workflow.create({ data: { id: "wf", name: "周报", ownerId: "owner", enabled: true, members: { create: { userId: "worker", role: "EDITOR" } } } });
});
after(() => new Promise((r) => server.close(r)));

beforeEach(async () => {
  calls = [];
  replies = ["好的"];
  for (const id of ["owner", "worker"]) await db.role.update({ where: { id: `role-${id}` }, data: { permissions: JSON.stringify(PERMS) } });
  await db.appSetting.update({ where: { key: "pms" }, data: { enabled: true } });
  await db.workflowRun.deleteMany();
  await db.task.deleteMany();
  await db.aiProvider.deleteMany();
  await db.user.deleteMany({ where: { isBot: true } });
  await db.aiProvider.create({ data: { id: "p1", name: "假服务", kind: "OPENAI_COMPATIBLE", baseUrl, models: '["m-default","m-other"]', defaultModel: "m-default", allowPrivateNetwork: true, scope: "SYSTEM" } });
  await db.aiProvider.create({ data: { id: "p-hermes", name: "Hermes", kind: "HERMES", baseUrl, allowPrivateNetwork: true, scope: "SYSTEM" } });
  await addAgent("helper", { visibility: "ALL", systemPrompt: "你是周报助手", temperature: 0.2 });
});

async function addAgent(id: string, data: { providerId?: string; visibility?: string; createdById?: string; visibleRoleIds?: string; systemPrompt?: string; temperature?: number; enabled?: boolean } = {}) {
  await db.user.create({ data: { id: `bot-${id}`, email: `bot-${id}@x.test`, name: id, passwordHash: "h", isBot: true, roleId: "role-owner" } });
  await db.aiAgent.create({ data: { id, botUserId: `bot-${id}`, providerId: "p1", createdById: "owner", ...data } });
}

// ───────────── 流程 ─────────────

type AiConfig = { agentId?: string; modelId?: string; system?: string; prompt?: string; fields?: { key: string; label?: string; type: unknown }[]; parentId?: string };
const ask = (id: string, { fields, parentId, ...config }: AiConfig = {}) =>
  raw(id, "ai", { agentId: "helper", prompt: "写一段话", ...config, output: fields ? { mode: "fields", fields } : { mode: "text" } }, parentId);
const line = (...nodes: RawNode[]) => def([start([]), ...nodes, end()], [...nodes.map((n, i) => `${i ? nodes[i - 1].id : "start"}>${n.id}`), `${nodes.at(-1)!.id}>end`]);

async function run(definition: { nodes: RawNode[] }, extra: { input?: unknown; triggerKind?: string; mode?: "LIVE" | "TRIAL"; opts?: RunnerOptions } = {}) {
  const triggerKind = extra.triggerKind ?? "MANUAL";
  const { id } = await createWorkflowRun(db, {
    workflowId: "wf",
    versionId: null,
    definitionJson: JSON.stringify(definition),
    mode: extra.mode ?? "LIVE",
    triggerKind,
    runAsUserId: "worker",
    startedById: triggerKind === "MANUAL" ? "worker" : null,
    input: extra.input ?? {},
  });
  await runWorkflowTick(db, NOW, extra.opts);
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
  const node = (nodeId: string) => row.nodeRuns.find((n) => n.nodeId === nodeId);
  return {
    row,
    node,
    status: row.status,
    input: (nodeId: string) => JSON.parse(node(nodeId)?.inputJson ?? "null"),
    output: (nodeId: string) => JSON.parse(node(nodeId)?.outputJson ?? "null"),
    error: (nodeId: string) => parseNodeError(node(nodeId)?.error ?? null),
  };
}
const LEVEL = [{ key: "level", label: "紧急程度", type: str }, { key: "score", type: num }];

describe("整条流程", () => {
  const flow = def(
    [start([{ key: "topic", type: str }]), ask("ai", { system: "只看{{ nodes.start.topic }}", prompt: "评估：{{ nodes.start.topic }}", fields: LEVEL }), cond("c", "nodes.ai.score > 5"), set("high", '"加急：" + nodes.ai.level', str), set("low", '"普通"', str), end('default(nodes.high.v, default(nodes.low.v, ""))')],
    ["start>ai", "ai>c", "c:yes>high", "c:else>low", "high>end", "low>end"],
  );

  it("开始 → AI → 条件 → 两条分支 → 结束：按 AI 结果走对应分支，每个节点有输入、输出与耗时", async () => {
    replies = [{ content: '{"level":"高","score":9}', usage: { prompt_tokens: 12, completion_tokens: 7 } }];
    const r = await run(flow, { input: { topic: "停电" } });
    assert.equal(r.status, "SUCCEEDED", JSON.stringify(r.row.nodeRuns.map((n) => n.error)));
    assert.deepEqual(r.output("end"), { out: "加急：高" });
    assert.equal(r.node("low")?.status, "SKIPPED");
    for (const n of r.row.nodeRuns.filter((n) => n.status !== "SKIPPED")) assert.ok(n.inputJson && n.outputJson && n.durationMs !== null, n.nodeId);

    assert.deepEqual(r.input("ai"), { agentId: "helper", system: "只看停电", prompt: "评估：停电" });
    assert.deepEqual(r.output("ai"), { level: "高", score: 9, [AI_META_KEY]: { agent: "helper", model: "m-default", calls: 1, usage: { inputTokens: 12, outputTokens: 7 } } });
    assert.deepEqual(r.input("c"), { branches: [{ id: "yes", label: "是", matched: true }] });
    assert.deepEqual(r.output("c"), { branch: "yes" });

    const [call] = calls;
    assert.deepEqual([calls.length, call.model, call.temperature, call.tools], [1, "m-default", 0.2, undefined]);
    assert.match(call.messages[0].content, /^你是周报助手\n\n只看停电/);
    assert.match(call.messages[0].content, /紧急程度/);
    assert.equal(call.messages[1].content, "评估：停电");
  });

  it("另一条分支", async () => {
    replies = ['```json\n{"level":"低","score":1}\n```'];
    const r = await run(flow, { input: { topic: "换灯泡" } });
    assert.deepEqual(r.output("end"), { out: "普通" });
    assert.equal(r.node("high")?.status, "SKIPPED");
  });
});

describe("AI 节点", () => {
  it("文本输出；服务没有返回用量时记为未知", async () => {
    replies = ["  周报正文  "];
    const r = await run(line(ask("ai", { modelId: "m-other" })));
    assert.deepEqual(r.output("ai"), { text: "周报正文", [AI_META_KEY]: { agent: "helper", model: "m-other", calls: 1, usage: null } });
    assert.equal(calls[0].model, "m-other");
  });

  it("结构化输出不合格：带上错误让模型修正一次，两次调用都计数", async () => {
    replies = [{ content: '{"level":"高","score":"9"}', usage: { prompt_tokens: 10, completion_tokens: 5 } }, { content: '{"level":"高","score":9,"多余":1}', usage: { prompt_tokens: 20, completion_tokens: 6 } }];
    const r = await run(line(ask("ai", { fields: LEVEL })));
    assert.deepEqual(r.output("ai"), { level: "高", score: 9, [AI_META_KEY]: { agent: "helper", model: "m-default", calls: 2, usage: { inputTokens: 30, outputTokens: 11 } } });
    assert.equal(r.row.aiCallCount, 2);
    const [, , bad, fix] = calls[1].messages;
    assert.deepEqual([bad.role, bad.content, fix.role], ["assistant", '{"level":"高","score":"9"}', "user"]);
    assert.match(fix.content, /score.*应为数字/);
  });

  it("两次调用只要有一次没返回用量，合计就是未知", async () => {
    replies = [{ content: "不是 JSON", usage: { prompt_tokens: 10, completion_tokens: 5 } }, '{"level":"高","score":9}'];
    const r = await run(line(ask("ai", { fields: LEVEL })));
    assert.equal(r.output("ai")[AI_META_KEY].usage, null);
  });

  it("修正后仍不合格：节点失败并保留校验错误，不再重试", async () => {
    replies = ["不是 JSON", '{"level":null}'];
    const r = await run(line(ask("ai", { fields: LEVEL })));
    assert.deepEqual([r.status, calls.length, r.row.aiCallCount], ["FAILED", 2, 2]);
    assert.equal(r.error("ai")?.code, "node_failed");
    assert.match(r.error("ai")!.message, /level.*应为文本.*缺少 score/);
  });

  it("嵌套结构逐层校验", async () => {
    const fields = [{ key: "items", type: { type: "array", items: { type: "object", fields: [{ key: "name", type: str }] } } }];
    replies = ['{"items":[{"name":"甲"},{"name":2}]}', '{"items":[{"name":"甲","x":1}]}'];
    const r = await run(line(ask("ai", { fields })));
    assert.match(calls[1].messages.at(-1)!.content, /items\[1\]\.name.*应为文本/);
    assert.deepEqual(r.output("ai").items, [{ name: "甲" }]);
  });

  it(`单次运行最多调用 ${MAX_AI_CALLS} 次，到上限后不再请求模型`, async () => {
    replies = ["不是 JSON"];
    const flow = line(ask("ai", { fields: LEVEL }));
    const { id } = await createWorkflowRun(db, { workflowId: "wf", versionId: null, definitionJson: JSON.stringify(flow), mode: "LIVE", triggerKind: "MANUAL", runAsUserId: "worker", startedById: "worker", input: {} });
    await db.workflowRun.update({ where: { id }, data: { aiCallCount: MAX_AI_CALLS - 1 } });
    await runWorkflowTick(db, NOW);
    const row = await db.workflowRun.findUniqueOrThrow({ where: { id } });
    // 第 30 次用在首次调用，修正重试被拦下
    assert.deepEqual([row.status, row.error, row.aiCallCount, calls.length], ["FAILED", "ai_call_limit", MAX_AI_CALLS, 1]);
  });

  it("模型服务报错、返回空内容、被截断：节点失败并说明原因，不重试", async () => {
    for (const [reply, message] of [
      [{ status: 500 }, /模型服务繁忙|500/],
      ["   ", /没有返回内容/],
      [{ content: "写到一半", finish: "length" }, /截断/],
      [{ content: "部分", finish: "content_filter" }, /拦截/],
    ] as [Reply, RegExp][]) {
      calls = [];
      replies = [reply];
      const r = await run(line(ask("ai")));
      assert.equal(r.error("ai")?.code, "node_failed");
      assert.match(r.error("ai")!.message, message);
      assert.equal(calls.length, 1);
    }
  });

  it("运行身份看不到的助手不能用；与不存在的助手提示相同", async () => {
    await addAgent("private", { visibility: "PRIVATE" });
    await addAgent("by-role", { visibility: "ROLES", visibleRoleIds: '["role-owner"]' });
    const denied = [];
    for (const agentId of ["private", "by-role", "ghost"]) denied.push((await run(line(ask("ai", { agentId })))).error("ai"));
    assert.deepEqual(new Set(denied.map((e) => e?.code)), new Set(["permission_denied"]));
    assert.equal(new Set(denied.map((e) => e?.message)).size, 1);
    assert.equal(calls.length, 0);

    await db.aiAgent.update({ where: { id: "by-role" }, data: { visibleRoleIds: '["role-worker"]' } });
    assert.equal((await run(line(ask("ai", { agentId: "by-role" })))).status, "SUCCEEDED");
  });

  it("运行身份没有 AI 使用权限：节点失败", async () => {
    await db.role.update({ where: { id: "role-worker" }, data: { permissions: JSON.stringify(PERMS.filter((p) => p !== "ai:use")) } });
    const r = await run(line(ask("ai")));
    assert.deepEqual([r.row.error, calls.length], ["permission_denied", 0]);
  });

  it("Hermes 助手、已停用的助手或模型服务、不在列表里的模型：不调用模型", async () => {
    await addAgent("hermes", { providerId: "p-hermes", visibility: "ALL" });
    await addAgent("off", { visibility: "ALL", enabled: false });
    assert.match((await run(line(ask("ai", { agentId: "hermes" })))).error("ai")!.message, /Hermes/);
    assert.match((await run(line(ask("ai", { agentId: "off" })))).error("ai")!.message, /停用/);
    assert.match((await run(line(ask("ai", { modelId: "m-none" })))).error("ai")!.message, /m-none/);
    await db.aiProvider.update({ where: { id: "p1" }, data: { enabled: false } });
    assert.match((await run(line(ask("ai")))).error("ai")!.message, /停用/);
    assert.equal(calls.length, 0);
  });

  it("没有选择助手：运行前就拒绝", async () => {
    const r = await run(line(set("a"), ask("ai", { agentId: undefined })));
    assert.equal(r.row.error, "invalid_definition");
    assert.deepEqual(r.error("ai"), { code: "invalid_definition", message: "请选择助手" });
    assert.equal(r.node("a"), undefined);
  });
});

describe("开始与数据转换", () => {
  it("开始节点：选填没填为 null，多余的字段丢弃", async () => {
    const flow = def([start([{ key: "a", type: str }, { key: "b", type: num, required: false }]), end("nodes.start")], ["start>end"]);
    assert.deepEqual((await run(flow, { input: { a: "x", c: 1 } })).output("end"), { out: { a: "x", b: null } });
  });

  it("开始节点：缺少必填或类型不对则失败", async () => {
    const flow = def([start([{ key: "a", type: str }, { key: "b", type: num }]), end()], ["start>end"]);
    const r = await run(flow, { input: { a: "  ", b: "1" } });
    assert.equal(r.status, "FAILED");
    assert.match(r.error("start")!.message, /a.*b.*应为数字/);
  });

  it("数据转换：结果与声明的类型不符则失败，不会带着错误类型往下走", async () => {
    replies = ['{"v":"文字"}'];
    const flow = line(ask("ai", { fields: [{ key: "v", type: { type: "any" } }] }), set("t", "nodes.ai.v", num));
    const r = await run(flow);
    assert.equal(r.error("t")?.code, "expression_error");
    assert.match(r.error("t")!.message, /v.*应为数字/);
  });

  it("条件不是「是 / 否」时失败，不当作不成立", async () => {
    replies = ['{"v":"文字"}'];
    const flow = def([start([]), ask("ai", { fields: [{ key: "v", type: { type: "any" } }] }), cond("c", "nodes.ai.v"), end()], ["start>ai", "ai>c", "c:yes>end", "c:else>end"]);
    assert.equal((await run(flow)).error("c")?.code, "expression_error");
  });
});

describe("OA 只读动作", () => {
  const list = action("list", "pms_list_tasks", [{ key: "keyword", value: '"周报"' }, { key: "limit", value: "5" }]);

  it("以运行身份读取，结果可被后续节点引用", async () => {
    await db.task.create({ data: { no: 9001, title: "写周报", reporterId: "worker", assigneeId: "worker" } });
    await db.task.create({ data: { no: 9002, title: "所有者的周报", reporterId: "owner", assigneeId: "owner" } });
    const flow = def([start([]), list, end("nodes.list.items[0].title")], ["start>list", "list>end"]);
    const r = await run(flow);
    assert.equal(r.status, "SUCCEEDED", r.node("list")?.error ?? "");
    assert.deepEqual(r.input("list"), { keyword: "周报", limit: 5 });
    assert.equal(r.output("list").count, 1);
    assert.deepEqual(r.output("end"), { out: "写周报" });
  });

  it("缺少权限与应用停用分别报告；参数取值不合法时失败", async () => {
    await db.role.update({ where: { id: "role-worker" }, data: { permissions: JSON.stringify(PERMS.filter((p) => p !== "pms:view")) } });
    assert.equal((await run(line(list))).row.error, "permission_denied");
    await db.role.update({ where: { id: "role-worker" }, data: { permissions: JSON.stringify(PERMS) } });
    await db.appSetting.update({ where: { key: "pms" }, data: { enabled: false } });
    assert.equal((await run(line(list))).row.error, "app_disabled");
    await db.appSetting.update({ where: { key: "pms" }, data: { enabled: true } });
    const bad = await run(line(action("list", "pms_list_tasks", [{ key: "status", value: '"没有的状态"' }])));
    assert.match(bad.error("list")!.message, /status/);
  });

  it("目录：读写属性与 AI 动作目录一致，不含复合计划", () => {
    const catalog = workflowActionCatalog();
    assert.equal(catalog.has(AI_PLAN_ACTION), false);
    for (const d of AI_ACTION_DEFS.filter((d) => d.name !== AI_PLAN_ACTION)) assert.equal(catalog.get(d.name)?.effect, d.access === "read" && d.risk === "L0" ? "read" : "write", d.name);
    assert.deepEqual(catalog.get("im_read_messages")?.inputs.find((i) => i.key === "conversationId"), { key: "conversationId", type: { type: "string" }, required: true });
    assert.deepEqual(catalog.get("calendar_check_availability")?.inputs[0], { key: "users", type: { type: "array", items: { type: "string" } }, required: true });
  });

  it("写动作：送审校验、运行校验、节点自检都拒绝，且什么也没写", async () => {
    const writes = AI_ACTION_DEFS.filter((d) => d.access === "write").map((d) => d.name);
    for (const name of writes) {
      const issues = validateDefinition(line(action("w", name)), { mode: "publish", actions: workflowActionCatalog() }).issues;
      assert.ok(issues.some((i) => i.code === (name === AI_PLAN_ACTION ? "unknown_action" : "write_not_allowed")), name);
    }
    const create = action("w", "pms_create_task", [{ key: "title", value: '"不该出现"' }]);
    for (const mode of ["LIVE", "TRIAL"] as const) {
      const r = await run(line(create), { mode });
      assert.deepEqual([r.row.error, r.error("w")?.message], ["invalid_definition", "当前版本只能使用只读动作"]);
    }
    // 即使动作目录把写动作误标为只读，节点自己也不放行
    const forged: ActionCatalog = new Map([["pms_create_task", { effect: "read", inputs: [{ key: "title", type: { type: "string" }, required: true }] }]]);
    assert.equal((await run(line(create), { opts: { actions: forged } })).row.error, "invalid_definition");
    assert.equal(NODE_ADAPTERS.action!.effect(create as never), "write");
    assert.equal(await db.task.count(), 0);
    assert.equal(await db.aiActionDraft.count(), 0);
  });
});
