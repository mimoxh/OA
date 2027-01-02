import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, createGroup, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import {
  createAgent,
  createAgentSchema,
  createProvider,
  createProviderSchema,
  deleteAgent,
  deleteProvider,
  loadAiSettings,
  setAgentEnabled,
  testProvider,
  updateAgent,
  updateAgentSchema,
  updateProvider,
  updateProviderSchema,
} from "@/lib/ai/admin";
import { loadAiViewer, type AiViewer } from "@/lib/ai/visibility";
import { viewableBotUserWhere } from "@/lib/bots/access";
import { dispatchAiReplies, getAiChatContext, setAiConversationModel } from "@/lib/ai/runtime";
import type { z } from "zod";

let rt: Server;
const ids: Record<string, string> = {};
const v = async (key: string): Promise<AiViewer> => (await loadAiViewer(db, ids[key]))!;
const provider = (x: z.input<typeof createProviderSchema>) => createProviderSchema.parse(x);
const agent = (x: z.input<typeof createAgentSchema>) => createAgentSchema.parse(x);

// 测试用占位 Key：运行时拼接，不含任何真实服务商前缀
const fakeKey = (tail: string) => ["placeholder", "x".repeat(16), tail].join("-");
const ALICE_KEY = fakeKey("ALIC");
const SYSTEM_KEY = fakeKey("SYST");

let aliceProvider: { id: string };
let systemProvider: { id: string };
let alicePrivate: { id: string; botUserId: string };
let sharedAll: { id: string; botUserId: string };
let sharedRoles: { id: string; botUserId: string };

before(async () => {
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;

  const role = (key: string, perms: string[], extra: object = {}) =>
    db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const adminRole = await role("admin", ["admin"], { system: true });
  const memberRole = await role("member", ["docs:view", "oa:view", "ai:use"]);
  const salesRole = await role("sales", ["crm:view", "ai:use"], { dataScopes: JSON.stringify({ crm: "SELF" }) });
  const noAiRole = await role("no_ai", ["docs:view", "oa:view"]);
  ids.salesRole = salesRole.id;
  const user = async (key: string, roleId: string) => {
    const u = await db.user.create({ data: { email: `${key}@ai.test`, name: key, passwordHash: "x", roleId } });
    await db.userRole.create({ data: { userId: u.id, roleId } });
    ids[key] = u.id;
  };
  await user("admin", adminRole.id);
  await user("alice", memberRole.id);
  await user("bob", memberRole.id);
  await user("sam", salesRole.id);
  await user("carl", noAiRole.id);

  aliceProvider = await createProvider(db, await v("alice"), provider({ name: "Alice 的 Hermes", kind: "HERMES", baseUrl: "http://127.0.0.1:8642/v1", apiKey: ALICE_KEY }));
  systemProvider = await createProvider(
    db,
    await v("admin"),
    provider({ name: "公司 OpenAI", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: "https://api.example.com/v1", apiKey: SYSTEM_KEY, models: ["gpt-a", "gpt-b"] }),
  );
  alicePrivate = await db.$transaction(async (tx) =>
    createAgent(tx, (await loadAiViewer(tx, ids.alice))!, agent({ name: "Alice 私有 Hermes", avatarColor: "#2383e2", providerId: aliceProvider.id })),
  );
  sharedAll = await db.$transaction(async (tx) =>
    createAgent(tx, (await loadAiViewer(tx, ids.admin))!, agent({ name: "全员助手", avatarColor: "#448361", providerId: systemProvider.id, visibility: "ALL" })),
  );
  sharedRoles = await db.$transaction(async (tx) =>
    createAgent(
      tx,
      (await loadAiViewer(tx, ids.admin))!,
      agent({ name: "销售助手", avatarColor: "#d9730d", providerId: systemProvider.id, visibility: "ROLES", visibleRoleIds: [salesRole.id] }),
    ),
  );
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => rt.close(() => r()));
});

async function visibleBotIds(key: string) {
  const rows = await db.user.findMany({ where: await viewableBotUserWhere(db, await v(key)), select: { id: true } });
  return rows.map((r) => r.id).sort();
}

describe("内置 AI：创建者隔离与 API Key 保护", () => {
  it("数据库只保存密文；Hermes 地址去掉 /v1 并默认允许内网；Key 保存在默认 profile 上", async () => {
    const row = await db.aiProvider.findUniqueOrThrow({ where: { id: aliceProvider.id } });
    assert.equal(row.apiKeyEncrypted, null, "Hermes 连接本身不再保存 Key");
    const profile = await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: aliceProvider.id, name: "default" } });
    assert.ok(profile.apiKeyEncrypted && !profile.apiKeyEncrypted.includes(ALICE_KEY));
    assert.equal(profile.modelName, "hermes-agent");
    assert.equal(row.baseUrl, "http://127.0.0.1:8642");
    assert.equal(row.allowPrivateNetwork, true);
    assert.equal(row.scope, "PERSONAL");
  });

  it("设置页数据：A 只看到自己的连接（脱敏），B 与超级管理员都看不到 A 的个人连接和私有 Agent", async () => {
    const a = await loadAiSettings(db, await v("alice"));
    assert.deepEqual(a.personalProviders, [], "Hermes 连接不在「模型服务」列表中");
    assert.deepEqual(a.hermesConnections.map((p) => p.id), [aliceProvider.id]);
    assert.equal(a.hermesConnections[0].apiKeyMask, "已配置 (••••ALIC)");
    assert.deepEqual(a.myAgents.map((x) => x.id), [alicePrivate.id]);
    assert.deepEqual(a.systemProviders, [], "普通成员不返回系统服务的地址与密钥信息");
    assert.ok(!a.providerOptions.some((p) => p.id === systemProvider.id), "普通成员建助手的下拉框不含系统级服务");

    for (const key of ["bob", "admin"]) {
      const d = await loadAiSettings(db, await v(key));
      const json = JSON.stringify(d);
      assert.ok(!json.includes(aliceProvider.id), `${key} 不应看到 A 的个人服务`);
      assert.ok(!json.includes(alicePrivate.id), `${key} 不应看到 A 的私有 Agent`);
      assert.ok(!json.includes("Alice 私有 Hermes"));
    }
    const admin = await loadAiSettings(db, await v("admin"));
    assert.deepEqual(admin.systemProviders.map((p) => p.id), [systemProvider.id]);
    assert.equal(admin.systemProviders[0].apiKeyMask, "已配置 (••••SYST)");
    assert.deepEqual(admin.sharedAgents.map((x) => x.id).sort(), [sharedAll.id, sharedRoles.id].sort());
  });

  it("任何视图都不含 API Key 明文或密文", async () => {
    const cipherA = (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: aliceProvider.id } })).apiKeyEncrypted!;
    const cipherS = (await db.aiProvider.findUniqueOrThrow({ where: { id: systemProvider.id } })).apiKeyEncrypted!;
    for (const key of ["alice", "bob", "admin", "sam", "carl"]) {
      const json = JSON.stringify(await loadAiSettings(db, await v(key)));
      for (const secret of [ALICE_KEY, SYSTEM_KEY, cipherA, cipherS]) assert.ok(!json.includes(secret), `${key} 的设置数据泄露了密钥`);
    }
  });

  it("B 与超级管理员修改 / 删除 / 测试 / 使用 A 的个人服务与私有 Agent 全部被拒绝", async () => {
    for (const key of ["bob", "admin"]) {
      const actor = await v(key);
      await assert.rejects(
        () => updateProvider(db, actor, updateProviderSchema.parse({ id: aliceProvider.id, name: "x", kind: "HERMES", baseUrl: "http://127.0.0.1:8642" })),
        /不存在或无权访问/,
      );
      await assert.rejects(() => deleteProvider(db, actor, aliceProvider.id), /不存在或无权访问/);
      await assert.rejects(() => testProvider(db, actor, { id: aliceProvider.id, kind: "HERMES", baseUrl: "http://127.0.0.1:8642" }), /不存在或无权访问/);
      await assert.rejects(() => setAgentEnabled(db, actor, alicePrivate.id, false), /不存在或无权访问/);
      await assert.rejects(() => deleteAgent(db, actor, alicePrivate.id), /不存在或无权访问/);
      await assert.rejects(
        () => updateAgent(db, actor, updateAgentSchema.parse({ id: alicePrivate.id, name: "x", avatarColor: "#2383e2", providerId: aliceProvider.id })),
        /不存在或无权访问/,
      );
      // 用 A 的个人服务（及其密钥）创建自己的 Agent
      await assert.rejects(() => createAgent(db, actor, agent({ name: "蹭用", avatarColor: "#2383e2", providerId: aliceProvider.id })), /不存在或无权访问/);
    }
  });

  it("没有 settings:ai 不能创建系统服务或共享 Agent；共享 Agent 不能使用个人服务", async () => {
    const bob = await v("bob");
    await assert.rejects(
      () => createProvider(db, bob, provider({ name: "x", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: "https://api.example.com" })),
      /没有权限/,
    );
    await assert.rejects(() => createAgent(db, bob, agent({ name: "x", avatarColor: "#2383e2", providerId: systemProvider.id, visibility: "ALL" })), /AI 管理员/);
    const admin = await v("admin");
    const adminPersonal = await createProvider(db, admin, provider({ name: "管理员个人", kind: "OPENAI_COMPATIBLE", baseUrl: "https://api.example.com" }));
    await assert.rejects(
      () => createAgent(db, admin, agent({ name: "x", avatarColor: "#2383e2", providerId: adminPersonal.id, visibility: "ALL" })),
      /共享 Agent 只能使用系统级模型服务/,
    );
    await assert.rejects(() => createAgent(db, admin, agent({ name: "x", avatarColor: "#2383e2", providerId: systemProvider.id, visibility: "ROLES" })), /至少一个可见角色/);
    await deleteProvider(db, admin, adminPersonal.id);
  });

  it("无 ai:use 的成员不能创建个人服务或 Agent", async () => {
    const carl = await v("carl");
    await assert.rejects(() => createProvider(db, carl, provider({ name: "x", kind: "HERMES", baseUrl: "http://127.0.0.1:8642" })), /没有权限/);
    await assert.rejects(() => createAgent(db, carl, agent({ name: "x", avatarColor: "#2383e2", providerId: systemProvider.id })), /没有权限/);
  });

  it("仍被 Agent 使用的服务不能删除", async () => {
    const alice = await v("alice");
    await assert.rejects(() => deleteProvider(db, alice, aliceProvider.id), /仍被 1 个 Agent 使用/);
  });
});

describe("内置 AI：可见性（通讯录 / 搜索 / IM 选人共用 viewableBotUserWhere）", () => {
  it("A 看到自己的私有 Agent + 全员 Agent；B 只看到全员 Agent；超管看不到 A 的私有 Agent（只看到全员与自己创建的角色 Agent）", async () => {
    assert.deepEqual(await visibleBotIds("alice"), [alicePrivate.botUserId, sharedAll.botUserId].sort());
    assert.deepEqual(await visibleBotIds("bob"), [sharedAll.botUserId]);
    assert.deepEqual(await visibleBotIds("admin"), [sharedAll.botUserId, sharedRoles.botUserId].sort());
  });

  it("ROLES：只有拥有指定角色的成员可见；无 ai:use 的成员看不到任何 AI Agent", async () => {
    assert.deepEqual(await visibleBotIds("sam"), [sharedAll.botUserId, sharedRoles.botUserId].sort());
    assert.deepEqual(await visibleBotIds("carl"), []);
  });

  it("IM 选人列表与通讯录同口径，并带上机器人类型", async () => {
    const { getMemberOptions } = await import("@/lib/oa/server");
    const bots = (await getMemberOptions({ botViewer: await v("alice") })).filter((m) => m.isBot);
    assert.deepEqual(
      bots.map((m) => [m.id, m.botKind]).sort(),
      [
        [alicePrivate.botUserId, "hermes"],
        [sharedAll.botUserId, "ai"],
      ].sort(),
    );
    assert.equal((await getMemberOptions({})).filter((m) => m.isBot).length, 0, "业务选人不含机器人");
  });

  it("停用 Agent 后从所有人的可见列表中消失；重新启用后恢复", async () => {
    const admin = await v("admin");
    await db.$transaction((tx) => setAgentEnabled(tx, admin, sharedAll.id, false));
    assert.deepEqual(await visibleBotIds("bob"), []);
    await db.$transaction((tx) => setAgentEnabled(tx, admin, sharedAll.id, true));
    assert.deepEqual(await visibleBotIds("bob"), [sharedAll.botUserId]);
  });

  it("发起单聊 / 建群：B 不能使用 A 的私有 Agent；C（无 ai:use）不能使用全员 Agent；B 可以使用全员 Agent", async () => {
    await assert.rejects(() => db.$transaction((tx) => getOrCreateDirect(tx, ids.bob, alicePrivate.botUserId)), /只能使用自己创建或对你开放的 AI Agent/);
    await assert.rejects(() => db.$transaction((tx) => getOrCreateDirect(tx, ids.admin, alicePrivate.botUserId)), /只能使用自己创建或对你开放的 AI Agent/);
    await assert.rejects(() => db.$transaction((tx) => getOrCreateDirect(tx, ids.carl, sharedAll.botUserId)), /只能使用自己创建或对你开放的 AI Agent/);
    await assert.rejects(() => db.$transaction((tx) => createGroup(tx, ids.bob, "g", [ids.alice, alicePrivate.botUserId])), /只能使用自己创建或对你开放的 AI Agent/);
    await assert.rejects(() => db.$transaction((tx) => getOrCreateDirect(tx, ids.bob, sharedRoles.botUserId)), /只能使用自己创建或对你开放的 AI Agent/);
    const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids.bob, sharedAll.botUserId));
    assert.ok(conv.id);
    const own = await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, alicePrivate.botUserId));
    assert.ok(own.id);
  });

  it("A 把私有 Agent 拉进群：B @ 它不会触发回复，B 的工具栏也看不到它，也不能切换模型", async () => {
    const group = await db.$transaction((tx) => createGroup(tx, ids.alice, "混合群", [ids.bob, alicePrivate.botUserId]));
    const mention = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "mention", attrs: { id: alicePrivate.botUserId, label: "Alice 私有 Hermes" } }, { type: "text", text: " 帮我查一下" }] }],
    };
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: group.id, senderId: ids.bob, content: mention }));
    assert.deepEqual(JSON.parse(sent.message.mentions), [alicePrivate.botUserId]);
    await dispatchAiReplies(sent.message.id);
    assert.equal(await db.message.count({ where: { conversationId: group.id, senderId: alicePrivate.botUserId } }), 0);

    assert.deepEqual(await getAiChatContext(db, group.id, ids.bob), []);
    assert.deepEqual((await getAiChatContext(db, group.id, ids.alice)).map((b) => b.botUserId), [alicePrivate.botUserId]);
    await assert.rejects(() => setAiConversationModel(db, group.id, alicePrivate.botUserId, ids.bob, null), /不存在或无权使用/);
  });

  it("可见范围收窄后，存量单聊不能再继续发消息", async () => {
    const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids.sam, sharedRoles.botUserId));
    const admin = await v("admin");
    await db.$transaction((tx) =>
      updateAgent(tx, admin, updateAgentSchema.parse({ id: sharedRoles.id, name: "销售助手", avatarColor: "#d9730d", providerId: systemProvider.id, visibility: "ROLES", visibleRoleIds: [ids.salesRole] })),
    );
    await db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: ids.sam, content: buildPlainTiptapDoc("ok") }));
    const memberRoleId = (await db.role.findUniqueOrThrow({ where: { key: "member" } })).id;
    await db.$transaction((tx) =>
      updateAgent(tx, admin, updateAgentSchema.parse({ id: sharedRoles.id, name: "销售助手", avatarColor: "#d9730d", providerId: systemProvider.id, visibility: "ROLES", visibleRoleIds: [memberRoleId] })),
    );
    await assert.rejects(
      () => db.$transaction((tx) => sendTextMessage(tx, { conversationId: conv.id, senderId: ids.sam, content: buildPlainTiptapDoc("还在吗") })),
      /只能使用自己创建或对你开放的 AI Agent/,
    );
  });

  it("共享 Agent 的成员只能在模型列表内切换模型", async () => {
    const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids.bob, sharedAll.botUserId));
    const r = await setAiConversationModel(db, conv.id, sharedAll.botUserId, ids.bob, "gpt-b");
    assert.equal(r.effective, "gpt-b");
    await assert.rejects(() => setAiConversationModel(db, conv.id, sharedAll.botUserId, ids.bob, "gpt-secret"), /不在该 Agent 可用的模型列表中/);
    const ctx = await getAiChatContext(db, conv.id, ids.bob);
    assert.equal(ctx[0].currentModel, "gpt-b");
    assert.equal(ctx[0].overridden, true);
    assert.deepEqual(ctx[0].models, ["gpt-a", "gpt-b"]);
  });
});
