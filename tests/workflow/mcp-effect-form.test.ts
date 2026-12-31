// 工单 111：MCP 工具按管理员确认的读写标注执行；参数按工具声明给出完整表单
import "./setup-db";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorContext, type EditorContextValue } from "@/components/workflow/canvas/context";
import { ParamForm, argsFor, paramItem } from "@/components/workflow/canvas/param-form/param-form";
import { db } from "@/lib/db";
import { createWorkflowMcpServer, setWorkflowMcpTool, testWorkflowMcpServer, updateWorkflowMcpServer } from "@/lib/workflow/connect/mcp-servers";
import type { McpEffect, WorkflowMcpServerInput } from "@/lib/workflow/connect/mcp-shared";
import { createWorkflowSkill } from "@/lib/workflow/connect/skills";
import { evaluateExpression, parseExpression } from "@/lib/workflow/core/expression";
import type { WorkflowNode } from "@/lib/workflow/core/types";
import { isFixed, jsonToSource, listSource, objectSource, paramFieldsOf, structuredValue, type JsonValue, type ParamControl } from "@/lib/workflow/editor/param-fields";
import { createEditorStore } from "@/lib/workflow/editor/store";
import { loadEditorOptions } from "@/lib/workflow/server/editor-options";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { NODE_ADAPTERS } from "@/lib/workflow/server/nodes";
import { previewWorkflowPublish } from "@/lib/workflow/server/publish";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { def, end, raw, start } from "./core/helpers";

// ───────────── 假 MCP Server：只记调用 ─────────────

const SCHEMA = { type: "object", properties: { q: { type: "string" } }, required: ["q"] };
let tools: Record<string, unknown>[] = [];
let calls: string[] = [];
let duringCall: () => Promise<void> = async () => {};
const server = createServer(async (req, res) => {
  let body = "";
  for await (const c of req) body += c;
  if (req.method !== "POST") return void res.writeHead(req.method === "DELETE" ? 200 : 405).end();
  const rpc = JSON.parse(body) as { id?: number; method: string; params: { name: string } };
  if (rpc.id === undefined) return void res.writeHead(202).end();
  if (rpc.method === "tools/call") {
    calls.push(rpc.params.name);
    await duringCall();
  }
  const result =
    rpc.method === "initialize" ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } }
    : rpc.method === "tools/list" ? { tools }
    : { content: [{ type: "text", text: "真实结果" }] };
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
});
let url = "";
const input = (): WorkflowMcpServerInput => ({ name: "工单", url, authKind: "NONE", authName: "", secret: "", allowPrivateNetwork: true });

const toolRow = (serverId: string) => db.workflowMcpTool.findUniqueOrThrow({ where: { serverId_name: { serverId, name: "find" } } });
async function mark(serverId: string, effect: McpEffect, enabled = true) {
  const t = await toolRow(serverId);
  await setWorkflowMcpTool(db, "admin", t.id, { enabled, effect, schemaHash: t.schemaHash });
}
async function register(effect?: McpEffect) {
  const { id } = await createWorkflowMcpServer(db, "admin", input());
  assert.ok((await testWorkflowMcpServer(db, "admin", id)).ok);
  if (effect) await mark(id, effect);
  return id;
}

type McpNode = Extract<WorkflowNode, { type: "mcp" }>;
const definitionOf = (serverId: string) => def([start([]), raw("m", "mcp", { serverId, toolName: "find", args: [{ key: "q", value: '"x"' }] }), end("nodes.m.text")], ["start>m", "m>end"]);

/** 按当前登记送审并通过，得到版本 */
async function publish(serverId: string) {
  const json = JSON.stringify(definitionOf(serverId));
  const { draftRevision } = await db.workflow.update({ where: { id: "wf" }, data: { draftJson: json, draftRevision: { increment: 1 } } });
  const { dependencies, sideEffects } = await previewWorkflowPublish(db, "admin", "wf", { baseRevision: draftRevision });
  const count = await db.workflowVersion.count();
  const v = await db.workflowVersion.create({ data: { workflowId: "wf", version: count + 1, status: "APPROVED", definitionJson: json, contentHash: "h", dependenciesJson: JSON.stringify(dependencies), runAsUserId: "admin", submittedById: "admin" } });
  await db.workflow.update({ where: { id: "wf" }, data: { publishedVersionId: v.id } });
  return { versionId: v.id, dependencies, sideEffects };
}

const effectIn = (serverId: string, versionId: string | null, mode: "LIVE" | "TRIAL" = versionId ? "LIVE" : "TRIAL") =>
  NODE_ADAPTERS.mcp!.effect({ id: "m", type: "mcp", name: "m", config: { serverId, toolName: "find", args: [] } } as unknown as McpNode, { client: db, run: { versionId, mode } });

const NOW = new Date("2027-01-04T02:00:00Z");
const enqueue = (definition: object, versionId: string | null) =>
  createWorkflowRun(db, { workflowId: "wf", versionId, definitionJson: JSON.stringify(definition), mode: versionId ? "LIVE" : "TRIAL", triggerKind: "MANUAL", runAsUserId: "admin", startedById: "admin", input: {} });
const tick = () => runWorkflowTick(db, NOW, { adapters: NODE_ADAPTERS });
/** 执行到 m 开始后进程消失 */
async function crashed(serverId: string, versionId: string | null) {
  const { id } = await enqueue(definitionOf(serverId), versionId);
  const past = new Date(NOW.getTime() - 60_000);
  await db.workflowRun.update({ where: { id }, data: { status: "RUNNING", startedAt: past, leaseToken: "dead", lockedUntil: past } });
  await db.workflowNodeRun.updateMany({ where: { runId: id, nodeId: "start" }, data: { status: "SUCCEEDED", outputJson: "{}", startedAt: past, finishedAt: past } });
  await db.workflowNodeRun.create({ data: { runId: id, nodeId: "m", status: "RUNNING", inputJson: '{"q":"x"}', startedAt: past } });
  return id;
}
const lastOf = (runId: string, nodeId = "m") => db.workflowNodeRun.findFirstOrThrow({ where: { runId, nodeId }, orderBy: { attempt: "desc" } });

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  await db.role.create({ data: { id: "r", key: "r", name: "r", permissions: JSON.stringify(["workflow:view", "workflow:edit", "workflow:run", "workflow:publish", "workflow:manage"]), permVersion: 2 } });
  await db.user.create({ data: { id: "admin", email: "a@x.test", name: "admin", passwordHash: "h", roleId: "r" } });
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(async () => {
  tools = [{ name: "find", description: "查询", inputSchema: SCHEMA }];
  calls = [];
  duringCall = async () => {};
  await db.workflow.deleteMany();
  await db.workflowMcpServer.deleteMany();
  await db.auditLog.deleteMany();
  await db.workflow.create({ data: { id: "wf", name: "流程", ownerId: "admin", enabled: true, draftJson: "{}" } });
});

describe("读写标注决定怎样执行", () => {
  it("READ：试运行真实调用；WRITE：试运行只模拟", async () => {
    const id = await register("READ");
    const real = await enqueue(definitionOf(id), null);
    assert.deepEqual((await tick()).map((r) => r.status), ["SUCCEEDED"]);
    const output = JSON.parse((await lastOf(real.id)).outputJson!);
    assert.deepEqual([calls, output.text, output.simulated], [["find"], "真实结果", false]);

    await mark(id, "WRITE");
    const dry = await enqueue(definitionOf(id), null);
    assert.deepEqual((await tick()).map((r) => r.status), ["SUCCEEDED"]);
    assert.equal(JSON.parse((await lastOf(dry.id)).outputJson!).simulated, true);
    assert.equal(calls.length, 1);
  });

  it("试运行刚要调用时被改标为写入：改为模拟", async () => {
    const id = await register("WRITE");
    const node = definitionOf(id).nodes[1] as unknown as McpNode;
    const r = await NODE_ADAPTERS.mcp!.execute({ client: db, node, input: { q: "x" }, run: { versionId: null, mode: "TRIAL" }, signal: new AbortController().signal, now: () => NOW } as never);
    assert.equal(r.status === "done" && (r.output as { simulated: boolean }).simulated, true);
    assert.deepEqual(calls, []);
  });

  it("中断后：READ 重新调用，WRITE 标结果不明、不再调用", async () => {
    const id = await register("READ");
    const read = await crashed(id, (await publish(id)).versionId);
    assert.deepEqual((await tick()).map((r) => r.status), ["SUCCEEDED"]);
    assert.deepEqual([calls, (await lastOf(read)).attempt], [["find"], 2]);

    await mark(id, "WRITE");
    const write = await crashed(id, (await publish(id)).versionId);
    assert.deepEqual((await tick()).map((r) => r.status), ["FAILED"]);
    assert.match((await lastOf(write)).error!, /^outcome_unknown/);
    assert.equal(calls.length, 1);
  });

  it("没确认过的、没登记的都按 WRITE；对方自称只读只作提示", async () => {
    tools = [{ name: "find", inputSchema: SCHEMA, annotations: { readOnlyHint: true } }, { name: "other", inputSchema: SCHEMA }];
    const id = await register();
    assert.deepEqual([(await toolRow(id)).effect, (await toolRow(id)).enabled], ["WRITE", false]);
    assert.equal(await effectIn(id, null), "write");
    assert.equal(await effectIn("nope", null), "write");
    const again = await testWorkflowMcpServer(db, "admin", id);
    assert.deepEqual(again.ok && again.readOnlyHints, ["find"]);
    assert.equal((await toolRow(id)).effect, "WRITE");
  });

  it("定义变化或换了地址：重置为 WRITE 并停用，等管理员重新确认", async () => {
    const id = await register("READ");
    assert.equal(await effectIn(id, null), "read");
    tools = [{ name: "find", inputSchema: { ...SCHEMA, properties: { q: { type: "string" }, n: { type: "number" } } } }];
    await testWorkflowMcpServer(db, "admin", id);
    assert.deepEqual([(await toolRow(id)).effect, (await toolRow(id)).enabled], ["WRITE", false]);
    assert.equal(await effectIn(id, null), "write");

    await mark(id, "READ");
    await updateWorkflowMcpServer(db, "admin", id, { ...input(), url: `${url}2` });
    assert.deepEqual([(await toolRow(id)).effect, (await toolRow(id)).enabled], ["WRITE", false]);
  });

  it("送审快照记下当时的标注，运行时取更严格的一方", async () => {
    const id = await register("READ");
    const read = await publish(id);
    assert.deepEqual([read.dependencies.map((d) => "effect" in d && d.effect), read.sideEffects], [["read"], []]);
    assert.equal(await effectIn(id, read.versionId), "read");
    // 正在调用时进程消失，期间管理员改标为写入：不能重做
    const run = await crashed(id, read.versionId);
    await mark(id, "WRITE");
    assert.equal(await effectIn(id, read.versionId), "write");
    assert.deepEqual((await tick()).map((r) => r.status), ["FAILED"]);
    assert.match((await lastOf(run)).error!, /^outcome_unknown/);
    // 当时没有把它作为写入送审，新的运行也不调用
    const next = await enqueue(definitionOf(id), read.versionId);
    await tick();
    assert.match((await lastOf(next.id)).error!, /重新发布/);
    assert.deepEqual(calls, []);

    const write = await publish(id);
    await mark(id, "READ");
    assert.equal(await effectIn(id, write.versionId), "write", "快照是写入的，改标只读也不放宽");
    assert.equal(await effectIn(id, null, "LIVE"), "write", "正式运行没有快照");
  });

  it("取消正在执行的运行：READ 记为取消，不标结果不明", async () => {
    const id = await register("READ");
    const { versionId } = await publish(id);
    const { id: runId } = await enqueue(definitionOf(id), versionId);
    duringCall = async () => void (await db.workflowRun.update({ where: { id: runId }, data: { status: "CANCELLED" } }));
    await tick();
    assert.notEqual((await lastOf(runId)).status, "RUNNING");
    assert.doesNotMatch((await lastOf(runId)).error ?? "", /outcome_unknown/);
  });

  it("Skill 封装的只读工具，试运行同样真实调用", async () => {
    const id = await register("READ");
    const skill = await createWorkflowSkill(db, "admin", { name: "查询", description: "查", kind: "mcp", params: [], outputs: [], config: { serverId: id, toolName: "find", args: [{ key: "q", value: '"x"' }] } });
    await enqueue(def([start([]), raw("m", "skill", { skillId: skill.id, args: [] }), end()], ["start>m", "m>end"]), null);
    assert.deepEqual((await tick()).map((r) => r.status), ["SUCCEEDED"]);
    assert.deepEqual(calls, ["find"]);
  });

  it("改标注记审计，写明从什么改成什么", async () => {
    const id = await register();
    await mark(id, "READ");
    await mark(id, "READ", false);
    const details = (await db.auditLog.findMany({ where: { action: "update_tool" }, orderBy: { createdAt: "asc" } })).map((a) => [a.userId, a.detail]);
    assert.deepEqual(details, [["admin", "工单（find：启用，读写标注由「写入」改为「只读」）"], ["admin", "工单（find：停用，只读）"]]);
  });
});

// ───────────── 参数表单 ─────────────

const TICKET = {
  type: "object",
  properties: {
    ticket: {
      type: "object",
      description: "工单内容",
      properties: { title: { type: "string", description: "一句话" }, level: { type: "string", enum: ["low", "high"], default: "low" }, tags: { type: "array", items: { type: "string" } }, at: { type: "object", properties: { x: { type: "number" } } } },
      required: ["title", "level"],
    },
    rows: { type: "array", items: { type: "object", properties: { n: { type: "integer" } } } },
    page: { type: "integer", default: 20, description: "每页条数" },
    map: { type: "object", additionalProperties: { type: "string" } },
  },
  required: ["ticket"],
};
const fieldOf = (key: string, schema: unknown = TICKET) => paramFieldsOf(schema).find((f) => f.key === key)!;
const calc = (source: string) => evaluateExpression(parseExpression(source), { nodes: {}, loops: {} });

describe("嵌套参数的声明", () => {
  it("对象与数组逐层给出控件，带说明、枚举与默认值", () => {
    const { control, description } = fieldOf("ticket");
    assert.ok(control.kind === "object");
    assert.equal(description, "工单内容");
    assert.deepEqual(control.fields.map((f) => [f.key, f.control.kind, f.required, f.description, f.default]), [["title", "text", true, "一句话", undefined], ["level", "select", true, null, "low"], ["tags", "list", false, null, undefined], ["at", "object", false, null, undefined]]);
    const rows = fieldOf("rows").control;
    assert.ok(rows.kind === "list" && rows.item.kind === "object");
    assert.equal(fieldOf("page").default, 20);
  });
  it("认不出或太复杂的退回 JSON", () => {
    const deep = { type: "object", properties: { a: { type: "object", properties: { b: { type: "object", properties: { c: { type: "object", properties: { d: { type: "string" } } } } } } } } };
    const schemas: unknown[] = [TICKET.properties.map, {}, true, { $ref: "#/x" }, { type: ["string", "number"] }, { anyOf: [{ type: "string" }, { type: "object" }] }, { type: "object" }, { type: "array" }, { type: "array", prefixItems: [{ type: "string" }] }, { type: "object", properties: { a: { type: "string" } }, allOf: [{ required: ["a"] }] }, { type: "object", properties: { constructor: { type: "string" } } }, { enum: [{ a: 1 }] }];
    for (const s of schemas) assert.equal(fieldOf("x", { properties: { x: s } }).control.kind, "json", JSON.stringify(s));
    assert.match(JSON.stringify(fieldOf("x", { properties: { x: deep } }).control), /"kind":"json"/);
  });
  it("与声明对不上的默认值不采用", () => {
    for (const s of [{ type: "integer", default: "20" }, { type: "string", enum: ["a"], default: "b" }, { type: "object", properties: { a: { type: "string" } }, default: { b: 1 } }]) assert.equal(fieldOf("x", { properties: { x: s } }).default, undefined);
  });
});

describe("嵌套的固定值 ↔ 表达式", () => {
  const JSON_KIND: ParamControl = { kind: "json" };
  it("写出的表达式求值后就是所填的值，读回来不变", () => {
    const value = { title: '引号" 换行\n', level: "high", tags: ["a", "b"], at: { x: -1.5 } };
    const source = jsonToSource(value);
    assert.deepEqual(calc(source), value);
    assert.deepEqual(structuredValue(fieldOf("ticket").control, source), value);
    for (const v of [{}, [], { "a-b": null, n: 1e21 }, [[1], { x: [true] }], 3, "文字"] as JsonValue[]) assert.deepEqual(structuredValue(JSON_KIND, jsonToSource(v)), v);
  });
  it("含变量、多余字段或类型不符的，整个按变量原样显示", () => {
    const { control } = fieldOf("ticket");
    for (const s of ["", "nodes.start.t", '{"title": nodes.start.topic}', '{"title": "a", "more": 1}', '{"title": 1}', '{"level": "mid"}', '{"tags": "a"}', "[]", '{"title": "a"']) assert.equal(isFixed(control, s), false, s);
    for (const s of ["{}", '{title: "a"}', '{"at": {"x": 1}}']) assert.equal(isFixed(control, s), true, s);
  });
  it("拼装：没填的字段与空白项不写入", () => {
    assert.equal(objectSource({ title: '"a"', level: "", tags: '["x"]' }), '{"title":"a","tags":["x"]}');
    assert.equal(objectSource({ title: "", level: "" }), "");
    assert.equal(listSource(['"a"', "", "1.50"]), '["a",1.5]');
    assert.equal(listSource([""]), "");
  });
});

describe("MCP 参数表单", () => {
  const params = () => paramFieldsOf(TICKET).map(paramItem);
  function render(args: { key: string; value: string }[]) {
    const store = createEditorStore({ definition: { schemaVersion: 1, nodes: [], edges: [] } as never, revision: 1, recovered: null });
    const changes: unknown[] = [];
    const context = { workflowId: "wf", store, canEdit: true, options: {}, catalog: new Map(), issues: [] } as unknown as EditorContextValue;
    const html = renderToStaticMarkup(createElement(EditorContext.Provider, { value: context }, createElement(ParamForm, { args, params: params(), onChange: (...x: unknown[]) => void changes.push(x) })));
    assert.deepEqual(changes, [], "打开不产生改动");
    return { html, mode: (key: string) => new RegExp(`data-param="${key}" data-param-mode="(\\w+)"`).exec(html)?.[1] };
  }
  it("逐层显示，写明说明与默认值；旧表达式原样保留", () => {
    const { html, mode } = render([{ key: "ticket", value: '{"title": "漏水", "level": "high"}' }, { key: "rows", value: "nodes.start.rows" }, { key: "map", value: '{"a": "b"}' }]);
    assert.deepEqual(["ticket", "rows", "page", "map"].map(mode), ["fixed", "variable", "fixed", "fixed"]);
    assert.match(html, /value="漏水"/);
    assert.match(html, /一句话/);
    assert.match(html, /每页条数 · 不填时默认 20/);
    assert.match(html, />nodes\.start\.rows<\/textarea>/);
    assert.match(html, /&quot;a&quot;: &quot;b&quot;/);
  });
  it("选工具时，必填参数带上声明里的默认值，选填的不写入", () => {
    const items = paramFieldsOf({ properties: { a: { type: "string", default: "x" }, b: { type: "integer", default: 2 }, c: { type: "string" }, o: TICKET.properties.ticket, e: { type: "object", properties: { k: { type: "string" } } } }, required: ["a", "c", "o", "e"] }).map(paramItem);
    assert.deepEqual(argsFor(items, [{ key: "c", value: "nodes.x" }]), [{ key: "a", value: '"x"' }, { key: "c", value: "nodes.x" }, { key: "o", value: '{"level":"low"}' }, { key: "e", value: "{}" }]);
  });
  it("编辑器选项带上字段；声明里漏了定义的必填参数也能填", async () => {
    tools = [{ name: "find", inputSchema: { ...TICKET, required: ["ticket", "ghost"] } }];
    await register("READ");
    const [tool] = (await loadEditorOptions(db, "admin")).tools;
    assert.deepEqual(tool.fields.map((f) => [f.key, f.required, f.control.kind]), [["ticket", true, "object"], ["rows", false, "list"], ["page", false, "number"], ["map", false, "json"], ["ghost", true, "json"]]);
  });
});
