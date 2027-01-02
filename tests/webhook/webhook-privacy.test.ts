import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { addGroupMembers, appendMessage, buildPlainTiptapDoc, createGroup, getOrCreateDirect, sendTextMessage } from "@/lib/im/service";
import {
  createWebhookBot,
  deleteWebhookBot,
  getOwnedWebhookConnector,
  listOwnedWebhookConnectors,
  rotateWebhookToken,
  setWebhookBotEnabled,
  updateWebhookBot,
  visibleWebhookBotWhere,
} from "@/lib/im/webhook-admin";
import { dispatchMessageWebhooks, pingConnector, writeDeliveryLog } from "@/lib/im/webhook-outbound";
import {
  getChatRunConfigContext,
  getConversationRunConfig,
  resetConversationRunConfig,
  saveConversationRunConfig,
} from "@/lib/im/webhook-run-config";
import {
  handleCatalogSync,
  listCustomModels,
  loadSnapshots,
  parseSnapshot,
  resolveOrcaCatalog,
  saveSnapshot,
  upsertCustomModel,
  type SessionAuth,
} from "@/lib/im/orca-catalog-sync";

const root = path.resolve(__dirname, "../..");

let server: Server;
let baseUrl = "";
const hits: string[] = [];
let adminUser: { id: string };
let alice: { id: string };
let bob: { id: string };
let aliceBot: { connectorId: string; botUserId: string; token: string };
let bobBot: { connectorId: string; botUserId: string; token: string };
let adminBot: { connectorId: string; botUserId: string; token: string };

before(async () => {
  server = createServer((req, res) => {
    if (req.url?.startsWith("/hook")) hits.push(req.url);
    res.writeHead(200, { "Content-Type": "application/json" }).end("{}");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  process.env.REALTIME_INTERNAL_URL = baseUrl;

  const adminRole = await db.role.create({ data: { key: "admin", name: "超级管理员", permissions: JSON.stringify(["admin"]), system: true } });
  const memberRole = await db.role.create({ data: { key: "member", name: "普通成员", permissions: JSON.stringify(["docs:view", "oa:view"]) } });

  adminUser = await db.user.create({ data: { email: "admin@privacy.test", name: "超管", passwordHash: "x", roleId: adminRole.id } });
  alice = await db.user.create({ data: { email: "alice@privacy.test", name: "Alice", passwordHash: "x", roleId: memberRole.id } });
  bob = await db.user.create({ data: { email: "bob@privacy.test", name: "Bob", passwordHash: "x", roleId: memberRole.id } });

  aliceBot = await db.$transaction((tx) =>
    createWebhookBot(tx, alice.id, {
      name: "Alice 专属机器人",
      avatarColor: "#2383e2",
      description: "Alice 私有",
      outboundUrl: `${baseUrl}/hook/alice`,
      triggerMode: "mention_only",
    }),
  );
  bobBot = await db.$transaction((tx) =>
    createWebhookBot(tx, bob.id, {
      name: "Bob 专属机器人",
      avatarColor: "#448361",
      description: "Bob 私有",
      outboundUrl: `${baseUrl}/hook/bob`,
      triggerMode: "mention_only",
    }),
  );
  adminBot = await db.$transaction((tx) =>
    createWebhookBot(tx, adminUser.id, {
      name: "超管专属机器人",
      avatarColor: "#9065b0",
      description: "Admin 私有",
      outboundUrl: `${baseUrl}/hook/admin`,
      triggerMode: "mention_only",
    }),
  );

  await writeDeliveryLog(db, {
    connectorId: aliceBot.connectorId,
    direction: "OUTBOUND",
    event: "webhook.ping",
    ok: true,
    httpStatus: 200,
    latencyMs: 12,
  });
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => server.close(() => r()));
});

describe("Webhook 机器人严格个人私有隔离（含超管隔离）", () => {
  it("创建时强制写入 createdById，拒绝空创建者", async () => {
    const c = await db.webhookConnector.findUniqueOrThrow({ where: { id: aliceBot.connectorId } });
    assert.equal(c.createdById, alice.id);
    await assert.rejects(
      () =>
        db.$transaction((tx) =>
          createWebhookBot(tx, "", {
            name: "无主机器人",
            avatarColor: "#2383e2",
            outboundUrl: `${baseUrl}/hook/orphan`,
            triggerMode: "mention_only",
          }),
        ),
      /缺少创建者信息/,
    );
  });

  it("列表与详情查询（含投递日志）仅返回 createdById === user.id，超管也看不到他人机器人", async () => {
    const aliceList = await listOwnedWebhookConnectors(db, alice.id);
    const bobList = await listOwnedWebhookConnectors(db, bob.id);
    const adminList = await listOwnedWebhookConnectors(db, adminUser.id);

    assert.deepEqual(aliceList.map((c) => c.id), [aliceBot.connectorId]);
    assert.equal(aliceList[0].logs.length, 1);
    assert.deepEqual(bobList.map((c) => c.id), [bobBot.connectorId]);
    assert.deepEqual(adminList.map((c) => c.id), [adminBot.connectorId]);

    assert.ok(await getOwnedWebhookConnector(db, aliceBot.connectorId, alice.id));
    assert.equal(await getOwnedWebhookConnector(db, aliceBot.connectorId, bob.id), null);
    assert.equal(await getOwnedWebhookConnector(db, aliceBot.connectorId, adminUser.id), null, "超管不得查看他人机器人详情与投递日志");
  });

  it("普通成员 B 与超级管理员修改 / 启停 / 轮换 Token / Ping / 删除 Alice 的机器人全部被拒绝", async () => {
    for (const intruder of [bob.id, adminUser.id]) {
      await assert.rejects(
        () =>
          db.$transaction((tx) =>
            updateWebhookBot(tx, intruder, {
              id: aliceBot.connectorId,
              name: "被篡改",
              avatarColor: "#000000",
              triggerMode: "all",
            }),
          ),
        /Webhook 机器人不存在或无权访问/,
      );
      await assert.rejects(
        () => db.$transaction((tx) => setWebhookBotEnabled(tx, intruder, aliceBot.connectorId, false)),
        /Webhook 机器人不存在或无权访问/,
      );
      await assert.rejects(
        () => db.$transaction((tx) => rotateWebhookToken(tx, intruder, aliceBot.connectorId)),
        /Webhook 机器人不存在或无权访问/,
      );
      await assert.rejects(() => pingConnector(aliceBot.connectorId, intruder), /Webhook 机器人不存在或无权访问/);
      await assert.rejects(
        () => db.$transaction((tx) => deleteWebhookBot(tx, intruder, aliceBot.connectorId)),
        /Webhook 机器人不存在或无权访问/,
      );
    }

    // Alice 本人仍可正常操作自己的机器人（编辑、启停、轮换 Token、Ping）
    await db.$transaction((tx) =>
      updateWebhookBot(tx, alice.id, {
        id: aliceBot.connectorId,
        name: "Alice 专属机器人 v2",
        avatarColor: "#2383e2",
        triggerMode: "mention_only",
      }),
    );
    const pingRes = await pingConnector(aliceBot.connectorId, alice.id);
    assert.equal(pingRes.ok, true);
    const rotated = await db.$transaction((tx) => rotateWebhookToken(tx, alice.id, aliceBot.connectorId));
    assert.equal(rotated.botName, "Alice 专属机器人 v2");
    assert.notEqual(rotated.token, aliceBot.token);
    aliceBot.token = rotated.token;
  });

  it("创建者本人可删除自己的临时机器人，删除后不可再操作", async () => {
    const temp = await db.$transaction((tx) =>
      createWebhookBot(tx, bob.id, {
        name: "Bob 临时机器人",
        avatarColor: "#448361",
        outboundUrl: `${baseUrl}/hook/temp`,
        triggerMode: "mention_only",
      }),
    );
    await assert.rejects(() => db.$transaction((tx) => deleteWebhookBot(tx, adminUser.id, temp.connectorId)), /不存在或无权访问/);
    await db.$transaction((tx) => deleteWebhookBot(tx, bob.id, temp.connectorId));
    assert.equal(await getOwnedWebhookConnector(db, temp.connectorId, bob.id), null);
  });
});

describe("通讯录 / 搜索 / IM 会话可见性与调用隔离", () => {
  it("通讯录与选人过滤条件（visibleWebhookBotWhere）仅返回本人已启用机器人（含超管隔离）", async () => {
    const seenBy = async (uid: string) =>
      (await db.user.findMany({ where: visibleWebhookBotWhere(uid), select: { id: true } })).map((u) => u.id);

    assert.deepEqual(await seenBy(alice.id), [aliceBot.botUserId]);
    assert.deepEqual(await seenBy(bob.id), [bobBot.botUserId]);
    assert.deepEqual(await seenBy(adminUser.id), [adminBot.botUserId]);

    // 停用后对自己也不可见
    await db.$transaction((tx) => setWebhookBotEnabled(tx, bob.id, bobBot.connectorId, false));
    try {
      assert.deepEqual(await seenBy(bob.id), []);
    } finally {
      await db.$transaction((tx) => setWebhookBotEnabled(tx, bob.id, bobBot.connectorId, true));
    }
  });

  it("禁止非创建者（含超管）通过他人 botUserId 发起单聊、建群或拉人入群", async () => {
    const humanGroup = await db.$transaction((tx) => createGroup(tx, bob.id, "纯人工群", [alice.id, adminUser.id]));

    for (const intruder of [bob.id, adminUser.id]) {
      await assert.rejects(
        () => db.$transaction((tx) => getOrCreateDirect(tx, intruder, aliceBot.botUserId)),
        /只能使用自己创建的 Webhook 机器人/,
      );
      await assert.rejects(
        () => db.$transaction((tx) => createGroup(tx, intruder, "越权群", [aliceBot.botUserId])),
        /只能使用自己创建的 Webhook 机器人/,
      );
      await assert.rejects(
        () => db.$transaction((tx) => addGroupMembers(tx, humanGroup.id, intruder, [aliceBot.botUserId])),
        /只能使用自己创建的 Webhook 机器人/,
      );
    }

    // 创建者本人可以正常发起单聊并主动将自己的机器人拉入群聊
    const direct = await db.$transaction((tx) => getOrCreateDirect(tx, alice.id, aliceBot.botUserId));
    assert.ok(direct.id);
    await db.$transaction((tx) => addGroupMembers(tx, humanGroup.id, alice.id, [aliceBot.botUserId]));
    const members = await db.conversationMember.findMany({ where: { conversationId: humanGroup.id }, select: { userId: true } });
    assert.ok(members.some((m) => m.userId === aliceBot.botUserId));
  });

  it("IM 选人（getMemberOptions botViewer）只包含真人与本人机器人；业务选人不含任何机器人", async () => {
    const { getMemberOptions } = await import("@/lib/oa/server");
    const { loadAiViewer } = await import("@/lib/ai/visibility");
    const viewer = async (id: string) => (await loadAiViewer(db, id))!;
    const botsOf = async (opts: Parameters<typeof getMemberOptions>[0]) =>
      (await getMemberOptions(opts)).filter((m) => m.isBot).map((m) => m.id);
    assert.deepEqual(await botsOf({ botViewer: await viewer(alice.id) }), [aliceBot.botUserId]);
    assert.deepEqual(await botsOf({ botViewer: await viewer(adminUser.id) }), [adminBot.botUserId]);
    assert.deepEqual(await botsOf({}), []);
    const humans = (await getMemberOptions({ botViewer: await viewer(bob.id) })).filter((m) => !m.isBot).map((m) => m.id);
    assert.ok([alice.id, bob.id, adminUser.id].every((id) => humans.includes(id)));
  });

  it("隔离前由他人发起的存量单聊：非创建者不能继续发消息，出站分发也不投递；创建者本人不受影响", async () => {
    // 模拟隔离上线前 Bob 已与 Alice 的机器人建立的单聊
    const legacy = await db.conversation.create({
      data: {
        type: "DIRECT",
        directKey: [bob.id, aliceBot.botUserId].sort().join(":"),
        members: { create: [{ userId: bob.id }, { userId: aliceBot.botUserId }] },
      },
    });
    await assert.rejects(
      () => db.$transaction((tx) => sendTextMessage(tx, { conversationId: legacy.id, senderId: bob.id, content: buildPlainTiptapDoc("hi") })),
      /只能使用自己创建的 Webhook 机器人/,
    );
    await assert.rejects(() => db.$transaction((tx) => getOrCreateDirect(tx, bob.id, aliceBot.botUserId)), /只能使用自己创建的 Webhook 机器人/);

    // 即使绕过发送校验直接写入消息，出站分发也只响应单聊中的创建者本人
    const { message } = await db.$transaction((tx) =>
      appendMessage(tx, { conversationId: legacy.id, senderId: bob.id, type: "TEXT", content: buildPlainTiptapDoc("bypass"), text: "bypass" }),
    );
    hits.length = 0;
    assert.deepEqual(await dispatchMessageWebhooks(message.id), []);
    assert.deepEqual(hits, []);

    const own = await db.$transaction((tx) => getOrCreateDirect(tx, alice.id, aliceBot.botUserId));
    const sent = await db.$transaction((tx) => sendTextMessage(tx, { conversationId: own.id, senderId: alice.id, content: buildPlainTiptapDoc("你好") }));
    assert.deepEqual((await dispatchMessageWebhooks(sent.message.id)).map((r) => r.connectorId), [aliceBot.connectorId]);
    assert.deepEqual(hits, ["/hook/alice"]);
  });

  it("updateConversationRunConfig / reset / 选择器上下文：仅机器人创建者可修改，非创建者与超管均被拦截", async () => {
    const group = await db.$transaction((tx) => createGroup(tx, alice.id, "Alice 机器人协作群", [bob.id, adminUser.id, aliceBot.botUserId]));

    // Alice 可以正常修改与重置
    const saved = await saveConversationRunConfig(db, group.id, alice.id, { agent: "claude", model: "claude-opus-5-5", effort: "high" });
    assert.deepEqual(saved, { agent: "claude", model: "claude-opus-5-5", effort: "high" });
    assert.ok(await getChatRunConfigContext(db, group.id, alice.id));

    // Bob 与超级管理员均被拦截，且看不到配置条上下文
    for (const intruder of [bob.id, adminUser.id]) {
      assert.equal(await getChatRunConfigContext(db, group.id, intruder), null);
      await assert.rejects(
        () => saveConversationRunConfig(db, group.id, intruder, { agent: "codex" }),
        /仅该机器人的创建者可以修改运行配置/,
      );
      await assert.rejects(() => resetConversationRunConfig(db, group.id, intruder), /仅该机器人的创建者可以修改运行配置/);
    }

    // 确认配置未被篡改
    assert.deepEqual(await getConversationRunConfig(db, group.id), { agent: "claude", model: "claude-opus-5-5", effort: "high" });

    // Alice 可正常重置
    await resetConversationRunConfig(db, group.id, alice.id);
    assert.deepEqual(await getConversationRunConfig(db, group.id), { agent: null, model: null, effort: null });

    // 群内同时有 Alice 与 Bob 各自的机器人时，任一方均不得覆盖全局会话配置以防篡改他人机器人
    await db.$transaction((tx) => addGroupMembers(tx, group.id, bob.id, [bobBot.botUserId]));
    await assert.rejects(() => saveConversationRunConfig(db, group.id, alice.id, { effort: "low" }), /仅该机器人的创建者可以修改运行配置/);
    await assert.rejects(() => saveConversationRunConfig(db, group.id, bob.id, { effort: "low" }), /仅该机器人的创建者可以修改运行配置/);
    assert.equal(await getChatRunConfigContext(db, group.id, alice.id), null);
    assert.equal(await getChatRunConfigContext(db, group.id, bob.id), null);
  });
});

describe("Orca 模型目录读写权限分层与页面折叠接线", () => {
  it("非管理员可只读解析目录与自定义模型，但调用目录同步写接口返回 403", async () => {
    const snap = parseSnapshot({
      version: 1,
      source: { host: "office-pc", label: "办公室电脑" },
      defaultAgent: "claude",
      agents: [{ id: "claude", name: "Claude Code", installed: true, isDefault: true, models: [{ id: "claude-opus-5-5", isDefault: true }] }],
    });
    assert.ok(snap.ok);
    await saveSnapshot(db, snap.data, "token");
    await upsertCustomModel(db, { agent: "claude", modelId: "claude-custom-1", label: "自定义模型", efforts: ["low", "high"], defaultEffort: "high" }, adminUser.id);

    const catalog = resolveOrcaCatalog({
      cli: { status: "disabled" },
      local: { status: "missing", agents: new Map() },
      snapshots: await loadSnapshots(db),
      customs: await listCustomModels(db),
    });
    assert.equal(catalog.origin.kind, "synced");
    assert.equal(catalog.customModelCount, 1);
    assert.ok(catalog.agents.find((a) => a.id === "claude")?.models.some((m) => m.id === "claude-custom-1"));

    const memberSession = async (): Promise<SessionAuth> => ({ id: bob.id, isAdmin: false });
    const req = new Request("http://oa.test/api/im/webhooks/orca-catalog/sync", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "http://oa.test" },
      body: JSON.stringify({
        version: 1,
        source: { host: "attacker-pc" },
        agents: [{ id: "claude", models: [{ id: "evil" }] }],
      }),
    });
    const res = await handleCatalogSync(req, { client: db, session: memberSession });
    assert.equal(res.status, 403);
    assert.match((await res.json()).error, /仅管理员/);
  });

  it("Server Actions 权限接线：个人机器人 Action 需要 webhook:use，Orca 目录写/密钥 Action 需要 settings:orca_catalog", () => {
    const src = ["webhook.ts", "orca-catalog.ts"].map((f) => fs.readFileSync(path.join(root, "src/app/(app)/settings/bots/actions", f), "utf8")).join("\n");
    const assertPerm = (fnName: string, expectedPerm: '"webhook:use"' | '"settings:orca_catalog"') => {
      const re = new RegExp(`export async function ${fnName}\\b[\\s\\S]*?return runAction\\(([^,]+),`);
      const m = src.match(re);
      assert.ok(m, `未找到 ${fnName}`);
      assert.equal(m[1].trim(), expectedPerm, `${fnName} 应使用 runAction(${expectedPerm}, ...)`);
    };
    for (const fn of [
      "createWebhookBotAction",
      "updateWebhookBotAction",
      "setWebhookBotEnabledAction",
      "rotateWebhookTokenAction",
      "deleteWebhookBotAction",
      "pingWebhookBotAction",
    ]) {
      assertPerm(fn, '"webhook:use"');
    }
    for (const fn of [
      "rotateOrcaSyncKeyAction",
      "revealOrcaSyncKeyAction",
      "addOrcaCustomModelAction",
      "removeOrcaCustomModelAction",
      "deleteOrcaSnapshotAction",
    ]) {
      assertPerm(fn, '"settings:orca_catalog"');
    }
  });

  it("设置页接线：普通成员不传 syncKey，且主视图使用折叠按钮 OrcaCatalogButton 而非平铺面板", () => {
    const pageSrc = fs.readFileSync(path.join(root, "src/app/(app)/settings/bots/page.tsx"), "utf8");
    const loaderSrc = fs.readFileSync(path.join(root, "src/lib/bots/settings.ts"), "utf8");
    const rowsSrc = fs.readFileSync(path.join(root, "src/lib/im/webhook-settings.ts"), "utf8");
    // 旧版角色按兼容映射都带 webhook:use，普通成员仍可进入；机器人数据仍只按 createdById 返回本人的（逐身份的行为断言见 tests/bots/settings.test.ts）
    assert.match(pageSrc, /loadBotSettings\(db, user\)/);
    assert.match(loaderSrc, /showWebhook \? webhookEntries\(client, viewer\) : \[\]/);
    assert.match(loaderSrc, /loadWebhookBotRows\(client, viewer\.id\)/);
    assert.match(rowsSrc, /listOwnedWebhookConnectors\(client, ownerId\)/);
    assert.match(pageSrc, /loadCatalog\(can\(user, "settings:orca_catalog"\)\)/);
    assert.ok(!pageSrc.includes('requirePermission("admin")'), "页面不应再仅限 admin 进入");
    assert.match(pageSrc, /isAdmin \? getSyncKeyInfo\(db\) : Promise\.resolve\(null\)/);
    assert.match(pageSrc, /<OrcaCatalogButton\b/);
    assert.ok(!pageSrc.includes("<OrcaCatalogPanel"), "主视图不应直接平铺 OrcaCatalogPanel");
  });
});
