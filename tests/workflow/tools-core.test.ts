// 工单 202：给网关、REST 与 MCP 共用的工具内核。摘要有大小上限且不含正文，凭据不返回，补丁按修订号加锁
import "./setup-db";
import assert from "node:assert/strict";
import { before, beforeEach, describe, it } from "node:test";
import { encryptApiKey } from "@/lib/ai/secret";
import { db } from "@/lib/db";
import { WorkflowAccessError } from "@/lib/workflow/server/access";
import { WorkflowDefinitionError, saveWorkflowDraft } from "@/lib/workflow/server/definitions";
import {
  HIDDEN,
  SUMMARY_MAX_CHARS,
  WorkflowPatchError,
  getWorkflowNode,
  getWorkflowRunTool,
  listWorkflowRunsTool,
  patchWorkflowDraft,
  summarizeWorkflow,
  validateWorkflowTool,
} from "@/lib/workflow/server/tools";
import { redactText } from "@/lib/workflow/server/tools/redact";
import { assertLinearTime } from "../linear-time";
import { ACTION_MODULES } from "@/lib/workflow/core/action-modules";
import legacy from "./fixtures/legacy-action.json";
import { ai, cond, def, end, raw, set, start, type RawEdge, type RawNode } from "./core/helpers";

const PERMS = ["workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const WF = "wf1";
const DRAFT = def([start(), set("a", "nodes.start.count + 1"), end("nodes.a.v")], ["start>a", "a>end"]);
const REV = 3;

before(async () => {
  for (const id of ["owner", "editor", "viewer", "outsider", "manager"]) {
    await db.role.create({ data: { id: `role-${id}`, key: `k-${id}`, name: id, permissions: JSON.stringify(id === "manager" ? ["workflow:manage", "workflow:view"] : PERMS), permVersion: 2 } });
    await db.user.create({ data: { id, email: `${id}@x.test`, name: id, passwordHash: "h", roleId: `role-${id}` } });
  }
  await db.workflowConnection.create({ data: { id: "crm", name: "客户系统", baseUrl: "https://crm.internal.test/api", authKind: "BEARER", secretEncrypted: encryptApiKey("plainwordsecret"), allowedMethodsJson: '["GET","POST"]', allowedPathPrefixesJson: '["/"]', createdById: "owner" } });
});
beforeEach(async () => {
  await db.workflow.deleteMany();
  await db.workflow.create({ data: { id: WF, name: "周报汇总", ownerId: "owner", draftJson: JSON.stringify(DRAFT), draftRevision: REV, members: { create: [{ userId: "editor", role: "EDITOR" }, { userId: "viewer", role: "VIEWER" }] } } });
});

const row = () => db.workflow.findUniqueOrThrow({ where: { id: WF } });
const put = (definition: unknown, name = "周报汇总") => db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(definition), name } });
const caught = (p: Promise<unknown>) => p.then(() => assert.fail("应当失败"), (e: unknown) => e);
/** 调用方能看到的全部内容 */
const face = (e: unknown) => {
  assert.ok(e instanceof WorkflowAccessError || e instanceof WorkflowDefinitionError, String(e));
  return { name: e.name, code: e.code, status: e instanceof WorkflowAccessError ? e.status : null, message: e.message };
};

function big(nodeCount: number, edgeCount: number, idOf: (i: number) => string, name: string) {
  const nodes: RawNode[] = Array.from({ length: nodeCount }, (_, i) => ({ ...set(idOf(i)), name }));
  const edges: RawEdge[] = [];
  for (let gap = 1; edges.length < edgeCount; gap++) for (let i = 0; i + gap < nodeCount && edges.length < edgeCount; i++) edges.push({ id: `e${edges.length}`, source: idOf(i), target: idOf(i + gap) });
  return { schemaVersion: 1, nodes, edges };
}

describe("summarizeWorkflow", () => {
  it("返回元数据、版本与节点清单，连线带出口", async () => {
    await put(def([start(), cond("c"), set("a"), end()], ["start>c", "c:yes>a", "c:else>end", "a>end"]));
    const s = await summarizeWorkflow(db, "viewer", WF);
    assert.deepEqual([s.id, s.name, s.status, s.draftRevision, s.publishedVersion, s.pendingVersion, s.readable], [WF, "周报汇总", "draft", REV, null, null, true]);
    assert.deepEqual(s.nodes[0], { id: "start", type: "start", label: "start" });
    assert.deepEqual(s.edges, ["start>c", "c:yes>a", "c:else>end", "a>end"]);
    assert.deepEqual(s.total, { nodes: 4, edges: 4 });
    assert.equal(s.truncated, false);
    assert.deepEqual(s.triggers, { total: 0, enabled: 0 });
  });

  it("100 个节点、200 条边、超长名称：不超过上限，节点与连线一个不少", async () => {
    for (const name of ["很长的名称".repeat(40), '"\\\n'.repeat(66), "😀".repeat(100)]) {
      await put(big(100, 200, (i) => `node_${i}`, name), name);
      const s = await summarizeWorkflow(db, "owner", WF);
      const json = JSON.stringify(s);
      assert.ok(json.length <= SUMMARY_MAX_CHARS && SUMMARY_MAX_CHARS === 12_000, String(json.length));
      assert.deepEqual(JSON.parse(json), s);
      assert.deepEqual([s.nodes.length, s.edges.length, s.truncated], [100, 200, false]);
      assert.ok(json.isWellFormed(), "不能把一个字切成两半");
    }
  });

  it("业务节点带 module；旧节点的摘要与以前逐字节相同；100 个业务节点、200 条边仍不超过上限", async () => {
    await put(legacy.definition);
    assert.equal(JSON.stringify((await summarizeWorkflow(db, "viewer", WF)).nodes), legacy.summaryNodes);

    const draft = big(100, 200, (i) => `calendar_${i}`, "很长的名称".repeat(40));
    draft.nodes = draft.nodes.map((n, i) => ({ ...n, type: "action", config: { module: ACTION_MODULES[i % 7], actionKey: "", args: [] } }));
    await put(draft);
    const s = await summarizeWorkflow(db, "owner", WF);
    assert.ok(JSON.stringify(s).length <= SUMMARY_MAX_CHARS, String(JSON.stringify(s).length));
    assert.deepEqual([s.nodes.length, s.edges.length, s.truncated], [100, 200, false]);
    assert.deepEqual(s.nodes.slice(0, 7).map((n) => n.module), [...ACTION_MODULES]);
  });

  it("编号也极长，或节点远超发布上限：仍不超过，并说明没有列全", async () => {
    const long = (i: number) => `n${i}_`.padEnd(64, "x");
    for (const [n, e, name] of [[100, 200, "名".repeat(200)], [900, 1500, "名"]] as const) {
      await put(big(n, e, long, name));
      const s = await summarizeWorkflow(db, "owner", WF);
      assert.ok(JSON.stringify(s).length <= SUMMARY_MAX_CHARS);
      assert.deepEqual([s.truncated, s.total], [true, { nodes: n, edges: e }]);
      assert.ok(s.nodes.length >= 90, String(s.nodes.length));
    }
  });

  it("不含提示词、表达式、请求内容与凭据，名称里的凭据也遮住", async () => {
    const http = raw("h", "http", { connectionId: "crm", method: "POST", url: "/x?api_key=URLKEY123", headers: [{ key: "Authorization", value: "Bearer HEADERTOKEN1" }], body: "BODYTEXT" });
    await put(def([start(), { ...ai("p", "PROMPTTEXT"), name: "用 sk-abcdefghijklmnop1234 调用" }, http, set("a", "'EXPRTEXT'"), end()], ["start>p", "p>h", "h>a", "a>end"]));
    const json = JSON.stringify(await summarizeWorkflow(db, "owner", WF));
    for (const secret of ["PROMPTTEXT", "URLKEY123", "HEADERTOKEN1", "BODYTEXT", "EXPRTEXT", "sk-abcdef", "crm.internal", "plainwordsecret"]) assert.ok(!json.includes(secret), secret);
  });

  it("草稿无法识别时仍给元数据", async () => {
    await db.workflow.update({ where: { id: WF }, data: { draftJson: '{"schemaVersion":99}' } });
    const s = await summarizeWorkflow(db, "owner", WF);
    assert.deepEqual([s.readable, s.nodes, s.edges], [false, [], []]);
  });
});

describe("getWorkflowNode", () => {
  it("返回完整配置与两侧连线的编号", async () => {
    const r = await getWorkflowNode(db, "viewer", WF, "a");
    assert.deepEqual(r, { workflowId: WF, draftRevision: REV, node: { id: "a", type: "transform", name: "a", config: DRAFT.nodes[1].config }, incoming: [{ id: "e0", source: "start" }], outgoing: [{ id: "e1", target: "end" }], hidden: false });
  });

  it("凭据与连接的地址都遮住，引用与普通内容保留", async () => {
    const headers = [
      { key: "Authorization", value: "Bearer HEADERTOKEN1" },
      { key: "X-Api-Key", value: "short" },
      { key: "X-Auth-Token", value: "{{ nodes.start.topic }}" },
      { key: "X-Trace", value: "keep-me" },
    ];
    const body = '{"password":"hunter2","note":"plainwordsecret","to":"https://crm.internal.test/api/users","title":"周报"}';
    await put(def([start(), raw("h", "http", { connectionId: "crm", method: "POST", url: "/x?page=2&access_token=URLKEY123", headers, body }), end()], ["start>h", "h>end"]));
    const { node, hidden } = await getWorkflowNode(db, "owner", WF, "h");
    const json = JSON.stringify(node);
    for (const secret of ["HEADERTOKEN1", "short", "hunter2", "plainwordsecret", "crm.internal", "URLKEY123"]) assert.ok(!json.includes(secret), secret);
    for (const kept of ["{{ nodes.start.topic }}", "keep-me", "周报", "/x?page=2", '"connectionId":"crm"']) assert.ok(json.includes(kept), kept);
    assert.equal(hidden, true);
  });

  it("参数里写死的凭据遮住，引用保留", async () => {
    await put(def([start(), raw("m", "mcp", { serverId: "s", toolName: "t", args: [{ key: "password", value: "'hunter2'" }, { key: "pin_secret", value: "123456" }, { key: "token", value: "nodes.start.topic" }] }), end()], ["start>m", "m>end"]));
    const { node } = await getWorkflowNode(db, "owner", WF, "m");
    assert.deepEqual((node.config as { args: { value: string }[] }).args.map((a) => a.value), [HIDDEN, HIDDEN, "nodes.start.topic"]);
  });

  it("节点不存在时说明是哪个", async () => {
    assert.deepEqual(face(await caught(getWorkflowNode(db, "owner", WF, "zz"))).message, "节点「zz」不存在");
  });
});

describe("遮蔽文字里的凭据", () => {
  for (const [text, secret] of [
    ["用 https://bob:s3cret@db.test/x 登录", "s3cret"],
    ["curl -H 'Authorization: Bearer abc123def456'", "abc123def456"],
    ["Cookie: sid=abc; other=def", "sid=abc"],
    ["const apiKey = 'k-1234';", "k-1234"],
    ["DB_PASSWORD=hunter2 run", "hunter2"],
    ["password: hunter2", "hunter2"],
    ["SELECT 1 WHERE secret = 'zz9'", "zz9"],
    ["密码：Hunter2!", "Hunter2!"],
    ["ghp_abcdefghijklmnopqrst", "ghp_abcdef"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF123", "eyJzdWIi"],
    ["-----BEGIN RSA PRIVATE KEY-----\nProc-Type: 4,ENCRYPTED\n\nMIIB\n-----END RSA PRIVATE KEY-----", "MIIB"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----", "MIIE"],
  ]) it(text.slice(0, 30), () => {
    assert.ok(!redactText(text).includes(secret), redactText(text));
    assert.ok(redactText(text).includes(HIDDEN));
  });
  it("普通内容不动", () => {
    for (const text of ["写一份周报，说明 token 用量", "Basic understanding", "Bearer {{ nodes.a.token }}", "password: {{ inputs.password }}", "const token = getToken();", "密码至少 8 位", "{{ nodes.start.topic }}"]) assert.equal(redactText(text), text);
  });
  it("很长的内容也是线性时间", async () => {
    for (const unit of ["a-", "secret=", "://", "eyJabcdefgh.", "bearer ", "-----BEGIN PRIVATE KEY-----", "password='"]) await assertLinearTime(`redactText ${unit}`, redactText, (n) => unit.repeat(n), 8000);
  });
});

const rename = (name: string) => [{ op: "update_node", id: "a", set: { name } }];

describe("patchWorkflowDraft", () => {
  it("写入并返回变更摘要；用 restore 可以原样还原", async () => {
    const ops = [
      { op: "remove_edge", id: "e1" },
      { op: "add_node", node: { ...ai("p", "PROMPTTEXT"), position: undefined } },
      { op: "add_edge", source: "a", target: "p" },
      { op: "add_edge", source: "p", target: "end" },
      { op: "update_node", id: "a", set: { name: "加一", config: { fields: [{ key: "v", type: { type: "number" }, value: "2" }] } } },
    ];
    const { result, restore } = await patchWorkflowDraft(db, "editor", WF, { baseRevision: REV, ops });
    assert.deepEqual(result, {
      workflowId: WF,
      baseRevision: REV,
      draftRevision: REV + 1,
      changes: {
        added: [{ id: "p", type: "ai", label: "p" }],
        removed: [],
        updated: [{ id: "a", type: "transform", label: "加一", fields: ["name", "config.fields"] }],
        addedEdges: [{ id: "edge_1", source: "a", target: "p" }, { id: "edge_2", source: "p", target: "end" }],
        removedEdges: [{ id: "e1", source: "a", target: "end" }],
      },
    });
    assert.ok(!JSON.stringify(result).includes("PROMPTTEXT"));
    assert.equal((await row()).draftRevision, REV + 1);
    await saveWorkflowDraft(db, "editor", WF, restore);
    assert.deepEqual(JSON.parse((await row()).draftJson), DRAFT);
  });

  it("修订号对不上不写入", async () => {
    const was = await row();
    for (const baseRevision of [REV - 1, REV + 1]) assert.equal(face(await caught(patchWorkflowDraft(db, "editor", WF, { baseRevision, ops: rename("x") }))).code, "draft_conflict");
    for (const baseRevision of [1.5, NaN, "3" as unknown as number]) assert.equal(face(await caught(patchWorkflowDraft(db, "editor", WF, { baseRevision, ops: rename("x") }))).code, "invalid_input");
    assert.deepEqual(await row(), was);
  });

  it("并发的两个补丁只有一个成功", async () => {
    for (let round = 0; round < 5; round++) {
      const baseRevision = (await row()).draftRevision;
      const settled = await Promise.allSettled(["甲", "乙"].map((n) => patchWorkflowDraft(db, "editor", WF, { baseRevision, ops: rename(`${n}${round}`) })));
      const failed = settled.flatMap((r) => (r.status === "rejected" ? [face(r.reason).code] : []));
      assert.deepEqual(failed, ["draft_conflict"]);
      const winner = ["甲", "乙"][settled.findIndex((r) => r.status === "fulfilled")];
      const now = await row();
      assert.deepEqual([now.draftRevision, JSON.parse(now.draftJson).nodes[1].name], [baseRevision + 1, `${winner}${round}`]);
    }
  });

  it("任何一步不成立都不改草稿，并说明是第几步", async () => {
    const was = await row();
    const cases: [ops: unknown, op: number | null, field: string | undefined][] = [
      [[...rename("x"), { op: "remove_node", id: "zz" }], 1, "id"],
      [[...rename("x"), { op: "update_node", id: "a", set: { config: { nope: 1 } } }], 1, "config"],
      [[...rename("x"), { op: "explode" }], 1, "op"],
      ["不是列表", null, undefined],
      // 每一步都成立，合起来引用了不存在的节点
      [[...rename("x"), { op: "update_node", id: "a", set: { config: { fields: [{ key: "v", type: { type: "number" }, value: "nodes.zz.v" }] } } }], null, "config.fields.0.value"],
    ];
    for (const [ops, op, field] of cases) {
      const e = await caught(patchWorkflowDraft(db, "editor", WF, { baseRevision: REV, ops }));
      assert.ok(e instanceof WorkflowDefinitionError, String(e));
      assert.deepEqual([e.code, e instanceof WorkflowPatchError ? e.op : null, e.issues[0].field], ["invalid_definition", op, field]);
      assert.deepEqual(await row(), was);
    }
  });

  it("没有改动、把遮住的内容写回来、已归档、没有编辑权限都拒绝", async () => {
    const was = await row();
    const attempt = async (ops: unknown, user = "editor") => face(await caught(patchWorkflowDraft(db, user, WF, { baseRevision: REV, ops })));
    assert.equal((await attempt([])).code, "invalid_input");
    assert.equal((await attempt(rename("a"))).code, "invalid_input");
    assert.match((await attempt(rename(`x${HIDDEN}`))).message, /第 1 步.*遮住/);
    assert.equal((await attempt(rename("x"), "viewer")).code, "role_insufficient");
    assert.deepEqual(await row(), was);
    await db.workflow.update({ where: { id: WF }, data: { archivedAt: new Date() } });
    assert.equal((await attempt(rename("x"))).code, "archived");
  });
});

describe("validateWorkflowTool", () => {
  it("动作与模块对不上时报出来", async () => {
    await put(def([start([]), raw("x", "action", { module: "pms", actionKey: "im_list_conversations", args: [] }), end()], ["start>x", "x>end"]));
    assert.deepEqual((await validateWorkflowTool(db, "viewer", WF)).issues.map((i) => [i.code, i.nodeId, i.field]), [["module_mismatch", "x", "config.actionKey"]]);
  });
  it("没有问题", async () => {
    assert.deepEqual(await validateWorkflowTool(db, "viewer", WF), { workflowId: WF, draftRevision: REV, ok: true, issues: [] });
  });
  it("错误定位到节点与字段，适配器自己的规则也查", async () => {
    const http = raw("h", "http", { connectionId: "crm", method: "GET", url: "/x", headers: [{ key: "Authorization", value: "Bearer HEADERTOKEN1" }], body: "" });
    await put(def([start(), { ...ai("p", ""), name: "写总结" }, http, end()], ["start>p", "p>h", "h>end"]));
    const first = await validateWorkflowTool(db, "owner", WF);
    assert.deepEqual([first.ok, first.issues.map((i) => [i.nodeId, i.label, i.field, i.code])], [false, [["p", "写总结", "config.prompt", "required"], ["h", "h", "config.headers.0.key", "node_not_available"]]]);
    assert.ok(!JSON.stringify(first).includes("HEADERTOKEN1"));
  });
});

describe("运行", () => {
  beforeEach(async () => {
    const at = (i: number) => new Date(Date.UTC(2027, 0, 4, 2, i));
    for (const [i, id] of ["r1", "r2", "r3"].entries()) {
      await db.workflowRun.create({ data: { id, workflowId: WF, definitionJson: JSON.stringify(def([start(), ai("p", "PROMPTTEXT"), end()], [])), mode: "LIVE", status: i === 2 ? "FAILED" : "SUCCEEDED", error: i === 2 ? "node_failed" : null, triggerKind: "MANUAL", runAsUserId: "editor", startedById: "editor", createdAt: at(i) } });
    }
    await db.workflowNodeRun.create({ data: { id: "n1", runId: "r3", nodeId: "p", iterationKey: "", attempt: 1, status: "FAILED", startedAt: at(3), inputJson: '{"prompt":"INPUTTEXT","password":"hunter2"}', outputJson: '{"text":"OUTPUTTEXT"}', error: "node_failed: DETAILTEXT password=hunter2" } });
    await db.workflow.create({ data: { id: "other", name: "别的", ownerId: "outsider", runs: { create: { id: "theirs", definitionJson: "{}", mode: "LIVE", status: "SUCCEEDED", triggerKind: "MANUAL", runAsUserId: "outsider", startedById: "outsider" } } } });
  });

  it("列表只有元数据，可以筛选与翻页", async () => {
    const page = await listWorkflowRunsTool(db, "viewer", WF, { limit: 2 });
    assert.deepEqual(page.items.map((r) => r.id), ["r3", "r2"]);
    assert.deepEqual(page.items[0], { id: "r3", mode: "LIVE", trigger: "MANUAL", retryOfId: null, status: "FAILED", paused: false, startedBy: "editor", createdAt: "2027-01-04T02:02:00.000Z", startedAt: null, finishedAt: null });
    assert.deepEqual((await listWorkflowRunsTool(db, "viewer", WF, { limit: 2, cursor: page.nextCursor })).items.map((r) => r.id), ["r1"]);
    assert.deepEqual((await listWorkflowRunsTool(db, "manager", WF, { status: "FAILED" })).items.map((r) => r.id), ["r3"]);
    assert.doesNotMatch(JSON.stringify(page), /TEXT/);
    for (const bad of [{ status: "NOPE" }, { trigger: "NOPE" }, { limit: 0 }, { limit: 51 }, { cursor: "x" }, { from: "昨天" }]) assert.equal(face(await caught(listWorkflowRunsTool(db, "viewer", WF, bad))).code, "invalid_input", JSON.stringify(bad));
  });

  it("所有者、查看者与 workflow:manage 只看得到元数据；读节点数据被拒", async () => {
    for (const user of ["owner", "viewer", "manager"]) {
      const run = await getWorkflowRunTool(db, user, WF, "r3");
      assert.deepEqual([run.status, run.error, run.payload, run.nodes], ["FAILED", "node_failed", false, null]);
      assert.doesNotMatch(JSON.stringify(run), /TEXT|hunter2/);
      assert.equal(face(await caught(getWorkflowRunTool(db, user, WF, "r3", { nodeRunId: "n1" }))).code, "payload_forbidden");
    }
  });

  it("发起人看得到节点，指定节点才给输入输出，其中的凭据遮住", async () => {
    const run = await getWorkflowRunTool(db, "editor", WF, "r3");
    assert.equal(run.payload, true);
    assert.deepEqual(run.nodes, [{ nodeRunId: "n1", nodeId: "p", iterationKey: "", attempt: 1, status: "FAILED", durationMs: null, error: { code: "node_failed", message: `DETAILTEXT password=${HIDDEN}` } }]);
    assert.doesNotMatch(JSON.stringify(run), /PROMPTTEXT|INPUTTEXT|OUTPUTTEXT/);
    const { node } = await getWorkflowRunTool(db, "editor", WF, "r3", { nodeRunId: "n1" });
    assert.deepEqual(node, { nodeRunId: "n1", expired: false, input: { prompt: "INPUTTEXT", password: HIDDEN }, output: { text: "OUTPUTTEXT" } });
  });

  it("别的流程的运行与不存在的运行一样", async () => {
    const missing = face(await caught(getWorkflowRunTool(db, "editor", WF, "gone")));
    assert.deepEqual(face(await caught(getWorkflowRunTool(db, "editor", WF, "theirs"))), missing);
    // 两边都看得到，但不属于这个流程
    await db.workflowMember.create({ data: { workflowId: "other", userId: "editor", role: "VIEWER" } });
    assert.deepEqual(face(await caught(getWorkflowRunTool(db, "editor", WF, "theirs"))), missing);
    assert.deepEqual([missing.code, missing.status], ["not_found", 404]);
  });
});

describe("看不到的流程与不存在的流程", () => {
  const tools: Record<string, (user: string, id: string) => Promise<unknown>> = {
    summary: (u, id) => summarizeWorkflow(db, u, id),
    node: (u, id) => getWorkflowNode(db, u, id, "a"),
    missingNode: (u, id) => getWorkflowNode(db, u, id, "zz"),
    patch: (u, id) => patchWorkflowDraft(db, u, id, { baseRevision: REV, ops: rename("x") }),
    badPatch: (u, id) => patchWorkflowDraft(db, u, id, { baseRevision: -1.5, ops: "x" }),
    validate: (u, id) => validateWorkflowTool(db, u, id),
    runs: (u, id) => listWorkflowRunsTool(db, u, id, {}),
    badRuns: (u, id) => listWorkflowRunsTool(db, u, id, { limit: 0 }),
    run: (u, id) => getWorkflowRunTool(db, u, id, "gone"),
  };
  for (const [name, call] of Object.entries(tools)) {
    it(name, async () => {
      const hidden = face(await caught(call("outsider", WF)));
      assert.deepEqual(hidden, face(await caught(call("outsider", "no-such"))));
      assert.deepEqual([hidden.code, hidden.status], ["not_found", 404]);
    });
  }
});
