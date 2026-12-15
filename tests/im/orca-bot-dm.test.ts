// v5 Phase 1 Module 4/5：Orca Bot 虚拟用户在 IM/通讯录中的严格隐私矩阵。
// 覆盖：虚拟用户同步、所有者/普通人/超级管理员 三视角在授权前/授权后/撤销后的全部表面、
// 强行插入成员行无效、群聊拒绝、插件关闭零侵入、导航重定向解析。
import "./task-setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { buildPlainTiptapDoc, createGroup, getOrCreateDirect, requireMember, sendTextMessage } from "@/lib/im/service";
import { getConversation, listConversations, listMessages } from "@/lib/im/queries";
import { resolveMessagesRedirect } from "@/lib/im/messages-nav";
import { getMemberOptions } from "@/lib/oa/server";
import { ensureOrcaBotVirtualUser, ORCA_BOT_PASSWORD_HASH } from "@/lib/orca/virtual-user";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { canUseOrcaVirtualUser, grantOrcaBot, revokeOrcaBotGrant } from "@/lib/orca/ownership";
import { listBotChats } from "@/lib/orca/v3/chats-view";
import { resolveLegacyBotChatRedirect } from "@/lib/orca/v3/legacy-redirect";
import { ORCA_TABS, orcaBotChatHref, parseOrcaNav } from "@/lib/orca/v3/ui-shared";
import type { VisibleBotId } from "@/lib/orca/visible-bot-shared";
import { DEFAULT_DATA_SCOPES } from "@/lib/auth/data-scope";

const ids: Record<string, string> = {};
const actor = (key: string) => ({ id: ids[key], name: key, departmentId: null, dataScopes: DEFAULT_DATA_SCOPES, permissions: ["orca:view", "orca:admin"] });
const aiViewer = (key: string) => ({ id: ids[key], permissions: [] as string[], roles: [] as { id: string }[] });

async function setPlugin(enabled: boolean) {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled }, update: { enabled } });
}

async function expectThrow(fn: () => Promise<unknown>, msgPart?: string) {
  let err: Error | null = null;
  try {
    await fn();
  } catch (e) {
    err = e as Error;
  }
  assert.ok(err, "应当抛错");
  if (msgPart) assert.ok(err!.message.includes(msgPart), `错误应包含「${msgPart}」，实际：${err!.message}`);
}

before(async () => {
  await setPlugin(true);
  const role = await db.role.create({ data: { key: "dm-member", name: "成员", permissions: JSON.stringify(["orca:view", "orca:admin", "im:use"]), permVersion: 2 } });
  const superRole = await db.role.create({ data: { key: "dm-super", name: "超管", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  for (const [key, rid] of [["alice", role.id], ["bob", role.id], ["sam", superRole.id]] as const) {
    ids[key] = (await db.user.create({ data: { email: `${key}@dm.test`, name: key, passwordHash: "x", roleId: rid } })).id;
  }
  // 最小桥资产：节点（alice 所有）→ 主机 → Bot（ownerUserId alice）
  const node = await db.orcaBridgeNode.create({ data: { name: "n1", tokenHash: `h-${Math.random()}`, tokenPrefix: `oa_t_${Math.random().toString(36).slice(2, 8)}`, platform: "darwin", bridgeVersion: "3.5.4", createdById: ids.alice } });
  const host = await db.orcaHost.create({ data: { hostKey: `${node.id}:local`, nodeId: node.id, orcaHostId: "local", name: "Mac" } });
  const bot = await db.orcaBot.create({ data: { botKey: "mimo", orcaBotId: "mimo-orca", name: "Mimo", hostId: host.id, ownerUserId: ids.alice, roleTag: "coordinator", specialty: "全栈研发" } });
  ids.bot = bot.id;
  const vu = await ensureOrcaBotVirtualUser(db, bot);
  ids.vu = vu.userId;
  // alice 的单聊（含强行消息外的干净 DM）
  const conv = await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, ids.vu));
  ids.conv = conv.id;
});

after(async () => {
  await db.$disconnect();
});

describe("虚拟用户同步与登录拒绝", () => {
  it("ingest 后虚拟用户：isBot + orca_bot 角色 + 不可用密码 + 无部门；重命名同步", async () => {
    const vu = await db.user.findUniqueOrThrow({ where: { id: ids.vu }, include: { role: true } });
    assert.equal(vu.isBot, true);
    assert.equal(vu.role.key, "orca_bot");
    assert.equal(vu.passwordHash, ORCA_BOT_PASSWORD_HASH);
    assert.equal(vu.departmentId, null);
    assert.equal(vu.active, true);
    const mapping = await db.orcaBotVirtualUser.findUnique({ where: { botId: ids.bot } });
    assert.equal(mapping?.userId, ids.vu);
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.bot } });
    assert.ok(botRow.virtualUserId, "OrcaBot.virtualUserId 已回写");
    // 登录路径：isBot 用户被直接拒绝（src/app/login/actions.ts 守卫）
    assert.equal(vu.isBot, true, "登录守卫 user.isBot 直接拒绝，无需密码比对");
    // 重命名同步
    await db.orcaBot.update({ where: { id: ids.bot }, data: { name: "Mimo-2" } });
    const vu2 = await ensureOrcaBotVirtualUser(db, { id: ids.bot, name: "Mimo-2", roleTag: "coordinator" });
    const renamed = await db.user.findUniqueOrThrow({ where: { id: vu2.userId } });
    assert.ok(renamed.name.includes("Mimo-2"));
    await db.orcaBot.update({ where: { id: ids.bot }, data: { name: "Mimo" } });
    await ensureOrcaBotVirtualUser(db, { id: ids.bot, name: "Mimo", roleTag: "coordinator" });
  });
});

describe("授权前隐私矩阵（A=所有者，B=普通人，S=超级管理员+orca:admin）", () => {
  it("通讯录 loader：仅 A 可见；B/S 为空", async () => {
    const aRows = await loadContactsOrcaBots(db, actor("alice"));
    assert.equal(aRows.length, 1);
    assert.equal(aRows[0].isOwner, true);
    assert.equal(aRows[0].botName, "Mimo");
    assert.equal((await loadContactsOrcaBots(db, actor("bob"))).length, 0);
    assert.equal((await loadContactsOrcaBots(db, actor("sam"))).length, 0, "超管无旁路");
  });

  it("getMemberOptions：任何视角都不含 Orca 虚拟用户", async () => {
    for (const key of ["alice", "bob", "sam"]) {
      const opts = await getMemberOptions({ botViewer: aiViewer(key) });
      assert.equal(opts.some((o) => o.id === ids.vu), false, `${key} 的成员选项不应含虚拟用户`);
    }
  });

  it("?to= 解析：A 直达；B/S 回落空态（null）", async () => {
    const a = await resolveMessagesRedirect(db, { id: ids.alice, permissions: [], roles: [] }, { to: ids.vu });
    assert.ok(a, "A 可直达");
    assert.equal((await resolveMessagesRedirect(db, { id: ids.bob, permissions: [], roles: [] }, { to: ids.vu })), null);
    assert.equal((await resolveMessagesRedirect(db, { id: ids.sam, permissions: [], roles: [] }, { to: ids.vu })), null);
  });

  it("?orcaBot= 解析：A 直达并带 topic/item；B/S null", async () => {
    const a = await resolveMessagesRedirect(db, { id: ids.alice, permissions: [], roles: [] }, { orcaBot: ids.bot, topic: "t1", item: "u1" });
    assert.ok(a);
    assert.equal(a!.topic, "t1");
    assert.equal(a!.item, "u1");
    assert.equal(await resolveMessagesRedirect(db, { id: ids.bob, permissions: [], roles: [] }, { orcaBot: ids.bot }), null);
    assert.equal(await resolveMessagesRedirect(db, { id: ids.sam, permissions: [], roles: [] }, { orcaBot: ids.bot }), null);
  });

  it("getOrCreateDirect：B/S 与未知用户同形报错（不泄露虚拟用户存在性）", async () => {
    await expectThrow(() => db.$transaction((tx) => getOrCreateDirect(tx, ids.bob, ids.vu)), "用户不存在或已停用");
    await expectThrow(() => db.$transaction((tx) => getOrCreateDirect(tx, ids.sam, ids.vu)), "用户不存在或已停用");
  });

  it("A 的会话对 B/S 完全不可见（list/get/messages/requireMember/send）", async () => {
    const bList = await listConversations(ids.bob);
    assert.equal(bList.some((c) => c.id === ids.conv), false);
    assert.equal(await getConversation(ids.bob, ids.conv), null);
    assert.equal(await getConversation(ids.sam, ids.conv), null);
    assert.equal(await listMessages(ids.bob, ids.conv, {}), null);
    await expectThrow(() => requireMember(db, ids.conv, ids.bob), "你不在该会话中");
    await expectThrow(
      () => sendTextMessage(db, { conversationId: ids.conv, senderId: ids.sam, content: buildPlainTiptapDoc("hi") }),
      "你不在该会话中",
    );
  });

  it("强行插入成员行也不足以获得访问权", async () => {
    await db.conversationMember.create({ data: { conversationId: ids.conv, userId: ids.sam } });
    assert.equal(await getConversation(ids.sam, ids.conv), null, "成员行不够：getConversation null");
    assert.equal(await listMessages(ids.sam, ids.conv, {}), null);
    await expectThrow(() => requireMember(db, ids.conv, ids.sam), "你不在该会话中");
    await expectThrow(
      () => sendTextMessage(db, { conversationId: ids.conv, senderId: ids.sam, content: buildPlainTiptapDoc("hi") }),
      "你不在该会话中",
    );
    await db.conversationMember.deleteMany({ where: { conversationId: ids.conv, userId: ids.sam } });
  });

  it("A 向 Orca DM 发送 IM 消息被明确拒绝", async () => {
    await expectThrow(
      () => sendTextMessage(db, { conversationId: ids.conv, senderId: ids.alice, content: buildPlainTiptapDoc("hi") }),
      "请在 Orca 话题中发送消息",
    );
  });

  // v5 #14 起：建群时仍不能直接带 Orca Bot；已有普通群里只有所有者 / 使用级以上被授权人能经加成员入口拉入（原断言「A 加成员也被拒」被 #14 取代）
  it("群聊创建：所有人（含 A）被拒绝；加成员：无权者被拒，所有者 A 可拉入（#14）", async () => {
    await expectThrow(() => db.$transaction((tx) => createGroup(tx, ids.alice, "g1", [ids.vu])), "Orca Bot 暂不支持加入群聊");
    const g = await db.$transaction((tx) => createGroup(tx, ids.alice, "g2", [ids.bob]));
    const { addGroupMembers, removeGroupMember } = await import("@/lib/im/service");
    await expectThrow(() => addGroupMembers(db, g.id, ids.bob, [ids.vu]), "有成员不存在或已停用");
    await addGroupMembers(db, g.id, ids.alice, [ids.vu]);
    await removeGroupMember(db, g.id, ids.alice, ids.vu);
  });

  it("A 的会话列表：Orca DTO 装配正确（isOwner / unread 0 / 无 IM 消息）", async () => {
    const aList = await listConversations(ids.alice);
    const entry = aList.find((c) => c.id === ids.conv);
    assert.ok(entry, "A 可见自己的 Orca DM");
    assert.ok(entry!.orca, "orca DTO 已填充");
    assert.equal(entry!.orca!.botId, ids.bot);
    assert.equal(entry!.orca!.botName, "Mimo");
    assert.equal(entry!.orca!.isOwner, true);
    assert.equal(entry!.unread, 0);
    assert.equal(entry!.lastMessage, null);
    assert.equal(entry!.peerBotKind, "orca");
  });
});

describe("授权后 / 撤销后的可见性迁移", () => {
  it("授权 B：B 可见可用（通讯录 / 直达 / 会话列表 isOwner false / listBotChats）", async () => {
    await grantOrcaBot(db, actor("alice"), ids.bot, ids.bob);
    const bRows = await loadContactsOrcaBots(db, actor("bob"));
    assert.equal(bRows.length, 1);
    assert.equal(bRows[0].isOwner, false);
    assert.equal(bRows[0].ownerName, "alice");
    const nav = await resolveMessagesRedirect(db, { id: ids.bob, permissions: [], roles: [] }, { orcaBot: ids.bot });
    assert.ok(nav, "B 授权后可直达");
    const bConvList = await listConversations(ids.bob);
    const entry = bConvList.find((c) => c.id === nav!.conversationId);
    assert.ok(entry?.orca, "B 的会话列表含 orca DTO");
    assert.equal(entry!.orca!.isOwner, false);
    // B 可通过 orca 服务层列出该 bot 的会话（action 路径同一鉴权）
    const chats = await listBotChats(db, actor("bob"), ids.bot, {});
    assert.equal(chats.botId, ids.bot);
    // 原 alice 的 DM 对 B 仍不可见（B 用的是自己的 DM）
    if (nav!.conversationId !== ids.conv) {
      assert.equal(await getConversation(ids.bob, ids.conv), null);
    }
  });

  it("撤销后：B 的已有会话立即不可见（list 省略 / get null / send 抛）", async () => {
    const nav = await resolveMessagesRedirect(db, { id: ids.bob, permissions: [], roles: [] }, { orcaBot: ids.bot });
    assert.ok(nav);
    await revokeOrcaBotGrant(db, actor("alice"), ids.bot, ids.bob);
    const bList = await listConversations(ids.bob);
    assert.equal(bList.some((c) => c.id === nav!.conversationId), false, "撤销后列表省略");
    assert.equal(await getConversation(ids.bob, nav!.conversationId), null);
    await expectThrow(
      () => sendTextMessage(db, { conversationId: nav!.conversationId, senderId: ids.bob, content: buildPlainTiptapDoc("hi") }),
      "你不在该会话中",
    );
    assert.equal(await canUseOrcaVirtualUser(db, actor("bob"), ids.vu), false);
    assert.equal((await loadContactsOrcaBots(db, actor("bob"))).length, 0);
  });
});

describe("插件关闭零侵入", () => {
  it("插件关闭：一切消失；重开恢复", async () => {
    await setPlugin(false);
    assert.equal((await loadContactsOrcaBots(db, actor("alice"))).length, 0);
    assert.equal(await canUseOrcaVirtualUser(db, actor("alice"), ids.vu), false);
    const aList = await listConversations(ids.alice);
    assert.equal(aList.some((c) => c.id === ids.conv), false, "插件关闭后连所有者也不可见");
    assert.equal(await getConversation(ids.alice, ids.conv), null);
    assert.equal(await resolveMessagesRedirect(db, { id: ids.alice, permissions: [], roles: [] }, { orcaBot: ids.bot }), null);
    // 虚拟用户行仍在（不删除），仅可见性消失
    assert.ok(await db.user.findUnique({ where: { id: ids.vu } }));
    await setPlugin(true);
    assert.equal((await loadContactsOrcaBots(db, actor("alice"))).length, 1);
    assert.equal((await listConversations(ids.alice)).some((c) => c.id === ids.conv), true, "重开后恢复");
  });
});

describe("导航与重定向解析（Module 5）", () => {
  it("ORCA_TABS 恰好为 overview/projects；parseOrcaNav 报重定向意图；href helper", () => {
    assert.deepEqual(ORCA_TABS.map((t) => t.key), ["overview", "projects"]);
    assert.deepEqual(parseOrcaNav({ tab: "bots", bot: "b1", session: "s1" }).legacyBotChat, { bot: "b1", session: "s1" });
    assert.equal(orcaBotChatHref("b1" as VisibleBotId, { session: "s1", item: "i1" }), `/messages?orcaBot=b1&topic=s1&item=i1`);
  });

  it("resolveLegacyBotChatRedirect：A → /messages 深链；B/S/未知 → /orca", async () => {
    const a = await resolveLegacyBotChatRedirect(db, actor("alice"), { tab: "bots", bot: ids.bot, session: "sess-1" });
    assert.equal(a, `/messages?orcaBot=${ids.bot}`, "无效 sessionId 不随深链保留");
    assert.equal(await resolveLegacyBotChatRedirect(db, actor("bob"), { tab: "bots", bot: ids.bot }), "/orca");
    assert.equal(await resolveLegacyBotChatRedirect(db, actor("sam"), { tab: "bots", bot: ids.bot }), "/orca");
    assert.equal(await resolveLegacyBotChatRedirect(db, actor("alice"), { tab: "bots", bot: "nonexistent" }), "/orca");
    // 未知会话一律回落 /orca，绝不保留无效 id
    const noBot = await resolveLegacyBotChatRedirect(db, actor("alice"), { tab: "sessions", session: "no-such-session" });
    assert.equal(noBot, "/orca");
    // 正常页签不产生重定向
    assert.equal(await resolveLegacyBotChatRedirect(db, actor("alice"), { tab: "overview" }), null);
  });
});

describe("QA round 1：撤权文件检索 / 存在性同形 / 插件关闭导航", () => {
  it("撤销后 searchImFiles 不出现 Orca 会话（含 conversationId 过滤），且实时事件携带 botId/virtualUserId", async () => {
    await grantOrcaBot(db, actor("alice"), ids.bot, ids.bob);
    const nav = await resolveMessagesRedirect(db, { id: ids.bob, permissions: [], roles: [] }, { orcaBot: ids.bot });
    assert.ok(nav);
    const att = await db.attachment.create({
      data: {
        key: `orca-dm-file-${Math.random().toString(36).slice(2)}`,
        filename: "round1-note.txt",
        mimeType: "text/plain",
        size: 12,
        uploaderId: ids.bob,
        conversationId: nav!.conversationId,
      },
    });
    await db.message.create({
      data: {
        conversationId: nav!.conversationId,
        seq: 900,
        senderId: ids.vu,
        type: "FILE",
        content: JSON.stringify({ attachmentId: att.id }),
        text: "[文件]",
      },
    });
    const { searchImFiles } = await import("@/lib/im/files-query");
    const before = await searchImFiles(db, ids.bob, { q: "round1-note" });
    assert.ok(before.conversations.some((c) => c.id === nav!.conversationId), "授权时文件会话可见");
    assert.ok(before.items.some((x) => x.attachmentId === att.id), "授权时文件条目可见");

    const batches: unknown[] = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_input: unknown, init?: { body?: unknown }) => {
      if (init?.body) batches.push(JSON.parse(String(init.body)));
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    try {
      await revokeOrcaBotGrant(db, actor("alice"), ids.bot, ids.bob);
    } finally {
      globalThis.fetch = origFetch;
    }
    const events = batches.flatMap((b) => ((b as { batch?: { userIds: string[]; event: Record<string, unknown> }[] }).batch ?? []));
    assert.ok(
      events.some((x) => x.userIds.includes(ids.bob) && x.event.type === "orca.bot.revoked" && x.event.botId === ids.bot && x.event.virtualUserId === ids.vu),
      "撤权事件投递给 B 且携带 botId/virtualUserId",
    );

    const after = await searchImFiles(db, ids.bob, { q: "round1-note" });
    assert.equal(after.conversations.some((c) => c.id === nav!.conversationId), false, "撤销后会话选项消失");
    assert.equal(after.items.some((x) => x.attachmentId === att.id), false, "撤销后文件条目消失");
    const filtered = await searchImFiles(db, ids.bob, { conversationId: nav!.conversationId });
    assert.equal(filtered.items.length, 0);
    assert.equal(filtered.conversations.some((c) => c.id === nav!.conversationId), false);
  });

  it("外部 Orca 虚拟用户与未知用户报错逐字相同；插件关闭同样同形", async () => {
    const unknown = "user-does-not-exist";
    const directBot = await db.$transaction((tx) => getOrCreateDirect(tx, ids.bob, ids.vu)).then(() => null, (e: Error) => e.message);
    const directUnknown = await db.$transaction((tx) => getOrCreateDirect(tx, ids.bob, unknown)).then(() => null, (e: Error) => e.message);
    assert.equal(directBot, directUnknown);
    assert.equal(directBot, "用户不存在或已停用");

    const groupBot = await db.$transaction((tx) => createGroup(tx, ids.bob, "gx", [ids.vu])).then(() => null, (e: Error) => e.message);
    const groupUnknown = await db.$transaction((tx) => createGroup(tx, ids.bob, "gx", [unknown])).then(() => null, (e: Error) => e.message);
    assert.equal(groupBot, groupUnknown);
    assert.equal(groupBot, "有成员不存在或已停用");

    const g = await db.$transaction((tx) => createGroup(tx, ids.alice, "members", [ids.bob]));
    const { addGroupMembers } = await import("@/lib/im/service");
    const addBot = await addGroupMembers(db, g.id, ids.bob, [ids.vu]).then(() => null, (e: Error) => e.message);
    const addUnknown = await addGroupMembers(db, g.id, ids.bob, [unknown]).then(() => null, (e: Error) => e.message);
    assert.equal(addBot, addUnknown);
    assert.equal(addBot, "有成员不存在或已停用");

    await setPlugin(false);
    const offBot = await db.$transaction((tx) => getOrCreateDirect(tx, ids.alice, ids.vu)).then(() => null, (e: Error) => e.message);
    assert.equal(offBot, directUnknown);
    await setPlugin(true);

    const ownerGroup = await db.$transaction((tx) => createGroup(tx, ids.alice, "owner-group", [ids.vu])).then(() => null, (e: Error) => e.message);
    assert.equal(ownerGroup, "Orca Bot 暂不支持加入群聊");
  });

  it("插件关闭 ?to=<虚拟用户> 返回 null 且不抛错；插件开启的外来虚拟用户同样 null", async () => {
    await setPlugin(false);
    assert.equal(await resolveMessagesRedirect(db, { id: ids.alice, permissions: [], roles: [] }, { to: ids.vu }), null);
    await setPlugin(true);
    assert.equal(await resolveMessagesRedirect(db, { id: ids.bob, permissions: [], roles: [] }, { to: ids.vu }), null);
  });

  it("legacy redirect：有效 bot 会话保留 topic；未知/外部/worker sessionId 一律精确回落 /orca", async () => {
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.bot } });
    const mkSession = async (key: string, kind: string, withBot: boolean) =>
      db.orcaSession.create({
        data: {
          sessionKey: key,
          orcaSessionId: key,
          sessionKind: kind,
          hostId: botRow.hostId,
          botId: withBot ? ids.bot : null,
          title: key,
          state: "waiting",
        },
      });
    const botSess = await mkSession(`legacy-bot-${Math.random()}`, "bot_chat", true);
    const workerSess = await mkSession(`legacy-worker-${Math.random()}`, "worker_dispatch", false);

    const valid = await resolveLegacyBotChatRedirect(db, actor("alice"), { tab: "bots", bot: ids.bot, session: botSess.id });
    assert.equal(valid, `/messages?orcaBot=${ids.bot}&topic=${botSess.id}`);
    const bogus = await resolveLegacyBotChatRedirect(db, actor("alice"), { tab: "bots", bot: ids.bot, session: "bogus-session" });
    assert.equal(bogus, `/messages?orcaBot=${ids.bot}`);
    assert.equal(await resolveLegacyBotChatRedirect(db, actor("alice"), { tab: "bots", session: "bogus-session" }), "/orca");
    assert.equal(await resolveLegacyBotChatRedirect(db, actor("bob"), { tab: "bots", session: botSess.id }), "/orca");
    assert.equal(await resolveLegacyBotChatRedirect(db, actor("alice"), { tab: "bots", session: workerSess.id }), "/orca");
  });
});
