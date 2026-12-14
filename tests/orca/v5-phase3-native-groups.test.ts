// v5 Phase 3 #12 内部测试：Orca 原生群组 → OA 群聊的归并规则、幂等重同步、改名、跨节点去重与所有者独占门控
import "./setup-db";
import {
  addGroupMembersAs,
  callRoute,
  conversationOf,
  conversationsOf,
  createUser,
  enableOrcaAndPms,
  grantAs,
  messagesOf,
  registerOwnerNode,
  runActionAs,
  type OwnerNode,
  type V3Payload,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { deriveNativeGroups, nativeGroupKeyOf } from "@/lib/orca/native-groups";
import { leaveChat, renameGroupChat } from "@/app/(app)/messages/actions";
import { POST as sessionReplyRoute } from "@/app/api/orca/sessions/[id]/reply/route";

const GROUP_NAME = "开发组";

let owner: V5User;
let grantee: V5User;
let outsider: V5User;
let node: OwnerNode;

async function ownerGroups(name = GROUP_NAME) {
  const res = await conversationsOf(owner);
  assert.equal(res.status, 200, res.text);
  return res.body.conversations.filter((c) => c.type === "GROUP" && c.name === name);
}

async function resync(edit: (payload: V3Payload) => void) {
  const payload = JSON.parse(JSON.stringify(node.payload)) as V3Payload;
  edit(payload);
  const res = await node.bridge.sync(payload);
  assert.equal(res.status, 200, res.text);
}

before(async () => {
  await enableOrcaAndPms();
  owner = await createUser("群组所有者");
  grantee = await createUser("群组被授权人");
  outsider = await createUser("群外成员");
  node = await registerOwnerNode(owner, { botGroupChats: true });
  await grantAs(owner, node.bots.mimo.id, grantee, "MANAGE");
});

describe("#12 归并规则（纯函数）", () => {
  it("有群工作区 key 用 ws:<key>，否则用群名；都没有不算群组", () => {
    assert.deepEqual(nativeGroupKeyOf({ workspaceKey: "group-dev", groupName: "开发组" }), { groupKey: "ws:group-dev", name: "开发组" });
    assert.deepEqual(nativeGroupKeyOf({ workspaceKey: null, groupName: "  测试  组 " }), { groupKey: "name:测试 组", name: "测试 组" });
    assert.equal(nativeGroupKeyOf({ workspaceKey: "", groupName: "" }), null);
  });

  it("多个 Bot 上报的同一群组只出现一次；非群会话与缺 Bot 的会话忽略；groups 段与 sessions 取并集", () => {
    const groups = deriveNativeGroups(
      [
        { orcaSessionId: "g0", orcaBotId: "b0", chatKind: "group", groupName: "开发组", workspaceKey: "ws1" },
        { orcaSessionId: "g1", orcaBotId: "b1", chatKind: "group", groupName: "开发组", workspaceKey: "ws1" },
        { orcaSessionId: "t0", orcaBotId: "b0", chatKind: "topic", groupName: null, workspaceKey: "ws1" },
        { orcaSessionId: "g2", orcaBotId: null, chatKind: "group", groupName: "开发组", workspaceKey: "ws1" },
      ],
      [{ workspaceKey: "ws1", name: "开发组", members: [{ orcaBotId: "b2", orcaSessionId: "g3" }, { orcaBotId: "b1", orcaSessionId: "g1" }] }],
    );
    assert.equal(groups.length, 1);
    assert.equal(groups[0].groupKey, "ws:ws1");
    assert.deepEqual(groups[0].members.map((m) => m.orcaSessionId).sort(), ["g0", "g1", "g3"]);
  });
});

describe("#12 同步落库", () => {
  it("重复同步幂等：仍只有一个群聊，不重复写系统消息；成员 = 所有者 + 4 个成员 Bot", async () => {
    const [group] = await ownerGroups();
    assert.ok(group);
    const before = (await messagesOf(owner, group.id)).body.messages.length;
    await resync(() => {});
    const after = await ownerGroups();
    assert.equal(after.length, 1);
    assert.equal(after[0].id, group.id);
    assert.equal((await messagesOf(owner, group.id)).body.messages.length, before);
    const detail = await conversationOf(owner, group.id);
    assert.equal(detail.status, 200, detail.text);
    assert.ok(detail.body.conversation.orcaGroup, "DTO 标注为 Orca 原生群聊");
    const ids = new Set((detail.body.members ?? []).map((m) => m.id));
    assert.ok(ids.has(owner.id));
    for (const bot of Object.values(node.bots)) assert.ok(ids.has(bot.virtualUserId), `${bot.name} 应在群成员里`);
  });

  it("Orca 侧群名变化（工作区 key 不变）：同一个群聊改名，不新建", async () => {
    const [group] = await ownerGroups();
    await resync((p) => {
      for (const s of p.sessions) if (s.orcaSessionId.startsWith("bot-group-member-")) s.groupName = "研发组";
    });
    assert.equal((await ownerGroups()).length, 0);
    const renamed = await ownerGroups("研发组");
    assert.equal(renamed.length, 1);
    assert.equal(renamed[0].id, group.id);
    await resync(() => {});
    assert.equal((await ownerGroups()).length, 1, "改回原名");
  });

  it("同一所有者的第二个节点上报同一群工作区：并入同一个群聊", async () => {
    const [group] = await ownerGroups();
    const second = await registerOwnerNode(owner, { botGroupChats: true });
    assert.equal((await ownerGroups()).length, 1);
    const ids = new Set(((await conversationOf(owner, group.id)).body.members ?? []).map((m) => m.id));
    for (const bot of Object.values(second.bots)) assert.ok(ids.has(bot.virtualUserId), "第二个节点的成员 Bot 也入群");
    const groupRows = await db.orcaNativeGroup.count({ where: { ownerUserId: owner.id } });
    assert.equal(groupRows, 1);
  });
});

describe("#12 所有者独占", () => {
  it("强行插入的成员行不构成可见性：被授权人列表里没有、直取 404", async () => {
    const [group] = await ownerGroups();
    await db.conversationMember.create({ data: { conversationId: group.id, userId: grantee.id } });
    try {
      const list = await conversationsOf(grantee);
      assert.equal(list.body.conversations.some((c) => c.id === group.id), false);
      assert.equal((await conversationOf(grantee, group.id)).status, 404);
      assert.equal((await messagesOf(grantee, group.id)).status, 404);
    } finally {
      await db.conversationMember.delete({ where: { conversationId_userId: { conversationId: group.id, userId: grantee.id } } });
    }
  });

  it("插件关闭：所有者也看不到原生群聊；重新开启后恢复", async () => {
    const [group] = await ownerGroups();
    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    try {
      const list = await conversationsOf(owner);
      assert.equal(list.body.conversations.some((c) => c.id === group.id), false);
      assert.equal((await conversationOf(owner, group.id)).status, 404);
    } finally {
      await enableOrcaAndPms();
    }
    assert.equal((await ownerGroups()).length, 1);
  });

  it("名称与成员由 Orca 同步：OA 里改名、加人、退群一律被拒", async () => {
    const [group] = await ownerGroups();
    const rename = await runActionAs(owner, () => renameGroupChat({ conversationId: group.id, name: "改个名" }));
    assert.equal(rename.ok, false);
    const add = await addGroupMembersAs(owner, group.id, [outsider.id]);
    assert.equal(add.ok, false);
    const leave = await runActionAs(owner, () => leaveChat(group.id));
    assert.equal(leave.ok, false);
    assert.equal((await ownerGroups()).length, 1);
    assert.equal((await conversationOf(outsider, group.id)).status, 404);
  });

  it("Bot 授权不覆盖原生群聊：管理级被授权人能用成员 Bot，却看不到所有者的原生群聊；所有者可经群会话续聊", async () => {
    const [group] = await ownerGroups();
    assert.equal((await conversationOf(grantee, group.id)).status, 404);
    const session = await db.orcaSession.findFirstOrThrow({ where: { botId: node.bots.mimo.id, chatKind: "group" }, select: { id: true } });
    const ok = await callRoute(owner, sessionReplyRoute, { url: `/api/orca/sessions/${session.id}/reply`, params: { id: session.id }, body: { message: "所有者群会话消息" } });
    assert.equal(ok.status, 200, ok.text);
    const claimed = await node.bridge.claim();
    assert.ok(claimed.some((c) => c.commandType === "session.send_message" && c.payload.instruction === "所有者群会话消息"));
  });
});
