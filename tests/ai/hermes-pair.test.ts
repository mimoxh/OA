/* eslint-disable @typescript-eslint/no-explicit-any -- 断言接口返回的任意 JSON */
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createHermesProfile, createHermesProfileSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { resetRateLimits } from "@/lib/ai/rate-limit";
import { decryptApiKey } from "@/lib/ai/secret";
import { hashInboundToken } from "@/lib/im/webhook-crypto";
import { handleMcpHttp, issueMcpCredential, setMcpCredentialEnabled } from "@/lib/ai/mcp";
import {
  createHermesPairTokenSchema,
  getHermesPairTokenStatus,
  handleHermesPairPlanPost,
  handleHermesPairScriptGet,
  handleHermesPairSyncPost,
  HERMES_PAIR_TTL_MS,
  issueHermesPairToken,
  revokeHermesPairToken,
} from "@/lib/ai/hermes-pair";
import { GET as scriptRoute } from "@/app/api/ai/hermes/pair/[token]/route";
import { POST as syncRoute } from "@/app/api/ai/hermes/pair/sync/route";
import { POST as planRoute } from "@/app/api/ai/hermes/pair/plan/route";

const BASE = "http://oa-lan.test:3101";
const fakeKey = (tail: string) => ["placeholder", "x".repeat(16), tail].join("-");
const ids: Record<string, string> = {};
const secrets: string[] = [];

const viewer = async (key: string) => (await loadAiViewer(db, ids[key]))!;
const tokenOf = (command: string) => /\/api\/ai\/hermes\/pair\/(hpair_[A-Za-z0-9_-]+)/.exec(command)![1];

async function issue(userKey: string, providerKey: string, extra: Record<string, unknown> = {}, now?: Date) {
  const r = await issueHermesPairToken(db, await viewer(userKey), createHermesPairTokenSchema.parse({ providerId: ids[providerKey], ...extra }), now);
  const token = tokenOf(r.command);
  secrets.push(token);
  return { ...r, token };
}

const post = (url: string, token: string | null, body: unknown) =>
  new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });

async function sync(token: string | null, body: unknown, now?: Date) {
  const res = await handleHermesPairSyncPost(post(`${BASE}/api/ai/hermes/pair/sync`, token, body), db, now);
  return { status: res.status, body: (await res.json()) as any };
}

async function getScript(token: string, now?: Date) {
  const res = await handleHermesPairScriptGet(new Request(`${BASE}/api/ai/hermes/pair/${token}`), token, db, now);
  // 报错脚本也以 200 下发（见 scriptError），真实状态在 X-OA-Pair-Status
  return { status: Number(res.headers.get("x-oa-pair-status") ?? res.status), http: res.status, type: res.headers.get("content-type") ?? "", text: await res.text() };
}

before(async () => {
  process.env.OA_PUBLIC_BASE_URL = BASE;
  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const adminRole = await role("admin", ["admin"], { system: true });
  const aiUser = await role("ai-user", ["oa:view", "ai:use"]);
  const none = await role("none", ["oa:view"]);
  const user = async (key: string, roleId: string) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@pair.test`, name: key, passwordHash: "x", roleId } })).id;
  };
  await user("admin", adminRole.id);
  await user("alice", aiUser.id);
  await user("bob", aiUser.id);
  await user("dave", none.id);
  ids.aiUserRole = aiUser.id;
  ids.noneRole = none.id;
  const admin = await viewer("admin");
  const alice = await viewer("alice");
  ids.sys = (await createProvider(db, admin, createProviderSchema.parse({ name: "公司 Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl: "http://127.0.0.1:8642", apiKey: fakeKey("DEF0") }))).id;
  ids.mine = (await createProvider(db, alice, createProviderSchema.parse({ name: "我的 Hermes", kind: "HERMES", baseUrl: "http://127.0.0.1:8642" }))).id;
  ids.openai = (await createProvider(db, admin, createProviderSchema.parse({ name: "OpenAI", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: "http://127.0.0.1:9", models: ["m"], allowPrivateNetwork: true }))).id;
  // 已有 profile：research 有独立地址与启用中的 MCP 密钥；ops 的 MCP 被管理员停用
  ids.research = (await createHermesProfile(db, admin, createHermesProfileSchema.parse({ providerId: ids.sys, name: "research", apiKey: fakeKey("OLD1"), baseUrlOverride: "http://10.0.0.5:8650" }))).id;
  ids.ops = (await createHermesProfile(db, admin, createHermesProfileSchema.parse({ providerId: ids.sys, name: "ops", apiKey: fakeKey("OPS1") }))).id;
  const cred = await issueMcpCredential(db, admin, ids.research);
  secrets.push(cred.token);
  ids.researchKey = cred.token;
  const opsCred = await issueMcpCredential(db, admin, ids.ops);
  secrets.push(opsCred.token);
  await setMcpCredentialEnabled(db, admin, ids.ops, false);
});

after(async () => {
  await db.$disconnect();
});

beforeEach(() => resetRateLimits());

describe("Hermes 一键配对：令牌签发与权限隔离", () => {
  it("签发：只保存 SHA-256 哈希与末 4 位；15 分钟有效；界面展示与脚本预览不含令牌", async () => {
    const now = new Date("2026-12-04T08:00:00Z");
    const r = await issue("admin", "sys", {}, now);
    assert.match(r.token, /^hpair_[A-Za-z0-9_-]{43}$/);
    const row = await db.aiHermesPairToken.findUniqueOrThrow({ where: { id: r.tokenId } });
    assert.equal(row.tokenHash, hashInboundToken(r.token));
    assert.equal(row.tokenHint, r.token.slice(-4));
    assert.equal(r.tokenHint, r.token.slice(-4));
    assert.equal(row.expiresAt.getTime() - now.getTime(), HERMES_PAIR_TTL_MS);
    assert.equal(row.autoGenerateKeys, true);
    assert.equal(row.syncMcp, true);
    assert.ok(!JSON.stringify(row).includes(r.token), "数据库行不含令牌明文");
    assert.equal(r.command, `curl -fsSL '${BASE}/api/ai/hermes/pair/${r.token}' | bash`);
    assert.equal(r.dryRunCommand, `curl -fsSL '${BASE}/api/ai/hermes/pair/${r.token}' | bash -s -- --dry-run`);
    assert.ok(!r.commandMasked.includes(r.token) && r.commandMasked.includes(`••••${r.token.slice(-4)}`));
    assert.ok(!r.scriptPreview.includes(r.token), "脚本预览不含令牌");
    assert.ok(r.scriptPreview.includes(`${BASE}/api/ai/hermes/pair/sync`));
    assert.equal(r.isLoopback, false);
    const logs = await db.auditLog.findMany({ where: { entityType: "ai_hermes_pair", entityId: ids.sys } });
    assert.ok(logs.some((l) => l.action === "issue_token"));
    assert.ok(logs.every((l) => !(l.detail ?? "").includes(r.token)));
  });

  it("OA_PUBLIC_BASE_URL 是回环地址时标记 isLoopback（界面提示 NAS 可能无法访问）", async () => {
    process.env.OA_PUBLIC_BASE_URL = "http://127.0.0.1:3000";
    try {
      assert.equal((await issue("admin", "sys")).isLoopback, true);
      process.env.OA_PUBLIC_BASE_URL = "http://localhost:3000";
      assert.equal((await issue("admin", "sys")).isLoopback, true);
    } finally {
      process.env.OA_PUBLIC_BASE_URL = BASE;
    }
  });

  it("系统级连接需 settings:ai；个人连接只有创建者本人（超级管理员也不行）；非 Hermes 服务拒绝", async () => {
    await assert.rejects(issue("alice", "sys"), /不存在或无权访问/);
    await assert.rejects(issue("dave", "sys"), /不存在或无权访问/);
    await assert.rejects(issue("admin", "mine"), /不存在或无权访问/, "超级管理员不能操作他人的个人连接");
    await assert.rejects(issue("bob", "mine"), /不存在或无权访问/);
    await assert.rejects(issue("admin", "openai"), /不是 Hermes 连接/);
    const mine = await issue("alice", "mine");
    await assert.rejects(getHermesPairTokenStatus(db, await viewer("admin"), mine.tokenId), /不存在或无权访问/);
    await assert.rejects(revokeHermesPairToken(db, await viewer("bob"), mine.tokenId), /不存在或无权访问/);
    assert.equal((await getHermesPairTokenStatus(db, await viewer("alice"), mine.tokenId)).status, "pending");
  });

  it("目录参数：去空白、拒绝换行与相对路径", () => {
    assert.equal(createHermesPairTokenSchema.parse({ providerId: "x", hermesDir: "  /opt/data  " }).hermesDir, "/opt/data");
    assert.equal(createHermesPairTokenSchema.parse({ providerId: "x", hermesDir: "   " }).hermesDir, null);
    assert.throws(() => createHermesPairTokenSchema.parse({ providerId: "x", hermesDir: "/opt/data\nrm -rf /" }), /换行/);
    assert.throws(() => createHermesPairTokenSchema.parse({ providerId: "x", hermesDir: "data" }), /绝对路径/);
  });
});

describe("Hermes 一键配对：脚本拉取、dry-run 计划与一次性消费", () => {
  it("GET 返回 bash 脚本且可重复拉取、不消耗令牌；无效 / 作废 / 过期令牌返回可执行的报错脚本", async () => {
    const r = await issue("admin", "sys", { hermesDir: "/vol1/1000/docker/hermes/data", autoGenerateKeys: false });
    for (let i = 0; i < 3; i++) {
      const s = await getScript(r.token);
      assert.equal(s.status, 200);
      assert.match(s.type, /text\/x-shellscript/);
      assert.ok(s.text.startsWith("#!/usr/bin/env bash"));
      assert.ok(s.text.includes(`OA_PAIR_TOKEN='${r.token}'`));
      assert.ok(s.text.includes("DEFAULT_AUTO_GEN=0"));
      assert.ok(s.text.includes("DEFAULT_HERMES_DIR='/vol1/1000/docker/hermes/data'"));
    }
    assert.equal((await db.aiHermesPairToken.findUniqueOrThrow({ where: { id: r.tokenId } })).consumedAt, null);
    // 路由文件接线
    const viaRoute = await scriptRoute(new Request(`${BASE}/api/ai/hermes/pair/${r.token}`), { params: Promise.resolve({ token: r.token }) });
    assert.equal(viaRoute.status, 200);

    const bad = await getScript("hpair_" + "x".repeat(43));
    assert.equal(bad.status, 401);
    assert.equal(bad.http, 200, "curl -f 才会把报错脚本交给 bash 执行");
    assert.match(bad.text, /^echo .*配对令牌无效.* >&2; exit 1/);
    assert.equal((await getScript(r.token, new Date(Date.now() + HERMES_PAIR_TTL_MS + 1000))).status, 410);
    await revokeHermesPairToken(db, await viewer("admin"), r.tokenId);
    const revoked = await getScript(r.token);
    assert.equal(revoked.status, 410);
    assert.match(revoked.text, /已作废/);
  });

  it("plan（--dry-run）：只看名称、返回新增 / 更新与 MCP 处理方式，不写库、不消耗令牌", async () => {
    const r = await issue("admin", "sys");
    const res = await planRoute(post(`${BASE}/api/ai/hermes/pair/plan`, r.token, { profiles: [{ name: "default" }, { name: "research" }, { name: "ops" }, { name: "newbie" }, { name: "hermes" }] }));
    assert.equal(res.status, 200);
    const body = (await res.json()) as any;
    const byName = Object.fromEntries(body.profiles.map((p: any) => [p.name, p]));
    const strip = (p: any) => Object.fromEntries(Object.entries(p).filter(([k]) => k !== "agent"));
    assert.deepEqual(strip(byName.default), { name: "default", exists: true, mcp: "issue" });
    assert.deepEqual(strip(byName.research), { name: "research", exists: true, mcp: "keep_existing" });
    assert.deepEqual(strip(byName.ops), { name: "ops", exists: true, mcp: "keep_disabled" });
    assert.deepEqual(strip(byName.newbie), { name: "newbie", exists: false, mcp: "issue" });
    assert.equal(body.autoCreateAgents, true);
    assert.equal(body.agentVisibility, "PRIVATE");
    assert.deepEqual(byName.default.agent, { action: "create", agentName: "公司 Hermes", reason: null });
    assert.deepEqual(byName.newbie.agent, { action: "create", agentName: "newbie", reason: null });
    assert.equal(body.skippedProfiles[0].name, "hermes");
    assert.equal(await db.aiHermesProfile.count({ where: { name: "newbie" } }), 0);
    assert.equal((await db.aiHermesPairToken.findUniqueOrThrow({ where: { id: r.tokenId } })).consumedAt, null);
    const noMcp = (await (await handleHermesPairPlanPost(post(`${BASE}/x`, r.token, { profiles: [{ name: "default" }], syncMcp: false }), db)).json()) as any;
    assert.equal(noMcp.profiles[0].mcp, "skip");
    assert.equal((await handleHermesPairPlanPost(post(`${BASE}/x`, null, { profiles: [{ name: "default" }] }), db)).status, 401);
    await revokeHermesPairToken(db, await viewer("admin"), r.tokenId);
  });

  it("并发 / 重放：同一令牌同时提交 5 次只有 1 次成功，其余 409；之后再提交仍为 409", async () => {
    const r = await issue("alice", "mine");
    const body = { profiles: [{ name: "default", apiKey: fakeKey("MINE") }, { name: "alpha", apiKey: fakeKey("ALPH") }] };
    const results = await Promise.all(Array.from({ length: 5 }, () => sync(r.token, body)));
    assert.deepEqual(results.map((x) => x.status).sort(), [200, 409, 409, 409, 409]);
    assert.equal(await db.aiHermesProfile.count({ where: { providerId: ids.mine, name: "alpha" } }), 1);
    assert.equal(await db.aiMcpCredential.count({ where: { providerId: ids.mine } }), 2, "每个 profile 恰好一把 MCP 密钥，没有被并发重复签发");
    const again = await sync(r.token, body);
    assert.equal(again.status, 409);
    assert.match(again.body.error, /已使用|已被使用/);
    assert.equal((await getScript(r.token)).status, 409, "用过的令牌也不能再拉取脚本");
    assert.deepEqual(await revokeHermesPairToken(db, await viewer("alice"), r.tokenId), { revoked: false, alreadyConsumed: true });
  });

  it("过期 / 作废 / 签发人失去权限 / 无效格式都拒绝，且不写入任何 profile", async () => {
    const expired = await issue("admin", "sys");
    const r1 = await sync(expired.token, { profiles: [{ name: "late1" }] }, new Date(Date.now() + HERMES_PAIR_TTL_MS + 5000));
    assert.equal(r1.status, 410);
    assert.match(r1.body.error, /过期/);
    const revoked = await issue("admin", "sys");
    assert.deepEqual(await revokeHermesPairToken(db, await viewer("admin"), revoked.tokenId), { revoked: true, alreadyConsumed: false });
    assert.equal((await sync(revoked.token, { profiles: [{ name: "late2" }] })).status, 410);
    // 签发后权限被收回：令牌随之失效
    const lost = await issue("bob", "mine2" in ids ? "mine2" : "mine").catch(() => null);
    assert.equal(lost, null, "bob 不能为 alice 的连接签发");
    const aliceToken = await issue("alice", "mine");
    await db.user.update({ where: { id: ids.alice }, data: { roleId: ids.noneRole } });
    try {
      const r3 = await sync(aliceToken.token, { profiles: [{ name: "late3" }] });
      assert.equal(r3.status, 403);
    } finally {
      await db.user.update({ where: { id: ids.alice }, data: { roleId: ids.aiUserRole } });
    }
    assert.equal((await sync("not-a-token", { profiles: [{ name: "x" }] })).status, 401);
    assert.equal((await sync(null, { profiles: [{ name: "x" }] })).status, 401);
    assert.equal(await db.aiHermesProfile.count({ where: { name: { startsWith: "late" } } }), 0);
    await revokeHermesPairToken(db, await viewer("alice"), aliceToken.tokenId);
  });

  it("请求体不合法时返回 400 且不消耗令牌（修正后可以用同一令牌重试）", async () => {
    const r = await issue("admin", "sys");
    assert.equal((await sync(r.token, "{not json")).status, 400);
    assert.equal((await sync(r.token, { profiles: [] })).status, 400);
    const allBad = await sync(r.token, { profiles: [{ name: "hermes" }, { name: "Bad Name!" }] });
    assert.equal(allBad.status, 400);
    assert.equal((await db.aiHermesPairToken.findUniqueOrThrow({ where: { id: r.tokenId } })).consumedAt, null);
    await revokeHermesPairToken(db, await viewer("admin"), r.tokenId);
  });

  it("重新生成（revokePrevious）作废本人此前未使用的令牌", async () => {
    const a = await issue("admin", "sys");
    const b = await issue("admin", "sys", { revokePrevious: true });
    assert.equal((await getHermesPairTokenStatus(db, await viewer("admin"), a.tokenId)).status, "revoked");
    assert.equal((await getHermesPairTokenStatus(db, await viewer("admin"), b.tokenId)).status, "pending");
    await revokeHermesPairToken(db, await viewer("admin"), b.tokenId);
  });
});

describe("Hermes 一键配对：同步 upsert 与 MCP 自动签发", () => {
  let resp: any;
  let tokenId = "";

  before(async () => {
    const r = await issue("admin", "sys");
    tokenId = r.tokenId;
    const keys = { default: fakeKey("DEF1"), research: fakeKey("RSC2"), writer: fakeKey("WRT3"), coder: fakeKey("COD4"), ops: fakeKey("OPS1") };
    secrets.push(...Object.values(keys));
    const res = await syncRoute(
      post(`${BASE}/api/ai/hermes/pair/sync`, r.token, {
        hermesDir: "/vol1/1000/docker/hermes/data",
        profiles: [
          { name: "default", apiKey: keys.default, hasLocalMcpKey: false },
          { name: "research", apiKey: keys.research, hasLocalMcpKey: true },
          { name: "writer", apiKey: keys.writer, apiKeyGenerated: true, modelName: "writer-v2" },
          { name: "Coder", apiKey: keys.coder },
          { name: "ops", apiKey: keys.ops },
          { name: "hermes", apiKey: fakeKey("NOPE") },
          { name: "Bad Name!", apiKey: fakeKey("NOPE") },
          { name: "coder", apiKey: fakeKey("DUP0") },
          { name: "nokey" },
        ],
      }),
    );
    assert.equal(res.status, 200);
    resp = await res.json();
    resp.keys = keys;
  });

  it("upsert 全部合法 profile：新建的启用、名称规范化；保留名 / 非法名 / 重名跳过", async () => {
    const s = resp.summary;
    assert.deepEqual(s.createdProfiles.sort(), ["coder", "nokey", "writer"]);
    assert.deepEqual(s.updatedProfiles.sort(), ["default", "ops", "research"]);
    assert.deepEqual(s.skippedProfiles.map((x: any) => x.name), ["hermes", "Bad Name!", "coder"]);
    assert.match(s.skippedProfiles[0].reason, /别名/);
    const writer = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids.sys, name: "writer" } });
    assert.equal(writer.enabled, true);
    assert.equal(writer.modelName, "writer-v2", "带上 API_SERVER_MODEL_NAME 时用作模型 id");
    assert.equal((await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids.sys, name: "coder" } })).modelName, "coder");
    assert.equal((await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids.sys, name: "nokey" } })).apiKeyEncrypted, null);
    assert.equal(await db.aiHermesProfile.count({ where: { name: { in: ["hermes", "bad name!"] } } }), 0);
    assert.deepEqual(s.apiKeysGenerated, ["writer"]);
    assert.equal(s.restartRequired, true);
    assert.equal(s.hermesDir, "/vol1/1000/docker/hermes/data");
  });

  it("API_SERVER_KEY 加密保存；不破坏已有 baseUrlOverride 与启用状态", async () => {
    const research = await db.aiHermesProfile.findUniqueOrThrow({ where: { id: ids.research } });
    assert.equal(research.baseUrlOverride, "http://10.0.0.5:8650");
    assert.ok(!research.apiKeyEncrypted!.includes(resp.keys.research));
    assert.equal(decryptApiKey(research.apiKeyEncrypted), resp.keys.research);
    const def = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids.sys, name: "default" } });
    assert.equal(decryptApiKey(def.apiKeyEncrypted), resp.keys.default);
    const ops = resp.summary.profiles.find((p: any) => p.name === "ops");
    assert.equal(ops.apiKeyChanged, false, "Key 未变化时不重写");
  });

  it("已有启用中的 MCP 密钥不覆写；停用的保持停用；缺失的每 profile 签发一把并只在本次响应返回明文", async () => {
    const research = await db.aiMcpCredential.findUniqueOrThrow({ where: { profileId: ids.research } });
    assert.equal(research.tokenHash, hashInboundToken(ids.researchKey), "research 原有密钥未被轮换");
    assert.equal((await db.aiMcpCredential.findUniqueOrThrow({ where: { profileId: ids.ops } })).enabled, false);
    const s = resp.summary;
    assert.deepEqual(s.mcpIssued.sort(), ["coder", "default", "nokey", "writer"]);
    assert.deepEqual(s.mcpKeptExisting, ["research"]);
    assert.deepEqual(s.mcpKeptDisabled, ["ops"]);
    assert.equal(s.profiles.find((p: any) => p.name === "research").localMcpKeyMissing, false);
    const configs = Object.fromEntries(resp.mcpConfigs.map((c: any) => [c.profileName, c]));
    assert.equal(configs.research.mcpKey, undefined);
    assert.equal(configs.ops.mcpKey, undefined);
    assert.equal(resp.mcpUrl, `${BASE}/api/ai/mcp`);
    assert.equal(resp.mcpServerName, "oa");
    assert.equal(resp.mcpKeyEnv, "OA_MCP_KEY");
    for (const name of ["default", "writer", "coder", "nokey"]) {
      const c = configs[name];
      assert.match(c.mcpKey, /^oamcp_[A-Za-z0-9_-]{43}$/);
      secrets.push(c.mcpKey);
      const profile = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids.sys, name }, include: { mcpCredential: true } });
      assert.equal(profile.mcpCredential!.tokenHash, hashInboundToken(c.mcpKey));
      assert.equal(profile.mcpCredential!.enabled, true);
      assert.equal(c.keyMask, `••••${c.mcpKey.slice(-4)}`);
    }
    // 新签发的密钥能直接通过 OA 的 MCP 认证
    const mcp = await handleMcpHttp(
      new Request(`${BASE}/api/ai/mcp`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${configs.writer.mcpKey}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) }),
      db,
    );
    assert.equal(mcp.status, 200);
  });

  it("状态接口返回脱敏摘要；摘要、数据库与审计日志中都没有任何密钥或令牌明文", async () => {
    const st = await getHermesPairTokenStatus(db, await viewer("admin"), tokenId);
    assert.equal(st.status, "consumed");
    assert.deepEqual(st.summary!.mcpIssued.sort(), ["coder", "default", "nokey", "writer"]);
    const token = await db.aiHermesPairToken.findUniqueOrThrow({ where: { id: tokenId } });
    const logs = await db.auditLog.findMany();
    const sync = logs.find((l) => l.entityType === "ai_hermes_pair" && l.action === "sync" && l.entityId === ids.sys)!;
    assert.match(sync.detail!, /MCP 新签发/);
    assert.match(sync.detail!, /MCP 保留已有：research/);
    assert.ok(logs.filter((l) => l.entityType === "ai_mcp" && l.action === "issue_key").length >= 4);
    const haystack = JSON.stringify(st) + (token.resultSummary ?? "") + JSON.stringify(logs);
    for (const s of secrets) assert.ok(!haystack.includes(s), `泄露了明文：••••${s.slice(-4)}`);
  });

  it("再次同步（幂等）：不再签发新 MCP 密钥、不新建 profile；--no-mcp 时跳过 MCP", async () => {
    const before = await db.aiMcpCredential.findMany({ orderBy: { id: "asc" }, select: { id: true, tokenHash: true } });
    const r = await issue("admin", "sys");
    const again = await sync(r.token, { profiles: [{ name: "default", apiKey: resp.keys.default, hasLocalMcpKey: true }, { name: "writer", apiKey: resp.keys.writer, hasLocalMcpKey: true }] });
    assert.equal(again.status, 200);
    assert.deepEqual(again.body.summary.createdProfiles, []);
    assert.deepEqual(again.body.summary.mcpIssued, []);
    assert.deepEqual(again.body.summary.mcpKeptExisting.sort(), ["default", "writer"]);
    assert.equal(again.body.summary.restartRequired, false);
    assert.ok(again.body.mcpConfigs.every((c: any) => !c.mcpKey));
    assert.deepEqual(await db.aiMcpCredential.findMany({ orderBy: { id: "asc" }, select: { id: true, tokenHash: true } }), before);

    const r2 = await issue("admin", "sys", { syncMcp: false });
    const noMcp = await sync(r2.token, { profiles: [{ name: "fresh" }] });
    assert.deepEqual(noMcp.body.summary.mcpSkipped, ["fresh"]);
    assert.equal(await db.aiMcpCredential.count({ where: { profile: { name: "fresh" } } }), 0);
    const r3 = await issue("admin", "sys");
    const scriptNoMcp = await sync(r3.token, { profiles: [{ name: "fresh2" }], syncMcp: false });
    assert.deepEqual(scriptNoMcp.body.summary.mcpSkipped, ["fresh2"], "脚本 --no-mcp 优先");
  });
});
