/* eslint-disable @typescript-eslint/no-explicit-any -- 断言接口返回的任意 JSON */
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createAgent, createAgentSchema, createHermesProfile, createHermesProfileSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { resetRateLimits } from "@/lib/ai/rate-limit";
import { AI_DEFAULT_AGENT_TOOLS } from "@/lib/ai/shared";
import { openHermesProfileChat, pickDefaultAgentName } from "@/lib/ai/hermes-chat";
import { visibleProfileAgents } from "@/lib/ai/hermes-profile-agents";
import { createHermesPairTokenSchema, getHermesPairTokenStatus, handleHermesPairPlanPost, handleHermesPairSyncPost, issueHermesPairToken } from "@/lib/ai/hermes-pair";
import { listConversations } from "@/lib/im/queries";

const BASE = "http://oa-lan.test:3101";
const fakeKey = (tail: string) => ["placeholder", "x".repeat(16), tail].join("-");
const ids: Record<string, string> = {};
const secrets: string[] = [];

const viewer = async (key: string) => (await loadAiViewer(db, ids[key]))!;
const tokenOf = (command: string) => /\/api\/ai\/hermes\/pair\/(hpair_[A-Za-z0-9_-]+)/.exec(command)![1];

async function issue(userKey: string, providerKey: string, extra: Record<string, unknown> = {}) {
  const r = await issueHermesPairToken(db, await viewer(userKey), createHermesPairTokenSchema.parse({ providerId: ids[providerKey], ...extra }));
  const token = tokenOf(r.command);
  secrets.push(token);
  return { ...r, token };
}

const post = (url: string, token: string, body: unknown) =>
  new Request(url, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

async function sync(token: string, profiles: { name: string; apiKey?: string }[]) {
  const res = await handleHermesPairSyncPost(post(`${BASE}/api/ai/hermes/pair/sync`, token, { profiles }), db);
  return { status: res.status, body: (await res.json()) as any };
}

async function plan(token: string, names: string[]) {
  const res = await handleHermesPairPlanPost(post(`${BASE}/api/ai/hermes/pair/plan`, token, { profiles: names.map((name) => ({ name })) }), db);
  return { status: res.status, body: (await res.json()) as any };
}

const agentsOf = (providerKey: string) =>
  db.aiAgent.findMany({ where: { providerId: ids[providerKey] }, include: { botUser: { select: { name: true } }, hermesProfile: { select: { name: true } } } });
const profileId = async (providerKey: string, name: string) => (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids[providerKey], name } })).id;
const byProfile = (agents: any[]) => Object.fromEntries(agents.map((a: any) => [a.profileName, a]));

before(async () => {
  process.env.OA_PUBLIC_BASE_URL = BASE;
  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const adminRole = await role("admin", ["admin"], { system: true });
  const aiUser = await role("ai-user", ["oa:view", "ai:use"]);
  const none = await role("none", ["oa:view"]);
  const mgrNoAi = await role("mgr-no-ai", ["oa:view", "settings:ai"]);
  const user = async (key: string, roleId: string) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@auto-chat.test`, name: key, passwordHash: "x", roleId } })).id;
  };
  await user("admin", adminRole.id);
  await user("admin2", adminRole.id);
  await user("alice", aiUser.id);
  await user("bob", aiUser.id);
  await user("dave", none.id);
  await user("mgr", mgrNoAi.id);
  const admin = await viewer("admin");
  const alice = await viewer("alice");
  ids.sys = (await createProvider(db, admin, createProviderSchema.parse({ name: "公司 Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl: "http://127.0.0.1:8642", apiKey: fakeKey("DEF0") }))).id;
  ids.mine = (await createProvider(db, alice, createProviderSchema.parse({ name: "我的 Hermes", kind: "HERMES", baseUrl: "http://127.0.0.1:8642" }))).id;
  // research 已有一个管理员建的全员助手：同步时应沿用，不重复创建
  ids.research = (await createHermesProfile(db, admin, createHermesProfileSchema.parse({ providerId: ids.sys, name: "research", apiKey: fakeKey("RES1") }))).id;
  const researchAgent = await createAgent(
    db,
    admin,
    createAgentSchema.parse({ name: "研究助手", avatarColor: "#3b82f6", providerId: ids.sys, hermesProfileId: ids.research, visibility: "ALL", enabled: true }),
  );
  ids.researchBot = researchAgent.botUserId;
  // ops 已停用：不建助手
  ids.ops = (await createHermesProfile(db, admin, createHermesProfileSchema.parse({ providerId: ids.sys, name: "ops", apiKey: fakeKey("OPS1"), enabled: false }))).id;
});

after(async () => {
  await db.$disconnect();
});

beforeEach(() => resetRateLimits());

describe("一键同步自动建助手：签发选项", () => {
  it("默认开启、可见范围默认 PRIVATE，并持久化到令牌；可关闭", async () => {
    const on = await issue("admin", "sys");
    assert.equal(on.autoCreateAgents, true);
    assert.equal(on.defaultAgentVisibility, "PRIVATE");
    const row = await db.aiHermesPairToken.findUniqueOrThrow({ where: { id: on.tokenId } });
    assert.equal(row.autoCreateAgents, true);
    assert.equal(row.defaultAgentVisibility, "PRIVATE");
    const off = await issue("admin", "sys", { autoCreateAgents: false, defaultAgentVisibility: "ALL" });
    const offRow = await db.aiHermesPairToken.findUniqueOrThrow({ where: { id: off.tokenId } });
    assert.equal(offRow.autoCreateAgents, false);
    assert.equal(offRow.defaultAgentVisibility, "ALL");
    const logs = await db.auditLog.findMany({ where: { entityType: "ai_hermes_pair", action: "issue_token" } });
    assert.ok(logs.some((l) => (l.detail ?? "").includes("不自动建助手")));
    assert.ok(logs.some((l) => (l.detail ?? "").includes("自动建助手（")));
  });

  it("个人连接只能 PRIVATE：签发 ALL 被拒绝；系统级连接支持 PRIVATE 与 ALL", async () => {
    await assert.rejects(issue("alice", "mine", { defaultAgentVisibility: "ALL" }), /只能创建仅自己可见/);
    assert.equal((await issue("alice", "mine", { defaultAgentVisibility: "PRIVATE" })).defaultAgentVisibility, "PRIVATE");
    assert.equal((await issue("admin", "sys", { defaultAgentVisibility: "ALL" })).defaultAgentVisibility, "ALL");
    assert.equal((await issue("admin", "sys", { defaultAgentVisibility: "PRIVATE" })).defaultAgentVisibility, "PRIVATE");
    assert.throws(() => createHermesPairTokenSchema.parse({ providerId: ids.sys, defaultAgentVisibility: "ROLES" }));
  });
});

describe("一键同步自动建助手：计划、首次同步与幂等", () => {
  it("关闭时：同步只登记 profile，不建助手、不建聊天框", async () => {
    const r = await issue("admin", "sys", { autoCreateAgents: false });
    const p = await plan(r.token, ["off-only"]);
    assert.equal(p.body.autoCreateAgents, false);
    assert.equal(p.body.profiles[0].agent, undefined);
    const before = await db.aiAgent.count();
    const s = await sync(r.token, [{ name: "off-only", apiKey: fakeKey("OFF1") }]);
    assert.equal(s.status, 200);
    assert.deepEqual(s.body.summary.createdProfiles, ["off-only"]);
    assert.equal(s.body.summary.agents, undefined);
    assert.equal(await db.aiAgent.count(), before);
    assert.equal((await db.conversation.count({ where: { type: "BOT" } })) + (await db.conversation.count({ where: { type: "DIRECT" } })), 0);
  });

  it("dry-run 计划：预览每个 profile 新建 / 沿用 / 跳过及拟用名称，不写库", async () => {
    const r = await issue("admin", "sys");
    const before = { agents: await db.aiAgent.count(), users: await db.user.count(), convs: await db.conversation.count() };
    const p = await plan(r.token, ["default", "research", "ops", "newbie"]);
    assert.equal(p.status, 200);
    assert.equal(p.body.autoCreateAgents, true);
    assert.equal(p.body.agentVisibility, "PRIVATE");
    const by = Object.fromEntries(p.body.profiles.map((x: any) => [x.name, x.agent]));
    assert.deepEqual(by.default, { action: "create", agentName: "公司 Hermes", reason: null });
    assert.deepEqual(by.research, { action: "reuse", agentName: "研究助手", reason: null });
    assert.equal(by.ops.action, "skip");
    assert.match(by.ops.reason, /profile 已停用/);
    assert.deepEqual(by.newbie, { action: "create", agentName: "newbie", reason: null });
    assert.deepEqual({ agents: await db.aiAgent.count(), users: await db.user.count(), convs: await db.conversation.count() }, before);
    assert.equal((await db.aiHermesPairToken.findUniqueOrThrow({ where: { id: r.tokenId } })).consumedAt, null);
  });

  it("首次同步：为缺助手的启用 profile 新建 PRIVATE 助手（默认只读工具）并为签发人建好私聊，出现在会话列表", async () => {
    const r = await issue("admin", "sys");
    const s = await sync(r.token, [
      { name: "default", apiKey: fakeKey("DEF0") },
      { name: "research", apiKey: fakeKey("RES1") },
      { name: "ops", apiKey: fakeKey("OPS1") },
      { name: "newbie", apiKey: fakeKey("NEW1") },
    ]);
    assert.equal(s.status, 200);
    const sum = s.body.summary;
    assert.equal(sum.autoCreateAgents, true);
    assert.equal(sum.agentVisibility, "PRIVATE");
    assert.deepEqual(sum.agentsCreated.sort(), ["default", "newbie"]);
    assert.deepEqual(sum.agentsReused, ["research"]);
    const by = byProfile(sum.agents);
    assert.equal(by.ops.status, "skipped");
    assert.equal(by.default.agentName, "公司 Hermes");
    assert.equal(by.default.hasChat, true);
    assert.equal(by.research.hasChat, true);
    assert.ok(sum.agents.every((a: any) => !("conversationId" in a)), "脚本响应不下发会话 ID");

    const agents = await agentsOf("sys");
    const created = agents.filter((a) => a.hermesProfile && ["default", "newbie"].includes(a.hermesProfile.name));
    assert.equal(created.length, 2);
    for (const a of created) {
      assert.equal(a.visibility, "PRIVATE");
      assert.equal(a.createdById, ids.admin);
      assert.deepEqual(JSON.parse(a.enabledTools).sort(), [...AI_DEFAULT_AGENT_TOOLS].sort());
    }
    assert.equal(agents.filter((a) => a.hermesProfile?.name === "research").length, 1, "已有助手不重复");
    assert.equal(agents.filter((a) => a.hermesProfile?.name === "ops").length, 0);

    // 签发人的会话列表里能看到这些助手的私聊（含沿用的 research）
    const convs = await listConversations(ids.admin, db);
    const names = convs.map((c) => c.name);
    for (const n of ["公司 Hermes", "newbie", "研究助手"]) assert.ok(names.includes(n), `会话列表包含 ${n}`);

    // 状态接口：签发人拿到会话 ID（「去聊天」链接）；其他管理员看不到会话 ID 与私有助手名
    const mine = await getHermesPairTokenStatus(db, await viewer("admin"), r.tokenId);
    const mineBy = byProfile(mine.summary!.agents!);
    assert.ok(convs.some((c) => c.id === mineBy.default.conversationId));
    const other = await getHermesPairTokenStatus(db, await viewer("admin2"), r.tokenId);
    const otherBy = byProfile(other.summary!.agents!);
    assert.equal(otherBy.default.conversationId, null);
    assert.equal(otherBy.default.agentName, null);
    assert.equal(otherBy.research.agentName, "研究助手");

    // 审计：每个新助手一条 ai_agent create，配对审计记录助手数量；不含任何密钥 / 令牌
    const agentLogs = await db.auditLog.findMany({ where: { entityType: "ai_agent", action: "create", entityId: { in: created.map((a) => a.id) } } });
    assert.equal(agentLogs.length, 2);
    assert.ok(agentLogs.every((l) => (l.detail ?? "").includes("一键同步自动创建")));
    const pairLog = await db.auditLog.findFirstOrThrow({ where: { entityType: "ai_hermes_pair", action: "sync" }, orderBy: { createdAt: "desc" } });
    assert.match(pairLog.detail ?? "", /自动新建助手/);
    const all = JSON.stringify(await db.auditLog.findMany()) + JSON.stringify(await db.aiHermesPairToken.findMany());
    for (const s of [...secrets, fakeKey("DEF0"), fakeKey("NEW1")]) assert.ok(!all.includes(s), "审计 / 摘要不含明文密钥");
  });

  it("再次同步（幂等）：不再新建助手与会话；签发人隐藏的私聊会重新显示", async () => {
    const before = { agents: await db.aiAgent.count(), convs: await db.conversation.count() };
    const hiddenConv = (await listConversations(ids.admin, db)).find((c) => c.name === "newbie")!;
    await db.conversationMember.updateMany({ where: { conversationId: hiddenConv.id, userId: ids.admin }, data: { hidden: true } });
    assert.ok(!(await listConversations(ids.admin, db)).some((c) => c.id === hiddenConv.id));

    const r = await issue("admin", "sys");
    const p = await plan(r.token, ["default", "newbie", "research"]);
    assert.ok(p.body.profiles.every((x: any) => x.agent.action === "reuse"));
    const s = await sync(r.token, [{ name: "default" }, { name: "newbie" }, { name: "research" }]);
    assert.equal(s.status, 200);
    assert.deepEqual(s.body.summary.agentsCreated, []);
    assert.deepEqual(s.body.summary.agentsReused.sort(), ["default", "newbie", "research"]);
    assert.ok(s.body.summary.agents.every((a: any) => a.dmCreated === false));
    assert.deepEqual({ agents: await db.aiAgent.count(), convs: await db.conversation.count() }, before);
    assert.ok((await listConversations(ids.admin, db)).some((c) => c.id === hiddenConv.id), "隐藏的私聊重新出现");
  });

  it("系统级连接 ALL：新建全员可用助手，其他成员可见；名称与已有助手冲突时自动避让", async () => {
    const r = await issue("admin", "sys", { defaultAgentVisibility: "ALL" });
    const s = await sync(r.token, [{ name: "research2", apiKey: fakeKey("RS21") }]);
    assert.equal(s.status, 200);
    assert.equal(s.body.summary.agentVisibility, "ALL");
    const a = s.body.summary.agents[0];
    assert.equal(a.status, "created");
    assert.equal(a.visibility, "ALL");
    const pid = await profileId("sys", "research2");
    const seen = (await visibleProfileAgents(db, await viewer("bob"), [pid])).get(pid);
    assert.equal(seen?.[0].name, a.agentName, "其他成员能看到全员助手");
    // 「公司 Hermes」已被 default 的助手占用：再来一个连接名同名的 default 时用「连接名 · profile」
    assert.equal(pickDefaultAgentName("公司 Hermes", "default", new Set(["公司 Hermes"])), "公司 Hermes · default");
    assert.equal(pickDefaultAgentName("公司 Hermes", "default", new Set(["公司 Hermes", "公司 Hermes · default"])), "公司 Hermes 2");
    assert.ok(Array.from(pickDefaultAgentName("x".repeat(40), "default", new Set())).length <= 30);
  });

  it("个人连接：即使令牌被改成 ALL，同步也收窄为 PRIVATE", async () => {
    const r = await issue("alice", "mine");
    await db.aiHermesPairToken.update({ where: { id: r.tokenId }, data: { defaultAgentVisibility: "ALL" } });
    const p = await plan(r.token, ["default"]);
    assert.equal(p.body.agentVisibility, "PRIVATE");
    const s = await sync(r.token, [{ name: "default", apiKey: fakeKey("MIN1") }]);
    assert.equal(s.status, 200);
    assert.equal(s.body.summary.agentVisibility, "PRIVATE");
    assert.equal(s.body.summary.agents[0].visibility, "PRIVATE");
    assert.equal(s.body.summary.agents[0].agentName, "我的 Hermes");
    const agents = await agentsOf("mine");
    assert.equal(agents.length, 1);
    assert.equal(agents[0].visibility, "PRIVATE");
    assert.ok((await listConversations(ids.alice, db)).some((c) => c.name === "我的 Hermes"));
  });

  it("签发人没有 ai:use：同步照常，但助手全部跳过并说明原因", async () => {
    const r = await issue("mgr", "sys");
    const s = await sync(r.token, [{ name: "mgr-only", apiKey: fakeKey("MGR1") }]);
    assert.equal(s.status, 200);
    assert.equal(s.body.summary.agents[0].status, "skipped");
    assert.match(s.body.summary.agents[0].reason, /ai:use/);
    assert.equal((await agentsOf("sys")).filter((a) => a.hermesProfile?.name === "mgr-only").length, 0);
  });
});

describe("profile 卡片：建助手并开聊 / 去聊天", () => {
  it("没有可见助手时：普通成员不能在系统级连接上新建（403、不写库）；管理员新建仅自己可见的助手并建私聊，再次点击沿用同一会话", async () => {
    const pid = await profileId("sys", "default");
    // default 的助手是 admin 的私有助手，bob 与 admin2 都看不到
    const before = await db.aiAgent.count();
    await assert.rejects(openHermesProfileChat(db, await viewer("bob"), pid), (e: any) => e.status === 403 && /仅管理员可使用系统级模型创建助手/.test(e.message));
    assert.equal(await db.aiAgent.count(), before);
    const first = await openHermesProfileChat(db, await viewer("admin2"), pid);
    assert.equal(first.created, true);
    const mine = (await agentsOf("sys")).filter((a) => a.createdById === ids.admin2);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].visibility, "PRIVATE");
    assert.equal(first.agentName, "公司 Hermes", "他人的私有助手名不占用 admin2 的命名空间");
    assert.ok((await listConversations(ids.admin2, db)).some((c) => c.id === first.conversationId));
    const again = await openHermesProfileChat(db, await viewer("admin2"), pid);
    assert.deepEqual(again, { ...first, created: false });
    assert.equal((await agentsOf("sys")).filter((a) => a.createdById === ids.admin2).length, 1);
  });

  it("普通成员在本人的个人连接上可以建助手并开聊", async () => {
    const alice = await viewer("alice");
    const notes = await createHermesProfile(db, alice, createHermesProfileSchema.parse({ providerId: ids.mine, name: "notes", apiKey: fakeKey("NOT1") }));
    const r = await openHermesProfileChat(db, alice, notes.id);
    assert.equal(r.created, true);
    const a = (await agentsOf("mine")).find((x) => x.hermesProfile?.name === "notes");
    assert.equal(a?.visibility, "PRIVATE");
    assert.equal(a?.createdById, ids.alice);
    assert.ok((await listConversations(ids.alice, db)).some((c) => c.id === r.conversationId));
  });

  it("已有共享助手时直接复用（去聊天），不新建", async () => {
    const before = await db.aiAgent.count();
    const r = await openHermesProfileChat(db, await viewer("bob"), ids.research);
    assert.equal(r.created, false);
    assert.equal(r.agentName, "研究助手");
    assert.equal(await db.aiAgent.count(), before);
    const conv = await db.conversation.findUniqueOrThrow({ where: { id: r.conversationId }, include: { members: true } });
    assert.deepEqual(conv.members.map((m) => m.userId).sort(), [ids.bob, ids.researchBot].sort());
  });

  it("profile 停用、连接停用、无 ai:use、他人的个人连接都拒绝", async () => {
    await assert.rejects(openHermesProfileChat(db, await viewer("admin"), ids.ops), /profile 已停用/);
    await assert.rejects(openHermesProfileChat(db, await viewer("dave"), ids.research), /不存在或无权访问/);
    await assert.rejects(openHermesProfileChat(db, await viewer("mgr"), ids.research), /ai:use/);
    const alicePid = await profileId("mine", "default");
    await assert.rejects(openHermesProfileChat(db, await viewer("bob"), alicePid), /不存在或无权访问/);
    await assert.rejects(openHermesProfileChat(db, await viewer("admin"), alicePid), /不存在或无权访问/, "管理员也不能操作他人的个人连接");
    await assert.rejects(openHermesProfileChat(db, await viewer("admin"), "nope"), /不存在或无权访问/);
    await db.aiProvider.update({ where: { id: ids.sys }, data: { enabled: false } });
    try {
      await assert.rejects(openHermesProfileChat(db, await viewer("admin"), ids.research), /连接已停用/);
      await assert.rejects(openHermesProfileChat(db, await viewer("bob"), ids.research), /不存在或无权访问/, "普通成员看不到停用的系统连接");
    } finally {
      await db.aiProvider.update({ where: { id: ids.sys }, data: { enabled: true } });
    }
  });
});
