/* eslint-disable @typescript-eslint/no-explicit-any -- 断言接口返回的任意 JSON */
// 工单 204：工作流 REST API。只认登录态；同源、修订号、幂等键与状态码；写操作都经动作网关，响应里没有不该给出的内容。
// 会话用真实令牌，只替换 next/headers 的 cookies
import "./setup-db";
import "next/headers";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { after, before, beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { undoActionDraft } from "@/lib/ai/actions/gateway";
import { confirmDraft } from "@/lib/ai/drafts";
import { loadPendingInbox } from "@/lib/ai/studio/center";
import { SESSION_COOKIE, signSessionToken } from "@/lib/auth/token";
import { db } from "@/lib/db";
import { definitionHash } from "@/lib/workflow/server/publish-approval";
import { GET as LIST, POST as CREATE } from "@/app/api/workflow/route";
import { GET as SUMMARY } from "@/app/api/workflow/[id]/route";
import { GET as NODE } from "@/app/api/workflow/[id]/nodes/[nodeId]/route";
import { PATCH } from "@/app/api/workflow/[id]/draft/route";
import { POST as VALIDATE } from "@/app/api/workflow/[id]/validate/route";
import { POST as PUBLISH } from "@/app/api/workflow/[id]/publish/route";
import { GET as RUNS, POST as RUN } from "@/app/api/workflow/[id]/runs/route";
import { GET as RUN_DETAIL } from "@/app/api/workflow/[id]/runs/[runId]/route";
import { setupGateway, type Fixture } from "../ai/gateway-fixture";
import { ai, def, end, raw, set, start, type RawNode } from "./core/helpers";

let token = "";
Object.assign(require.cache[require.resolve("next/headers")]!.exports as object, {
  cookies: async () => ({ get: (name: string) => (name === SESSION_COOKIE && token ? { value: token } : undefined) }),
});

const ORIGIN = "http://oa.test";
const WF = "wf1";
const REV = 3;
const PROMPT = "PROMPTTEXT-原提示词";
const SECRET = "sk-abcdefghijklmnop1234";
const PERMS = ["ai:use", "workflow:view", "workflow:edit", "workflow:run", "workflow:publish"];
const DRAFT = def([start(), { ...ai("p", PROMPT), config: { ...(ai("p", PROMPT) as any).config, system: `key ${SECRET}` } } as RawNode, set("a", "nodes.start.count + 1"), end("nodes.a.v")], ["start>p", "p>a", "a>end"]);
/** 没有外部依赖、能通过送审检查的流程 */
const LIVE = def([{ ...start(), config: { fields: [{ key: "topic", label: "主题", type: { type: "string" }, required: true }] } } as RawNode, end("nodes.start.topic")], ["start>end"]);
const RENAME = [{ op: "update_node", id: "a", set: { name: "加一" } }];

let f: Fixture;
before(async () => {
  f = await setupGateway([
    { key: "alice", perms: PERMS },
    { key: "bob", perms: PERMS },
    { key: "noai", perms: PERMS.slice(1) },
    { key: "noflow", perms: ["ai:use"] },
    { key: "viewer", perms: ["ai:use", "workflow:view"] },
    { key: "manager", perms: ["ai:use", "workflow:view", "workflow:manage"] },
  ]);
});
after(() => f.close());

beforeEach(async () => {
  await db.aiActionDraft.deleteMany();
  await db.workflow.deleteMany();
  await db.workflow.create({ data: { id: WF, name: "周报汇总", ownerId: f.ids.alice, draftJson: JSON.stringify(DRAFT), draftRevision: REV } });
  await login("alice");
});

const login = async (who: string | null) => void (token = who ? await signSessionToken({ userId: f.ids[who] }) : "");
const share = (role = "EDITOR", who = "bob") => db.workflowMember.create({ data: { workflowId: WF, userId: f.ids[who], role } });
const row = () => db.workflow.findUniqueOrThrow({ where: { id: WF } });
const drafts = () => db.aiActionDraft.count();

type Send = { body?: unknown; headers?: Record<string, string | undefined>; params?: Record<string, string>; query?: string };
type Route = (req: NextRequest, ctx: any) => Promise<Response>;
/** 发一次请求。每个响应都顺带检查不含撤销信息与明文凭据 */
async function send(route: Route, method: string, { body, headers = {}, params = { id: WF }, query = "" }: Send = {}) {
  const all: Record<string, string | undefined> = { host: "oa.test", ...(method === "GET" ? {} : { origin: ORIGIN }), ...headers };
  const init = { method, headers: Object.entries(all).filter((h): h is [string, string] => h[1] !== undefined), ...(body === undefined ? {} : { body: typeof body === "string" ? body : JSON.stringify(body) }) };
  const res = await route(new NextRequest(`${ORIGIN}/api/workflow${query}`, init), { params: Promise.resolve(params) });
  const text = await res.text();
  assert.doesNotMatch(text, /restore|undoJson|requestHash/, text);
  assert.ok(!text.includes(SECRET), text);
  assert.equal(res.headers.get("cache-control"), "no-store");
  return { status: res.status, text, body: JSON.parse(text), etag: res.headers.get("etag"), replayed: res.headers.get("idempotency-replayed") };
}
const patch = (opts: Send = {}) => send(PATCH, "PATCH", { ...opts, body: opts.body ?? { ops: RENAME }, headers: { "if-match": `"${REV}"`, ...opts.headers } });
const key = (k: string) => ({ "idempotency-key": k });

/** 全部接口：名称、处理函数、方法、合法的最少参数 */
const ROUTES: [string, Route, string, Send][] = [
  ["列表", LIST, "GET", {}],
  ["新建", CREATE, "POST", { body: { name: "新流程" }, headers: key("k") }],
  ["摘要", SUMMARY, "GET", {}],
  ["节点", NODE, "GET", { params: { id: WF, nodeId: "a" } }],
  ["修改草稿", PATCH, "PATCH", { body: { ops: RENAME }, headers: { "if-match": `"${REV}"` } }],
  ["校验", VALIDATE, "POST", {}],
  ["送审", PUBLISH, "POST", {}],
  ["运行记录", RUNS, "GET", {}],
  ["运行", RUN, "POST", { body: { input: {} } }],
  ["运行详情", RUN_DETAIL, "GET", { params: { id: WF, runId: "r" } }],
];
const WRITES = ROUTES.filter(([, , method]) => method !== "GET");

async function live() {
  await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(LIVE) } });
}
async function publishVersion() {
  const v = await db.workflowVersion.create({ data: { workflowId: WF, version: 1, definitionJson: JSON.stringify(LIVE), contentHash: definitionHash(LIVE as never), runAsUserId: f.ids.alice, submittedById: f.ids.alice, status: "APPROVED" } });
  await db.workflow.update({ where: { id: WF }, data: { publishedVersionId: v.id, enabled: true } });
}

describe("登录、权限与来源", () => {
  it("未登录一律 401", async () => {
    await login(null);
    for (const [name, route, method, opts] of ROUTES) {
      const r = await send(route, method, opts);
      assert.deepEqual([r.status, r.body.code], [401, "unauthenticated"], name);
    }
  });

  it("令牌只认 Cookie：Authorization 头不算登录", async () => {
    const bearer = token;
    await login(null);
    assert.equal((await send(LIST, "GET", { headers: { authorization: `Bearer ${bearer}` } })).status, 401);
  });

  it("没有 ai:use 或 workflow:view 一律 403", async () => {
    for (const who of ["noai", "noflow"]) {
      await login(who);
      for (const [name, route, method, opts] of ROUTES) {
        const r = await send(route, method, opts);
        assert.deepEqual([r.status, r.body.code], [403, "forbidden"], `${who} ${name}`);
      }
    }
    assert.equal(await drafts(), 0);
  });

  it("只能查看的人不能写；成员角色不够同样 403", async () => {
    await share("VIEWER", "viewer");
    await share("VIEWER", "bob");
    await login("viewer");
    assert.equal((await send(SUMMARY, "GET")).status, 200);
    assert.equal((await patch()).status, 403);
    await login("bob");
    const r = await patch();
    assert.deepEqual([r.status, r.body.code], [403, "role_insufficient"]);
  });

  it("跨站、来源不明的写请求 403，什么都不写", async () => {
    const bad: Record<string, string | undefined>[] = [{ origin: "http://evil.test" }, { origin: "null" }, { origin: undefined }, { origin: undefined, referer: "http://evil.test/oa.test" }, { origin: "http://evil.test", referer: `${ORIGIN}/workflows` }, { origin: "https://oa.test" }];
    for (const [name, route, method, opts] of WRITES) {
      for (const headers of bad) {
        const r = await send(route, method, { ...opts, headers: { ...opts.headers, ...headers } });
        assert.deepEqual([r.status, r.body.code], [403, "bad_origin"], `${name} ${JSON.stringify(headers)}`);
      }
    }
    assert.equal(await drafts(), 0);
    assert.equal((await row()).draftRevision, REV);
  });

  it("没有 Origin 时认同源的 Referer", async () => {
    assert.equal((await send(VALIDATE, "POST", { headers: { origin: undefined, referer: `${ORIGIN}/workflows/x?y=1` } })).status, 200);
  });
});

describe("读取", () => {
  it("列表只有可见的流程，支持筛选；参数不对 400", async () => {
    const r = await send(LIST, "GET", { query: "?q=周报&page=1" });
    assert.deepEqual([r.status, r.body.total, r.body.items[0].id], [200, 1, WF]);
    assert.equal((await send(LIST, "GET", { query: "?status=nope" })).status, 400);
    await login("bob");
    assert.equal((await send(LIST, "GET")).body.total, 0);
  });

  it("摘要：ETag 是修订号，不缩进，不含配置内容", async () => {
    const r = await send(SUMMARY, "GET");
    assert.deepEqual([r.status, r.etag, r.body.draftRevision], [200, `"${REV}"`, REV]);
    assert.equal(r.text, JSON.stringify(r.body));
    assert.ok(!r.text.includes("PROMPTTEXT"));
  });

  it("摘要：很大的流程也不超过 12000 字符，仍有 ETag", async () => {
    const nodes = Array.from({ length: 150 }, (_, i) => ({ ...set(`n${i}`, "1"), name: `很长的节点名称-${i}-`.repeat(5) }) as RawNode);
    const big = def([start(), ...nodes, end()], ["start>n0", ...nodes.slice(1).map((_, i) => `n${i}>n${i + 1}`), "n149>end"]);
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(big) } });
    const r = await send(SUMMARY, "GET");
    assert.equal(r.status, 200);
    assert.ok(r.text.length <= 12_000, String(r.text.length));
    assert.equal(r.etag, `"${REV}"`);
  });

  it("不可见与不存在的响应完全一致，都是 404", async () => {
    await login("bob");
    for (const [name, route, method, opts] of ROUTES.filter(([n]) => n !== "列表" && n !== "新建")) {
      const [hidden, missing] = [await send(route, method, opts), await send(route, method, { ...opts, params: { ...opts.params, id: "nope" } })];
      assert.equal(hidden.status, 404, `${name} ${hidden.text}`);
      assert.deepEqual(hidden, missing, name);
    }
    assert.equal(await drafts(), 0);
  });

  it("节点：凭据已遮蔽；节点不存在 404", async () => {
    const r = await send(NODE, "GET", { params: { id: WF, nodeId: "p" } });
    assert.equal(r.status, 200);
    assert.ok(r.text.includes(PROMPT) && r.text.includes("[已隐藏]"), r.text);
    const none = await send(NODE, "GET", { params: { id: WF, nodeId: "zzz" } });
    assert.deepEqual([none.status, none.body.code], [404, "not_found"]);
  });

  it("校验：返回问题清单，不改草稿", async () => {
    const r = await send(VALIDATE, "POST");
    assert.equal(r.status, 200);
    assert.equal(r.body.draftRevision, REV);
    assert.equal((await row()).draftRevision, REV);
  });
});

describe("修改草稿", () => {
  it("缺 If-Match 428；不匹配或认不出来 409；都不改草稿", async () => {
    const none = await patch({ headers: { "if-match": undefined } });
    assert.deepEqual([none.status, none.body.code], [428, "precondition_required"]);
    for (const v of [`"${REV - 1}"`, `"${REV + 1}"`, "*", "3", '"abc"', `"${REV}", "9"`]) {
      const r = await patch({ headers: { "if-match": v } });
      assert.deepEqual([r.status, r.body.code], [409, "draft_conflict"], v);
    }
    assert.equal((await row()).draftRevision, REV);
    assert.equal(await drafts(), 0);
  });

  it("独占的草稿：直接修改，返回新 ETag，可以接着改，也可以撤销", async () => {
    const r = await patch();
    assert.deepEqual([r.status, r.body.status, r.body.risk, r.etag], [200, "executed", "L1", `"${REV + 1}"`], r.text);
    assert.equal(r.body.data.draftRevision, String(REV + 1));
    assert.ok(!r.text.includes("PROMPTTEXT") && !("note" in r.body));
    assert.ok((await row()).draftJson.includes("加一"));

    const next = await patch({ headers: { "if-match": `W/${r.etag}` }, body: { ops: [{ op: "update_node", id: "a", set: { name: "加二" } }] } });
    assert.deepEqual([next.status, next.etag], [200, `"${REV + 2}"`]);
    const d = await db.aiActionDraft.findUniqueOrThrow({ where: { id: next.body.draftId } });
    assert.deepEqual([d.source, d.conversationId, d.executionMode], ["api", null, "direct"]);
    assert.equal((await undoActionDraft(db, d.id, f.ids.alice)).status, "UNDONE");
    assert.ok((await row()).draftJson.includes("加一"));
    const log = await db.auditLog.findMany({ where: { entityType: "ai_draft", entityId: d.id } });
    assert.deepEqual(log.map((l) => l.action).sort(), ["executed", "undone"]);
    assert.ok(!JSON.stringify(log).includes(SECRET));
  });

  it("有其他成员：202 待拍板，开了免确认也一样；本人在收件箱确认后才修改", async () => {
    await share();
    await db.aiTrustPolicy.create({ data: { userId: f.ids.alice, actionName: "workflow_patch_draft", autoApprove: true } });
    const r = await patch();
    assert.deepEqual([r.status, r.body.status, r.body.risk, r.body.confirmHref, r.etag], [202, "pending_confirmation", "L2", "/inbox?filter=todo", null], r.text);
    assert.equal((await row()).draftRevision, REV);
    assert.ok(JSON.stringify(await loadPendingInbox(db, f.ids.alice)).includes(r.body.draftId));
    assert.equal((await confirmDraft(db, r.body.draftId, f.ids.alice)).status, "CONFIRMED");
    assert.equal((await row()).draftRevision, REV + 1);
    await db.aiTrustPolicy.deleteMany();
  });

  it("路径与 If-Match 说了算：请求体里的 workflowId 与 baseRevision 不起作用", async () => {
    await db.workflow.create({ data: { id: "other", name: "别的", ownerId: f.ids.alice, draftJson: JSON.stringify(DRAFT), draftRevision: 9 } });
    assert.equal((await patch({ body: { workflowId: "other", baseRevision: 9, ops: RENAME } })).status, 200);
    assert.equal((await db.workflow.findUniqueOrThrow({ where: { id: "other" } })).draftRevision, 9);
    assert.equal((await patch({ headers: { "if-match": '"1"' }, body: { baseRevision: REV + 1, ops: RENAME } })).status, 409);
  });

  it("请求体不对：400；补丁不成立或改出不合法的草稿：422 并逐条列出；过大：413", async () => {
    for (const body of ["{", "[]", "null", '"x"', {}, { ops: [] }]) assert.equal((await patch({ body })).status, 400, JSON.stringify(body));
    assert.equal((await patch({ body: { ops: [{ op: "add_node", node: { id: "x", type: "set", name: "x", config: { big: "x".repeat(1024 * 1024) } } }] } })).status, 413);
    for (const op of [{ op: "nope" }, { op: "remove_node", id: "zzz" }, { op: "add_node", node: raw("x", "http", { method: "GET", url: `https://user:${SECRET}@a.test/` }) }]) {
      const bad = await patch({ body: { ops: [op] } });
      assert.deepEqual([bad.status, bad.body.code], [422, "invalid_definition"], bad.text);
      assert.ok(bad.body.issues.length && bad.body.issues.every((i: any) => i.message), bad.text);
    }
    assert.equal((await row()).draftRevision, REV);
  });

  it("归档的流程 409", async () => {
    await db.workflow.update({ where: { id: WF }, data: { archivedAt: new Date() } });
    const r = await patch();
    assert.deepEqual([r.status, r.body.code], [409, "archived"]);
  });
});

describe("新建、送审与运行", () => {
  it("新建：必须带幂等键；202 待拍板，确认后才创建", async () => {
    const none = await send(CREATE, "POST", { body: { name: "新流程" } });
    assert.deepEqual([none.status, none.body.code], [400, "idempotency_key_required"]);
    for (const k of ["", "a b", "x".repeat(201)]) assert.equal((await send(CREATE, "POST", { body: { name: "新流程" }, headers: key(k) })).status, 400, k);
    const r = await send(CREATE, "POST", { body: { name: "新流程" }, headers: key("k1") });
    assert.deepEqual([r.status, r.body.risk], [202, "L2"], r.text);
    assert.equal(await db.workflow.count(), 1);
    assert.equal((await confirmDraft(db, r.body.draftId, f.ids.alice)).status, "CONFIRMED");
    assert.equal(await db.workflow.count({ where: { name: "新流程", ownerId: f.ids.alice } }), 1);
    // 确认之后重放：返回执行结果，不再新建
    const again = await send(CREATE, "POST", { body: { name: "新流程" }, headers: key("k1") });
    assert.deepEqual([again.status, again.body.status, again.replayed], [200, "executed", "true"]);
    assert.ok(again.body.data.workflowId);
    assert.equal(await db.workflow.count(), 2);
  });

  it("送审：202 强确认，不直接提交；重放不重复建卡", async () => {
    await live();
    const first = await send(PUBLISH, "POST", { body: { note: "首发" }, headers: key("p") });
    assert.deepEqual([first.status, first.body.risk, first.replayed], [202, "L3", null], first.text);
    const again = await send(PUBLISH, "POST", { body: { note: "首发" }, headers: key("p") });
    assert.deepEqual([again.status, again.body, again.replayed], [202, first.body, "true"]);
    assert.deepEqual([await drafts(), await db.workflowVersion.count()], [1, 0]);
    // 没有请求体也可以；不带键每次都是新的请求
    assert.equal((await send(PUBLISH, "POST")).status, 202);
    assert.equal(await drafts(), 2);
    await assert.rejects(confirmDraft(db, first.body.draftId, f.ids.alice), /二次确认/);
  });

  it("送审：草稿不完整 422，不建卡", async () => {
    await db.workflow.update({ where: { id: WF }, data: { draftJson: JSON.stringify(def([start(), end()], [])) } });
    const r = await send(PUBLISH, "POST", { headers: key("p") });
    assert.deepEqual([r.status, r.body.code], [422, "invalid_definition"], r.text);
    assert.equal(await drafts(), 0);
    // 失败的请求不占用键
    await live();
    assert.equal((await send(PUBLISH, "POST", { headers: key("p") })).status, 202);
  });

  it("运行：202 强确认，不直接运行；重放不重复建卡；未发布 409，输入不对 400", async () => {
    const early = await send(RUN, "POST", { body: { input: { topic: "x" } } });
    assert.deepEqual([early.status, early.body.code], [409, "not_published"]);
    await publishVersion();
    assert.equal((await send(RUN, "POST")).status, 400);
    const opts = { body: { input: { topic: `周报 ${SECRET}` } }, headers: key("r") };
    const first = await send(RUN, "POST", opts);
    assert.deepEqual([first.status, first.body.risk], [202, "L3"], first.text);
    const again = await send(RUN, "POST", opts);
    assert.deepEqual([again.status, again.body.draftId, again.replayed], [202, first.body.draftId, "true"]);
    assert.deepEqual([await drafts(), await db.workflowRun.count()], [1, 0]);
  });
});

describe("Idempotency-Key", () => {
  it("修改草稿重放：返回原来的结果，不重复修改，也不因修订号变了而 409", async () => {
    const first = await patch({ headers: key("a") });
    const again = await patch({ headers: key("a") });
    assert.deepEqual([again.status, again.etag, again.replayed, again.body], [200, first.etag, "true", first.body]);
    assert.equal((await row()).draftRevision, REV + 1);
    assert.equal(await drafts(), 1);
  });

  it("同一个键换了内容、流程或接口：422；键的顺序不算内容", async () => {
    await live();
    await publishVersion();
    await db.workflow.create({ data: { id: "other", name: "别的", ownerId: f.ids.alice, draftJson: JSON.stringify(LIVE), draftRevision: REV } });
    const h = { headers: key("a") };
    assert.equal((await send(PUBLISH, "POST", { ...h, body: { note: "x" } })).status, 202);
    for (const [route, opts] of [[PUBLISH, { body: { note: "y" } }], [PUBLISH, { body: { note: "x" }, params: { id: "other" } }], [RUN, { body: { input: { topic: "x" } } }]] as [Route, Send][]) {
      const r = await send(route, "POST", { ...h, ...opts });
      assert.deepEqual([r.status, r.body.code], [422, "idempotency_mismatch"]);
    }
    assert.equal(await drafts(), 1);
    const op = (set: object) => ({ headers: key("order"), body: { ops: [{ op: "update_node", id: "end", set }] } });
    assert.equal((await patch(op({ name: "完", onBranchFailure: "continue" }))).status, 200);
    assert.equal((await patch(op({ onBranchFailure: "continue", name: "完" }))).replayed, "true");
  });

  it("不同的人用同一个键互不影响", async () => {
    const mine = await send(CREATE, "POST", { body: { name: "甲" }, headers: key("same") });
    await login("bob");
    const theirs = await send(CREATE, "POST", { body: { name: "乙" }, headers: key("same") });
    assert.deepEqual([theirs.status, theirs.replayed], [202, null]);
    assert.notEqual(theirs.body.draftId, mine.body.draftId);
  });

  it("并发提交同一个键：只执行一次、只建一张卡", async () => {
    const patched = await Promise.all(Array.from({ length: 4 }, () => patch({ headers: key("c") })));
    assert.deepEqual(patched.map((r) => r.status), [200, 200, 200, 200], patched.map((r) => r.text).join("\n"));
    assert.equal(new Set(patched.map((r) => r.body.draftId)).size, 1);
    assert.equal((await row()).draftRevision, REV + 1);
    const created = await Promise.all(Array.from({ length: 4 }, () => send(CREATE, "POST", { body: { name: "新" }, headers: key("d") })));
    assert.deepEqual(created.map((r) => r.status), [202, 202, 202, 202]);
    assert.equal(await drafts(), 2);
  });

  it("取消后重放：200 cancelled，不重新建卡", async () => {
    const opts = { body: { name: "新" }, headers: key("x") };
    const r = await send(CREATE, "POST", opts);
    await db.aiActionDraft.update({ where: { id: r.body.draftId }, data: { status: "CANCELLED" } });
    const again = await send(CREATE, "POST", opts);
    assert.deepEqual([again.status, again.body.status], [200, "cancelled"]);
    assert.equal(await drafts(), 1);
  });
});

describe("运行记录", () => {
  let runId: string;
  let nodeRunId: string;
  beforeEach(async () => {
    await publishVersion();
    const { publishedVersionId: versionId } = await row();
    for (let i = 0; i < 3; i++) {
      const run = await db.workflowRun.create({ data: { workflowId: WF, versionId, definitionJson: JSON.stringify(LIVE), mode: "LIVE", triggerKind: "MANUAL", status: "SUCCEEDED", startedById: f.ids.alice, runAsUserId: f.ids.alice, createdAt: new Date(Date.UTC(2026, 0, 1 + i)) } });
      runId = run.id;
    }
    nodeRunId = (await db.workflowNodeRun.create({ data: { runId, nodeId: "end", status: "SUCCEEDED", inputJson: "{}", outputJson: JSON.stringify({ text: `内容 ${SECRET}` }) } })).id;
  });

  it("游标翻页、筛选；参数不对 400", async () => {
    const first = await send(RUNS, "GET", { query: "?limit=2" });
    assert.equal(first.status, 200, first.text);
    const runs = (r: { body: any }) => r.body.items as unknown[];
    assert.equal(runs(first).length, 2);
    const rest = await send(RUNS, "GET", { query: `?limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}` });
    assert.equal(runs(rest).length, 1);
    assert.equal(runs(await send(RUNS, "GET", { query: "?status=FAILED" })).length, 0);
    assert.equal(runs(await send(RUNS, "GET", { query: "?workflowId=nope" })).length, 3);
    for (const q of ["?limit=abc", "?status=nope", "?cursor=nope", "?from=nope"]) assert.equal((await send(RUNS, "GET", { query: q })).status, 400, q);
  });

  it("详情：本人能看节点内容；没有内容权限 403 payload_forbidden；元数据仍可看", async () => {
    const params = { id: WF, runId };
    const mine = await send(RUN_DETAIL, "GET", { params, query: `?nodeRunId=${nodeRunId}` });
    assert.equal(mine.status, 200, mine.text);
    assert.ok(mine.text.includes("内容"));
    await login("manager");
    assert.equal((await send(RUN_DETAIL, "GET", { params })).status, 200);
    const r = await send(RUN_DETAIL, "GET", { params, query: `?nodeRunId=${nodeRunId}` });
    assert.deepEqual([r.status, r.body.code], [403, "payload_forbidden"]);
    assert.ok(!r.text.includes("内容 "));
    assert.equal((await send(RUN_DETAIL, "GET", { params: { id: WF, runId: "nope" } })).status, 404);
  });
});

describe("路由", () => {
  it("hooks 留给 Webhook 触发：/api/workflow/[id] 下没有占用它", () => {
    assert.equal(existsSync("src/app/api/workflow/[id]/hooks"), false);
    assert.equal(existsSync("src/app/api/workflow/hooks/route.ts"), false);
  });
});
