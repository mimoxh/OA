// v4 三栏 Bot 会话主工作区回归测试（C1 左栏分组/待拍板圆点/已关闭懒加载/搜索、C2 流折叠与行内引用、C5 新建话题自动打开与关联回填）
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { completeBridgeCommand } from "@/lib/orca/bridge-commands";
import { claimOrcaCommands } from "@/lib/orca/commands";
import { getSessionDetail } from "@/lib/orca/service";
import { getV3Bot, listV3Bots } from "@/lib/orca/v3/bots-view";
import { listBotChats } from "@/lib/orca/v3/chats-view";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { listOrcaLinksForTask } from "@/lib/orca/v3/task-links";
import { enqueueBotTopic } from "@/lib/orca/v3/write-actions";
import {
  foldChatStreamEntries,
  tokenizeChatInlineRefs,
  type ReaderEntry,
} from "@/lib/orca/v3/ui-shared";
import { buildV3Payloads, retargetV3Payloads } from "./v3-fixture";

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

let getBotChatsRoute: typeof import("@/app/api/orca/bots/[id]/chats/route").GET;
let getSessionsRoute: typeof import("@/app/api/orca/sessions/route").GET;
let getSessionDetailRoute: typeof import("@/app/api/orca/sessions/[id]/route").GET;

function makeAdmin(id: string): CurrentUser {
  return {
    id,
    name: "管理员",
    email: `${id}@v4chat.test`,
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

describe("v4 三栏 Bot 会话工作区（C1, C2, C5）", () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  let admin: CurrentUser;
  let winNode: { id: string; name: string };
  let botId: string;
  let hostId: string;
  let instanceId: string;
  let oaProjectId: string;
  let oaProjectCode: string;
  let taskId: string;
  let taskCodeStr: string;
  let logicalProjectId: string;

  before(async () => {
    ({ GET: getBotChatsRoute } = await import("@/app/api/orca/bots/[id]/chats/route"));
    ({ GET: getSessionsRoute } = await import("@/app/api/orca/sessions/route"));
    ({ GET: getSessionDetailRoute } = await import("@/app/api/orca/sessions/[id]/route"));

    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });

    const role = await db.role.create({
      data: { key: `v4chat-${suffix}`, name: "v4chat", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true },
    });
    const adminRow = await db.user.create({
      data: { email: `v4chat-admin-${suffix}@oa.test`, name: "管理员", passwordHash: "h", roleId: role.id },
    });
    admin = makeAdmin(adminRow.id);
    // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
    await db.orcaBridgeNode.updateMany({ data: { createdById: adminRow.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: adminRow.id } });

    winNode = await db.orcaBridgeNode.create({
      data: {
        name: `WinChat-${suffix}`,
        tokenHash: `hash-v4chat-${suffix}`,
        tokenPrefix: `oa_v4c_${suffix}`,
        platform: "win32",
        bridgeVersion: "3.5.0",
        lastSyncedAt: new Date(),
      },
    });
    const raw = retargetV3Payloads(buildV3Payloads(), `chat-win-${suffix}`, `chat-mac-${suffix}`);
    await ingestBridgeSyncV3(db, winNode, raw.windows, new Date());
    // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
    await db.orcaBridgeNode.updateMany({ data: { createdById: adminRow.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: adminRow.id } });

    const inst = await db.orcaInstance.findFirstOrThrow({ where: { nodeId: winNode.id } });
    instanceId = inst.id;
    const host = await db.orcaHost.findFirstOrThrow({ where: { nodeId: winNode.id } });
    hostId = host.id;
    const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId } });
    botId = bot.id;

    const lp = await db.orcaProject.findFirstOrThrow({ where: { hostSetups: { some: { instanceId, removedAt: null } } } });
    logicalProjectId = lp.id;

    oaProjectCode = `C${suffix.slice(0, 4).toUpperCase()}`;
    const oaProj = await db.project.create({
      data: { code: oaProjectCode, name: `会话联调项目-${suffix}`, ownerId: admin.id },
    });
    oaProjectId = oaProj.id;
    // 话题同时带 OA 项目与逻辑项目引用时，逻辑项目必须确实绑定到该 OA 项目（v5 P1 QA round 30）
    const boundSetup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: lp.id, instanceId, removedAt: null, legacyRepoId: { not: null } } });
    await db.projectOrcaBinding.create({
      data: { projectId: oaProj.id, repoId: boundSetup.legacyRepoId!, isPrimary: true, targetBranch: "main", orcaProjectRefId: lp.id, createdById: admin.id },
    });
    const task = await db.task.create({
      data: { projectId: oaProj.id, no: 18, title: "打通三栏会话工作区", status: "IN_PROGRESS", priority: "HIGH", reporterId: admin.id },
    });
    taskId = task.id;
    taskCodeStr = `${oaProjectCode}-18`;
  });

  it("C1：左栏按 主会话 / 话题 / 群组 分组，标注待拍板圆点与事项号，已关闭话题支持游标懒加载，全局搜索可用", async () => {
    const now = Date.now();
    // 创建主会话、2 个活跃话题（其一含待拍板事项）、3 个已关闭话题、1 个群组
    const homeSession = await db.orcaSession.create({
      data: {
        sessionKey: `${winNode.id}:home-${suffix}`,
        hostId,
        instanceId,
        botId,
        orcaSessionId: `orca-home-${suffix}`,
        sessionKind: "bot_chat",
        isHomeChat: true,
        chatKind: "home",
        title: "主会话",
        state: "waiting",
        lastActivityAt: new Date(now - 5_000),
      },
    });
    const openTopic1 = await db.orcaSession.create({
      data: {
        sessionKey: `${winNode.id}:topic1-${suffix}`,
        hostId,
        instanceId,
        botId,
        orcaSessionId: `orca-topic1-${suffix}`,
        sessionKind: "bot_chat",
        isHomeChat: false,
        chatKind: "topic",
        title: `拍板专题-${suffix}`,
        state: "blocked",
        lastActivityAt: new Date(now - 2_000),
      },
    });
    const openTopic2 = await db.orcaSession.create({
      data: {
        sessionKey: `${winNode.id}:topic2-${suffix}`,
        hostId,
        instanceId,
        botId,
        orcaSessionId: `orca-topic2-${suffix}`,
        sessionKind: "bot_chat",
        isHomeChat: false,
        chatKind: "topic",
        title: `日常进展-${suffix}`,
        state: "working",
        lastActivityAt: new Date(now - 10_000),
      },
    });
    for (let i = 1; i <= 3; i++) {
      await db.orcaSession.create({
        data: {
          sessionKey: `${winNode.id}:closed-${i}-${suffix}`,
          hostId,
          instanceId,
          botId,
          orcaSessionId: `orca-closed-${i}-${suffix}`,
          sessionKind: "bot_chat",
          isHomeChat: false,
          chatKind: "topic",
          title: `已归档话题-${i}-${suffix}`,
          state: "closed",
          lastActivityAt: new Date(now - (100 + i * 10) * 1000),
        },
      });
    }
    const groupChat = await db.orcaSession.create({
      data: {
        sessionKey: `${winNode.id}:group-${suffix}`,
        hostId,
        instanceId,
        botId,
        orcaSessionId: `orca-group-${suffix}`,
        sessionKind: "bot_chat",
        isHomeChat: false,
        chatKind: "group",
        groupKey: `grp-${suffix}`,
        title: `架构评审群-${suffix}`,
        state: "waiting",
        lastActivityAt: new Date(now - 15_000),
      },
    });

    await db.orcaBotItem.create({
      data: {
        botId,
        uid: `chat-item-pending-${suffix}`,
        number: 86,
        title: "拍板数据库索引方案",
        status: "needs_you",
        version: 2,
        chatOrcaId: openTopic1.orcaSessionId,
        chatTitle: openTopic1.title,
        questionJson: JSON.stringify({
          eventId: `ev-c1-${suffix}`,
          context: "背景说明",
          decisions: [
            {
              question: "选择索引策略",
              replies: [
                { label: "联合索引", detail: "覆盖高频查询", recommended: true },
                { label: "单列索引", detail: "写入开销最低", recommended: false },
              ],
            },
          ],
        }),
      },
    });

    // 1. 默认仅返回未关闭话题 + closedTopicCount
    const grouped = await listBotChats(db, admin, botId, { state: "open" });
    assert.ok(grouped.home.some((h) => h.sessionId === homeSession.id));
    assert.ok(grouped.groups.some((g) => g.sessionId === groupChat.id));
    const t1 = grouped.topics.find((t) => t.sessionId === openTopic1.id);
    assert.ok(t1);
    assert.equal(t1.pendingDecision, true);
    assert.equal(t1.pendingCount, 1);
    assert.deepEqual(t1.itemNumbers, [86]);
    assert.ok(grouped.topics.some((t) => t.sessionId === openTopic2.id));
    assert.equal(grouped.topics.some((t) => t.state === "closed"), false, "open 模式不得混入已关闭话题");
    assert.ok(grouped.closedTopicCount >= 3);

    // 2. Bot 列表待拍板计数准确
    const bots = await listV3Bots(db, admin);
    const botRow = bots.find((b) => b.id === botId);
    assert.ok(botRow);
    assert.ok(botRow.pendingDecisionCount >= 1);

    // 3. 已关闭话题按 cursor 懒加载分页（通过真实路由）
    currentUser = admin;
    const p1Res = await getBotChatsRoute(
      new NextRequest(`http://localhost/api/orca/bots/${botId}/chats?state=closed&limit=2`),
      { params: Promise.resolve({ id: botId }) },
    );
    assert.equal(p1Res.status, 200);
    const p1 = (await p1Res.json()) as { topics: { sessionId: string; state: string }[]; nextCursor: string | null };
    assert.equal(p1.topics.length, 2);
    assert.ok(p1.topics.every((t) => t.state === "closed"));
    assert.ok(p1.nextCursor, "剩余已关闭话题应返回 nextCursor");

    const p2Res = await getBotChatsRoute(
      new NextRequest(`http://localhost/api/orca/bots/${botId}/chats?state=closed&limit=2&cursor=${encodeURIComponent(p1.nextCursor!)}`),
      { params: Promise.resolve({ id: botId }) },
    );
    assert.equal(p2Res.status, 200);
    const p2 = (await p2Res.json()) as { topics: { sessionId: string }[] };
    assert.ok(p2.topics.length >= 1);
    assert.equal(
      p2.topics.some((t) => p1.topics.some((x) => x.sessionId === t.sessionId)),
      false,
      "分页结果不应重复",
    );

    // 4. 顶部全局搜索（GET /api/orca/sessions?q=）命中目标话题
    const searchRes = await getSessionsRoute(new NextRequest(`http://localhost/api/orca/sessions?q=${encodeURIComponent(`拍板专题-${suffix}`)}`));
    assert.equal(searchRes.status, 200);
    const searchJson = (await searchRes.json()) as { items: { id: string }[] };
    assert.ok(searchJson.items.some((s) => s.id === openTopic1.id));

    // 5. getV3Bot 不再输出旧 tab=sessions 链接
    const botDetail = await getV3Bot(db, admin, botId);
    for (const c of [...botDetail.chats.home, ...botDetail.chats.topics]) {
      assert.equal(c.href.includes("tab=sessions"), false, `Bot 详情会话链接不应包含 tab=sessions: ${c.href}`);
      assert.ok(c.href.startsWith("/messages?orcaBot="), `v5 起 Bot 会话深链指向 IM 原生 /messages：${c.href}`);
    }
  });

  it("C2：会话详情返回完整 items（含 DecisionSet）、taskRefs；流折叠规则隐藏 NO_REPLY 并折叠系统信件", async () => {
    const sess = await db.orcaSession.findFirstOrThrow({
      where: { orcaSessionId: `orca-topic1-${suffix}` },
    });
    await db.orcaSessionEntry.createMany({
      data: [
        { sessionId: sess.id, seq: 0, kind: "message", role: "user", content: `请跟进 ${taskCodeStr} 并留意 (item:86)`, fingerprint: `fp-0-${suffix}` },
        { sessionId: sess.id, seq: 1, kind: "message", role: "user", content: "──── From: dev-worker (worker_done) ────\nPR 已就绪", fingerprint: `fp-1-${suffix}` },
        { sessionId: sess.id, seq: 2, kind: "message", role: "user", content: "──── From: qa-worker (status) ────\n回归通过", fingerprint: `fp-2-${suffix}` },
        { sessionId: sess.id, seq: 3, kind: "message", role: "assistant", content: "NO_REPLY", fingerprint: `fp-3-${suffix}` },
        { sessionId: sess.id, seq: 4, kind: "message", role: "assistant", content: `已汇总 Item #86 和 ${taskCodeStr}，跳过 UTF-8 与 GPT-4。`, fingerprint: `fp-4-${suffix}` },
      ],
    });

    currentUser = admin;
    const res = await getSessionDetailRoute(
      new NextRequest(`http://localhost/api/orca/sessions/${sess.id}`),
      { params: Promise.resolve({ id: sess.id }) },
    );
    assert.equal(res.status, 200);
    const detail = (await res.json()) as Awaited<ReturnType<typeof getSessionDetail>>;

    assert.ok((detail.items ?? []).some((it) => it.number === 86 && it.decision?.questions.length === 1));
    assert.ok((detail.taskRefs ?? []).some((tr) => tr.code === taskCodeStr && tr.taskId === taskId));

    const { items: folded, hiddenNoReplyCount } = foldChatStreamEntries(detail.entries as ReaderEntry[]);
    assert.equal(hiddenNoReplyCount, 1);
    assert.equal(folded.length, 3, "用户消息 + 合并后的系统信件×2 + Bot 最终回复");
    assert.equal(folded[1].type, "system_mail");
    if (folded[1].type === "system_mail") assert.equal(folded[1].count, 2);

    const lastEntry = folded[2];
    assert.equal(lastEntry.type, "entry");
    if (lastEntry.type === "entry") {
      const tokens = tokenizeChatInlineRefs(lastEntry.entry.content, detail.taskRefs ?? []);
      assert.ok(tokens.some((t) => t.type === "item_ref" && t.number === 86));
      assert.ok(tokens.some((t) => t.type === "task_ref" && t.code === taskCodeStr));
      assert.equal(tokens.some((t) => t.type === "task_ref" && (t.code === "UTF-8" || t.code === "GPT-4")), false);
    }
  });

  it("C5：新建话题完成后自动创建/回填 OrcaSession 与 OrcaTaskLink，立即可在左栏会话列表与按项目查询中打开", async () => {
    const subject = `新话题自动打开-${suffix}`;
    const enq = await enqueueBotTopic(db, admin, botId, {
      subject,
      body: "请帮我评估缓存方案",
      taskIds: [taskId],
      oaProjectId,
      orcaProjectRefId: logicalProjectId,
      source: "composer",
    });
    assert.equal(enq.queued, true);

    const claimed = await claimOrcaCommands(db, winNode, { limit: 10 });
    const cmd = claimed.find((c) => c.id === enq.commandId);
    assert.ok(cmd, "Bridge 应领取到 bot.start_topic 指令");

    const newOrcaSessionId = `orca-new-topic-${suffix}`;
    await completeBridgeCommand(db, winNode, cmd.id, {
      orcaSessionId: newOrcaSessionId,
      replyText: "已收到，正在评估缓存方案。",
    });

    // 1. 左栏 chats 接口立刻可见该新话题
    const chats = await listBotChats(db, admin, botId, { state: "open" });
    const createdChat = chats.topics.find((t) => t.orcaSessionId === newOrcaSessionId);
    assert.ok(createdChat, "新话题完成后应立刻出现在 Bot 会话列表中供前端自动打开");
    assert.equal(createdChat.title, subject);

    // 2. OrcaTaskLink 已回填 sessionId
    const links = await listOrcaLinksForTask(db, admin, taskId);
    const link = links.find((l) => l.sessionId === createdChat.sessionId);
    assert.ok(link, "新话题完成后应自动回填 OrcaTaskLink.sessionId");
    assert.equal(link.sessionHref, `/messages?orcaBot=${botId}&topic=${createdChat.sessionId}`);

    // 3. 按逻辑项目筛选相关会话可查到新话题
    const byProj = await listV3Sessions(db, admin, { orcaProjectId: logicalProjectId, limit: 10 });
    assert.ok(byProj.items.some((s) => s.id === createdChat.sessionId));
  });
});
