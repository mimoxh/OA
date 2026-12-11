// Orca v4 体验精修回归测试：已关闭话题彻底过滤与实时状态翻转、AI 用量跨机同账号去重与防误合（Bridge 3.5.1）
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { after, before, describe, it } from "node:test";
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
  botOpenTabIndex,
  buildV3Payload,
  collectLocalActivity,
  collectLocalInventory,
  collectUsageFromAccountResult,
  extractUsageAccountKey,
  mergeV3Sessions,
  resolveBotChatState,
} from "../../scripts/orca/oa-orca-bridge.mjs";
import { issueBridgePairToken } from "@/lib/orca/bridge";
import { upsertIncrementalSession } from "@/lib/orca/commands";
import {
  applySessionStateEvent,
  chatStateTier,
  isFoldedTopicState,
  isHardClosedChatState,
  isInactiveChatState,
  normalizeChatState,
} from "@/lib/orca/v3/chat-state";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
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
    // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
    await db.orcaBridgeNode.updateMany({ data: { createdById: adminRow.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: adminRow.id } });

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
    // v5：ChatRail 已随 /orca Bot 会话页签移除，话题侧栏契约由 IM 原生 OrcaBotChatView 承接
    const railSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/chat/orca-bot-chat-view.tsx"), "utf8");
    const streamSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/chat/chat-stream.tsx"), "utf8");
    const composerSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/chat/chat-composer.tsx"), "utf8");
    const usageDrawerSrc = fs.readFileSync(path.resolve(process.cwd(), "src/components/orca/usage/usage-drawer.tsx"), "utf8");

    assert.match(railSrc, /!isFoldedTopicState\(c\.state\)/, "左栏开放分区统一走折叠口径（closed / archived / inactive，大小写不敏感）");
    assert.match(railSrc, /历史 \/ 已关闭话题/);
    assert.match(railSrc, /data-orca-rail-closed-badge/);
    assert.match(railSrc, /已收起/);
    assert.match(railSrc, /data-orca-rail-inactive-badge/);
    assert.match(streamSrc, /data-orca-chat-closed-banner/);
    assert.match(streamSrc, /该话题已在 Orca 中归档关闭，无法继续发送消息/);
    assert.match(composerSrc, /该话题已在 Orca 中归档关闭，无法继续发送消息/);
    assert.match(composerSrc, /data-orca-chat-inactive-hint/);
    assert.match(usageDrawerSrc, /data-orca-usage-hosts/);
    assert.match(usageDrawerSrc, /data-orca-usage-host=/);
  });
});

describe("问题 2：Bridge 3.5.1 账号云端身份提取、服务端 sanitizeAccountKey 与跨机同账号去重", () => {
  it("Bridge 3.5.1 extractUsageAccountKey：跨机相同 subject/email/providerAccountId 产出一致 g:<12hex>，不同账号绝不碰撞，本地兜底产出 l:<12hex>，零明文泄露", () => {
    assert.equal(BRIDGE_VERSION, "3.5.4");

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

describe("[标签页活跃话题] botOpenTabIndex / resolveBotChatState 单元口径", () => {
  const ps = [
    {
      botHome: true,
      bot: "Mimo_mac",
      agents: [
        { orcaSessionId: "home-c", state: "waiting" },
        { orcaSessionId: "t-open", state: "working" },
        { orcaSessionId: "t-done", state: "done" },
        { orcaSessionId: "t-dup", state: "done" },
        { orcaSessionId: "t-dup", state: "working" },
      ],
    },
  ];
  const idx = botOpenTabIndex(ps, true);
  const tabs = idx.get("Mimo_mac");

  it("索引与状态判定：开放话题按标签页实况取 working / waiting，缺席话题 inactive，home / 群组 / closed 特例", () => {
    assert.ok(tabs, "botHome 工作区必须建立索引条目");
    assert.equal(resolveBotChatState({ id: "t-open" }, tabs), "working", "标签页 agent working → working");
    assert.equal(resolveBotChatState({ id: "t-done" }, tabs), "waiting", "标签页 agent done → waiting");
    assert.equal(resolveBotChatState({ id: "t-dup" }, tabs), "working", "同一 id 重复出现时 working 优先");
    assert.equal(resolveBotChatState({ id: "t-absent" }, tabs), "inactive", "标签页已关闭（不在 agents）→ inactive");
    assert.equal(resolveBotChatState({ id: "t-open", closed: true }, tabs), "closed", "closed: true 即使标签页开着也是 closed");
    assert.equal(resolveBotChatState({ id: "home-c", home: true }, tabs), "waiting", "home 按实况");
    assert.equal(resolveBotChatState({ id: "home-absent", home: true }, tabs), "waiting", "home 即使不在 agents 里也绝不 inactive");
    assert.equal(resolveBotChatState({ id: "home-x", home: true }, null), "waiting", "无 botHome 信息时 home fail-safe waiting");
    assert.equal(resolveBotChatState({ id: "bot-group-member-x" }, tabs), "waiting", "bot-group-member-* 群成员会话恒 waiting");
    assert.equal(resolveBotChatState({ id: "t-absent", kind: "group" }, tabs), "waiting", "kind=group 恒 waiting");
    assert.equal(resolveBotChatState({ id: "t-absent", chatKind: "group" }, tabs), "waiting", "chatKind=group 恒 waiting");
  });

  it("fail-safe 与边界：无 botHome / psOk=false / 非数组 → 全部 fallback waiting；agents 为空 → 普通话题全 inactive；wt.bot 对象形态", () => {
    assert.equal(botOpenTabIndex(ps, false).size, 0, "psOk !== true → 空索引");
    assert.equal(botOpenTabIndex(null, true).size, 0, "非数组 → 空索引");
    assert.equal(botOpenTabIndex([{ botHome: false, bot: "Mimo_mac", agents: [{ orcaSessionId: "t1" }] }], true).size, 0, "非 botHome 不建索引");
    assert.equal(resolveBotChatState({ id: "any" }, null), "waiting", "无索引条目 → 非 closed 一律 waiting（fail-safe）");
    assert.equal(resolveBotChatState({ id: "any" }, undefined), "waiting");

    const emptyIdx = botOpenTabIndex([{ botHome: true, bot: "Mimo_mac", agents: [] }], true);
    const emptyTabs = emptyIdx.get("Mimo_mac");
    assert.ok(emptyTabs, "agents 为空也建立条目");
    assert.equal(resolveBotChatState({ id: "t1" }, emptyTabs), "inactive", "botHome 一个标签页都没开 → 普通话题 inactive");
    assert.equal(resolveBotChatState({ id: "h", home: true }, emptyTabs), "waiting", "home 例外");

    const objIdx = botOpenTabIndex([{ botHome: true, bot: { id: "bot-uuid-1", name: "Mimo_mac" }, agents: [{ orcaSessionId: "t1", state: "working" }] }], true);
    assert.ok(objIdx.get("bot-uuid-1"), "wt.bot 对象形态按 id 建索引");
    assert.ok(objIdx.get("Mimo_mac"), "wt.bot 对象形态按 name 建索引");
    assert.equal(resolveBotChatState({ id: "t1" }, objIdx.get("Mimo_mac")), "working");

    const otherIdx = botOpenTabIndex([{ botHome: true, bot: "OtherBot", agents: [{ orcaSessionId: "t1", state: "working" }] }], true);
    assert.equal(resolveBotChatState({ id: "t1" }, otherIdx.get("Mimo_mac") ?? null), "waiting", "其他 Bot 的 botHome 不影响本 Bot（无条目 fail-safe waiting）");

    const multiIdx = botOpenTabIndex(
      [
        { botHome: true, bot: "Mimo_mac", agents: [{ orcaSessionId: "t1", state: "working" }] },
        { botHome: true, bot: "Mimo_mac", agents: [{ orcaSessionId: "t2", state: "waiting" }] },
      ],
      true,
    );
    const multi = multiIdx.get("Mimo_mac");
    assert.ok(multi?.openTabIds.has("t1") && multi?.openTabIds.has("t2"), "同一 Bot 多个 botHome 取并集");
  });

  it("mergeV3Sessions：inactive / waiting 的 bot_chat 状态在合并中不被 worktree agent 视角覆盖", () => {
    const botSessions = [
      { orcaSessionId: "t-inactive", sessionKind: "bot_chat", state: "inactive" },
      { orcaSessionId: "t-waiting", sessionKind: "bot_chat", state: "waiting" },
    ];
    const agentSessions = [
      { orcaSessionId: "t-inactive", sessionKind: "workspace_agent", state: "working", workspaceKey: "wk-1" },
      { orcaSessionId: "t-waiting", sessionKind: "workspace_agent", state: "working" },
    ];
    const merged = mergeV3Sessions(botSessions, agentSessions);
    assert.equal(merged.find((s: { orcaSessionId: string }) => s.orcaSessionId === "t-inactive").state, "inactive");
    assert.equal(merged.find((s: { orcaSessionId: string }) => s.orcaSessionId === "t-waiting").state, "waiting");
    assert.equal(merged.find((s: { orcaSessionId: string }) => s.orcaSessionId === "t-inactive").workspaceKey, "wk-1", "引用字段照常并入");
  });
});

describe("[标签页活跃话题] collectLocalInventory / collectLocalActivity 按 botHome 标签页索引判定话题状态", () => {
  type OrcaRes = { ok: boolean; result?: unknown; error?: string; _meta?: unknown };
  const makeRunOrca = (psResult: OrcaRes) => async (args: string[]): Promise<OrcaRes> => {
    const cmd = args.slice(0, 2).join(" ");
    if (cmd === "worktree ps") return psResult;
    if (cmd === "worktree list") return { ok: true, result: { worktrees: [] } };
    if (cmd === "project setups") return { ok: true, result: { setups: [] } };
    if (cmd === "repo list") return { ok: true, result: { repos: [] } };
    if (cmd === "agent installed") return { ok: true, result: { agents: [] } };
    if (cmd === "agent models") return { ok: true, result: { models: [] } };
    if (cmd === "bot list") return { ok: true, result: { bots: [{ id: "bot-mimo-mac", name: "Mimo_mac", agent: "codex", specialty: "主责", paused: false }] } };
    if (cmd === "bot chats") {
      return {
        ok: true,
        result: {
          chats: [
            { id: "home-c", title: "Home", home: true, lastActivityAt: 1700000000000 },
            { id: "t1", title: "T1", lastActivityAt: 1700000000000 },
            { id: "t2", title: "T2", lastActivityAt: 1700000000000 },
            { id: "t3", title: "T3", lastActivityAt: 1700000000000 },
            { id: "t4", title: "T4", closed: true, lastActivityAt: 1700000000000 },
            { id: "bot-group-member-x", title: "开发组", lastActivityAt: 1700000000000 },
          ],
        },
      };
    }
    if (cmd === "bot item") return { ok: true, result: { items: [] } };
    if (cmd === "bot tools") return { ok: true, result: { own: [], inherited: [] } };
    if (cmd === "automations list") return { ok: true, result: { automations: [] } };
    if (cmd === "orchestration run-list") return { ok: true, result: { runs: [] } };
    if (cmd === "orchestration worker-list") return { ok: true, result: { workers: [] } };
    if (cmd === "account list") return { ok: true, result: { rateLimits: {} } };
    if (cmd === "ports --all") return { ok: true, result: { ports: [] } };
    if (cmd === "agent read") return { ok: false, error: "skip" };
    if (cmd === "status") return { ok: true, result: { runtime: { appVersion: "0.20.0" } } };
    return { ok: true, result: {} };
  };
  const psOkResult: OrcaRes = {
    ok: true,
    result: {
      installationId: "inst-tab-test",
      worktrees: [
        {
          worktreeId: "bothome::/Users/x/bothome",
          worktreeInstanceId: "bothome-inst",
          displayName: "MimoHome",
          botHome: true,
          bot: "Mimo_mac",
          agents: [
            { orcaSessionId: "home-c", agentType: "codex", state: "waiting" },
            { orcaSessionId: "t1", agentType: "codex", state: "working" },
            { orcaSessionId: "t2", agentType: "codex", state: "done" },
          ],
        },
      ],
    },
    _meta: { runtimeId: "runtime-tab-test" },
  };
  const noGit = async () => ({ remotes: [], branches: [], unpushedBranches: [], rootCommits: [], recentCommits: [], dirtyCount: 0, dirExists: true });

  const stateById = (sessions: { orcaSessionId: string; state: string }[]) => new Map(sessions.map((s) => [s.orcaSessionId, s.state]));

  it("inventory 与 activity 两层一致：home waiting、T1 working、T2 waiting、T3 inactive、T4 closed、群组 waiting", async () => {
    const inventory = await collectLocalInventory({ runOrca: makeRunOrca(psOkResult), collectLocalGitInfo: noGit, stateCache: {} });
    const activity = await collectLocalActivity({ runOrca: makeRunOrca(psOkResult), stateCache: {}, state: { itemVersions: {} } });
    for (const [label, sessions] of [
      ["inventory", inventory.sessions],
      ["activity", activity.sessions],
    ] as const) {
      const m = stateById(sessions as { orcaSessionId: string; state: string }[]);
      assert.equal(m.get("home-c"), "waiting", `${label} home`);
      assert.equal(m.get("t1"), "working", `${label} T1 标签页 agent working`);
      assert.equal(m.get("t2"), "waiting", `${label} T2 标签页 agent done`);
      assert.equal(m.get("t3"), "inactive", `${label} T3 标签页已关闭`);
      assert.equal(m.get("t4"), "closed", `${label} T4 closed: true`);
      assert.equal(m.get("bot-group-member-x"), "waiting", `${label} 群成员会话恒 waiting`);
    }
  });

  it("fail-safe：worktree ps 失败或该 Bot 无 botHome 工作区时 T3 回落 waiting（绝不误折叠），T4 仍 closed", async () => {
    for (const [label, psRes] of [
      ["ps 失败", { ok: false, error: "boom" } as OrcaRes],
      [
        "无 botHome 工作区",
        { ok: true, result: { installationId: "inst-tab-test", worktrees: [{ worktreeId: "x::/y", worktreeInstanceId: "x-inst", displayName: "其他", agents: [] }] }, _meta: {} } as OrcaRes,
      ],
    ] as const) {
      const activity = await collectLocalActivity({ runOrca: makeRunOrca(psRes), stateCache: {}, state: { itemVersions: {} } });
      const m = stateById(activity.sessions as { orcaSessionId: string; state: string }[]);
      assert.equal(m.get("t3"), "waiting", `${label}：T3 fail-safe waiting`);
      assert.equal(m.get("t4"), "closed", `${label}：T4 仍 closed`);
      assert.equal(m.get("t1"), "waiting", `${label}：T1 无标签页信息回落 waiting`);
    }
  });
});

describe("[标签页活跃话题] 服务端：inactive 折叠计数、详情可回复、状态翻转闭环与实时广播", () => {
  const sfx2 = Math.random().toString(36).slice(2, 8);
  let admin2: CurrentUser;
  let hostId2: string;
  let instId2: string;
  let botId2: string;
  let rt2: Server;
  const published2: { userIds: string[]; event: Record<string, unknown> }[] = [];

  const mkSession = (data: { orcaSessionId: string; state: string; title?: string; isHomeChat?: boolean; chatKind?: string | null; botId?: string | null; lastActivityAt?: Date }) =>
    db.orcaSession.create({
      data: {
        sessionKey: `${hostId2}:tab:${data.orcaSessionId}`,
        hostId: hostId2,
        instanceId: instId2,
        botId: data.botId === undefined ? botId2 : data.botId,
        orcaSessionId: data.orcaSessionId,
        sessionKind: "bot_chat",
        isHomeChat: data.isHomeChat === true,
        chatKind: data.chatKind === undefined ? "topic" : data.chatKind,
        title: data.title ?? data.orcaSessionId,
        state: data.state,
        lastActivityAt: data.lastActivityAt ?? new Date(),
      },
    });

  before(async () => {
    rt2 = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        try {
          published2.push(...(JSON.parse(body) as { batch: typeof published2 }).batch);
        } catch {}
        res.writeHead(200).end("{}");
      });
    });
    await new Promise<void>((r) => rt2.listen(0, "127.0.0.1", r));
    process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rt2.address() as AddressInfo).port}`;

    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    const role = await db.role.create({ data: { key: `tab-role-${sfx2}`, name: "tab", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
    const adminRow = await db.user.create({ data: { email: `tab-admin-${sfx2}@oa.test`, name: "管理员", passwordHash: "h", roleId: role.id } });
    admin2 = makeAdmin(adminRow.id);
    const node = await db.orcaBridgeNode.create({
      data: { name: `TabNode-${sfx2}`, tokenHash: `hash-tab-${sfx2}`, tokenPrefix: `oa_tab_${sfx2}`, platform: "darwin", bridgeVersion: "3.5.4", createdById: adminRow.id },
    });
    const inst = await db.orcaInstance.create({ data: { installationId: `tab-inst-${sfx2}`, name: "TabHost", nodeId: node.id, lastHeartbeatAt: new Date() } });
    instId2 = inst.id;
    const host = await db.orcaHost.create({ data: { hostKey: `${node.id}:local`, nodeId: node.id, orcaHostId: "local", name: "TabHost", kind: "local", online: true } });
    hostId2 = host.id;
    const bot = await db.orcaBot.create({ data: { botKey: `tab-bot-${sfx2}`, hostId: hostId2, instanceId: instId2, orcaBotId: `tab-orca-bot-${sfx2}`, name: "TabBot", ownerUserId: adminRow.id } });
    botId2 = bot.id;
  });

  after(async () => {
    await new Promise<void>((r) => rt2.close(() => r()));
  });

  it("getV3Bot / listBotChats 分区计数：默认仅活跃话题，closedTopicCount=5 / inactiveTopicCount=3 / archivedTopicCount=2", async () => {
    const now = Date.now();
    await mkSession({ orcaSessionId: `tab-home-${sfx2}`, state: "waiting", isHomeChat: true, chatKind: "home", lastActivityAt: new Date(now - 100) });
    const activeIds: string[] = [];
    for (let i = 1; i <= 2; i++) {
      const s = await mkSession({ orcaSessionId: `tab-active-${i}-${sfx2}`, state: "waiting", lastActivityAt: new Date(now - i * 1000) });
      activeIds.push(s.id);
    }
    const inactiveIds: string[] = [];
    for (let i = 1; i <= 3; i++) {
      const s = await mkSession({ orcaSessionId: `tab-inactive-${i}-${sfx2}`, state: i === 3 ? " Tab_Closed " : "inactive", lastActivityAt: new Date(now - (10 + i) * 1000) });
      inactiveIds.push(s.id);
    }
    await mkSession({ orcaSessionId: `tab-closed-1-${sfx2}`, state: "closed", lastActivityAt: new Date(now - 20_000) });
    await mkSession({ orcaSessionId: `tab-closed-2-${sfx2}`, state: "ARCHIVED", lastActivityAt: new Date(now - 21_000) });
    const grp = await mkSession({ orcaSessionId: `tab-grp-${sfx2}`, state: "waiting", chatKind: "group", lastActivityAt: new Date(now - 5_000) });
    void grp;

    const botDetail = await getV3Bot(db, admin2, botId2);
    const activeTopicIds = botDetail.chats.topics.map((t) => t.id);
    assert.deepEqual(activeTopicIds.sort(), [...activeIds].sort(), "getV3Bot 默认话题 = 恰好 2 条活跃");
    assert.equal(botDetail.chats.home.length, 1, "home 照常展示");
    assert.equal(botDetail.closedTopicCount, 5, "closedTopicCount = inactive 3 + 硬关闭 2");
    assert.equal(botDetail.inactiveTopicCount, 3);
    assert.equal(botDetail.archivedTopicCount, 2);
    assert.equal(botDetail.chats.closedTopicCount, 5);
    assert.equal(botDetail.chats.inactiveTopicCount, 3);
    assert.equal(botDetail.chats.archivedTopicCount, 2);

    const defaultChats = await listBotChats(db, admin2, botId2, { limit: 100 });
    assert.deepEqual(defaultChats.topics.map((t) => t.sessionId).sort(), [...activeIds].sort(), "listBotChats 默认话题 = 恰好 2 条活跃");
    assert.equal(defaultChats.closedTopicCount, 5);
    assert.equal(defaultChats.inactiveTopicCount, 3);
    assert.equal(defaultChats.archivedTopicCount, 2);

    // 路由层 includeClosed / onlyClosed
    currentUser = admin2;
    for (const q of ["includeClosed=1", "includeClosed=true"]) {
      const r = await getBotChatsRoute(new NextRequest(`http://localhost/api/orca/bots/${botId2}/chats?limit=100&${q}`), { params: Promise.resolve({ id: botId2 }) });
      assert.equal(r.status, 200);
      const j = (await r.json()) as Awaited<ReturnType<typeof listBotChats>>;
      assert.equal(j.topics.length, 7, `?${q} 返回全部 7 条话题`);
      assert.equal(j.topics.filter((t) => t.state === "inactive").length, 3, "inactive 规范化输出");
      assert.equal(j.topics.filter((t) => t.state === "closed").length, 2, "closed / ARCHIVED 规范化输出");
    }
    const r = await getBotChatsRoute(new NextRequest(`http://localhost/api/orca/bots/${botId2}/chats?limit=100&onlyClosed=1`), { params: Promise.resolve({ id: botId2 }) });
    const j = (await r.json()) as Awaited<ReturnType<typeof listBotChats>>;
    assert.equal(j.topics.length, 5, "onlyClosed=1 恰好返回 5 条折叠话题");
    assert.ok(j.topics.every((t) => t.state === "inactive" || t.state === "closed"));

    // getSessionDetail：inactive 可回复，closed 不可回复
    const inaDetail = await getSessionDetail(db, admin2, inactiveIds[0]);
    assert.equal(inaDetail.state, "inactive");
    assert.equal(inaDetail.canReply, true, "inactive 会话仍可回复唤醒");
    const closedRow = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: `tab-closed-1-${sfx2}` } });
    const closedDetail = await getSessionDetail(db, admin2, closedRow.id);
    assert.equal(closedDetail.state, "closed");
    assert.equal(closedDetail.canReply, false);

    // sendOrcaSessionMessage：inactive 成功并置 working + 命令入队；closed 拒绝 409
    const sent = await sendOrcaSessionMessage(db, admin2, inactiveIds[0], { message: "唤醒 inactive 话题" });
    assert.ok(sent.commandId, "inactive 会话发送成功并入队命令");
    const afterSend = await db.orcaSession.findUniqueOrThrow({ where: { id: inactiveIds[0] } });
    assert.equal(afterSend.state, "working", "发送后状态置为 working");
    const cmdRow = await db.orcaCommand.findUniqueOrThrow({ where: { id: sent.commandId } });
    assert.equal(cmdRow.commandType, "session.send_message");
    await assert.rejects(
      () => sendOrcaSessionMessage(db, admin2, closedRow.id, { message: "尝试发往已关闭话题" }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 409 && e.code === "session_closed",
    );
  });

  it("closedTopicCount 不截断：另一 Bot 620 条 inactive 话题计数准确且默认话题不受影响", async () => {
    const bot620 = await db.orcaBot.create({ data: { botKey: `tab-bot620-${sfx2}`, hostId: hostId2, instanceId: instId2, orcaBotId: `tab-orca-bot620-${sfx2}`, name: "TabBot620" } });
    await mkSession({ orcaSessionId: `tab620-open-${sfx2}`, state: "waiting", botId: bot620.id });
    const rows = [];
    for (let i = 0; i < 620; i++) {
      rows.push({
        sessionKey: `${hostId2}:tab:tab620-in-${i}-${sfx2}`,
        hostId: hostId2,
        instanceId: instId2,
        botId: bot620.id,
        orcaSessionId: `tab620-in-${i}-${sfx2}`,
        sessionKind: "bot_chat",
        isHomeChat: false,
        chatKind: "topic",
        title: `in-${i}`,
        state: "inactive",
        lastActivityAt: new Date(Date.now() - i * 100),
      });
    }
    await db.orcaSession.createMany({ data: rows });
    const chats = await listBotChats(db, admin2, bot620.id, { limit: 100 });
    assert.equal(chats.closedTopicCount, 620, "620 条 inactive 计数不截断");
    assert.equal(chats.inactiveTopicCount, 620);
    assert.equal(chats.archivedTopicCount, 0);
    assert.equal(chats.topics.length, 1, "默认话题仅活跃 1 条");
  });

  it("dedupe 分层权重：同 orcaSessionId 的 inactive 副本压过较新 waiting；closed 压过 inactive", async () => {
    const dedupeBot = await db.orcaBot.create({ data: { botKey: `tab-botdup-${sfx2}`, hostId: hostId2, instanceId: instId2, orcaBotId: `tab-orca-botdup-${sfx2}`, name: "TabBotDup" } });
    const now = Date.now();
    // 较新 waiting + 较旧 inactive → 折叠为 inactive
    await db.orcaSession.create({ data: { sessionKey: `${hostId2}:tab:dup-a1-${sfx2}`, hostId: hostId2, instanceId: instId2, botId: dedupeBot.id, orcaSessionId: `dup-a-${sfx2}`, sessionKind: "bot_chat", chatKind: "topic", title: "dup-a-new", state: "waiting", lastActivityAt: new Date(now) } });
    await db.orcaSession.create({ data: { sessionKey: `${hostId2}:tab:dup-a2-${sfx2}`, hostId: hostId2, instanceId: instId2, botId: dedupeBot.id, orcaSessionId: `dup-a-${sfx2}`, sessionKind: "bot_chat", chatKind: "topic", title: "dup-a-old", state: "inactive", lastActivityAt: new Date(now - 60_000) } });
    // closed + inactive → closed
    await db.orcaSession.create({ data: { sessionKey: `${hostId2}:tab:dup-b1-${sfx2}`, hostId: hostId2, instanceId: instId2, botId: dedupeBot.id, orcaSessionId: `dup-b-${sfx2}`, sessionKind: "bot_chat", chatKind: "topic", title: "dup-b-inactive", state: "inactive", lastActivityAt: new Date(now) } });
    await db.orcaSession.create({ data: { sessionKey: `${hostId2}:tab:dup-b2-${sfx2}`, hostId: hostId2, instanceId: instId2, botId: dedupeBot.id, orcaSessionId: `dup-b-${sfx2}`, sessionKind: "bot_chat", chatKind: "topic", title: "dup-b-closed", state: "closed", lastActivityAt: new Date(now - 60_000) } });

    const chats = await listBotChats(db, admin2, dedupeBot.id, { limit: 100 });
    assert.equal(chats.topics.length, 0, "两个话题均折叠，默认无活跃话题");
    assert.equal(chats.closedTopicCount, 2);
    assert.equal(chats.inactiveTopicCount, 1);
    assert.equal(chats.archivedTopicCount, 1);
    const folded = await listBotChats(db, admin2, dedupeBot.id, { limit: 100, onlyClosed: true });
    const a = folded.topics.find((t) => t.orcaSessionId === `dup-a-${sfx2}`);
    const b = folded.topics.find((t) => t.orcaSessionId === `dup-b-${sfx2}`);
    assert.equal(a?.state, "inactive", "inactive 副本压过较新 waiting");
    assert.equal(b?.state, "closed", "closed 压过 inactive");
  });

  it("同步翻转闭环：waiting → inactive（entries 省略：计数 / 缺口 / 轮次保留 + 广播 inactive）→ waiting 回开 → closed", async () => {
    const { POST: postPair } = await import("@/app/api/orca/bridge/pair/route");
    const { POST: postSync } = await import("@/app/api/orca/bridge/sync/route");
    const pair = await issueBridgePairToken(db, admin2, { nodeName: `TabSync-${sfx2}` });
    const pairRes = await postPair(
      new NextRequest("http://127.0.0.1/api/orca/bridge/pair", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: pair.code, platform: "darwin", bridgeVersion: "3.5.4" }),
      }),
    );
    assert.equal(pairRes.status, 200);
    const { token } = (await pairRes.json()) as { token: string };
    const orcaSessionId = `tab-flip-${sfx2}`;
    const sync = async (session: Record<string, unknown>) => {
      const res = await postSync(
        new NextRequest("http://127.0.0.1/api/orca/bridge/sync", {
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({
            bridgeVersion: "3.5.4",
            platform: "darwin",
            hosts: [{ orcaHostId: "local", name: "TabSyncHost", kind: "local", platform: "darwin", online: true, sessions: [{ orcaSessionId, sessionKind: "bot_chat", title: "翻转话题", ...session }] }],
          }),
        }),
      );
      assert.equal(res.status, 200);
      return (await res.json()) as Record<string, unknown>;
    };

    await sync({
      state: "waiting",
      isPartialTail: true,
      entries: [
        { seq: 0, kind: "message", role: "user", content: "第一问" },
        { seq: 1, kind: "message", role: "assistant", content: "第一答" },
        { seq: 2, kind: "message", role: "user", content: "第二问" },
      ],
    });
    const before = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId } });
    assert.equal(before.state, "waiting");
    assert.equal(before.messageCount, 3);
    assert.equal(before.isPartialTail, true);
    // 关联到 Bot 视图（模拟真实归属），验证回开后话题重回默认列表
    await db.orcaSession.update({ where: { id: before.id }, data: { botId: botId2, instanceId: instId2 } });

    published2.length = 0;
    const body = await sync({ state: "inactive" });
    assert.equal("stateChangedSessionIds" in body, false, "内部广播清单不回传给 Bridge");
    assert.equal("closedSessionIds" in body, false);
    const afterInactive = await db.orcaSession.findUniqueOrThrow({ where: { id: before.id } });
    assert.equal(afterInactive.state, "inactive");
    assert.equal(afterInactive.messageCount, 3, "inactive 翻转 + 省略 entries 严禁清零 messageCount");
    assert.equal(afterInactive.isPartialTail, true, "inactive 翻转 + 省略 entries 严禁抹掉缺口标记");
    assert.equal(await db.orcaSessionEntry.count({ where: { sessionId: before.id } }), 3, "已有轮次原样保留");

    const evInactive = published2.find((p) => p.event.type === "orca.session.updated" && p.event.sessionId === before.id);
    assert.ok(evInactive, "sync 翻转 inactive 必须广播 orca.session.updated");
    assert.equal(evInactive.event.state, "inactive");
    assert.equal(evInactive.event.orcaSessionId, orcaSessionId);

    // inactive 期间默认话题列表不含该话题
    const folded = await listBotChats(db, admin2, botId2, { limit: 100 });
    assert.equal(folded.topics.some((t) => t.sessionId === before.id), false, "inactive 话题折叠出默认列表");

    // inactive → waiting：广播 waiting 且话题重回默认列表
    published2.length = 0;
    await sync({ state: "waiting" });
    const afterWaiting = await db.orcaSession.findUniqueOrThrow({ where: { id: before.id } });
    assert.equal(afterWaiting.state, "waiting");
    const evWaiting = published2.find((p) => p.event.type === "orca.session.updated" && p.event.sessionId === before.id);
    assert.ok(evWaiting, "inactive → waiting 必须广播");
    assert.equal(evWaiting.event.state, "waiting");
    const reopen = await listBotChats(db, admin2, botId2, { limit: 100 });
    assert.equal(reopen.topics.some((t) => t.sessionId === before.id), true, "回开后话题重回默认列表");

    // waiting → closed：照常广播 closed
    published2.length = 0;
    await sync({ state: "closed" });
    const evClosed = published2.find((p) => p.event.type === "orca.session.updated" && p.event.sessionId === before.id);
    assert.ok(evClosed);
    assert.equal(evClosed.event.state, "closed");
  });

  it("迟到回执：state=waiting 绝不重开 closed 会话，但可把 inactive 会话回开为 waiting", async () => {
    const hostKey = `${hostId2}:local`;
    const mk = (orcaSessionId: string, state: string) =>
      db.orcaSession.create({
        data: { sessionKey: `${hostKey}:${orcaSessionId}`, hostId: hostId2, orcaSessionId, sessionKind: "bot_chat", title: "回执话题", state, lastActivityAt: new Date() },
      });
    const closed = await mk(`tab-rcpt-closed-${sfx2}`, "closed");
    const inactive = await mk(`tab-rcpt-inactive-${sfx2}`, "inactive");
    for (const s of [closed, inactive]) {
      await upsertIncrementalSession(db, { id: hostId2, hostKey }, { orcaSessionId: s.orcaSessionId, title: "回执话题", state: "waiting", lastSaid: "迟到回执" });
    }
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: closed.id } })).state, "closed", "closed 绝不重开");
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: inactive.id } })).state, "waiting", "inactive 可被回执回开为 waiting");
  });

  it("loadOrcaOverview：inactive bot_chat（含 working 副本）不进 activeBotChats；关联 inactive 会话的 working agent 快照不进 activeAgents", async () => {
    const ovOrcaId = `tab-ov-inactive-${sfx2}`;
    // 同 orcaSessionId：inactive 副本 + working 副本
    await mkSession({ orcaSessionId: ovOrcaId, state: "inactive", title: "inactive 副本" });
    await db.orcaSession.create({
      data: {
        sessionKey: `${hostId2}:tab:${ovOrcaId}-twin`,
        hostId: hostId2,
        instanceId: instId2,
        botId: botId2,
        orcaSessionId: ovOrcaId,
        sessionKind: "bot_chat",
        chatKind: "topic",
        title: "working 副本",
        state: "working",
        lastActivityAt: new Date(),
      },
    });
    // 活跃对照组
    const liveOrcaId = `tab-ov-live-${sfx2}`;
    const live = await mkSession({ orcaSessionId: liveOrcaId, state: "working", title: "活跃对照" });

    // worktree working agent 快照关联 inactive 会话
    const wtSessId = `tab-ov-wtagent-${sfx2}`;
    await mkSession({ orcaSessionId: wtSessId, state: "inactive", title: "inactive 工作区会话", chatKind: null });
    const setup = await db.orcaHostSetup.create({ data: { instanceId: instId2, orcaRepoId: `tab-repo-${sfx2}`, displayName: "TabRepo", kind: "git" } });
    await db.orcaWorktree.create({
      data: {
        instanceId: instId2,
        hostSetupId: setup.id,
        workspaceKey: `tab-wt-${sfx2}`,
        kind: "git",
        name: "tab-wt",
        isMain: false,
        isArchived: false,
        agentsJson: JSON.stringify([{ agentType: "claude", state: "working", orcaSessionId: wtSessId }]),
        lastActivityAt: new Date(),
        lastSeenAt: new Date(),
      },
    });

    const ov = await loadOrcaOverview(db, admin2);
    assert.equal(ov.activeBotChats.some((c) => c.title.includes("副本")), false, "inactive bot_chat（含 working 副本）不进 activeBotChats");
    assert.equal(ov.activeBotChats.some((c) => c.sessionId === live.id), true, "活跃对照照常计入");
    const agents = ov.activeAgents as { orcaSessionId?: string | null; workspaceKey: string }[];
    assert.equal(agents.some((a) => a.workspaceKey === `tab-wt-${sfx2}`), false, "关联 inactive 会话的 working agent 快照不进 activeAgents");
  });

  it("normalizeChatState / 折叠谓词 / chatStateTier / applySessionStateEvent 单元口径", () => {
    assert.equal(normalizeChatState(" Tab_Closed "), "inactive");
    assert.equal(normalizeChatState("INACTIVE"), "inactive");
    assert.equal(normalizeChatState(" CLOSED "), "closed");
    assert.equal(normalizeChatState("archived"), "closed");
    assert.equal(normalizeChatState(""), "waiting");
    assert.equal(normalizeChatState("working"), "working");
    assert.equal(isHardClosedChatState("ARCHIVED"), true);
    assert.equal(isHardClosedChatState("inactive"), false);
    assert.equal(isInactiveChatState(" tab_closed "), true);
    assert.equal(isFoldedTopicState("inactive"), true);
    assert.equal(isFoldedTopicState("closed"), true);
    assert.equal(isFoldedTopicState("waiting"), false);
    assert.equal(chatStateTier("inactive"), "inactive");
    assert.equal(chatStateTier(" Closed "), "closed");
    assert.equal(chatStateTier("working"), "active");

    const detail = { id: "x", state: "waiting", canReply: true };
    const ina = applySessionStateEvent(detail, { type: "orca.session.updated", state: "inactive" });
    assert.equal(ina.state, "inactive");
    assert.equal(ina.canReply, true, "inactive 事件不动 canReply");
    assert.equal(applySessionStateEvent(ina, { type: "orca.session.updated", state: "inactive" }), ina, "已是 inactive 原样返回");
    const closedDetail = applySessionStateEvent(detail, { type: "orca.session.updated", state: "ARCHIVED" });
    assert.deepEqual(closedDetail, { id: "x", state: "closed", canReply: false });
    assert.equal(applySessionStateEvent(detail, { type: "orca.session.updated", state: "working" }), detail, "其他事件原样返回（引用相等）");
  });
});
