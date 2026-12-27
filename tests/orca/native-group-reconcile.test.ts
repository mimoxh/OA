// OA #163 补充切面：改名后找回同一个群、多机共享、残留成员行清理、插件停用与 Bridge 进程内完整性标记。
// 服务端用例经真实 pair / sync 路由与 v5-harness；Bridge 用例进程内跑 collectLocalInventory + buildV3Payload（假 CLI 应答）。
import "./setup-db";
import {
  conversationsOf,
  conversationOf,
  createUser,
  enableOrcaAndPms,
  messagesOf,
  RealtimeCapture,
  registerOwnerNode,
  runActionAs,
  type OwnerNode,
  type V3Payload,
  type V5User,
} from "./v5-harness";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { db } from "@/lib/db";
import { deleteStaleOrcaGroup } from "@/app/(app)/messages/actions";
import { removeRevokedNodeAction, revokeNodeAction } from "@/app/(app)/orca/actions";
import { buildV3Payload, collectLocalInventory } from "../../scripts/orca/oa-orca-bridge.mjs";
import { REAL_BOT_IDS, REAL_BOT_NAMES, realShapeCliResults, type RealBotKey } from "./v3-fixture";
import type { FakeOrcaRoute } from "./fake-orca-cli";

/** 与冻结文件同形的群组描述；seat 固定席位会话 id 前缀（改名前后同一批席位） */
type Group = { name: string; key: string | null; bots: RealBotKey[]; seat?: string; said?: string };

type SyncInput = {
  live?: Group[];
  deleted?: Group[];
  layer?: "activity" | "inventory";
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
  return {
    ...payload,
    bridgeVersion: "3.7.0",
    layer: input.layer ?? "inventory",
    sessions: [...payload.sessions.filter((s) => !s.orcaSessionId.startsWith("bot-group-member-")), ...seats(live, false), ...seats(deleted, true)],
    groups: live.map((g) => metadata(g, g.key)),
    complete: { ...payload.complete, groups: true, sessions: true },
  };
}

async function sync(node: OwnerNode, input: SyncInput): Promise<void> {
  const res = await node.bridge.sync(inventory(node, input));
  assert.equal(res.status, 200, res.text);
}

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

async function texts(owner: V5User, conversationId: string): Promise<string[]> {
  const res = await messagesOf(owner, conversationId);
  assert.equal(res.status, 200, res.text);
  return res.body.messages.map((m) => m.text);
}

const groupKeyOf = async (conversationId: string) =>
  (await db.orcaNativeGroup.findUniqueOrThrow({ where: { conversationId }, select: { groupKey: true } })).groupKey;

let rt: RealtimeCapture;

before(async () => {
  rt = await RealtimeCapture.start();
  await enableOrcaAndPms();
});

after(async () => {
  await rt.close();
});

describe("群组在 Orca 里改名", () => {
  it("群在 Orca 里改名（席位不变、没有工作区 key）：activity 先看到、完整盘点确认，同一个群聊换新名，历史还在", async () => {
    const owner = await createUser("改名所有者");
    const node = await registerOwnerNode(owner);
    const dev: Group = { name: "开发组", key: "folder:dev", bots: ["mimo", "docs"], seat: "dev", said: "改名前历史" };
    await sync(node, { live: [dev] });
    const before = await groupNamed(owner, dev.name);
    assert.equal((await nativeGroups(owner)).length, 1);

    const renamed: Group = { ...dev, name: "研发组", key: null };
    await sync(node, { live: [renamed], layer: "activity" });
    assert.equal((await groupNamed(owner, "研发组")).id, before.id, "activity 一轮就找回同一个群聊");
    assert.equal((await nativeGroups(owner)).length, 1, "不多出第二个群");

    await sync(node, { live: [renamed] });
    const after = await groupNamed(owner, "研发组");
    assert.equal(after.id, before.id);
    assert.equal(after.orcaGroup?.stale, false);
    assert.equal(await groupKeyOf(before.id), "name:研发组", "完整盘点把键改写为新名");
    assert.ok((await texts(owner, before.id)).some((t) => t.includes("改名前历史")), "历史消息保留");
  });

  it("activity 一轮没有工作区 key、还是旧名：群聊的键不动；下一轮带 key 的完整盘点什么也不改", async () => {
    const owner = await createUser("保守改名所有者");
    const node = await registerOwnerNode(owner);
    const dev: Group = { name: "开发组", key: "folder:dev", bots: ["mimo", "docs"], seat: "dev" };
    await sync(node, { live: [dev] });
    const before = await groupNamed(owner, dev.name);
    assert.equal(await groupKeyOf(before.id), "ws:folder:dev");

    await sync(node, { live: [{ ...dev, key: null }], layer: "activity" });
    assert.equal((await nativeGroups(owner)).length, 1, "还是同一个群聊");
    assert.equal(await groupKeyOf(before.id), "ws:folder:dev", "不完整的一轮不改键");

    await sync(node, { live: [dev] });
    assert.equal((await groupNamed(owner, dev.name)).id, before.id);
    assert.equal(await groupKeyOf(before.id), "ws:folder:dev");
    assert.equal((await groupNamed(owner, dev.name)).orcaGroup?.stale, false);
  });

  it("两台机器按群名共享一个群：一台改名后它的 Bot 进新群，共享群留住另一台的 Bot、名字不变、不失效", async () => {
    const owner = await createUser("共享改名所有者");
    const a = await registerOwnerNode(owner);
    const b = await registerOwnerNode(owner);
    const shared: Group = { name: "联合组", key: null, bots: ["mimo"], seat: "shared" };
    await sync(a, { live: [shared] });
    await sync(b, { live: [shared] });
    const before = await groupNamed(owner, "联合组");
    const detail = await conversationOf(owner, before.id);
    assert.equal(detail.body.members?.length, 1 + 2, "两台机器的 Bot 都在群里");

    await sync(a, { live: [{ ...shared, name: "分拆组" }] });
    const sharedAfter = await groupNamed(owner, "联合组");
    assert.equal(sharedAfter.id, before.id, "共享群还是原来那个");
    assert.equal(sharedAfter.orcaGroup?.stale, false);
    const renamed = await groupNamed(owner, "分拆组");
    assert.notEqual(renamed.id, before.id);
    const members = (await conversationOf(owner, before.id)).body.members ?? [];
    assert.deepEqual(members.map((m) => m.id).sort(), [owner.id, b.bots.mimo.virtualUserId].sort(), "共享群只剩另一台机器的 Bot");
    const renamedMembers = (await conversationOf(owner, renamed.id)).body.members ?? [];
    assert.deepEqual(renamedMembers.map((m) => m.id).sort(), [owner.id, a.bots.mimo.virtualUserId].sort(), "新群只有改名机器的 Bot");
  });

  it("线程席位后来有了自己的标题：原群保持不动，多出一个以线程标题命名的群聊", async () => {
    const owner = await createUser("线程所有者");
    const node = await registerOwnerNode(owner);
    const main: Group = { name: "开发组", key: "folder:dev", bots: ["mimo", "docs"], seat: "dev" };
    const thread: Group = { name: "开发组", key: "folder:dev", bots: ["mimo", "docs"], seat: "thread" };
    await sync(node, { live: [main, thread] });
    const before = await groupNamed(owner, "开发组");
    assert.equal((await nativeGroups(owner)).length, 1, "同 key 同名的席位归同一个群");

    await sync(node, { live: [main, { ...thread, name: "发布计划", key: null }] });
    const kept = await groupNamed(owner, "开发组");
    assert.equal(kept.id, before.id, "键在本轮报告里的群不会被席位认领走：原群聊 id 不变");
    assert.equal(kept.orcaGroup?.stale, false);
    const detail = await conversationOf(owner, before.id);
    assert.deepEqual(
      (detail.body.members ?? []).map((m) => m.id).sort(),
      [owner.id, node.bots.mimo.virtualUserId, node.bots.docs.virtualUserId].sort(),
      "原群留住两只 Bot",
    );
    const second = await groupNamed(owner, "发布计划");
    assert.notEqual(second.id, before.id, "线程标题成为第二个群聊");
  });
});

describe("关闭席位上的最后消息", () => {
  it("报告席位已关闭的同一轮盘点带来一条新助手消息：消息落进已失效群聊的历史", async () => {
    const owner = await createUser("最后消息所有者");
    const node = await registerOwnerNode(owner);
    const dev: Group = { name: "开发组", key: "folder:dev", bots: ["mimo", "docs"], seat: "dev", said: "群还活着时的消息" };
    await sync(node, { live: [dev] });
    const conv = await groupNamed(owner, dev.name);
    await sync(node, { deleted: [{ ...dev, said: "解散前最后一句" }] });
    assert.equal((await groupNamed(owner, dev.name)).orcaGroup?.stale, true);
    const history = await texts(owner, conv.id);
    assert.ok(history.some((t) => t.includes("解散前最后一句")), "关闭席位上的最后消息进历史");
    assert.ok(history.some((t) => t.includes("群还活着时的消息")), "原历史保留");
  });
});

describe("旧版节点删除留下的残留成员行", () => {
  it("直接 db 删节点行（旧版行为）：成员列表与成员数立刻按席位收敛；另一台的下轮完整盘点清掉残留成员行", async () => {
    const owner = await createUser("残留所有者");
    const a = await registerOwnerNode(owner);
    const b = await registerOwnerNode(owner);
    const dev: Group = { name: "开发组", key: "folder:dev", bots: ["mimo"], seat: "dev" };
    await sync(a, { live: [dev] });
    await sync(b, { live: [dev] });
    const conv = await groupNamed(owner, dev.name);
    assert.equal((await conversationOf(owner, conv.id)).body.members?.length, 3, "两个节点的 Bot 都在");

    const nodeRow = await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: a.installationId }, select: { id: true } });
    await db.orcaBridgeNode.delete({ where: { id: nodeRow.id } });

    const detail = await conversationOf(owner, conv.id);
    assert.deepEqual((detail.body.members ?? []).map((m) => m.id).sort(), [owner.id, b.bots.mimo.virtualUserId].sort(), "被删节点的 Bot 不再出现");
    assert.equal(detail.body.conversation.memberCount, 2, "成员数同样按席位收敛");
    assert.ok((await db.conversationMember.count({ where: { conversationId: conv.id } })) > 2, "残留的虚拟成员行还在库里");

    await sync(b, { live: [dev] });
    assert.equal(await db.conversationMember.count({ where: { conversationId: conv.id } }), 2, "完整盘点收敛掉残留成员行");
    assert.equal((await groupNamed(owner, dev.name)).orcaGroup?.stale, false);
  });
});

describe("成员 Bot 改归他人", () => {
  it("Bot 直接改归别人后：原所有者在列表与详情里都看不到它，成员数也不含它", async () => {
    const owner = await createUser("易主所有者");
    const other = await createUser("接手人");
    const node = await registerOwnerNode(owner);
    const dev: Group = { name: "开发组", key: "folder:dev", bots: ["mimo", "docs"], seat: "dev" };
    await sync(node, { live: [dev] });
    const conv = await groupNamed(owner, dev.name);
    assert.equal((await conversationOf(owner, conv.id)).body.members?.length, 3, "起初两只 Bot 都在");

    await db.orcaBot.update({ where: { id: node.bots.mimo.id }, data: { ownerUserId: other.id } });

    const detail = await conversationOf(owner, conv.id);
    assert.deepEqual((detail.body.members ?? []).map((m) => m.id).sort(), [owner.id, node.bots.docs.virtualUserId].sort(), "详情成员列表没有易主的 Bot");
    assert.equal(detail.body.conversation.memberCount, 2, "详情成员数不含易主的 Bot");
    assert.equal((await groupNamed(owner, dev.name)).memberCount, 2, "列表成员数不含易主的 Bot");
  });
});

describe("成员行清理", () => {
  it("removeRevokedNodeAction 后该群的 ConversationMember 只剩所有者一行；群从 Orca 消失后的完整盘点也一样", async () => {
    const owner = await createUser("清理所有者");
    const a = await registerOwnerNode(owner);
    const dev: Group = { name: "开发组", key: "folder:dev", bots: ["mimo"], seat: "dev" };
    await sync(a, { live: [dev] });
    const conv = await groupNamed(owner, dev.name);
    assert.equal(await db.conversationMember.count({ where: { conversationId: conv.id } }), 2, "所有者 + 成员 Bot");

    const nodeRow = await db.orcaBridgeNode.findFirstOrThrow({ where: { installationId: a.installationId }, select: { id: true } });
    const revoked = await runActionAs(owner, () => revokeNodeAction(nodeRow.id));
    assert.equal(revoked.ok, true, revoked.ok ? "" : JSON.stringify(revoked));
    const removed = await runActionAs(owner, () => removeRevokedNodeAction(nodeRow.id));
    assert.equal(removed.ok, true, removed.ok ? "" : JSON.stringify(removed));
    assert.deepEqual(
      (await db.conversationMember.findMany({ where: { conversationId: conv.id }, select: { userId: true } })).map((m) => m.userId),
      [owner.id],
      "移除节点记录后成员表只剩所有者一行",
    );

    const b = await registerOwnerNode(owner);
    const rel: Group = { name: "发布组", key: "folder:rel", bots: ["mimo"], seat: "rel" };
    await sync(b, { live: [rel] });
    const conv2 = await groupNamed(owner, "发布组");
    assert.equal(await db.conversationMember.count({ where: { conversationId: conv2.id } }), 2);
    await sync(b, { live: [] });
    assert.deepEqual(
      (await db.conversationMember.findMany({ where: { conversationId: conv2.id }, select: { userId: true } })).map((m) => m.userId),
      [owner.id],
      "群从 Orca 消失后的完整盘点同样只留所有者一行",
    );
  });
});

describe("插件停用", () => {
  it("插件关闭时删除已失效群聊：plugin_disabled，什么都不删", async () => {
    const owner = await createUser("停用所有者");
    const node = await registerOwnerNode(owner);
    const dev: Group = { name: "开发组", key: "folder:dev", bots: ["mimo"], seat: "dev" };
    await sync(node, { live: [dev] });
    await sync(node, { deleted: [dev] });
    const conv = await groupNamed(owner, dev.name);
    assert.equal(conv.orcaGroup?.stale, true);

    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    try {
      const res = await runActionAs(owner, () => deleteStaleOrcaGroup(conv.id));
      assert.equal(res.ok, false);
      assert.equal(res.ok ? undefined : res.code, "plugin_disabled");
    } finally {
      await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
    }
    assert.equal(await db.conversation.count({ where: { id: conv.id } }), 1, "群聊还在");
    assert.equal(await db.orcaNativeGroup.count({ where: { conversationId: conv.id } }), 1);
  });
});

// ───────────── Bridge 进程内：完整性标记与会话归并 ─────────────

type CliAnswer = { ok: boolean; result?: Record<string, unknown>; error?: string };

function runOrca(routes: FakeOrcaRoute[]) {
  return async (args: string[]): Promise<CliAnswer> => {
    const joined = args.join(" ");
    const bot = args.includes("--bot") ? args[args.indexOf("--bot") + 1] : undefined;
    const hit = routes.find((r) => joined.startsWith(r.prefix) && (r.bot === undefined || r.bot === bot));
    return hit?.error ? { ok: false, error: hit.error.message } : { ok: true, result: (hit?.result ?? {}) as Record<string, unknown> };
  };
}

const seatRow = (id: string, title: string | null, end?: { reason: string }) => ({
  id,
  title,
  lastActivityAt: 1798353459365,
  lastAsked: null,
  lastSaid: null,
  home: false,
  self: false,
  closed: !!end,
  ...(end ?? {}),
});

/** 最小群场景 CLI 应答：一个群、群工作区在 ps 里、各 Bot 应答可逐条改写 */
function cliRoutes(botsRoot: string, opts: { seats?: Record<string, unknown>[]; botListExtra?: (bot: Record<string, unknown>) => Record<string, unknown>; seatInHomeAgents?: string; withGroupHome?: boolean }): FakeOrcaRoute[] {
  const shapes = realShapeCliResults({ installationId: "reconcile-e2e", botsRoot, joinPath: path.join });
  const home = { worktreeId: "folder:dev-home", worktreeInstanceId: "dev-home", workspaceKind: "folder-workspace", displayName: "开发组", path: path.join(botsRoot, "dev-home"), agents: [] };
  const worktrees = shapes.worktreePs.worktrees.map((wt) =>
    opts.seatInHomeAgents && (wt as { botHome?: boolean }).botHome ? { ...wt, agents: [...wt.agents, { orcaSessionId: opts.seatInHomeAgents, agentType: "codex", state: "idle" }] } : wt,
  );
  const botList = {
    bots: (shapes.botList.bots as Record<string, unknown>[]).map((b) => ({ ...b, ...(opts.botListExtra?.(b) ?? {}) })),
  };
  const chats = (Object.keys(REAL_BOT_NAMES) as RealBotKey[]).map((bot): FakeOrcaRoute => {
    const name = REAL_BOT_NAMES[bot];
    const seats = (opts.seats ?? []).filter((s) => String(s.id).endsWith(`-${bot}`));
    return { prefix: "bot chats", bot: name, result: { bot: name, chats: [...shapes.botChats(name).chats, ...seats] } };
  });
  return [
    { prefix: "worktree ps", result: { ...shapes.worktreePs, worktrees: [...worktrees, ...(opts.withGroupHome === false ? [] : [home])], truncated: false } },
    { prefix: "worktree list", result: { worktrees: [] } },
    { prefix: "project setups", result: { setups: [] } },
    { prefix: "repo list", result: { repos: [] } },
    { prefix: "agent installed", result: { agents: [] } },
    { prefix: "bot list", result: botList },
    ...chats,
    { prefix: "bot item list", result: { items: [] } },
    { prefix: "bot tools", result: { own: [], inherited: [] } },
    { prefix: "automations list", result: { automations: [] } },
    { prefix: "orchestration run-list", result: { runs: [] } },
    { prefix: "orchestration worker-list", result: { workers: [] } },
    { prefix: "account list", result: {} },
    { prefix: "ports", result: { ports: [] } },
    { prefix: "environment list", result: { environments: [] } },
  ];
}

type InventoryPayload = {
  complete: Record<string, boolean>;
  groups: { groupKey?: string; name: string; members: { orcaBotId: string; orcaSessionId: string }[] }[];
  sessions: { orcaSessionId: string; workspaceKey?: string | null }[];
};

async function collect(routes: FakeOrcaRoute[], botsRoot: string): Promise<InventoryPayload> {
  const collected = await collectLocalInventory({ runOrca: runOrca(routes), botsRoot });
  return buildV3Payload("inventory", collected) as unknown as InventoryPayload;
}

describe("Bridge 进程内：席位计数与完整性", () => {
  let botsRoot = "";
  before(() => {
    botsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oa-reconcile-bots-"));
  });

  it("bot list 说还有打开的会话却一条都没回来：sessions 与 groups 都 false", async () => {
    const seat = seatRow("bot-group-member-dev-mimo", "开发组");
    const routes = cliRoutes(botsRoot, { seats: [seat], botListExtra: (b) => (b.id === REAL_BOT_IDS.mimo ? { chats: { count: 3, home: 1 } } : {}) });
    // mimo 的 chats 应答为空数组，但它的清单行 count = 3
    const broken = routes.map((r) => (r.prefix === "bot chats" && r.bot === REAL_BOT_NAMES.mimo ? { prefix: r.prefix, bot: r.bot, result: { chats: [] } } : r));
    const payload = await collect(broken, botsRoot);
    assert.equal(payload.complete.sessions, false);
    assert.equal(payload.complete.groups, false);
  });

  it("从没开过的 Bot（count 0、零会话）挨着有会话的 Bot：两个标记都 true", async () => {
    const seat = seatRow("bot-group-member-dev-mimo", "开发组");
    const routes = cliRoutes(botsRoot, {
      seats: [seat],
      botListExtra: (b) => (b.id === REAL_BOT_IDS.docs ? { chats: { count: 0, home: 0 } } : {}),
    });
    const emptied = routes.map((r) => (r.prefix === "bot chats" && r.bot === REAL_BOT_NAMES.docs ? { prefix: r.prefix, bot: r.bot, result: { chats: [] } } : r));
    const payload = await collect(emptied, botsRoot);
    assert.equal(payload.complete.sessions, true);
    assert.equal(payload.complete.groups, true);
  });

  it("开着的席位还没有标题：groups false，sessions 仍 true", async () => {
    const seat = seatRow("bot-group-member-dev-mimo", null);
    const payload = await collect(cliRoutes(botsRoot, { seats: [seat] }), botsRoot);
    assert.equal(payload.complete.sessions, true);
    assert.equal(payload.complete.groups, false);
  });

  it("席位同时作为 agent 出现在 Bot 主页工作区：不按工作区拆群，一个按名键控的群，席位会话不带 workspaceKey", async () => {
    const seat = seatRow("bot-group-member-dev-mimo", "开发组");
    const payload = await collect(cliRoutes(botsRoot, { seats: [seat], seatInHomeAgents: "bot-group-member-dev-mimo", withGroupHome: false }), botsRoot);
    assert.equal(payload.groups.length, 1, "一个群，不按 Bot 拆开");
    assert.equal(payload.groups[0].groupKey, "name:开发组");
    const session = payload.sessions.find((s) => s.orcaSessionId === "bot-group-member-dev-mimo");
    assert.ok(session, "席位会话照常上传");
    assert.ok(!session.workspaceKey, "主页工作区的 key 不补进席位");
    assert.equal(payload.complete.groups, true);
  });
});
