// 助手的模型归属：系统级模型服务 / Hermes 连接仅 AI 管理员（settings:ai）可用来建助手，普通成员只能用本人的个人模型服务
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import {
  AiAdminError,
  canBindAgentProvider,
  createAgent,
  createAgentSchema,
  createHermesProfile,
  createHermesProfileSchema,
  createProvider,
  createProviderSchema,
  deleteAgent,
  loadAiSettings,
  needsProviderSwitch,
  setAgentEnabled,
  setAgentPersona,
  updateAgent,
  updateAgentSchema,
} from "@/lib/ai/admin";
import { agentRouteUser, createAgentResponse, updateAgentResponse } from "@/lib/ai/agent-route";
import { resolveAssistAgent } from "@/lib/ai/assist";
import { ensureProfileChat, openHermesProfileChat } from "@/lib/ai/hermes-chat";
import { dispatchAiReplies, getAiChatContext } from "@/lib/ai/runtime";
import { AI_LEGACY_SYSTEM_AGENT_ENABLE_HINT, AI_LEGACY_SYSTEM_AGENT_HINT, AI_SYSTEM_PROVIDER_ADMIN_ONLY } from "@/lib/ai/shared";
import { loadAiViewer, type AiViewer } from "@/lib/ai/visibility";
import type { z } from "zod";

const ids: Record<string, string> = {};
const llmHits: { path: string; model: string }[] = [];
let llm: Server;
let rt: Server;

const v = async (key: string): Promise<AiViewer> => (await loadAiViewer(db, ids[key]))!;
const agent = (x: z.input<typeof createAgentSchema>) => createAgentSchema.parse(x);
const edit = (x: z.input<typeof updateAgentSchema>) => updateAgentSchema.parse(x);
const counts = async () => ({ agents: await db.aiAgent.count(), users: await db.user.count() });

/** 服务端硬拦截：AiAdminError + HTTP 403 + 业务码 */
async function rejects403(p: Promise<unknown>, code: string, re: RegExp) {
  await assert.rejects(p, (e: unknown) => {
    assert.ok(e instanceof AiAdminError, String(e));
    assert.equal(e.status, 403, e.message);
    assert.equal(e.code, code);
    assert.match(e.message, re);
    return true;
  });
}

/** 在与助手的私聊中发一句话并等待回复（模型服务是本地 mock，回复里带上被调用的模型名） */
async function chat(userKey: string, botUserId: string) {
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids[userKey], botUserId));
  const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: ids[userKey], content: buildPlainTiptapDoc("你好") }));
  llmHits.length = 0;
  await dispatchAiReplies(sent.message.id);
  const replies = await db.message.findMany({ where: { conversationId: conv.id, senderId: botUserId }, orderBy: { seq: "asc" } });
  return { conversationId: conv.id, replies, hits: [...llmHits] };
}

before(async () => {
  llm = createServer(async (req, res) => {
    let raw = "";
    for await (const c of req) raw += c;
    const body = JSON.parse(raw || "{}") as { model?: string };
    llmHits.push({ path: req.url ?? "", model: body.model ?? "" });
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `收到（${body.model}）` }, finish_reason: null }] })}\n\n`);
    res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => llm.listen(0, "127.0.0.1", r));
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;
  const llmOrigin = `http://127.0.0.1:${(llm.address() as AddressInfo).port}`;
  const llmBase = `${llmOrigin}/v1`;

  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const superRole = await role("admin", ["admin"], { system: true });
  const aiAdmin = await role("ai-admin", ["oa:view", "ai:use", "settings:ai"]);
  const member = await role("member", ["oa:view", "docs:view", "ai:use"]);
  const sales = await role("sales", ["oa:view", "crm:view", "ai:use"]);
  const noAi = await role("no-ai", ["oa:view"]);
  Object.assign(ids, { aiAdminRole: aiAdmin.id, memberRole: member.id, salesRole: sales.id });
  const user = async (key: string, roleId: string) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@scope.test`, name: key, passwordHash: "x", roleId } })).id;
  };
  await user("root", superRole.id);
  await user("ops", aiAdmin.id);
  await user("eve", aiAdmin.id);
  await user("alice", member.id);
  await user("bob", member.id);
  await user("sam", sales.id);
  await user("carl", noAi.id);

  const provider = async (key: string, owner: string, x: z.input<typeof createProviderSchema>) => {
    ids[key] = (await createProvider(db, await v(owner), createProviderSchema.parse({ allowPrivateNetwork: true, ...x }))).id;
  };
  // 系统级服务用可辨认的地址：断言普通成员的设置数据里不出现它们
  await provider("sysChat", "ops", { name: "公司模型", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: `${llmOrigin}/sys-gateway/v1`, models: ["gpt-sys"] });
  await provider("sysHermes", "ops", { name: "公司 Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl: "http://127.0.0.2:8642" });
  await provider("opsPersonal", "ops", { name: "管理员个人", kind: "OPENAI_COMPATIBLE", baseUrl: llmBase, models: ["gpt-ops"] });
  await provider("aliceChat", "alice", { name: "Alice 的模型", kind: "OPENAI_COMPATIBLE", baseUrl: llmBase, models: ["gpt-alice"] });
  await provider("aliceHermes", "alice", { name: "Alice 的 Hermes", kind: "HERMES", baseUrl: "http://127.0.0.1:8642" });
  await provider("bobChat", "bob", { name: "Bob 的模型", kind: "OPENAI_COMPATIBLE", baseUrl: llmBase, models: ["gpt-bob"] });
  const defaultProfile = async (providerKey: string) => (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids[providerKey], name: "default" } })).id;
  ids.sysDefault = await defaultProfile("sysHermes");
  ids.aliceDefault = await defaultProfile("aliceHermes");
  ids.sysResearch = (await createHermesProfile(db, await v("ops"), createHermesProfileSchema.parse({ providerId: ids.sysHermes, name: "research" }))).id;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => llm.close(() => r()));
  await new Promise<void>((r) => rt.close(() => r()));
});

describe("AI 管理员（settings:ai）：系统级与本人的个人模型服务都可用", () => {
  it("用系统级模型服务创建 ALL / ROLES / PRIVATE 助手都成功，系统级 Hermes profile 同样可用", async () => {
    const ops = await v("ops");
    const all = await db.$transaction((tx) => createAgent(tx, ops, agent({ name: "公司助手", avatarColor: "#337ea9", providerId: ids.sysChat, visibility: "ALL" })));
    const roles = await db.$transaction((tx) =>
      createAgent(tx, ops, agent({ name: "销售助手", avatarColor: "#d9730d", providerId: ids.sysChat, visibility: "ROLES", visibleRoleIds: [ids.salesRole] })),
    );
    const mine = await db.$transaction((tx) => createAgent(tx, ops, agent({ name: "运营私有", avatarColor: "#448361", providerId: ids.sysChat })));
    const hermes = await db.$transaction((tx) => createAgent(tx, ops, agent({ name: "研究员", avatarColor: "#9065b0", providerId: ids.sysHermes, hermesProfileId: ids.sysResearch, visibility: "ALL" })));
    const rootViewer = await v("root");
    const root = await db.$transaction((tx) => createAgent(tx, rootViewer, agent({ name: "超管私有", avatarColor: "#2383e2", providerId: ids.sysChat })));
    assert.deepEqual([all.visibility, roles.visibility, mine.visibility, hermes.visibility, root.visibility], ["ALL", "ROLES", "PRIVATE", "ALL", "PRIVATE"]);
    assert.equal(hermes.hermesProfileId, ids.sysResearch);
    Object.assign(ids, { publicAgent: all.id, publicBot: all.botUserId, researchBot: hermes.botUserId });
    const data = await loadAiSettings(db, ops);
    assert.ok(!data.myAgents.some((a) => a.needsProviderSwitch), "管理员的系统级私有助手不属于存量违规");
  });

  it("本人的个人模型服务只能建仅自己可见的助手；他人的个人服务 / Hermes profile 一律 403", async () => {
    const ops = await v("ops");
    const own = await db.$transaction((tx) => createAgent(tx, ops, agent({ name: "管理员个人助手", avatarColor: "#2383e2", providerId: ids.opsPersonal })));
    assert.equal(own.visibility, "PRIVATE");
    await assert.rejects(createAgent(db, ops, agent({ name: "x", avatarColor: "#2383e2", providerId: ids.opsPersonal, visibility: "ALL" })), /共享 Agent 只能使用系统级模型服务/);
    await rejects403(createAgent(db, ops, agent({ name: "x", avatarColor: "#2383e2", providerId: ids.aliceChat })), "provider_unavailable", /模型服务不存在或无权访问/);
    await rejects403(createAgent(db, await v("root"), agent({ name: "x", avatarColor: "#2383e2", providerId: ids.aliceChat })), "provider_unavailable", /不存在或无权访问/);
    // 传入他人个人连接下的 profile：按 profile 自己的连接校验，不能借系统级连接「夹带」
    await rejects403(
      createAgent(db, ops, agent({ name: "x", avatarColor: "#2383e2", providerId: ids.sysHermes, hermesProfileId: ids.aliceDefault })),
      "provider_unavailable",
      /不存在或无权访问/,
    );
  });
  it("原有口径不变：编辑时保留已停用的系统级服务可以保存；新建私有助手不能选已停用的系统级服务；共享助手可预先绑定", async () => {
    const ops = await v("ops");
    const a = await db.$transaction((tx) => createAgent(tx, ops, agent({ name: "停用前", avatarColor: "#2383e2", providerId: ids.sysChat })));
    await db.aiProvider.update({ where: { id: ids.sysChat }, data: { enabled: false } });
    try {
      const saved = await db.$transaction((tx) => updateAgent(tx, ops, edit({ id: a.id, name: "停用后改名", avatarColor: "#2383e2", providerId: ids.sysChat })));
      assert.equal(saved.providerId, ids.sysChat);
      await rejects403(createAgent(db, ops, agent({ name: "x", avatarColor: "#2383e2", providerId: ids.sysChat })), "provider_unavailable", /不存在或无权访问/);
      const shared = await db.$transaction((tx) => createAgent(tx, ops, agent({ name: "预备公共助手", avatarColor: "#2383e2", providerId: ids.sysChat, visibility: "ALL", enabled: false })));
      assert.equal(shared.visibility, "ALL");
    } finally {
      await db.aiProvider.update({ where: { id: ids.sysChat }, data: { enabled: true } });
    }
  });

  it("只有 settings:ai、没有 ai:use 的管理员：可用系统级服务建共享助手，不能建私有助手", async () => {
    const mgrRole = await db.role.create({ data: { key: "mgr-no-ai", name: "mgr", permissions: JSON.stringify(["oa:view", "settings:ai"]), permVersion: 2 } });
    ids.mgr = (await db.user.create({ data: { email: "mgr@scope.test", name: "mgr", passwordHash: "x", roleId: mgrRole.id } })).id;
    const mgr = await v("mgr");
    const shared = await db.$transaction((tx) => createAgent(tx, mgr, agent({ name: "全员公告助手", avatarColor: "#2383e2", providerId: ids.sysChat, visibility: "ALL" })));
    assert.equal(shared.visibility, "ALL");
    await rejects403(createAgent(db, mgr, agent({ name: "x", avatarColor: "#2383e2", providerId: ids.sysChat })), "forbidden", /没有权限创建 AI Agent/);
    assert.ok((await loadAiSettings(db, mgr)).providerOptions.some((p) => p.id === ids.sysChat));
  });
});

describe("普通成员（仅 ai:use）：只能用本人的个人模型服务", () => {
  it("传入系统级 providerId 创建助手 → 403，不写入任何数据（HTTP 接口同样返回 403）", async () => {
    const alice = await v("alice");
    const before = await counts();
    await rejects403(createAgent(db, alice, agent({ name: "蹭系统模型", avatarColor: "#2383e2", providerId: ids.sysChat })), "system_provider_admin_only", /仅管理员可使用系统级模型创建助手/);
    await rejects403(
      db.$transaction((tx) => createAgent(tx, alice, agent({ name: "蹭系统 Hermes", avatarColor: "#2383e2", providerId: ids.sysHermes, hermesProfileId: ids.sysResearch }))),
      "system_provider_admin_only",
      /请先添加并使用你自己的个人 AI 模型服务/,
    );
    const res = await createAgentResponse(alice, { name: "API 蹭用", avatarColor: "#2383e2", providerId: ids.sysChat });
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: AI_SYSTEM_PROVIDER_ADMIN_ONLY, code: "system_provider_admin_only" });
    assert.deepEqual(await counts(), before, "被拒时不创建助手与影子账号");
  });

  it("把已有个人助手换绑到系统级 providerId → 403，助手保持原样（HTTP PUT 同样 403）", async () => {
    const alice = await v("alice");
    const a = await db.$transaction((tx) => createAgent(tx, alice, agent({ name: "Alice 助手", avatarColor: "#2383e2", providerId: ids.aliceChat })));
    ids.aliceAgent = a.id;
    await rejects403(
      db.$transaction((tx) => updateAgent(tx, alice, edit({ id: a.id, name: "Alice 助手", avatarColor: "#2383e2", providerId: ids.sysChat }))),
      "system_provider_admin_only",
      /仅管理员可使用系统级模型创建助手/,
    );
    const res = await updateAgentResponse(alice, a.id, { name: "Alice 助手", avatarColor: "#2383e2", providerId: ids.sysHermes, hermesProfileId: ids.sysDefault });
    assert.equal(res.status, 403);
    assert.equal(((await res.json()) as { code: string }).code, "system_provider_admin_only");
    const row = await db.aiAgent.findUniqueOrThrow({ where: { id: a.id } });
    assert.equal(row.providerId, ids.aliceChat);
    assert.equal(row.hermesProfileId, null);
  });

  it("在系统级 Hermes profile 上快捷建助手（建助手并开聊 / 一键同步）→ 403 或跳过；已有公共助手照常去聊天", async () => {
    const alice = await v("alice");
    const before = await counts();
    await rejects403(openHermesProfileChat(db, alice, ids.sysDefault), "system_provider_admin_only", /仅管理员可使用系统级模型创建助手/);
    const profile = await db.aiHermesProfile.findUniqueOrThrow({ where: { id: ids.sysDefault }, include: { provider: true } });
    const r = await ensureProfileChat(db, alice, { profile, visibility: "PRIVATE", auditSource: "测试" });
    assert.equal(r.status, "skipped");
    assert.equal(r.reason, AI_SYSTEM_PROVIDER_ADMIN_ONLY);
    // 本人个人 Hermes 连接 + 系统级 profile：按 profile 所属连接拦截
    await rejects403(
      createAgent(db, alice, agent({ name: "夹带", avatarColor: "#2383e2", providerId: ids.aliceHermes, hermesProfileId: ids.sysResearch })),
      "system_provider_admin_only",
      /仅管理员/,
    );
    assert.deepEqual(await counts(), before);
    // research 上已有管理员的全员助手：普通成员「去聊天」复用它，不新建
    const reuse = await openHermesProfileChat(db, alice, ids.sysResearch);
    assert.deepEqual([reuse.created, reuse.agentName], [false, "研究员"]);
    assert.equal((await counts()).agents, before.agents);
  });

  it("用本人的个人模型服务与个人 Hermes profile 创建、编辑、删除私有助手 → 成功", async () => {
    const alice = await v("alice");
    const a = await db.$transaction((tx) => createAgent(tx, alice, agent({ name: "写作助手", avatarColor: "#448361", providerId: ids.aliceChat, modelOverride: "gpt-alice" })));
    assert.deepEqual([a.visibility, a.providerId, a.createdById], ["PRIVATE", ids.aliceChat, ids.alice]);
    const moved = await db.$transaction((tx) =>
      updateAgent(tx, alice, edit({ id: a.id, name: "写作助手 Pro", avatarColor: "#448361", providerId: ids.aliceHermes, hermesProfileId: ids.aliceDefault })),
    );
    assert.deepEqual([moved.providerId, moved.hermesProfileId], [ids.aliceHermes, ids.aliceDefault]);
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: a.botUserId } })).name, "写作助手 Pro");
    await db.$transaction((tx) => deleteAgent(tx, alice, a.id));
    assert.equal(await db.aiAgent.count({ where: { id: a.id } }), 0);
    // 个人 Hermes 连接上的「建助手并开聊」照常可用
    const opened = await openHermesProfileChat(db, alice, ids.aliceDefault);
    assert.equal(opened.created, true);
    const created = await db.aiAgent.findFirstOrThrow({ where: { hermesProfileId: ids.aliceDefault, createdById: ids.alice } });
    assert.equal(created.visibility, "PRIVATE");
  });

  it("建助手的可选列表只含本人的个人服务：不含系统级服务，也不下发系统级服务 / Hermes 连接的地址", async () => {
    const data = await loadAiSettings(db, await v("alice"));
    const optionIds = data.providerOptions.map((p) => p.id).sort();
    assert.deepEqual(optionIds, [ids.aliceChat, ids.aliceHermes].sort());
    assert.ok(data.providerOptions.every((p) => p.scope === "PERSONAL"));
    assert.deepEqual(data.systemProviders, []);
    assert.deepEqual(data.hermesConnections.map((c) => c.id), [ids.aliceHermes]);
    const json = JSON.stringify(data);
    for (const secret of ["sys-gateway", "127.0.0.2"]) assert.ok(!json.includes(secret), `普通成员的设置数据不应包含系统级服务地址 ${secret}`);
    for (const key of ["opsPersonal", "bobChat"]) assert.ok(!json.includes(ids[key]), `普通成员的设置数据不应包含他人的个人服务 ${key}`);
    // 管理员：系统级服务 + 本人的个人服务分组可选，看不到他人的个人服务
    const admin = await loadAiSettings(db, await v("ops"));
    assert.deepEqual(admin.providerOptions.map((p) => p.id).sort(), [ids.sysChat, ids.sysHermes, ids.opsPersonal].sort());
    assert.ok(admin.hermesConnections.some((c) => c.id === ids.sysHermes));
  });

  it("与管理员用系统级模型服务建的公共助手正常对话（IM 私聊、内联 AI 选择助手）不受影响", async () => {
    const r = await chat("alice", ids.publicBot);
    assert.equal(r.replies.length, 1, "公共助手回复了一条消息");
    assert.deepEqual(r.hits.map((h) => [h.path, h.model]), [["/sys-gateway/v1/chat/completions", "gpt-sys"]], "使用系统级模型服务");
    const sam = await chat("sam", ids.publicBot);
    assert.equal(sam.replies.length, 1);
    const picked = await resolveAssistAgent(db, ids.alice, ids.publicAgent);
    assert.equal(picked.id, ids.publicAgent);
    const own = await chat("alice", (await db.aiAgent.findUniqueOrThrow({ where: { id: ids.aliceAgent } })).botUserId);
    assert.deepEqual(own.hits.map((h) => h.model), ["gpt-alice"], "个人助手走本人的个人模型服务");
  });
});

describe("存量兼容、HTTP 层与判定口径", () => {
  it("存量私有助手仍绑定系统级服务：可继续对话、停用、删除；编辑保存或重新启用 → 403 提示换绑；换绑个人服务后恢复", async () => {
    const bob = await v("bob");
    // 模拟早期数据：普通成员当年用系统级服务建的私有助手（零迁移，库里原样保留）
    const legacy = await db.$transaction((tx) => createAgent(tx, bob, agent({ name: "旧助手", avatarColor: "#9f6b53", providerId: ids.bobChat })));
    await db.aiAgent.update({ where: { id: legacy.id }, data: { providerId: ids.sysChat } });
    const view = (await loadAiSettings(db, bob)).myAgents.find((a) => a.id === legacy.id)!;
    assert.equal(view.needsProviderSwitch, true);
    assert.equal(view.providerScope, "SYSTEM");
    assert.equal((await chat("bob", legacy.botUserId)).replies.length, 1, "存量助手照常回复");
    await rejects403(
      db.$transaction((tx) => updateAgent(tx, bob, edit({ id: legacy.id, name: "旧助手改名", avatarColor: "#9f6b53", providerId: ids.sysChat }))),
      "legacy_system_agent",
      new RegExp(AI_LEGACY_SYSTEM_AGENT_HINT),
    );
    await db.$transaction((tx) => setAgentEnabled(tx, bob, legacy.id, false));
    await rejects403(db.$transaction((tx) => setAgentEnabled(tx, bob, legacy.id, true)), "legacy_system_agent", new RegExp(AI_LEGACY_SYSTEM_AGENT_ENABLE_HINT));
    await db.$transaction((tx) => updateAgent(tx, bob, edit({ id: legacy.id, name: "旧助手", avatarColor: "#9f6b53", providerId: ids.bobChat, enabled: false })));
    await db.$transaction((tx) => setAgentEnabled(tx, bob, legacy.id, true));
    assert.equal((await loadAiSettings(db, bob)).myAgents.find((a) => a.id === legacy.id)?.needsProviderSwitch, false);
    // 另一个存量助手直接删除
    const old = await db.$transaction((tx) => createAgent(tx, bob, agent({ name: "旧助手二号", avatarColor: "#9f6b53", providerId: ids.bobChat })));
    await db.aiAgent.update({ where: { id: old.id }, data: { providerId: ids.sysChat } });
    await db.$transaction((tx) => deleteAgent(tx, bob, old.id));
    assert.equal(await db.aiAgent.count({ where: { id: old.id } }), 0);
  });

  it("存量 Hermes 助手：聊天页不再提供人设修改入口，setAgentPersona 同样 403；管理员失去 settings:ai 后按同一口径处理", async () => {
    const bob = await v("bob");
    const h = await db.$transaction((tx) => createAgent(tx, bob, agent({ name: "旧 Hermes", avatarColor: "#9065b0", providerId: ids.bobChat })));
    await db.aiAgent.update({ where: { id: h.id }, data: { providerId: ids.sysHermes, hermesProfileId: ids.sysDefault } });
    const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids.bob, h.botUserId));
    const [bot] = await getAiChatContext(db, conv.id, ids.bob);
    assert.deepEqual([bot.kind, bot.canEditPersona, bot.personaPrompt], ["hermes", false, null]);
    await rejects403(setAgentPersona(db, bob, h.botUserId, "新人设"), "legacy_system_agent", /切换为你自己的个人模型服务/);

    const eve = await v("eve");
    const a = await db.$transaction((tx) => createAgent(tx, eve, agent({ name: "Eve 私有", avatarColor: "#2383e2", providerId: ids.sysChat })));
    await db.user.update({ where: { id: ids.eve }, data: { roleId: ids.memberRole } });
    const demoted = await v("eve");
    assert.equal((await loadAiSettings(db, demoted)).myAgents.find((x) => x.id === a.id)?.needsProviderSwitch, true);
    await rejects403(
      db.$transaction((tx) => updateAgent(tx, demoted, edit({ id: a.id, name: "Eve 私有", avatarColor: "#2383e2", providerId: ids.sysChat }))),
      "legacy_system_agent",
      /仅限管理员使用/,
    );
  });

  it("HTTP 层：非同源请求直接 403；无 ai:use 403；请求体不是对象 400；他人的助手 404", async () => {
    const cross = new NextRequest("http://oa.test/api/ai/agents", { method: "POST", headers: { origin: "http://evil.test" } });
    const blocked = await agentRouteUser(cross);
    assert.ok(!("id" in blocked));
    assert.equal((blocked as Response).status, 403);
    const carl = await createAgentResponse(await v("carl"), { name: "x", avatarColor: "#2383e2", providerId: ids.sysChat });
    assert.deepEqual([carl.status, ((await carl.json()) as { code: string }).code], [403, "forbidden"]);
    assert.equal((await createAgentResponse(await v("alice"), ["not", "object"])).status, 400);
    const other = await updateAgentResponse(await v("bob"), ids.aliceAgent, { name: "x", avatarColor: "#2383e2", providerId: ids.bobChat });
    assert.equal(other.status, 404);
  });

  it("判定口径：canBindAgentProvider / needsProviderSwitch", async () => {
    const [ops, alice] = [await v("ops"), await v("alice")];
    const sys = { scope: "SYSTEM", createdById: ids.ops, enabled: true };
    assert.equal(canBindAgentProvider(sys, ops), true);
    assert.equal(canBindAgentProvider({ ...sys, enabled: false }, ops), false, "停用的系统级服务不可新绑");
    assert.equal(canBindAgentProvider(sys, alice), false, "普通成员不可用系统级服务");
    assert.equal(canBindAgentProvider({ scope: "PERSONAL", createdById: ids.alice, enabled: true }, alice), true);
    assert.equal(canBindAgentProvider({ scope: "PERSONAL", createdById: ids.alice, enabled: true }, ops), false, "管理员也不能用他人的个人服务");
    assert.equal(needsProviderSwitch({ visibility: "PRIVATE" }, { scope: "SYSTEM" }, alice), true);
    assert.equal(needsProviderSwitch({ visibility: "PRIVATE" }, { scope: "SYSTEM" }, ops), false);
    assert.equal(needsProviderSwitch({ visibility: "PRIVATE" }, { scope: "PERSONAL" }, alice), false);
    assert.equal(needsProviderSwitch({ visibility: "ALL" }, { scope: "SYSTEM" }, alice), false, "共享助手由管理员维护，不算存量违规");
  });
});
