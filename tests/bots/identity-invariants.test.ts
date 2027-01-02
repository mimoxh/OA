// 三类机器人身份不变量（规格 P0-3）：影子账号 User.isBot = true，且至多挂一种扩展（Webhook / AI / Orca）；
// 删除机器人后影子账号保留（历史消息仍有名字），类型徽标的判定从扩展得出。
import "./setup-db";
import { createBotWorld, Outside, type BotWorld, type FixtureBot } from "./support";
import { actorOf, addGroupMembersAs, conversationOf, createGroupAs, mustSucceed, runActionAs, sendImMessage, messageDoc } from "../orca/v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { openDirect } from "@/app/(app)/messages/actions";
import { deleteAgent } from "@/lib/ai/admin";
import { botKindOf } from "@/lib/bots/bots-shared";
import { appendMessage, buildPlainTiptapDoc } from "@/lib/im/service";
import { deleteWebhookBot } from "@/lib/im/webhook-admin";

let outside: Outside;
let world: BotWorld;

before(async () => {
  outside = await Outside.start();
  process.env.REALTIME_INTERNAL_URL = outside.url;
  world = await createBotWorld(outside);
});

after(async () => {
  await db.$disconnect();
  await outside.close();
});

const botUserSelect = {
  id: true,
  name: true,
  email: true,
  active: true,
  isBot: true,
  webhookConnector: { select: { id: true } },
  aiAgent: { select: { id: true, provider: { select: { kind: true } } } },
  orcaVirtualBot: { select: { botId: true } },
} as const;

const load = (userId: string) => db.user.findUniqueOrThrow({ where: { id: userId }, select: botUserSelect });
const extensionsOf = (u: Awaited<ReturnType<typeof load>>) =>
  [u.webhookConnector && "webhook", u.aiAgent && "ai", u.orcaVirtualBot && "orca"].filter(Boolean);

const directWith = async (bot: FixtureBot) => mustSucceed(await runActionAs(world.cast.owner, () => openDirect(bot.userId)), "发单聊").conversationId;
const peerOf = async (conversationId: string) => {
  const res = await conversationOf(world.cast.owner, conversationId);
  assert.equal(res.status, 200, res.text);
  const { name, peerIsBot, peerBotKind } = res.body.conversation;
  return { name, peerIsBot, peerBotKind };
};

describe("P0-3 影子账号与扩展", () => {
  it("每个影子账号恰好一种扩展；真人没有任何扩展", async () => {
    const users = await db.user.findMany({ select: botUserSelect });
    assert.ok(users.filter((u) => u.isBot).length >= 6);
    for (const u of users) assert.equal(extensionsOf(u).length, u.isBot ? 1 : 0, `${u.name} 的扩展数`);
  });

  it("邮箱按类型使用固定的 .invalid 域名；Orca 邮箱里带 Bot id", async () => {
    const { bots } = world;
    assert.match((await load(bots.webhook.userId)).email, /@webhook\.bot\.invalid$/);
    for (const key of ["aiPrivate", "hermesPrivate", "aiShared", "aiRoles"] as const) assert.match((await load(bots[key].userId)).email, /@ai\.bot\.invalid$/);
    assert.equal((await load(bots.orca.userId)).email, `orca-bot-${bots.orca.extensionId}@orca.bot.invalid`);
  });

  it("类型徽标：由扩展与服务类型得出", async () => {
    const kinds = Object.fromEntries(await Promise.all(Object.values(world.bots).map(async (b) => [b.key, botKindOf(await load(b.userId))])));
    assert.deepEqual(kinds, { webhook: "webhook", aiPrivate: "ai", hermesPrivate: "hermes", aiShared: "ai", aiRoles: "ai", orca: "orca" });
    assert.equal(botKindOf({ isBot: false, webhookConnector: null, aiAgent: null }), null);
  });
});

describe("P0-3 删除机器人", () => {
  it("AI 助手：影子账号保留并停用，扩展消失；历史单聊仍显示名字", async () => {
    const bot = world.bots.aiPrivate;
    const conversationId = await directWith(bot);
    mustSucceed(await sendImMessage(world.cast.owner, conversationId, messageDoc("你好")), "发消息");
    assert.deepEqual(await peerOf(conversationId), { name: bot.name, peerIsBot: true, peerBotKind: "ai" });

    await deleteAgent(db, await actorOf(world.cast.owner), bot.extensionId);
    const user = await load(bot.userId);
    assert.deepEqual([user.active, user.isBot, user.name, extensionsOf(user)], [false, true, bot.name, []]);
    assert.equal(botKindOf(user), "deleted");
    assert.deepEqual(await peerOf(conversationId), { name: bot.name, peerIsBot: true, peerBotKind: "deleted" });
  });

  it("Webhook 机器人：同样保留影子账号", async () => {
    const bot = world.bots.webhook;
    const conversationId = await directWith(bot);
    await deleteWebhookBot(db, world.cast.owner.id, bot.extensionId);
    const user = await load(bot.userId);
    assert.deepEqual([user.active, user.isBot, user.name, extensionsOf(user)], [false, true, bot.name, []]);
    assert.deepEqual(await peerOf(conversationId), { name: bot.name, peerIsBot: true, peerBotKind: "deleted" });
  });

  it("Orca Bot：映射随 Bot 级联删除，影子账号保留，Bot id 仍能从邮箱识别", async () => {
    const bot = world.bots.orca;
    await db.orcaBot.delete({ where: { id: bot.extensionId } });
    const user = await load(bot.userId);
    assert.deepEqual([user.isBot, extensionsOf(user), botKindOf(user)], [true, [], "deleted"]);
    assert.equal(user.email, `orca-bot-${bot.extensionId}@orca.bot.invalid`);
  });

  it("Orca Bot 在群里公开说过的话：AI 助手的上下文保留正文，名字换成「Orca Bot」", async () => {
    const { cast, bots } = world;
    const group = mustSucceed(await createGroupAs(cast.owner, "上下文群", [cast.other]), "建群").conversationId;
    mustSucceed(await addGroupMembersAs(cast.owner, group, [bots.aiShared.userId]), "拉助手进群");
    const text = "构建全部通过";
    await appendMessage(db, { conversationId: group, senderId: bots.orca.userId, type: "TEXT", content: buildPlainTiptapDoc(text), text });
    await db.orcaBot.deleteMany({ where: { id: bots.orca.extensionId } });
    mustSucceed(await sendImMessage(cast.owner, group, messageDoc("总结一下", [{ id: bots.aiShared.userId, label: bots.aiShared.name }])), "@ 助手");
    const prompt = JSON.stringify(outside.chats.at(-1));
    assert.ok(prompt.includes(`Orca Bot：${text}`), prompt);
    assert.equal(prompt.includes(bots.orca.name), false, prompt);
  });
});
