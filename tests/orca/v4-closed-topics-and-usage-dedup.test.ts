// Orca v4 体验精修回归测试：已关闭话题彻底过滤与实时状态翻转、AI 用量跨机同账号去重与防误合（Bridge 3.5.1）
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError } from "@/lib/orca/guard";
import { getSessionDetail } from "@/lib/orca/service";
import { sendOrcaSessionMessage } from "@/lib/orca/session-chat";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import { listBotChats, listV3BotChats } from "@/lib/orca/v3/chats-view";
import { ingestBridgeSyncV3, sanitizeAccountKey } from "@/lib/orca/v3/ingest";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { aggregateUsageFromInstances } from "@/lib/orca/v3/usage-view";
import {
  BRIDGE_VERSION,
  buildV3Payload,
  collectLocalActivity,
  collectUsageFromAccountResult,
  extractUsageAccountKey,
} from "../../scripts/orca/oa-orca-bridge.mjs";
import { buildV3Payloads, REAL_BOT_IDS, retargetV3Payloads } from "./v3-fixture";

let currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = {
  id: dalPath,
  filename: dalPath,
  loaded: true,
  exports: {
    getCurrentUser: async () => currentUser,
    getEnabledApps: async () => getEnabledAppKeys(db),
    isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
    can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
  },
} as unknown as NodeJS.Module;

let getBotDetailRoute: typeof import("@/app/api/orca/bots/[id]/route").GET;
let getBotChatsRoute: typeof import("@/app/api/orca/bots/[id]/chats/route").GET;

function makeAdmin(id: string): CurrentUser {
  return {
    id,
    name: "管理员",
    email: `${id}@v4polish.test`,
    avatarColor: "#334155",
    title: null,
    roleKey: "admin",
    roleName: "超级管理员",
    roles: [],
    departmentId: null,
    departmentName: null,
    permissions: ["admin", "orca:admin", "orca:view", "pms:view"],
    dataScopes: { ...ALL_DATA_SCOPES, pms: "ALL" },
    superAdmin: true,
    railPins: [],
    railOrder: [],
  } as CurrentUser;
}

describe("问题 1：已关闭 Bot 话题彻底过滤、统一查询口径与 activity 实时翻转闭环", () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  let admin: CurrentUser;
  let node: { id: string; name: string };
  let instId: string;
  let hostId: string;
  let botId: string;
  let installationId: string;

  before(async () => {
    ({ GET: getBotDetailRoute } = await import("@/app/api/orca/bots/[id]/route"));
    ({ GET: getBotChatsRoute } = await import("@/app/api/orca/bots/[id]/chats/route"));
    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });

    const role = await db.role.create({
      data: { key: `v4pol-${suffix}`, name: "v4pol", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true },
    });
    const adminRow = await db.user.create({
      data: { email: `v4pol-admin-${suffix}@oa.test`, name: "管理员", passwordHash: "h", roleId: role.id },
    });
    admin = makeAdmin(adminRow.id);

    node = await db.orcaBridgeNode.create({
      data: {
        name: `ClosedTopicHost-${suffix}`,
        tokenHash: `hash-v4pol-${suffix}`,
        tokenPrefix: `oa_v4p_${suffix}`,
        platform: "darwin",
        bridgeVersion: "3.5.1",
        lastSyncedAt: new Date(),
      },
    });
    installationId = `pol-win-${suffix}`;
    const payloads = retargetV3Payloads(buildV3Payloads(), installationId, `pol-mac-${suffix}`);
    await ingestBridgeSyncV3(db, node, payloads.windows, new Date());

    const inst = await db.orcaInstance.findFirstOrThrow({ where: { nodeId: node.id } });
    instId = inst.id;
    const host = await db.orcaHost.findFirstOrThrow({ where: { nodeId: node.id } });
    hostId = host.id;
    const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: instId, orcaBotId: REAL_BOT_IDS.mimo } });
    botId = bot.id;
  });

  it("getV3Bot 与 listBotChats 共享同一排序/去重/closed 过滤口径，并支持 includeClosed / onlyClosed 参数", async () => {
    const now = Date.now();
    // 写入 2 条活跃话题 + 8 条已关闭话题 + 1 条活跃群组 + 1 条已关闭群组
    const openTopicIds: string[] = [];
    for (let i = 1; i <= 2; i++) {
      const s = await db.orcaSession.create({
        data: {
          sessionKey: `${node.id}:local:open-t-${i}-${suffix}`,
          hostId,
          instanceId: instId,
          botId,
          orcaSessionId: `open-t-${i}-${suffix}`,
          sessionKind: "bot_chat",
          isHomeChat: false,
          chatKind: "topic",
          title: `活跃话题-${i}-${suffix}`,
          state: i === 1 ? "working" : "waiting",
          lastActivityAt: new Date(now - i * 1_000),
        },
      });
      openTopicIds.push(s.id);
    }

    const closedTopicIds: string[] = [];
    for (let i = 1; i <= 8; i++) {
      const s = await db.orcaSession.create({
        data: {
          sessionKey: `${node.id}:local:closed-t-${i}-${suffix}`,
          hostId,
          instanceId: instId,
          botId,
          orcaSessionId: `closed-t-${i}-${suffix}`,
          sessionKind: "bot_chat",
          isHomeChat: false,
          chatKind: "topic",
          title: `已关闭话题-${i}-${suffix}`,
          state: "closed",
          lastActivityAt: new Date(now - (10 + i) * 1_000),
        },
      });
      closedTopicIds.push(s.id);
    }

    const openGroup = await db.orcaSession.create({
      data: {
        sessionKey: `${node.id}:local:grp-open-${suffix}`,
        hostId,
        instanceId: instId,
        botId,
        orcaSessionId: `grp-open-${suffix}`,
        sessionKind: "bot_chat",
        isHomeChat: false,
        chatKind: "group",
        groupKey: `gk-open-${suffix}`,
        title: `活跃开发组-${suffix}`,
        state: "waiting",
        lastActivityAt: new Date(now - 5_000),
      },
    });
    const closedGroup = await db.orcaSession.create({
      data: {
        sessionKey: `${node.id}:local:grp-closed-${suffix}`,
        hostId,
        instanceId: instId,
        botId,
        orcaSessionId: `grp-closed-${suffix}`,
        sessionKind: "bot_chat",
        isHomeChat: false,
        chatKind: "group",
        groupKey: `gk-closed-${suffix}`,
        title: `已关闭讨论组-${suffix}`,
        state: "closed",
        lastActivityAt: new Date(now - 6_000),
      },
    });

    // 1. getV3Bot 默认严格排除 closed 话题与 closed 群组，且输出准确 closedTopicCount
    const botDetail = await getV3Bot(db, admin, botId);
    assert.equal(botDetail.chats.topics.some((t) => t.state === "closed"), false, "getV3Bot.chats.topics 默认严禁混入 closed 话题");
    assert.equal(botDetail.chats.groups.some((g) => g.groupKey === closedGroup.groupKey), false, "getV3Bot.chats.groups 默认严禁混入 closed 群组");
    assert.equal(botDetail.chats.groups.some((g) => g.groupKey === openGroup.groupKey), true, "活跃群组应正常展示");
    assert.equal(botDetail.closedTopicCount, 8);
    assert.equal(botDetail.chats.closedTopicCount, 8);

    // 2. listV3BotChats / listBotChats 默认仅未关闭，排序与 getV3Bot 完全一致
    assert.equal(listV3BotChats, listBotChats);
    const defaultChats = await listBotChats(db, admin, botId, { limit: 100 });
    assert.equal(defaultChats.topics.some((t) => t.state === "closed"), false);
    assert.equal(defaultChats.groups.some((g) => g.state === "closed"), false);
    assert.equal(defaultChats.closedTopicCount, 8);
    assert.deepEqual(
      botDetail.chats.topics.map((t) => t.id),
      defaultChats.topics.slice(0, 50).map((t) => t.sessionId),
      "getV3Bot 与 listBotChats 必须共享同一排序与过滤口径",
    );

    // 3. 路由层验证 GET /api/orca/bots/[id] 与 GET /api/orca/bots/[id]/chats 参数口径
    currentUser = admin;
    const botRouteRes = await getBotDetailRoute(
      new NextRequest(`http://localhost/api/orca/bots/${botId}`),
      { params: Promise.resolve({ id: botId }) },
    );
    assert.equal(botRouteRes.status, 200);
    const botRouteJson = (await botRouteRes.json()) as Awaited<ReturnType<typeof getV3Bot>>;
    assert.equal(botRouteJson.chats.topics.some((t) => t.state === "closed"), false);
    assert.equal(botRouteJson.closedTopicCount, 8);

    // includeClosed=false / 0 -> 仍严格排除 closed
    for (const q of ["limit=100", "limit=100&includeClosed=false", "limit=100&includeClosed=0"]) {
      const r = await getBotChatsRoute(
        new NextRequest(`http://localhost/api/orca/bots/${botId}/chats?${q}`),
        { params: Promise.resolve({ id: botId }) },
      );
      assert.equal(r.status, 200);
      const j = (await r.json()) as Awaited<ReturnType<typeof listBotChats>>;
      assert.equal(j.topics.some((t) => t.state === "closed"), false, `查询 ?${q} 不得包含 closed 话题`);
      assert.equal(j.closedTopicCount, 8);
    }

    // includeClosed=true / 1 -> 必须包含全部 8 条 closed 话题
    for (const q of ["limit=100&includeClosed=true", "limit=100&includeClosed=1"]) {
      const r = await getBotChatsRoute(
        new NextRequest(`http://localhost/api/orca/bots/${botId}/chats?${q}`),
        { params: Promise.resolve({ id: botId }) },
      );
      assert.equal(r.status, 200);
      const j = (await r.json()) as Awaited<ReturnType<typeof listBotChats>>;
      const closedInResp = j.topics.filter((t) => t.state === "closed");
      assert.equal(closedInResp.length, 8, `查询 ?${q} 必须返回全部 8 条已关闭话题`);
      assert.equal(j.closedTopicCount, 8);
    }

    // onlyClosed=1 / onlyClosed=true -> 仅返回已关闭话题（支持点击展开「已关闭话题 (8)」）
    for (const q of ["limit=100&onlyClosed=1", "limit=100&onlyClosed=true"]) {
      const r = await getBotChatsRoute(
        new NextRequest(`http://localhost/api/orca/bots/${botId}/chats?${q}`),
        { params: Promise.resolve({ id: botId }) },
      );
      assert.equal(r.status, 200);
      const j = (await r.json()) as Awaited<ReturnType<typeof listBotChats>>;
      assert.equal(j.topics.length, 8);
      assert.ok(j.topics.every((t) => t.state === "closed"));
      assert.equal(j.closedTopicCount, 8);
    }

    // 4. 选中已关闭话题：可只读查看历史，canReply=false，服务端拒绝发消息（409 session_closed）
    const closedSid = closedTopicIds[0];
    const closedDetail = await getSessionDetail(db, admin, closedSid);
    assert.equal(closedDetail.state, "closed");
    assert.equal(closedDetail.canReply, false);
    await assert.rejects(
      () => sendOrcaSessionMessage(db, admin, closedSid, { message: "尝试发往已关闭话题" }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 409 && e.code === "session_closed",
    );

    // 5. overview.activeBotChats 不含已关闭会话，含活跃 working 会话
    const ov = await loadOrcaOverview(db, admin);
    assert.equal(ov.activeBotChats.some((c) => c.state === "closed" || closedTopicIds.includes(c.sessionId)), false);
    assert.equal(ov.activeBotChats.some((c) => c.sessionId === openTopicIds[0]), true);
  });

  it("Bridge activity 同步闭环：Orca 客户端关闭活跃话题后，下一次 activity 立即将 DB state 翻转为 closed 且不被 workspace_agent 反悔", async () => {
    const topicOrcaId = `live-flip-topic-${suffix}`;
    const fixedTime = "2026-12-11T04:00:00.000Z";

    // 1. 初始 activity 上报：该话题处于活跃状态（closed: false）
    const runOrcaMock = (closed: boolean) => async (args: string[]) => {
      const cmd = args.slice(0, 2).join(" ");
      if (cmd === "worktree ps") {
        return {
          ok: true,
          result: {
            installationId,
            worktrees: [
              {
                worktreeId: "oa::main",
                worktreeInstanceId: "oa-main-inst",
                displayName: "OA",
                repoId: "repo-oa",
                agents: [
                  // 模拟同一会话同时作为 worktree agent 出现且处于 working 状态
                  { orcaSessionId: topicOrcaId, agentType: "codex", state: "working", taskTitle: "活跃中" },
                ],
              },
            ],
          },
          _meta: { runtimeId: `runtime-${installationId}` },
        };
      }
      if (cmd === "bot list") {
        return {
          ok: true,
          result: { bots: [{ id: REAL_BOT_IDS.mimo, name: "Mimo", agent: "codex", specialty: "主责", paused: false }] },
        };
      }
      if (cmd === "bot chats") {
        return {
          ok: true,
          result: {
            chats: [
              {
                id: topicOrcaId,
                title: "实时关闭验证话题",
                home: false,
                closed,
                lastAsked: "测试提问",
                lastSaid: "测试回复",
                lastActivityAt: fixedTime,
              },
            ],
          },
        };
      }
      if (cmd === "bot item") return { ok: true, result: { items: [] } };
      if (cmd === "orchestration worker-list") return { ok: true, result: { workers: [] } };
      if (cmd === "agent read") {
        // 模拟关闭后跳过或无法拉取消息正文（无 entries）
        return { ok: false, error: "chat closed" };
      }
      if (cmd === "status") return { ok: true, result: { runtime: { appVersion: "0.20.0" } } };
      return { ok: true, result: {} };
    };

    const actOpen = await collectLocalActivity({ runOrca: runOrcaMock(false) });
    const openPayload = buildV3Payload("activity", actOpen);
    await ingestBridgeSyncV3(db, node, openPayload, new Date("2026-12-11T04:01:00.000Z"));

    const rowBefore = await db.orcaSession.findFirstOrThrow({
      where: { hostId, orcaSessionId: topicOrcaId },
    });
    assert.equal(rowBefore.state, "waiting");

    // 模拟 OA 发送过续聊将其置为 working，确保 working 态同样会被 activity 的 closed 翻转
    await db.orcaSession.update({ where: { id: rowBefore.id }, data: { state: "working" } });
    const ovBefore = await loadOrcaOverview(db, admin);
    assert.equal(ovBefore.activeBotChats.some((c) => c.sessionId === rowBefore.id), true);

    // 2. 用户在 Orca 中关闭该话题：下一次 activity（无需 inventory，且 lastActivityAt 不变、agent read 失败无 entries）
    const actClosed = await collectLocalActivity({ runOrca: runOrcaMock(true), stateCache: actOpen.nextCache });
    const closedSess = actClosed.sessions.find((s: { orcaSessionId: string }) => s.orcaSessionId === topicOrcaId);
    assert.ok(closedSess, "activity 必须采集到已关闭的 bot_chat");
    assert.equal(closedSess.state, "closed", "Bridge 必须将 closed:true 映射为 state:closed 且不被 worktree agent 覆盖");

    const closedPayload = buildV3Payload("activity", actClosed);
    await ingestBridgeSyncV3(db, node, closedPayload, new Date("2026-12-11T04:02:00.000Z"));

    const rowAfter = await db.orcaSession.findUniqueOrThrow({ where: { id: rowBefore.id } });
    assert.equal(rowAfter.state, "closed", "ingest activity 必须立即将 DB state 翻转为 closed");

    // 3. 即使后续收到陈旧的空 workspace_agent 上报（state=working），也绝不能把已关闭 bot_chat 翻回活跃
    await ingestBridgeSyncV3(
      db,
      node,
      {
        protocolVersion: 3,
        bridgeVersion: "3.5.1",
        layer: "activity",
        instance: { installationId, name: node.name, platform: "darwin", agents: [] },
        peers: [],
        sessions: [
          {
            orcaSessionId: topicOrcaId,
            sessionKind: "workspace_agent",
            title: "OA",
            state: "working",
            lastActivityAt: "2026-12-11T04:03:00.000Z",
          },
        ],
      },
      new Date("2026-12-11T04:03:00.000Z"),
    );
    const rowAfterStaleAgent = await db.orcaSession.findUniqueOrThrow({ where: { id: rowBefore.id } });
    assert.equal(rowAfterStaleAgent.state, "closed", "陈旧 workspace_agent 上报绝不能把已关闭 bot_chat 改回活跃");

    // 4. 视图侧彻底过滤：getV3Bot / listBotChats(open) / overview.activeBotChats / overview.activeAgents 全部不含该话题
    const [botAfter, chatsAfter, ovAfter] = await Promise.all([
      getV3Bot(db, admin, botId),
      listBotChats(db, admin, botId, { limit: 100 }),
      loadOrcaOverview(db, admin),
    ]);
    assert.equal(botAfter.chats.topics.some((t) => t.id === rowBefore.id), false);
    assert.equal(chatsAfter.topics.some((t) => t.sessionId === rowBefore.id), false);
    assert.equal(ovAfter.activeBotChats.some((c) => c.sessionId === rowBefore.id), false);
    assert.equal(
      (ovAfter.activeAgents as { sessionId?: string | null }[]).some((a) => a.sessionId === rowBefore.id),
      false,
      "已关闭 bot_chat 不得再以 activeAgents 冒充活跃会话",
    );
  });

  it("前端组件契约检查：左栏过滤已关闭 + 默认折叠「已关闭话题」+ 顶/底只读提示 + 用量多主机标签", () => {
    const railSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/chat/chat-rail.tsx"), "utf8");
    const streamSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/chat/chat-stream.tsx"), "utf8");
    const composerSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/chat/chat-composer.tsx"), "utf8");
    const usageDrawerSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/usage/usage-drawer.tsx"), "utf8");

    assert.match(railSrc, /!isClosedChatState\(c\.state\)/, "左栏开放分区统一走 normalizeChatState 口径（closed / archived / 大小写不敏感）");
    assert.match(railSrc, /已关闭话题/);
    assert.match(railSrc, /data-orca-rail-closed-badge/);
    assert.match(streamSrc, /data-orca-chat-closed-banner/);
    assert.match(streamSrc, /该话题已在 Orca 中关闭，无法继续发送消息/);
    assert.match(composerSrc, /该话题已在 Orca 中关闭，无法继续发送消息/);
    assert.match(usageDrawerSrc, /data-orca-usage-hosts/);
    assert.match(usageDrawerSrc, /data-orca-usage-host=/);
  });
});

describe("问题 2：Bridge 3.5.1 账号云端身份提取、服务端 sanitizeAccountKey 与跨机同账号去重", () => {
  it("Bridge 3.5.1 extractUsageAccountKey：跨机相同 subject/email/providerAccountId 产出一致 g:<12hex>，不同账号绝不碰撞，本地兜底产出 l:<12hex>，零明文泄露", () => {
    assert.equal(BRIDGE_VERSION, "3.5.3");

    // 1. Antigravity 真机场景：Win 与 Mac 的 activeAccountId 为不同随机 UUID，但 currentAccount.subject / email 一致
    const winAntigravity = {
      antigravity: {
        activeAccountId: "d94dac87638c-win-random-uuid",
        currentAccount: {
          id: "d94dac87638c-win-random-uuid",
          subject: "google-sub-788778b47e7c",
          email: "Owner@Company.Example",
        },
      },
      rateLimits: {
        antigravity: {
          status: "ok",
          planType: "pro",
          session: { usedPercent: 25, resetsAt: "2026-12-11T10:00:00.000Z" },
        },
      },
    };
    const macAntigravity = {
      antigravity: {
        activeAccountId: "9783bba16759-mac-random-uuid",
        currentAccount: {
          id: "9783bba16759-mac-random-uuid",
          subject: "google-sub-788778b47e7c",
          email: "owner@company.example",
        },
      },
      rateLimits: {
        antigravity: {
          status: "ok",
          planType: "pro",
          session: { usedPercent: 30, resetsAt: "2026-12-11T10:00:00.000Z" },
        },
      },
    };
    const winKey = extractUsageAccountKey(winAntigravity, "antigravity", "antigravity", winAntigravity.rateLimits.antigravity);
    const macKey = extractUsageAccountKey(macAntigravity, "antigravity", "antigravity", macAntigravity.rateLimits.antigravity);
    assert.ok(winKey);
    assert.match(winKey, /^g:[0-9a-f]{12}$/);
    assert.equal(winKey, macKey, "不同 activeAccountId 但相同 subject/email 必须产出完全一致的 g:<12hex>");

    // 2. 无 subject 仅有 email（大小写与空格差异）：同样跨机一致
    const winEmailOnly = {
      antigravity: {
        activeAccountId: "win-uuid-a",
        accounts: [
          { id: "other-id", email: "other@company.example" },
          { id: "win-uuid-a", email: "  Dev.User@Company.Example  " },
        ],
      },
      rateLimits: { antigravity: { status: "ok" } },
    };
    const macEmailOnly = {
      antigravity: {
        activeAccountId: "mac-uuid-b",
        accounts: [{ id: "mac-uuid-b", email: "dev.user@company.example" }],
      },
      rateLimits: { antigravity: { status: "ok" } },
    };
    const emailWinKey = extractUsageAccountKey(winEmailOnly, "antigravity", "antigravity", winEmailOnly.rateLimits.antigravity);
    const emailMacKey = extractUsageAccountKey(macEmailOnly, "antigravity", "antigravity", macEmailOnly.rateLimits.antigravity);
    assert.ok(emailWinKey);
    assert.match(emailWinKey, /^g:[0-9a-f]{12}$/);
    assert.equal(emailWinKey, emailMacKey, "从 top.accounts 反查激活账号的 email 应忽略大小写并跨机一致");

    // 3. 两台机器登录不同 email / subject -> 产出不同的 g:<12hex>
    const otherUserAg = {
      antigravity: {
        activeAccountId: "mac-uuid-c",
        currentAccount: { id: "mac-uuid-c", subject: "google-sub-different-person", email: "colleague@company.example" },
      },
      rateLimits: { antigravity: { status: "ok" } },
    };
    const otherKey = extractUsageAccountKey(otherUserAg, "antigravity", "antigravity", otherUserAg.rateLimits.antigravity);
    assert.ok(otherKey);
    assert.match(otherKey, /^g:[0-9a-f]{12}$/);
    assert.notEqual(otherKey, winKey, "不同 subject/email 必须产出不同的 g:<12hex>");

    // 4. Codex 真机形态（Windows / MacBook 一致）：activeAccountId: null + accounts: [] + systemDefault.providerAccountId -> 跨机产出一致的 g:<12hex>
    //    （显式 activeAccountId 指向反查不到的非默认账号时改为 l:，见 v4-block-review-fixes 第二轮 Major 3）
    const codexWin = {
      codex: { activeAccountId: null, accounts: [], systemDefault: { providerAccountId: "acct_codex_37876b9ee6dd" } },
      rateLimits: { codex: { status: "ok", session: { usedPercent: 12 } }, codexTarget: "systemDefault" },
    };
    const codexMac = {
      codex: { activeAccountId: null, accounts: [], systemDefault: { providerAccountId: "acct_codex_37876b9ee6dd" } },
      rateLimits: { codex: { status: "ok", session: { usedPercent: 15 } } },
    };
    const codexWinKey = extractUsageAccountKey(codexWin, "codex", "codex", codexWin.rateLimits.codex);
    const codexMacKey = extractUsageAccountKey(codexMac, "codex", "codex", codexMac.rateLimits.codex);
    assert.ok(codexWinKey);
    assert.match(codexWinKey, /^g:[0-9a-f]{12}$/);
    assert.equal(codexWinKey, codexMacKey, "Codex systemDefault.providerAccountId 必须产出相同的 g:<12hex>");

    // 5. rateLimits[key + "Accounts"] 中 active: true 也能反查云端身份
    const rlAccountsResult = {
      rateLimits: {
        gemini: { status: "ok", session: { usedPercent: 20 } },
        geminiAccounts: [
          { id: "inactive-1", active: false, email: "inactive@company.example" },
          { id: "active-2", active: true, email: "active-gem@company.example" },
        ],
      },
    };
    const rlKey = extractUsageAccountKey(rlAccountsResult, "gemini", "gemini", rlAccountsResult.rateLimits.gemini);
    assert.ok(rlKey);
    assert.match(rlKey, /^g:[0-9a-f]{12}$/);

    // 6. 仅有本地 accountId / activeAccountId（无任何跨机稳定身份）-> 产出 l:<12hex>
    const localOnlyResult = {
      claude: { activeAccountId: "local-random-uuid-1234" },
      rateLimits: { claude: { status: "ok", accountId: "local-row-id-5678", session: { usedPercent: 5 } } },
    };
    const localKey = extractUsageAccountKey(localOnlyResult, "claude", "claude", localOnlyResult.rateLimits.claude);
    assert.ok(localKey);
    assert.match(localKey, /^l:[0-9a-f]{12}$/, "仅有本地 accountId 时必须产出 l:<12hex>");

    // 7. 无任何账号标识（如 opencode-go）-> 返回 null
    const anonResult = { rateLimits: { "opencode-go": { status: "ok", monthly: { usedPercent: 40 } } } };
    assert.equal(extractUsageAccountKey(anonResult, "opencode-go", "opencode-go", anonResult.rateLimits["opencode-go"]), null);

    // 8. 原始邮箱与凭据绝不出现在 collectUsageFromAccountResult 输出中
    const collected = collectUsageFromAccountResult(winAntigravity);
    const serialized = JSON.stringify(collected);
    for (const sensitive of ["Owner@Company.Example", "owner@company.example", "google-sub-788778b47e7c", "d94dac87638c-win-random-uuid"]) {
      assert.equal(serialized.includes(sensitive), false, `用量输出严禁泄露原始标识：${sensitive}`);
    }
  });

  it("服务端 sanitizeAccountKey 与 ingest 校验：放行 g:/l:/旧版 12hex，严拒明文邮箱与过长字符串", async () => {
    assert.equal(sanitizeAccountKey("g:788778b47e7c"), "g:788778b47e7c");
    assert.equal(sanitizeAccountKey("G:AABBCCDDEEFF"), "g:aabbccddeeff");
    assert.equal(sanitizeAccountKey("l:d94dac87638c"), "l:d94dac87638c");
    assert.equal(sanitizeAccountKey("aabbccddeeff"), "aabbccddeeff");
    assert.equal(sanitizeAccountKey("owner@company.example"), null);
    assert.equal(sanitizeAccountKey("g:owner@company.example"), null);
    assert.equal(sanitizeAccountKey("x:788778b47e7c"), null);
    assert.equal(sanitizeAccountKey("a".repeat(32)), null);
    assert.equal(sanitizeAccountKey("g:" + "a".repeat(20)), null);
    assert.equal(sanitizeAccountKey("short"), null);
    assert.equal(sanitizeAccountKey(null), null);

    // 通过 ingestBridgeSyncV3 端到端验证明文邮箱不会落入数据库 usageJson
    const suffix = Math.random().toString(36).slice(2, 8);
    const n = await db.orcaBridgeNode.create({
      data: { name: `UsageSan-${suffix}`, tokenHash: `h-usan-${suffix}`, tokenPrefix: `oa_us_${suffix}`, platform: "darwin", bridgeVersion: "3.5.1" },
    });
    const instInstall = `usan-inst-${suffix}`;
    await ingestBridgeSyncV3(
      db,
      n,
      {
        protocolVersion: 3,
        bridgeVersion: "3.5.1",
        layer: "inventory",
        instance: { installationId: instInstall, name: "UsageSanHost", platform: "darwin", agents: [] },
        peers: [],
        usage: [
          { provider: "antigravity", status: "ok", accountKey: "g:788778b47e7c", sessionPercent: 30 },
          { provider: "codex", status: "ok", accountKey: "l:d94dac87638c", sessionPercent: 10 },
          { provider: "claude", status: "ok", accountKey: "aabbccddeeff", sessionPercent: 20 },
          { provider: "gemini", status: "ok", accountKey: "leak@company.example", sessionPercent: 15 },
        ],
        complete: { usage: true },
      },
      new Date(),
    );
    const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: instInstall } });
    assert.ok(inst.usageJson);
    assert.equal(inst.usageJson.includes("leak@company.example"), false, "ingest 绝不得将明文邮箱写入 usageJson");
    const stored = JSON.parse(inst.usageJson) as { provider: string; accountKey: string | null }[];
    assert.equal(stored.find((x) => x.provider === "antigravity")?.accountKey, "g:788778b47e7c");
    assert.equal(stored.find((x) => x.provider === "codex")?.accountKey, "l:d94dac87638c");
    assert.equal(stored.find((x) => x.provider === "claude")?.accountKey, "aabbccddeeff");
    assert.equal(stored.find((x) => x.provider === "gemini")?.accountKey, null);
  });

  it("usage-view.ts：双机同 g: 合并、双机不同 g: 绝不误合（即使 resetsAt 偶合）、3.5.1 与 3.5.0 / 双 l: 按 ±5000ms 重置时间与 bucket 兜底合并、双 null 合并", () => {
    const now = new Date("2026-12-11T05:00:00.000Z");
    const tOlder = "2026-12-11T04:50:00.000Z";
    const tNewer = "2026-12-11T04:56:00.000Z";
    const resetExact = "2026-12-11T10:00:00.000Z";
    const resetPlus3s = "2026-12-11T10:00:03.000Z"; // +3000ms，在 ±5000ms 内
    const resetPlus8s = "2026-12-11T10:00:08.000Z"; // +8000ms，超出 ±5000ms

    const winInst = {
      id: "inst-win-dedup",
      name: "MimoDesktop",
      usageJson: JSON.stringify([
        // 1. 双机相同 g:（Antigravity 同账号）
        { provider: "antigravity", status: "ok", planType: "pro", accountKey: "g:788778b47e7c", sessionPercent: 40, sessionResetsAt: resetExact, updatedAt: tOlder },
        // 2. 双机不同 g: 但 resetsAt 偶合完全一致（Claude 两个不同邮箱账号）-> 绝不合并！
        { provider: "claude", status: "ok", planType: "max", accountKey: "g:111111111111", sessionPercent: 55, sessionResetsAt: resetExact, weeklyPercent: 70, weeklyResetsAt: "2026-12-15T00:00:00.000Z", updatedAt: tOlder },
        // 3. 3.5.1 (g:) vs 旧版 3.5.0 (无前缀本地 UUID 哈希)，resetsAt 在 ±5000ms 内一致 -> 兜底合并！
        { provider: "codex", status: "ok", planType: "pro", accountKey: "g:37876b9ee6dd", sessionPercent: 22, sessionResetsAt: resetExact, updatedAt: tNewer },
        // 4. 双机本地 l: 兜底 + 同名 bucket.resetsAt 在 ±5000ms 内一致 -> 合并！
        { provider: "gemini", status: "ok", accountKey: "l:aaaaaaaaaaaa", buckets: [{ name: "pro", usedPercent: 30, resetsAt: resetExact }], updatedAt: tOlder },
        // 5. 双机本地 l: 但 resetsAt 差 8 秒（>5000ms）-> 不合并！
        { provider: "cursor", status: "ok", accountKey: "l:cccccccccccc", sessionPercent: 10, sessionResetsAt: resetExact, updatedAt: tOlder },
        // 6. 双机均为 null（如 opencode-go）且 planType 不冲突 -> 合并！
        { provider: "opencode-go", status: "ok", accountKey: null, monthlyPercent: 18, updatedAt: tOlder },
      ]),
      lastInventoryAt: new Date(tOlder),
      lastHeartbeatAt: new Date(tOlder),
    };

    const macInst = {
      id: "inst-mac-dedup",
      name: "MimoXdeMacBook-Pro.local",
      usageJson: JSON.stringify([
        // 1. 相同 g:（更新的 44% 胜出）
        { provider: "antigravity", status: "ok", planType: "pro", accountKey: "g:788778b47e7c", sessionPercent: 44, sessionResetsAt: resetExact, updatedAt: tNewer },
        // 2. 不同 g:（g:222222222222 != g:111111111111），即使 resetsAt 与 planType 100% 相同也绝不合并！
        { provider: "claude", status: "ok", planType: "max", accountKey: "g:222222222222", sessionPercent: 12, sessionResetsAt: resetExact, weeklyPercent: 15, weeklyResetsAt: "2026-12-15T00:00:00.000Z", updatedAt: tNewer },
        // 3. 旧版 3.5.0 无前缀本地 UUID 哈希（与 Win 的 g:37876b9ee6dd resetsAt 差 3s）-> 自动合并！
        { provider: "codex", status: "ok", planType: "pro", accountKey: "9783bba16759", sessionPercent: 19, sessionResetsAt: resetPlus3s, updatedAt: tOlder },
        // 4. 另一本地 l:，bucket.resetsAt 差 3s -> 自动合并！
        { provider: "gemini", status: "ok", accountKey: "l:bbbbbbbbbbbb", buckets: [{ name: "pro", usedPercent: 35, resetsAt: resetPlus3s }], updatedAt: tNewer },
        // 5. 另一本地 l:，resetsAt 差 8s -> 禁止合并！
        { provider: "cursor", status: "ok", accountKey: "l:dddddddddddd", sessionPercent: 60, sessionResetsAt: resetPlus8s, updatedAt: tNewer },
        // 6. opencode-go 双 null -> 合并且取较新 21%！
        { provider: "opencode-go", status: "ok", accountKey: null, monthlyPercent: 21, updatedAt: tNewer },
      ]),
      lastInventoryAt: new Date(tNewer),
      lastHeartbeatAt: new Date(tNewer),
    };

    // 正反两种主机顺序均须得到完全一致结果
    for (const pair of [[winInst, macInst], [macInst, winInst]]) {
      const dto = aggregateUsageFromInstances(pair, now);

      // 1. Antigravity：双机同 g: 合并为 1 个账号，含 2 台主机，取最新 44%
      const ag = dto.providers.find((p) => p.provider === "antigravity");
      assert.ok(ag);
      assert.equal(ag.accounts.length, 1);
      assert.deepEqual(ag.accounts[0].hosts, ["MimoDesktop", "MimoXdeMacBook-Pro.local"]);
      assert.equal(ag.accounts[0].windows.find((w) => w.kind === "session")?.usedPercent, 44);

      // 2. Claude：双机不同 g: 绝不合并，保留 2 个独立账号并各自标注所属主机
      const claude = dto.providers.find((p) => p.provider === "claude");
      assert.ok(claude);
      assert.equal(claude.accounts.length, 2, "不同 g: 账号即便 resetsAt 偶合也绝禁止合并");
      assert.deepEqual(
        claude.accounts.map((a) => a.hosts),
        [["MimoDesktop"], ["MimoXdeMacBook-Pro.local"]],
      );

      // 3. Codex：3.5.1 (g:) 与 3.5.0 (无前缀本地 UUID) 在 ±5000ms 内合并为 1 个账号、2 台主机
      const codex = dto.providers.find((p) => p.provider === "codex");
      assert.ok(codex);
      assert.equal(codex.accounts.length, 1);
      assert.deepEqual(codex.accounts[0].hosts, ["MimoDesktop", "MimoXdeMacBook-Pro.local"]);
      assert.equal(codex.accounts[0].windows.find((w) => w.kind === "session")?.usedPercent, 22);

      // 4. Gemini：双 l: 凭同名 bucket.resetsAt (±5000ms) 合并为 1 个账号、2 台主机
      const gemini = dto.providers.find((p) => p.provider === "gemini");
      assert.ok(gemini);
      assert.equal(gemini.accounts.length, 1);
      assert.deepEqual(gemini.accounts[0].hosts, ["MimoDesktop", "MimoXdeMacBook-Pro.local"]);
      assert.equal(gemini.accounts[0].buckets[0]?.usedPercent, 35);

      // 5. Cursor：双 l: 但 resetsAt 差 8 秒 -> 不合并
      const cursor = dto.providers.find((p) => p.provider === "cursor");
      assert.ok(cursor);
      assert.equal(cursor.accounts.length, 2);

      // 6. OpenCode Go：双 null -> 合并为 1 个账号、2 台主机
      const ocg = dto.providers.find((p) => p.provider === "opencode-go");
      assert.ok(ocg);
      assert.equal(ocg.accounts.length, 1);
      assert.deepEqual(ocg.accounts[0].hosts, ["MimoDesktop", "MimoXdeMacBook-Pro.local"]);
      assert.equal(ocg.accounts[0].windows.find((w) => w.kind === "monthly")?.usedPercent, 21);
    }

    // 额外防误合：planType 冲突（pro vs max）时即使 resetsAt 一致也不得合并
    const planConflictDto = aggregateUsageFromInstances(
      [
        {
          id: "inst-a",
          name: "HostA",
          usageJson: JSON.stringify([{ provider: "antigravity", status: "ok", planType: "pro", accountKey: "l:111111111111", sessionPercent: 10, sessionResetsAt: resetExact, updatedAt: tNewer }]),
          lastInventoryAt: new Date(tNewer),
          lastHeartbeatAt: new Date(tNewer),
        },
        {
          id: "inst-b",
          name: "HostB",
          usageJson: JSON.stringify([{ provider: "antigravity", status: "ok", planType: "max", accountKey: "l:222222222222", sessionPercent: 20, sessionResetsAt: resetExact, updatedAt: tNewer }]),
          lastInventoryAt: new Date(tNewer),
          lastHeartbeatAt: new Date(tNewer),
        },
      ],
      now,
    );
    assert.equal(planConflictDto.providers[0]?.accounts.length, 2, "planType 冲突时不得跨机兜底合并");
  });
});
