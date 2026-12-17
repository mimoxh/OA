/* eslint-disable @typescript-eslint/no-explicit-any -- 断言 MCP 的任意 JSON 响应体 */
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createGroup, getOrCreateDirect } from "@/lib/im/service";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { loadAiViewer } from "@/lib/ai/visibility";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { resetRateLimits } from "@/lib/ai/rate-limit";
import { handleMcpHttp, issueMcpCredential, loadMcpSettings, setMcpCredentialEnabled, type McpToolResult } from "@/lib/ai/mcp";
import { loadPushConfigView, savePushConfig, type PushConfigInput } from "@/lib/ai/hermes-push";
import { PUSH_TOOL_NAMES } from "@/lib/ai/hermes-push-shared";
import { AI_TOOL_NAMES } from "@/lib/ai/shared";
import { composePushText, PUSH_CONTENT_MAX } from "@/lib/bots/push-shared";

const HERMES_KEY = ["placeholder", "x".repeat(16), "PUSH"].join("-");

let hermes: Server;
let rt: Server;
let hermesHits = 0;
const ids: Record<string, string> = {};
const keys: Record<string, string> = {};

async function drain(req: IncomingMessage) {
  for await (const _ of req) void _;
}

let rpcId = 0;
async function rpc(key: string, method: string, params?: unknown) {
  const res = await handleMcpHttp(
    new Request("http://127.0.0.1:3000/api/ai/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${key}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, ...(params ? { params } : {}) }),
    }),
    db,
  );
  const text = await res.text();
  return { status: res.status, body: text ? (JSON.parse(text) as Record<string, any>) : null };
}
async function tool(key: string, name: string, args: Record<string, unknown> = {}) {
  const r = await rpc(key, "tools/call", { name, arguments: args });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const result = r.body!.result as McpToolResult;
  return { isError: result.isError, data: JSON.parse(result.content[0].text) as Record<string, any> };
}

const viewer = async (key: string) => (await loadAiViewer(db, ids[key]))!;
const save = async (actor: string, profileId: string, input: PushConfigInput) => savePushConfig(db, await viewer(actor), profileId, input);
const dmKey = (a: string, b: string) => [a, b].sort().join(":");

before(async () => {
  hermes = createServer(async (req, res) => {
    await drain(req);
    if (req.url?.endsWith("/health")) return res.writeHead(200).end('{"status":"ok"}');
    hermesHits++;
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "不应被调用" } }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
  await new Promise<void>((r) => hermes.listen(0, "127.0.0.1", r));
  rt = createServer((_req, res) => res.writeHead(200).end("{}"));
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;
  process.env.OA_PUBLIC_BASE_URL = "http://127.0.0.1:3000";

  const role = (key: string, perms: string[], extra: object = {}) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(perms), permVersion: 2, ...extra } });
  const superRole = await role("admin", ["admin"], { system: true });
  const aiAdmin = await role("ai-admin", ["oa:view", "ai:use", "settings:ai"]);
  const staff = await role("staff", ["oa:view", "ai:use"]);
  const plain = await role("plain", ["oa:view"]);
  const user = async (key: string, roleId: string) => {
    ids[key] = (await db.user.create({ data: { email: `${key}@push.test`, name: key, passwordHash: "x", roleId } })).id;
  };
  await user("root", superRole.id);
  await user("ops", aiAdmin.id);
  await user("alice", staff.id);
  await user("bob", staff.id);
  await user("dave", plain.id);
  await user("eve", staff.id);

  const ops = await viewer("ops");
  const baseUrl = `http://127.0.0.1:${(hermes.address() as AddressInfo).port}/v1`;
  ids.provider = (await createProvider(db, ops, createProviderSchema.parse({ name: "公司 Hermes", kind: "HERMES", scope: "SYSTEM", baseUrl, apiKey: HERMES_KEY }))).id;
  ids.profile = (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids.provider, name: "default" } })).id;
  const agent = await db.$transaction((tx) =>
    createAgent(tx, ops, createAgentSchema.parse({ name: "资讯助手", avatarColor: "#9065b0", providerId: ids.provider, hermesProfileId: ids.profile, visibility: "ALL", enabledTools: AI_TOOL_NAMES })),
  );
  ids.agent = agent.id;
  ids.bot = agent.botUserId;
  keys.system = (await issueMcpCredential(db, ops, ids.profile)).token;

  const alice = await viewer("alice");
  ids.personal = (await createProvider(db, alice, createProviderSchema.parse({ name: "我的 Hermes", kind: "HERMES", baseUrl, apiKey: HERMES_KEY }))).id;
  ids.personalProfile = (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: ids.personal, name: "default" } })).id;
  const pa = await db.$transaction((tx) =>
    createAgent(tx, alice, createAgentSchema.parse({ name: "我的推送助手", avatarColor: "#65b090", providerId: ids.personal, hermesProfileId: ids.personalProfile, visibility: "PRIVATE" })),
  );
  ids.personalAgent = pa.id;
  ids.personalBot = pa.botUserId;
  keys.personal = (await issueMcpCredential(db, alice, ids.personalProfile)).token;

  ids.opsGroup = (await db.$transaction((tx) => createGroup(tx, ids.ops, "资讯群", [ids.bob]))).id;
  ids.aliceGroup = (await db.$transaction((tx) => createGroup(tx, ids.alice, "Alice 小组", [ids.bob]))).id;
  ids.bobGroup = (await db.$transaction((tx) => createGroup(tx, ids.bob, "Bob 私群", [ids.eve]))).id;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => hermes.close(() => r()));
  await new Promise<void>((r) => rt.close(() => r()));
});

beforeEach(() => resetRateLimits());

describe("MCP 推送工具：只凭连接密钥，默认关闭", () => {
  it("tools/list 始终包含 list_push_targets / send_message，且不要求 oa_session", async () => {
    const r = await rpc(keys.system, "tools/list");
    const tools = r.body!.result.tools as { name: string; inputSchema: { required?: string[]; properties: Record<string, unknown> } }[];
    for (const name of PUSH_TOOL_NAMES) {
      const t = tools.find((x) => x.name === name);
      assert.ok(t, name);
      assert.ok(!t!.inputSchema.required?.includes("oa_session"), name);
      assert.equal(t!.inputSchema.properties.oa_session, undefined, name);
    }
    assert.deepEqual(tools.find((t) => t.name === "send_message")!.inputSchema.required, ["content"]);
    const init = await rpc(keys.system, "initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "hermes", version: "1" } });
    assert.match(init.body!.result.instructions, /send_message/);
  });

  it("未开启时：list_push_targets 返回 enabled:false 与开启指引；send_message 拒绝并给出同样的指引", async () => {
    const list = await tool(keys.system, "list_push_targets");
    assert.equal(list.isError, false);
    assert.equal(list.data.enabled, false);
    assert.deepEqual(list.data.targets, []);
    assert.match(list.data.hint, /尚未为 Hermes profile「default」开启主动推送/);
    assert.match(list.data.hint, /设置 → AI 模型服务 → Hermes 接入/);
    const send = await tool(keys.system, "send_message", { content: "hello" });
    assert.equal(send.isError, true);
    assert.match(send.data.error, /尚未为 Hermes profile「default」开启主动推送/);
    assert.equal(await db.auditLog.count({ where: { entityType: "ai_mcp_push", action: "push_disabled" } }), 1);
  });

  it("没有连接密钥 / 密钥错误时 401，推送工具同样受连接密钥保护", async () => {
    assert.equal((await rpc("oamcp_" + "Z".repeat(43), "tools/call", { name: "send_message", arguments: { content: "x" } })).status, 401);
  });
});

describe("推送授权的可管理性与校验", () => {
  it("系统级 profile 需要 settings:ai；个人 profile 仅创建者本人，超级管理员也不行", async () => {
    await assert.rejects(loadPushConfigView(db, await viewer("alice"), ids.profile), /不存在或无权访问/);
    await assert.rejects(loadPushConfigView(db, await viewer("dave"), ids.profile), /不存在或无权访问/);
    await assert.rejects(save("alice", ids.profile, { enabled: false }), /不存在或无权访问/);
    await assert.rejects(loadPushConfigView(db, await viewer("root"), ids.personalProfile), /不存在或无权访问/);
    await assert.rejects(save("root", ids.personalProfile, { enabled: false }), /不存在或无权访问/);
    await assert.rejects(save("ops", ids.personalProfile, { enabled: false }), /不存在或无权访问/);
    const view = await loadPushConfigView(db, await viewer("ops"), ids.profile);
    assert.equal(view.enabled, false, "默认关闭");
    assert.equal(view.pushAgentId, ids.agent, "只有一个可见助手时默认选中");
    assert.equal(view.ratePerMinute, 20);
    assert.equal(view.ratePerHour, 120);
    assert.ok(view.groupOptions.some((g) => g.id === ids.opsGroup));
    assert.ok(!view.groupOptions.some((g) => g.id === ids.bobGroup), "只列出自己所在的群");
    const mine = await loadPushConfigView(db, await viewer("alice"), ids.personalProfile);
    assert.equal(mine.selfOnlyDm, true);
    assert.deepEqual(mine.userOptions.map((u) => u.id), [ids.alice]);
  });

  it("开启前必须选择发言助手并添加目标；非法目标被拒绝", async () => {
    await assert.rejects(save("ops", ids.profile, { enabled: true, pushAgentId: null, targets: [{ kind: "dm", refId: ids.ops }] }), /选择发言助手/);
    await assert.rejects(save("ops", ids.profile, { enabled: true, pushAgentId: ids.agent, targets: [] }), /至少添加一个推送目标/);
    await assert.rejects(save("ops", ids.profile, { enabled: true, pushAgentId: ids.personalAgent, targets: [{ kind: "dm", refId: ids.ops }] }), /发言助手不存在/);
    await assert.rejects(save("ops", ids.profile, { enabled: true, pushAgentId: ids.agent, targets: [{ kind: "dm", refId: ids.bot }] }), /私聊对象不存在/);
    await assert.rejects(save("ops", ids.profile, { enabled: true, pushAgentId: ids.agent, targets: [{ kind: "dm", refId: ids.dave }] }), /无权使用发言助手/, "没有 ai:use 的人看不到助手");
    await assert.rejects(save("ops", ids.profile, { enabled: true, pushAgentId: ids.agent, targets: [{ kind: "group", refId: ids.bobGroup }] }), /只能添加你所在的群聊/);
    await assert.rejects(save("ops", ids.profile, { enabled: true, pushAgentId: ids.agent, targets: [{ kind: "group", refId: "nope" }] }), /群聊不存在/);
    await assert.rejects(save("alice", ids.personalProfile, { enabled: true, pushAgentId: ids.personalAgent, targets: [{ kind: "dm", refId: ids.bob }] }), /只能推送到与你自己的私聊/);
    assert.equal(await db.aiHermesPushConfig.count(), 0, "校验失败不落库");
  });

  it("保存：发言助手自动加入白名单群；设置页显示推送状态徽标；审计不含密钥", async () => {
    const r = await save("ops", ids.profile, {
      enabled: true,
      pushAgentId: ids.agent,
      targets: [
        { kind: "dm", refId: ids.ops },
        { kind: "group", refId: ids.opsGroup },
        { kind: "dm", refId: ids.ops },
      ],
      defaultTarget: { kind: "group", refId: ids.opsGroup },
    });
    assert.deepEqual(r.joinedGroups, ["资讯群"]);
    assert.deepEqual(r.warnings, []);
    assert.ok(await db.conversationMember.findUnique({ where: { conversationId_userId: { conversationId: ids.opsGroup, userId: ids.bot } } }), "助手已入群");
    assert.equal(r.view.targets.length, 2, "重复目标去重");
    assert.equal(r.view.targets.find((t) => t.isDefault)?.refId, ids.opsGroup);
    assert.match(r.view.targets.find((t) => t.kind === "dm")!.note ?? "", /首次推送时自动创建私聊/);
    const settings = await loadMcpSettings(db, await viewer("ops"));
    const push = settings.profiles.find((p) => p.profileId === ids.profile)!.push!;
    assert.deepEqual(push, { enabled: true, agentName: "资讯助手", targetCount: 2, defaultLabel: "资讯群" });
    const logs = await db.auditLog.findMany({ where: { entityType: "ai_mcp_push", action: "config_update" } });
    assert.equal(logs.length, 1);
    for (const l of logs) assert.ok(!/oamcp_|placeholder/.test(l.detail ?? ""));
  });
});

describe("send_message 投递", () => {
  it("list_push_targets 列出白名单、默认目标与限流", async () => {
    const { isError, data } = await tool(keys.system, "list_push_targets");
    assert.equal(isError, false);
    assert.equal(data.enabled, true);
    assert.equal(data.agent, "资讯助手");
    assert.deepEqual(data.rateLimit, { perMinute: 20, perHour: 120 });
    assert.deepEqual(data.targets.map((t: any) => [t.kind, t.label, t.isDefault]), [
      ["dm", "私聊：ops", false],
      ["group", "群聊：资讯群", true],
    ]);
    assert.equal(data.defaultTargetId, data.targets[1].targetId);
    assert.equal(data.targets[0].conversationId, null, "私聊首次推送前还未创建");
  });

  it("省略 target 发到默认群；标题渲染为三级标题；以发言助手身份发送；更新 lastUsedAt；不触发 AI 回复", async () => {
    const before = (await db.aiMcpCredential.findUniqueOrThrow({ where: { profileId: ids.profile } })).lastUsedAt;
    const r = await tool(keys.system, "send_message", { title: "早报", content: "**要点**：OA 上线 [详情](https://example.com/a)" });
    assert.equal(r.isError, false, JSON.stringify(r.data));
    assert.equal(r.data.ok, true);
    assert.equal(r.data.deduplicated, false);
    assert.equal(r.data.conversationId, ids.opsGroup);
    const msg = await db.message.findUniqueOrThrow({ where: { id: r.data.messageId } });
    assert.equal(msg.senderId, ids.bot);
    assert.equal(msg.type, "TEXT");
    assert.equal(msg.text, "### 早报\n\n**要点**：OA 上线 [详情](https://example.com/a)");
    assert.equal(msg.text, composePushText("**要点**：OA 上线 [详情](https://example.com/a)", "早报"));
    const after = (await db.aiMcpCredential.findUniqueOrThrow({ where: { profileId: ids.profile } })).lastUsedAt;
    assert.ok(after && (!before || after > before), "lastUsedAt 已更新");
    hermesHits = 0;
    await dispatchAiReplies(msg.id);
    assert.equal(hermesHits, 0, "机器人发出的推送不会再触发 AI 回复（无回环）");
    assert.equal(await db.message.count({ where: { conversationId: ids.opsGroup, senderId: ids.bot } }), 1);
  });

  it("推送到私聊：首次自动创建；被隐藏的私聊自动恢复；可按名称 / conversationId 指定目标", async () => {
    const r1 = await tool(keys.system, "send_message", { target: "私聊：ops", content: "第一条" });
    assert.equal(r1.isError, false, JSON.stringify(r1.data));
    assert.equal(r1.data.createdConversation, true);
    const conv = await db.conversation.findUniqueOrThrow({ where: { directKey: dmKey(ids.ops, ids.bot) } });
    assert.equal(r1.data.conversationId, conv.id);
    await db.conversationMember.update({ where: { conversationId_userId: { conversationId: conv.id, userId: ids.ops } }, data: { hidden: true } });
    const r2 = await tool(keys.system, "send_message", { target: conv.id, content: "第二条" });
    assert.equal(r2.isError, false, JSON.stringify(r2.data));
    assert.equal(r2.data.createdConversation, undefined);
    const m = await db.conversationMember.findUniqueOrThrow({ where: { conversationId_userId: { conversationId: conv.id, userId: ids.ops } } });
    assert.equal(m.hidden, false, "隐藏的私聊被恢复");
    const r3 = await tool(keys.system, "send_message", { target: "资讯群", content: "第三条" });
    assert.equal(r3.data.conversationId, ids.opsGroup);
  });

  it("白名单外的目标、空内容、超长内容都被拒绝", async () => {
    const out = await tool(keys.system, "send_message", { target: ids.bobGroup, content: "越权" });
    assert.equal(out.isError, true);
    assert.match(out.data.error, /不在主动推送白名单中/);
    assert.match(out.data.error, /私聊：ops/, "错误信息列出可用目标");
    assert.match((await tool(keys.system, "send_message", { target: "私聊：bob", content: "x" })).data.error, /不在主动推送白名单中/);
    assert.match((await tool(keys.system, "send_message", { content: "   " })).data.error, /content 不能为空/);
    assert.match((await tool(keys.system, "send_message", { content: "长".repeat(PUSH_CONTENT_MAX + 1) })).data.error, /不能超过 20000 字/);
    assert.equal((await tool(keys.system, "send_message", { content: "长".repeat(PUSH_CONTENT_MAX) })).isError, false, "正好 20000 字可以发送");
    assert.equal(await db.message.count({ where: { conversationId: ids.bobGroup, senderId: ids.bot } }), 0);
    assert.ok((await db.auditLog.count({ where: { entityType: "ai_mcp_push", action: "push_denied" } })) >= 4);
  });

  it("dedupKey 24 小时内幂等：返回 deduplicated:true 与原 messageId；不同目标互不影响；过期后可再次发送", async () => {
    const a = await tool(keys.system, "send_message", { content: "RSS 新文章", dedupKey: "rss-guid-1" });
    assert.equal(a.data.deduplicated, false);
    const count = await db.message.count();
    const b = await tool(keys.system, "send_message", { content: "RSS 新文章（重试）", dedupKey: "rss-guid-1" });
    assert.equal(b.isError, false);
    assert.equal(b.data.deduplicated, true);
    assert.equal(b.data.messageId, a.data.messageId);
    assert.equal(await db.message.count(), count, "没有发出第二条");
    const c = await tool(keys.system, "send_message", { target: "私聊：ops", content: "RSS 新文章", dedupKey: "rss-guid-1" });
    assert.equal(c.data.deduplicated, false, "同一 dedupKey 发到不同目标不算重复");
    await db.aiHermesPushLog.updateMany({ where: { messageId: a.data.messageId }, data: { createdAt: new Date(Date.now() - 25 * 3600_000) } });
    const d = await tool(keys.system, "send_message", { content: "RSS 新文章", dedupKey: "rss-guid-1" });
    assert.equal(d.data.deduplicated, false, "超过 24 小时后重新发送");
    assert.notEqual(d.data.messageId, a.data.messageId);
    assert.ok(await db.auditLog.count({ where: { entityType: "ai_mcp_push", action: "push_deduplicated" } }));
  });

  it("按 profile 限流：每分钟 20 条、每小时 120 条（默认）", async () => {
    await db.aiHermesPushLog.deleteMany({ where: { profileId: ids.profile } });
    const cfg = await db.aiHermesPushConfig.findUniqueOrThrow({ where: { profileId: ids.profile } });
    for (let i = 0; i < 20; i++) assert.equal((await tool(keys.system, "send_message", { content: `批量 ${i}` })).isError, false, `第 ${i + 1} 条`);
    const over = await tool(keys.system, "send_message", { content: "第 21 条" });
    assert.equal(over.isError, true);
    assert.match(over.data.error, /每分钟最多 20 条/);
    const dup = await tool(keys.system, "send_message", { content: "批量 0", dedupKey: "never-sent" });
    assert.equal(dup.isError, true, "限流时新的 dedupKey 也不发送");

    await db.aiHermesPushLog.updateMany({ where: { profileId: ids.profile }, data: { createdAt: new Date(Date.now() - 30 * 60_000) } });
    await db.aiHermesPushLog.createMany({ data: Array.from({ length: 100 }, () => ({ profileId: ids.profile, createdAt: new Date(Date.now() - 20 * 60_000) })) });
    const hour = await tool(keys.system, "send_message", { content: "第 121 条" });
    assert.equal(hour.isError, true);
    assert.match(hour.data.error, /每小时最多 120 条/);
    assert.ok(await db.auditLog.count({ where: { entityType: "ai_mcp_push", action: "push_rate_limited" } }) >= 2);
    assert.equal(cfg.ratePerMinute, 20);
    await db.aiHermesPushLog.deleteMany({ where: { profileId: ids.profile, messageId: null } });
    await db.aiHermesPushLog.updateMany({ where: { profileId: ids.profile }, data: { createdAt: new Date(Date.now() - 2 * 3600_000) } });
  });
});

describe("投递时重新校验：停用 / 离职 / 解散", () => {
  it("关闭推送、停用连接 / profile / 密钥 / 发言助手都拒绝推送", async () => {
    const ops = await viewer("ops");
    const base = { pushAgentId: ids.agent, targets: [{ kind: "dm" as const, refId: ids.ops }, { kind: "group" as const, refId: ids.opsGroup }], defaultTarget: { kind: "group" as const, refId: ids.opsGroup } };
    await save("ops", ids.profile, { enabled: false, ...base });
    assert.match((await tool(keys.system, "send_message", { content: "x" })).data.error, /尚未为 Hermes profile「default」开启主动推送/);
    assert.equal((await tool(keys.system, "list_push_targets")).data.enabled, false);
    await save("ops", ids.profile, { enabled: true, ...base });

    await db.aiAgent.update({ where: { id: ids.agent }, data: { enabled: false } });
    assert.match((await tool(keys.system, "send_message", { content: "x" })).data.error, /发言助手「资讯助手」已停用/);
    await db.aiAgent.update({ where: { id: ids.agent }, data: { enabled: true } });

    await setMcpCredentialEnabled(db, ops, ids.profile, false);
    assert.equal((await rpc(keys.system, "tools/call", { name: "send_message", arguments: { content: "x" } })).status, 401, "停用的连接密钥");
    await setMcpCredentialEnabled(db, ops, ids.profile, true);

    await db.aiHermesProfile.update({ where: { id: ids.profile }, data: { enabled: false } });
    assert.equal((await rpc(keys.system, "tools/call", { name: "send_message", arguments: { content: "x" } })).status, 401, "停用的 profile");
    await db.aiHermesProfile.update({ where: { id: ids.profile }, data: { enabled: true } });

    await db.aiProvider.update({ where: { id: ids.provider }, data: { enabled: false } });
    assert.equal((await rpc(keys.system, "tools/call", { name: "send_message", arguments: { content: "x" } })).status, 401, "停用的 Hermes 连接");
    await db.aiProvider.update({ where: { id: ids.provider }, data: { enabled: true } });

    assert.equal((await tool(keys.system, "send_message", { content: "恢复后正常" })).isError, false);
  });

  it("私聊对象离职、群聊解散后拒绝推送，并在 list_push_targets 中标出", async () => {
    await db.user.update({ where: { id: ids.ops }, data: { active: false } });
    try {
      const r = await tool(keys.system, "send_message", { target: "私聊：ops", content: "x" });
      assert.equal(r.isError, true);
      assert.match(r.data.error, /已停用或离职/);
      const list = await tool(keys.system, "list_push_targets");
      assert.equal(list.data.targets[0].unavailable, "该用户已停用或离职");
    } finally {
      await db.user.update({ where: { id: ids.ops }, data: { active: true } });
    }
    const tmp = await db.$transaction((tx) => createGroup(tx, ids.ops, "临时群", [ids.bob]));
    await save("ops", ids.profile, { enabled: true, pushAgentId: ids.agent, targets: [{ kind: "group", refId: ids.opsGroup }, { kind: "group", refId: tmp.id }] });
    await db.conversation.delete({ where: { id: tmp.id } });
    const r = await tool(keys.system, "send_message", { target: tmp.id, content: "x" });
    assert.equal(r.isError, true);
    assert.match(r.data.error, /群聊不存在或已解散/);
  });
});

describe("个人连接与私有助手", () => {
  it("个人连接：只能推送给创建者本人的私聊 / 创建者所在的群；创建者失去 AI 权限后拒绝", async () => {
    const r = await save("alice", ids.personalProfile, {
      enabled: true,
      pushAgentId: ids.personalAgent,
      targets: [{ kind: "dm", refId: ids.alice }, { kind: "group", refId: ids.aliceGroup }],
    });
    assert.deepEqual(r.joinedGroups, ["Alice 小组"]);
    const dm = await tool(keys.personal, "send_message", { content: "给自己的提醒" });
    assert.equal(dm.isError, false, JSON.stringify(dm.data));
    const conv = await db.conversation.findUniqueOrThrow({ where: { id: dm.data.conversationId } });
    assert.equal(conv.directKey, dmKey(ids.alice, ids.personalBot), "默认目标是第一个目标：与本人的私聊");
    assert.equal((await tool(keys.personal, "send_message", { target: "Alice 小组", content: "群提醒" })).isError, false);

    // 创建者退群后，个人连接不能再往该群推送
    await db.conversationMember.delete({ where: { conversationId_userId: { conversationId: ids.aliceGroup, userId: ids.alice } } });
    try {
      assert.match((await tool(keys.personal, "send_message", { target: "Alice 小组", content: "x" })).data.error, /创建者已不在该群/);
    } finally {
      await db.conversationMember.create({ data: { conversationId: ids.aliceGroup, userId: ids.alice } });
    }

    const plain = await db.role.findUniqueOrThrow({ where: { key: "plain" } });
    const staff = await db.role.findUniqueOrThrow({ where: { key: "staff" } });
    await db.user.update({ where: { id: ids.alice }, data: { roleId: plain.id } });
    try {
      const denied = await tool(keys.personal, "send_message", { content: "x" });
      assert.equal(denied.isError, true);
      assert.match(denied.data.error, /不再拥有 AI 使用权限/);
    } finally {
      await db.user.update({ where: { id: ids.alice }, data: { roleId: staff.id } });
    }
  });

  it("系统连接选私有助手：只能推送到其创建者本人或创建者所在的群；其他管理员看不到助手名", async () => {
    const ops = await viewer("ops");
    const priv = await db.$transaction((tx) =>
      createAgent(tx, ops, createAgentSchema.parse({ name: "运营私有助手", avatarColor: "#b09065", providerId: ids.provider, hermesProfileId: ids.profile, visibility: "PRIVATE" })),
    );
    await assert.rejects(save("ops", ids.profile, { enabled: true, pushAgentId: priv.id, targets: [{ kind: "dm", refId: ids.bob }] }), /私有助手只能推送到与其创建者本人的私聊/);
    const r = await save("ops", ids.profile, { enabled: true, pushAgentId: priv.id, targets: [{ kind: "dm", refId: ids.ops }, { kind: "group", refId: ids.opsGroup }] });
    assert.equal(r.view.pushAgentId, priv.id);
    assert.equal((await tool(keys.system, "send_message", { content: "私有助手推送" })).isError, false);
    assert.equal((await tool(keys.system, "send_message", { target: "资讯群", content: "群里的私有助手推送" })).isError, false);
    // 私有助手的创建者退群后，不能再借助手往该群推送
    await db.conversationMember.delete({ where: { conversationId_userId: { conversationId: ids.opsGroup, userId: ids.ops } } });
    try {
      assert.match((await tool(keys.system, "send_message", { target: "资讯群", content: "x" })).data.error, /创建者已不在该群/);
    } finally {
      await db.conversationMember.create({ data: { conversationId: ids.opsGroup, userId: ids.ops, role: "OWNER" } });
    }

    // root 也有 settings:ai：能看到配置，但看不到 ops 私有助手的名字
    const rootView = await loadPushConfigView(db, await viewer("root"), ids.profile);
    assert.equal(rootView.agentOptions.find((a) => a.id === priv.id)?.name, "其他成员的私有助手");
    // 恢复公共助手，供后续用例
    await save("ops", ids.profile, { enabled: true, pushAgentId: ids.agent, targets: [{ kind: "dm", refId: ids.ops }, { kind: "group", refId: ids.opsGroup }], defaultTarget: { kind: "group", refId: ids.opsGroup } });
  });

  it("审计日志与消息中都不含连接密钥明文", async () => {
    const logs = await db.auditLog.findMany({ where: { entityType: "ai_mcp_push" } });
    assert.ok(logs.length > 10);
    for (const l of logs) assert.ok(!/oamcp_|oas_|placeholder-x/.test(`${l.detail ?? ""}${l.entityId}`), l.detail ?? "");
    const actions = new Set(logs.map((l) => l.action));
    for (const a of ["config_update", "push_sent", "push_deduplicated", "push_denied", "push_rate_limited", "push_disabled"]) assert.ok(actions.has(a), a);
    for (const m of await db.message.findMany()) assert.ok(!/oamcp_/.test(m.content + m.text));
    const dm = await db.$transaction((tx) => getOrCreateDirect(tx, ids.ops, ids.bot));
    assert.ok(dm.id);
  });
});
