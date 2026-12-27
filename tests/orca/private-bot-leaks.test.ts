// OA #166「私有 Bot 的三处隐私泄露」：
// 1. 移除节点后，私密支线里的附件变成群里谁都能打开；
// 2. Bot 处理消息时，运行态（「正在思考」）把它的名字和虚拟用户 id 亮给全群；
// 3. 被收回授权的人，在 AI 助手里仍看得到和它的单聊。
// 服务端切面：真实 pair / sync 路由、IM 与任务附件路由、Server Action、AI 工具；推送看投递出口的接收人，重连快照连真的实时服务。
import "./setup-db";
import {
  actorOf,
  addBotMember,
  addGroupMembersAs,
  assertNoLeak,
  botMarkers,
  callRoute,
  conversationsOf,
  createGroupAs,
  createTaskAs,
  createUser,
  deleteGrant,
  enableOrcaAndPms,
  grantAs,
  messageDoc,
  mustSucceed,
  RealtimeCapture,
  recipientsOf,
  registerOwnerNode,
  runActionAs,
  seedProject,
  seedProjectBinding,
  sendImMessage,
  type CapturedPush,
  type OwnerBot,
  type OwnerNode,
  type V5User,
} from "./v5-harness";
import { setSessionUser } from "./v5-session";
import "./css-stub";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import type { ReactElement } from "react";
import { WebSocket } from "ws";
import ChatPage from "@/app/(app)/messages/[id]/page";
import { openBizGroup, openDirect, sendFileMessage, sendMessage } from "@/app/(app)/messages/actions";
import { createTaskFromMessage, shareTaskToChatAction } from "@/app/(app)/messages/task-actions";
import { removeRevokedNodeAction, revokeNodeAction } from "@/app/(app)/orca/actions";
import { GET as conversationsRoute } from "@/app/api/im/conversations/route";
import { GET as conversationRoute } from "@/app/api/im/conversations/[id]/route";
import { GET as threadRoute } from "@/app/api/im/conversations/[id]/threads/[rootId]/route";
import { GET as fileRoute } from "@/app/api/im/files/[id]/route";
import { POST as uploadRoute } from "@/app/api/im/upload/route";
import { POST as webhookTypingRoute } from "@/app/api/im/webhooks/[connectorId]/typing/route";
import { GET as taskAttachmentsRoute, POST as attachToTaskRoute } from "@/app/api/pms/tasks/[taskId]/attachments/route";
import { GET as searchRoute } from "@/app/api/search/route";
import { createAgent, createAgentSchema, createProvider, createProviderSchema } from "@/lib/ai/admin";
import { executeToolCall, loadToolContext } from "@/lib/ai/tools";
import { signScopedToken } from "@/lib/auth/token";
import { db } from "@/lib/db";
import { createWebhookBot } from "@/lib/im/webhook-admin";
import type { BotWorkingState } from "@/lib/im/types";
import { deleteBridgeNode } from "@/lib/orca/bridge";
import { PDF, tempStorage } from "../oa-5tasks/files";
import { waitUntil } from "../wait";

const storage = tempStorage();
let rt: RealtimeCapture;

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
});

after(async () => {
  await db.$disconnect();
  await rt.close();
  storage.cleanup();
});

// ───────────── 场景 ─────────────

type RoomRole = "所有者" | "被授权人" | "群主" | "普通成员" | "超管";
type Room = { people: Record<RoomRole, V5User>; node: OwnerNode; bot: OwnerBot; groupId: string };

const OUTSIDERS = ["群主", "普通成员", "超管"] as const satisfies readonly RoomRole[];
const ids = (...users: V5User[]) => users.map((u) => u.id).sort();
const nodeIdOf = async (node: OwnerNode) => (await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: node.installationId }, select: { id: true } })).id;

/** 普通群：所有者把私有 Bot 拉了进来，被授权人也看得到它；群主、普通成员和超管看不到 */
async function openRoom(name: string): Promise<Room> {
  const people = {
    所有者: await createUser("所有者"),
    被授权人: await createUser("被授权人"),
    群主: await createUser("群主"),
    普通成员: await createUser("普通成员"),
    超管: await createUser("超管", { superAdmin: true }),
  };
  const node = await registerOwnerNode(people.所有者);
  const bot = node.bots.mimo;
  await grantAs(people.所有者, bot.id, people.被授权人, "USE");
  const groupId = mustSucceed(await createGroupAs(people.群主, name, [people.所有者, people.被授权人, people.普通成员, people.超管]), "建群").conversationId;
  mustSucceed(await addGroupMembersAs(people.所有者, groupId, [bot.virtualUserId]), "所有者拉 Bot 进群");
  return { people, node, bot, groupId };
}

let seq = 0;
const nextId = () => `leak-${(seq += 1)}`;

/** 在群里 @ Bot；给出 threadRootId 时在那条消息的话题里问 */
async function askBot(user: V5User, conversationId: string, bot: OwnerBot, text: string, threadRootId?: string) {
  const content = messageDoc(text, [{ id: bot.virtualUserId, label: bot.name }]);
  return mustSucceed(await runActionAs(user, () => sendMessage({ conversationId, clientMsgId: nextId(), content, threadRootId })), "@ Bot");
}

/** Bridge 领走包含 text 的指令 */
async function claim(node: OwnerNode, text: string): Promise<string> {
  const cmd = await node.bridge.next((c) => JSON.stringify(c.payload).includes(text));
  assert.ok(cmd, `Bridge 应领取到「${text}」`);
  return cmd.id;
}

async function answer(node: OwnerNode, text: string, replyText = "收到"): Promise<void> {
  const res = await node.bridge.complete(await claim(node, text), { replyText });
  assert.equal(res.status, 200, res.text);
}

async function revoke(node: OwnerNode): Promise<void> {
  const nodeId = await nodeIdOf(node);
  mustSucceed(await runActionAs(node.owner, () => revokeNodeAction(nodeId)), "吊销节点");
}

async function remove(node: OwnerNode): Promise<void> {
  const nodeId = await nodeIdOf(node);
  mustSucceed(await runActionAs(node.owner, () => removeRevokedNodeAction(nodeId)), "移除节点记录");
}

// ───────────── 1. 私密支线里的附件 ─────────────

type SentFile = { attachmentId: string; messageId: string };

/** 经上传接口和发送动作发一个文件；回复的是支线消息时，文件也进支线 */
async function sendFile(user: V5User, conversationId: string, filename: string, replyToId?: string): Promise<SentFile> {
  const form = new FormData();
  form.set("conversationId", conversationId);
  form.set("file", new File([PDF], filename, { type: "application/pdf" }));
  setSessionUser(user.id);
  const res = await uploadRoute(new NextRequest("http://127.0.0.1/api/im/upload", { method: "POST", body: form })).finally(() => setSessionUser(null));
  assert.equal(res.status, 200, "上传");
  const { id: attachmentId } = (await res.json()) as { id: string };
  const message = mustSucceed(await runActionAs(user, () => sendFileMessage({ conversationId, attachmentId, clientMsgId: nextId(), replyToId })), "发文件");
  return { attachmentId, messageId: message.id };
}

/** 群里每个人打开这个附件得到的状态码（预览与下载一致） */
async function openedBy(room: Room, { attachmentId }: SentFile): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const [role, user] of Object.entries(room.people)) {
    const [preview, download] = [
      await callRoute(user, fileRoute, { url: `/api/im/files/${attachmentId}`, params: { id: attachmentId } }),
      await callRoute(user, fileRoute, { url: `/api/im/files/${attachmentId}?download=1`, params: { id: attachmentId } }),
    ];
    assert.equal(download.status, preview.status, `${role}：下载与预览`);
    out[role] = preview.status;
  }
  return out;
}

const EVERYONE = { 所有者: 200, 被授权人: 200, 群主: 200, 普通成员: 200, 超管: 200 };
const BRANCH_ONLY = { ...EVERYONE, 群主: 403, 普通成员: 403, 超管: 403 };
/** 授权随 Bot 一起删了，没有人还能被证明看得到支线；上传者自己的文件照常打得开 */
const UPLOADER_ONLY = { ...BRANCH_ONLY, 被授权人: 403 };

describe("#166 私密支线里的附件", () => {
  it("吊销、移除节点前后：看不到支线的群成员（含群主、超管）始终 403，公开附件始终谁都打得开", async () => {
    const room = await openRoom("附件群");
    const { 所有者: owner, 普通成员: member } = room.people;
    const ask = await askBot(owner, room.groupId, room.bot, "帮我看看合同");
    const secret = await sendFile(owner, room.groupId, "合同.pdf", ask.id);
    const shared = await sendFile(member, room.groupId, "通知.pdf");
    await answer(room.node, "帮我看看合同");
    assert.deepEqual([await openedBy(room, secret), await openedBy(room, shared)], [BRANCH_ONLY, EVERYONE], "移除前");
    await revoke(room.node);
    assert.deepEqual([await openedBy(room, secret), await openedBy(room, shared)], [BRANCH_ONLY, EVERYONE], "吊销后");
    await remove(room.node);
    assert.deepEqual([await openedBy(room, secret), await openedBy(room, shared)], [UPLOADER_ONLY, EVERYONE], "移除后");
  });

  it("修复前留下的库：节点早被移除的、支线消息还写在原群里的，都不用迁移；也不能借任务附件或消息转任务绕过去", async () => {
    const room = await openRoom("旧库群");
    const { 所有者: owner, 普通成员: member } = room.people;
    const ask = await askBot(owner, room.groupId, room.bot, "看看这两份");
    const files = [await sendFile(owner, room.groupId, "合同.pdf", ask.id), await sendFile(owner, room.groupId, "报价.pdf", ask.id)];
    // 伴生会话出现之前，支线消息直接写在公开群里
    const inGroup = files[1];
    const { lastSeq } = await db.conversation.update({ where: { id: room.groupId }, data: { lastSeq: { increment: 1 } }, select: { lastSeq: true } });
    await db.message.update({ where: { id: inGroup.messageId }, data: { conversationId: room.groupId, seq: lastSeq, orcaBranchAnchorSeq: null } });
    for (const file of files) assert.deepEqual(await openedBy(room, file), BRANCH_ONLY, "移除前");

    const taskId = mustSucceed(await createTaskAs(member, null, { title: "普通成员自己的任务" }), "建任务").id;
    const bypass = async () => {
      const tried = [];
      for (const file of files) {
        for (const messageId of [file.messageId, null]) {
          const body = { imItems: [{ attachmentId: file.attachmentId, conversationId: room.groupId, messageId }] };
          tried.push((await callRoute(member, attachToTaskRoute, { url: `/api/pms/tasks/${taskId}/attachments`, params: { taskId }, body })).status);
        }
      }
      const converted = await runActionAs(member, () => createTaskFromMessage({ conversationId: room.groupId, messageId: inGroup.messageId, title: "跟进报价" }));
      const { attachments } = (await callRoute<{ attachments: unknown[] }>(member, taskAttachmentsRoute, { url: `/api/pms/tasks/${taskId}/attachments`, params: { taskId } })).body;
      return { 关联到任务: tried, 消息转任务: converted.ok ? "成功" : converted.error, 任务里的附件: attachments };
    };
    const DENIED = { 关联到任务: [404, 422, 404, 422], 消息转任务: "消息不存在", 任务里的附件: [] };
    assert.deepEqual(await bypass(), DENIED, "移除前");

    await db.orcaBridgeNode.delete({ where: { id: await nodeIdOf(room.node) } });
    for (const file of files) assert.deepEqual(await openedBy(room, file), UPLOADER_ONLY, "移除后");
    assert.deepEqual(await bypass(), DENIED, "移除后");
  });

  it("消息里只是提到附件不算发过它：公开消息贴私密附件的地址打不开它，支线里贴公开附件的地址也不会让别人打不开", async () => {
    const room = await openRoom("引用群");
    const { 所有者: owner, 被授权人: grantee, 普通成员: member } = room.people;
    const ask = await askBot(owner, room.groupId, room.bot, "看看合同");
    const secret = await sendFile(owner, room.groupId, "合同.pdf", ask.id);
    const shared = await sendFile(member, room.groupId, "通知.pdf");
    await askBot(owner, room.groupId, room.bot, `对照一下 /api/im/files/${shared.attachmentId}`);
    assert.deepEqual(await openedBy(room, shared), EVERYONE, "支线里提到公开附件");

    await deleteBridgeNode(db, await actorOf(owner), await nodeIdOf(room.node));
    mustSucceed(await sendImMessage(grantee, room.groupId, messageDoc(`原文件在 /api/im/files/${secret.attachmentId}`)), "公开消息里贴地址");
    for (const user of [grantee, owner]) await sendFile(user, room.groupId, `${secret.attachmentId}.pdf`);
    assert.deepEqual(await openedBy(room, secret), UPLOADER_ONLY, "公开消息里提到私密附件");
  });
});

// ───────────── 2. Bot 的运行态 ─────────────

const nameOf = (bot: OwnerBot) => `Orca · ${bot.name}`;

type StatusBody = { botStatuses: BotWorkingState[] };

/** viewer 从每个读取面拿到的运行态：会话列表、会话详情、聊天页首屏；给出话题时还有话题接口 */
async function statusesSeenBy(viewer: V5User, conversationId: string, threadRootId?: string) {
  const list = await callRoute<StatusBody>(viewer, conversationsRoute, { url: "/api/im/conversations" });
  const detail = await callRoute<StatusBody>(viewer, conversationRoute, { url: `/api/im/conversations/${conversationId}`, params: { id: conversationId } });
  setSessionUser(viewer.id);
  const page = (await ChatPage({ params: Promise.resolve({ id: conversationId }), searchParams: Promise.resolve({}) }).finally(() => setSessionUser(null))) as ReactElement<{ initialBotStatuses: BotWorkingState[] }>;
  const seen: Record<string, BotWorkingState[]> = { 会话列表: list.body.botStatuses, 会话详情: detail.body.botStatuses, 聊天页: page.props.initialBotStatuses };
  if (threadRootId) {
    const thread = await callRoute<StatusBody>(viewer, threadRoute, { url: `/api/im/conversations/${conversationId}/threads/${threadRootId}`, params: { id: conversationId, rootId: threadRootId } });
    assert.equal(thread.status, 200, thread.text);
    seen.话题 = thread.body.botStatuses;
  }
  return seen;
}

const namesIn = (seen: Record<string, BotWorkingState[]>) => Object.fromEntries(Object.entries(seen).map(([surface, list]) => [surface, list.map((s) => s.botName).sort()]));
const everySurface = (seen: object, names: string[]) => Object.fromEntries(Object.keys(seen).map((surface) => [surface, [...names].sort()]));

async function assertStatuses(viewer: V5User, at: { conversationId: string; threadRootId?: string }, names: string[], what: string): Promise<void> {
  const seen = await statusesSeenBy(viewer, at.conversationId, at.threadRootId);
  assert.deepEqual(namesIn(seen), everySurface(seen, names), `${what}：${viewer.name}`);
}

/** 执行 fn，返回其间推送出去的运行态事件 */
async function statusPushes(fn: () => Promise<unknown>): Promise<CapturedPush[]> {
  await rt.settle();
  rt.drain();
  await fn();
  await rt.settle();
  return rt.drain().filter((p) => p.event.type === "bot.status");
}

/** 真的实时服务（server/realtime.ts），连本测试的库 */
async function startRealtimeServer() {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const { port } = probe.address() as AddressInfo;
  probe.close();
  await once(probe, "close");
  const child = spawn(process.execPath, ["--import", "tsx", "server/realtime.ts"], {
    cwd: path.resolve(__dirname, "../.."),
    env: { ...process.env, REALTIME_HOST: "127.0.0.1", REALTIME_PORT: String(port), REDIS_URL: "", AI_PROACTIVE_SCHEDULER: "off", ORCA_STALE_NOTIFIER: "off" },
    stdio: ["ignore", "ignore", "inherit"],
  });
  const url = `http://127.0.0.1:${port}`;
  const post = async (pathname: string, init: RequestInit = {}) =>
    fetch(url + pathname, { ...init, headers: { "Content-Type": "application/json", Authorization: `Bearer ${await signScopedToken("rt-publish", null, 60)}` } });
  await waitUntil(async () => child.exitCode !== null || (await fetch(`${url}/health`).then((r) => r.ok, () => false)), "实时服务就绪");
  assert.equal(child.exitCode, null, "实时服务应在运行");

  /** 查询接口给出的运行态里的 Bot 名 */
  const query = async (user: V5User) => ((await (await post(`/bot-status?userId=${user.id}`)).json()) as { items: BotWorkingState[] }).items.map((s) => s.botName);
  return {
    url,
    query,
    /** user 新连上时收到的快照里的 Bot 名 */
    async reconnect(user: V5User): Promise<string[]> {
      const socket = new WebSocket(`${url.replace("http", "ws")}/?token=${await signScopedToken("rt", user.id, 60)}`);
      const events: { type: string; items?: BotWorkingState[] }[] = [];
      socket.on("message", (data) => events.push(JSON.parse(String(data))));
      await once(socket, "open");
      // 连上时的快照先查库再发：同样的查询走一个来回后，它要么已经发出，要么不会发了
      await query(user);
      await post("/publish", { method: "POST", body: JSON.stringify({ userIds: [user.id], event: { type: "probe" } }) });
      await waitUntil(() => events.some((e) => e.type === "probe"), "探针事件");
      socket.close();
      return events.filter((e) => e.type === "bot.status.snapshot").flatMap((e) => e.items ?? []).map((s) => s.botName);
    },
    async stop() {
      child.kill();
      if (child.exitCode === null && child.signalCode === null) await once(child, "exit");
    },
  };
}

describe("#166 Bot 正在处理消息时的运行态", () => {
  it("普通群里私下 @ Bot：只有所有者和被授权人看得到，其他人的接口、页面、推送里都没有它；Webhook 机器人的照常给全群看", async () => {
    const room = await openRoom("运行态群");
    const { 所有者: owner, 被授权人: grantee, 群主: groupOwner } = room.people;
    const hook = await db.$transaction((tx) => createWebhookBot(tx, groupOwner.id, { name: "值班钩子", avatarColor: "#2383e2", outboundUrl: "https://example.com/hook", triggerMode: "mention_only" }));
    mustSucceed(await addGroupMembersAs(groupOwner, room.groupId, [hook.botUserId]), "拉 Webhook 机器人进群");
    const typing = await callRoute(null, webhookTypingRoute, {
      url: `/api/im/webhooks/${hook.connectorId}/typing`,
      params: { connectorId: hook.connectorId },
      headers: { Authorization: `Bearer ${hook.token}` },
      body: { conversationId: room.groupId },
    });
    assert.equal(typing.status, 200, typing.text);

    const at = { conversationId: room.groupId };
    let rootId = "";
    const started = await statusPushes(async () => {
      rootId = (await askBot(owner, room.groupId, room.bot, "第一问")).id;
    });
    assert.deepEqual([...recipientsOf(started)].sort(), ids(owner, grantee), "开始处理：推送的接收人");
    for (const viewer of [owner, grantee]) await assertStatuses(viewer, at, ["值班钩子", nameOf(room.bot)], "开始处理");
    for (const role of OUTSIDERS) {
      const viewer = room.people[role];
      await assertStatuses(viewer, at, ["值班钩子"], "开始处理");
      assertNoLeak(await statusesSeenBy(viewer, room.groupId), [...botMarkers(room.bot), rootId], `${role} 拿到的运行态`);
    }

    // 支线话题里接着问：运行态挂在话题上
    await askBot(grantee, room.groupId, room.bot, "话题里再问", rootId);
    const inThread = (await statusesSeenBy(owner, room.groupId, rootId)).话题;
    assert.deepEqual(inThread.map((s) => s.botName), [nameOf(room.bot)], "所有者在支线话题里看得到");
    for (const role of OUTSIDERS) await assertStatuses(room.people[role], at, ["值班钩子"], "话题里再问");

    const finished = await statusPushes(async () => {
      await answer(room.node, "第一问");
      await answer(room.node, "话题里再问");
    });
    assert.deepEqual([...recipientsOf(finished)].sort(), ids(owner, grantee), "处理结束：推送的接收人");
    for (const viewer of Object.values(room.people)) await assertStatuses(viewer, at, ["值班钩子"], "处理结束");
  });

  it("项目群话题里公开 @ Bot：开始、进度、答复、失败每次推送都只给看得到它的成员，提问的人和超管也不例外", async () => {
    const owner = await createUser("所有者");
    const grantee = await createUser("被授权人");
    const asker = await createUser("提问的同事");
    const superAdmin = await createUser("超管", { superAdmin: true });
    const node = await registerOwnerNode(owner);
    const bot = node.bots.mimo;
    await grantAs(owner, bot.id, grantee, "USE");
    const project = await seedProject(owner, [grantee, asker, superAdmin].map((user) => ({ user, role: "member" as const })));
    await seedProjectBinding(project, node);
    mustSucceed(await addBotMember(owner, project.id, bot.id), "把 Bot 拉进项目");
    await db.projectOrcaBot.updateMany({ where: { projectId: project.id, botId: bot.id }, data: { allowProjectIm: true } });
    const conversationId = mustSucceed(await runActionAs(owner, () => openBizGroup({ bizType: "project", bizId: project.id })), "打开项目群").conversationId;

    let threadRootId = "";
    let cmdId = "";
    const steps: Record<string, () => Promise<unknown>> = {
      开始处理: async () => {
        threadRootId = (await askBot(asker, conversationId, bot, "构建怎么样了")).id;
      },
      进度: async () => {
        cmdId = await claim(node, "构建怎么样了");
        return node.bridge.progress(cmdId, { statusText: "正在读构建日志" });
      },
      答复: () => node.bridge.complete(cmdId, { replyText: "构建全部通过" }),
      再次开始: () => askBot(asker, conversationId, bot, "发布了吗", threadRootId),
      失败: async () => node.bridge.fail(await claim(node, "发布了吗"), { error: "主机断开" }),
    };
    const running = new Set(["开始处理", "进度", "再次开始"]);
    for (const [step, run] of Object.entries(steps)) {
      const pushes = await statusPushes(run);
      assert.deepEqual([...recipientsOf(pushes)].sort(), ids(owner, grantee), `${step}：推送的接收人`);
      for (const viewer of [owner, grantee]) await assertStatuses(viewer, { conversationId, threadRootId }, running.has(step) ? [nameOf(bot)] : [], step);
      for (const viewer of [asker, superAdmin]) await assertStatuses(viewer, { conversationId, threadRootId }, [], step);
    }
  });

  it("处理到一半收回授权、删掉节点：运行态还在内存里，失去权限的人立刻看不到，重连实时服务也拿不到", async () => {
    const room = await openRoom("中途失权群");
    const { 所有者: owner, 被授权人: grantee } = room.people;
    const at = { conversationId: room.groupId };
    const realtime = await startRealtimeServer();
    const capture = process.env.REALTIME_INTERNAL_URL;
    process.env.REALTIME_INTERNAL_URL = realtime.url;
    const fromRealtime = async (user: V5User) => ({ 查询: await realtime.query(user), 重连快照: await realtime.reconnect(user) });
    const VISIBLE = { 查询: [nameOf(room.bot)], 重连快照: [nameOf(room.bot)] };
    const NOTHING = { 查询: [], 重连快照: [] };
    try {
      await askBot(owner, room.groupId, room.bot, "跑一遍全量测试");
      assert.deepEqual([await fromRealtime(owner), await fromRealtime(grantee), await fromRealtime(room.people.超管)], [VISIBLE, VISIBLE, NOTHING], "处理中");

      mustSucceed(await deleteGrant(owner, room.bot.id, grantee.id), "收回授权");
      await assertStatuses(grantee, at, [], "收回授权后");
      await assertStatuses(owner, at, [nameOf(room.bot)], "收回授权后");
      assert.deepEqual([await fromRealtime(owner), await fromRealtime(grantee)], [VISIBLE, NOTHING], "收回授权后");

      await deleteBridgeNode(db, await actorOf(owner), await nodeIdOf(room.node));
      await assertStatuses(owner, at, [], "节点删掉后");
      assert.deepEqual(await fromRealtime(owner), NOTHING, "节点删掉后");
    } finally {
      process.env.REALTIME_INTERNAL_URL = capture;
      await realtime.stop();
    }
  });
});

// ───────────── 3. AI 助手里的 Orca Bot 单聊 ─────────────

const NO_CONVERSATION = "会话不存在或你不是该会话的成员";

/** 一只全员可用的 AI 助手：写动作要在和它的对话里才能调用 */
async function newAssistant(): Promise<string> {
  const admin = await actorOf(await createUser("AI 管理员", { superAdmin: true }));
  const provider = await createProvider(
    db,
    admin,
    createProviderSchema.parse({ name: "离线模型", kind: "OPENAI_COMPATIBLE", scope: "SYSTEM", baseUrl: "http://127.0.0.1:9/v1", models: ["gpt-test"], allowPrivateNetwork: true }),
  );
  const agent = await db.$transaction((tx) => createAgent(tx, admin, createAgentSchema.parse({ name: "OA 助手", avatarColor: "#337ea9", providerId: provider.id, visibility: "ALL" })));
  return agent.botUserId;
}

describe("#166 AI 助手里和 Orca Bot 的单聊", () => {
  let assistantId = "";
  before(async () => {
    assistantId = await newAssistant();
  });

  /** viewer 让 AI 助手调用一个动作 */
  async function ai(viewer: V5User, name: string, args: Record<string, unknown>) {
    const ctx = await loadToolContext(db, viewer.id);
    assert.ok(ctx);
    const chat = mustSucceed(await runActionAs(viewer, () => openDirect(assistantId)), "打开和助手的单聊").conversationId;
    ctx.chat = { conversationId: chat, botUserId: assistantId, replyToId: null, threadRootId: null };
    ctx.source = "mcp";
    const res = await executeToolCall({ id: "call", type: "function", function: { name, arguments: JSON.stringify(args) } }, [name], ctx);
    return res.result as { error?: string; count?: number; totalUnread?: number; items?: { id: string; name: string; conversationId?: string }[]; conversation?: { name: string } };
  }

  /** AI 列出的会话与 /messages 的会话列表：必须是同一批 */
  async function listed(viewer: V5User) {
    const items = (await ai(viewer, "im_list_conversations", { limit: 50 })).items ?? [];
    const web = (await conversationsOf(viewer)).body.conversations;
    assert.deepEqual(items.map((c) => c.id).sort(), web.map((c) => c.id).sort(), `${viewer.name}：AI 列出的会话与 /messages 一致`);
    return items;
  }

  it("收回授权后：列会话、读消息、搜消息、改会话设置、代发消息和全局搜索都当这个单聊不存在，超管也一样；所有者照常", async () => {
    const owner = await createUser("所有者");
    const former = await createUser("被收回授权的人");
    const superAdmin = await createUser("被收回授权的超管", { superAdmin: true });
    const node = await registerOwnerNode(owner);
    const bot = node.bots.mimo;
    const kept = node.bots.docs;
    for (const user of [former, superAdmin]) await grantAs(owner, bot.id, user, "USE");
    await grantAs(owner, kept.id, former, "USE");
    /** 打开和 Bot 的单聊，再往里分享一张任务卡片：单聊里有一条 IM 消息 */
    const openChat = async (user: V5User) => {
      const conversationId = mustSucceed(await runActionAs(user, () => openDirect(bot.virtualUserId)), "打开单聊").conversationId;
      const taskId = mustSucceed(await createTaskAs(user, null, { title: "整理周报" }), "建任务").id;
      mustSucceed(await runActionAs(user, () => shareTaskToChatAction({ conversationId, taskId })), "分享任务");
      return conversationId;
    };
    const chats = new Map<V5User, string>();
    for (const user of [owner, former, superAdmin]) chats.set(user, await openChat(user));
    const keptChat = mustSucceed(await runActionAs(former, () => openDirect(kept.virtualUserId)), "打开另一只 Bot 的单聊").conversationId;
    for (const [user, chat] of chats) assert.equal((await listed(user)).find((c) => c.id === chat)?.name, nameOf(bot), `授权时 ${user.name} 看得到`);

    for (const user of [former, superAdmin]) mustSucceed(await deleteGrant(owner, bot.id, user.id), "收回授权");
    for (const user of [former, superAdmin]) {
      const chat = chats.get(user)!;
      const seen = {
        列会话: await listed(user),
        按名字找会话: await ai(user, "im_list_conversations", { keyword: bot.name }),
        搜消息: await ai(user, "im_search_messages", { query: "任务" }),
        全局搜索: (await callRoute<{ results: unknown[] }>(user, searchRoute, { url: `/api/search?q=${encodeURIComponent("任务")}` })).body.results,
      };
      assertNoLeak(seen, [...botMarkers(bot), chat], `${user.name} 收回授权后`);
      const denied = {
        读消息: (await ai(user, "im_read_messages", { conversationId: chat })).error,
        在单聊里搜: (await ai(user, "im_search_messages", { query: "任务", conversationId: chat })).error,
        按名字改设置: (await ai(user, "im_update_conversation_pref", { conversation: bot.name, pinned: true })).error,
        按编号改设置: (await ai(user, "im_update_conversation_pref", { conversation: chat, pinned: true })).error,
        代发消息: (await ai(user, "im_send_message", { conversationId: chat, content: "还在吗" })).error,
      };
      assert.deepEqual(denied, Object.fromEntries(Object.keys(denied).map((action) => [action, NO_CONVERSATION])), user.name);
    }

    assert.equal((await listed(former)).find((c) => c.id === keptChat)?.name, nameOf(kept), "没收回的那只 Bot 照常看得到");

    const ownerChat = chats.get(owner)!;
    assert.equal((await listed(owner)).find((c) => c.id === ownerChat)?.name, nameOf(bot), "所有者照常看得到");
    assert.equal((await ai(owner, "im_read_messages", { conversationId: ownerChat })).conversation?.name, nameOf(bot));
    assert.ok((await ai(owner, "im_search_messages", { query: "任务" })).items?.some((m) => m.conversationId === ownerChat));
  });

  it("插件关闭、Bot 没有归属人（历史数据）、Bot 已移除、被强行塞进别人的 Orca 原生群：AI 列出的会话始终和 /messages 一致", async () => {
    const owner = await createUser("所有者");
    const intruder = await createUser("超管", { superAdmin: true });
    const node = await registerOwnerNode(owner, { botGroupChats: true });
    await registerOwnerNode(owner); // 还有一台机器：下面移除的只是其中一台
    const bot = node.bots.mimo;
    const chat = mustSucceed(await runActionAs(owner, () => openDirect(bot.virtualUserId)), "打开单聊").conversationId;
    const native = await db.orcaNativeGroup.findFirstOrThrow({ where: { ownerUserId: owner.id }, select: { conversationId: true, name: true } });
    await db.conversationMember.create({ data: { conversationId: native.conversationId, userId: intruder.id } });

    const own = (await listed(owner)).map((c) => c.id);
    assert.ok(own.includes(chat) && own.includes(native.conversationId), "所有者看得到单聊和原生群");
    assertNoLeak(await listed(intruder), [native.conversationId, native.name], "成员行不构成访问权");
    assert.equal((await ai(intruder, "im_read_messages", { conversationId: native.conversationId })).error, NO_CONVERSATION);

    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    try {
      assertNoLeak(await listed(owner), [chat, native.conversationId, bot.name], "插件关闭");
    } finally {
      await enableOrcaAndPms();
    }

    const nodeId = await nodeIdOf(node);
    await db.orcaBot.update({ where: { id: bot.id }, data: { ownerUserId: null } });
    await db.orcaBridgeNode.update({ where: { id: nodeId }, data: { createdById: null } });
    assertNoLeak(await listed(owner), [chat, bot.name], "Bot 没有归属人");

    await db.orcaBridgeNode.delete({ where: { id: nodeId } });
    assertNoLeak(await listed(owner), [chat, bot.name], "Bot 已移除");
  });
});
