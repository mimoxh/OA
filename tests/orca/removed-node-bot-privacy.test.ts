// OA #165「移除节点后，普通群里不能留下私有 Bot」：
// 移除节点记录会级联删掉 Bot、授权和「虚拟用户 ↔ Bot」映射，虚拟用户的 User 行却留着。成员行、单聊、历史消息只要还指着它，
// 读取面就会把它当成普通同事，把「Orca · 名字」亮给所有人。服务端切面：真实 pair / sync 路由、IM 路由与 Server Action。
// 「修复前留下的残留」直接删节点行来造：旧版移除节点（停用虚拟用户）和更早的 deleteBridgeNode（不停用）留下的就是这个样子。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  addGroupMembersAs,
  assertNoLeak,
  botMarkers,
  callRoute,
  conversationOf,
  conversationsOf,
  createGroupAs,
  createUser,
  deleteGrant,
  enableOrcaAndPms,
  eventsFor,
  grantAs,
  messageDoc,
  messagesOf,
  mustSucceed,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  runActionAs,
  seedProject,
  seedProjectBinding,
  sendImMessage,
  type OwnerBot,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { leaveChat, openBizGroup, openDirect, removeChatMember, sendMessage, toggleMessageReaction, transferChatOwner } from "@/app/(app)/messages/actions";
import { createTaskFromMessage } from "@/app/(app)/messages/task-actions";
import { removeRevokedNodeAction, revokeNodeAction } from "@/app/(app)/orca/actions";
import { deleteProject } from "@/app/(app)/pms/actions";
import { GET as receiptsRoute } from "@/app/api/im/conversations/[id]/receipts/route";
import { GET as groupSearchRoute } from "@/app/api/im/conversations/[id]/search/route";
import { GET as threadRoute } from "@/app/api/im/conversations/[id]/threads/[rootId]/route";
import { GET as searchRoute } from "@/app/api/search/route";
import { executeToolCall, loadToolContext } from "@/lib/ai/tools";
import { db } from "@/lib/db";
import { appendMessage, buildPlainTiptapDoc } from "@/lib/im/service";
import { resolveTaskSources } from "@/lib/im/task-cards";
import type { MessageDTO, MessageSearchHit } from "@/lib/im/types";
import { deleteBridgeNode } from "@/lib/orca/bridge";
import { listMissedPush } from "@/lib/push/missed";

/** 已移除的 Bot 对所有人统一显示的名字 */
const PLACEHOLDER = "Orca Bot";

let rt: RealtimeCapture;

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
});

after(async () => {
  await rt.close();
});

const idsOf = (people: readonly { id: string }[]) => people.map((p) => p.id).sort();
const memberRows = (conversationId: string) => db.conversationMember.findMany({ where: { conversationId }, orderBy: { userId: "asc" } });
const nodeIdOf = async (node: OwnerNode) => (await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: node.installationId }, select: { id: true } })).id;

async function revoke(node: OwnerNode): Promise<void> {
  const nodeId = await nodeIdOf(node);
  mustSucceed(await runActionAs(node.owner, () => revokeNodeAction(nodeId)), "吊销节点");
}

async function remove(node: OwnerNode): Promise<void> {
  const nodeId = await nodeIdOf(node);
  mustSucceed(await runActionAs(node.owner, () => removeRevokedNodeAction(nodeId)), "移除节点记录");
}

/** 修复前移除节点留下的库：节点、Bot、映射、授权都没了，虚拟用户和它的成员行还在 */
async function removeTheOldWay(node: OwnerNode, deactivate: boolean): Promise<void> {
  await db.orcaBridgeNode.delete({ where: { id: await nodeIdOf(node) } });
  if (deactivate) await db.user.updateMany({ where: { id: { in: Object.values(node.bots).map((b) => b.virtualUserId) } }, data: { active: false } });
}

type Room = {
  owner: V5User;
  grantee: V5User;
  groupOwner: V5User;
  member: V5User;
  superAdmin: V5User;
  humans: V5User[];
  node: OwnerNode;
  /** 要移除的那台机器上、已经在群里的两只 Bot：所有者拉的 mimo、被授权人拉的 docs */
  gone: [OwnerBot, OwnerBot];
  /** 所有者另一台机器上的 Bot，也在群里 */
  kept: OwnerBot;
  groupId: string;
  /** 普通成员发的一条公开消息 */
  seq: number;
};

/** 普通群：所有者两台机器上的 Bot 都在里面；群主、普通成员和超管看不到任何一只 */
async function openRoom(name: string): Promise<Room> {
  const owner = await createUser("所有者");
  const grantee = await createUser("被授权人");
  const groupOwner = await createUser("群主");
  const member = await createUser("普通成员");
  const superAdmin = await createUser("超管", { superAdmin: true });
  const node = await registerOwnerNode(owner);
  const kept = (await registerOwnerNode(owner)).bots.mimo;
  const { mimo, docs } = node.bots;
  await grantAs(owner, docs.id, grantee, "USE");
  const groupId = mustSucceed(await createGroupAs(groupOwner, name, [owner, grantee, member, superAdmin]), "建群").conversationId;
  mustSucceed(await addGroupMembersAs(owner, groupId, [mimo.virtualUserId, kept.virtualUserId]), "所有者拉 Bot 进群");
  mustSucceed(await addGroupMembersAs(grantee, groupId, [docs.virtualUserId]), "被授权人拉 Bot 进群");
  const { seq } = mustSucceed(await sendImMessage(member, groupId, messageDoc("大家好")), "发公开消息");
  return { owner, grantee, groupOwner, member, superAdmin, humans: [owner, grantee, groupOwner, member, superAdmin], node, gone: [mimo, docs], kept, groupId, seq };
}

/** 以 viewer 的身份调用 AI 助手的只读工具 */
async function aiTool<T>(viewer: V5User, name: string, args: Record<string, unknown>): Promise<T> {
  const ctx = await loadToolContext(db, viewer.id);
  assert.ok(ctx);
  const res = await executeToolCall({ id: "call", type: "function", function: { name, arguments: JSON.stringify(args) } }, [name], ctx);
  assert.ok(res.ok, JSON.stringify(res.result));
  return res.result as T;
}

/** viewer 用 q 搜：群内搜索、全局搜索、AI 搜消息 */
async function searchAs(viewer: V5User, groupId: string, q: string) {
  const query = encodeURIComponent(q);
  const inGroup = await callRoute<{ items: MessageSearchHit[] }>(viewer, groupSearchRoute, { url: `/api/im/conversations/${groupId}/search?q=${query}`, params: { id: groupId } });
  const global = await callRoute<{ results: { id: string; type: string; subtitle?: string }[] }>(viewer, searchRoute, { url: `/api/search?q=${query}` });
  assert.deepEqual([inGroup.status, global.status], [200, 200], inGroup.text + global.text);
  const ai = await aiTool<{ items: { messageId: string; sender: string }[] }>(viewer, "im_search_messages", { query: q });
  return { inGroup: inGroup.body.items, global: global.body.results, ai: ai.items };
}

/** 搜 q 命中的消息，三个入口合在一起 */
async function messageHits(viewer: V5User, groupId: string, q: string) {
  const { inGroup, global, ai } = await searchAs(viewer, groupId, q);
  return [...inGroup, ...global.filter((r) => r.type === "message"), ...ai];
}

/** viewer 在这个群里能读到的全部内容：详情、会话列表、消息、回执、AI 列出的会话，以及按 queries 搜到的 */
async function seenBy(viewer: V5User, room: Pick<Room, "groupId" | "seq">, queries: readonly string[] = []) {
  const detail = await conversationOf(viewer, room.groupId);
  const list = await conversationsOf(viewer);
  const messages = await messagesOf(viewer, room.groupId);
  const receipts = await callRoute<{ read: { id: string }[]; unread: { id: string }[] }>(viewer, receiptsRoute, {
    url: `/api/im/conversations/${room.groupId}/receipts?seq=${room.seq}`,
    params: { id: room.groupId },
  });
  const found = [];
  for (const q of queries) found.push(await searchAs(viewer, room.groupId, q));
  for (const res of [detail, list, messages, receipts]) assert.equal(res.status, 200, res.text);
  const members = detail.body.members ?? [];
  const row = list.body.conversations.find((c) => c.id === room.groupId);
  assert.deepEqual([detail.body.conversation.memberCount, row?.memberCount], [members.length, members.length], `${viewer.name}：两处成员数都等于成员列表的人数`);
  return {
    members: idsOf(members),
    receipts: idsOf([...receipts.body.read, ...receipts.body.unread]),
    everything: [detail.body, list.body, messages.body, receipts.body, await aiTool(viewer, "im_list_conversations", {}), ...found],
  };
}

describe("#165 普通群", () => {
  it("吊销节点：成员行、各人看到的成员都不变，也不推送", async () => {
    const room = await openRoom("吊销群");
    const [mimo, docs] = room.gone;
    const rows = await memberRows(room.groupId);
    rt.drain();
    await revoke(room.node);
    await rt.settle();
    assert.deepEqual(rt.drain(), []);
    assert.deepEqual(await memberRows(room.groupId), rows);
    const botsFor = new Map([[room.owner, [mimo, docs, room.kept]], [room.grantee, [docs]]]);
    for (const viewer of room.humans) {
      assert.deepEqual((await seenBy(viewer, room)).members, [...idsOf(room.humans), ...(botsFor.get(viewer) ?? []).map((b) => b.virtualUserId)].sort(), viewer.name);
    }
  });

  it("移除节点记录：它的 Bot 退出群聊，谁都读不到它；真人和另一台机器的 Bot 原样保留，只通知原来看得到它的人", async () => {
    const room = await openRoom("移除群");
    const [mimo, docs] = room.gone;
    const ASK = "私下问一句预算";
    const REPLY = "预算还够用三个月";
    mustSucceed(await sendImMessage(room.owner, room.groupId, messageDoc(ASK, [{ id: mimo.virtualUserId, label: mimo.name }])), "在群里私下问 Bot");
    const cmd = await room.node.bridge.next((c) => JSON.stringify(c.payload).includes(ASK));
    assert.ok(cmd, "Bridge 应领取到发往 Bot 的指令");
    assert.equal((await room.node.bridge.complete(cmd.id, { replyText: REPLY })).status, 200);
    const rows = await memberRows(room.groupId);
    await revoke(room.node);

    rt.drain();
    await remove(room.node);
    await rt.settle();
    const pushes = rt.drain();

    const goneIds = room.gone.map((b) => b.virtualUserId);
    assert.deepEqual(await memberRows(room.groupId), rows.filter((m) => !goneIds.includes(m.userId)), "只少了被移除节点的 Bot");
    assert.deepEqual((await db.orcaGroupBotMember.findMany({ where: { conversationId: room.groupId } })).map((m) => m.botId), [room.kept.id], "另一台机器的 Bot 仍在群里");
    assert.deepEqual([...recipientsOf(pushes)].sort(), idsOf([room.owner, room.grantee]), "看不到 Bot 的人收不到任何推送");
    for (const viewer of [room.owner, room.grantee]) {
      assert.ok(eventsFor(pushes, viewer.id).some((e) => e.includes("conversation.updated") && e.includes(room.groupId)), `${viewer.name} 收到群成员刷新`);
    }
    for (const viewer of room.humans) {
      const seen = await seenBy(viewer, room, [mimo.name, docs.name, ASK, REPLY]);
      assertNoLeak(seen.everything, [...room.gone.flatMap(botMarkers), ASK, REPLY], `${viewer.name} 读到的内容`);
      assert.deepEqual(seen.members, [...idsOf(room.humans), ...(viewer === room.owner ? [room.kept.virtualUserId] : [])].sort(), viewer.name);
      assert.deepEqual(seen.receipts, idsOf(room.humans.filter((h) => h !== room.member)), `${viewer.name} 看到的已读回执只有真人`);
    }
  });

  it("deleteBridgeNode 走同一步清理", async () => {
    const room = await openRoom("彻底删除群");
    const goneIds = room.gone.map((b) => b.virtualUserId);
    const rows = await memberRows(room.groupId);
    await deleteBridgeNode(db, await actorOf(room.owner), await nodeIdOf(room.node));
    assert.deepEqual(await memberRows(room.groupId), rows.filter((m) => !goneIds.includes(m.userId)));
  });
});

describe("#165 和被移除 Bot 的单聊", () => {
  it("移除节点记录后对所有人消失：所有者、被授权人，以及早就被收回授权的人；和同事的单聊不受影响", async () => {
    const owner = await createUser("所有者");
    const grantee = await createUser("被授权人");
    const former = await createUser("被收回授权的人");
    const colleague = await createUser("同事");
    const node = await registerOwnerNode(owner);
    const bot = node.bots.mimo;
    for (const user of [grantee, former]) await grantAs(owner, bot.id, user, "USE");
    const openWith = async (user: V5User, peerId: string) => mustSucceed(await runActionAs(user, () => openDirect(peerId)), "打开单聊").conversationId;
    const chats: [V5User, string][] = [];
    for (const user of [owner, grantee, former]) chats.push([user, await openWith(user, bot.virtualUserId)]);
    const withColleague = await openWith(owner, colleague.id);
    mustSucceed(await deleteGrant(owner, bot.id, former.id), "收回授权");
    const lists = async () => Promise.all(chats.map(async ([user, id]) => (await conversationsOf(user)).body.conversations.some((c) => c.id === id)));
    assert.deepEqual(await lists(), [true, true, false], "移除前：被收回授权的人已经看不到");

    await revoke(node);
    await remove(node);
    assert.deepEqual(await lists(), [false, false, false]);
    for (const [user, id] of chats) {
      assertNoLeak([(await conversationsOf(user)).body, await aiTool(user, "im_list_conversations", {})], botMarkers(bot), `${user.name} 的会话列表`);
      assert.equal((await conversationOf(user, id)).status, 404, `${user.name} 打不开`);
      assert.equal((await sendImMessage(user, id, messageDoc("还在吗"))).ok, false, `${user.name} 发不出消息`);
    }
    assert.equal((await conversationOf(owner, withColleague)).status, 200);
    assert.ok((await conversationsOf(owner)).body.conversations.some((c) => c.id === withColleague), "和同事的单聊还在");
  });
});

describe("#165 修复前留下的残留成员行", () => {
  for (const deactivate of [true, false]) {
    it(`虚拟用户${deactivate ? "已停用" : "没停用"}：不用迁移，成员列表、成员数、回执、搜索和历史消息里都没有它；停用的同事和已删除的 Webhook 机器人照常显示`, async () => {
      const room = await openRoom("残留群");
      const [mimo, docs] = room.gone;
      const { roleId } = await db.user.findUniqueOrThrow({ where: { id: room.member.id }, select: { roleId: true } });
      const others = [
        await db.user.create({ data: { email: `left-${deactivate}@v5.example.invalid`, name: "离职的同事", passwordHash: "x", roleId, active: false } }),
        // 真人账号：邮箱碰巧长得像 Orca 虚拟用户
        await db.user.create({ data: { email: `orca-bot-human-${deactivate}@orca.bot.invalid`, name: "邮箱特别的同事", passwordHash: "x", roleId, active: false } }),
        // 删除 Webhook / AI 机器人后影子账号也是停用的机器人，但它在群里本来就对所有人可见
        await db.user.create({ data: { email: `bot-gone-${deactivate}@webhook.bot.invalid`, name: "旧通知机器人", passwordHash: "x", roleId, active: false, isBot: true } }),
      ];
      await db.conversationMember.createMany({ data: others.map((u) => ({ conversationId: room.groupId, userId: u.id })) });
      // 发送人是 Bot 却没有支线标记的消息：现在的代码不会在普通群里写出这种行，库里万一有也不能露名字
      const text = "没有支线标记的旧答复";
      await appendMessage(db, { conversationId: room.groupId, senderId: mimo.virtualUserId, type: "TEXT", content: buildPlainTiptapDoc(text), text });

      await removeTheOldWay(room.node, deactivate);
      const goneIds = room.gone.map((b) => b.virtualUserId);
      assert.equal((await memberRows(room.groupId)).filter((m) => goneIds.includes(m.userId)).length, 2, "前提：残留行还在库里");

      const visible = [...idsOf(room.humans), ...idsOf(others)];
      for (const viewer of room.humans) {
        const seen = await seenBy(viewer, room, [mimo.name, docs.name, text]);
        assertNoLeak(seen.everything, room.gone.flatMap(botMarkers), `${viewer.name} 读到的内容`);
        assert.ok(JSON.stringify(seen.everything).includes(text), "历史正文保留");
        assert.deepEqual(await messageHits(viewer, room.groupId, mimo.name), [], `${viewer.name} 搜名字：命中一条「Orca Bot」等于说出它是谁`);
        assert.deepEqual(seen.members, [...visible, ...(viewer === room.owner ? [room.kept.virtualUserId] : [])].sort(), viewer.name);
        assert.deepEqual(seen.receipts, visible.filter((id) => id !== room.member.id).sort(), `${viewer.name} 看到的已读回执`);
      }
    });
  }

  it("群主当时把它当同事移出群聊、把群转让给它，留下的系统消息里换成「Orca Bot」；名字也以 Orca 开头的同事照常显示", async () => {
    const room = await openRoom("系统消息群");
    const [mimo, docs] = room.gone;
    const nameOf = async (id: string) => (await db.user.findUniqueOrThrow({ where: { id }, select: { name: true } })).name;
    const lines = (first: string, second: string) => [`${room.groupOwner.name} 将 Orca 顾问 移出群聊`, `${room.groupOwner.name} 将群主转让给 ${first}`, `${room.groupOwner.name} 将 ${second} 移出群聊`];
    const stored = lines(await nameOf(mimo.virtualUserId), await nameOf(docs.virtualUserId));
    const { roleId } = await db.user.findUniqueOrThrow({ where: { id: room.member.id }, select: { roleId: true } });
    await db.user.create({ data: { email: "consultant@v5.example.invalid", name: "Orca 顾问", passwordHash: "x", roleId, active: false } });
    await removeTheOldWay(room.node, true);
    for (const text of stored) await appendMessage(db, { conversationId: room.groupId, senderId: null, type: "SYSTEM", content: { text }, text });

    const expected = lines(PLACEHOLDER, PLACEHOLDER);
    for (const viewer of room.humans) {
      const system = (await messagesOf(viewer, room.groupId)).body.messages.slice(-stored.length);
      assert.deepEqual(system.map((m) => m.text), expected, viewer.name);
      assert.deepEqual(system.map((m) => (m.content as { text: string }).text), expected, viewer.name);
      assert.equal((await conversationsOf(viewer)).body.conversations.find((c) => c.id === room.groupId)?.lastMessage?.text, expected.at(-1), viewer.name);
      const read = await aiTool<{ messages: { text: string }[] }>(viewer, "im_read_messages", { conversationId: room.groupId });
      assert.deepEqual(read.messages.slice(-stored.length).map((m) => m.text), expected, viewer.name);
      assert.deepEqual(await messageHits(viewer, room.groupId, docs.name), [], `${viewer.name} 搜名字`);
    }
  });

  it("群主不能移出它、不能把群转让给它，公开系统消息里也不出现它的名字；最后一个真人照样能退群解散", async () => {
    const room = await openRoom("群管理");
    const [mimo] = room.gone;
    await removeTheOldWay(room.node, true);
    for (const action of [removeChatMember, transferChatOwner]) {
      const res = await runActionAs(room.groupOwner, () => action({ conversationId: room.groupId, userId: mimo.virtualUserId }));
      assert.equal(res.ok ? "成功" : res.error, "成员不在群聊中", action.name);
    }
    assertNoLeak((await messagesOf(room.member, room.groupId)).body, botMarkers(mimo), "群消息");
    for (const user of room.humans.filter((h) => h !== room.groupOwner)) mustSucceed(await runActionAs(user, () => leaveChat(room.groupId)), `${user.name} 退群`);
    mustSucceed(await runActionAs(room.groupOwner, () => leaveChat(room.groupId)), "最后一个真人退群");
    assert.equal(await db.conversation.count({ where: { id: room.groupId } }), 0, "群随之解散");
  });
});

const ANSWER = "构建全部通过";

/** 项目群里 @Bot、Bot 在话题里公开答复；之后项目被删、节点被移除（话题绑定随项目删除，节点这时才移得掉），群和历史还在 */
async function projectGroupAfterRemoval() {
  const owner = await createUser("所有者");
  const asker = await createUser("提问的同事");
  const reader = await createUser("围观的同事");
  const superAdmin = await createUser("超管", { superAdmin: true });
  const node = await registerOwnerNode(owner);
  const bot = node.bots.mimo;
  const project = await seedProject(owner, [{ user: asker, role: "member" }, { user: reader, role: "member" }]);
  await seedProjectBinding(project, node);
  mustSucceed(await addBotMember(owner, project.id, bot.id), "把 Bot 拉进项目");
  await db.projectOrcaBot.updateMany({ where: { projectId: project.id, botId: bot.id }, data: { allowProjectIm: true } });
  const groupId = mustSucceed(await runActionAs(owner, () => openBizGroup({ bizType: "project", bizId: project.id })), "打开项目群").conversationId;
  const root = mustSucceed(await sendImMessage(asker, groupId, messageDoc("构建怎么样了", [{ id: bot.virtualUserId, label: "助手" }])), "在项目群里 @Bot");
  const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes("构建怎么样了"));
  assert.ok(cmd, "Bridge 应领取到项目群话题的指令");
  assert.equal((await node.bridge.complete(cmd.id, { replyText: ANSWER })).status, 200);
  const said = await db.message.findFirstOrThrow({ where: { conversationId: groupId, senderId: bot.virtualUserId } });
  mustSucceed(await runActionAs(superAdmin, () => deleteProject(project.id)), "删除项目");
  await revoke(node);
  await remove(node);
  return { owner, asker, reader, bot, groupId, rootId: root.id, saidId: said.id };
}

describe("#165 项目群里公开答复过的 Bot", () => {
  it("项目删掉、节点移除后，静默进群的 Bot 也退出", async () => {
    const { owner, asker, reader, groupId } = await projectGroupAfterRemoval();
    const humans = idsOf([owner, asker, reader]);
    assert.deepEqual(idsOf((await conversationOf(reader, groupId)).body.members ?? []), humans);
    assert.deepEqual((await memberRows(groupId)).map((m) => m.userId), humans);
  });

  it("它的答复保留正文，每个读取面都只叫它「Orca Bot」", async () => {
    const { asker, reader, bot, groupId, rootId, saidId } = await projectGroupAfterRemoval();
    const isSaid = (m: { id: string }) => m.id === saidId;

    const detail = (await conversationOf(reader, groupId)).body;
    const list = (await conversationsOf(reader)).body;
    const messages = (await messagesOf(reader, groupId)).body;
    const thread = (await callRoute<{ messages: MessageDTO[] }>(reader, threadRoute, { url: `/api/im/conversations/${groupId}/threads/${rootId}`, params: { id: groupId, rootId } })).body;
    const found = await searchAs(reader, groupId, ANSWER);
    const aiRead = await aiTool<{ messages: { id: string; sender: string }[] }>(reader, "im_read_messages", { conversationId: groupId, threadRootId: rootId });
    const missed = await listMissedPush(reader.id, new Date(Date.now() - 60 * 60_000));
    const { taskId } = mustSucceed(await runActionAs(asker, () => createTaskFromMessage({ conversationId: groupId, messageId: saidId, title: "记录构建结果", sendCard: false })), "把答复转成任务");
    const source = (await resolveTaskSources(db, await actorOf(asker), [taskId]))[taskId];
    const quote = mustSucceed(
      await runActionAs(reader, () => sendMessage({ conversationId: groupId, clientMsgId: "quote", content: messageDoc("收到"), replyToId: saidId, threadRootId: rootId })),
      "引用它的答复",
    );
    rt.drain();
    mustSucceed(await runActionAs(asker, () => toggleMessageReaction({ messageId: saidId, emoji: "👍" })), "给它的答复点赞");
    await rt.settle();
    const pushes = rt.drain().map((p) => p.event as { type: string; message?: MessageDTO });

    assert.equal(detail.conversation.lastMessage?.text, ANSWER, "正文保留");
    const shown = {
      会话详情: detail.conversation.lastMessage?.senderName,
      会话列表: list.conversations.find((c) => c.id === groupId)?.lastMessage?.senderName,
      话题参与人: messages.messages.find((m) => m.id === rootId)?.threadParticipants.map((p) => p.name).join("、"),
      话题回复: thread.messages.find(isSaid)?.sender?.name,
      引用: quote.replyTo?.senderName,
      实时事件: pushes.find((e) => e.type === "message.updated")?.message?.sender?.name,
      群内搜索: found.inGroup.find(isSaid)?.sender?.name,
      全局搜索: found.global.find(isSaid)?.subtitle?.split(" · 项目 · ")[0],
      AI读消息: aiRead.messages.find(isSaid)?.sender,
      AI搜消息: found.ai.find((m) => m.messageId === saidId)?.sender,
      手机补推: missed.find((n) => n.conversationId === groupId)?.body.replace(/^\[\d+ ?条\] ?/, "").split("：")[0],
      任务来源: source.state === "ok" ? source.senderName : source.state,
    };
    assert.deepEqual(shown, Object.fromEntries(Object.keys(shown).map((surface) => [surface, PLACEHOLDER])));
    assertNoLeak([detail, list, messages, thread, found, aiRead, missed, source, quote, pushes], [bot.id, bot.name, bot.orcaBotId], "围观的同事读到的内容");
    assert.deepEqual(await messageHits(reader, groupId, bot.name), [], "搜它的名字找不出它说过的话");
  });
});

describe("#165 Orca 原生群聊", () => {
  it("只有所有者看得到的历史里，照旧显示是哪只 Bot 说的", async () => {
    const owner = await createUser("所有者");
    const node = await registerOwnerNode(owner, { botGroupChats: true });
    const bot = node.bots.mimo;
    const { conversationId } = await db.orcaNativeGroup.findFirstOrThrow({ where: { members: { some: { botId: bot.id } } }, select: { conversationId: true } });
    const text = "原生群里的答复";
    await appendMessage(db, { conversationId, senderId: bot.virtualUserId, type: "TEXT", content: buildPlainTiptapDoc(text), text });
    await revoke(node);
    await remove(node);
    const message = (await messagesOf(owner, conversationId)).body.messages.find((m) => m.text === text);
    assert.ok(message?.sender?.name.includes(bot.name), `实际：${message?.sender?.name}`);
    const row = (await conversationsOf(owner)).body.conversations.find((c) => c.id === conversationId);
    assert.ok(row?.lastMessage?.senderName?.includes(bot.name), `实际：${row?.lastMessage?.senderName}`);
  });
});
