// 统一访问入口 src/lib/bots（规格 4.2–4.4）：类型 / 运行时判定、能力映射、view 能力与读取面条件一致、插件关闭时对 Orca 表零查询。
import "./setup-db";
import { BOT_KEYS, BOT_LABEL, createBotWorld, Outside, ROLE_LABEL, ROLES, sees, withOrcaDisabled, type BotKey, type BotWorld, type FixtureBot, type Role } from "./support";
import { orcaTablesTouchedBy } from "./query-log";
import { actorOf } from "../orca/v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { deleteAgent } from "@/lib/ai/admin";
import { assertBotUsable, botCapabilities, loadBotRefs, viewableBotUserWhere } from "@/lib/bots/access";
import { BOT_FEATURES, BOT_KINDS, botRuntimeOf, orcaBotIdFromVirtualEmail, orcaBotVirtualEmail, type BotCapability, type BotKind } from "@/lib/bots/bots-shared";

let outside: Outside;
let world: BotWorld;
let allIds: string[];

before(async () => {
  outside = await Outside.start();
  process.env.REALTIME_INTERNAL_URL = outside.url;
  world = await createBotWorld(outside);
  allIds = Object.values(world.bots).map((b) => b.userId);
});

after(async () => {
  await db.$disconnect();
  await outside.close();
});

const capsOf = async (role: Role) => {
  const map = await botCapabilities(db, await actorOf(world.cast[role]), allIds);
  return Object.fromEntries(BOT_KEYS.filter((k) => map.has(world.bots[k].userId)).map((k) => [k, [...map.get(world.bots[k].userId)!]]));
};
const viewableIds = async (role: Role, kinds?: readonly BotKind[]) => {
  const rows = await db.user.findMany({ where: { id: { in: allIds }, AND: [await viewableBotUserWhere(db, await actorOf(world.cast[role]), { kinds })] }, select: { id: true } });
  return rows.map((r) => r.id).sort();
};
const idsOf = (bots: FixtureBot[]) => bots.map((b) => b.userId).sort();
const errorOf = (p: Promise<void>) => p.then(() => null, (e: Error) => e.message);

describe("类型与运行时", () => {
  it("botRuntimeOf：由扩展得出；没有扩展的影子账号是已删除，不是 Webhook", () => {
    const none = { isBot: true, webhookConnector: null, aiAgent: null };
    assert.equal(botRuntimeOf({ ...none, isBot: false }), null);
    assert.equal(botRuntimeOf({ ...none, webhookConnector: {} }), "webhook");
    assert.equal(botRuntimeOf({ ...none, aiAgent: { provider: { kind: "OPENAI_COMPATIBLE" } } }), "builtin");
    assert.equal(botRuntimeOf({ ...none, aiAgent: { provider: { kind: "HERMES" } } }), "hermes");
    assert.equal(botRuntimeOf({ ...none, orcaVirtualBot: {} }), "orca");
    assert.equal(botRuntimeOf(none), "deleted");
  });

  it("特性矩阵：只有 Orca 受插件开关控制、能当负责人与项目成员；进普通群的可见方式二选一", () => {
    const kindsWith = (f: (typeof BOT_FEATURES)[BotKind][number]) => BOT_KINDS.filter((k) => BOT_FEATURES[k].includes(f));
    for (const f of ["plugin_gated", "task_assignee", "project_member", "group_private_branch", "native_group", "project_im_thread"] as const) assert.deepEqual(kindsWith(f), ["orca"], f);
    for (const f of ["streaming", "tools"] as const) assert.deepEqual(kindsWith(f), ["ai"], f);
    for (const f of ["dm", "proactive", "run_options"] as const) assert.deepEqual(kindsWith(f), BOT_KINDS, f);
    assert.deepEqual(kindsWith("group"), ["webhook", "ai"]);
  });

  it("Orca 虚拟用户邮箱与 Bot id 互转；其他邮箱不误认", () => {
    assert.equal(orcaBotIdFromVirtualEmail(orcaBotVirtualEmail("abc")), "abc");
    for (const email of ["orca-bot-@orca.bot.invalid", "abc@orca.bot.invalid", "orca-bot-abc@example.com", null]) assert.equal(orcaBotIdFromVirtualEmail(email), null);
  });

  it("loadBotRefs：类型、运行时与所有者；真人不在结果里", async () => {
    const { bots, cast } = world;
    const refs = await loadBotRefs(db, [...allIds, cast.owner.id]);
    const expected: Record<BotKey, [string, string, Role]> = {
      webhook: ["webhook", "webhook", "owner"],
      aiPrivate: ["ai", "builtin", "owner"],
      hermesPrivate: ["ai", "hermes", "owner"],
      aiShared: ["ai", "builtin", "aiAdmin"],
      aiRoles: ["ai", "builtin", "aiAdmin"],
      orca: ["orca", "orca", "owner"],
    };
    assert.equal(refs.size, BOT_KEYS.length);
    for (const key of BOT_KEYS) {
      const [kind, runtime, owner] = expected[key];
      assert.deepEqual(refs.get(bots[key].userId), { userId: bots[key].userId, kind, runtime, ownerUserId: cast[owner].id }, BOT_LABEL[key]);
    }
  });
});

describe("能力映射（规格 4.3）", () => {
  const USE: BotCapability[] = ["view", "use"];
  const MANAGE: BotCapability[] = ["view", "use", "manage"];
  const EXPECTED: Record<Role, Partial<Record<BotKey, BotCapability[]>>> = {
    owner: { webhook: MANAGE, aiPrivate: MANAGE, hermesPrivate: MANAGE, aiShared: USE, orca: [...MANAGE, "grant"] },
    other: { aiShared: USE },
    // 超管对他人的私有机器人没有旁路；共享 AI 能管理是因为有 settings:ai。指定角色的 AI 能管理但不能使用
    superAdmin: { aiShared: MANAGE, aiRoles: ["manage"] },
    aiAdmin: { aiShared: MANAGE, aiRoles: MANAGE },
    useGrantee: { aiShared: USE, aiRoles: USE, orca: USE },
    manageGrantee: { aiShared: USE, orca: MANAGE },
    revokedGrantee: { aiShared: USE },
  };
  for (const role of ROLES) {
    it(ROLE_LABEL[role], async () => {
      assert.deepEqual(await capsOf(role), EXPECTED[role]);
    });
    it(`${ROLE_LABEL[role]}：有 view 能力的，恰好是读取面条件查出来的`, async () => {
      const caps = await capsOf(role);
      const viewable = BOT_KEYS.filter((k) => caps[k]?.includes("view"));
      assert.deepEqual(viewable, BOT_KEYS.filter((k) => sees(role, k)));
      assert.deepEqual(await viewableIds(role), idsOf(viewable.map((k) => world.bots[k])));
      for (const kind of BOT_KINDS) {
        const refs = await loadBotRefs(db, allIds);
        assert.deepEqual(await viewableIds(role, [kind]), idsOf(viewable.map((k) => world.bots[k]).filter((b) => refs.get(b.userId)!.kind === kind)));
      }
    });
  }

  it("停用共享 AI：使用者失去全部能力，管理员只剩管理", async () => {
    const { aiShared } = world.bots;
    await db.aiAgent.update({ where: { id: aiShared.extensionId }, data: { enabled: false } });
    try {
      assert.equal((await capsOf("other")).aiShared, undefined);
      assert.deepEqual((await capsOf("aiAdmin")).aiShared, ["manage"]);
      assert.equal(await errorOf(assertBotUsable(db, world.cast.other.id, [aiShared.userId])), "AI Agent 已停用");
      assert.equal(await errorOf(assertBotUsable(db, world.cast.other.id, [aiShared.userId], { requireEnabled: false })), null);
    } finally {
      await db.aiAgent.update({ where: { id: aiShared.extensionId }, data: { enabled: true } });
    }
  });
});

describe("插件关闭", () => {
  it("Orca Bot 没有身份、没有能力、查不到、不能使用，且不访问任何 Orca 表", async () => {
    const { bots, cast } = world;
    const owner = await actorOf(cast.owner);
    await withOrcaDisabled(async () => {
      const touched = await orcaTablesTouchedBy(async () => {
        assert.equal((await loadBotRefs(db, allIds)).has(bots.orca.userId), false);
        assert.equal((await botCapabilities(db, owner, allIds)).has(bots.orca.userId), false);
        assert.equal(await db.user.count({ where: { id: bots.orca.userId, AND: [await viewableBotUserWhere(db, owner)] } }), 0);
        assert.equal(await db.user.count({ where: { id: bots.orca.userId, AND: [await viewableBotUserWhere(db, owner, { kinds: ["orca"] })] } }), 0, "没有任何类型可看时查不到，而不是查到全部");
        assert.equal(await errorOf(assertBotUsable(db, owner.id, [bots.orca.userId])), "用户不存在或已停用");
        assert.equal(await errorOf(assertBotUsable(db, owner.id, [bots.orca.userId], { context: "group", notFoundMessage: "有成员不存在或已停用" })), "有成员不存在或已停用");
        assert.equal(await errorOf(assertBotUsable(db, owner.id, [bots.webhook.userId, bots.aiPrivate.userId])), null);
      });
      assert.deepEqual(touched, []);
    });
  });

  it("对照：插件开启时同样的调用会访问 Orca 表（证明上面的零查询断言有效）", async () => {
    const owner = await actorOf(world.cast.owner);
    assert.notDeepEqual(await orcaTablesTouchedBy(() => loadBotRefs(db, allIds)), []);
    assert.notDeepEqual(await orcaTablesTouchedBy(() => assertBotUsable(db, owner.id, [world.bots.orca.userId])), []);
    assert.notDeepEqual(await orcaTablesTouchedBy(async () => db.user.count({ where: await viewableBotUserWhere(db, owner) })), []);
  });

  it("只看 Webhook 与 AI 的读取面不受开关影响，开启时也不访问 Orca 表", async () => {
    const owner = await actorOf(world.cast.owner);
    assert.deepEqual(await orcaTablesTouchedBy(async () => db.user.count({ where: await viewableBotUserWhere(db, owner, { kinds: ["webhook", "ai"] }) })), []);
  });
});

describe("已删除的机器人", () => {
  it("没有身份、没有能力、不能使用；创建者与其他人得到同样的拒绝", async () => {
    const { bots, cast } = world;
    await deleteAgent(db, await actorOf(cast.owner), bots.aiPrivate.extensionId);
    await db.orcaBot.delete({ where: { id: bots.orca.extensionId } });
    const gone = [bots.aiPrivate.userId, bots.orca.userId];
    assert.equal((await loadBotRefs(db, gone)).size, 0);
    assert.equal((await botCapabilities(db, await actorOf(cast.owner), gone)).size, 0);
    for (const role of ["owner", "other"] as const) {
      assert.equal(await errorOf(assertBotUsable(db, cast[role].id, [bots.aiPrivate.userId])), "只能使用自己创建的 Webhook 机器人");
      assert.equal(await errorOf(assertBotUsable(db, cast[role].id, [bots.orca.userId])), "用户不存在或已停用");
    }
  });
});
