// 三类机器人隐私矩阵（规格 P0-1）：身份 × 机器人 × 读取面表驱动，锁定「谁能看到 / 使用哪只机器人」。
// 读取面：通讯录页、全局搜索、/messages?to=、联系人备注、IM 选人、发单聊、拉群、建群、群成员列表、设置页 DTO；插件关闭时整张表再跑一遍。
// 可见范围只写在 support.ts 的 VISIBLE_TO；超管、settings:ai 在别人的私有机器人上都没有旁路。
import "./setup-db";
import {
  BOT_KEYS,
  BOT_LABEL,
  createBotWorld,
  Outside,
  ROLE_LABEL,
  ROLES,
  sees,
  withOrcaDisabled,
  type BotKey,
  type BotWorld,
  type Role,
} from "./support";
import { orcaTablesTouchedBy } from "./query-log";
import { actorOf, addGroupMembersAs, assertNoLeak, callRoute, conversationOf, createGroupAs, runActionAs, type V5User } from "../orca/v5-harness";
import { setSessionUser } from "../orca/v5-session";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { isValidElement, type ReactElement } from "react";
import { db } from "@/lib/db";
import ContactsPage from "@/app/(app)/contacts/page";
import { openDirect, setContactRemarkAction } from "@/app/(app)/messages/actions";
import { GET as searchRoute } from "@/app/api/search/route";
import { loadAiSettings } from "@/lib/ai/admin";
import { resolveMessagesRedirect } from "@/lib/im/messages-nav";
import { getRemark } from "@/lib/im/remarks";
import { listOwnedWebhookConnectors } from "@/lib/im/webhook-admin";
import { getMemberOptions } from "@/lib/oa/server";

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

// ───────────── 读取面 ─────────────

const markersOf = (bot: BotKey) => [world.bots[bot].userId, world.bots[bot].extensionId, world.bots[bot].name];

/** 通讯录页交给任何组件的机器人：影子账号 id → 类型徽标（直接执行真实页面组件，读它产出的元素树与全部 props，也就是会发到浏览器的数据） */
async function contactsBots(user: V5User, query: { dept?: string; q?: string } = {}): Promise<Map<string, string>> {
  setSessionUser(user.id);
  try {
    const out = new Map<string, string>();
    const walk = (value: unknown): void => {
      if (Array.isArray(value)) return value.forEach(walk);
      if (!value || typeof value !== "object") return;
      if (isValidElement(value)) return walk((value as ReactElement).props);
      const row = value as { id?: unknown; botKind?: unknown };
      if (typeof row.id === "string" && typeof row.botKind === "string") out.set(row.id, row.botKind);
      Object.values(value).forEach(walk);
    };
    walk(await ContactsPage({ params: Promise.resolve({}), searchParams: Promise.resolve(query) }));
    return out;
  } finally {
    setSessionUser(null);
  }
}

async function searchHits(user: V5User, q: string) {
  const res = await callRoute<{ results: { id: string; type: string }[] }>(user, searchRoute, { url: `/api/search?q=${encodeURIComponent(q)}` });
  assert.equal(res.status, 200, res.text);
  return res.body.results;
}

const redirectTo = async (user: V5User, userId: string) => resolveMessagesRedirect(db, await actorOf(user), { to: userId });
const remark = (user: V5User, targetId: string, text: string) => runActionAs(user, () => setContactRemarkAction({ targetId, remark: text }));
const errorOf = (res: { ok: boolean; error?: string }) => (res.ok ? null : res.error);

/** 直接传影子账号 id 时各类型的拒绝文案（不泄露机器人是否存在；单聊与拉群的 Orca 文案与「用户不存在」同形） */
const DENIED: Record<"webhook" | "ai" | "orca", { direct: string; group: string }> = {
  webhook: { direct: "只能使用自己创建的 Webhook 机器人", group: "只能使用自己创建的 Webhook 机器人" },
  ai: { direct: "只能使用自己创建或对你开放的 AI Agent", group: "只能使用自己创建或对你开放的 AI Agent" },
  orca: { direct: "用户不存在或已停用", group: "有成员不存在或已停用" },
};
const kindOf = (bot: BotKey): keyof typeof DENIED => (bot === "webhook" || bot === "orca" ? bot : "ai");
const BADGE: Record<BotKey, string> = { webhook: "webhook", aiPrivate: "ai", hermesPrivate: "hermes", aiShared: "ai", aiRoles: "ai", orca: "orca" };

/** 某身份的全部读取面；visible 给出该身份应看到的机器人 */
async function assertReadSurfaces(role: Role, visible: (bot: BotKey) => boolean): Promise<void> {
  const user = world.cast[role];
  const actor = await actorOf(user);
  const contacts = await contactsBots(user);
  const picker = await getMemberOptions({ botViewer: actor });
  for (const key of BOT_KEYS) {
    const bot = world.bots[key];
    const label = `${ROLE_LABEL[role]} × ${BOT_LABEL[key]}`;
    const shown = visible(key);
    assert.equal(contacts.get(bot.userId), shown ? BADGE[key] : undefined, `${label}：通讯录`);
    // Orca Bot 不进 IM 选人（建群候选），也不作为机器人条目出现在全局搜索里
    const listed = shown && key !== "orca";
    assert.equal(picker.find((m) => m.id === bot.userId)?.botKind, listed ? BADGE[key] : undefined, `${label}：IM 选人`);
    const hits = await searchHits(user, bot.name);
    assert.equal(hits.find((r) => r.id === bot.userId)?.type, listed ? (key === "webhook" ? "webhook_bot" : "ai_agent") : undefined, `${label}：全局搜索`);
    assert.equal((await redirectTo(user, bot.userId)) !== null, shown, `${label}：/messages?to=`);
    if (!shown) {
      assertNoLeak([...contacts.keys()], markersOf(key), `${label} 的通讯录`);
      assertNoLeak(picker, markersOf(key), `${label} 的 IM 选人`);
      assertNoLeak(hits, markersOf(key), `${label} 的全局搜索`);
    }
  }
}

describe("P0-1 读取面：通讯录 / 全局搜索 / ?to= / IM 选人", () => {
  for (const role of ROLES) {
    it(`${ROLE_LABEL[role]}：只看到 ${BOT_KEYS.filter((b) => sees(role, b)).map((b) => BOT_LABEL[b]).join("、")}`, async () => {
      await assertReadSurfaces(role, (bot) => sees(role, bot));
    });
  }

  it("通讯录分组：「机器人」只有 Webhook 与 AI，「Orca Bot」只有 Orca", async () => {
    const { webhook, aiPrivate, hermesPrivate, aiShared, orca } = world.bots;
    const ids = async (dept: string) => [...(await contactsBots(world.cast.owner, { dept })).keys()].sort();
    assert.deepEqual(await ids("bots"), [webhook, aiPrivate, hermesPrivate, aiShared].map((b) => b.userId).sort());
    const orcaGroup = await ids("orca");
    assert.ok(orcaGroup.includes(orca.userId));
    for (const b of [webhook, aiPrivate, hermesPrivate, aiShared]) assert.equal(orcaGroup.includes(b.userId), false);
  });
});

describe("P0-1 联系人备注：只能备注自己看得到的机器人", () => {
  for (const role of ROLES) {
    it(ROLE_LABEL[role], async () => {
      const user = world.cast[role];
      for (const key of BOT_KEYS) {
        const bot = world.bots[key];
        const res = await remark(user, bot.userId, `备注-${role}-${key}`);
        assert.equal(errorOf(res), sees(role, key) ? null : "联系人不存在或你无权查看", `${ROLE_LABEL[role]} × ${BOT_LABEL[key]}`);
        assert.equal(await getRemark(db, user.id, bot.userId), sees(role, key) ? `备注-${role}-${key}` : null);
        await remark(user, bot.userId, "");
      }
    });
  }
});

describe("P0-1 使用面：发单聊 / 拉进群 / 建群", () => {
  for (const role of ROLES) {
    it(ROLE_LABEL[role], async () => {
      const user = world.cast[role];
      const peer = world.cast[role === "other" ? "owner" : "other"];
      for (const key of BOT_KEYS) {
        const bot = world.bots[key];
        const label = `${ROLE_LABEL[role]} × ${BOT_LABEL[key]}`;
        const allowed = sees(role, key);
        const denied = DENIED[kindOf(key)];
        assert.equal(errorOf(await runActionAs(user, () => openDirect(bot.userId))), allowed ? null : denied.direct, `${label}：发单聊`);

        const group = await createGroupAs(user, `矩阵群 ${role} ${key}`, [peer]);
        assert.ok(group.ok, errorOf(group) ?? "");
        assert.equal(errorOf(await addGroupMembersAs(user, group.data.conversationId, [bot.userId])), allowed ? null : denied.group, `${label}：拉进群`);
        const inGroup = await db.conversationMember.count({ where: { conversationId: group.data.conversationId, userId: bot.userId } });
        assert.equal(inGroup, allowed ? 1 : 0, `${label}：被拒绝时不写成员行`);

        // Orca Bot 不能在建群时直接带入：有权的人得到明确原因，无权的人得到「成员不存在」
        const created = await createGroupAs(user, `矩阵建群 ${role} ${key}`, [peer, { ...peer, id: bot.userId }]);
        const expected = key === "orca" && allowed ? "Orca Bot 暂不支持加入群聊" : allowed ? null : denied.group;
        assert.equal(errorOf(created), expected, `${label}：建群`);
      }
    });
  }

  it("已停用账号没有登录态：发单聊、备注都按未登录拒绝", async () => {
    const user = world.cast.revokedGrantee;
    await db.user.update({ where: { id: user.id }, data: { active: false } });
    try {
      assert.equal((await runActionAs(user, () => openDirect(world.bots.aiShared.userId))).ok, false);
      assert.equal((await remark(user, world.bots.aiShared.userId, "x")).ok, false);
    } finally {
      await db.user.update({ where: { id: user.id }, data: { active: true } });
    }
  });
});

describe("P0-1 群成员列表：Webhook / AI 对全群可见，Orca 只对能 view 它的人可见（D4）", () => {
  it("所有者把三类机器人拉进同一个群", async () => {
    const { cast, bots } = world;
    const group = await createGroupAs(cast.owner, "三类机器人同群", ROLES.filter((r) => r !== "owner").map((r) => cast[r]));
    assert.ok(group.ok, errorOf(group) ?? "");
    const groupId = group.data.conversationId;
    const added = await addGroupMembersAs(cast.owner, groupId, [bots.webhook.userId, bots.aiPrivate.userId, bots.orca.userId]);
    assert.ok(added.ok, errorOf(added) ?? "");
    const assertMembers = async (role: Role, orcaShown: boolean) => {
      const res = await conversationOf(cast[role], groupId);
      assert.equal(res.status, 200, res.text);
      const ids = res.body.members!.map((m) => m.id);
      assert.ok(ids.includes(bots.webhook.userId) && ids.includes(bots.aiPrivate.userId), `${ROLE_LABEL[role]}：Webhook 与 AI 成员对全群可见`);
      assert.equal(ids.includes(bots.orca.userId), orcaShown, `${ROLE_LABEL[role]}：Orca 成员`);
      assert.equal(res.body.conversation.memberCount, ids.length, `${ROLE_LABEL[role]}：人数与自己看到的成员一致`);
      if (!orcaShown) assertNoLeak(res.body, markersOf("orca"), `${ROLE_LABEL[role]} 的群会话`);
    };
    for (const role of ROLES) await assertMembers(role, sees(role, "orca"));
    await withOrcaDisabled(async () => {
      for (const role of ROLES) await assertMembers(role, false);
    });
  });
});

describe("P0-1 设置页 DTO：他人（含超管）拿不到别人的私有机器人", () => {
  for (const role of ROLES) {
    it(ROLE_LABEL[role], async () => {
      const actor = await actorOf(world.cast[role]);
      const webhooks = await listOwnedWebhookConnectors(db, actor.id);
      assert.deepEqual(webhooks.map((c) => c.id), role === "owner" ? [world.bots.webhook.extensionId] : []);
      const settings = await loadAiSettings(db, actor);
      const manager = role === "aiAdmin" || role === "superAdmin";
      assert.deepEqual(settings.myAgents.map((a) => a.id).sort(), role === "owner" ? [world.bots.aiPrivate.extensionId, world.bots.hermesPrivate.extensionId].sort() : []);
      assert.deepEqual(settings.sharedAgents.map((a) => a.id).sort(), manager ? [world.bots.aiShared.extensionId, world.bots.aiRoles.extensionId].sort() : []);
      assert.deepEqual(settings.availableAgents.map((a) => a.id).sort(), (["aiShared", "aiRoles"] as const).filter((b) => sees(role, b)).map((b) => world.bots[b].extensionId).sort());
      if (!manager) assert.equal(settings.providerOptions.some((p) => p.name.includes("全员") || p.name.includes("角色")), false, "系统级服务不给普通成员选");
      if (role !== "owner") {
        for (const key of ["webhook", "aiPrivate", "hermesPrivate"] as const) assertNoLeak([webhooks, settings], markersOf(key), `${ROLE_LABEL[role]} 的设置页`);
      }
    });
  }
});

describe("P0-1 Orca 插件关闭", () => {
  for (const role of ROLES) {
    it(`${ROLE_LABEL[role]}：Orca Bot 从所有读取面消失，其余机器人不受影响`, async () => {
      await withOrcaDisabled(async () => {
        await assertReadSurfaces(role, (bot) => bot !== "orca" && sees(role, bot));
        const res = await runActionAs(world.cast[role], () => openDirect(world.bots.orca.userId));
        assert.equal(errorOf(res), DENIED.orca.direct);
      });
    });
  }

  it("联系人备注不接受 Orca 目标（D9）；插件关闭前写的旧备注仍能清除", async () => {
    const { cast, bots } = world;
    assert.equal(errorOf(await remark(cast.owner, bots.orca.userId, "关闭前的备注")), null);
    await withOrcaDisabled(async () => {
      assert.equal(errorOf(await remark(cast.owner, bots.orca.userId, "关闭后的备注")), "联系人不存在或你无权查看");
      assert.equal(await getRemark(db, cast.owner.id, bots.orca.userId), "关闭前的备注");
      assert.equal(errorOf(await remark(cast.owner, bots.orca.userId, "")), null);
      assert.equal(await getRemark(db, cast.owner.id, bots.orca.userId), null);
    });
  });

  it("五个读取面与发单聊不访问任何 Orca 表", async () => {
    const { cast, bots } = world;
    const owner = await actorOf(cast.owner);
    await withOrcaDisabled(async () => {
      assert.deepEqual(await orcaTablesTouchedBy(() => contactsBots(cast.owner)), []);
      assert.deepEqual(await orcaTablesTouchedBy(() => getMemberOptions({ botViewer: owner })), []);
      for (const { userId } of Object.values(bots)) {
        assert.deepEqual(await orcaTablesTouchedBy(() => redirectTo(cast.owner, userId)), []);
        assert.deepEqual(await orcaTablesTouchedBy(() => remark(cast.owner, userId, "x")), []);
        assert.deepEqual(await orcaTablesTouchedBy(() => runActionAs(cast.owner, () => openDirect(userId))), []);
      }
      // 全局搜索里唯一访问的 Orca 表来自聊天记录搜索（排除原生群组的消息），与找机器人无关
      assert.deepEqual(await orcaTablesTouchedBy(() => searchHits(cast.owner, "矩阵")), ["OrcaNativeGroup"]);
    });
  });
});
