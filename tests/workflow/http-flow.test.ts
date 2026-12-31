// PRJ001-31 B3：HTTP 节点（白名单、重试、结果不明、脱敏、试运行）、并行汇聚策略与循环上限。连接真实的本机假服务
import "./setup-db";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, beforeEach, describe, it } from "node:test";
import { build } from "esbuild";
import { db } from "@/lib/db";
import { createWorkflowConnection, setWorkflowConnectionEnabled } from "@/lib/workflow/connect/connections";
import type { WorkflowConnectionInput } from "@/lib/workflow/connect/connections-shared";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { NODE_ADAPTERS } from "@/lib/workflow/server/nodes";
import { LEASE_MS, runWorkflowTick } from "@/lib/workflow/server/runner";
import { getWorkflowRunNode } from "@/lib/workflow/server/runs";
import { waitUntil } from "../wait";
import { cond, def, each, end, num, raw, set, start, str, until, type RawNode } from "./core/helpers";

const NOW = new Date("2027-01-04T02:00:00Z");
const at = (ms: number) => new Date(NOW.getTime() + ms);
const SECRET = "tok-PLAINTEXT-abcdefWXYZ";

// ───────────── 假服务 ─────────────

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
type Handler = (req: Seen, res: http.ServerResponse) => void;
let seen: Seen[] = [];
let handlers: Record<string, Handler> = {};
const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
const server = http.createServer(async (req, res) => {
  res.on("error", () => {});
  let body = "";
  for await (const c of req) body += c;
  const s = { method: req.method!, url: req.url!, headers: req.headers, body };
  seen.push(s);
  const handler = handlers[req.url!.split("?")[0]];
  if (handler) handler(s, res);
  else json(res, 200, { ok: true });
});
let baseUrl = "";

const connect = (over: Partial<WorkflowConnectionInput> = {}) =>
  createWorkflowConnection(db, "manager", {
    name: "工单系统",
    baseUrl: `${baseUrl}/v1`,
    authKind: "BEARER",
    authName: "",
    secret: SECRET,
    allowPrivateNetwork: true,
    allowedMethods: ["GET", "POST", "DELETE"],
    allowedPathPrefixes: ["/tickets"],
    ...over,
  }).then((c) => c.id);
let conn = "";
let version = "";

before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const users = { owner: ["workflow:view", "workflow:edit", "workflow:run"], worker: ["workflow:view", "workflow:edit", "workflow:run"], manager: ["workflow:manage"] };
  for (const [id, perms] of Object.entries(users)) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
  await db.appSetting.upsert({ where: { key: "workflow" }, create: { key: "workflow", enabled: true }, update: { enabled: true } });
  await db.workflow.create({ data: { id: "wf", name: "同步工单", ownerId: "owner", enabled: true, members: { create: { userId: "worker", role: "EDITOR" } } } });
  version = (await db.workflowVersion.create({ data: { workflowId: "wf", version: 1, definitionJson: "{}", contentHash: "h", status: "APPROVED", runAsUserId: "worker", submittedById: "worker" } })).id;
});
after(() => {
  server.closeAllConnections();
  return new Promise((r) => server.close(r));
});
beforeEach(async () => {
  seen = [];
  handlers = {};
  await db.workflowRun.deleteMany();
  await db.workflowConnection.deleteMany();
  conn = await connect();
});

// ───────────── 流程 ─────────────

const xs = [{ key: "xs", type: { type: "array", items: num } }];

type HttpConfig = { method?: string; url?: string; headers?: { key: string; value: string }[]; body?: string; connectionId?: string };
const call = (id: string, config: HttpConfig = {}, parentId?: string) => raw(id, "http", { connectionId: conn, method: "GET", url: "/tickets", headers: [], body: "", ...config }, parentId);
/** 失败后其他分支继续的汇聚节点 */
const lenient = (node: RawNode): RawNode => ({ ...node, onBranchFailure: "continue" });
const line = (node: RawNode, value = "", fields: Parameters<typeof start>[0] = []) => def([start(fields), node, end(value)], [`start>${node.id}`, `${node.id}>end`]);

type Extra = { input?: unknown; mode?: "LIVE" | "TRIAL"; triggerKind?: string; versionId?: string | null };
async function enqueue(definition: { nodes: RawNode[] }, { input = {}, mode = "LIVE", triggerKind = "SCHEDULE", versionId = version }: Extra = {}) {
  const run = { workflowId: "wf", versionId: mode === "TRIAL" ? null : versionId, definitionJson: JSON.stringify(definition), mode, triggerKind, runAsUserId: "worker", startedById: "worker", input };
  return (await createWorkflowRun(db, run)).id;
}
async function result(id: string) {
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: { orderBy: { attempt: "asc" } } } });
  const node = (nodeId: string, iterationKey = "") => row.nodeRuns.findLast((n) => n.nodeId === nodeId && n.iterationKey === iterationKey);
  return {
    id,
    row,
    node,
    status: row.status,
    code: row.error,
    output: (nodeId = "end", iter = "") => JSON.parse(node(nodeId, iter)?.outputJson ?? "null"),
    error: (nodeId: string, iter = "") => parseNodeError(node(nodeId, iter)?.error ?? null),
  };
}
async function run(definition: { nodes: RawNode[] }, extra?: Extra) {
  const id = await enqueue(definition, extra);
  await runWorkflowTick(db, NOW);
  return result(id);
}

/** 执行到节点 h 已开始、没有结果时进程消失 */
async function crashed(definition: { nodes: RawNode[] }, h: { status: string; error?: string }) {
  const id = await enqueue(definition);
  await db.workflowRun.update({ where: { id }, data: { status: "RUNNING", startedAt: at(-90_000), leaseToken: "dead", lockedUntil: at(-1) } });
  await db.workflowNodeRun.updateMany({ where: { runId: id, nodeId: "start" }, data: { status: "SUCCEEDED", outputJson: "{}", durationMs: 0 } });
  await db.workflowNodeRun.create({ data: { runId: id, nodeId: "h", inputJson: JSON.stringify({ connectionId: conn, method: "POST", path: "/tickets", headers: {}, body: "" }), startedAt: at(-80_000), ...h } });
  await runWorkflowTick(db, NOW);
  await runWorkflowTick(db, at(LEASE_MS * 2));
  return result(id);
}

describe("HTTP 节点：请求与白名单", () => {
  it("GET：带连接的认证与幂等键，JSON 响应可被后续节点引用；路径里的变量按一段编码", async () => {
    handlers["/v1/tickets/a%2Fb%3Fx%3D1"] = (_s, res) => json(res, 200, { title: "停电" });
    const r = await run(line(call("h", { url: "/tickets/{{ nodes.start.id }}?q={{ nodes.start.id }}" }), "nodes.h.body.title", [{ key: "id", type: str }]), { input: { id: "a/b?x=1" } });
    assert.equal(r.status, "SUCCEEDED", r.node("h")?.error ?? "");
    assert.deepEqual(r.output(), { out: "停电" });
    assert.deepEqual(r.output("h"), { status: 200, contentType: "application/json", body: { title: "停电" } });
    assert.equal(seen[0].url, "/v1/tickets/a%2Fb%3Fx%3D1?q=a%2Fb%3Fx%3D1");
    assert.equal(seen[0].headers.authorization, `Bearer ${SECRET}`);
    assert.match(String(seen[0].headers["idempotency-key"]), /^[\w-]{16,}$/);
  });

  it("已发布版本的无人值守运行：POST 直接执行，JSON 请求体自动标注类型", async () => {
    handlers["/v1/tickets"] = (_s, res) => json(res, 201, { id: 7 });
    const r = await run(line(call("h", { method: "POST", body: '{"title":{{ json(nodes.start.t) }}}', headers: [{ key: "X-Trace", value: "t1" }] }), "nodes.h.body.id", [{ key: "t", type: str }]), { input: { t: '引号"换行\n' } });
    assert.deepEqual([r.status, r.output()], ["SUCCEEDED", { out: 7 }]);
    assert.deepEqual([seen.length, seen[0].method, JSON.parse(seen[0].body), seen[0].headers["content-type"], seen[0].headers["x-trace"]], [1, "POST", { title: '引号"换行\n' }, "application/json", "t1"]);
  });

  it("正式运行没有对应的已通过版本：有副作用的请求不发出，GET 不受影响", async () => {
    const pending = await db.workflowVersion.create({ data: { workflowId: "wf", version: 2, definitionJson: "{}", contentHash: "h", runAsUserId: "worker", submittedById: "worker" } });
    for (const versionId of [null, pending.id]) {
      const r = await run(line(call("h", { method: "POST" })), { versionId });
      assert.deepEqual([r.status, r.code, seen.length], ["FAILED", "permission_denied", 0]);
    }
    assert.equal((await run(line(call("h")), { versionId: null })).status, "SUCCEEDED");
  });

  it("跳出路径前缀、方法不在白名单、连接停用或不存在：不发请求", async () => {
    const escapes = ["/tickets/../admin", "/tickets/%2e%2e/admin", "/tickets/%252e%252e/admin", "/admin", "//evil.test/tickets", "/ticketsX", "/tickets\\..\\admin", "https://evil.test/tickets"];
    for (const url of escapes) {
      const r = await run(line(call("h", { url })));
      assert.deepEqual([r.status, r.error("h")?.code, r.node("h")?.attempt], ["FAILED", "node_failed", 1], url);
    }
    const byValue = await run(line(call("h", { url: "/tickets/{{ nodes.start.id }}/x" }), "", [{ key: "id", type: str }]), { input: { id: ".." } });
    assert.match(byValue.error("h")!.message, /不在连接.*允许的范围内/);
    assert.match((await run(line(call("h", { method: "PUT" })))).error("h")!.message, /不允许 PUT/);
    assert.match((await run(line(call("h", { connectionId: "ghost" })))).error("h")!.message, /连接不存在/);
    await setWorkflowConnectionEnabled(db, "manager", conn, false);
    assert.match((await run(line(call("h")))).error("h")!.message, /已停用/);
    assert.equal(seen.length, 0);
  });

  it("内网地址没有放行时拦截", async () => {
    await db.workflowConnection.update({ where: { id: conn }, data: { allowPrivateNetwork: false } });
    const r = await run(line(call("h")));
    assert.deepEqual([r.status, seen.length], ["FAILED", 0]);
    assert.match(r.error("h")!.message, /已拦截/);
  });

  it("没选连接、自填凭据或系统请求头、重复的请求头、GET 带请求体：运行前拒绝", async () => {
    const bad: HttpConfig[] = [
      { connectionId: undefined },
      ...["Authorization", "cookie", "X-Api-Key", "Idempotency-Key", "Host", "bad name"].map((key) => ({ headers: [{ key, value: "x" }] })),
      { headers: [{ key: "X-A", value: "1" }, { key: "x-a", value: "2" }] },
      { body: "x" },
    ];
    for (const config of bad) assert.equal((await run(line(call("h", config)))).code, "invalid_definition", JSON.stringify(config));
    assert.equal(seen.length, 0);
  });

  it("请求体声明为 JSON 但不合法：不发请求", async () => {
    const r = await run(line(call("h", { method: "POST", body: "{oops", headers: [{ key: "Content-Type", value: "application/json" }] })));
    assert.match(r.error("h")!.message, /不是合法的 JSON/);
    assert.equal(seen.length, 0);
  });
});

describe("HTTP 节点：重试与结果不明", () => {
  const failTimes = (n: number, status: number | "reset"): Handler => {
    let left = n;
    return (_s, res) => {
      if (left-- <= 0) return json(res, 200, { ok: true });
      if (status === "reset") res.destroy();
      else json(res, status, { error: "忙" });
    };
  };

  it("GET 遇到 429、503、连接中断最多重试 2 次，沿用同一个幂等键", async () => {
    // 四种情况放在同一次运行里并行，只等一轮退避
    const cases = { a: failTimes(2, 429), b: failTimes(2, 503), c: failTimes(2, "reset"), d: failTimes(9, 503) };
    const ids = Object.keys(cases);
    for (const [id, handler] of Object.entries(cases)) handlers[`/v1/tickets/${id}`] = handler;
    const r = await run(def([start([]), ...ids.map((id) => call(id, { url: `/tickets/${id}` })), lenient(end())], ids.flatMap((id) => [`start>${id}`, `${id}>end`])));
    assert.deepEqual(ids.map((id) => r.node(id)?.status), ["SUCCEEDED", "SUCCEEDED", "SUCCEEDED", "FAILED"]);
    assert.match(r.error("d")!.message, /503/);
    const keys = ids.map((id) => seen.filter((s) => s.url.endsWith(id)).map((s) => s.headers["idempotency-key"]));
    assert.deepEqual(keys.map((k) => [k.length, new Set(k).size]), ids.map(() => [3, 1]));
    assert.equal(new Set(keys.flat()).size, 4, "不同节点的幂等键不同");
  });

  it("GET 的其他错误状态不重试", async () => {
    handlers["/v1/tickets"] = failTimes(9, 500);
    assert.equal((await run(line(call("h")))).code, "node_failed");
    assert.equal(seen.length, 1);
  });

  it("POST 发出后连接中断或网关报错：结果不明，只发一次，之后轮询也不重发", async () => {
    for (const status of ["reset", 502, 504] as const) {
      seen = [];
      handlers["/v1/tickets"] = failTimes(1, status);
      const r = await run(line(call("h", { method: "POST" })));
      await runWorkflowTick(db, at(LEASE_MS * 2));
      assert.deepEqual([r.status, r.code, r.error("h")?.code, seen.length], ["FAILED", "outcome_unknown", "outcome_unknown", 1], String(status));
    }
  });

  it("POST 得到明确的拒绝、或根本没连上：按普通失败处理，同样不重试", async () => {
    for (const status of [400, 429, 503]) {
      seen = [];
      handlers["/v1/tickets"] = failTimes(1, status);
      assert.equal((await run(line(call("h", { method: "POST" })))).code, "node_failed");
      assert.equal(seen.length, 1);
    }
    const closed = http.createServer();
    await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
    const { port } = closed.address() as AddressInfo;
    await new Promise((r) => closed.close(r));
    const offline = await connect({ name: "离线", baseUrl: `http://127.0.0.1:${port}` });
    assert.equal((await run(line(call("h", { method: "POST", connectionId: offline })))).code, "node_failed");
  });

  it("执行器崩溃：没有结果的 POST 标为结果不明，不重发；GET 重做", async () => {
    const post = await crashed(line(call("h", { method: "POST" })), { status: "RUNNING" });
    assert.deepEqual([post.status, post.code, seen.length], ["FAILED", "outcome_unknown", 0]);
    const get = await crashed(line(call("h")), { status: "RUNNING" });
    assert.deepEqual([get.status, get.node("h")?.attempt, seen.length], ["SUCCEEDED", 2, 1]);
  });

  it("节点已记为失败、运行还没收尾时崩溃：接手后直接收尾，不重发", async () => {
    const r = await crashed(line(call("h", { method: "POST" })), { status: "FAILED", error: "outcome_unknown: 结果不明" });
    assert.deepEqual([r.status, r.code, r.node("h")?.attempt, seen.length], ["FAILED", "outcome_unknown", 1, 0]);
  });

  it("循环里每一轮的幂等键不同", async () => {
    const r = await run(def([start(xs), each("l", "nodes.start.xs"), call("h", { method: "POST" }, "l"), end()], ["start>l", "l>end"]), { input: { xs: [1, 2] } });
    assert.equal(r.status, "SUCCEEDED");
    assert.equal(new Set(seen.map((s) => s.headers["idempotency-key"])).size, 2);
  });

  it("响应超过 2 MB 中断；响应超过节点上限也失败", async () => {
    let closed = false;
    handlers["/v1/tickets"] = (_s, res) => {
      res.on("close", () => (closed = true));
      const chunk = Buffer.alloc(256 * 1024, 97);
      const pump = () => {
        while (!res.destroyed && res.write(chunk));
        if (!res.destroyed) res.once("drain", pump);
      };
      pump();
    };
    const r = await run(line(call("h")));
    assert.deepEqual([r.status, seen.length], ["FAILED", 1]);
    assert.match(r.error("h")!.message, /超过 2 MB/);
    await waitUntil(() => closed, "连接已断开");
    handlers["/v1/tickets"] = (_s, res) => json(res, 200, "x".repeat(65 * 1024));
    assert.equal((await run(line(call("h")))).code, "payload_too_large");
  });
});

describe("HTTP 节点：凭据与试运行", () => {
  it("对方回显凭据时也不会出现在输入、输出、报错与日志里", async () => {
    const logged: string[] = [];
    const original = { log: console.log, error: console.error, warn: console.warn };
    for (const k of ["log", "error", "warn"] as const) console[k] = (...a: unknown[]) => void logged.push(a.map(String).join(" "));
    try {
      handlers["/v1/tickets"] = (s, res) => json(res, 200, { [String(s.headers.authorization)]: [s.headers.authorization, `x${SECRET}y`] });
      assert.equal((await run(line(call("h")))).status, "SUCCEEDED");
      handlers["/v1/tickets"] = (s, res) => json(res, 400, { error: s.headers.authorization });
      assert.equal((await run(line(call("h")))).status, "FAILED");
      const basic = await connect({ name: "基本", authKind: "BASIC", authName: "bot", secret: "p@ss-PLAINTEXT" });
      handlers["/v1/tickets"] = (s, res) => {
        res.writeHead(200, { "Content-Type": "text/plain" });
        res.end(`${s.headers.authorization} ${Buffer.from(String(s.headers.authorization).slice(6), "base64")}`);
      };
      const r = await run(line(call("h", { connectionId: basic })));
      assert.equal(r.output("h").body, "Basic *** bot:***");
    } finally {
      Object.assign(console, original);
    }
    const stored = JSON.stringify([await db.workflowRun.findMany({ include: { nodeRuns: true } }), await db.auditLog.findMany(), await db.notification.findMany(), logged]);
    for (const secret of [SECRET, "p@ss-PLAINTEXT", Buffer.from("bot:p@ss-PLAINTEXT").toString("base64")]) assert.ok(!stored.includes(secret), secret);
  });

  it("试运行：有副作用的请求只检查不发出，并标明是模拟；检查不通过照样失败；GET 真实读取", async () => {
    const r = await run(line(call("h", { method: "DELETE" }), "nodes.h.status"), { mode: "TRIAL", triggerKind: "MANUAL" });
    assert.deepEqual([r.status, r.output("h").simulated, r.output(), seen.length], ["SUCCEEDED", true, { out: 200 }, 0]);
    const denied = await run(line(call("h", { method: "DELETE", url: "/admin" })), { mode: "TRIAL", triggerKind: "MANUAL" });
    assert.deepEqual([denied.status, seen.length], ["FAILED", 0]);
    assert.equal((await run(line(call("h")), { mode: "TRIAL", triggerKind: "MANUAL" })).output("h").simulated, undefined);
    assert.equal(seen.length, 1);
  });

  it("其他阶段 B 节点还没有适配器，照旧不能运行", async () => {
    assert.ok(NODE_ADAPTERS.http);
    assert.deepEqual([NODE_ADAPTERS.mcp, NODE_ADAPTERS.skill, NODE_ADAPTERS.approval], [undefined, undefined, undefined]);
    assert.equal((await run(line(raw("m", "mcp", { serverId: "s", toolName: "t", args: [] })))).code, "node_not_available");
  });
});

describe("并行汇聚", () => {
  const OK = "/tickets/ok";
  const BAD = "/tickets/bad";
  const JOIN = '(default(nodes.a.body.ok, false) ? "a" : "-") + (default(nodes.b2.body.ok, false) ? "b" : "-")';
  beforeEach(() => {
    handlers["/v1/tickets/bad"] = (_s, res) => json(res, 400, {});
  });
  /** start → a、b → b2，汇聚到 j */
  const fork = (join: (n: RawNode) => RawNode, a = BAD, b = OK) =>
    def([start([]), call("a", { url: a }), call("b", { url: b }), call("b2", { url: OK }), join(set("j", JOIN, str)), end("nodes.j.v")], ["start>a", "start>b", "b>b2", "a>j", "b2>j", "j>end"]);

  it("所有分支都完成才汇聚", async () => {
    let finished = 0;
    for (const [i, name] of ["a", "b", "c"].entries()) handlers[`/v1/tickets/${name}`] = (_s, res) => void setTimeout(() => (finished++, json(res, 200, {})), i * 60);
    handlers["/v1/tickets/join"] = (_s, res) => json(res, 200, { finished });
    const ids = ["a", "b", "c"];
    const r = await run(def([start([]), ...ids.map((id) => call(id, { url: `/tickets/${id}` })), call("j", { url: "/tickets/join" }), end("nodes.j.body.finished")], ["j>end", ...ids.flatMap((id) => [`start>${id}`, `${id}>j`])]));
    assert.deepEqual([r.output(), seen.filter((s) => s.url.endsWith("join")).length], [{ out: 3 }, 1]);
  });

  it("任一失败即终止（默认）与其他分支继续：同一张图结果不同", async () => {
    // b 等 a 先失败，保证「终止」时 b2 还没开始
    handlers["/v1/tickets/slow"] = (_s, res) => void setTimeout(() => json(res, 200, { ok: true }), 300);
    const stop = await run(fork((n) => n, BAD, "/tickets/slow"));
    assert.deepEqual([stop.status, stop.code, stop.node("b2"), stop.node("j")], ["FAILED", "node_failed", undefined, undefined]);
    const go = await run(fork(lenient, BAD, "/tickets/slow"));
    assert.deepEqual([go.status, go.code, go.node("a")?.status, go.output()], ["SUCCEEDED", null, "FAILED", { out: "-b" }]);
  });

  it("继续策略下：失败分支的后续节点跳过；全部分支失败、或汇聚前的公共节点失败时运行失败", async () => {
    const chain = await run(fork(lenient, OK, BAD));
    assert.deepEqual([chain.status, chain.node("b2")?.status, chain.output()], ["SUCCEEDED", "SKIPPED", { out: "a-" }]);
    const all = await run(fork(lenient, BAD, BAD));
    assert.deepEqual([all.status, all.code, all.node("j")], ["FAILED", "node_failed", undefined]);
    const root = await run(def([start([]), call("r", { url: BAD }), set("a"), set("b"), lenient(set("j")), end()], ["start>r", "r>a", "r>b", "a>j", "b>j", "j>end"]));
    assert.deepEqual([root.status, root.code], ["FAILED", "node_failed"]);
  });

  it("失败的节点还有不经过汇聚的去向时，照样终止", async () => {
    const r = await run(def([start([]), call("a", { url: BAD }), set("b"), set("side"), lenient(set("j")), end()], ["start>a", "start>b", "a>j", "b>j", "a>side", "side>end", "j>end"]));
    assert.equal(r.status, "FAILED");
  });

  it("结果不明不能忽略：其他分支继续的策略下也停下", async () => {
    handlers["/v1/tickets/gone"] = (_s, res) => void res.destroy();
    const r = await run(def([start([]), call("a", { method: "POST", url: "/tickets/gone" }), set("b"), lenient(set("j")), end()], ["start>a", "start>b", "a>j", "b>j", "j>end"]));
    assert.deepEqual([r.status, r.code], ["FAILED", "outcome_unknown"]);
  });

  it("循环体内失败：循环算作失败的分支，不影响其他分支", async () => {
    const join = lenient(set("j", "default(nodes.l.count, 0) * 100 + default(nodes.b.v, 0)"));
    const r = await run(def([start(xs), each("l", "nodes.start.xs"), call("x", { url: BAD }, "l"), set("b", "5"), join, end("nodes.j.v")], ["start>l", "start>b", "l>j", "b>j", "j>end"]), { input: { xs: [1, 2] } });
    assert.deepEqual([r.status, r.node("l")?.status, r.node("x", "1"), r.output()], ["SUCCEEDED", "FAILED", undefined, { out: 5 }]);
  });

  it("崩溃后接手：已失败的分支不重做，其余继续汇聚", async () => {
    const r = await crashed(def([start([]), call("h", { method: "POST" }), set("b", "5"), lenient(set("j", "default(nodes.b.v, 0)")), end("nodes.j.v")], ["start>h", "start>b", "h>j", "b>j", "j>end"]), { status: "FAILED", error: "node_failed: 返回 400" });
    assert.deepEqual([r.status, r.output(), seen.length], ["SUCCEEDED", { out: 5 }, 0]);
  });

  it("允许失败的分支，汇聚后引用它须给备用值；公共的上游与默认策略不用", () => {
    const at = (value: string, join = lenient) => validateDefinition(def([start([]), set("r"), set("a"), set("b"), join(set("j", value)), end("nodes.j.v")], ["start>r", "r>a", "r>b", "a>j", "b>j", "j>end"]), { mode: "publish" }).issues.map((i) => i.code);
    assert.deepEqual(at("nodes.a.v"), ["needs_default"]);
    assert.deepEqual([at("default(nodes.a.v, 0)"), at("nodes.r.v"), at("nodes.a.v", (n) => n)], [[], [], []]);
  });

  it("汇聚与条件分支并存：没走的分支不算失败", async () => {
    const r = await run(def([start([]), cond("c", "false"), call("a", { url: BAD }), set("b", "2"), lenient(set("j", "default(nodes.b.v, 0)")), end("nodes.j.v")], ["start>c", "c:yes>a", "c:else>b", "a>j", "b>j", "j>end"]));
    assert.deepEqual([r.status, r.node("a")?.status, r.output()], ["SUCCEEDED", "SKIPPED", { out: 2 }]);
  });
});

describe("循环", () => {
  it("遍历 101 项报错而不是截断", async () => {
    const d = def([start(xs), each("l", "nodes.start.xs", "nodes.b.v"), set("b", "loops.l.item", num, "l"), end("nodes.l.count")], ["start>l", "l>end"]);
    const r = await run(d, { input: { xs: Array.from({ length: 101 }, (_, i) => i) } });
    assert.deepEqual([r.status, r.code, r.node("b", "0")], ["FAILED", "loop_limit", undefined]);
    assert.match(r.error("l")!.message, /101.*100/);
  });

  const w = (when: string, max: number) => def([start([]), until("w", when, max, "loops.w.index"), set("b", "1", num, "w"), end("nodes.w.count")], ["start>w", "w>end"]);
  it("条件循环：第 20 轮结束可以；还要第 21 轮则失败；配置 21 次在运行前拒绝", async () => {
    assert.deepEqual((await run(w("loops.w.index < 19", 20))).output(), { out: 20 });
    const over = await run(w("true", 20));
    assert.deepEqual([over.status, over.code, over.node("b", "19")?.status, over.node("b", "20")], ["FAILED", "loop_limit", "SUCCEEDED", undefined]);
    assert.equal((await run(w("true", 21))).code, "invalid_definition");
    assert.deepEqual((await run(w("true", 3))).output(), { out: 3 }, "自己设的次数用完是正常结束");
  });

  it("嵌套 3 层在运行前拒绝", async () => {
    const r = await run(def([start(xs), each("a", "nodes.start.xs"), each("b", "nodes.start.xs", "", "a"), each("c", "nodes.start.xs", "", "b"), set("x", "1", num, "c"), end()], ["start>a", "a>end"]), { input: { xs: [1] } });
    assert.equal(r.code, "invalid_definition");
    assert.match(r.error("c")!.message, /最多嵌套 2 层/);
  });

  it("previous 跨轮可读并落库：运行详情能看到当时的值，换执行器接手后接着用", async () => {
    const d = def([start([]), until("w", "loops.w.index < 2", 5, "nodes.b.v"), set("b", "default(loops.w.previous, 1) * 3", num, "w"), end("nodes.w.last")], ["start>w", "w>end"]);
    const r = await run(d);
    assert.deepEqual(r.output(), { out: 27 });
    const previousAt = async (iter: string) => (await getWorkflowRunNode(db, "worker", r.id, r.node("b", iter)!.id, NOW)).variables.find((v) => v.name === "loops.w")!.value;
    assert.deepEqual([await previousAt("0"), await previousAt("1"), await previousAt("2")], [{ index: 0, previous: null }, { index: 1, previous: 3 }, { index: 2, previous: 9 }]);

    // 只留下循环记录：第 0、1 轮的结果来自落库的值，而不是重新计算
    const id = await enqueue(d);
    await db.workflowRun.update({ where: { id }, data: { status: "RUNNING", startedAt: at(-90_000), leaseToken: "dead", lockedUntil: at(-1) } });
    await db.workflowNodeRun.updateMany({ where: { runId: id }, data: { status: "SUCCEEDED", outputJson: "{}", durationMs: 0 } });
    await db.workflowNodeRun.create({ data: { runId: id, nodeId: "w", status: "RUNNING", inputJson: r.node("w")!.inputJson, startedAt: at(-80_000) } });
    await runWorkflowTick(db, NOW);
    const resumed = await result(id);
    assert.deepEqual([resumed.output(), resumed.node("b", "0"), resumed.node("b", "2")?.status], [{ out: 27 }, undefined, "SUCCEEDED"]);
  });
});

it("实时服务打包后不含 next/*", async () => {
  const out = await build({ entryPoints: [path.resolve("server/realtime.ts")], bundle: true, write: false, metafile: true, platform: "node", format: "esm", packages: "external", logLevel: "silent" });
  const inputs = Object.keys(out.metafile.inputs);
  assert.ok(inputs.some((f) => f.endsWith("workflow/server/nodes/http.ts")));
  const imports = Object.values(out.metafile.inputs).flatMap((i) => i.imports.map((x) => x.path));
  assert.deepEqual(imports.filter((p) => /^next($|\/)|node_modules\/next\//.test(p)), []);
});
