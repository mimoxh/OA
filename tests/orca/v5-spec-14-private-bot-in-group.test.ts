// OA × Orca v5 #14「把私有 Bot 拉进普通 OA 群：成员只对有权者可见」：
// 所有者与「使用」级以上被授权人用现有加群成员入口把私有 Bot 拉进自己所在的普通群；
// 群内其他人（含群主、超管）在成员列表、@ 候选（输入框的 @ 候选来自同一份群成员列表）与搜索里都看不到它；所有者与被授权人能看到；
// 无权者经接口拉入他人私有 Bot → 拒绝、零写入、记拒绝审计（所有者审计列表可见）。
import "./setup-db";
import {
  actorOf,
  addGroupMembersAs,
  assertNoLeak,
  botMarkers,
  callRoute,
  conversationOf,
  createGroupAs,
  createUser,
  enableOrcaAndPms,
  grantAs,
  RealtimeCapture,
  registerOwnerNode,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { GET as searchRoute } from "@/app/api/search/route";

let rt: RealtimeCapture;
let owner: V5User;
let grantee: V5User;
let groupOwner: V5User;
let member: V5User;
let superAdmin: V5User;
let node: OwnerNode;
let groupId = "";
let ownerAdded: Promise<void> | null = null;

/** 所有者用现有加群成员入口把 Bot 拉进群（整组执行一次；做不到时依赖它的用例都在这里失败） */
async function ensureOwnerAddedBot(): Promise<void> {
  ownerAdded ??= (async () => {
    const res = await addGroupMembersAs(owner, groupId, [node.bots.mimo.virtualUserId]);
    assert.ok(res.ok, `所有者应能把自己的 Bot 拉进普通群：${res.ok ? "" : res.error}`);
  })();
  await ownerAdded;
}

async function memberIdsSeenBy(viewer: V5User): Promise<string[]> {
  const res = await conversationOf(viewer, groupId);
  assert.equal(res.status, 200, res.text);
  return (res.body.members ?? []).map((m) => m.id);
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("使用级被授权人");
  groupOwner = await createUser("群主");
  member = await createUser("普通成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner);
  await grantAs(owner, node.bots.mimo.id, grantee, "USE");
  await grantAs(owner, node.bots.docs.id, grantee, "USE");
  const group = await createGroupAs(groupOwner, "v5 普通群", [owner, grantee, member, superAdmin]);
  assert.ok(group.ok, group.ok ? "" : group.error);
  groupId = group.data.conversationId;
});

after(async () => {
  await rt.close();
});

describe("#14 前置（现状）", () => {
  it("普通群的成员列表里只有真人成员", async () => {
    const ids = await memberIdsSeenBy(groupOwner);
    assert.deepEqual(ids.sort(), [owner.id, grantee.id, groupOwner.id, member.id, superAdmin.id].sort());
  });
});

describe("#14 有权者把私有 Bot 拉进普通群", () => {
  it("所有者用现有加群成员入口把自己的 Bot 拉进普通群", { todo: "#14 私有 Bot 进普通群" }, async () => {
    await ensureOwnerAddedBot();
    assert.ok((await memberIdsSeenBy(owner)).includes(node.bots.mimo.virtualUserId));
  });

  it("使用级被授权人也能把被授权的 Bot 拉进自己所在的普通群", { todo: "#14 私有 Bot 进普通群" }, async () => {
    const res = await addGroupMembersAs(grantee, groupId, [node.bots.docs.virtualUserId]);
    assert.ok(res.ok, res.ok ? "" : res.error);
    assert.ok((await memberIdsSeenBy(grantee)).includes(node.bots.docs.virtualUserId));
  });
});

describe("#14 群内其他人看不到该 Bot", () => {
  it("所有者与被授权人在成员列表（@ 候选）里看到 Bot", { todo: "#14 私有 Bot 进普通群" }, async () => {
    await ensureOwnerAddedBot();
    for (const viewer of [owner, grantee]) assert.ok((await memberIdsSeenBy(viewer)).includes(node.bots.mimo.virtualUserId), viewer.name);
  });

  for (const [label, viewerOf] of [["群主", () => groupOwner], ["普通成员", () => member], ["超管", () => superAdmin]] as const) {
    it(`${label}：成员列表（@ 候选）、会话接口响应与搜索里都没有该 Bot`, { todo: "#14 私有 Bot 进普通群" }, async () => {
      await ensureOwnerAddedBot();
      const viewer = viewerOf();
      const res = await conversationOf(viewer, groupId);
      assert.equal(res.status, 200, res.text);
      assertNoLeak(res.body, botMarkers(node.bots.mimo), `${label} 的群会话响应`);
      const search = await callRoute(viewer, searchRoute, { url: `/api/search?q=${encodeURIComponent(node.bots.mimo.name)}` });
      assertNoLeak(search.body, botMarkers(node.bots.mimo), `${label} 的搜索`);
    });
  }
});

describe("#14 无权者经接口拉入他人私有 Bot", () => {
  it("被拒绝，零写入（所有者视角成员列表里没有该 Bot）", async () => {
    const res = await addGroupMembersAs(member, groupId, [node.bots.release.virtualUserId]);
    assert.equal(res.ok, false);
    assert.equal((await memberIdsSeenBy(owner)).includes(node.bots.release.virtualUserId), false);
  });

  it("记拒绝审计：所有者的审计列表能看到这次越权", { todo: "#14 私有 Bot 进普通群" }, async () => {
    const before = (await loadAuditListForViewer(db, await actorOf(owner), { action: "denied", operator: member.id, page: 1, pageSize: 50 })).total;
    const res = await addGroupMembersAs(member, groupId, [node.bots.frontend.virtualUserId]);
    assert.equal(res.ok, false);
    const after = (await loadAuditListForViewer(db, await actorOf(owner), { action: "denied", operator: member.id, page: 1, pageSize: 50 })).total;
    assert.equal(after, before + 1);
  });
});
