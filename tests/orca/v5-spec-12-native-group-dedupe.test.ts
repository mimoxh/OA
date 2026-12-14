// OA × Orca v5 #12「采集 Orca 原生群组并去重为一个 OA 群聊（仅所有者可见）」· 服务端切面：
// 同一所有者的多个 Bot 属于同一 Orca 群组时，所有者的会话列表里只出现一个 OA 群聊；去重键 = 所有者 + 群工作区 key，没有工作区 key 时用群名；
// 其他人（被授权人、超管、普通成员）看不到，直取 404。
// 同步载荷由 v3-fixture 派生：夹具里 4 条 bot-group-member- 群成员会话分别归到 4 个 Bot（Bridge 3.6.0 的 bot_chat + chatKind group 形状）。
import "./setup-db";
import {
  botChats,
  conversationOf,
  conversationsOf,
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

const GROUP_NAME = "开发组";
const NAMED_GROUP = "测试组";

let rt: RealtimeCapture;
let owner: V5User;
let grantee: V5User;
let member: V5User;
let superAdmin: V5User;
let node: OwnerNode;
let namedNode: OwnerNode;

async function ownerGroups(name: string) {
  const res = await conversationsOf(owner);
  assert.equal(res.status, 200, res.text);
  return res.body.conversations.filter((c) => c.type === "GROUP" && c.name === name);
}

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
  owner = await createUser("所有者");
  grantee = await createUser("被授权人");
  member = await createUser("普通成员");
  superAdmin = await createUser("超管", { superAdmin: true });
  node = await registerOwnerNode(owner, { botGroupChats: true });
  await grantAs(owner, node.bots.mimo.id, grantee, "USE");
  // 第二个节点：群成员会话没有群工作区 key，只有群名
  namedNode = await registerOwnerNode(owner, {
    botGroupChats: true,
    transformPayload: (payload) => {
      for (const s of payload.sessions) {
        if (!s.orcaSessionId.startsWith("bot-group-member-")) continue;
        s.workspaceKey = null;
        s.groupName = NAMED_GROUP;
        s.worktreeName = NAMED_GROUP;
        s.title = `${NAMED_GROUP} 合成讨论`;
      }
    },
  });
});

after(async () => {
  await rt.close();
});

describe("#12 前置（现状）", () => {
  it("同步来的群成员会话已挂在各 Bot 名下（所有者在 Bot 话题里看到群组行）", async () => {
    for (const bot of [node.bots.mimo, node.bots.docs]) {
      const res = await botChats(owner, bot.id);
      assert.equal(res.status, 200, res.text);
      assert.ok(res.body.groups.length >= 1, `${bot.name} 应有群组会话`);
    }
  });
});

describe("#12 去重为一个 OA 群聊，仅所有者可见", () => {
  it("4 个 Bot 同属「开发组」：所有者的会话列表里只有一个名为「开发组」的 OA 群聊", { todo: "#12 Orca 原生群组去重" }, async () => {
    assert.equal((await ownerGroups(GROUP_NAME)).length, 1);
  });

  it("没有群工作区 key 时按群名去重：「测试组」也只出现一个 OA 群聊", { todo: "#12 Orca 原生群组去重" }, async () => {
    assert.ok(namedNode);
    assert.equal((await ownerGroups(NAMED_GROUP)).length, 1);
  });

  it("被授权人、超管、普通成员直取该群聊被拒（403 / 404）", { todo: "#12 Orca 原生群组去重" }, async () => {
    const [group] = await ownerGroups(GROUP_NAME);
    assert.ok(group, "所有者应有该 OA 群聊");
    assert.equal((await conversationOf(owner, group.id)).status, 200);
    for (const viewer of [grantee, superAdmin, member]) {
      const res = await conversationOf(viewer, group.id);
      assert.ok([403, 404].includes(res.status), `${viewer.name}：${res.status} ${res.text}`);
    }
  });

  it("被授权人、超管、普通成员的会话列表里没有这些 Orca 原生群聊", async () => {
    for (const viewer of [grantee, superAdmin, member]) {
      const res = await conversationsOf(viewer);
      assert.equal(res.status, 200, res.text);
      assert.equal(res.body.conversations.some((c) => c.name === GROUP_NAME || c.name === NAMED_GROUP), false, viewer.name);
    }
  });
});
