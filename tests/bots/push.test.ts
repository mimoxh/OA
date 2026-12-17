// 主动推送引擎验收测试（规格 P4-1）：同一组场景分别走内置 AI 主动消息与 Hermes MCP 推送，行为一致、报错各用各的措辞；
// 两条渠道的限流与去重互不影响。渠道自己的权限与定时规则见 tests/ai/agent-proactive*.test.ts、tests/ai/hermes-push.test.ts。
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { deliverProactive, loadConfig, loadProactiveAgent, saveProactiveConfig, selfTarget, whitelistTarget } from "@/lib/ai/agent-proactive";
import { callPushTool, savePushConfig } from "@/lib/ai/hermes-push";
import { issueMcpCredential } from "@/lib/ai/mcp";
import { loadAiViewer } from "@/lib/ai/visibility";
import { agentPushStore, directKeyOf, hermesPushStore, sendBotPush } from "@/lib/bots/push";
import { createGroup } from "@/lib/im/service";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Ref = { kind: "dm" | "group"; refId: string };
type Sent = { deduplicated: boolean; conversationId: string; messageId: string; createdConversation?: boolean; joinedGroup?: boolean };
type Limits = { ratePerMinute?: number; ratePerHour?: number };

/** 一条推送渠道：保存白名单、发一条消息（被拒绝时抛出展示给用户的原因）、清空投递日志 */
type Channel = {
  label: string;
  bot: () => string;
  save: (targets: Ref[], limits?: Limits) => Promise<{ joinedGroups: string[]; warnings: string[] }>;
  send: (to: Ref, text: string, opts?: { dedupKey?: string; now?: Date }) => Promise<Sent>;
  logs: () => Promise<{ conversationId: string | null; messageId: string | null }[]>;
  clearLogs: () => Promise<unknown>;
  perMinute: RegExp;
  perHour: RegExp;
};

const ids: Record<string, string> = {};
let rt: Server;
const published: string[] = [];

const viewer = async (key: string) => (await loadAiViewer(db, ids[key]))!;
const dm = (key: string): Ref => ({ kind: "dm", refId: ids[key] });
const group = (key: string): Ref => ({ kind: "group", refId: ids[key] });

const builtin: Channel = {
  label: "内置 AI 主动消息",
  bot: () => ids.builtinBot,
  save: async (targets, limits = {}) => saveProactiveConfig(db, await viewer("ops"), ids.builtinAgent, { enabled: true, targets, ...limits }),
  send: async (to, text, { dedupKey, now } = {}) => {
    const agent = (await loadProactiveAgent(db, ids.builtinAgent))!;
    const config = await loadConfig(db, agent.id);
    const row = config!.targets.find((t) => t.refId === to.refId)!;
    const target = await whitelistTarget(db, agent, config, row);
    return (await deliverProactive(db, { agent, target, text, source: "manual", dedupKey, limits: config }, now)) as Sent;
  },
  logs: () => db.aiAgentProactiveLog.findMany({ where: { agentId: ids.builtinAgent }, orderBy: { createdAt: "asc" } }),
  clearLogs: () => db.aiAgentProactiveLog.deleteMany({ where: { agentId: ids.builtinAgent } }),
  perMinute: /^发送过于频繁：每分钟最多 2 条，请稍后再试$/,
  perHour: /^发送过于频繁：每小时最多 3 条，请稍后再试$/,
};

const hermes: Channel = {
  label: "Hermes MCP 推送",
  bot: () => ids.hermesBot,
  save: async (targets, limits = {}) => savePushConfig(db, await viewer("ops"), ids.profile, { enabled: true, pushAgentId: ids.hermesAgent, targets, ...limits }),
  send: async (to, text, { dedupKey, now } = {}) => {
    const row = await db.aiHermesPushTarget.findFirstOrThrow({ where: { profileId: ids.profile, refId: to.refId } });
    const auth = { providerId: ids.hermesProvider, profileId: ids.profile, credentialId: ids.credential };
    const res = await callPushTool(db, auth, "send_message", { content: text, target: row.id, ...(dedupKey ? { dedupKey } : {}) }, now);
    const data = JSON.parse(res.content[0].text) as Sent & { error?: string };
    if (res.isError) throw new Error(data.error);
    return data;
  },
  logs: () => db.aiHermesPushLog.findMany({ where: { profileId: ids.profile }, orderBy: { createdAt: "asc" } }),
  clearLogs: () => db.aiHermesPushLog.deleteMany({ where: { profileId: ids.profile } }),
  perMinute: /^推送过于频繁：每分钟最多 2 条，请稍后再试$/,
  perHour: /^推送过于频繁：每小时最多 3 条，请稍后再试$/,
};

const CHANNELS = [builtin, hermes];

const botMessages = (channel: Channel) => db.message.count({ where: { senderId: channel.bot() } });
const memberKey = (conversationId: string, userId: string) => ({ conversationId_userId: { conversationId, userId } });
const isMember = async (conversationId: string, userId: string) => !!(await db.conversationMember.findUnique({ where: memberKey(conversationId, userId) }));
const newGroup = async (name: string, owner: string, members: string[]) =>
  (ids[name] = (await db.$transaction((tx) => createGroup(tx, ids[owner], name, members.map((m) => ids[m])))).id);

before(async () => {
  rt = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    published.push(raw);
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((r) => rt.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(rt.address() as AddressInfo).port}`;
  process.env.REALTIME_INTERNAL_URL = url;

  const role = (key: string, permissions: string[]) => db.role.create({ data: { key, name: key, permissions: JSON.stringify(permissions), permVersion: 2 } });
  const admin = await role("ai-admin", ["oa:view", "ai:use", "settings:ai"]);
  const staff = await role("staff", ["oa:view", "ai:use"]);
  for (const [key, roleId] of [["ops", admin.id], ["ops2", admin.id], ["bob", staff.id], ["carol", staff.id]] as const) {
    ids[key] = (await db.user.create({ data: { email: `${key}@push-engine.test`, name: key, passwordHash: "x", roleId } })).id;
  }

  const ops = await viewer("ops");
  const model = await createProvider(db, ops, createProviderSchema.parse({ name: "内置服务", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: `${url}/v1`, models: ["gpt-test"], allowPrivateNetwork: true }));
  const gateway = await createProvider(db, ops, createProviderSchema.parse({ name: "Hermes 连接", kind: "HERMES", scope: "SYSTEM", baseUrl: `${url}/v1`, apiKey: "placeholder-key-for-test" }));
  ids.hermesProvider = gateway.id;
  ids.profile = (await db.aiHermesProfile.findFirstOrThrow({ where: { providerId: gateway.id, name: "default" } })).id;
  const agent = async (name: string, extra: object) => db.$transaction((tx) => createAgent(tx, ops, createAgentSchema.parse({ name, avatarColor: "#448361", visibility: "ALL", ...extra })));
  const a = await agent("内置助手", { providerId: model.id });
  const h = await agent("爱马仕助手", { providerId: gateway.id, hermesProfileId: ids.profile });
  Object.assign(ids, { builtinAgent: a.id, builtinBot: a.botUserId, hermesAgent: h.id, hermesBot: h.botUserId });
  await issueMcpCredential(db, ops, ids.profile);
  ids.credential = (await db.aiMcpCredential.findFirstOrThrow({ where: { profileId: ids.profile } })).id;
});

after(async () => {
  await db.$disconnect();
  await new Promise<void>((r) => rt.close(() => r()));
});

beforeEach(async () => {
  for (const channel of CHANNELS) await channel.clearLogs();
});

for (const channel of CHANNELS) {
  describe(`推送引擎 × ${channel.label}`, () => {
    it("保存白名单时拉机器人进群；发到群里后日志记下会话与消息，提交后下发实时事件", async () => {
      const name = `群 A ${channel.label}`;
      const g = await newGroup(name, "ops", ["bob"]);
      const saved = await channel.save([group(name), dm("bob")]);
      assert.deepEqual([saved.joinedGroups, saved.warnings], [[name], []]);
      published.length = 0;
      const out = await channel.send(group(name), "### 标题\n\n正文");
      assert.deepEqual([out.deduplicated, out.conversationId, out.joinedGroup, out.createdConversation], [false, g, undefined, undefined]);
      const message = await db.message.findUniqueOrThrow({ where: { id: out.messageId } });
      assert.deepEqual([message.senderId, message.conversationId, message.text], [channel.bot(), g, "### 标题\n\n正文"]);
      assert.deepEqual((await channel.logs()).map((l) => [l.conversationId, l.messageId]), [[g, out.messageId]]);
      assert.ok(published.some((body) => body.includes(out.messageId)), "在线成员收到新消息事件");
    });

    it("私聊第一次发送时创建会话，之后沿用；被隐藏的私聊恢复显示", async () => {
      await channel.save([dm("bob")]);
      const first = await channel.send(dm("bob"), "第一条");
      assert.equal(first.createdConversation, true);
      await db.conversationMember.update({ where: memberKey(first.conversationId, ids.bob), data: { hidden: true } });
      const second = await channel.send(dm("bob"), "第二条");
      assert.deepEqual([second.conversationId, second.createdConversation], [first.conversationId, undefined]);
      assert.equal((await db.conversationMember.findUniqueOrThrow({ where: memberKey(first.conversationId, ids.bob) })).hidden, false);
    });

    it("机器人被移出群后，下一次发送以授权人的身份重新拉进群", async () => {
      const name = `群 B ${channel.label}`;
      const g = await newGroup(name, "ops", ["bob"]);
      await channel.save([group(name)]);
      await db.conversationMember.delete({ where: memberKey(g, channel.bot()) });
      const out = await channel.send(group(name), "重新入群");
      assert.equal(out.joinedGroup, true);
      assert.equal(await isMember(g, channel.bot()), true);
    });

    it("同一目标同一 dedupKey 只发一条；换目标、满 24 小时后可以再发", async () => {
      await channel.save([dm("bob"), dm("carol")]);
      const t0 = new Date();
      const first = await channel.send(dm("bob"), "日报", { dedupKey: "daily", now: t0 });
      const count = await botMessages(channel);
      const again = await channel.send(dm("bob"), "日报（重试）", { dedupKey: "daily", now: new Date(t0.getTime() + 24 * HOUR - 1) });
      assert.deepEqual([again.deduplicated, again.messageId, again.conversationId], [true, first.messageId, first.conversationId]);
      assert.equal(await botMessages(channel), count);
      assert.equal((await channel.send(dm("carol"), "日报", { dedupKey: "daily", now: t0 })).deduplicated, false);
      const nextDay = await channel.send(dm("bob"), "日报", { dedupKey: "daily", now: new Date(t0.getTime() + 24 * HOUR) });
      assert.equal(nextDay.deduplicated, false);
      assert.notEqual(nextDay.messageId, first.messageId);
    });

    it("同一 dedupKey 并发发送：只写一条消息，其余返回这一条", async () => {
      await channel.save([dm("bob")]);
      const count = await botMessages(channel);
      const all = await Promise.all([1, 2, 3].map((n) => channel.send(dm("bob"), `并发 ${n}`, { dedupKey: "race" })));
      assert.equal(await botMessages(channel), count + 1);
      assert.equal(new Set(all.map((r) => r.messageId)).size, 1);
      assert.deepEqual(all.map((r) => r.deduplicated).sort(), [false, true, true]);
    });

    it("每分钟、每小时限流按滑动窗口计算；被限流时重复的 dedupKey 仍返回已发送的那条", async () => {
      await channel.save([dm("bob"), dm("carol")], { ratePerMinute: 2, ratePerHour: 3 });
      const t0 = new Date();
      const at = (ms: number) => new Date(t0.getTime() + ms);
      const first = await channel.send(dm("bob"), "1", { dedupKey: "k1", now: t0 });
      await channel.send(dm("carol"), "2", { now: at(1000) });
      const count = await botMessages(channel);
      await assert.rejects(channel.send(dm("bob"), "3", { now: at(2000) }), (e: Error) => channel.perMinute.test(e.message));
      assert.equal((await channel.send(dm("bob"), "1", { dedupKey: "k1", now: at(2000) })).messageId, first.messageId);
      assert.equal(await botMessages(channel), count);
      await channel.send(dm("bob"), "3", { now: at(MINUTE + 1000) });
      await assert.rejects(channel.send(dm("bob"), "4", { now: at(3 * MINUTE) }), (e: Error) => channel.perHour.test(e.message));
      assert.equal((await channel.send(dm("bob"), "4", { now: at(HOUR + 1000) })).deduplicated, false);
    });
  });
}

describe("引擎内部：一次推送是一个事务", () => {
  for (const [label, storeOf] of [["内置 AI", () => agentPushStore(ids.builtinAgent)], ["Hermes", () => hermesPushStore(ids.profile)]] as const) {
    it(`${label}：最后一步失败时，拉机器人进群、新建的私聊、消息与日志一起撤销`, async () => {
      const channel = label === "Hermes" ? hermes : builtin;
      const g = await newGroup(`回滚群 ${label}`, "ops", ["bob"]);
      const count = await botMessages(channel);
      const store = { ...storeOf(), setLogMessage: () => Promise.reject(new Error("写日志失败")) };
      const push = (ref: Ref) => ({
        botUserId: channel.bot(),
        target: { ...ref, label: "目标", whitelistId: null, personal: false, adders: [ids.ops] },
        text: "x",
        source: "manual" as const,
        limits: { ratePerMinute: 20, ratePerHour: 120 },
      });
      for (const ref of [group(`回滚群 ${label}`), dm("ops2")]) await assert.rejects(sendBotPush(db, store, push(ref), new Date()), /写日志失败/);
      assert.equal(await isMember(g, channel.bot()), false);
      assert.equal(await db.conversation.count({ where: { directKey: directKeyOf(ids.ops2, channel.bot()) } }), 0);
      assert.equal(await botMessages(channel), count);
      assert.deepEqual(await channel.logs(), []);
    });
  }
});

describe("两条渠道各自的规则", () => {
  it("限流与去重分别计算：一条渠道用满额度，不影响另一条用同一个 dedupKey 发给同一个人", async () => {
    for (const channel of CHANNELS) await channel.save([dm("bob")], { ratePerMinute: 1, ratePerHour: 1 });
    const now = new Date();
    for (const channel of CHANNELS) assert.equal((await channel.send(dm("bob"), "同名", { dedupKey: "same", now })).deduplicated, false, channel.label);
    for (const channel of CHANNELS) await assert.rejects(channel.send(dm("bob"), "第二条", { now }), /过于频繁/, channel.label);
  });

  it("个人提醒按各自的私聊限流，不占助手的共享额度", async () => {
    const limits = { ratePerMinute: 1, ratePerHour: 10 };
    await builtin.save([dm("ops")], limits);
    const agent = (await loadProactiveAgent(db, ids.builtinAgent))!;
    const now = new Date();
    const remind = async (key: string) => {
      const target = await selfTarget(db, agent, await loadConfig(db, agent.id), await viewer(key));
      return deliverProactive(db, { agent, target, text: "提醒", source: "task", limits }, now);
    };
    await remind("bob");
    await remind("carol");
    await assert.rejects(remind("bob"), builtinPerMinute(1));
    await builtin.send(dm("ops"), "共享额度没有被提醒占用", { now });
    await assert.rejects(builtin.send(dm("ops"), "第二条", { now }), builtinPerMinute(1));
    assert.deepEqual((await db.aiAgentProactiveLog.findMany({ where: { agentId: agent.id }, orderBy: { source: "asc" } })).map((l) => l.source), ["manual", "reminder", "reminder"]);
  });

  it("没有人能代为拉机器人入群时拒绝，措辞按渠道区分，不写消息与日志", async () => {
    const g = await newGroup("没人能拉的群", "ops", ["bob", "carol"]);
    for (const channel of CHANNELS) await channel.save([group("没人能拉的群")]);
    for (const channel of CHANNELS) await db.conversationMember.delete({ where: memberKey(g, channel.bot()) });
    const agent = (await loadProactiveAgent(db, ids.builtinAgent))!;
    const target = { kind: "group" as const, refId: g, label: "群聊：没人能拉的群", whitelistId: null, personal: false, adders: [null] };
    await assert.rejects(deliverProactive(db, { agent, target, text: "x", source: "manual" }), { message: "助手不在目标群中，且授权人已不在群内，无法自动拉助手入群" });

    await db.conversationMember.delete({ where: memberKey(g, ids.ops) });
    await assert.rejects(hermes.send(group("没人能拉的群"), "x"), { message: "发言助手不在目标群中，且把该群加入白名单的成员已不在群内，无法自动拉助手入群" });
    assert.equal(await db.message.count({ where: { conversationId: g, senderId: { in: CHANNELS.map((c) => c.bot()) } } }), 0);
    for (const channel of CHANNELS) assert.deepEqual(await channel.logs(), [], channel.label);
  });

  it("Hermes：把群加入白名单的人退群后，由最近保存配置且仍在群里的人代为拉入", async () => {
    const g = await newGroup("换人拉的群", "ops", ["ops2"]);
    await hermes.save([group("换人拉的群")]);
    await savePushConfig(db, await viewer("ops2"), ids.profile, { enabled: true, pushAgentId: ids.hermesAgent, targets: [group("换人拉的群")] });
    for (const userId of [ids.hermesBot, ids.ops]) await db.conversationMember.delete({ where: memberKey(g, userId) });
    assert.equal((await hermes.send(group("换人拉的群"), "ops2 代拉")).joinedGroup, true);
  });

  it("Hermes：接收人之后失去使用权时拒绝新消息，但 24 小时内已发过的 dedupKey 仍按已发送返回", async () => {
    await hermes.save([dm("carol")]);
    const sent = await hermes.send(dm("carol"), "x", { dedupKey: "before" });
    const { roleId } = await db.user.findUniqueOrThrow({ where: { id: ids.carol }, select: { roleId: true } });
    const plain = await db.role.create({ data: { key: "plain", name: "plain", permissions: JSON.stringify(["oa:view"]), permVersion: 2 } });
    await db.user.update({ where: { id: ids.carol }, data: { roleId: plain.id } });
    try {
      assert.equal((await hermes.send(dm("carol"), "x", { dedupKey: "before" })).messageId, sent.messageId);
      await assert.rejects(hermes.send(dm("carol"), "x"), /^Error: 私聊：carol：接收人已无权使用发言助手$/);
    } finally {
      await db.user.update({ where: { id: ids.carol }, data: { roleId } });
    }
  });
});

function builtinPerMinute(limit: number) {
  return { message: `发送过于频繁：每分钟最多 ${limit} 条，请稍后再试` };
}
