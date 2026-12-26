/* eslint-disable @typescript-eslint/no-explicit-any -- 断言上游 / MCP 的任意 JSON 响应体 */
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import { createAgent, createAgentSchema, createHermesProfile, createHermesProfileSchema, createProvider, createProviderSchema, ensureHermesProfiles } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { resetRateLimits } from "@/lib/ai/rate-limit";
import {
  handleMcpHttp,
  issueMcpCredential,
  issueMcpGrant,
  loadMcpSettings,
  MCP_GRANT_MAX_CALLS,
  MCP_GRANT_TTL_MS,
  MCP_KEY_RATE_PER_MINUTE,
  revokeMcpCredential,
  revokeMcpGrant,
  revokeMcpProfileGrants,
  setMcpCredentialEnabled,
  type McpToolResult,
} from "@/lib/ai/mcp";
import { AI_BUILTIN_ONLY_TOOLS, AI_TOOL_NAMES, aiReplyAttrs, hermesMcpConfigSnippet, isBuiltinOnlyTool } from "@/lib/ai/shared";
import { PUSH_TOOL_NAMES } from "@/lib/ai/hermes-push-shared";
import { hashInboundToken } from "@/lib/im/webhook-crypto";
import { GET, POST } from "@/app/api/ai/mcp/route";
import type { Card } from "@/lib/im/types";

const fakeKey = (tail: string) => ["placeholder", "x".repeat(16), tail].join("-");
const HERMES_KEY = fakeKey("HRMS");

type Plan = { calls: { name: string; args: Record<string, unknown> }[]; echoToken?: boolean };
let plan: Plan = { calls: [] };
const hermesRequests: { system: string; body: Record<string, unknown> }[] = [];
const hermesMcpResults: McpToolResult[] = [];
let hermes: Server;
let rt: Server;
const ids: Record<string, string> = {};
let systemKey = "";
let systemBot = "";

async function readBody(req: IncomingMessage) {
  let raw = "";
  for await (const c of req) raw += c;
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
}

function mcpRequest(key: string | null, body: unknown, headers: Record<string, string> = {}) {
  return new Request("http://127.0.0.1:3000/api/ai/mcp", {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

async function mcp(key: string | null, body: unknown, headers: Record<string, string> = {}) {
  const res = await handleMcpHttp(mcpRequest(key, body, headers), db);
  const text = await res.text();
  return { status: res.status, headers: res.headers, body: text ? (JSON.parse(text) as Record<string, any>) : null };
}

let rpcId = 0;
async function callTool(key: string, name: string, args: Record<string, unknown>) {
  const r = await mcp(key, { jsonrpc: "2.0", id: ++rpcId, method: "tools/call", params: { name, arguments: args } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return r.body!.result as McpToolResult;
}
const payloadOf = (r: McpToolResult) => JSON.parse(r.content[0].text) as Record<string, any>;

before(async () => {
  // 模拟 Hermes：从系统提示里取出本轮会话凭据，按计划经 MCP 回调 OA，再流式回复
  hermes = createServer(async (req, res: ServerResponse) => {
    const body = await readBody(req);
    if (req.url?.endsWith("/health")) return res.writeHead(200).end('{"status":"ok"}');
    const messages = (body.messages ?? []) as { role: string; content: string }[];
    const system = messages.find((m) => m.role === "system")?.content ?? "";
    hermesRequests.push({ system, body });
    const token = system.match(/oas_[A-Za-z0-9_-]+/)?.[0] ?? "";
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    for (const [i, c] of plan.calls.entries()) {
      const progress = (status: string) =>
        `event: hermes.tool.progress\ndata: ${JSON.stringify({ tool: `mcp_oa_${c.name}`, emoji: "🔧", label: `oa_session=${token}`, toolCallId: `t${i}`, status })}\n\n`;
      res.write(progress("running"));
      const r = await handleMcpHttp(mcpRequest(systemKey, { jsonrpc: "2.0", id: i, method: "tools/call", params: { name: c.name, arguments: { ...c.args, oa_session: token } } }), db);
      const out = (await r.json().catch(() => null)) as { result?: McpToolResult } | null;
      hermesMcpResults.push(out?.result ?? { content: [{ type: "text", text: JSON.stringify({ error: `HTTP ${r.status}` }) }], isError: true });
      res.write(progress("completed"));
    }
    const text = plan.echoToken ? `已处理，凭据 ${token}` : "已处理，请核对卡片";
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => hermes.listen(0, "127.0.0.1", r));
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;
  process.env.OA_PUBLIC_BASE_URL = "http://127.0.0.1:3000";

  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const adminRole = await role("admin", ["admin"], { system: true });
  const sales = await role("sales", ["crm:view", "crm:write", "oa:view", "ai:use"], { dataScopes: JSON.stringify({ crm: "SELF" }) });
  const aiOnly = await role("ai-user", ["oa:view", "ai:use"]);
  const none = await role("none", ["oa:view"]);
  const user = async (key: string, roleId: string) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@mcp.test`, name: key, passwordHash: "x", roleId } })).id;
  };
  await user("admin", adminRole.id);
  await user("alice", sales.id);
  await user("bob", sales.id);
  await user("carol", aiOnly.id);
  await user("dave", none.id);
  ids.custA = (await db.customer.create({ data: { code: "C-A", name: "甲公司", ownerId: ids.alice } })).id;
  ids.custB = (await db.customer.create({ data: { code: "C-B", name: "乙公司", ownerId: ids.bob } })).id;

  const admin = (await loadAiViewer(db, ids.admin))!;
  const baseUrl = `http://127.0.0.1:${(hermes.address() as AddressInfo).port}/v1`;
  const p = await createProvider(db, admin, createProviderSchema.parse({ name: "公司 Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl, apiKey: HERMES_KEY }));
  ids.provider = p.id;
  ids.profile = (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: p.id, name: "default" } })).id;
  // 第二条 profile：用于验证密钥 / 会话凭据不能跨 profile 使用
  ids.profile2 = (await createHermesProfile(db, admin, createHermesProfileSchema.parse({ providerId: p.id, name: "research", apiKey: HERMES_KEY }))).id;
  const a3 = await db.$transaction((tx) =>
    createAgent(tx, admin, createAgentSchema.parse({ name: "研究助手", avatarColor: "#b09065", providerId: p.id, hermesProfileId: ids.profile2, visibility: "ALL", enabledTools: AI_TOOL_NAMES })),
  );
  ids.agent3 = a3.id;
  ids.bot3 = a3.botUserId;
  const a = await db.$transaction((tx) =>
    createAgent(tx, admin, createAgentSchema.parse({ name: "Hermes 助手", avatarColor: "#9065b0", providerId: p.id, hermesProfileId: ids.profile, visibility: "ALL", enabledTools: AI_TOOL_NAMES })),
  );
  systemBot = a.botUserId;
  ids.agent = a.id;
  // 同一 profile 下的第二个助手：记忆共享，但会话凭据互不影响
  const a2 = await db.$transaction((tx) =>
    createAgent(tx, admin, createAgentSchema.parse({ name: "Hermes 助手二号", avatarColor: "#65b090", providerId: p.id, hermesProfileId: ids.profile, visibility: "ALL", enabledTools: AI_TOOL_NAMES })),
  );
  ids.agent2 = a2.id;
  ids.bot2 = a2.botUserId;
  const carol = (await loadAiViewer(db, ids.carol))!;
  ids.carolProvider = (await createProvider(db, carol, createProviderSchema.parse({ name: "我的 Hermes", kind: "HERMES", baseUrl, apiKey: HERMES_KEY }))).id;
  ids.carolProfile = (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids.carolProvider, name: "default" } })).id;
  ids.openai = (await createProvider(db, admin, createProviderSchema.parse({ name: "OpenAI", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl, models: ["m"], allowPrivateNetwork: true }))).id;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => hermes.close(() => r()));
  await new Promise<void>((r) => rt.close(() => r()));
});

beforeEach(() => resetRateLimits());

const viewer = async (key: string) => (await loadAiViewer(db, ids[key]))!;
const chatOf = async (userKey: string) => {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], systemBot));
  return { conversationId: conv.id, botUserId: systemBot, replyToId: null, threadRootId: null };
};
const grantFor = async (userKey: string, profileId = ids.profile, now?: Date, botUserId = systemBot) =>
  (await issueMcpGrant(db, { providerId: ids.provider, profileId, userId: ids[userKey], chat: { ...(await chatOf(userKey)), botUserId } }, now))!;

describe("MCP 连接密钥管理与设置页数据", () => {
  it("系统级 Hermes：需要 settings:ai；明文只返回一次，数据库只存哈希", async () => {
    await assert.rejects(issueMcpCredential(db, await viewer("carol"), ids.profile), /不存在或无权访问/);
    await assert.rejects(issueMcpCredential(db, await viewer("dave"), ids.profile), /不存在或无权访问/);
    await assert.rejects(issueMcpCredential(db, await viewer("admin"), ids.openai), /不存在或无权访问/, "只有 Hermes profile 才能接入 MCP");
    const r = await issueMcpCredential(db, await viewer("admin"), ids.profile);
    systemKey = r.token;
    assert.match(r.token, /^oamcp_[A-Za-z0-9_-]{40,}$/);
    assert.equal(r.rotated, false);
    const row = await db.aiMcpCredential.findUniqueOrThrow({ where: { profileId: ids.profile } });
    assert.notEqual(row.tokenHash, r.token);
    assert.ok(!row.tokenHash.includes(r.token));
    assert.equal(row.tokenHint, r.token.slice(-4));
  });

  it("个人 Hermes：只有创建者本人（有 ai:use）可以管理", async () => {
    await assert.rejects(issueMcpCredential(db, await viewer("alice"), ids.carolProfile), /不存在或无权访问/);
    const r = await issueMcpCredential(db, await viewer("carol"), ids.carolProfile);
    ids.carolKey = r.token;
    // 管理员也不能管理别人的个人连接
    await assert.rejects(revokeMcpCredential(db, await viewer("admin"), ids.carolProfile), /不存在或无权访问/);
  });

  it("设置页数据不含任何明文密钥 / 令牌，只显示末 4 位；按权限只列出可管理的服务", async () => {
    const g = await grantFor("alice");
    const adminView = await loadMcpSettings(db, await viewer("admin"));
    const json = JSON.stringify(adminView);
    assert.ok(!json.includes(systemKey) && !json.includes(ids.carolKey) && !json.includes(g));
    assert.ok(!/oamcp_|oas_/.test(json));
    assert.deepEqual(adminView.profiles.map((p) => p.profileName), ["default", "research"], "管理员看不到别人的个人 Hermes");
    const sys = adminView.profiles[0];
    assert.equal(sys.connectionName, "公司 Hermes");
    assert.equal(sys.configDir, "~/.hermes/");
    assert.equal(adminView.profiles[1].configDir, "~/.hermes/profiles/research/");
    assert.equal(sys.keyMask, `••••${systemKey.slice(-4)}`);
    assert.equal(sys.enabled, true);
    assert.equal(sys.activeGrants, 1);
    assert.ok(sys.tools.includes("记录客户跟进"));
    assert.equal(adminView.endpoint, "http://127.0.0.1:3000/api/ai/mcp");
    assert.equal(adminView.snippet, hermesMcpConfigSnippet(adminView.endpoint));
    assert.match(adminView.snippet, /Authorization: "Bearer \$\{OA_MCP_KEY\}"/);
    assert.deepEqual((await loadMcpSettings(db, await viewer("carol"))).profiles.map((p) => p.connectionName), ["我的 Hermes"]);
    assert.deepEqual((await loadMcpSettings(db, await viewer("dave"))).profiles, []);
    await revokeMcpGrant(db, g);
  });
});

describe("MCP HTTP 端点鉴权", () => {
  const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "hermes", version: "1" } } };

  it("缺少 / 错误 / 伪造的连接密钥返回 401，且不泄露原因细节", async () => {
    for (const key of [null, "wrong", `oamcp_${"A".repeat(43)}`, ids.carolKey.replace(/.$/, (c) => (c === "A" ? "B" : "A"))]) {
      const r = await mcp(key, init);
      assert.equal(r.status, 401, String(key));
      assert.equal(r.headers.get("www-authenticate"), 'Bearer realm="oa-mcp"');
    }
  });

  it("没有 profileId 的遗留连接密钥一律拒绝；迁移 / 补建绑定后照常可用", async () => {
    // profile 下已有一把密钥时不能再补第二把（每 profile 至多一把）：保持未绑定、仍然 401，不抛唯一约束
    const clashToken = `oamcp_${"C".repeat(43)}`;
    const clash = await db.aiMcpCredential.create({ data: { providerId: ids.provider, profileId: null, tokenHash: hashInboundToken(clashToken), tokenHint: clashToken.slice(-4) } });
    await ensureHermesProfiles(db);
    assert.equal((await db.aiMcpCredential.findUniqueOrThrow({ where: { id: clash.id } })).profileId, null);
    assert.equal((await mcp(clashToken, init)).status, 401);
    await db.aiMcpCredential.delete({ where: { id: clash.id } });

    // 目标 profile 没有密钥：补建把旧密钥绑过去，升级后继续有效
    const legacyToken = `oamcp_${"L".repeat(43)}`;
    const admin = await viewer("admin");
    const legacy = await createProvider(
      db,
      admin,
      createProviderSchema.parse({ name: "旧 Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl: `http://127.0.0.1:${(hermes.address() as AddressInfo).port}/v1`, apiKey: HERMES_KEY }),
    );
    const legacyProfile = (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: legacy.id, name: "default" } })).id;
    const cred = await db.aiMcpCredential.create({ data: { providerId: legacy.id, profileId: null, tokenHash: hashInboundToken(legacyToken), tokenHint: legacyToken.slice(-4) } });
    try {
      assert.equal((await mcp(legacyToken, init)).status, 401, "未绑定 profile 的密钥来源异常，拒绝");
      await ensureHermesProfiles(db);
      assert.equal((await db.aiMcpCredential.findUniqueOrThrow({ where: { id: cred.id } })).profileId, legacyProfile, "补建把旧密钥绑到默认 profile");
      assert.equal((await mcp(legacyToken, init)).status, 200, "旧密钥升级后继续有效");
    } finally {
      await db.aiMcpCredential.delete({ where: { id: cred.id } }).catch(() => {});
      await db.aiProvider.delete({ where: { id: legacy.id } }).catch(() => {});
    }
  });

  it("连接失败过多按 IP 限流（429）", async () => {
    let last = 0;
    for (let i = 0; i < 31; i++) last = (await mcp("wrong", init, { "X-Forwarded-For": "10.9.9.9" })).status;
    assert.equal(last, 429);
    assert.equal((await mcp(systemKey, init, { "X-Forwarded-For": "10.9.9.9" })).status, 200, "正确的密钥不受失败计数影响");
  });

  it("initialize / tools/list：工具带必填 oa_session；通知返回 202；批量请求；路由只接受 POST", async () => {
    const r = await mcp(systemKey, init);
    assert.equal(r.status, 200);
    assert.equal(r.body!.result.protocolVersion, "2025-03-26");
    assert.equal(r.body!.result.serverInfo.name, "oa");
    assert.ok(r.body!.result.capabilities.tools);
    assert.equal((await mcp(systemKey, { jsonrpc: "2.0", method: "notifications/initialized" })).status, 202);
    const batch = await mcp(systemKey, [
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "ping" },
      { jsonrpc: "2.0", id: 4, method: "nope" },
    ]);
    const [list, ping, nope] = batch.body as unknown as Record<string, any>[];
    const tools = list.result.tools as { name: string; inputSchema: { required: string[]; properties: Record<string, unknown> } }[];
    assert.deepEqual(tools.map((t) => t.name), [...AI_TOOL_NAMES.filter((n) => !isBuiltinOnlyTool(n)), ...PUSH_TOOL_NAMES], "主动推送工具始终列出");
    for (const name of AI_BUILTIN_ONLY_TOOLS) assert.ok(!tools.some((t) => t.name === name), `内置助手专用工具 ${name} 不通过 MCP 暴露`);
    for (const t of tools.filter((x) => !(PUSH_TOOL_NAMES as readonly string[]).includes(x.name))) {
      assert.ok(t.inputSchema.required.includes("oa_session"), t.name);
      assert.ok(t.inputSchema.properties.oa_session, t.name);
    }
    assert.deepEqual(ping.result, {});
    assert.equal(nope.error.code, -32601);
    assert.equal((await mcp(systemKey, "{not json")).status, 400);
    assert.equal((await POST(mcpRequest(systemKey, { jsonrpc: "2.0", id: 9, method: "ping" }))).status, 200);
    assert.equal(GET().status, 405);
  });

  it("请求体超过 60MB（网关会截断）时说明大小限制，不报成解析失败", async () => {
    const res = await POST(mcpRequest(systemKey, '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"arguments":{"files":[{"contentBase64":"iVBOR', { "Content-Length": String(67 * 1024 * 1024) }));
    assert.equal(res.status, 413);
    const { error } = await res.json();
    assert.match(error.message, /单个不超过 10MB、合计不超过 40MB/);
    assert.equal((await POST(mcpRequest(systemKey, "{"))).status, 400, "普通的格式错误仍是解析失败");
  });

  it("浏览器来源（Origin 不符）被拒绝，防 DNS 重绑定", async () => {
    assert.equal((await mcp(systemKey, init, { Origin: "http://evil.example" })).status, 403);
    assert.equal((await mcp(systemKey, init, { Origin: "http://127.0.0.1:3000" })).status, 200);
  });

  it("每把连接密钥每分钟最多 120 次请求", async () => {
    let last = 0;
    for (let i = 0; i <= MCP_KEY_RATE_PER_MINUTE; i++) last = (await mcp(systemKey, { jsonrpc: "2.0", id: i, method: "ping" })).status;
    assert.equal(last, 429);
  });
});

describe("MCP 会话凭据（每位提问人、每轮回复）", () => {
  it("缺少 / 无效 / 过期 / 已撤销的会话凭据都被拒绝，并记录审计（不含明文）", async () => {
    const args = { entity: "customers" };
    const missing = await callTool(systemKey, "query_accessible_crm", args);
    assert.equal(missing.isError, true);
    assert.match(payloadOf(missing).error, /缺少 oa_session/);
    assert.match(payloadOf(await callTool(systemKey, "query_accessible_crm", { ...args, oa_session: "oas_forgedforgedforged" })).error, /无效/);
    assert.match(payloadOf(await callTool(systemKey, "query_accessible_crm", { ...args, oa_session: systemKey })).error, /无效/, "连接密钥不能当会话凭据用");

    const expired = await grantFor("alice", ids.profile, new Date(Date.now() - MCP_GRANT_TTL_MS - 1000));
    const r1 = await callTool(systemKey, "query_accessible_crm", { ...args, oa_session: expired });
    assert.equal(r1.isError, true);
    assert.match(payloadOf(r1).error, /已过期/);

    const revoked = await grantFor("alice");
    assert.equal((await callTool(systemKey, "query_accessible_crm", { ...args, oa_session: revoked })).isError, false);
    await revokeMcpGrant(db, revoked);
    assert.match(payloadOf(await callTool(systemKey, "query_accessible_crm", { ...args, oa_session: revoked })).error, /已撤销/);

    const rejected = await db.auditLog.findMany({ where: { entityType: "ai_mcp", action: "rejected" } });
    assert.ok(rejected.length >= 4);
  });

  it("凭据绑定签发它的 Hermes：另一个 Hermes 的连接密钥用不了", async () => {
    const g = await grantFor("alice");
    const r = await callTool(ids.carolKey, "query_accessible_crm", { entity: "customers", oa_session: g });
    assert.equal(r.isError, true);
    assert.match(payloadOf(r).error, /无效/);
    await revokeMcpGrant(db, g);
  });

  it("连接密钥与会话凭据都按 profile 隔离：research profile 的密钥用不了默认 profile 的凭据", async () => {
    const researchKey = (await issueMcpCredential(db, await viewer("admin"), ids.profile2)).token;
    const g1 = await grantFor("alice");
    // 默认 profile 签发的凭据 + research profile 的密钥 → 拒绝
    assert.match(payloadOf(await callTool(researchKey, "query_accessible_crm", { entity: "customers", oa_session: g1 })).error, /无效/);
    // research profile 签发的凭据 + 默认 profile 的密钥 → 拒绝
    const g2 = await grantFor("alice", ids.profile2, undefined, ids.bot3);
    assert.match(payloadOf(await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: g2 })).error, /无效/);
    // 凭据与密钥的 profile 一致，但助手属于别的 profile → 拒绝（不能借用别人的助手身份）
    const g3 = await grantFor("alice", ids.profile2, undefined, systemBot);
    assert.match(payloadOf(await callTool(researchKey, "query_accessible_crm", { entity: "customers", oa_session: g3 })).error, /不匹配/);
    // 完整匹配（research 密钥 + research 助手的凭据）才可用
    assert.equal((await callTool(researchKey, "query_accessible_crm", { entity: "customers", oa_session: g2 })).isError, false);
    for (const g of [g1, g2, g3]) await revokeMcpGrant(db, g);
  });

  it("同一 profile 下两个助手的会话凭据互不通用", async () => {
    const g = await grantFor("alice"); // 绑定「Hermes 助手」
    // 换个助手的 botUserId 重放同一凭据：会话凭据绑定签发时的机器人，仍然只能查提问人自己的数据
    const forged = await db.aiMcpGrant.create({
      data: { tokenHash: hashInboundToken(g), providerId: ids.provider, profileId: ids.profile, userId: ids.alice, conversationId: (await chatOf("alice")).conversationId, botUserId: ids.bot2, expiresAt: new Date(Date.now() + 60_000) },
    }).catch(() => null);
    assert.equal(forged, null, "tokenHash 唯一：不能把凭据改挂到另一个助手");
    // 为二号助手单独签发凭据：两者各自的工具调用都按提问人身份执行，互不影响
    const g2 = await grantFor("alice", ids.profile, undefined, ids.bot2);
    assert.notEqual(g2, g);
    assert.equal((await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: g2 })).isError, false);
    await revokeMcpGrant(db, g2);
    await revokeMcpGrant(db, g);
  });

  it("A 的凭据看不到 B 的数据：按提问人本人的 CRM 数据范围返回", async () => {
    const ga = await grantFor("alice");
    const gb = await grantFor("bob");
    const a = payloadOf(await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: ga }));
    const b = payloadOf(await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: gb }));
    assert.deepEqual(a.items.map((c: { name: string }) => c.name), ["甲公司"]);
    assert.deepEqual(b.items.map((c: { name: string }) => c.name), ["乙公司"]);
    const probe = payloadOf(await callTool(systemKey, "query_accessible_crm", { entity: "customers", keyword: "乙", oa_session: ga }));
    assert.equal(probe.count, 0);
    // 用别人的客户起草跟进同样被拒绝
    const denied = await callTool(systemKey, "draft_crm_followup", { customer: "乙公司", content: "回访", oa_session: ga });
    assert.equal(denied.isError, true);
    assert.match(payloadOf(denied).error, /没有找到你数据范围内的客户「乙公司」/);
    await revokeMcpGrant(db, ga);
    await revokeMcpGrant(db, gb);
  });

  it("提问人没有模块权限时，同一工具返回无权限", async () => {
    const carolChat = { conversationId: (await db.$transaction((tx) => getOrCreateDirect(tx, ids.carol, systemBot))).id, botUserId: systemBot, replyToId: null, threadRootId: null };
    const g = (await issueMcpGrant(db, { providerId: ids.provider, profileId: ids.profile, userId: ids.carol, chat: carolChat }))!;
    const r = await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: g });
    assert.equal(r.isError, true);
    assert.match(payloadOf(r).error, /CRM/);
    await revokeMcpGrant(db, g);
  });

  it("写工具只在提问人的 OA 会话中生成待确认卡片，不直接落库", async () => {
    const g = await grantFor("alice");
    const chat = await chatOf("alice");
    const callsBefore = await db.auditLog.count({ where: { entityType: "ai_mcp", action: "tool_call", userId: ids.alice } });
    const ev = await callTool(systemKey, "draft_calendar_event", { title: "客户拜访", startAt: "2026-12-10 14:00", location: "甲公司", attendees: ["bob"], oa_session: g });
    assert.equal(ev.isError, false, ev.content[0].text);
    assert.equal(payloadOf(ev).status, "pending_confirmation");
    const fu = await callTool(systemKey, "draft_crm_followup", { customer: "甲公司", type: "visit", content: "确认二期需求", oa_session: g });
    assert.equal(payloadOf(fu).status, "pending_confirmation");
    assert.equal(await db.calendarEvent.count(), 0);
    assert.equal(await db.followUp.count(), 0);
    const drafts = await db.aiActionDraft.findMany({ where: { userId: ids.alice }, orderBy: { createdAt: "asc" } });
    assert.deepEqual(drafts.map((d) => [d.kind, d.status, d.conversationId]), [
      ["create_event", "PENDING", chat.conversationId],
      ["crm_followup", "PENDING", chat.conversationId],
    ]);
    for (const d of drafts) {
      const msg = await db.message.findUniqueOrThrow({ where: { id: d.messageId! } });
      assert.equal(msg.conversationId, chat.conversationId);
      assert.equal(msg.senderId, systemBot);
      assert.equal((JSON.parse(msg.content) as Card).draft?.ownerId, ids.alice);
    }
    assert.equal(await db.auditLog.count({ where: { entityType: "ai_mcp", action: "tool_call", userId: ids.alice } }), callsBefore + 2);
    await revokeMcpGrant(db, g);
  });

  it("Agent 未启用的工具、已停用的 Agent 都拒绝调用", async () => {
    const g = await grantFor("alice");
    // tools/list 是该 profile 下所有 Agent 工具的并集：两个默认 profile 的助手一起收窄
    await db.aiAgent.updateMany({ where: { id: { in: [ids.agent, ids.agent2] } }, data: { enabledTools: JSON.stringify(["query_accessible_crm"]) } });
    try {
      assert.match(payloadOf(await callTool(systemKey, "draft_crm_followup", { customer: "甲公司", content: "x", oa_session: g })).error, /未启用/);
      const list = await mcp(systemKey, { jsonrpc: "2.0", id: 1, method: "tools/list" });
      assert.deepEqual(list.body!.result.tools.map((t: { name: string }) => t.name), ["query_accessible_crm", ...PUSH_TOOL_NAMES]);
      await db.aiAgent.update({ where: { id: ids.agent }, data: { enabled: false } });
      assert.match(payloadOf(await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: g })).error, /已停用/);
    } finally {
      await db.aiAgent.updateMany({ where: { id: { in: [ids.agent, ids.agent2] } }, data: { enabledTools: JSON.stringify(AI_TOOL_NAMES) } });
      await db.aiAgent.update({ where: { id: ids.agent }, data: { enabled: true } });
      await revokeMcpGrant(db, g);
    }
  });

  it(`每轮会话凭据最多调用 ${MCP_GRANT_MAX_CALLS} 次工具`, async () => {
    const g = await grantFor("alice");
    let last: McpToolResult | null = null;
    for (let i = 0; i <= MCP_GRANT_MAX_CALLS; i++) last = await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: g });
    assert.equal(last!.isError, true);
    assert.match(payloadOf(last!).error, /超过上限/);
    await revokeMcpGrant(db, g);
  });

  it("停用：连接密钥与进行中的会话凭据立即失效；重新启用后原密钥恢复可用", async () => {
    const g = await grantFor("alice");
    const r = await setMcpCredentialEnabled(db, await viewer("admin"), ids.profile, false);
    assert.equal(r.grants, 1);
    assert.equal((await mcp(systemKey, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
    assert.equal(await issueMcpGrant(db, { providerId: ids.provider, profileId: ids.profile, userId: ids.alice, chat: await chatOf("alice") }), null, "停用期间不再签发会话凭据");
    await setMcpCredentialEnabled(db, await viewer("admin"), ids.profile, true);
    assert.equal((await mcp(systemKey, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
    assert.match(payloadOf(await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: g })).error, /已撤销/);
  });

  it("撤销会话授权只影响会话凭据；轮换密钥后旧密钥立即失效", async () => {
    const g = await grantFor("alice");
    assert.equal((await revokeMcpProfileGrants(db, await viewer("admin"), ids.profile)).grants, 1);
    assert.match(payloadOf(await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: g })).error, /已撤销/);
    const rotated = await issueMcpCredential(db, await viewer("admin"), ids.profile);
    assert.equal(rotated.rotated, true);
    assert.equal((await mcp(systemKey, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401);
    systemKey = rotated.token;
    assert.equal((await mcp(systemKey, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 200);
  });
});

describe("Hermes 对话中通过 MCP 回调 OA（端到端）", () => {
  async function ask(userKey: string, text: string) {
    const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], systemBot));
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: ids[userKey], content: buildPlainTiptapDoc(text) }));
    hermesRequests.length = 0;
    hermesMcpResults.length = 0;
    await dispatchAiReplies(sent.message.id);
    const reply = await db.message.findFirstOrThrow({ where: { conversationId: conv.id, senderId: systemBot, type: "TEXT" }, orderBy: { seq: "desc" } });
    return { conv, reply };
  }

  it("每轮为提问人签发凭据写入系统提示；Hermes 回调查询 + 起草跟进；回复结束后凭据撤销；界面不显示凭据", async () => {
    plan = {
      calls: [
        { name: "query_accessible_crm", args: { entity: "customers" } },
        { name: "draft_crm_followup", args: { customer: "甲公司", type: "call", content: "电话确认报价", nextAt: "2026-12-20 10:00" } },
      ],
      echoToken: true,
    };
    try {
      const { conv, reply } = await ask("alice", "查一下我的客户，并记录一次电话跟进");
      assert.equal(hermesRequests.length, 1);
      const req = hermesRequests[0];
      assert.equal(req.body.tools, undefined, "Hermes 请求里不带 OpenAI tools");
      const token = req.system.match(/oas_[A-Za-z0-9_-]+/)![0];
      assert.match(req.system, /oa_session/);
      assert.deepEqual(payloadOf(hermesMcpResults[0]).items.map((c: { name: string }) => c.name), ["甲公司"]);
      assert.equal(payloadOf(hermesMcpResults[1]).status, "pending_confirmation");

      const grant = await db.aiMcpGrant.findFirstOrThrow({ where: { userId: ids.alice }, orderBy: { createdAt: "desc" } });
      assert.equal(grant.conversationId, conv.id);
      assert.ok(grant.revokedAt, "本轮结束后凭据被撤销");
      assert.match(payloadOf(await callTool(systemKey, "query_accessible_crm", { entity: "customers", oa_session: token })).error, /已撤销/);

      assert.ok(!reply.text.includes(token));
      assert.equal(reply.text, "已处理，凭据 [已隐藏]");
      const progress = aiReplyAttrs(JSON.parse(reply.content))?.progress;
      assert.deepEqual(progress, ["👥 查询可见客户 / 商机", "🤝 记录客户跟进"]);
      assert.ok(!reply.content.includes(token));

      const draft = await db.aiActionDraft.findFirstOrThrow({ where: { userId: ids.alice, kind: "crm_followup" }, orderBy: { createdAt: "desc" } });
      assert.equal(draft.conversationId, conv.id);
      assert.equal(draft.status, "PENDING");
      assert.equal(await db.followUp.count(), 0);
    } finally {
      plan = { calls: [] };
    }
  });

  it("没有配置连接密钥的 Hermes 不签发凭据，系统提示里也没有 MCP 说明", async () => {
    await revokeMcpCredential(db, await viewer("admin"), ids.profile);
    try {
      await ask("bob", "你好");
      assert.ok(!/oas_|oa_session/.test(hermesRequests[0].system));
      assert.equal((await mcp(systemKey, { jsonrpc: "2.0", id: 1, method: "ping" })).status, 401, "吊销后旧密钥失效");
    } finally {
      systemKey = (await issueMcpCredential(db, await viewer("admin"), ids.profile)).token;
    }
  });

  it("审计日志与消息中都不含任何明文连接密钥或会话凭据", async () => {
    const logs = await db.auditLog.findMany({ where: { entityType: "ai_mcp" } });
    assert.ok(logs.length > 10);
    for (const l of logs) assert.ok(!/oamcp_|oas_/.test(`${l.detail ?? ""}${l.entityId}`), l.detail ?? "");
    const msgs = await db.message.findMany();
    for (const m of msgs) assert.ok(!/oamcp_|oas_[A-Za-z0-9_-]{8,}/.test(m.content + m.text), m.text);
  });
});
