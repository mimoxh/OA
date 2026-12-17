// 三类机器人投递矩阵（规格 P0-2）：消息入口 × 机器人类型，锁定「哪个入口会触发哪类机器人」的现状差异，以及防循环规则与出站载荷的键集合。
// 全部经真实 Server Action 发送（含 after 回调），断言外部系统收到了什么：Webhook 接收端、模型服务、OrcaCommand 队列。
import "./setup-db";
import { createBotWorld, newWebhookBot, Outside, withOrcaDisabled, type BotWorld, type FixtureBot } from "./support";
import {
  addBotMember,
  addGroupMembersAs,
  conversationsOf,
  createGroupAs,
  messageDoc,
  mustCreateTask,
  mustSucceed,
  runActionAs,
  seedProject,
  seedProjectBinding,
  sendImMessage,
  type SeededProject,
} from "../orca/v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { openBizGroup, openDirect, sendFileMessage, shareRefToChat, shareWebLinkToChat } from "@/app/(app)/messages/actions";
import { shareTaskToChatAction } from "@/app/(app)/messages/task-actions";
import { dispatchAiReplies } from "@/lib/ai/runtime";
import { appendMessage, buildPlainTiptapDoc } from "@/lib/im/service";
import { dispatchMessageWebhooks } from "@/lib/im/webhook-outbound";
import { dispatchGroupBranchMessage } from "@/lib/orca/group-branch-dispatch";
import { dispatchNativeGroupMessage } from "@/lib/orca/native-group-messaging";
import { dispatchProjectGroupOrcaMentions } from "@/lib/orca/session-chat";

let outside: Outside;
let world: BotWorld;
let project: SeededProject;
let taskId: string;
/** owner 与两类机器人的单聊 */
let webhookDm: string;
let aiDm: string;
/** 开启项目群对话（allowProjectIm）的项目群，Orca Bot 是项目成员 */
let projectGroup: string;
/** 普通群：owner、other + 三类机器人，外加一只「接收全部消息」的 Webhook */
let mixedGroup: string;
/** Orca 原生群组「开发组」对应的 OA 群 */
let nativeGroup: string;
let listenAll: FixtureBot;

type Delivered = { webhook: number; ai: number; orca: string[] };

/** 执行 fn，返回其间三类机器人各自收到的投递；orca 给出每条指令的载荷 mode */
async function delivered(fn: () => Promise<unknown>): Promise<Delivered> {
  const hooks = outside.hooks.length;
  const chats = outside.chats.length;
  const known = (await db.orcaCommand.findMany({ select: { id: true } })).map((c) => c.id);
  await fn();
  const commands = await db.orcaCommand.findMany({ where: { id: { notIn: known } }, orderBy: { createdAt: "asc" } });
  return {
    webhook: outside.hooks.length - hooks,
    ai: outside.chats.length - chats,
    orca: commands.map((c) => String((JSON.parse(c.payloadJson) as { mode?: string }).mode)),
  };
}

const NOTHING: Delivered = { webhook: 0, ai: 0, orca: [] };
const mention = (bot: FixtureBot) => ({ id: bot.userId, label: bot.name });
const send = async (conversationId: string, text: string, mentions: { id: string; label: string }[] = [], sender = world.cast.owner) =>
  mustSucceed(await sendImMessage(sender, conversationId, messageDoc(text, mentions)), "发消息");

before(async () => {
  outside = await Outside.start();
  process.env.REALTIME_INTERNAL_URL = outside.url;
  world = await createBotWorld(outside, { botGroupChats: true });
  const { cast, bots, node } = world;
  const { owner, other } = cast;
  listenAll = await newWebhookBot(owner, "接收全部消息的钩子", `${outside.url}/hook/all`, "all");

  webhookDm = mustSucceed(await runActionAs(owner, () => openDirect(bots.webhook.userId)), "Webhook 单聊").conversationId;
  aiDm = mustSucceed(await runActionAs(owner, () => openDirect(bots.aiPrivate.userId)), "AI 单聊").conversationId;

  project = await seedProject(owner, [{ user: other, role: "member" }]);
  await seedProjectBinding(project, node);
  mustSucceed(await addBotMember(owner, project.id, bots.orca.extensionId), "把 Bot 拉进项目");
  await db.projectOrcaBot.updateMany({ where: { projectId: project.id, botId: bots.orca.extensionId }, data: { allowProjectIm: true } });
  projectGroup = mustSucceed(await runActionAs(owner, () => openBizGroup({ bizType: "project", bizId: project.id })), "项目群").conversationId;
  taskId = (await mustCreateTask(owner, project.id, { title: "分享用的任务" })).id;

  mixedGroup = mustSucceed(await createGroupAs(owner, "三类机器人同群", [other]), "建群").conversationId;
  mustSucceed(await addGroupMembersAs(owner, mixedGroup, [bots.webhook.userId, bots.aiPrivate.userId, bots.orca.userId]), "拉机器人进群");

  const list = await conversationsOf(owner);
  const native = list.body.conversations.find((c) => c.type === "GROUP" && c.name === "开发组");
  assert.ok(native, "所有者应有 Orca 原生群组对应的 OA 群");
  nativeGroup = native.id;
});

after(async () => {
  await db.$disconnect();
  await outside.close();
});

describe("P0-2 入口 × 类型：哪个消息入口会触发哪类机器人", () => {
  /** 每个入口向同一会话发一条；Orca 列在项目群里发，文字里带 @Bot 名，只要触发器跑了就会命中 */
  type Entry = { name: string; run: (conversationId: string) => Promise<unknown>; expected: { webhook: boolean; ai: boolean; orca: boolean } };
  const owner = () => world.cast.owner;
  const note = () => `@${world.bots.orca.name} 请看一下`;
  const ENTRIES: Entry[] = [
    {
      name: "sendMessage（文本）",
      run: (conversationId) => send(conversationId, note()),
      expected: { webhook: true, ai: true, orca: true },
    },
    {
      name: "sendFileMessage（文件）",
      run: async (conversationId) => {
        const file = await db.attachment.create({
          data: { key: `bots-${conversationId}`, filename: "说明.pdf", mimeType: "application/pdf", size: 10, uploaderId: owner().id, conversationId },
        });
        mustSucceed(await runActionAs(owner(), () => sendFileMessage({ conversationId, attachmentId: file.id, clientMsgId: `file-${file.id}` })), "发文件");
      },
      expected: { webhook: true, ai: false, orca: false },
    },
    {
      name: "shareRefToChat（分享业务对象）",
      run: async (conversationId) =>
        mustSucceed(await runActionAs(owner(), () => shareRefToChat({ conversationId, refType: "project", refId: project.id, note: note() })), "分享项目"),
      expected: { webhook: true, ai: false, orca: false },
    },
    {
      name: "shareWebLinkToChat（分享网页）",
      run: async (conversationId) =>
        mustSucceed(await runActionAs(owner(), () => shareWebLinkToChat({ conversationId, url: "https://example.com/a", title: "网页", note: note() })), "分享网页"),
      expected: { webhook: true, ai: true, orca: false },
    },
    {
      name: "shareTaskToChatAction（分享任务，含附言）",
      run: async (conversationId) => mustSucceed(await runActionAs(owner(), () => shareTaskToChatAction({ conversationId, taskId, note: note() })), "分享任务"),
      expected: { webhook: false, ai: false, orca: false },
    },
  ];
  for (const entry of ENTRIES) {
    it(`${entry.name}：${(["webhook", "ai", "orca"] as const).map((k) => `${k} ${entry.expected[k] ? "触发" : "不触发"}`).join("，")}`, async () => {
      assert.deepEqual(await delivered(() => entry.run(webhookDm)), { ...NOTHING, webhook: entry.expected.webhook ? 1 : 0 }, "Webhook 单聊");
      assert.deepEqual(await delivered(() => entry.run(aiDm)), { ...NOTHING, ai: entry.expected.ai ? 1 : 0 }, "AI 单聊");
      assert.deepEqual(await delivered(() => entry.run(projectGroup)), { ...NOTHING, orca: entry.expected.orca ? ["im_thread"] : [] }, "项目群 @Orca Bot");
    });
  }
});

describe("P0-2 群聊触发规则", () => {
  it("普通消息谁都不触发；@ 谁只触发谁", async () => {
    const { bots } = world;
    assert.deepEqual(await delivered(() => send(mixedGroup, "大家早上好")), NOTHING);
    assert.deepEqual(await delivered(() => send(mixedGroup, "看一下", [mention(bots.webhook)])), { ...NOTHING, webhook: 1 });
    assert.deepEqual(await delivered(() => send(mixedGroup, "看一下", [mention(bots.aiPrivate)])), { ...NOTHING, ai: 1 });
  });

  it("@所有人只触发 Webhook", async () => {
    const all = { id: "all", label: "所有人" };
    assert.deepEqual(await delivered(() => send(mixedGroup, "请注意", [all])), { ...NOTHING, webhook: 1 });
    assert.deepEqual(await delivered(() => send(projectGroup, "请注意", [all])), NOTHING, "项目群里的 Orca Bot 不响应 @所有人");
  });

  it("群里的其他成员：能触发别人的 Webhook（D4），不能触发看不到的私有 AI", async () => {
    const { bots, cast } = world;
    assert.deepEqual(await delivered(() => send(mixedGroup, "看一下", [mention(bots.webhook)], cast.other)), { ...NOTHING, webhook: 1 });
    assert.deepEqual(await delivered(() => send(mixedGroup, "看一下", [mention(bots.aiPrivate)], cast.other)), NOTHING);
  });

  it("共享 AI 在群里对看得到它的成员都响应", async () => {
    const { bots, cast } = world;
    mustSucceed(await addGroupMembersAs(cast.owner, mixedGroup, [bots.aiShared.userId]), "拉共享 AI 进群");
    assert.deepEqual(await delivered(() => send(mixedGroup, "看一下", [mention(bots.aiShared)], cast.other)), { ...NOTHING, ai: 1 });
  });
});

describe("P0-2 Orca 的三条投递链互斥", () => {
  it("普通群 @ 私有 Bot：只走私密支线，Webhook（含接收全部消息的）与 AI 都收不到", async () => {
    const { bots, cast } = world;
    mustSucceed(await addGroupMembersAs(cast.owner, mixedGroup, [listenAll.userId]), "拉接收全部消息的 Webhook 进群");
    assert.deepEqual(await delivered(() => send(mixedGroup, "大家早上好")), { ...NOTHING, webhook: 1 }, "对照：公开消息会投给接收全部消息的 Webhook");
    assert.deepEqual(await delivered(() => send(mixedGroup, "私下看一下", [mention(bots.orca)])), { ...NOTHING, orca: ["im_branch"] });
    assert.deepEqual(await delivered(() => send(mixedGroup, "私下看一下", [mention(bots.orca), mention(bots.webhook), mention(bots.aiPrivate)])), { ...NOTHING, orca: ["im_branch"] });
  });

  it("Orca 原生群组 @ 成员 Bot：只走原生群投递；不支持附件与分享", async () => {
    const { bots, cast } = world;
    assert.deepEqual(await delivered(() => send(nativeGroup, "汇报进度", [mention(bots.orca)])), { ...NOTHING, orca: ["orca_group"] });
    const shared = await runActionAs(cast.owner, () => shareRefToChat({ conversationId: nativeGroup, refType: "project", refId: project.id }));
    assert.equal(shared.ok ? null : shared.error, "不能分享到 Orca 原生群组");
  });

  it("项目群话题：同一话题里的后续回复不 @ 也继续投递", async () => {
    const { bots, cast } = world;
    const root = await send(projectGroup, "开个话题", [mention(bots.orca)]);
    const reply = await delivered(async () =>
      mustSucceed(
        await runActionAs(cast.owner, async () => {
          const { sendMessage } = await import("@/app/(app)/messages/actions");
          return sendMessage({ conversationId: projectGroup, clientMsgId: "bots-thread-reply", content: messageDoc("继续说"), threadRootId: root.id });
        }),
        "话题回复",
      ),
    );
    assert.deepEqual(reply, { ...NOTHING, orca: ["im_thread"] });
  });

  it("插件关闭：项目群照常发消息，不产生任何 Orca 指令；显式 @ 虚拟用户按成员不存在拒绝", async () => {
    const { bots, cast } = world;
    await withOrcaDisabled(async () => {
      assert.deepEqual(await delivered(() => send(projectGroup, `@${bots.orca.name} 看一下`)), NOTHING);
      const res = await sendImMessage(cast.owner, projectGroup, messageDoc("看一下", [mention(bots.orca)]));
      assert.equal(res.ok ? null : res.error, "@ 的成员不存在或你无权使用");
    });
  });
});

describe("P0-2 防循环：机器人发言、系统消息、已撤回消息不触发任何机器人", () => {
  /** 直接把落库的消息交给全部触发器（绕过入口），锁定触发器自身的兜底 */
  async function dispatchAll(messageId: string): Promise<Delivered> {
    return delivered(async () => {
      await dispatchMessageWebhooks(messageId);
      await dispatchAiReplies(messageId);
      await dispatchProjectGroupOrcaMentions(db, messageId);
      await dispatchNativeGroupMessage(db, messageId);
      await dispatchGroupBranchMessage(db, messageId);
    });
  }
  const everyone = () => Object.values(world.bots).map((b) => b.userId);
  const write = async (conversationId: string, input: { senderId: string | null; type?: "TEXT" | "SYSTEM" }) => {
    const text = `@${world.bots.orca.name} 你好`;
    const { message } = await db.$transaction((tx) =>
      appendMessage(tx, { conversationId, senderId: input.senderId, type: input.type ?? "TEXT", content: buildPlainTiptapDoc(text), text, mentions: everyone() }),
    );
    return message.id;
  };

  it("对照：同样内容由真人发出时会触发", async () => {
    const id = await write(mixedGroup, { senderId: world.cast.owner.id });
    const got = await dispatchAll(id);
    assert.ok(got.webhook >= 1 && got.ai >= 1, JSON.stringify(got));
    assert.deepEqual((await dispatchAll(await write(projectGroup, { senderId: world.cast.owner.id }))).orca, ["im_thread"]);
  });

  for (const kind of ["webhook", "aiPrivate", "orca"] as const) {
    it(`${kind} 机器人发言`, async () => {
      for (const conversationId of [mixedGroup, projectGroup, nativeGroup]) {
        assert.deepEqual(await dispatchAll(await write(conversationId, { senderId: world.bots[kind].userId })), NOTHING);
      }
    });
  }

  it("系统消息与已撤回消息", async () => {
    for (const conversationId of [mixedGroup, projectGroup, nativeGroup]) {
      assert.deepEqual(await dispatchAll(await write(conversationId, { senderId: null, type: "SYSTEM" })), NOTHING);
      const id = await write(conversationId, { senderId: world.cast.owner.id });
      await db.message.update({ where: { id }, data: { recalledAt: new Date() } });
      assert.deepEqual(await dispatchAll(id), NOTHING);
    }
  });
});

describe("P0-2 Webhook 对外契约：出站载荷与请求头的键集合", () => {
  it("im.message.created", async () => {
    await send(webhookDm, "契约快照");
    const hit = outside.hooks.at(-1)!;
    const keysOf = (v: unknown) => Object.keys(v as object).sort();
    assert.equal(hit.body.event, "im.message.created");
    assert.deepEqual(keysOf(hit.body), ["connector", "conversation", "deliveryId", "event", "message", "metadata", "reply", "sender", "timestamp"]);
    assert.deepEqual(keysOf(hit.body.connector), ["botName", "botUserId", "id"]);
    assert.deepEqual(keysOf(hit.body.conversation), ["bizId", "bizType", "id", "name", "type"]);
    assert.deepEqual(keysOf(hit.body.message), ["createdAt", "id", "links", "mentions", "replyToId", "seq", "text", "threadRootId", "type"]);
    assert.deepEqual(keysOf(hit.body.sender), ["email", "id", "name", "title"]);
    assert.deepEqual(keysOf(hit.body.reply), ["conversationId", "endpoint", "replyToId", "threadRootId", "typingEndpoint"]);
    assert.deepEqual(keysOf(hit.body.metadata), ["agent", "effort", "model"]);
    const { extensionId } = world.bots.webhook;
    assert.equal((hit.body.reply as { endpoint: string }).endpoint, `http://127.0.0.1:3000/api/im/webhooks/${extensionId}/reply`);
    assert.equal((hit.body.reply as { typingEndpoint: string }).typingEndpoint, `http://127.0.0.1:3000/api/im/webhooks/${extensionId}/typing`);
    assert.deepEqual(Object.keys(hit.headers).filter((h) => h.startsWith("x-oa-")).sort(), ["x-oa-delivery-id", "x-oa-timestamp", "x-oa-webhook-id"]);
    assert.equal(hit.headers["user-agent"], "OA-Webhook/1.0");
  });
});
