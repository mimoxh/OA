// 工单 112：HTTP 节点的非 2xx 状态码分支，以及试运行的模拟状态码与正文。连接真实的本机假服务
import "./setup-db";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { EditorContext, type EditorContextValue } from "@/components/workflow/canvas/context";
import { FieldNode } from "@/components/workflow/canvas/fields";
import { HttpBranchFields } from "@/components/workflow/canvas/http-branch-fields";
import { db } from "@/lib/db";
import { createWorkflowConnection } from "@/lib/workflow/connect/connections";
import type { WorkflowNode } from "@/lib/workflow/core/types";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { outletsOf } from "@/lib/workflow/editor/node-catalog";
import { updateNode } from "@/lib/workflow/editor/operations";
import { parseNodeError } from "@/lib/workflow/run-errors";
import { createWorkflowRun } from "@/lib/workflow/server/engine";
import { matchStatusBranch } from "@/lib/workflow/server/nodes/http";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { runWorkflowTick } from "@/lib/workflow/server/runner";
import { ai, brief, def, each, end, issuesOf, num, raw, set, start, str, type RawNode } from "./core/helpers";

const NOW = new Date("2027-01-04T02:00:00Z");
const SECRET = "tok-PLAINTEXT-abcdefWXYZ";

type Handler = (res: http.ServerResponse, headers: http.IncomingHttpHeaders) => void;
let calls = 0;
let handler: Handler;
const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(body));
};
const reply = (status: number, body: unknown = { code: status }): Handler => (res) => json(res, status, body);
const server = http.createServer(async (req, res) => {
  res.on("error", () => {});
  await req.resume().toArray();
  calls++;
  handler(res, req.headers);
});

let conn = "";
let version = "";
before(async () => {
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  for (const [id, perms] of Object.entries({ worker: ["workflow:view", "workflow:edit", "workflow:run"], manager: ["workflow:manage"] })) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(perms), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
  await db.workflow.create({ data: { id: "wf", name: "同步工单", ownerId: "worker", enabled: true } });
  version = (await db.workflowVersion.create({ data: { workflowId: "wf", version: 1, definitionJson: "{}", contentHash: "h", status: "APPROVED", runAsUserId: "worker", submittedById: "worker" } })).id;
  conn = (
    await createWorkflowConnection(db, "manager", {
      name: "工单系统",
      baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
      authKind: "BEARER",
      authName: "",
      secret: SECRET,
      allowPrivateNetwork: true,
      allowedMethods: ["GET", "POST"],
      allowedPathPrefixes: ["/tickets"],
    })
  ).id;
});
after(() => {
  server.closeAllConnections();
  return new Promise((r) => server.close(r));
});
beforeEach(async () => {
  calls = 0;
  handler = reply(200);
  await db.workflowRun.deleteMany();
  await db.notification.deleteMany();
});

// ───────────── 流程 ─────────────

const RULES = [
  { id: "client", status: "4xx" },
  { id: "missing", status: "404" },
];
type Config = { method?: string; url?: string; statusBranches?: { id: string; status: string }[]; simulation?: { status: number; body: string } };
const call = (config: Config = {}, parentId?: string) => raw("h", "http", { connectionId: conn || "c1", method: "GET", url: "/tickets", headers: [], body: "", ...config }, parentId);
const EXITS = ["start>h", "h>ok", "h:missing>missing_step", "h:client>client_step", "h:else>other", "ok>end", "missing_step>end", "client_step>end", "other>end"];
/** 每个出口接一个节点，看走到了哪个 */
const branched = (config: Config = {}, edges = EXITS) => def([start([]), call({ statusBranches: RULES, ...config }), set("ok"), set("missing_step"), set("client_step"), set("other"), end("nodes.h.status")], edges);
const plain = (config: Config = {}) => def([start([]), call(config), end("nodes.h.status")], ["start>h", "h>end"]);

async function run(definition: { nodes: RawNode[] }, mode: "LIVE" | "TRIAL" = "LIVE", input: unknown = {}) {
  const { id } = await createWorkflowRun(db, {
    workflowId: "wf",
    versionId: mode === "TRIAL" ? null : version,
    definitionJson: JSON.stringify(definition),
    mode,
    triggerKind: mode === "TRIAL" ? "MANUAL" : "SCHEDULE",
    runAsUserId: "worker",
    startedById: "worker",
    input: input as never,
  });
  await runWorkflowTick(db, NOW);
  const row = await db.workflowRun.findUniqueOrThrow({ where: { id }, include: { nodeRuns: true } });
  const node = (nodeId: string, iterationKey = "") => row.nodeRuns.find((n) => n.nodeId === nodeId && n.iterationKey === iterationKey);
  return {
    status: row.status,
    code: row.error,
    node,
    took: ["ok", "missing_step", "client_step", "other"].filter((n) => node(n)?.status === "SUCCEEDED").join(),
    output: (nodeId = "h") => JSON.parse(node(nodeId)?.outputJson ?? "null"),
    error: parseNodeError(node("h")?.error ?? null),
  };
}

describe("matchStatusBranch", () => {
  it("精确状态码优先于范围，与书写顺序无关；都不匹配走「其他」", () => {
    const rules = [...RULES, { id: "server", status: "5xx" }];
    assert.deepEqual([404, 400, 499, 500, 503].map((s) => matchStatusBranch(s, rules)), ["missing", "client", "client", "server", "server"]);
    assert.equal(matchStatusBranch(404, [...rules].reverse()), "missing");
    assert.deepEqual([matchStatusBranch(500, RULES), matchStatusBranch(404, []), matchStatusBranch(404, [{ id: "a", status: "" }])], ["else", "else", "else"]);
  });
});

describe("旧的 HTTP 节点不受影响", () => {
  // 在加入状态码分支之前的代码上算出来的
  const OLD_HASH = "1252e2c83087353e64c59f89d2114fc8df039bab43d59a76f4c3d6d69261d527";
  it("定义哈希不变，也不多出口", () => {
    const h = raw("h", "http", { connectionId: "c1", method: "GET", url: "/tickets", headers: [{ key: "X-Source", value: "oa" }], body: "" });
    const parsed = validateDefinition(def([start([]), h, end("nodes.h.status")], ["start>h", "h>end"]), { mode: "publish" });
    assert.ok(parsed.ok);
    assert.equal(definitionHash(parsed.definition), OLD_HASH);
    assert.deepEqual(outletsOf(parsed.definition.nodes[1]), [{ id: null, label: null }]);
  });

  it("非 2xx 仍然失败并通知，报错不带响应内容", async () => {
    handler = reply(404, { detail: "内部信息" });
    const r = await run(plain());
    assert.deepEqual([r.status, r.code, r.error?.message], ["FAILED", "node_failed", "对方返回 HTTP 404"]);
    assert.equal(await db.notification.count(), 1);
  });

  it("没开启时不能从状态码出口连线", () => {
    assert.deepEqual(issuesOf(def([start([]), call(), end()], ["start>h", "h:else>end"])).map((i) => i.code), ["invalid_edge"]);
  });
});

describe("保存与发布时的检查", () => {
  const dup = (statuses: string[]) => branched({ statusBranches: statuses.map((status, i) => ({ id: ["missing", "client", "third"][i], status })) });
  it("重复的状态码在保存时拦截，没填的不算重复", () => {
    assert.deepEqual(brief(dup(["404", "4xx", "404"])), ["h|config.statusBranches.2.status|duplicate_key"]);
    assert.deepEqual(brief(dup(["4xx", "4xx"])), ["h|config.statusBranches.1.status|duplicate_key"]);
    assert.deepEqual(brief(dup(["", ""])), []);
    assert.deepEqual(brief(branched({ statusBranches: [...RULES, { id: "client", status: "500" }] })), ["h|config.statusBranches.2.id|duplicate_key"]);
  });

  it("只接受 400–599 与 4xx、5xx；出口名不能占用「其他」", () => {
    for (const status of ["200", "2xx", "302", "600", "40", "4x4", "abc"]) assert.deepEqual(brief(dup([status, "4xx"])), ["h|config.statusBranches.0.status|invalid_schema"], status);
    assert.ok(brief(branched({ statusBranches: [...RULES, { id: "else", status: "500" }] })).length);
  });

  it("发布前每个出口都要连线，状态码要填", () => {
    const publish = { mode: "publish" } as const;
    assert.deepEqual(brief(branched(), publish), []);
    const without = (edge: string) => issuesOf(branched({}, EXITS.filter((e) => e !== edge)), publish).filter((i) => i.nodeId === "h").map((i) => i.message);
    assert.deepEqual(without("h:missing>missing_step"), ["状态码「404」没有连线"]);
    assert.deepEqual(without("h:else>other"), ["「其他」没有连线"]);
    assert.deepEqual(without("h>ok"), ["「成功」没有连线"]);
    assert.ok(brief(dup(["", "4xx"]), publish).includes("h|config.statusBranches.0.status|required"));
    assert.deepEqual(brief(branched({}, EXITS.filter((e) => e !== "h:else>other"))), [], "草稿可以没接完");
  });

  it("只在某个出口后执行的节点，汇合后引用须给备用值", () => {
    const d = (value: string) => {
      const x = branched();
      return { ...x, nodes: x.nodes.map((n) => (n.id === "end" ? end(value) : n)) };
    };
    assert.deepEqual(brief(d("nodes.ok.v"), { mode: "publish" }), ["end|config.outputs.0.value|needs_default"]);
    assert.deepEqual(brief(d("nodes.h.body"), { mode: "publish" }), []);
  });

  it("模拟状态码：3xx 等收不到的值在保存时拦截，没填的在试运行前拦截", () => {
    const at = (status: number, mode: "draft" | "trial") => brief(branched({ simulation: { status, body: "" } }), { mode });
    assert.deepEqual([at(404, "trial"), at(204, "trial"), at(0, "draft")], [[], [], []]);
    assert.deepEqual(at(0, "trial"), ["h|config.simulation.status|required"]);
    for (const s of [100, 302, 600]) assert.deepEqual(at(s, "draft"), ["h|config.simulation.status|invalid_schema"]);
  });
});

describe("不可信标记", () => {
  const system = (node: RawNode, via = "nodes.h.body") => {
    const a = ai("a");
    return def([start([]), node, set("t", via, str), { ...a, config: { ...a.config, system: "{{ nodes.t.v }}" } }, end()], ["start>h", "h>t", "t>a", "a>end"]);
  };
  it("开启分支后响应内容不能进入系统提示词，转手的也不行；状态码可以", () => {
    assert.deepEqual(brief(system(call({ statusBranches: [] }))), ["a|config.system|untrusted_system"]);
    assert.deepEqual(brief(system(call({ statusBranches: [] }), "nodes.h.contentType")).filter((x) => x.endsWith("untrusted_system")), ["a|config.system|untrusted_system"]);
    assert.ok(!brief(system(call({ statusBranches: [] }), "nodes.h.status")).some((x) => x.endsWith("untrusted_system")));
  });
  it("没开启的旧节点照旧", () => assert.deepEqual(brief(system(call())), []));
});

describe("运行时走分支", () => {
  it("2xx 走成功出口；404 走精确规则，其余 4xx 走范围，5xx 走「其他」；都不算失败、不通知", async () => {
    for (const [status, took] of [[201, "ok"], [404, "missing_step"], [422, "client_step"], [500, "other"]] as const) {
      handler = reply(status);
      const r = await run(branched());
      assert.deepEqual([r.status, r.took, r.output()], ["SUCCEEDED", took, { status, contentType: "application/json", body: { code: status } }], `${status} ${r.error?.message}`);
    }
    assert.equal(await db.notification.count(), 0);
  });

  it("写请求的 4xx 也走分支，只发一次", async () => {
    handler = reply(404);
    const r = await run(branched({ method: "POST" }));
    assert.deepEqual([r.status, r.took, calls], ["SUCCEEDED", "missing_step", 1]);
  });

  it("GET 遇 429、503 先重试 2 次，仍失败才进入分支；重试成功走成功出口", async () => {
    handler = reply(429);
    const r = await run(branched());
    assert.deepEqual([r.took, calls], ["client_step", 3]);
    calls = 0;
    handler = (res) => json(res, calls < 3 ? 503 : 200, {});
    assert.deepEqual([(await run(branched())).took, calls], ["ok", 3]);
  });

  it("写请求遇 502、504 仍是结果不明，写了规则也不进入分支；GET 的 502 进入分支", async () => {
    const rules = [...RULES, { id: "gateway", status: "502" }, { id: "server", status: "5xx" }];
    const edges = [...EXITS, "h:gateway>other", "h:server>other"];
    for (const status of [502, 504]) {
      calls = 0;
      handler = reply(status);
      const r = await run(branched({ method: "POST", statusBranches: rules }, edges));
      assert.deepEqual([r.status, r.code, r.took, calls], ["FAILED", "outcome_unknown", "", 1]);
    }
    handler = reply(502);
    assert.equal((await run(branched({ statusBranches: rules }, edges))).took, "other");
  });

  it("连不上对方没有状态码，仍然失败", async () => {
    handler = (res) => void res.destroy();
    const r = await run(branched());
    assert.deepEqual([r.status, r.code, r.took], ["FAILED", "node_failed", ""]);
  });

  it("循环体里每一轮各走各的分支", async () => {
    handler = (res) => json(res, calls === 1 ? 404 : 200, {});
    const step = (id: string) => set(id, "1", num, "l");
    const d = def([start([{ key: "xs", type: { type: "array", items: num } }]), each("l", "nodes.start.xs", "nodes.h.status"), call({ statusBranches: [RULES[1]] }, "l"), step("ok"), step("missing_step"), end("nodes.l.results")], ["start>l", "l>end", "h>ok", "h:missing>missing_step"]);
    const r = await run(d, "LIVE", { xs: [1, 2] });
    assert.deepEqual(r.output("end"), { out: [404, 200] });
    assert.deepEqual([r.node("missing_step", "0")?.status, r.node("ok", "0")?.status, r.node("missing_step", "1")?.status, r.node("ok", "1")?.status], ["SUCCEEDED", "SKIPPED", "SKIPPED", "SUCCEEDED"]);
  });
});

describe("非 2xx 响应体的限制", () => {
  it("超过 64 KB 或 2 MB 时失败，不进入分支；报错不说请求成功", async () => {
    handler = reply(404, "x".repeat(65 * 1024));
    const large = await run(branched());
    assert.deepEqual([large.status, large.code, large.took], ["FAILED", "payload_too_large", ""]);
    assert.match(large.error!.message, /HTTP 404.*64 KB/);
    assert.doesNotMatch(large.error!.message, /成功/);
    handler = reply(404, "x".repeat(2 * 1024 * 1024 + 1));
    const huge = await run(branched());
    assert.deepEqual([huge.status, huge.took], ["FAILED", ""]);
    assert.match(huge.error!.message, /超过 2 MB/);
  });

  it("回显的凭据替换掉", async () => {
    handler = (res, headers) => json(res, 404, { got: headers.authorization });
    const r = await run(branched());
    assert.deepEqual(r.output().body, { got: "Bearer ***" });
  });
});

describe("试运行的模拟响应", () => {
  it("写请求按模拟的状态码走各分支，不发出请求", async () => {
    for (const [status, took] of [[200, "ok"], [404, "missing_step"], [400, "client_step"], [500, "other"]] as const) {
      const r = await run(branched({ method: "POST", simulation: { status, body: '{"reason":"不存在"}' } }), "TRIAL");
      assert.deepEqual([r.status, r.took, r.output()], ["SUCCEEDED", took, { simulated: true, status, contentType: "application/json", body: { reason: "不存在" } }]);
    }
    assert.equal(calls, 0);
  });

  it("没填模拟响应时：写请求仍按 200 模拟，GET 真实请求", async () => {
    const write = await run(branched({ method: "POST" }), "TRIAL");
    assert.deepEqual([write.took, write.output(), calls], ["ok", { simulated: true, status: 200, contentType: null, body: null }, 0]);
    handler = reply(404);
    const read = await run(branched(), "TRIAL");
    assert.deepEqual([read.took, read.output().simulated, calls], ["missing_step", undefined, 1]);
  });

  it("GET 可以改为模拟，不请求也不重试；正文不是 JSON 时按文字，空正文为 null", async () => {
    const text = await run(branched({ simulation: { status: 429, body: "太频繁" } }), "TRIAL");
    assert.deepEqual([text.took, text.output()], ["client_step", { simulated: true, status: 429, contentType: "text/plain", body: "太频繁" }]);
    const empty = await run(branched({ simulation: { status: 404, body: "" } }), "TRIAL");
    assert.deepEqual([empty.output(), calls], [{ simulated: true, status: 404, contentType: null, body: null }, 0]);
  });

  it("与正式运行的结果一致：没开启分支时非 2xx 失败，写请求 502 为结果不明，正文超限失败，地址照样检查", async () => {
    const trial = async (d: { nodes: RawNode[] }) => {
      const r = await run(d, "TRIAL");
      return [r.status, r.code];
    };
    assert.deepEqual(await trial(plain({ simulation: { status: 404, body: "" } })), ["FAILED", "node_failed"]);
    assert.deepEqual(await trial(branched({ method: "POST", simulation: { status: 502, body: "" } })), ["FAILED", "outcome_unknown"]);
    assert.deepEqual(await trial(branched({ simulation: { status: 404, body: "x".repeat(65 * 1024) } })), ["FAILED", "payload_too_large"]);
    assert.deepEqual(await trial(branched({ url: "/admin", simulation: { status: 404, body: "" } })), ["FAILED", "node_failed"]);
    assert.equal(calls, 0);
  });

  it("正式运行不理会模拟响应", async () => {
    const r = await run(branched({ simulation: { status: 404, body: "" } }));
    assert.deepEqual([r.took, r.output().simulated, calls], ["ok", undefined, 1]);
  });
});

describe("画布", () => {
  type HttpNode = Extract<WorkflowNode, { type: "http" }>;
  const node = (config: Config) => call(config) as unknown as HttpNode;

  it("开启后列出成功、各状态码与其他；改状态码不断开连线，删规则或关闭才去掉", () => {
    assert.deepEqual(outletsOf(node({ statusBranches: [...RULES, { id: "x", status: "" }] })), [
      { id: null, label: "成功" },
      { id: "client", label: "4xx" },
      { id: "missing", label: "404" },
      { id: "x", label: "未填状态码" },
      { id: "else", label: "其他" },
    ]);
    const parsed = validateDefinition(branched(), { mode: "draft" });
    assert.ok(parsed.ok);
    const left = (config: Config) => updateNode(parsed.definition, node(config)).edges.filter((e) => e.source === "h").map((e) => e.sourceHandle ?? null);
    assert.deepEqual(left({ statusBranches: [RULES[0], { id: "missing", status: "410" }] }), [null, "missing", "client", "else"]);
    assert.deepEqual(left({ statusBranches: [RULES[0]] }), [null, "client", "else"]);
    assert.deepEqual(left({}), [null]);
  });

  const render = (config: Config, issues: EditorContextValue["issues"] = []) =>
    renderToStaticMarkup(createElement(EditorContext.Provider, { value: { issues, canEdit: true } as unknown as EditorContextValue }, createElement(FieldNode.Provider, { value: "h" }, createElement(HttpBranchFields, { config: node(config).config, onChange: () => {} }))));

  it("配置区：关闭时只有开关；开启后列出规则、不通知的提示与重复报错", () => {
    const off = render({});
    assert.ok(off.includes("按状态码分支") && !off.includes("失败通知") && !off.includes("添加状态码"));
    const on = render({ statusBranches: RULES }, [{ code: "duplicate_key", nodeId: "h", field: "config.statusBranches.1.status", message: "状态码「404」重复" }]);
    for (const text of ["非 2xx 不再算运行失败，也不会触发失败通知", 'value="404"', "添加状态码", "状态码「404」重复"]) assert.ok(on.includes(text), text);
    assert.ok(!on.includes("502"));
    assert.ok(render({ method: "POST", statusBranches: RULES }).includes("502"));
  });

  it("模拟响应：勾选后填状态码与正文，说明按方法区分", () => {
    assert.ok(render({}).includes("默认真实请求"));
    const on = render({ method: "POST", simulation: { status: 404, body: "没有" } });
    for (const text of ["模拟状态码", 'value="404"', "模拟正文", "没有"]) assert.ok(on.includes(text), text);
  });
});
