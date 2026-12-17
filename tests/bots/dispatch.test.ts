// 统一投递入口 src/lib/bots/dispatch（规格 6.1，P2-1）：入口 × 类型声明、公共守卫、失败隔离、并行、插件关闭时零 Orca 查询。
// 真实 Server Action 走到这里的整条链路由 dispatch-matrix.test.ts 覆盖；本文件直接调用 dispatchBotMessage，用 $extends 让指定的表查询出错或等待。
import "./setup-db";
import { createBotWorld, deliveredDuring, NOTHING, Outside, withOrcaDisabled, type BotWorld, type Delivered } from "./support";
import { orcaTablesIn, queriesDuring } from "./query-log";
import { addBotMember, addGroupMembersAs, createGroupAs, messageDoc, mustSucceed, runActionAs, seedProject, seedProjectBinding } from "../orca/v5-harness";
import { waitUntil } from "../wait";
import assert from "node:assert/strict";
import { after, before, describe, it, mock } from "node:test";
import { db, type DbClient } from "@/lib/db";
import { openBizGroup, sendMessage } from "@/app/(app)/messages/actions";
import { dispatchBotMessage, type BotMessageOrigin } from "@/lib/bots/dispatch";
import { appendMessage, buildPlainTiptapDoc } from "@/lib/im/service";

let outside: Outside;
let world: BotWorld;
/** 三类机器人都在的项目群：一条消息能同时触发三类 */
let group: string;

const EVERYONE: Delivered = { webhook: 1, ai: 1, orca: ["im_thread"] };
const SECRET = "绝密正文";
const delivered = (fn: () => Promise<unknown>) => deliveredDuring(outside, fn);

/** 直接落库一条会同时触发三类机器人的消息（不经入口，因此不会自动投递） */
async function write(input: { senderId?: string | null; type?: "TEXT" | "SYSTEM"; mentions?: string[] } = {}): Promise<string> {
  const { bots, cast } = world;
  const text = `@${bots.orca.name} ${SECRET}`;
  const { message } = await db.$transaction((tx) =>
    appendMessage(tx, {
      conversationId: group,
      senderId: input.senderId === undefined ? cast.owner.id : input.senderId,
      type: input.type ?? "TEXT",
      content: buildPlainTiptapDoc(text),
      text,
      mentions: input.mentions ?? [bots.webhook.userId, bots.aiPrivate.userId],
    }),
  );
  return message.id;
}

/** 收集 fn 期间的 console.error，每次调用合成一行 */
async function errorsDuring(fn: () => Promise<unknown>): Promise<string[]> {
  const spy = mock.method(console, "error", () => {});
  try {
    await fn();
    return spy.mock.calls.map((c) => c.arguments.map(String).join(" "));
  } finally {
    spy.mock.restore();
  }
}

/** 与 Prisma 的参数校验错误同形：正文出现在中间，原因在最后一行 */
const prismaLikeError = () => new Error(`Invalid invocation:\n\n{\n  text: "${SECRET}"\n}\n\nArgument \`x\` is missing.`);
const asClient = (client: unknown) => client as DbClient;

before(async () => {
  outside = await Outside.start();
  process.env.REALTIME_INTERNAL_URL = outside.url;
  world = await createBotWorld(outside, { botGroupChats: true });
  const { cast, bots, node } = world;
  const project = await seedProject(cast.owner, [{ user: cast.other, role: "member" }]);
  await seedProjectBinding(project, node);
  mustSucceed(await addBotMember(cast.owner, project.id, bots.orca.extensionId), "把 Bot 拉进项目");
  await db.projectOrcaBot.updateMany({ where: { projectId: project.id, botId: bots.orca.extensionId }, data: { allowProjectIm: true } });
  group = mustSucceed(await runActionAs(cast.owner, () => openBizGroup({ bizType: "project", bizId: project.id })), "项目群").conversationId;
  mustSucceed(await addGroupMembersAs(cast.owner, group, [bots.webhook.userId, bots.aiPrivate.userId]), "拉机器人进群");
});

after(async () => {
  await db.$disconnect();
  await outside.close();
});

describe("入口 × 类型", () => {
  const EXPECTED: Record<BotMessageOrigin, Delivered> = {
    text: EVERYONE,
    file: { ...NOTHING, webhook: 1 },
    share_ref: { ...NOTHING, webhook: 1 },
    share_link: { ...NOTHING, webhook: 1, ai: 1 },
  };
  for (const [origin, expected] of Object.entries(EXPECTED) as [BotMessageOrigin, Delivered][]) {
    it(origin, async () => {
      const id = await write();
      assert.deepEqual(await delivered(() => dispatchBotMessage(id, origin)), expected);
    });
  }

  it("经 sendMessage：一条消息给三类机器人各投递一次；同一条消息重复提交不再投递", async () => {
    const { bots, cast } = world;
    const content = messageDoc(`@${bots.orca.name} 看一下`, [bots.webhook, bots.aiPrivate].map((b) => ({ id: b.userId, label: b.name })));
    const submit = () => runActionAs(cast.owner, () => sendMessage({ conversationId: group, clientMsgId: "bots-dispatch-once", content }));
    assert.deepEqual(await delivered(async () => mustSucceed(await submit(), "发消息")), EVERYONE);
    assert.deepEqual(await delivered(async () => mustSucceed(await submit(), "重复提交")), NOTHING);
  });
});

describe("公共守卫：对任何机器人都不触发", () => {
  const silent = async (id: string) => {
    const errors = await errorsDuring(async () => assert.deepEqual(await delivered(() => dispatchBotMessage(id, "text")), NOTHING));
    assert.deepEqual(errors, []);
  };

  it("机器人发言、系统消息、已撤回、消息不存在", async () => {
    for (const bot of [world.bots.webhook, world.bots.aiPrivate, world.bots.orca]) await silent(await write({ senderId: bot.userId }));
    await silent(await write({ senderId: null, type: "SYSTEM" }));
    const recalled = await write();
    await db.message.update({ where: { id: recalled }, data: { recalledAt: new Date() } });
    await silent(recalled);
    await silent("no-such-message");
  });

  it("发送者在投递前被停用", async () => {
    const { owner } = world.cast;
    const id = await write();
    await db.user.update({ where: { id: owner.id }, data: { active: false } });
    try {
      await silent(id);
    } finally {
      await db.user.update({ where: { id: owner.id }, data: { active: true } });
    }
  });
});

describe("失败隔离", () => {
  const fail = async (): Promise<never> => {
    throw prismaLikeError();
  };
  const CASES: { kind: string; client: () => DbClient; expected: Delivered }[] = [
    { kind: "webhook", client: () => asClient(db.$extends({ query: { webhookConnector: { findMany: fail } } })), expected: { ...EVERYONE, webhook: 0 } },
    { kind: "ai", client: () => asClient(db.$extends({ query: { aiAgent: { findMany: fail } } })), expected: { ...EVERYONE, ai: 0 } },
    { kind: "orca", client: () => asClient(db.$extends({ query: { projectOrcaBot: { findMany: fail } } })), expected: { ...EVERYONE, orca: [] } },
    { kind: "all", client: () => asClient(db.$extends({ query: { message: { findUnique: fail } } })), expected: NOTHING },
  ];
  for (const { kind, client, expected } of CASES) {
    it(`${kind === "all" ? "消息加载" : kind} 出错：不抛出，其余照常投递，记一条不含正文的日志`, async () => {
      const id = await write();
      const errors = await errorsDuring(async () => assert.deepEqual(await delivered(() => dispatchBotMessage(id, "text", client())), expected));
      assert.equal(errors.length, 1, errors.join("\n"));
      assert.ok(errors[0].startsWith(`[bots] dispatch failed kind=${kind} messageId=${id} Error: Argument \`x\` is missing.`), errors[0]);
      assert.equal(errors[0].includes(SECRET), false, "日志不得带消息正文");
    });
  }

  it("Orca 的一条投递链出错，不影响后面的链", async () => {
    const { bots, cast } = world;
    const plain = mustSucceed(await createGroupAs(cast.owner, "私密支线群", [cast.other]), "建群").conversationId;
    mustSucceed(await addGroupMembersAs(cast.owner, plain, [bots.orca.userId]), "拉 Bot 进群");
    const content = messageDoc("私下看一下", [{ id: bots.orca.userId, label: bots.orca.name }]);
    let id = "";
    assert.deepEqual(
      await delivered(async () => {
        id = mustSucceed(await runActionAs(cast.owner, () => sendMessage({ conversationId: plain, clientMsgId: "bots-branch", content })), "发支线消息").id;
      }),
      { ...NOTHING, orca: ["im_branch"] },
    );
    const broken = asClient(db.$extends({ query: { orcaNativeGroup: { findUnique: fail } } }));
    const errors = await errorsDuring(async () => assert.deepEqual(await delivered(() => dispatchBotMessage(id, "text", broken)), { ...NOTHING, orca: ["im_branch"] }));
    assert.equal(errors.length, 1, errors.join("\n"));
  });
});

describe("并行", () => {
  it("AI 还没回复完，Webhook 与 Orca 已经投递", async () => {
    const id = await write();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    const slowAi = asClient(
      db.$extends({
        query: {
          aiAgent: {
            async findMany({ args, query }) {
              await gate;
              return query(args);
            },
          },
        },
      }),
    );
    const got = await delivered(async () => {
      const [hooks, chats, commands] = [outside.hooks.length, outside.chats.length, await db.orcaCommand.count()];
      const running = dispatchBotMessage(id, "text", slowAi);
      try {
        await waitUntil(async () => outside.hooks.length > hooks && (await db.orcaCommand.count()) > commands, "Webhook 与 Orca 投递");
        assert.equal(outside.chats.length, chats);
      } finally {
        release();
        await running;
      }
    });
    assert.deepEqual(got, EVERYONE);
  });
});

describe("插件开关", () => {
  const switchReads = (sql: string[]) => sql.filter((q) => q.includes("`AppSetting`")).length;

  it("关闭：Webhook 与 AI 照常，Orca 不投递", async () => {
    const id = await write();
    await withOrcaDisabled(async () => assert.deepEqual(await delivered(() => dispatchBotMessage(id, "text")), { ...EVERYONE, orca: [] }));
  });

  // 只 @ Webhook：AI 回复要写消息，写消息（appendMessage）本身会按 Orca 虚拟成员过滤接收人，那是写入侧的查询，与投递无关
  it("关闭：投递不访问任何 Orca 表，每条消息只查一次开关；不触发 Orca 的入口不查", async () => {
    const id = await write({ mentions: [world.bots.webhook.userId] });
    await withOrcaDisabled(async () => {
      for (const [origin, reads] of [["text", 1], ["share_link", 0], ["file", 0]] as const) {
        const sql = await queriesDuring(() => dispatchBotMessage(id, origin));
        assert.deepEqual(orcaTablesIn(sql), [], origin);
        assert.equal(switchReads(sql), reads, origin);
      }
    });
  });

  it("开启：同样的消息会访问 Orca 表（证明上面的零查询断言有效）", async () => {
    const id = await write({ mentions: [world.bots.webhook.userId] });
    assert.notDeepEqual(orcaTablesIn(await queriesDuring(() => dispatchBotMessage(id, "text"))), []);
  });
});
