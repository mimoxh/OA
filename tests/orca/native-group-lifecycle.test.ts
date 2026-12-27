// OA #163「Orca 原生群组同步移除与孤儿群清理」· 服务端切面（真实 pair / sync 路由、IM 路由与 Server Action）：
// Orca 里已经没有的群组在 OA 里标为已失效：只剩所有者和历史消息，由所有者手动删除；重新上报就恢复。
// 其他节点的群组、只是吊销的节点、没采集全的盘点和旧版 Bridge 都不能让任何群聊失效。
// 载荷形状取自对真实 orca 1.4.323 的核查：群组删除后席位会话（bot-group-member-*）仍一直留在 `orca bot chats --all` 里，
// 只是 closed = true；群工作区同时消失，所以这些会话只剩群名、没有工作区 key。
import "./setup-db";
import {
  addGroupMembersAs,
  conversationOf,
  conversationsOf,
  createUser,
  enableOrcaAndPms,
  eventsFor,
  grantAs,
  actorOf,
  messageDoc,
  messagesOf,
  mustFail,
  mustSucceed,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  runActionAs,
  sendImMessage,
  type OwnerNode,
  type V3Payload,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { deleteStaleOrcaNativeGroup } from "@/lib/orca/native-groups";
import { deleteStaleOrcaGroup, leaveChat, renameGroupChat } from "@/app/(app)/messages/actions";
import { removeRevokedNodeAction, revokeNodeAction } from "@/app/(app)/orca/actions";
import type { RealBotKey } from "./v3-fixture";

/** Orca 里的一个群组；每个成员 Bot 在群里有一条席位会话，标题就是群名。seat 区分同名重建前后的两批席位 */
type Group = { name: string; key: string | null; bots: RealBotKey[]; seat?: string; said?: string };

type SyncInput = {
  live?: Group[];
  /** 已在 Orca 里删除的群组：席位会话还在，已关闭 */
  deleted?: Group[];
  layer?: "activity" | "inventory";
  bridgeVersion?: string;
  /** 覆盖 complete 里的标记；undefined 表示不带该标记 */
  complete?: { groups?: boolean };
  /** 旧版 Bridge（3.6.0 及以前）把已关闭的席位也归并进 groups */
  closedSeatsInGroups?: boolean;
  /** 载荷不带 groups 段 */
  withoutGroups?: boolean;
};

const seatId = (g: Group, bot: RealBotKey) => `bot-group-member-${g.seat ?? g.name}-${bot}`;

function inventory(node: OwnerNode, input: SyncInput): unknown {
  const payload = JSON.parse(JSON.stringify(node.payload)) as V3Payload;
  const template = payload.sessions.find((s) => s.orcaSessionId.startsWith("bot-group-member-"))!;
  const seats = (groups: Group[], closed: boolean) =>
    groups.flatMap((g) =>
      g.bots.map((bot) => ({
        ...template,
        orcaSessionId: seatId(g, bot),
        sessionKind: "bot_chat",
        orcaBotId: node.bots[bot].orcaBotId,
        chatKind: "group",
        title: g.name,
        groupName: g.name,
        worktreeName: null,
        workspaceKey: closed ? null : g.key,
        state: closed ? "closed" : "waiting",
        ...(g.said ? { entries: [{ seq: 0, kind: "message", role: "assistant", content: `${g.said}（${bot}）` }] } : {}),
      })),
    );
  const metadata = (g: Group, key: string | null) => ({
    groupKey: key ? `ws:${key}` : `name:${g.name}`,
    workspaceKey: key,
    name: g.name,
    members: g.bots.map((bot) => ({ orcaBotId: node.bots[bot].orcaBotId, orcaSessionId: seatId(g, bot) })),
  });
  const live = input.live ?? [];
  const deleted = input.deleted ?? [];
  const complete = { groups: true, sessions: true, ...input.complete };
  return {
    ...payload,
    bridgeVersion: input.bridgeVersion ?? "3.7.0",
    layer: input.layer ?? "inventory",
    sessions: [...payload.sessions.filter((s) => !s.orcaSessionId.startsWith("bot-group-member-")), ...seats(live, false), ...seats(deleted, true)],
    ...(input.withoutGroups ? {} : { groups: [...live.map((g) => metadata(g, g.key)), ...(input.closedSeatsInGroups ? deleted.map((g) => metadata(g, null)) : [])] }),
    complete: { ...payload.complete, ...complete },
  };
}

async function sync(node: OwnerNode, input: SyncInput): Promise<void> {
  const res = await node.bridge.sync(inventory(node, input));
  assert.equal(res.status, 200, res.text);
}

/** 所有者会话列表里由 Orca 群组同步来的群聊 */
async function nativeGroups(viewer: V5User) {
  const res = await conversationsOf(viewer);
  assert.equal(res.status, 200, res.text);
  return res.body.conversations.filter((c) => !!c.orcaGroup);
}

async function groupNamed(viewer: V5User, name: string) {
  const hits = (await nativeGroups(viewer)).filter((c) => c.name === name);
  assert.equal(hits.length, 1, `应恰好有一个「${name}」，实际 ${hits.length} 个`);
  return hits[0];
}

/** 群聊当前的样子：失效标记（列表与详情必须一致）与除所有者外的成员 id */
async function snapshot(owner: V5User, conversationId: string) {
  const inList = (await nativeGroups(owner)).find((c) => c.id === conversationId);
  const detail = await conversationOf(owner, conversationId);
  assert.equal(detail.status, 200, detail.text);
  assert.equal(detail.body.conversation.orcaGroup?.stale, inList?.orcaGroup?.stale, "列表与详情的失效标记一致");
  const members = (detail.body.members ?? []).map((m) => m.id);
  assert.ok(members.includes(owner.id), "所有者始终在群里");
  assert.equal(detail.body.conversation.memberCount, members.length);
  return { stale: inList?.orcaGroup?.stale, bots: members.filter((id) => id !== owner.id).sort() };
}

const usersOf = (node: OwnerNode, bots: RealBotKey[]) => bots.map((b) => node.bots[b].virtualUserId).sort();

async function texts(owner: V5User, conversationId: string): Promise<string[]> {
  const res = await messagesOf(owner, conversationId);
  assert.equal(res.status, 200, res.text);
  return res.body.messages.map((m) => m.text);
}

const nodeIdOf = async (node: OwnerNode) => (await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: node.installationId }, select: { id: true } })).id;
const revoke = async (node: OwnerNode) => mustSucceed(await runActionAs(node.owner, async () => revokeNodeAction(await nodeIdOf(node))), "吊销节点");
const deleteAs = (viewer: V5User, conversationId: string) => runActionAs(viewer, () => deleteStaleOrcaGroup(conversationId));
const deniedAudits = (userId: string, entityId: string) => db.auditLog.count({ where: { action: "denied", userId, entityId } });

/** 群聊在库里留下的行数；删除后必须全部为 0 */
async function rowsOf(conversationId: string) {
  const [conversation, group, members, messages] = await Promise.all([
    db.conversation.count({ where: { id: conversationId } }),
    db.orcaNativeGroup.count({ where: { conversationId } }),
    db.conversationMember.count({ where: { conversationId } }),
    db.message.count({ where: { conversationId } }),
  ]);
  return { conversation, group, members, messages };
}

const DEV: Group = { name: "开发组", key: "folder:dev", bots: ["mimo", "docs"], said: "开发组历史：接口已联调" };
const RELEASE: Group = { name: "发布组", key: "folder:release", bots: ["release", "frontend"], said: "发布组历史：周五发版" };

let rt: RealtimeCapture;

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
});

after(async () => {
  await rt.close();
});

describe("#163 单节点：Orca 里删掉的群组", () => {
  it("删掉一个群：它标为已失效，只剩所有者和历史消息；另一个群原样；只通知所有者", async () => {
    const owner = await createUser("单群所有者");
    const node = await registerOwnerNode(owner);
    await sync(node, { live: [DEV, RELEASE] });
    const dev = await groupNamed(owner, DEV.name);
    const release = await groupNamed(owner, RELEASE.name);
    assert.deepEqual(await snapshot(owner, release.id), { stale: false, bots: usersOf(node, RELEASE.bots) });

    rt.drain();
    await sync(node, { live: [DEV], deleted: [RELEASE] });

    assert.deepEqual((await nativeGroups(owner)).map((c) => c.id).sort(), [dev.id, release.id].sort(), "不会因为关闭的席位多出群聊");
    assert.deepEqual(await snapshot(owner, release.id), { stale: true, bots: [] });
    assert.deepEqual(await snapshot(owner, dev.id), { stale: false, bots: usersOf(node, DEV.bots) });
    assert.ok((await texts(owner, release.id)).some((t) => t.includes("周五发版")), "历史消息保留");
    await rt.settle();
    const events = rt.drain();
    assert.ok(eventsFor(events, owner.id).some((e) => e.includes("conversation.updated") && e.includes(release.id)), "所有者收到失效群聊的刷新");
    assert.deepEqual([...recipientsOf(events)], [owner.id]);

    const sent = await sendImMessage(owner, release.id, messageDoc("还在吗", [{ id: node.bots.release.virtualUserId, label: "发行说明" }]));
    assert.equal(sent.ok, false, "失效群聊不能再发消息");
  });

  it("群里的一只 Bot 被移出：只少了它，群仍在同步", async () => {
    const owner = await createUser("移出所有者");
    const node = await registerOwnerNode(owner);
    await sync(node, { live: [DEV, RELEASE] });
    const dev = await groupNamed(owner, DEV.name);
    await sync(node, { live: [{ ...DEV, bots: ["mimo"] }, RELEASE], deleted: [{ ...DEV, bots: ["docs"] }] });
    assert.equal((await nativeGroups(owner)).length, 2);
    assert.deepEqual(await snapshot(owner, dev.id), { stale: false, bots: usersOf(node, ["mimo"]) });
    assert.deepEqual(await snapshot(owner, (await groupNamed(owner, RELEASE.name)).id), { stale: false, bots: usersOf(node, RELEASE.bots) });
  });

  it("删光全部群：groups 为空的完整盘点照样对账，全部标为已失效；重复盘点结果不变", async () => {
    const owner = await createUser("删光所有者");
    const node = await registerOwnerNode(owner);
    await sync(node, { live: [DEV, RELEASE] });
    const ids = [(await groupNamed(owner, DEV.name)).id, (await groupNamed(owner, RELEASE.name)).id];
    for (let round = 0; round < 2; round++) {
      await sync(node, { deleted: [DEV, RELEASE] });
      assert.equal((await nativeGroups(owner)).length, 2);
      for (const id of ids) assert.deepEqual(await snapshot(owner, id), { stale: true, bots: [] });
    }
    assert.ok((await texts(owner, ids[0])).some((t) => t.includes("接口已联调")));
  });
});

describe("#163 双节点：只对账上报的那一台", () => {
  it("另一台机器的完整盘点里没有这个群：群和成员完好，不失效", async () => {
    const owner = await createUser("双机所有者");
    const a = await registerOwnerNode(owner);
    const b = await registerOwnerNode(owner);
    await sync(a, { live: [DEV] });
    const dev = await groupNamed(owner, DEV.name);
    await sync(b, { live: [RELEASE] });
    await sync(b, {});
    assert.deepEqual(await snapshot(owner, dev.id), { stale: false, bots: usersOf(a, DEV.bots) });
    assert.deepEqual(await snapshot(owner, (await groupNamed(owner, RELEASE.name)).id), { stale: true, bots: [] });
  });

  it("两台机器的 Bot 在同一个群：先退出的一台只带走自己的 Bot，都退出后才失效", async () => {
    const owner = await createUser("同群所有者");
    const a = await registerOwnerNode(owner);
    const b = await registerOwnerNode(owner);
    await sync(a, { live: [DEV] });
    await sync(b, { live: [DEV] });
    const dev = await groupNamed(owner, DEV.name);
    assert.deepEqual(await snapshot(owner, dev.id), { stale: false, bots: [...usersOf(a, DEV.bots), ...usersOf(b, DEV.bots)].sort() });
    await sync(b, { deleted: [DEV] });
    assert.deepEqual(await snapshot(owner, dev.id), { stale: false, bots: usersOf(a, DEV.bots) });
    await sync(a, { deleted: [DEV] });
    assert.deepEqual(await snapshot(owner, dev.id), { stale: true, bots: [] });
  });
});

describe("#163 fail-closed：没采集全的上报不动任何群聊", () => {
  const cases: [string, SyncInput][] = [
    ["有 Bot 采集失败（complete.groups = false）", { complete: { groups: false } }],
    ["旧版 Bridge 不带 complete.groups，还把关闭的席位归并进 groups", { bridgeVersion: "3.6.0", complete: { groups: undefined }, closedSeatsInGroups: true }],
    ["activity 层不是完整盘点", { layer: "activity" }],
    ["标了 complete.groups 却没有 groups 段", { withoutGroups: true }],
  ];
  for (const [name, input] of cases) {
    it(name, async () => {
      const owner = await createUser("保守所有者");
      const node = await registerOwnerNode(owner);
      await sync(node, { live: [DEV, RELEASE] });
      const dev = await groupNamed(owner, DEV.name);
      const release = await groupNamed(owner, RELEASE.name);
      await sync(node, { deleted: [DEV, RELEASE], ...input });
      assert.equal((await nativeGroups(owner)).length, 2, "不新增也不减少群聊");
      assert.deepEqual(await snapshot(owner, dev.id), { stale: false, bots: usersOf(node, DEV.bots) });
      assert.deepEqual(await snapshot(owner, release.id), { stale: false, bots: usersOf(node, RELEASE.bots) });
    });
  }
});

describe("#163 吊销节点与移除节点记录", () => {
  it("吊销后维持现状；移除记录后失效、残留的 Bot 成员清掉、历史保留、只通知所有者", async () => {
    const owner = await createUser("吊销所有者");
    const node = await registerOwnerNode(owner);
    await sync(node, { live: [DEV] });
    const dev = await groupNamed(owner, DEV.name);

    await revoke(node);
    assert.deepEqual(await snapshot(owner, dev.id), { stale: false, bots: usersOf(node, DEV.bots) });

    rt.drain();
    mustSucceed(await runActionAs(owner, async () => removeRevokedNodeAction(await nodeIdOf(node))), "移除节点记录");
    assert.deepEqual(await snapshot(owner, dev.id), { stale: true, bots: [] });
    assert.ok((await texts(owner, dev.id)).some((t) => t.includes("接口已联调")));
    await rt.settle();
    const events = rt.drain();
    assert.ok(eventsFor(events, owner.id).some((e) => e.includes("conversation.updated") && e.includes(dev.id)));
    assert.deepEqual([...recipientsOf(events)], [owner.id]);
  });

  it("群里还有另一台机器的 Bot（哪怕那台也只是吊销）：保持活跃，只少了被移除节点的 Bot", async () => {
    const owner = await createUser("接替所有者");
    const oldNode = await registerOwnerNode(owner);
    const otherNode = await registerOwnerNode(owner);
    await sync(oldNode, { live: [DEV] });
    await sync(otherNode, { live: [DEV] });
    const dev = await groupNamed(owner, DEV.name);
    await revoke(otherNode);
    await revoke(oldNode);
    mustSucceed(await runActionAs(owner, async () => removeRevokedNodeAction(await nodeIdOf(oldNode))), "移除节点记录");
    assert.deepEqual(await snapshot(owner, dev.id), { stale: false, bots: usersOf(otherNode, DEV.bots) });
  });
});

describe("#163 恢复", () => {
  it("失效的群重新上报（在 Orca 里重建，席位是新的）：还是同一个群聊，恢复同步、保留历史、仍然只读", async () => {
    for (const group of [DEV, { ...DEV, name: "测试组", key: null }]) {
      const owner = await createUser("恢复所有者");
      const node = await registerOwnerNode(owner);
      await sync(node, { live: [group] });
      const before = await groupNamed(owner, group.name);
      await sync(node, { deleted: [group] });
      assert.deepEqual(await snapshot(owner, before.id), { stale: true, bots: [] });

      await sync(node, { live: [{ ...group, seat: "rebuilt", said: undefined }], deleted: [group] });
      assert.equal((await groupNamed(owner, group.name)).id, before.id, "沿用原来的群聊");
      assert.deepEqual(await snapshot(owner, before.id), { stale: false, bots: usersOf(node, group.bots) });
      assert.ok((await texts(owner, before.id)).some((t) => t.includes("接口已联调")), "历史消息保留");

      assert.equal((await runActionAs(owner, () => renameGroupChat({ conversationId: before.id, name: "改个名" }))).ok, false);
      assert.equal((await addGroupMembersAs(owner, before.id, [node.bots.frontend.virtualUserId])).ok, false);
      assert.equal((await runActionAs(owner, () => leaveChat(before.id))).ok, false);
      mustFail(await deleteAs(owner, before.id), "native_group_active", "删除恢复同步的群聊");
    }
  });
});

describe("#163 手动删除", () => {
  it("所有者删除已失效的群聊：相关行一次删干净，留一条不含群名的审计，只通知本人；旧版 Bridge 再上报关闭的席位也不会建回来", async () => {
    const owner = await createUser("删除所有者");
    const node = await registerOwnerNode(owner);
    await sync(node, { live: [DEV, RELEASE] });
    await sync(node, { live: [DEV], deleted: [RELEASE] });
    const release = await groupNamed(owner, RELEASE.name);
    assert.ok((await rowsOf(release.id)).messages > 0);

    rt.drain();
    mustSucceed(await deleteAs(owner, release.id), "删除已失效的群聊");
    assert.deepEqual(await rowsOf(release.id), { conversation: 0, group: 0, members: 0, messages: 0 });
    assert.equal((await conversationOf(owner, release.id)).status, 404);
    assert.deepEqual((await nativeGroups(owner)).map((c) => c.name), [DEV.name]);
    const audits = await db.auditLog.findMany({ where: { entityId: release.id, action: "delete" } });
    assert.equal(audits.length, 1);
    assert.equal(audits[0].userId, owner.id);
    assert.ok(!(audits[0].detail ?? "").includes(RELEASE.name), "审计对其他管理员可见，不写私有群组的名称");
    await rt.settle();
    const events = rt.drain();
    assert.deepEqual([...recipientsOf(events)], [owner.id]);
    assert.ok(eventsFor(events, owner.id).some((e) => e.includes("conversation.removed") && e.includes(release.id)));

    mustFail(await deleteAs(owner, release.id), "not_found", "重复删除");
    await sync(node, { live: [DEV], deleted: [RELEASE], bridgeVersion: "3.6.0", complete: { groups: undefined }, closedSeatsInGroups: true });
    assert.deepEqual((await nativeGroups(owner)).map((c) => c.name), [DEV.name], "删掉的群聊不会复活");
  });

  it("所有者以外的人（管理级被授权人、普通成员、超管）：404 加一条拒绝审计，和不存在的群聊同一个回答，群聊还在", async () => {
    const owner = await createUser("被越权所有者");
    const grantee = await createUser("管理级被授权人");
    const member = await createUser("普通成员");
    const superAdmin = await createUser("超管", { superAdmin: true });
    const node = await registerOwnerNode(owner);
    await grantAs(owner, node.bots.mimo.id, grantee, "MANAGE");
    await sync(node, { live: [DEV] });
    await sync(node, { deleted: [DEV] });
    const dev = await groupNamed(owner, DEV.name);
    // 强行插入的成员行也不构成访问权
    await db.conversationMember.create({ data: { conversationId: dev.id, userId: grantee.id } });
    const rows = await rowsOf(dev.id);

    for (const viewer of [grantee, member, superAdmin]) {
      const denied = await deleteAs(viewer, dev.id);
      mustFail(denied, "not_found", `${viewer.name} 删除他人的群聊`);
      assert.deepEqual(denied, await deleteAs(viewer, "no-such-conversation"), "与不存在的群聊同形");
      assert.equal(await deniedAudits(viewer.id, dev.id), 1);
      await assert.rejects(deleteStaleOrcaNativeGroup(db, await actorOf(viewer), dev.id), { status: 404, code: "not_found" });
    }
    assert.deepEqual(await rowsOf(dev.id), rows, "零删除");
  });

  it("还在同步的群聊、节点只是吊销的群聊：409，群聊还在", async () => {
    const owner = await createUser("活跃所有者");
    const node = await registerOwnerNode(owner);
    await sync(node, { live: [DEV] });
    const dev = await groupNamed(owner, DEV.name);
    const rows = await rowsOf(dev.id);
    for (const revoked of [false, true]) {
      if (revoked) await revoke(node);
      mustFail(await deleteAs(owner, dev.id), "native_group_active", "删除仍在同步的群聊");
      await assert.rejects(deleteStaleOrcaNativeGroup(db, await actorOf(owner), dev.id), { status: 409, code: "native_group_active" });
      assert.deepEqual(await rowsOf(dev.id), rows);
      assert.equal((await snapshot(owner, dev.id)).stale, false);
    }
  });

  it("升级前留下的孤儿群（有群组行、没有任何席位，Bot 成员行还残留着）：识别为已失效，不显示残留的 Bot，所有者可以删除", async () => {
    const owner = await createUser("孤儿群所有者");
    const node = await registerOwnerNode(owner);
    await sync(node, { live: [DEV, RELEASE] });
    const dev = await groupNamed(owner, DEV.name);
    const release = await groupNamed(owner, RELEASE.name);
    // 旧版移除节点只级联删掉了 Bot、会话和席位，群聊里的虚拟成员行留了下来
    await db.orcaNativeGroupMember.deleteMany({ where: { group: { conversationId: dev.id } } });
    assert.equal((await rowsOf(dev.id)).members, 1 + DEV.bots.length);

    assert.deepEqual(await snapshot(owner, dev.id), { stale: true, bots: [] });
    assert.deepEqual(await snapshot(owner, release.id), { stale: false, bots: usersOf(node, RELEASE.bots) });
    mustSucceed(await deleteAs(owner, dev.id), "删除孤儿群");
    assert.deepEqual(await rowsOf(dev.id), { conversation: 0, group: 0, members: 0, messages: 0 });
    assert.deepEqual((await nativeGroups(owner)).map((c) => c.id), [release.id]);
  });
});
