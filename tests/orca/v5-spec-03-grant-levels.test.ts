// OA × Orca v5 #3「两级授权（使用 / 管理）与授权管理」：
// /api/orca/bots/[id]/grants 的 POST 体带 level: "USE" | "MANAGE"（缺省 MANAGE），GET 每项返回 level，DELETE 收回；
// 只有所有者能增删改授权，被授权人不能转授；使用级能看到 / 单聊 / 派发，但切换模型 403；管理级能切换模型（指令经假 Bridge 领取）；
// 迁移前的旧授权一律视为 MANAGE。
import "./setup-db";
import {
  actorOf,
  assertNoLeak,
  botChats,
  botMarkers,
  callRoute,
  createUser,
  deleteGrant,
  enableOrcaAndPms,
  grantAs,
  homeSessionId,
  listGrants,
  postGrant,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { GET as modelGetRoute, POST as modelPostRoute } from "@/app/api/orca/bots/[id]/model/route";
import { POST as topicsRoute } from "@/app/api/orca/bots/[id]/topics/route";
import { POST as sessionReplyRoute } from "@/app/api/orca/sessions/[id]/reply/route";

const TARGET_MODEL = { agent: "codex", model: "gpt-test", effort: "high" };

let rt: RealtimeCapture;
let node: OwnerNode;
let owner: V5User;
let useGrantee: V5User;
let manageGrantee: V5User;
let defaultGrantee: V5User;
let legacyGrantee: V5User;
let outsider: V5User;
let superAdmin: V5User;

async function grantLevels(botId: string): Promise<Record<string, string | undefined>> {
  const res = await listGrants(owner, botId);
  assert.equal(res.status, 200, res.text);
  return Object.fromEntries(res.body.grants.map((g) => [g.userId, g.level]));
}

async function grantUserIds(botId: string): Promise<string[]> {
  return Object.keys(await grantLevels(botId)).sort();
}

async function modelOf(viewer: V5User, botId: string) {
  return callRoute<{ current: { agent: string | null; model: string | null; effort: string | null }; pending: unknown }>(viewer, modelGetRoute, {
    url: `/api/orca/bots/${botId}/model`,
    params: { id: botId },
  });
}

async function switchModel(actor: V5User, botId: string) {
  return callRoute<{ status?: string; commandId?: string; code?: string }>(actor, modelPostRoute, { url: `/api/orca/bots/${botId}/model`, params: { id: botId }, body: TARGET_MODEL });
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  useGrantee = await createUser("使用级被授权人");
  manageGrantee = await createUser("管理级被授权人");
  defaultGrantee = await createUser("缺省级别被授权人");
  legacyGrantee = await createUser("旧授权被授权人");
  outsider = await createUser("局外人");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner);
});

after(async () => {
  await rt.close();
});

describe("#3 授权级别：授权接口的 level 契约", () => {
  it("所有者以使用级、管理级授权后，GET 授权列表逐项返回对应 level", { todo: "#3 两级授权" }, async () => {
    const bot = node.bots.mimo;
    await grantAs(owner, bot.id, useGrantee, "USE");
    await grantAs(owner, bot.id, manageGrantee, "MANAGE");
    const levels = await grantLevels(bot.id);
    assert.equal(levels[useGrantee.id], "USE");
    assert.equal(levels[manageGrantee.id], "MANAGE");
  });

  it("POST 不带 level 时缺省视为 MANAGE", { todo: "#3 两级授权" }, async () => {
    const bot = node.bots.mimo;
    await grantAs(owner, bot.id, defaultGrantee);
    assert.equal((await grantLevels(bot.id))[defaultGrantee.id], "MANAGE");
  });

  it("迁移前的旧形状授权（无 level）一律视为 MANAGE", { todo: "#3 两级授权" }, async () => {
    const bot = node.bots.mimo;
    // 种子：迁移前写入的旧授权行只有 botId / granteeUserId / grantedById
    await db.orcaBotGrant.create({ data: { botId: bot.id, granteeUserId: legacyGrantee.id, grantedById: owner.id } });
    assert.equal((await grantLevels(bot.id))[legacyGrantee.id], "MANAGE");
  });

  it("所有者调整授权级别：使用 → 管理 → 使用，列表随之更新", { todo: "#3 两级授权" }, async () => {
    const bot = node.bots.frontend;
    await grantAs(owner, bot.id, useGrantee, "USE");
    assert.equal((await grantLevels(bot.id))[useGrantee.id], "USE");
    await grantAs(owner, bot.id, useGrantee, "MANAGE");
    assert.equal((await grantLevels(bot.id))[useGrantee.id], "MANAGE");
    await grantAs(owner, bot.id, useGrantee, "USE");
    assert.equal((await grantLevels(bot.id))[useGrantee.id], "USE");
  });
});

describe("#3 只有所有者能增删改授权（被授权人不能转授）", () => {
  it("使用级与管理级被授权人调用授权接口 GET / POST / DELETE 均 403，所有者视角授权列表不变，局外人仍看不到 Bot", async () => {
    const bot = node.bots.release;
    await grantAs(owner, bot.id, useGrantee, "USE");
    await grantAs(owner, bot.id, manageGrantee, "MANAGE");
    const before = await grantUserIds(bot.id);
    for (const grantee of [useGrantee, manageGrantee]) {
      const attempts = [
        await listGrants(grantee, bot.id),
        await postGrant(grantee, bot.id, outsider.id, "USE"),
        await postGrant(grantee, bot.id, grantee.id, "MANAGE"),
        await deleteGrant(grantee, bot.id, grantee === useGrantee ? manageGrantee.id : useGrantee.id),
      ];
      for (const res of attempts) assert.equal(res.status, 403, `${grantee.name}：${res.text}`);
    }
    assert.deepEqual(await grantUserIds(bot.id), before);
    const contacts = await loadContactsOrcaBots(db, await actorOf(outsider));
    assert.equal(contacts.some((c) => c.botId === bot.id), false, "转授未生效：局外人通讯录里没有该 Bot");
  });

  it("超管调用授权接口被拒（403 / 404）且零写入", async () => {
    const bot = node.bots.release;
    const before = await grantUserIds(bot.id);
    const attempts = [await listGrants(superAdmin, bot.id), await postGrant(superAdmin, bot.id, outsider.id, "MANAGE"), await deleteGrant(superAdmin, bot.id, useGrantee.id)];
    for (const res of attempts) {
      assert.ok([403, 404].includes(res.status), res.text);
      assertNoLeak(res.body, botMarkers(bot), "超管的授权接口响应");
    }
    assert.deepEqual(await grantUserIds(bot.id), before);
  });
});

describe("#3 使用级：能看到、能单聊、能派发，不能切换模型", () => {
  it("使用级被授权人在通讯录看到 Bot，单聊续聊与开新话题都被 Bridge 领取", async () => {
    const bot = node.bots.docs;
    await grantAs(owner, bot.id, useGrantee, "USE");
    await node.bridge.claim();
    const contacts = await loadContactsOrcaBots(db, await actorOf(useGrantee));
    assert.ok(contacts.some((c) => c.botId === bot.id));
    const home = await homeSessionId(useGrantee, bot.id);
    const reply = await callRoute(useGrantee, sessionReplyRoute, { url: `/api/orca/sessions/${home}/reply`, params: { id: home }, body: { message: "使用级续聊" } });
    assert.equal(reply.status, 200, reply.text);
    const topic = await callRoute(useGrantee, topicsRoute, { url: `/api/orca/bots/${bot.id}/topics`, params: { id: bot.id }, body: { subject: "使用级派发", body: "请整理一下发布说明" } });
    assert.equal(topic.status, 200, topic.text);
    const claimed = await node.bridge.claim();
    assert.ok(claimed.some((c) => c.commandType === "session.send_message" && c.payload.instruction === "使用级续聊"));
    assert.ok(claimed.some((c) => c.commandType === "bot.start_topic" && c.payload.orcaBotId === bot.orcaBotId));
  });

  it("使用级被授权人调用模型切换接口 403，所有者视角模型保持原值，Bridge 领不到切换指令", { todo: "#3 两级授权" }, async () => {
    const bot = node.bots.docs;
    await grantAs(owner, bot.id, useGrantee, "USE");
    const before = await modelOf(owner, bot.id);
    assert.equal(before.status, 200, before.text);
    const res = await switchModel(useGrantee, bot.id);
    assert.equal(res.status, 403, res.text);
    const after = await modelOf(owner, bot.id);
    assert.deepEqual(after.body.current, before.body.current, "模型保持原值");
    assert.equal(after.body.pending, null, "没有挂起的切换");
    const claimed = await node.bridge.claim();
    assert.equal(claimed.some((c) => c.commandType === "bot.set_model" && c.payload.botId === bot.id), false, "不下发模型切换指令");
  });
});

describe("#3 管理级：能切换模型", () => {
  it("管理级被授权人切换模型：Bridge 领取到 bot.set_model 指令，applied 回执后所有者视角模型更新", async () => {
    const bot = node.bots.release;
    await grantAs(owner, bot.id, manageGrantee, "MANAGE");
    const res = await switchModel(manageGrantee, bot.id);
    assert.equal(res.status, 200, res.text);
    assert.equal(res.body.status, "queued");
    const cmd = (await node.bridge.claim()).find((c) => c.commandType === "bot.set_model" && c.payload.botId === bot.id);
    assert.ok(cmd, "Bridge 应领取到模型切换指令");
    assert.deepEqual({ agent: cmd.payload.agent, model: cmd.payload.model, effort: cmd.payload.effort }, TARGET_MODEL);
    const done = await node.bridge.complete(cmd.id, { status: "applied", verified: true, orcaBotId: bot.orcaBotId, requested: TARGET_MODEL, observed: TARGET_MODEL, applied: TARGET_MODEL });
    assert.equal(done.status, 200, done.text);
    const state = await modelOf(owner, bot.id);
    assert.deepEqual(state.body.current, TARGET_MODEL);
    assert.equal(state.body.pending, null);
  });
});

describe("#3 收回授权", () => {
  it("所有者收回后：被收回人通讯录与话题接口立即看不到 Bot，收回事件只推给被收回人", async () => {
    const bot = node.bots.frontend;
    const target = await createUser("待收回被授权人");
    await grantAs(owner, bot.id, target, "USE");
    assert.equal((await botChats(target, bot.id)).status, 200);
    rt.drain();
    const res = await deleteGrant(owner, bot.id, target.id);
    assert.equal(res.status, 200, res.text);
    await rt.settle();
    const pushed = rt.drain().filter((i) => i.event.type === "orca.bot.revoked");
    assert.ok(pushed.length > 0, "应推送收回事件");
    assert.deepEqual([...recipientsOf(pushed)], [target.id]);
    const contacts = await loadContactsOrcaBots(db, await actorOf(target));
    assert.equal(contacts.some((c) => c.botId === bot.id), false);
    const chats = await botChats(target, bot.id);
    assert.equal(chats.status, 404, chats.text);
    assert.equal((await grantUserIds(bot.id)).includes(target.id), false);
  });
});
