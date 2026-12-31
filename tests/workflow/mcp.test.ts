// PRJ001-31 B4：工作流调用外部 MCP Server。用本地假服务走真实的 SDK、出站请求与数据库
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { inspect } from "node:util";
import { build, type Metafile } from "esbuild";
import { decryptApiKey } from "@/lib/ai/secret";
import { db } from "@/lib/db";
import { callMcpTool, testMcpServer, toolSchemaHash, WorkflowMcpError, type McpTarget } from "@/lib/workflow/connect/mcp-client";
import {
  createWorkflowMcpServer,
  deleteWorkflowMcpServer,
  listWorkflowMcpServers,
  setWorkflowMcpServerEnabled,
  setWorkflowMcpTool,
  testWorkflowMcpServer,
  updateWorkflowMcpServer,
} from "@/lib/workflow/connect/mcp-servers";
import type { WorkflowMcpServerInput } from "@/lib/workflow/connect/mcp-shared";
import type { WorkflowNode } from "@/lib/workflow/core/types";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import type { NodeExecution } from "@/lib/workflow/server/engine";
import { NODE_ADAPTERS } from "@/lib/workflow/server/nodes";
import { previewWorkflowPublish } from "@/lib/workflow/server/publish";
import { waitUntil } from "../wait";
import { def, end, raw, start } from "./core/helpers";

const SECRET = "tok-PLAINTEXT-abcdefWXYZ";

// ───────────── 假 MCP Server ─────────────

type Tool = { name: string; description?: string; inputSchema: Record<string, unknown> };
type Rpc = { id?: number; method: string; params?: Record<string, unknown> };
type Seen = { http: string; rpc?: string; session?: string; protocol?: string; auth?: string; params?: Record<string, unknown> };

const TICKET: Tool = { name: "create_ticket", description: "新建工单", inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] } };
const LIST: Tool = { name: "list_tickets", description: "查询工单", inputSchema: { type: "object", properties: {} } };

const fake = {
  mode: "json" as "json" | "sse" | "legacy",
  tools: [TICKET, LIST] as Tool[],
  pageSize: 100,
  /** 返回状态码则拒绝该请求 */
  reject: (() => null) as (rpc: Rpc | null, req: IncomingMessage) => number | null,
  /** 返回 null 则一直不响应 */
  call: ((p) => ({ content: [{ type: "text", text: `已创建 ${JSON.stringify(p.arguments)}` }] })) as (p: { name: string; arguments: Record<string, unknown> }) => object | null,
  hang: "" as string,
};
let seen: Seen[] = [];
let sessions = new Set<string>();
let nextSession = 0;
let open = 0;
let legacyStream: ServerResponse | null = null;

function answer(rpc: Rpc): object | null {
  switch (rpc.method) {
    case "initialize":
      return { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } };
    case "tools/list": {
      const from = Number(rpc.params?.cursor ?? 0);
      const next = from + fake.pageSize;
      return { tools: fake.tools.slice(from, next), ...(next < fake.tools.length ? { nextCursor: String(next) } : {}) };
    }
    case "tools/call":
      return fake.call(rpc.params as never);
    default:
      return {};
  }
}
const reply = (rpc: Rpc) => {
  const result = answer(rpc);
  return result && JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...("rpcError" in result ? { error: result.rpcError } : { result }) });
};

const server = createServer(async (req, res) => {
  open++;
  res.on("close", () => open--);
  res.on("error", () => {});
  let body = "";
  for await (const c of req) body += c;
  const rpc = body ? (JSON.parse(body) as Rpc) : null;
  const header = (n: string) => req.headers[n] as string | undefined;
  seen.push({ http: req.method!, rpc: rpc?.method, session: header("mcp-session-id"), protocol: header("mcp-protocol-version"), auth: header("authorization"), params: rpc?.params });
  const status = fake.reject(rpc, req);
  if (status) return void res.writeHead(status, { "content-type": "text/plain" }).end(`拒绝 ${header("authorization")}`);
  if (rpc && rpc.method === fake.hang) return;
  if (!rpc && fake.hang === req.method) return void res.writeHead(200, { "content-type": "text/event-stream" }).flushHeaders();

  if (fake.mode === "legacy") {
    if (req.method === "GET") {
      legacyStream = res;
      res.writeHead(200, { "content-type": "text/event-stream" });
      return void res.write("event: endpoint\ndata: /messages?sid=1\n\n");
    }
    if (!req.url!.startsWith("/messages")) return void res.writeHead(405).end();
    res.writeHead(202).end();
    const text = rpc!.id === undefined ? null : reply(rpc!);
    if (text) legacyStream!.write(`event: message\ndata: ${text}\n\n`);
    return;
  }

  if (req.method === "DELETE") {
    sessions.delete(header("mcp-session-id") ?? "");
    return void res.writeHead(200).end();
  }
  if (req.method !== "POST") return void res.writeHead(405).end();
  const headers: Record<string, string> = {};
  if (rpc!.method === "initialize") {
    const id = `s${++nextSession}`;
    sessions.add(id);
    headers["mcp-session-id"] = id;
  } else if (!sessions.has(header("mcp-session-id") ?? "")) return void res.writeHead(404).end();
  if (rpc!.id === undefined) return void res.writeHead(202).end();
  const text = reply(rpc!);
  if (!text) return;
  if (fake.mode === "sse") res.writeHead(200, { ...headers, "content-type": "text/event-stream" }).end(`event: message\ndata: ${text}\n\n`);
  else res.writeHead(200, { ...headers, "content-type": "application/json" }).end(text);
});

let url = "";
const target = (over: Partial<McpTarget> = {}): McpTarget => ({ url, allowPrivateNetwork: true, headers: { authorization: `Bearer ${SECRET}` }, secrets: [SECRET], ...over });
const calls = () => seen.filter((s) => s.rpc === "tools/call");
const idle = () => waitUntil(() => open === 0, "连接应全部关闭");

function noSecret(...values: unknown[]) {
  for (const v of values) {
    const text = inspect(v, { depth: 12, showHidden: true });
    assert.ok(!text.includes("PLAINTEXT"), text);
  }
}
async function fails(p: Promise<unknown>, code: WorkflowMcpError["code"]): Promise<WorkflowMcpError> {
  const e = await p.then(
    () => assert.fail(`应当以 ${code} 失败`),
    (x: unknown) => x,
  );
  assert.ok(e instanceof WorkflowMcpError, inspect(e));
  assert.equal(e.code, code, e.message);
  noSecret(e, e.stack);
  return e;
}

// ───────────── 数据 ─────────────

const INPUT = (): WorkflowMcpServerInput => ({ name: "工单 MCP", url, authKind: "BEARER", authName: "", secret: SECRET, allowPrivateNetwork: true });
const serverRow = (id: string) => db.workflowMcpServer.findUniqueOrThrow({ where: { id } });
const toolRow = (serverId: string, name: string) => db.workflowMcpTool.findUniqueOrThrow({ where: { serverId_name: { serverId, name } } });

async function addUser(id: string, perms: readonly string[]) {
  await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
  await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
}

/** 登记、同步，并启用工具 */
async function registered(effects: Record<string, "READ" | "WRITE"> = { create_ticket: "WRITE", list_tickets: "READ" }) {
  const { id } = await createWorkflowMcpServer(db, "manager", INPUT());
  const r = await testWorkflowMcpServer(db, "manager", id);
  assert.ok(r.ok, inspect(r));
  for (const [name, effect] of Object.entries(effects)) {
    const t = await toolRow(id, name);
    await setWorkflowMcpTool(db, "manager", t.id, { enabled: true, effect, schemaHash: t.schemaHash });
  }
  seen = [];
  return id;
}

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  await addUser("manager", ["workflow:manage"]);
  await addUser("admin2", ["workflow:manage"]);
  await addUser("editor", ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish"]);
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(async () => {
  Object.assign(fake, { mode: "json", tools: [TICKET, LIST], pageSize: 100, reject: () => null, hang: "", call: (p: { arguments: unknown }) => ({ content: [{ type: "text", text: `已创建 ${JSON.stringify(p.arguments)}` }] }) });
  seen = [];
  sessions = new Set();
  nextSession = 0;
  await db.workflow.deleteMany();
  await db.workflowMcpServer.deleteMany();
  await db.notification.deleteMany();
  await db.auditLog.deleteMany();
});

describe("协议客户端", () => {
  for (const mode of ["json", "sse", "legacy"] as const) {
    it(`${mode}：握手、tools/list 分页、调用，用完关闭连接`, async () => {
      fake.mode = mode;
      fake.pageSize = 1;
      const r = await testMcpServer(target());
      assert.equal(r.protocolVersion, "2025-06-18");
      assert.equal(r.transport, mode === "legacy" ? "sse" : "http");
      assert.deepEqual(r.tools.map((t) => t.name), ["create_ticket", "list_tickets"]);
      assert.equal(r.complete, true);
      assert.deepEqual(seen.filter((s) => s.rpc === "tools/list").map((s) => s.params?.cursor), [undefined, "1"]);

      const out = await callMcpTool(target(), { name: "create_ticket", args: { title: "漏水" }, schemaHash: toolSchemaHash(TICKET.inputSchema), write: true });
      assert.deepEqual(out, { text: '已创建 {"title":"漏水"}', structured: null, truncated: false });
      assert.ok(seen.every((s) => s.auth === `Bearer ${SECRET}`));
      if (mode !== "legacy") {
        assert.deepEqual([calls()[0].session, calls()[0].protocol], ["s2", "2025-06-18"]);
        assert.equal(sessions.size, 0, "用完应结束会话");
      }
      await idle();
    });
  }

  it("会话失效（404）后重新初始化一次再调用；一直失效则报错", async () => {
    let drops = 1;
    fake.reject = (rpc) => (rpc?.method === "tools/call" && drops-- > 0 ? 404 : null);
    const call = { name: "create_ticket", args: { title: "x" }, schemaHash: toolSchemaHash(TICKET.inputSchema), write: true };
    await callMcpTool(target(), call);
    assert.deepEqual(calls().map((s) => s.session), ["s1", "s2"]);
    assert.equal(seen.filter((s) => s.rpc === "initialize").length, 2);

    drops = Infinity;
    seen = [];
    await fails(callMcpTool(target(), call), "failed");
    assert.equal(calls().length, 2);
    await idle();
  });

  it("翻页不前进、工具过多或定义不合格时有上限，不会一直请求", async () => {
    const real = fake.tools;
    fake.tools = [...real, { ...TICKET, description: "重名" }, { ...LIST, name: "x".repeat(300) }, { ...LIST, name: "bad\nname" }, { ...LIST, name: "huge", inputSchema: { type: "object", description: "x".repeat(100_000) } }];
    const r = await testMcpServer(target());
    assert.deepEqual(r.tools.map((t) => [t.name, t.description]), [["create_ticket", "新建工单"], ["list_tickets", "查询工单"]]);
    assert.equal(r.skipped, 4);

    fake.tools = Array.from({ length: 500 }, (_, i) => ({ ...LIST, name: `t${i}` }));
    fake.pageSize = 5;
    seen = [];
    const many = await testMcpServer(target());
    assert.equal(many.complete, false);
    assert.ok(many.tools.length <= 200 && seen.length < 60, `${many.tools.length} / ${seen.length}`);
  });

  it("超时后关闭连接：握手、旧版 SSE 等不到 endpoint、调用三个阶段", async () => {
    const call = (write: boolean) => callMcpTool(target(), { name: "create_ticket", args: { title: "x" }, schemaHash: toolSchemaHash(TICKET.inputSchema), write }, { timeoutMs: 600 });
    fake.hang = "initialize";
    await fails(testMcpServer(target(), { connectTimeoutMs: 100 }), "timeout");
    await idle();

    fake.mode = "legacy";
    fake.hang = "GET";
    await fails(testMcpServer(target(), { connectTimeoutMs: 100 }), "timeout");
    await idle();

    for (const mode of ["json", "legacy"] as const) {
      fake.mode = mode;
      fake.hang = "tools/call";
      assert.equal((await fails(call(true), "timeout")).outcomeUnknown, true, "写工具已发出，结果不明");
      assert.equal((await fails(call(false), "timeout")).outcomeUnknown, false);
      await idle();
    }
  });

  it("取消运行：没发出的调用不再发出；已发出的写调用等到结果，只读的立即停止", async () => {
    const schemaHash = toolSchemaHash(TICKET.inputSchema);
    const before = new AbortController();
    before.abort();
    await fails(callMcpTool(target(), { name: "create_ticket", args: { title: "x" }, schemaHash, write: true }, { signal: before.signal }), "aborted");
    assert.equal(seen.length, 0);

    const during = new AbortController();
    fake.call = () => {
      during.abort();
      return { content: [{ type: "text", text: "写入了" }] };
    };
    assert.equal((await callMcpTool(target(), { name: "create_ticket", args: { title: "x" }, schemaHash, write: true }, { signal: during.signal })).text, "写入了");

    const read = new AbortController();
    fake.call = () => {
      read.abort();
      return null;
    };
    assert.equal((await fails(callMcpTool(target(), { name: "create_ticket", args: { title: "x" }, schemaHash, write: false }, { signal: read.signal }), "aborted")).outcomeUnknown, false);
    await idle();
  });

  it("调用前核对工具定义：参数变了或工具没了都不调用", async () => {
    const schemaHash = toolSchemaHash(TICKET.inputSchema);
    fake.tools = [{ ...TICKET, inputSchema: { ...TICKET.inputSchema, required: ["title", "owner"] } }];
    await fails(callMcpTool(target(), { name: "create_ticket", args: { title: "x" }, schemaHash, write: true }), "schema_changed");
    fake.tools = [LIST];
    await fails(callMcpTool(target(), { name: "create_ticket", args: { title: "x" }, schemaHash, write: true }), "tool_missing");
    assert.equal(calls().length, 0);
    // 只是键的顺序不同不算变化
    assert.equal(toolSchemaHash({ required: ["title"], properties: { title: { type: "string" } }, type: "object" }), schemaHash);
  });

  it("工具返回按不可信数据处理：限长、去掉凭据；工具报错与协议错误都带脱敏说明", async () => {
    const run = () => callMcpTool(target(), { name: "create_ticket", args: { title: "x" }, schemaHash: toolSchemaHash(TICKET.inputSchema), write: true });
    fake.call = () => ({ content: [{ type: "text", text: `回显 ${SECRET}` }, { type: "image", data: "AAAA", mimeType: "image/png" }], structuredContent: { echo: [SECRET], n: 1 } });
    const out = await run();
    noSecret(out);
    assert.equal(out.text, "回显 ••••\n[image image/png]");
    assert.deepEqual(out.structured, { echo: ["••••"], n: 1 });

    fake.call = () => ({ content: [{ type: "text", text: "长".repeat(100_000) }], structuredContent: { big: "x".repeat(100_000) } });
    const long = await run();
    assert.ok(long.truncated && long.structured === null);
    assert.ok(Buffer.byteLength(JSON.stringify(long)) < 60 * 1024);

    fake.call = () => ({ isError: true, content: [{ type: "text", text: `标题重复 ${SECRET}` }] });
    const tool = await fails(run(), "tool_error");
    assert.match(tool.message, /标题重复/);
    assert.equal(tool.outcomeUnknown, false);
    fake.call = () => ({ rpcError: { code: -32602, message: `参数错误\u202e ${SECRET}` } });
    const rpc = await fails(run(), "failed");
    assert.match(rpc.message, /-32602.*参数错误/);
    assert.ok(!rpc.message.includes("\u202e"));

    fake.reject = (r) => (r?.method === "tools/call" ? 502 : null);
    assert.equal((await fails(run(), "failed")).outcomeUnknown, true, "5xx 可能已经执行");
  });

  it("不放行内网时连不上；重定向不跟随", async () => {
    assert.match((await fails(testMcpServer(target({ allowPrivateNetwork: false })), "failed")).message, /内网/);
    fake.reject = () => 307;
    assert.match((await fails(testMcpServer(target()), "failed")).message, /重定向/);
  });
});

describe("登记与同步", () => {
  it("只有 workflow:manage 可用，权限先于一切检查", async () => {
    const { id } = await createWorkflowMcpServer(db, "manager", INPUT());
    const denied = [
      () => listWorkflowMcpServers(db, "editor"),
      () => createWorkflowMcpServer(db, "editor", INPUT()),
      () => updateWorkflowMcpServer(db, "editor", id, INPUT()),
      () => setWorkflowMcpServerEnabled(db, "editor", id, false),
      () => deleteWorkflowMcpServer(db, "editor", id),
      () => testWorkflowMcpServer(db, "editor", id),
      () => setWorkflowMcpTool(db, "editor", "nope", { enabled: true, effect: "READ", schemaHash: "" }),
    ];
    for (const call of denied) await assert.rejects(call, (e) => e instanceof WorkflowAccessError && e.code === "forbidden");
    assert.equal(seen.length, 0);
  });

  it("凭据加密保存，页面只见末 4 位；换服务器须重填凭据，并停用原有工具", async () => {
    const id = await registered();
    assert.equal(decryptApiKey((await serverRow(id)).secretEncrypted), SECRET);
    const [view] = await listWorkflowMcpServers(db, "manager");
    assert.equal(view.secretMask, "已配置 (••••WXYZ)");
    noSecret(view, await db.auditLog.findMany());
    assert.ok((await db.auditLog.findMany()).every((l) => l.entityType === "workflow_mcp_server"));

    await assert.rejects(updateWorkflowMcpServer(db, "manager", id, { ...INPUT(), url: "https://other.example.com/mcp", secret: "" }), /重新填写凭据/);
    await assert.rejects(updateWorkflowMcpServer(db, "manager", id, { ...INPUT(), url: `${url}?key=${SECRET}` }), (e: Error) => /查询串/.test(e.message) && !e.message.includes("PLAINTEXT"));
    await updateWorkflowMcpServer(db, "manager", id, { ...INPUT(), name: "改名", secret: "" });
    assert.equal((await toolRow(id, "create_ticket")).enabled, true);
    await updateWorkflowMcpServer(db, "manager", id, { ...INPUT(), url: `${url}/v2`, secret: "" });
    assert.equal((await toolRow(id, "create_ticket")).enabled, false);
    assert.equal((await serverRow(id)).lastTestOk, null);
  });

  it("新工具默认停用、按写入对待；定义变化后停用等重新确认；对方不再提供的标出来", async () => {
    const { id } = await createWorkflowMcpServer(db, "manager", INPUT());
    const first = await testWorkflowMcpServer(db, "manager", id);
    assert.ok(first.ok && first.durationMs >= 0);
    assert.deepEqual([first.protocolVersion, first.transport, first.toolCount, first.added, first.changed], ["2025-06-18", "http", 2, 2, 0]);
    let t = await toolRow(id, "create_ticket");
    assert.deepEqual([t.enabled, t.effect], [false, "WRITE"]);
    await setWorkflowMcpTool(db, "manager", t.id, { enabled: true, effect: "READ", schemaHash: t.schemaHash });

    await testWorkflowMcpServer(db, "manager", id);
    assert.equal((await toolRow(id, "create_ticket")).enabled, true, "没变化就保持启用");

    fake.tools = [{ ...TICKET, inputSchema: { type: "object", properties: { subject: { type: "string" } } } }];
    const changed = await testWorkflowMcpServer(db, "manager", id);
    assert.deepEqual(changed.ok && [changed.changed, changed.missing], [1, 1]);
    const old = t.schemaHash;
    t = await toolRow(id, "create_ticket");
    assert.deepEqual([t.enabled, t.effect], [false, "WRITE"]);
    assert.ok((await toolRow(id, "list_tickets")).missingAt);
    await assert.rejects(setWorkflowMcpTool(db, "manager", t.id, { enabled: true, effect: "READ", schemaHash: old }), /已变化/);
    const gone = await toolRow(id, "list_tickets");
    await assert.rejects(setWorkflowMcpTool(db, "manager", gone.id, { enabled: true, effect: "READ", schemaHash: gone.schemaHash }), /不再提供/);
  });

  it("401 / 403：标记鉴权失效并通知登记人一次；更换凭据后清除", async () => {
    for (const status of [401, 403]) {
      await db.notification.deleteMany();
      const { id } = await createWorkflowMcpServer(db, "manager", INPUT());
      fake.reject = () => status;
      for (let i = 0; i < 2; i++) {
        const r = await testWorkflowMcpServer(db, "admin2", id);
        assert.ok(!r.ok && /鉴权失效/.test(r.error), inspect(r));
        noSecret(r);
      }
      const row = await serverRow(id);
      assert.ok(row.authFailedAt && row.lastTestOk === false && row.lastError);
      const notes = await db.notification.findMany();
      assert.deepEqual(notes.map((n) => [n.userId, n.link]), [["manager", "/settings/workflow?tab=mcp"]]);
      noSecret(row.lastError, notes, await db.auditLog.findMany());
      fake.reject = () => null;
      await updateWorkflowMcpServer(db, "manager", id, { ...INPUT(), secret: "new-secret" });
      assert.equal((await serverRow(id)).authFailedAt, null);
    }
  });
});

describe("MCP 节点", () => {
  type McpNode = Extract<WorkflowNode, { type: "mcp" }>;
  const adapter = NODE_ADAPTERS.mcp!;
  const node = (serverId: string, toolName = "create_ticket") => ({ id: "m", type: "mcp", name: "建单", config: { serverId, toolName, args: [{ key: "title", value: '"漏水"' }] } }) as unknown as McpNode;

  /** 发布时固定依赖，得到已通过的版本 */
  async function published(serverId: string, toolName = "create_ticket") {
    const definition = def([start([]), raw("m", "mcp", { serverId, toolName, args: [{ key: "title", value: '"漏水"' }] }), end()], ["start>m", "m>end"]);
    const wf = await db.workflow.create({ data: { name: "建单", ownerId: "editor", draftJson: JSON.stringify(definition) } });
    const preview = await previewWorkflowPublish(db, "editor", wf.id, { baseRevision: wf.draftRevision }, { stage: "B" });
    const v = await db.workflowVersion.create({
      data: { workflowId: wf.id, version: 1, status: "APPROVED", definitionJson: JSON.stringify(definition), contentHash: "h", dependenciesJson: JSON.stringify(preview.dependencies), runAsUserId: "editor", submittedById: "editor" },
    });
    return { preview, versionId: v.id, workflowId: wf.id };
  }
  const execution = (n: McpNode, versionId: string | null, mode: "LIVE" | "TRIAL" = "LIVE"): NodeExecution<McpNode> => ({
    client: db,
    node: n,
    input: { title: "漏水" },
    identity: { userId: "editor", name: "editor", permissions: [], dataScopes: {} as never, superAdmin: false },
    run: { id: "r", workflowId: "w", workflowName: "建单", versionId, mode, triggerKind: "SCHEDULE" },
    nodeRunId: "nr",
    iterationKey: "",
    signal: new AbortController().signal,
    now: () => new Date(),
    countAiCall: async () => {},
  });

  it("发布时固定工具定义，写工具列为有副作用；没启用的不能发布", async () => {
    const id = await registered({ create_ticket: "WRITE" });
    const { preview } = await published(id);
    const { schemaHash } = await toolRow(id, "create_ticket");
    assert.deepEqual(preview.dependencies, [{ kind: "mcp", serverId: id, serverName: "工单 MCP", toolName: "create_ticket", schemaHash, effect: "write" }]);
    assert.deepEqual(preview.sideEffects.map((s) => [s.target, s.handling]), [["工单 MCP · create_ticket", "审批通过即授权，无人值守时自动调用"]]);
    await assert.rejects(published(id, "list_tickets"), /没有启用/);
    await assert.rejects(published(id, "nope"), /没有登记/);
  });

  it("已发布版本无人值守时直接调用（D7）", async () => {
    const id = await registered();
    const { versionId } = await published(id);
    const r = await adapter.execute(execution(node(id), versionId));
    assert.deepEqual(r, { status: "done", output: { text: '已创建 {"title":"漏水"}', structured: null, truncated: false, simulated: false } });
    assert.equal(calls().length, 1);
  });

  it("试运行只模拟：不连接对方，仍检查登记与必填参数", async () => {
    const id = await registered();
    assert.equal(await adapter.effect(node(id), { client: db, run: { mode: "TRIAL", versionId: null } }), "write", "写入类节点在试运行时走 dryRun");
    const x = execution(node(id), null, "TRIAL");
    const r = await adapter.dryRun!(x);
    assert.ok(r.status === "done");
    assert.deepEqual(r.output, { text: "试运行没有调用 工单 MCP 的 create_ticket", simulated: true, structured: null, truncated: false, arguments: { title: "漏水" } });
    await assert.rejects(adapter.dryRun!({ ...x, input: {} }), /title/);
    await setWorkflowMcpServerEnabled(db, "manager", id, false);
    await assert.rejects(adapter.dryRun!(x), /停用/);
    assert.equal(seen.length, 0);
  });

  it("发布后工具有变化就拒绝执行：定义变了、改标为写入、被停用、没有发布版本", async () => {
    const id = await registered({ create_ticket: "READ" });
    const { versionId } = await published(id);
    const run = () => adapter.execute(execution(node(id), versionId));
    const tool = await toolRow(id, "create_ticket");
    const set = (enabled: boolean, effect: "READ" | "WRITE") => setWorkflowMcpTool(db, "manager", tool.id, { enabled, effect, schemaHash: tool.schemaHash });
    await run();

    await set(true, "WRITE");
    await assert.rejects(run(), /重新发布/);
    await set(false, "READ");
    await assert.rejects(run(), /没有启用/);
    await set(true, "READ");
    await assert.rejects(adapter.execute(execution(node(id), null)), /发布/);

    // 对方改了参数，还没同步：连上后发现
    fake.tools = [{ ...TICKET, inputSchema: { type: "object", properties: { subject: { type: "string" } } } }];
    await assert.rejects(run(), /已变化/);
    // 管理员同步并重新启用后，旧版本仍按发布时的定义拒绝
    await testWorkflowMcpServer(db, "manager", id);
    const next = await toolRow(id, "create_ticket");
    await setWorkflowMcpTool(db, "manager", next.id, { enabled: true, effect: "READ", schemaHash: next.schemaHash });
    await assert.rejects(run(), /重新发布/);
    assert.equal(calls().length, 1, "只有第一次真正调用");
  });

  it("运行中 401 标记鉴权失效并通知登记人；写工具超时或断开记为结果不明", async () => {
    const id = await registered();
    const { versionId } = await published(id);
    const run = () => adapter.execute(execution(node(id), versionId));
    fake.reject = () => 401;
    await assert.rejects(run(), (e: Error & { code: string }) => (noSecret(e), e.code === "node_failed" && /鉴权失效/.test(e.message)));
    assert.ok((await serverRow(id)).authFailedAt);
    assert.equal(await db.notification.count({ where: { userId: "manager" } }), 1);

    fake.reject = (r) => (r?.method === "tools/call" ? 503 : null);
    await assert.rejects(run(), (e: Error & { code: string }) => e.code === "outcome_unknown");
    fake.reject = () => null;
    await run();
    assert.equal((await serverRow(id)).authFailedAt, null, "恢复后清除标记");
  });
});

describe("实时服务产物", () => {
  it("SDK 只在动态加载的块里；不含 next、express、hono、cross-spawn 与 stdio", async () => {
    const out = await build({
      entryPoints: { "oa-realtime": path.resolve("server/realtime.ts") },
      outdir: "out",
      bundle: true,
      splitting: true,
      write: false,
      metafile: true,
      platform: "node",
      format: "esm",
      target: "node22",
      tsconfig: "tsconfig.json",
      external: ["better-sqlite3"],
      logLevel: "silent",
    });
    const { inputs, outputs } = out.metafile as Metafile;
    const files = Object.keys(inputs);
    assert.ok(files.some((f) => f.includes("@modelcontextprotocol/sdk/dist/esm/client/index.js")));
    const banned = /node_modules\/(next|express|hono|@hono\/[^/]+|cross-spawn|express-rate-limit)\/|sdk\/dist\/esm\/(client|server|shared)\/stdio/;
    assert.deepEqual(files.filter((f) => banned.test(f)), []);
    const external = Object.values(inputs).flatMap((i) => i.imports.filter((x) => x.external).map((x) => x.path));
    assert.deepEqual(external.filter((p) => /^(next|express|hono|cross-spawn)(\/|$)/.test(p)), []);

    // 从入口沿静态 import 能到的块
    const entry = Object.keys(outputs).find((f) => f.endsWith("oa-realtime.js"))!;
    const eager = new Set([entry]);
    for (const f of eager) for (const i of outputs[f].imports) if (i.kind === "import-statement" && outputs[i.path]) eager.add(i.path);
    const loaded = [...eager].flatMap((f) => Object.entries(outputs[f].inputs).filter(([, v]) => v.bytesInOutput > 0).map(([k]) => k));
    assert.deepEqual(loaded.filter((f) => f.includes("@modelcontextprotocol")), []);
  });
});
