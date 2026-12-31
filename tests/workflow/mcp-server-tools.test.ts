/* eslint-disable @typescript-eslint/no-explicit-any -- 断言 MCP 返回的任意 JSON */
// 工单 205：Hermes MCP Server 暴露的工作流工具，以及它与聊天工具、REST API 三个入口的一致性
import "./setup-db";
import "next/headers";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { WORKFLOW_TOOL_ACTIONS, type AiActionName } from "@/lib/ai/actions/catalog";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { setTrustPolicy } from "@/lib/ai/actions/trust";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { confirmDraft } from "@/lib/ai/drafts";
import { handleMcpHttp, issueMcpCredential, issueMcpGrant, MCP_GRANT_TTL_MS, revokeMcpGrant } from "@/lib/ai/mcp";
import { resetRateLimits } from "@/lib/ai/rate-limit";
import { AI_CAPABILITY_NAMES } from "@/lib/ai/shared";
import { loadPendingInbox } from "@/lib/ai/studio/center";
import { loadAiViewer } from "@/lib/ai/visibility";
import { SESSION_COOKIE, signSessionToken } from "@/lib/auth/token";
import { db } from "@/lib/db";
import { getOrCreateDirect } from "@/lib/im/service";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { POST as CREATE } from "@/app/api/workflow/route";
import { GET as SUMMARY } from "@/app/api/workflow/[id]/route";
import { GET as NODE } from "@/app/api/workflow/[id]/nodes/[nodeId]/route";
import { PATCH } from "@/app/api/workflow/[id]/draft/route";
import { POST as VALIDATE } from "@/app/api/workflow/[id]/validate/route";
import { POST as PUBLISH } from "@/app/api/workflow/[id]/publish/route";
import { GET as RUNS, POST as RUN } from "@/app/api/workflow/[id]/runs/route";
import { GET as RUN_DETAIL } from "@/app/api/workflow/[id]/runs/[runId]/route";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";
import { ai, def, end, set, start, type RawNode } from "./core/helpers";

let cookie = "";
Object.assign(require.cache[require.resolve("next/headers")]!.exports as object, {
  cookies: async () => ({ get: (name: string) => (name === SESSION_COOKIE && cookie ? { value: cookie } : undefined) }),
});

const WF = "wf1";
const REV = 3;
const PROMPT = "PROMPTTEXT-原提示词";
const SECRET = "sk-abcdefghijklmnop1234";
const PERMS = ["ai:use", "workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const DRAFT = def([start(), { ...ai("p", PROMPT), config: { ...(ai("p", PROMPT) as any).config, system: `key ${SECRET}` } } as RawNode, set("a", "nodes.start.count + 1"), end("nodes.a.v")], ["start>p", "p>a", "a>end"]);
const LIVE = def([{ ...start(), config: { fields: [{ key: "topic", label: "主题", type: { type: "string" }, required: true }] } } as RawNode, end("nodes.start.topic")], ["start>end"]);
const RENAME = [{ op: "update_node", id: "a", set: { name: "加一" } }];

let f: Fixture;
let key: string;
let provider: { id: string };
let profileId: string;
let bot: string;
let agentId: string;

before(async () => {
  f = await setupGateway([
    { key: "alice", perms: PERMS },
    { key: "bob", perms: PERMS },
    { key: "noflow", perms: ["ai:use"] },
    { key: "manager", perms: ["ai:use", "workflow:view", "workflow:manage"] },
  ]);
  const admin = (await loadAiViewer(db, f.ids.admin))!;
  provider = await createProvider(db, admin, createProviderSchema.parse({ name: "Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl: "http://127.0.0.1:9/v1", apiKey: ["placeholder", "x".repeat(16)].join("-") }));
  profileId = (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: provider.id, name: "default" } })).id;
  const agent = await db.$transaction((tx) =>
    createAgent(tx, admin, createAgentSchema.parse({ name: "Hermes 助手", avatarColor: "#9065b0", providerId: provider.id, hermesProfileId: profileId, visibility: "ALL", enabledTools: AI_CAPABILITY_NAMES })),
  );
  [bot, agentId] = [agent.botUserId, agent.id];
  key = (await issueMcpCredential(db, admin, profileId)).token;
});
after(() => f.close());

beforeEach(async () => {
  resetRateLimits();
  await db.aiActionDraft.deleteMany();
  await db.aiTrustPolicy.deleteMany();
  await db.workflow.deleteMany();
  await reset();
});

const reset = () => db.workflow.create({ data: { id: WF, name: "周报汇总", ownerId: f.ids.alice, draftJson: JSON.stringify(DRAFT), draftRevision: REV } });
const row = () => db.workflow.findUniqueOrThrow({ where: { id: WF } });
const share = (who = "bob", role = "EDITOR") => db.workflowMember.create({ data: { workflowId: WF, userId: f.ids[who], role } });
const live = () => db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(LIVE) } });
async function publishVersion() {
  const v = await db.workflowVersion.create({ data: { workflowId: WF, version: 1, definitionJson: JSON.stringify(LIVE), contentHash: definitionHash(LIVE as never), runAsUserId: f.ids.alice, submittedById: f.ids.alice, status: "APPROVED" } });
  await db.workflow.update({ where: { id: WF }, data: { publishedVersionId: v.id, enabled: true } });
}
async function addRun() {
  const run = await db.workflowRun.create({ data: { workflowId: WF, definitionJson: JSON.stringify(LIVE), mode: "LIVE", triggerKind: "MANUAL", status: "SUCCEEDED", runAsUserId: f.ids.alice, startedById: f.ids.alice } });
  const node = await db.workflowNodeRun.create({ data: { runId: run.id, nodeId: "end", status: "SUCCEEDED", inputJson: JSON.stringify({ q: "INPUTTEXT", password: "hunter2" }), outputJson: "{}" } });
  return { runId: run.id, nodeRunId: node.id };
}

async function grant(who = "alice", now = new Date()) {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, f.ids[who], bot));
  return (await issueMcpGrant(db, { providerId: provider.id, profileId, userId: f.ids[who], chat: { conversationId: conv.id, botUserId: bot, replyToId: null, threadRootId: null } }, now))!;
}
async function rpc(method: string, params: unknown, bearer: string | null = key) {
  const res = await handleMcpHttp(new Request("http://127.0.0.1:3000/api/ai/mcp", { method: "POST", headers: { "Content-Type": "application/json", ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) }), db);
  return { status: res.status, body: (await res.json()) as any };
}

/** 入口返回的结果。text 是原文；每次都检查不含撤销信息与明文凭据 */
type Reply = { ok: boolean; text: string; value: any };
function clean(r: Reply): Reply {
  assert.doesNotMatch(r.text, /restore|undoJson/, r.text);
  assert.ok(!r.text.includes(SECRET), r.text);
  return r;
}
async function mcp(name: string, args: Record<string, unknown> = {}, who = "alice", token?: string): Promise<Reply> {
  const { status, body } = await rpc("tools/call", { name, arguments: { ...args, oa_session: token ?? (await grant(who)) } });
  assert.equal(status, 200);
  const text = body.result.content[0].text as string;
  return clean({ ok: !body.result.isError, text, value: JSON.parse(text) });
}
async function chat(name: string, args: Record<string, unknown> = {}, who = "alice"): Promise<Reply> {
  const r = await f.call(await f.ctx(who), name, args);
  return clean({ ok: r.ok, text: JSON.stringify(r.result), value: r.result });
}
/** 同一组动作参数换成 REST 请求 */
async function rest(name: string, args: Record<string, any> = {}, who = "alice"): Promise<Reply & { status: number }> {
  cookie = await signSessionToken({ userId: f.ids[who] });
  const { workflowId: id, nodeId, runId, nodeRunId, baseRevision, ...body } = args;
  const send = async (route: any, method: string, headers: Record<string, string> = {}, query = "") => {
    const req = new NextRequest(`http://oa.test/api/workflow${query}`, { method, headers: { host: "oa.test", origin: "http://oa.test", ...headers }, ...(method === "GET" ? {} : { body: JSON.stringify(body) }) });
    const res: Response = await route(req, { params: Promise.resolve({ id, nodeId, runId }) });
    const text = await res.text();
    return clean({ ok: res.ok, text, value: JSON.parse(text) }) as Reply;
  };
  const routes: Record<string, () => Promise<Reply>> = {
    workflow_get_summary: () => send(SUMMARY, "GET"),
    workflow_get_node: () => send(NODE, "GET"),
    workflow_validate_draft: () => send(VALIDATE, "POST"),
    workflow_list_runs: () => send(RUNS, "GET"),
    workflow_get_run: () => send(RUN_DETAIL, "GET", {}, nodeRunId ? `?nodeRunId=${nodeRunId}` : ""),
    workflow_create_draft: () => send(CREATE, "POST", { "idempotency-key": `k${Math.random()}` }),
    workflow_patch_draft: () => send(PATCH, "PATCH", { "if-match": `"${baseRevision}"` }),
    workflow_submit_version: () => send(PUBLISH, "POST"),
    workflow_start_run: () => send(RUN, "POST"),
  };
  return routes[name]() as Promise<Reply & { status: number }>;
}
const ENTRIES = { 聊天: chat, REST: rest, MCP: mcp };

async function pending(r: Reply, risk: "L2" | "L3", who = "alice") {
  assert.ok(r.ok, r.text);
  assert.deepEqual([r.value.status, r.value.risk], ["pending_confirmation", risk], r.text);
  const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.value.draftId } });
  assert.deepEqual([d.status, d.executionMode, d.autoApproved], ["PENDING", risk === "L3" ? "strong" : "confirm", false]);
  assert.ok(JSON.stringify(await loadPendingInbox(db, f.ids[who])).includes(d.id), "列在 AI 协作中心");
  return d;
}

describe("鉴权", () => {
  it("连接密钥缺失或无效：401", async () => {
    for (const bearer of [null, "oamcp_nope"]) assert.equal((await rpc("tools/list", {}, bearer)).status, 401);
  });

  it("没有、伪造、过期、撤销的 oa_session：10 个工具都拒绝，什么都不写", async () => {
    const revoked = await grant();
    await revokeMcpGrant(db, revoked);
    const expired = await grant("alice", new Date(Date.now() - MCP_GRANT_TTL_MS - 1000));
    for (const token of ["", "oas_forged-forged", expired, revoked]) {
      for (const name of WORKFLOW_TOOL_ACTIONS) {
        const r = await mcp(name, { workflowId: WF, baseRevision: REV, ops: RENAME, name: "x", nodeId: "a", runId: "r" }, "alice", token);
        assert.ok(!r.ok && /会话凭据|oa_session/.test(r.value.error), `${name} ${r.text}`);
      }
    }
    assert.equal(await db.aiActionDraft.count(), 0);
    assert.equal((await row()).draftRevision, REV);
  });

  it("OA 的登录令牌不能当 oa_session 用", async () => {
    assert.equal((await mcp("workflow_list", {}, "alice", await signSessionToken({ userId: f.ids.alice }))).ok, false);
  });

  it("助手没有启用的工具不能调用", async () => {
    await db.aiAgent.update({ where: { id: agentId }, data: { enabledTools: JSON.stringify(["workflow_list"]) } });
    try {
      assert.ok((await mcp("workflow_list")).ok);
      assert.match((await mcp("workflow_patch_draft", { workflowId: WF, baseRevision: REV, ops: RENAME })).value.error, /未启用/);
      assert.equal((await rpc("tools/list", {})).body.result.tools.filter((t: any) => t.name.startsWith("workflow_")).length, 1);
    } finally {
      await db.aiAgent.update({ where: { id: agentId }, data: { enabledTools: JSON.stringify(AI_CAPABILITY_NAMES) } });
    }
  });
});

describe("工具列表", () => {
  it("包含全部 10 个工具，参数结构有效且必须带 oa_session", async () => {
    const { tools } = (await rpc("tools/list", {})).body.result;
    const mine = tools.filter((t: any) => t.name.startsWith("workflow_"));
    assert.equal(mine.length, 10);
    assert.deepEqual(mine.map((t: any) => t.name).sort(), [...WORKFLOW_TOOL_ACTIONS].sort());
    for (const { name, title, description, inputSchema: s } of mine) {
      assert.ok(title && description, name);
      assert.equal(s.type, "object", name);
      assert.equal(s.properties.oa_session.type, "string", name);
      assert.ok(s.required.includes("oa_session"), name);
      for (const r of s.required) assert.ok(s.properties[r], `${name}.${r}`);
    }
    const required = (name: string) => mine.find((t: any) => t.name === name).inputSchema.required.filter((r: string) => r !== "oa_session").sort();
    assert.deepEqual(required("workflow_patch_draft"), ["baseRevision", "ops", "workflowId"]);
    assert.deepEqual(required("workflow_create_draft"), ["name"]);
    assert.ok(mine.find((t: any) => t.name === "workflow_get_run").inputSchema.properties.nodeRunId);
  });
});

describe("读取", () => {
  it("摘要：原样返回，不缩进、不加字段，很大的流程也不超过 12000 字符", async () => {
    const nodes = Array.from({ length: 150 }, (_, i) => ({ ...set(`n${i}`, "1"), name: `很长的节点名称-${i}-`.repeat(5) }) as RawNode);
    const big = def([start(), ...nodes, end()], ["start>n0", ...nodes.slice(1).map((_, i) => `n${i}>n${i + 1}`), "n149>end"]);
    for (const draft of [DRAFT, big]) {
      await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(draft) } });
      const r = await mcp("workflow_get_summary", { workflowId: WF });
      assert.ok(r.ok, r.text);
      assert.ok(r.text.length <= 12_000, String(r.text.length));
      assert.equal(r.text, (await rest("workflow_get_summary", { workflowId: WF })).text);
      assert.equal(r.value.draftRevision, REV);
    }
  });

  it("运行详情：没有内容权限返回 payload_forbidden，本人能看且已遮蔽", async () => {
    const run = await addRun();
    const args = { workflowId: WF, ...run };
    assert.ok((await mcp("workflow_get_run", { workflowId: WF, runId: run.runId }, "manager")).ok);
    const denied = await mcp("workflow_get_run", args, "manager");
    assert.ok(!denied.ok && /payload_forbidden/.test(denied.value.error) && !denied.text.includes("INPUTTEXT"), denied.text);
    const mine = await mcp("workflow_get_run", args);
    assert.ok(mine.ok && mine.text.includes("INPUTTEXT") && !mine.text.includes("hunter2"), mine.text);
  });

  it("列表与运行记录只有看得到的", async () => {
    const { runId } = await addRun();
    assert.equal((await mcp("workflow_list")).value.total, 1);
    assert.equal((await mcp("workflow_list", {}, "bob")).value.total, 0);
    assert.equal((await mcp("workflow_list_runs", { workflowId: WF, limit: 5 })).value.items[0].id, runId);
  });
});

describe("写入", () => {
  it("新建：L2 待拍板，不直接建；确认后才建", async () => {
    const d = await pending(await mcp("workflow_create_draft", { name: "新流程" }), "L2");
    assert.equal(await db.workflow.count(), 1);
    assert.equal((await confirmDraft(db, d.id, f.ids.alice)).status, "CONFIRMED");
    assert.equal(await db.workflow.count({ where: { name: "新流程", ownerId: f.ids.alice } }), 1);
  });

  it("修改草稿：缺 baseRevision 或已冲突都拒绝，不改草稿", async () => {
    assert.match((await mcp("workflow_patch_draft", { workflowId: WF, ops: RENAME })).value.error, /baseRevision/);
    for (const baseRevision of [REV - 1, REV + 1]) assert.match((await mcp("workflow_patch_draft", { workflowId: WF, baseRevision, ops: RENAME })).value.error, /draft_conflict/);
    assert.equal((await row()).draftRevision, REV);
    assert.equal(await db.aiActionDraft.count(), 0);
  });

  it("修改独占的草稿：L1 直接执行，可撤销；回执与审计都没有原草稿", async () => {
    const r = await mcp("workflow_patch_draft", { workflowId: WF, baseRevision: REV, ops: RENAME });
    assert.deepEqual([r.ok, r.value.status, r.value.risk, r.value.data.draftRevision], [true, "executed", "L1", String(REV + 1)], r.text);
    assert.ok(!r.text.includes("PROMPTTEXT"));
    const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.value.draftId } });
    assert.deepEqual([d.source, d.agentId], ["mcp", agentId]);
    assert.ok(d.undoJson!.includes("PROMPTTEXT"));
    const seen = JSON.stringify([d.result, d.diffJson, await db.message.findUniqueOrThrow({ where: { id: d.messageId! } }), await db.auditLog.findMany({ select: { detail: true } })]);
    assert.ok(!seen.includes("PROMPTTEXT") && !seen.includes(SECRET) && !seen.includes("restore"));
    await undoActionDraft(db, d.id, f.ids.alice);
    assert.ok(!(await row()).draftJson.includes("加一"));
  });

  it("免确认不放行 MCP：共享草稿与新建都待拍板；同一条策略在聊天里仍然生效", async () => {
    await share();
    for (const actionName of ["workflow_patch_draft", "workflow_create_draft"]) await setTrustPolicy(db, f.ids.alice, { actionName, autoApprove: true });
    const args = { workflowId: WF, baseRevision: REV, ops: RENAME };
    const d = await pending(await mcp("workflow_patch_draft", args), "L2");
    assert.equal(d.source, "mcp");
    await pending(await mcp("workflow_create_draft", { name: "新流程" }), "L2");
    assert.deepEqual([(await row()).draftRevision, await db.workflow.count()], [REV, 1]);
    const inChat = await chat("workflow_patch_draft", args);
    assert.deepEqual([inChat.value.status, inChat.value.trusted], ["executed", true], inChat.text);
  });

  it("送审与正式运行：始终 L3 待拍板，不直接提交或运行", async () => {
    await live();
    await publishVersion();
    const versions = await db.workflowVersion.count();
    const submit = await pending(await mcp("workflow_submit_version", { workflowId: WF, note: "首发" }), "L3");
    await pending(await mcp("workflow_start_run", { workflowId: WF, input: { topic: "x" } }), "L3");
    assert.deepEqual([await db.workflowVersion.count(), await db.workflowRun.count()], [versions, 0]);
    await assert.rejects(confirmDraft(db, submit.id, f.ids.alice), /二次确认/);
  });
});

describe("聊天、REST API 与 MCP 三个入口一致", () => {
  /** 错误的原因：聊天与 MCP 的文字带「（错误码）」与逐条问题，REST 分开给 */
  const reason = (r: Reply) => {
    assert.equal(r.ok, false, r.text);
    const m = /^(.*?)（([a-z_]+)）/.exec(r.value.error);
    return m ? { error: m[1], code: m[2] } : { error: r.value.error, code: r.value.code };
  };
  async function same<T>(run: (entry: typeof chat) => Promise<T>) {
    const out: Record<string, T> = {};
    for (const [name, entry] of Object.entries(ENTRIES)) out[name] = await run(entry as typeof chat);
    assert.deepEqual(out.REST, out.聊天, "REST 与聊天");
    assert.deepEqual(out.MCP, out.聊天, "MCP 与聊天");
    return out.MCP;
  }

  it("读取：内容与遮蔽逐字节相同", async () => {
    const run = await addRun();
    for (const [name, args] of [
      ["workflow_get_summary", {}],
      ["workflow_get_node", { nodeId: "p" }],
      ["workflow_validate_draft", {}],
      ["workflow_list_runs", {}],
      ["workflow_get_run", run],
    ] as [AiActionName, object][]) {
      const text = await same(async (entry) => {
        const r = await entry(name, { workflowId: WF, ...args });
        assert.ok(r.ok, r.text);
        return r.text;
      });
      if (name === "workflow_get_node") assert.ok(text.includes("[已隐藏]"));
    }
  });

  it("不可见与不存在：每个工具在三个入口都是同一个错误", async () => {
    const args: Record<string, object> = { workflow_get_node: { nodeId: "a" }, workflow_get_run: { runId: "r" }, workflow_patch_draft: { baseRevision: REV, ops: RENAME } };
    for (const name of WORKFLOW_TOOL_ACTIONS.filter((n) => n !== "workflow_list" && n !== "workflow_create_draft")) {
      const hidden = await same(async (entry) => reason(await entry(name, { workflowId: WF, ...args[name] }, "bob")));
      const missing = await same(async (entry) => reason(await entry(name, { workflowId: "nope", ...args[name] }, "bob")));
      assert.deepEqual(hidden, missing, name);
      assert.equal(hidden.code, "not_found", name);
    }
    const [a, b] = [await mcp("workflow_get_summary", { workflowId: WF }, "bob"), await mcp("workflow_get_summary", { workflowId: "nope" }, "bob")];
    assert.equal(a.text, b.text);
  });

  it("修订号冲突、没有内容权限：原因与错误码相同", async () => {
    const run = await addRun();
    assert.equal((await same(async (entry) => reason(await entry("workflow_patch_draft", { workflowId: WF, baseRevision: 1, ops: RENAME })))).code, "draft_conflict");
    assert.equal((await same(async (entry) => reason(await entry("workflow_get_run", { workflowId: WF, ...run }, "manager")))).code, "payload_forbidden");
  });

  it("没有 workflow:view：三个入口都拒绝", async () => {
    for (const entry of Object.values(ENTRIES)) assert.match((await (entry as typeof chat)("workflow_get_summary", { workflowId: WF }, "noflow")).value.error, /没有「工作流」的查看权限/);
  });

  it("写入：分级、执行与否、卡片内容、撤销信息与审计相同", async () => {
    const cases: [string, AiActionName, Record<string, unknown>, () => Promise<unknown>][] = [
      ["独占草稿", "workflow_patch_draft", { workflowId: WF, baseRevision: REV, ops: RENAME }, async () => {}],
      ["共享草稿", "workflow_patch_draft", { workflowId: WF, baseRevision: REV, ops: RENAME }, () => share()],
      ["新建", "workflow_create_draft", { name: "新流程", description: `含 ${SECRET}` }, async () => {}],
      ["送审", "workflow_submit_version", { workflowId: WF, note: "首发" }, live],
      ["运行", "workflow_start_run", { workflowId: WF, input: { topic: `x ${SECRET}` } }, publishVersion],
    ];
    const risks: Record<string, string> = {};
    for (const [label, name, args, prepare] of cases) {
      const got = await same(async (entry) => {
        await db.aiActionDraft.deleteMany();
        await db.workflow.deleteMany();
        await reset();
        await prepare();
        const r = await entry(name, args);
        assert.ok(r.ok, `${label} ${r.text}`);
        const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: r.value.draftId } });
        const preview = JSON.parse(d.diffJson!);
        // 只有带 Idempotency-Key 的 REST 请求才有
        delete preview.requestHash;
        const log = await db.auditLog.findMany({ where: { entityType: "ai_draft", entityId: d.id }, select: { action: true, detail: true, userId: true } });
        return { status: r.value.status, risk: r.value.risk, title: r.value.title, data: r.value.data, draft: [d.status, d.riskLevel, d.executionMode, d.payload, d.result, d.undoJson], preview, log, revision: (await row()).draftRevision };
      });
      risks[label] = `${got.risk} ${got.status}`;
      assert.equal(got.log.length, 1, label);
      assert.ok(!JSON.stringify([got.preview, got.log, got.draft[4]]).includes(SECRET), label);
    }
    assert.deepEqual(risks, { 独占草稿: "L1 executed", 共享草稿: "L2 pending_confirmation", 新建: "L2 pending_confirmation", 送审: "L3 pending_confirmation", 运行: "L3 pending_confirmation" });
  });
});
