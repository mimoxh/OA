import type { OrcaWriteTx } from "@/lib/orca/v3/tx";
import "./setup-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";

// 仅 stub @/lib/auth/dal 当前用户，其余服务与 Route Handler 走真实实现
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

import { exchangeBridgePairCode, ingestBridgeSync, issueBridgePairToken, setBridgeNodeWakeWebhook } from "@/lib/orca/bridge";
import { setProjectBotAllowIm, setProjectBots, setSessionSharedProject, syncRepoToNewProject, updateProjectBindingPolicy } from "@/lib/orca/service";
import { ensureOrcaBotVirtualUser, getProjectOrcaDispatchOptions, listAccessibleOrcaVirtualUsersForBase, listProjectImOrcaMentions } from "@/lib/orca/virtual-user";
import { claimOrcaCommands, encryptWakeWebhookUrl, enqueueOrcaCommand, maskEncryptedWakeWebhook } from "@/lib/orca/commands";
import {
  approvePlanAndDevelop,
  buildBridgeTaskContext,
  cancelOrcaRun,
  dispatchTaskToOrca,
  getTaskOrcaRun,
  requestBotConsult,
  requestChangesOnPr,
  requestMergePr,
  submitPlanFeedback,
} from "@/lib/orca/task-loop";
import {
  convertSessionToTask,
  dispatchProjectGroupOrcaMentions,
  replyOrcaBotItem,
  sendOrcaSessionMessage,
} from "@/lib/orca/session-chat";
import { completeBridgeCommand, failBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { OrcaPluginError } from "@/lib/orca/guard";
import { grantOrcaBot, revokeOrcaBotGrant } from "@/lib/orca/ownership";
import * as pmsService from "@/lib/pms/service";
import * as imService from "@/lib/im/service";
import { visibleBotUserWhere } from "@/lib/ai/visibility";
import { listActiveBotStatusesForConversation } from "@/lib/im/webhook-bot-status";

let getTaskOrcaRoute: typeof import("@/app/api/orca/tasks/[taskId]/route").GET;
let postTaskDispatchRoute: typeof import("@/app/api/orca/tasks/[taskId]/dispatch/route").POST;
let postTaskPlanRoute: typeof import("@/app/api/orca/tasks/[taskId]/plan/route").POST;
let postTaskConsultRoute: typeof import("@/app/api/orca/tasks/[taskId]/consult/route").POST;
let postTaskPrRoute: typeof import("@/app/api/orca/tasks/[taskId]/pr/route").POST;
let postSessionReplyRoute: typeof import("@/app/api/orca/sessions/[id]/reply/route").POST;
let postSessionCreateTaskRoute: typeof import("@/app/api/orca/sessions/[id]/create-task/route").POST;
let postBotItemReplyRoute: typeof import("@/app/api/orca/bots/items/reply/route").POST;
let getDispatchOptionsRoute: typeof import("@/app/api/orca/projects/[projectId]/dispatch-options/route").GET;
let postBridgeClaimRoute: typeof import("@/app/api/orca/bridge/commands/claim/route").POST;
let postBridgeProgressRoute: typeof import("@/app/api/orca/bridge/commands/[id]/progress/route").POST;
let postBridgeCompleteRoute: typeof import("@/app/api/orca/bridge/commands/[id]/complete/route").POST;
let getBridgeTaskContextRoute: typeof import("@/app/api/orca/bridge/tasks/[taskId]/context/route").GET;
let getBridgeTaskAttachmentRoute: typeof import("@/app/api/orca/bridge/tasks/[taskId]/attachments/[attachmentId]/route").GET;

function makeUser(id: string, name: string, email: string, permissions: string[], superAdmin = false): CurrentUser {
  return {
    id,
    name,
    email,
    avatarColor: "#334155",
    title: null,
    roleKey: superAdmin ? "admin" : "member",
    roleName: superAdmin ? "超级管理员" : "普通成员",
    roles: [{ id: "r", key: superAdmin ? "admin" : "member", name: superAdmin ? "超级管理员" : "普通成员", system: true }],
    departmentId: null,
    departmentName: null,
    permissions,
    dataScopes: { ...ALL_DATA_SCOPES, pms: superAdmin ? "ALL" : "SELF" },
    superAdmin,
    railPins: [],
    railOrder: [],
  };
}

let adminUser: CurrentUser;
let reporterUser: CurrentUser;
let peerMemberUser: CurrentUser;
let outsiderUser: CurrentUser;

let bridgeToken = "";
let bridgeNodeId = "";
let repoId = "";
let primaryBotId = "";
let frontendBotId = "";
let docBotId = "";
let unmountedBotId = "";
let boundProjectId = "";
let unboundProjectId = "";
let privateSessionId = "";
let sharedSessionId = "";

async function setOrcaEnabled(enabled: boolean) {
  await db.appSetting.upsert({
    where: { key: "orca" },
    create: { key: "orca", enabled },
    update: { enabled },
  });
}

async function setPmsEnabled(enabled: boolean) {
  await db.appSetting.upsert({
    where: { key: "pms" },
    create: { key: "pms", enabled },
    update: { enabled },
  });
}

async function withTemporaryBotGrant<T>(botId: string, granteeUserId: string, fn: () => Promise<T>): Promise<T> {
  await grantOrcaBot(db, adminUser, botId, granteeUserId);
  try {
    return await fn();
  } finally {
    await revokeOrcaBotGrant(db, adminUser, botId, granteeUserId);
  }
}

before(async () => {
  ({ GET: getTaskOrcaRoute } = await import("@/app/api/orca/tasks/[taskId]/route"));
  ({ POST: postTaskDispatchRoute } = await import("@/app/api/orca/tasks/[taskId]/dispatch/route"));
  ({ POST: postTaskPlanRoute } = await import("@/app/api/orca/tasks/[taskId]/plan/route"));
  ({ POST: postTaskConsultRoute } = await import("@/app/api/orca/tasks/[taskId]/consult/route"));
  ({ POST: postTaskPrRoute } = await import("@/app/api/orca/tasks/[taskId]/pr/route"));
  ({ POST: postSessionReplyRoute } = await import("@/app/api/orca/sessions/[id]/reply/route"));
  ({ POST: postSessionCreateTaskRoute } = await import("@/app/api/orca/sessions/[id]/create-task/route"));
  ({ POST: postBotItemReplyRoute } = await import("@/app/api/orca/bots/items/reply/route"));
  ({ GET: getDispatchOptionsRoute } = await import("@/app/api/orca/projects/[projectId]/dispatch-options/route"));
  ({ POST: postBridgeClaimRoute } = await import("@/app/api/orca/bridge/commands/claim/route"));
  ({ POST: postBridgeProgressRoute } = await import("@/app/api/orca/bridge/commands/[id]/progress/route"));
  ({ POST: postBridgeCompleteRoute } = await import("@/app/api/orca/bridge/commands/[id]/complete/route"));
  ({ GET: getBridgeTaskContextRoute } = await import("@/app/api/orca/bridge/tasks/[taskId]/context/route"));
  ({ GET: getBridgeTaskAttachmentRoute } = await import("@/app/api/orca/bridge/tasks/[taskId]/attachments/[attachmentId]/route"));

  await setPmsEnabled(true);
  await setOrcaEnabled(true);

  const rAdmin = await db.role.upsert({
    where: { key: "p2_admin" },
    create: { key: "p2_admin", name: "管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true },
    update: {},
  });
  const rMember = await db.role.upsert({
    where: { key: "p2_member" },
    create: {
      key: "p2_member",
      name: "研发成员",
      permissions: JSON.stringify(["pms:view", "pms:edit", "docs:view", "docs:edit", "orca:view", "orca:dispatch"]),
      permVersion: 2,
      system: false,
    },
    update: {},
  });

  const uAdmin = await db.user.upsert({
    where: { email: "p2-admin@oa.test" },
    create: { email: "p2-admin@oa.test", name: "超管张三", passwordHash: "h", roleId: rAdmin.id },
    update: {},
  });
  const uReporter = await db.user.upsert({
    where: { email: "p2-reporter@oa.test" },
    create: { email: "p2-reporter@oa.test", name: "需求发起人李四", passwordHash: "h", roleId: rMember.id },
    update: {},
  });
  const uPeer = await db.user.upsert({
    where: { email: "p2-peer@oa.test" },
    create: { email: "p2-peer@oa.test", name: "普通项目成员王五", passwordHash: "h", roleId: rMember.id },
    update: {},
  });
  const uOutsider = await db.user.upsert({
    where: { email: "p2-outsider@oa.test" },
    create: { email: "p2-outsider@oa.test", name: "外部成员赵六", passwordHash: "h", roleId: rMember.id },
    update: {},
  });

  adminUser = makeUser(uAdmin.id, uAdmin.name, uAdmin.email, ["admin", "pms:view", "pms:edit", "pms:manage", "orca:view", "orca:dispatch", "orca:admin"], true);
  reporterUser = makeUser(uReporter.id, uReporter.name, uReporter.email, ["pms:view", "pms:edit", "docs:view", "docs:edit", "orca:view", "orca:dispatch"], false);
  peerMemberUser = makeUser(uPeer.id, uPeer.name, uPeer.email, ["pms:view", "pms:edit", "docs:view", "docs:edit", "orca:view", "orca:dispatch"], false);
  outsiderUser = makeUser(uOutsider.id, uOutsider.name, uOutsider.email, ["pms:view", "orca:view", "orca:dispatch"], false);

  // 配对一个 Bridge 节点并同步 1 仓库 + 4 Bot（Mimo 主责、前端工程师、文档维护、未挂载 Bot）+ 2 会话
  const pair = await issueBridgePairToken(db, adminUser, { nodeName: "MacBook-P2" });
  const paired = await exchangeBridgePairCode(db, { code: pair.code, nodeName: "MacBook-P2", bridgeVersion: "2.0.0" });
  bridgeToken = paired.token;
  bridgeNodeId = paired.nodeId;

  const node = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: bridgeNodeId } });
  await ingestBridgeSync(db, node, {
    bridgeVersion: "2.0.0",
    hosts: [
      {
        orcaHostId: "mac-local",
        name: "MacBook Pro",
        kind: "local",
        platform: "darwin",
        online: true,
        agents: [],
        repos: [
          {
            orcaRepoId: "repo-oa",
            displayName: "OA-Core",
            kind: "git",
            defaultBranch: "main",
            currentBranch: "develop",
            remotes: [{ name: "origin", url: "git@github.com:acme/oa-core.git" }],
            recentCommits: [],
            worktrees: [],
          },
        ],
        bots: [
          {
            orcaBotId: "bot-mimo",
            name: "Mimo",
            agent: "codex",
            specialty: "项目架构与主责编排",
            chatCount: 5,
            activeItems: [
              {
                uid: "item-need-1",
                number: 86,
                title: "需要确认 OAuth 回调域",
                status: "needs_you",
                version: 1,
                gist: "等待拍板回调地址",
                question: {
                  eventId: "ev_oauth_86",
                  text: "等待拍板回调地址\n\n请选择生产环境回调域名\n   - https://oa.example.com/oauth/callback (recommended)\n   - 保持仅内网回调",
                  decisions: [
                    {
                      question: "请选择生产环境回调域名",
                      replies: [
                        { label: "https://oa.example.com/oauth/callback", recommended: true },
                        { label: "保持仅内网回调" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
          {
            orcaBotId: "bot-fe",
            name: "前端工程师",
            agent: "claude",
            specialty: "Obsidian Slate UI 与无障碍体验",
            chatCount: 3,
            activeItems: [],
          },
          {
            orcaBotId: "bot-doc",
            name: "文档维护",
            agent: "codex",
            specialty: "合并后自动更新变更日志与文档",
            chatCount: 2,
            activeItems: [],
          },
          {
            orcaBotId: "bot-other",
            name: "未挂载专职Bot",
            agent: "codex",
            specialty: "其他项目专用",
            chatCount: 1,
            activeItems: [],
          },
        ],
        sessions: [
          {
            orcaSessionId: "sess-private-1",
            sessionKind: "bot_chat",
            orcaBotId: "bot-mimo",
            orcaRepoId: "repo-oa",
            title: "管理员私密技术调研",
            state: "waiting",
            entries: [{ seq: 0, kind: "message", role: "user", content: "先帮我调研下架构", occurredAt: new Date().toISOString() }],
          },
          {
            orcaSessionId: "sess-shared-1",
            sessionKind: "workspace_agent",
            orcaBotId: "bot-mimo",
            orcaRepoId: "repo-oa",
            title: "任务闭环需求梳理",
            state: "waiting",
            entries: [
              { seq: 0, kind: "message", role: "user", content: "梳理任务自动研发方案", occurredAt: new Date().toISOString() },
              { seq: 1, kind: "message", role: "assistant", content: "建议按 Plan v1 -> 拍板 -> Worker 闭环落地。", occurredAt: new Date().toISOString() },
            ],
          },
        ],
      },
    ],
  });

  const repo = await db.orcaRepo.findFirstOrThrow({ where: { orcaRepoId: "repo-oa" } });
  repoId = repo.id;
  primaryBotId = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-mimo" } })).id;
  frontendBotId = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-fe" } })).id;
  docBotId = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-doc" } })).id;
  unmountedBotId = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-other" } })).id;
  privateSessionId = (await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "sess-private-1" } })).id;
  sharedSessionId = (await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "sess-shared-1" } })).id;

  // 创建已绑定开发项目 + 挂载 3 个专职 Bot，并拉入 reporter 为项目管理者、peerMember 为普通项目成员
  const synced = await syncRepoToNewProject(db, adminUser, {
    repoId,
    name: "OA 二期研发项目",
    code: "OAP2",
    targetBranch: "develop",
    botIds: [primaryBotId, frontendBotId, docBotId],
    primaryBotId,
  });
  boundProjectId = synced.project.id;
  await db.projectMember.createMany({
    data: [
      { projectId: boundProjectId, userId: reporterUser.id, role: "owner" },
      { projectId: boundProjectId, userId: peerMemberUser.id, role: "MEMBER" },
    ],
  });
  await setProjectBots(db, adminUser, {
    projectId: boundProjectId,
    botIds: [primaryBotId, frontendBotId, docBotId],
    primaryBotId,
  });

  // 配置绑定策略：合并后自动接力 文档维护 Bot
  await updateProjectBindingPolicy(db, adminUser, {
    projectId: boundProjectId,
    repoId,
    targetBranch: "develop",
    triggerStatus: "MANUAL",
    defaultExecutionMode: "PLAN_FIRST",
    enableQaReview: true,
    syncDualRemotes: true,
    autoPostMergeBotId: docBotId,
  });

  // 共享 sess-shared-1 给 boundProjectId
  await setSessionSharedProject(db, adminUser, sharedSessionId, boundProjectId);

  // Round 2 起项目挂载不再授予 Bot 使用权；本文件多数用例验证项目/任务 ACL，显式授权项目成员使用 mounted Bots
  for (const botId of [primaryBotId, frontendBotId, docBotId]) {
    await grantOrcaBot(db, adminUser, botId, reporterUser.id);
  }

  // 创建一个未绑定 Orca 的普通项目
  const unbound = await db.project.create({
    data: {
      code: "UNB01",
      name: "未绑定普通项目",
      ownerId: adminUser.id,
      members: { create: [{ userId: adminUser.id, role: "ADMIN" }, { userId: reporterUser.id, role: "MEMBER" }] },
    },
  });
  unboundProjectId = unbound.id;
});

describe("Phase 2：受控虚拟执行者隔离、插件总开关与跨项目/未挂载拦截", () => {
  it("Orca 虚拟执行者与普通通讯录/私聊/建群完全隔离，且插件关闭时全链路隐藏与 403 拒单", async () => {
    const bot = await db.orcaBot.findUniqueOrThrow({ where: { id: primaryBotId } });
    const vu = await ensureOrcaBotVirtualUser(db, bot);
    assert.ok(vu.userId);

    // 1. 绝不出现在普通人类用户查询、AI/Webhook 机器人可见查询、也不允许发起 IM 单聊
    const humanHit = await db.user.findFirst({ where: { id: vu.userId, isBot: false } });
    assert.equal(humanHit, null);
    const visibleBotHit = await db.user.findFirst({ where: { id: vu.userId, AND: [visibleBotUserWhere(adminUser)] } });
    assert.equal(visibleBotHit, null);
    // v5 起 Orca Bot 是所有者/被授权人的 IM 单聊对端（不再是 Webhook 机器人式全面隔离）；
    // 未授权成员既不能在通讯录看到它，也不能与它建立单聊（存在性零泄露，报「用户不存在或已停用」）。
    const orcaDm = await imService.getOrCreateDirect(db, adminUser.id, vu.userId);
    assert.ok(orcaDm?.id, "所有者可将 Orca Bot 作为单聊对端");
    await assert.rejects(() => imService.getOrCreateDirect(db, outsiderUser.id, vu.userId), /用户不存在或已停用/);

    // 2. 插件开启时：Base 字典与项目派单选项可见；插件关闭时：立即可见性清零且指派与全部 Phase 2 API 返回 403
    const baseOpen = await listAccessibleOrcaVirtualUsersForBase(db, reporterUser);
    assert.ok(baseOpen.some((u) => u.id === vu.userId));

    await setOrcaEnabled(false);
    try {
      assert.deepEqual(await listAccessibleOrcaVirtualUsersForBase(db, reporterUser), []);
      assert.deepEqual(await listProjectImOrcaMentions(db, boundProjectId), []);
      const optsOff = await getProjectOrcaDispatchOptions(db, reporterUser, boundProjectId);
      assert.equal(optsOff.enabled, false);
      assert.equal(optsOff.bound, false);

      // 插件关闭时严禁把任务指派给虚拟执行者
      await assert.rejects(
        () =>
          pmsService.createTask(db, adminUser, boundProjectId, {
            title: "插件关闭时尝试指派 Orca",
            assigneeId: vu.userId,
          }),
        (e: unknown) => e instanceof OrcaPluginError && e.status === 403 && e.code === "plugin_disabled",
      );

      // Phase 2 HTTP API 在插件关闭时一律 403 plugin_disabled
      currentUser = adminUser;
      const r1 = await getDispatchOptionsRoute(new NextRequest(`http://localhost/api/orca/projects/${boundProjectId}/dispatch-options`), {
        params: Promise.resolve({ projectId: boundProjectId }),
      });
      assert.equal(r1.status, 403);
      assert.equal((await r1.json()).code, "plugin_disabled");

      const r2 = await postSessionReplyRoute(
        new NextRequest(`http://localhost/api/orca/sessions/${sharedSessionId}/reply`, {
          method: "POST",
          body: JSON.stringify({ message: "hi" }),
        }),
        { params: Promise.resolve({ id: sharedSessionId }) },
      );
      assert.equal(r2.status, 403);

      const r3 = await postBridgeClaimRoute(
        new NextRequest("http://localhost/api/orca/bridge/commands/claim", {
          method: "POST",
          headers: { Authorization: `Bearer ${bridgeToken}` },
          body: JSON.stringify({}),
        }),
      );
      assert.equal(r3.status, 403);
    } finally {
      await setOrcaEnabled(true);
    }
  });

  it("独立任务、未绑定项目与未挂载 Bot 均被服务端硬拒绝并写入 AuditLog(denied)", async () => {
    const primaryVu = await ensureOrcaBotVirtualUser(db, await db.orcaBot.findUniqueOrThrow({ where: { id: primaryBotId } }));
    const unmountedVu = await ensureOrcaBotVirtualUser(db, await db.orcaBot.findUniqueOrThrow({ where: { id: unmountedBotId } }));

    // 1. 独立任务不允许指派 Orca
    await assert.rejects(
      () =>
        pmsService.createTask(db, reporterUser, null, {
          title: "独立任务试图指派 Orca",
          assigneeId: primaryVu.userId,
        }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 400 && e.code === "standalone_not_allowed",
    );

    // 2. 未绑定 Orca 的项目：v5 #8 起未绑定本身不再拒绝（Bot 以评论交付），但 Bot 未挂载到该项目照常 403
    await assert.rejects(
      () =>
        pmsService.createTask(db, adminUser, unboundProjectId, {
          title: "未绑定项目试图指派 Orca",
          assigneeId: primaryVu.userId,
        }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 403 && e.code === "bot_not_mounted",
    );

    // 3. 已绑定项目不允许跨项目指派未挂载的 Bot
    await assert.rejects(
      () =>
        pmsService.createTask(db, adminUser, boundProjectId, {
          title: "跨项目试图指派未挂载 Bot",
          assigneeId: unmountedVu.userId,
        }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 403 && e.code === "bot_not_mounted",
    );

    const deniedCount = await db.auditLog.count({ where: { entityType: "orca_task_run", action: "denied" } });
    assert.ok(deniedCount >= 2, "跨项目/未绑定越权拦截应写入 AuditLog(denied)");
  });
});

describe("Phase 2：Outbox 命令队列并发认领、租约超时恢复与加密唤醒 Webhook", () => {
  it("并发 claim 仅允许单个 Worker 认领成功，租约过期后可被自动重领；唤醒 Webhook 加密存库脱敏展示且拒绝内网 SSRF", async () => {
    // 1. SSRF 与协议拦截：非法协议恒拒绝；生产/严格模式下拒绝 127.0.0.1 内网唤醒地址
    await assert.rejects(
      () => setBridgeNodeWakeWebhook(db, adminUser, bridgeNodeId, { wakeWebhookUrl: "file:///etc/passwd" }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 400,
    );
    const prevAllowPrivate = process.env.WEBHOOK_ALLOW_PRIVATE_NETWORK;
    process.env.WEBHOOK_ALLOW_PRIVATE_NETWORK = "false";
    try {
      await assert.rejects(
        () => setBridgeNodeWakeWebhook(db, adminUser, bridgeNodeId, { wakeWebhookUrl: "http://127.0.0.1:9999/wake" }),
        (e: unknown) => e instanceof OrcaPluginError && e.status === 400,
      );
    } finally {
      if (prevAllowPrivate === undefined) delete process.env.WEBHOOK_ALLOW_PRIVATE_NETWORK;
      else process.env.WEBHOOK_ALLOW_PRIVATE_NETWORK = prevAllowPrivate;
    }

    // 2. AES-256-GCM 密文存储与脱敏展示
    const cipher = encryptWakeWebhookUrl("https://hooks.example.com/v1/orca/secret-token-xyz");
    assert.ok(cipher && cipher.startsWith("v1:"));
    assert.ok(!cipher.includes("secret-token-xyz"));
    const masked = maskEncryptedWakeWebhook(cipher);
    assert.ok(masked && masked.includes("hooks.example.com") && !masked.includes("secret-token-xyz"));

    // 3. 并发原子认领 + 租约过期回收
    const enq = await enqueueOrcaCommand(db as OrcaWriteTx, {
      nodeId: bridgeNodeId,
      sessionId: sharedSessionId,
      commandType: "session.send_message",
      payload: { orcaSessionId: "sess-shared-1", messageText: "ping" },
      requestedById: adminUser.id,
    });

    const node = { id: bridgeNodeId };
    const [c1, c2] = await Promise.all([
      claimOrcaCommands(db, node, { limit: 5 }),
      claimOrcaCommands(db, node, { limit: 5 }),
    ]);
    const claimedIds = [...c1, ...c2].map((c) => c.id);
    assert.deepEqual(claimedIds, [enq.id], "并发认领同一命令绝不能被双发");

    // 模拟租约过期 -> 下一次 claim 自动接管，attemptCount 递增到 2
    await db.orcaCommand.update({
      where: { id: enq.id },
      data: { claimLeaseUntil: new Date(Date.now() - 60_000) },
    });
    const recovered = await claimOrcaCommands(db, node, { limit: 5 });
    const rec = recovered.find((c) => c.id === enq.id);
    assert.ok(rec, "租约过期命令应可被重新认领");
    assert.equal(rec.attemptCount, 2);

    // 标记失败清理该测试命令
    await failBridgeCommand(db, node, enq.id, { error: "cleanup test" });
  });
});

describe("Phase 2：任务自动研发全闭环 + 高风险操作 RBAC 强锁 + 富上下文权限过滤 + 多 Bot 会诊", () => {
  it("完整跑通：派单 -> 富上下文含云文档 ACL 过滤与附件流 -> Plan v1/v2 -> 成员越权锁 -> 拍板开发+QA -> PR_READY(REVIEW) -> 会诊 -> 打回 -> 合并(DONE)+Worktree清理+合并后自动接力", async () => {
    const node = { id: bridgeNodeId };

    // 准备两篇云文档（1 篇 reporter 可读的公开空间文档，1 篇仅 admin 可读的私密空间文档）+ 1 个 #81 任务附件
    const publicSpace = await db.space.create({
      data: { name: "研发公开空间", visibility: "PUBLIC", createdById: adminUser.id },
    });
    const privateSpace = await db.space.create({
      data: { name: "高管绝密空间", visibility: "PRIVATE", createdById: adminUser.id },
    });
    const readableDoc = await db.document.create({
      data: {
        spaceId: publicSpace.id,
        title: "需求规范文档（公开）",
        kind: "file",
        text: "请支持任务自动研发闭环，保留移动端 390px 零横向溢出。",
        createdById: reporterUser.id,
        updatedById: reporterUser.id,
      },
    });
    const secretDoc = await db.document.create({
      data: {
        spaceId: privateSpace.id,
        title: "绝密薪酬与并购清单-不得泄露",
        kind: "file",
        text: "SECRET_SALARY_PAYLOAD_DO_NOT_LEAK",
        createdById: adminUser.id,
        updatedById: adminUser.id,
      },
    });

    // 创建任务（由 reporterUser 发起），描述里故意夹带绝密文档链接
    const task = await pmsService.createTask(db, reporterUser, boundProjectId, {
      title: "实现 Orca 自动研发驾驶舱闭环",
      description: `请结合以下资料实现需求：\n- 公开文档：/docs/${readableDoc.id}\n- 误贴私密链接：/docs/${secretDoc.id}`,
      priority: "HIGH",
      status: "TODO",
    });

    // 写入 #81 附件：1 篇公开云文档、1 篇私密云文档、1 个上传文件附件
    const attDir = path.resolve(process.cwd(), ".test-orca-attachments");
    const taskFilesDir = path.join(attDir, "task-files");
    fs.mkdirSync(taskFilesDir, { recursive: true });
    process.env.ATTACHMENT_DIR = attDir;
    const relStorage = `task-files/${randomUUID()}`;
    fs.writeFileSync(path.join(attDir, relStorage), "Attachment spec: verify Obsidian Slate tokens.\n", "utf8");

    await db.taskAttachment.create({
      data: {
        taskId: task.id,
        kind: "DOC",
        docId: readableDoc.id,
        fileName: readableDoc.title,
        createdById: reporterUser.id,
      },
    });
    await db.taskAttachment.create({
      data: {
        taskId: task.id,
        kind: "DOC",
        docId: secretDoc.id,
        fileName: secretDoc.title,
        createdById: adminUser.id,
      },
    });
    const fileAtt = await db.taskAttachment.create({
      data: {
        taskId: task.id,
        kind: "UPLOAD",
        fileName: "acceptance-checklist.txt",
        mimeType: "text/plain",
        size: 47,
        storagePath: relStorage,
        createdById: reporterUser.id,
      },
    });

    // 1. 派单给项目主责 Bot（PLAN_FIRST）
    const dispatched = await dispatchTaskToOrca(db, reporterUser, {
      taskId: task.id,
      targetRepoId: repoId,
      assignedBotId: primaryBotId,
      baseBranch: "develop",
      executionMode: "PLAN_FIRST",
      acceptanceNotes: "补齐完整单测并验证 390px 零溢出",
      startNow: true,
    });
    assert.ok(dispatched.runId && dispatched.commandId);

    // 2. Bridge 认领 task.plan_requested -> 验证富上下文严格校验活跃指令绑定与云文档 canRead 交集权限，绝密文档不泄露标题与正文
    const claim1 = await claimOrcaCommands(db, node, { limit: 5 });
    const planCmd1 = claim1.find((c) => c.id === dispatched.commandId);
    assert.ok(planCmd1 && planCmd1.commandType === "task.plan_requested");

    const ctx = await buildBridgeTaskContext(db, node, task.id, planCmd1.id);
    assert.equal(ctx.title, "实现 Orca 自动研发驾驶舱闭环");
    const okDocs = ctx.docs.filter((d): d is Extract<(typeof ctx.docs)[number], { markdown: string }> => !("skipped" in d));
    const skippedDocs = ctx.docs.filter((d): d is Extract<(typeof ctx.docs)[number], { skipped: string }> => "skipped" in d && d.skipped === "no_access");
    assert.equal(okDocs.length, 1);
    assert.equal(okDocs[0].docId, readableDoc.id);
    assert.match(okDocs[0].markdown, /390px/);
    assert.equal(skippedDocs.length, 1);
    assert.equal(skippedDocs[0].docId, secretDoc.id);
    const serializedCtx = JSON.stringify(ctx);
    assert.ok(!serializedCtx.includes("绝密薪酬与并购清单"), "严禁泄露无权限云文档标题");
    assert.ok(!serializedCtx.includes("SECRET_SALARY_PAYLOAD"), "严禁泄露无权限云文档正文");
    assert.equal(ctx.attachments.length, 1);
    assert.equal(ctx.attachments[0].id, fileAtt.id);

    // 通过真实 HTTP Route 测试 Bridge 富上下文与附件字节流下载（携带活跃 commandId）
    const ctxRes = await getBridgeTaskContextRoute(
      new NextRequest(`http://localhost/api/orca/bridge/tasks/${task.id}/context?commandId=${encodeURIComponent(planCmd1.id)}`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      }),
      { params: Promise.resolve({ taskId: task.id }) },
    );
    assert.equal(ctxRes.status, 200);
    const attRes = await getBridgeTaskAttachmentRoute(
      new NextRequest(`http://localhost/api/orca/bridge/tasks/${task.id}/attachments/${fileAtt.id}?commandId=${encodeURIComponent(planCmd1.id)}`, {
        headers: { Authorization: `Bearer ${bridgeToken}` },
      }),
      { params: Promise.resolve({ taskId: task.id, attachmentId: fileAtt.id }) },
    );
    assert.equal(attRes.status, 200);
    assert.match(await attRes.text(), /Obsidian Slate tokens/);

    // 3. 上报 progress -> 回写 Plan v1

    await reportBridgeCommandProgress(db, node, planCmd1.id, {
      statusText: "正在只读扫描代码与云文档…",
      phaseStatus: "PLANNING",
    });
    const runPlanning = await getTaskOrcaRun(db, reporterUser, task.id);
    assert.equal(runPlanning?.status, "PLANNING");

    await completeBridgeCommand(db, node, planCmd1.id, {
      refinedSpecMarkdown: "### 完善后需求\n1. 实现任务驾驶舱\n2. 补齐 ACL 与单测",
      planMarkdown: "### 实施方案 v1\n- 新增命令队列与状态机\n- 覆盖桌面与移动端视口",
      questions: [
        {
          id: "q1",
          question: "合并策略默认推荐哪一种？",
          options: [
            { label: "Squash Merge", detail: "提交历史最整洁", recommended: true },
            { label: "Merge Commit", detail: "保留全部细粒度提交" },
          ],
          multi: false,
        },
      ],
    });

    const runPlan1 = await getTaskOrcaRun(db, reporterUser, task.id);
    assert.equal(runPlan1?.status, "AWAITING_APPROVAL");
    assert.equal(runPlan1?.currentPlanVersion, 1);
    assert.equal(runPlan1?.questions.length, 1);
    assert.equal(runPlan1?.canApproveOrMerge, true);

    // 4. 【安全红线】普通项目成员（非项目管理员、非任务创建人）严禁拍板/反馈/打回/合并/中止！
    const runAsPeer = await getTaskOrcaRun(db, peerMemberUser, task.id);
    assert.equal(runAsPeer?.canApproveOrMerge, false);

    for (const fn of [
      () => submitPlanFeedback(db, peerMemberUser, task.id, { extraFeedback: "越权改方案" }),
      () => approvePlanAndDevelop(db, peerMemberUser, task.id, { answers: [{ questionId: "q1", selected: ["Squash Merge"] }] }),
      () => requestChangesOnPr(db, peerMemberUser, task.id, { feedback: "越权打回" }),
      () => requestMergePr(db, peerMemberUser, task.id, { strategy: "squash" }),
      () => cancelOrcaRun(db, peerMemberUser, task.id),
    ]) {
      await assert.rejects(fn, (e: unknown) => e instanceof OrcaPluginError && e.status === 403 && e.code === "forbidden");
    }

    // 外部非项目成员不可见该任务研发态（返回 null，零信息泄露）
    assert.equal(await getTaskOrcaRun(db, outsiderUser, task.id), null);

    // 5. 任务创建人提交补充意见 -> 触发 Plan v2
    const fb = await submitPlanFeedback(db, reporterUser, task.id, {
      answers: [{ questionId: "q1", selected: ["Squash Merge"] }],
      extraFeedback: "请把多 Bot 会诊面板也纳入验收项",
    });
    const claimFb = await claimOrcaCommands(db, node);
    assert.ok(claimFb.some((c) => c.id === fb.commandId && c.commandType === "task.plan_feedback"));
    await completeBridgeCommand(db, node, fb.commandId, {
      refinedSpecMarkdown: "### 完善后需求（v2）\n增加多 Bot 会诊接力验收",
      planMarkdown: "### 实施方案 v2\n含多 Bot 会诊面板与独立 QA 核验",
      questions: [],
    });
    const runPlan2 = await getTaskOrcaRun(db, reporterUser, task.id);
    assert.equal(runPlan2?.currentPlanVersion, 2);
    assert.equal(runPlan2?.planRevisions.length, 2);

    // 6. 拍板确认方案 -> 启动隔离 Worktree 开发 + 独立 QA -> PR_READY（自动推进任务状态为 REVIEW + 写评论）
    const appRes = await approvePlanAndDevelop(db, reporterUser, task.id, {
      answers: [{ questionId: "q1", selected: ["Squash Merge"] }],
      extraFeedback: "优先跑通全量测试",
    });
    const claimDev = await claimOrcaCommands(db, node);
    assert.ok(claimDev.some((c) => c.id === appRes.commandId && c.commandType === "task.develop_approved"));

    await reportBridgeCommandProgress(db, node, appRes.commandId, {
      statusText: "独立只读 QA 正在挑刺复核…",
      phaseStatus: "QA_REVIEWING",
    });
    assert.equal((await getTaskOrcaRun(db, reporterUser, task.id))?.status, "QA_REVIEWING");

    await completeBridgeCommand(db, node, appRes.commandId, {
      workBranch: "orca/OAP2-1-loop",
      commits: [{ sha: "112233445566", message: "feat: implement task loop" }],
      prNumber: 128,
      prUrl: "https://github.com/acme/oa-core/pull/128",
      prState: "OPEN",
      testSummary: "1600/1600 tests passed",
      qaVerdict: "FIXED_AFTER_BLOCK",
      qaSummary: "初轮发现 1 项移动端宽度问题，已自动修复并通过复审",
    });

    const runPrReady = await getTaskOrcaRun(db, reporterUser, task.id);
    assert.equal(runPrReady?.status, "PR_READY");
    assert.equal(runPrReady?.prNumber, 128);
    assert.equal(runPrReady?.qaVerdict, "FIXED_AFTER_BLOCK");
    const taskAfterPr = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(taskAfterPr.status, "REVIEW", "PR_READY 必须自动把 OA 任务流转为待审核(REVIEW)");
    const prComments = await db.comment.findMany({ where: { targetType: "task", targetId: task.id } });
    assert.ok(prComments.some((c) => c.content.includes("#128") && c.content.includes("https://github.com/acme/oa-core/pull/128")));

    // 7. 多 Bot 会诊接力：召唤同项目的「前端工程师」Bot（Round 2 起临时授权后用普通成员验证）
    await withTemporaryBotGrant(frontendBotId, peerMemberUser.id, async () => {
      const res = await requestBotConsult(db, peerMemberUser, task.id, {
        botId: frontendBotId,
        prompt: "请从 Obsidian Slate 规范核验 390px 窄屏布局",
      });
      const claimConsult = await claimOrcaCommands(db, node);
      assert.ok(claimConsult.some((c) => c.id === res.commandId && c.commandType === "task.bot_consult"));
      await completeBridgeCommand(db, node, res.commandId, {
        reportMarkdown: "### 前端工程师会诊结论\n- 零毛玻璃\n- 390px 单栏零溢出通过",
      });
    });
    const runAfterConsult = await getTaskOrcaRun(db, reporterUser, task.id);
    assert.ok(runAfterConsult?.events.some((e) => e.kind === "bot_consult" && e.bodyMarkdown?.includes("零毛玻璃")));

    // 8. 打回修改 -> Bridge 在同一 PR 增量修复再回到 PR_READY
    const chgRes = await requestChangesOnPr(db, adminUser, task.id, { feedback: "把表格列宽收紧 8px" });
    const claimChg = await claimOrcaCommands(db, node);
    assert.ok(claimChg.some((c) => c.id === chgRes.commandId && c.commandType === "task.changes_requested"));
    await completeBridgeCommand(db, node, chgRes.commandId, {
      commits: [{ sha: "aabbccddeeff", message: "fix: tighten table padding" }],
      prNumber: 128,
      prUrl: "https://github.com/acme/oa-core/pull/128",
      prState: "OPEN",
      testSummary: "1600/1600 tests passed",
      qaVerdict: "PASS",
      qaSummary: "复测通过",
    });
    assert.equal((await getTaskOrcaRun(db, reporterUser, task.id))?.status, "PR_READY");

    // 9. 委托 Orca 一键合并 PR 并清理 Worktree -> MERGED + Task=DONE + 自动触发合并后接力 Bot（文档维护）
    const mergeRes = await requestMergePr(db, adminUser, task.id, { strategy: "squash" });
    const claimMerge = await claimOrcaCommands(db, node);
    assert.ok(claimMerge.some((c) => c.id === mergeRes.commandId && c.commandType === "task.merge_requested"));
    await completeBridgeCommand(db, node, mergeRes.commandId, {
      mergeCommitSha: "998877665544",
      worktreeCleaned: true,
      summary: "PR #128 已 Squash 合并并回收 Child Worktree",
    });

    const runMerged = await getTaskOrcaRun(db, reporterUser, task.id);
    assert.equal(runMerged?.status, "MERGED");
    assert.equal(runMerged?.prState, "MERGED");
    assert.equal(runMerged?.mergeCommitSha, "998877665544");
    assert.equal(runMerged?.worktreeCleaned, true);

    const taskAfterMerge = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(taskAfterMerge.status, "DONE", "MERGED 后 OA 任务必须自动流转为已完成(DONE)");

    // 验证合并后自动接力文档维护 Bot 已入队
    const postMergeCmd = await db.orcaCommand.findFirst({
      where: { taskId: task.id, commandType: "task.bot_consult", status: "QUEUED" },
      orderBy: { createdAt: "desc" },
    });
    assert.ok(postMergeCmd, "配置 autoPostMergeBotId 后合并完成应自动触发接力专职 Bot");
    assert.match(postMergeCmd.payloadJson, /文档维护/);

    // 清理临时附件目录
    fs.rmSync(attDir, { recursive: true, force: true });
  });
});

describe("Phase 2：跨端会话续聊、会话转任务、Needs you 跨端回复与项目群 @OrcaBot 话题桥接", () => {
  it("跨端续聊与 Needs you 跨端回复严格仅限 orca:admin；会话转任务严格复用会话详情 ACL", async () => {
    const node = { id: bridgeNodeId };

    // 1. 普通成员严禁跨端发消息续聊或回复 Needs you
    await assert.rejects(
      () => sendOrcaSessionMessage(db, peerMemberUser, sharedSessionId, { message: "未授权成员越权续聊" }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 404 && e.code === "not_found",
    );
    await assert.rejects(
      () => replyOrcaBotItem(db, peerMemberUser, { botId: primaryBotId, itemNumber: 86, comment: "越权回复" }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 404 && e.code === "not_found",
    );

    // 2. 管理员跨端续聊 -> Bridge 增量回写新消息
    const sent = await sendOrcaSessionMessage(db, adminUser, sharedSessionId, { message: "请补充一下失败重试策略" });
    const claimS = await claimOrcaCommands(db, node);
    const cmdS = claimS.find((c) => c.id === sent.commandId);
    assert.ok(cmdS && cmdS.commandType === "session.send_message");
    await completeBridgeCommand(db, node, cmdS.id, {
      orcaSessionId: "sess-shared-1",
      replyText: "已采用租约过期自动回收 + 指数退避重试。",
    });
    const entries = await db.orcaSessionEntry.findMany({ where: { sessionId: sharedSessionId }, orderBy: { seq: "asc" } });
    assert.equal(entries.length, 4);
    assert.match(entries[3].content, /租约过期自动回收/);

    // 3. 管理员跨端回复 Needs you 事项 -> 要求 Bridge >= 3.3.0，完成后更新 activeItemsJson
    await db.orcaBridgeNode.update({ where: { id: bridgeNodeId }, data: { bridgeVersion: "3.5.0" } });
    const rep = await replyOrcaBotItem(db, adminUser, {
      botId: primaryBotId,
      itemNumber: 86,
      itemUid: "item-need-1",
      decisionLabel: "https://oa.example.com/oauth/callback",
      comment: "按生产回调域名落地",
      version: 1,
    });
    const claimB = await claimOrcaCommands(db, node);
    const botReplyCmd = claimB.find((c) => c.id === rep.commandId && c.commandType === "bot_item.reply");
    assert.ok(botReplyCmd);
    assert.equal(botReplyCmd.payload.transport, "chat");
    await completeBridgeCommand(db, node, rep.commandId, {
      activeItems: [],
    });
    const botAfter = await db.orcaBot.findUniqueOrThrow({ where: { id: primaryBotId } });
    assert.deepEqual(JSON.parse(botAfter.activeItemsJson), []);

    // 4. 会话转任务：普通成员不可转私密会话，但可转已共享给本项目的会话
    await assert.rejects(
      () =>
        convertSessionToTask(db, peerMemberUser, privateSessionId, {
          projectId: boundProjectId,
          title: "试图偷转管理员私密会话",
        }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 404,
    );

    const converted = await convertSessionToTask(db, reporterUser, sharedSessionId, {
      projectId: boundProjectId,
      title: "由共享会话一键转出的研发任务",
      targetRepoId: repoId,
      assignedBotId: primaryBotId,
      executionMode: "PLAN_FIRST",
      autoDispatch: true,
    });
    assert.ok(converted.taskId && converted.runId && converted.commandId);
    const convRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: converted.runId! } });
    assert.equal(convRun.sourceSessionId, sharedSessionId);
  });

  it("项目关联群 @OrcaBot 默认关闭不触发；开启 allowProjectIm 后建立独立话题绑定、激活 #74 思考气泡并回写回复", async () => {
    const node = { id: bridgeNodeId };
    const conv = await db.conversation.create({
      data: {
        type: "GROUP",
        name: "项目 · OA 二期研发项目",
        bizType: "project",
        bizId: boundProjectId,
        members: {
          create: [
            { userId: adminUser.id, role: "OWNER" },
            { userId: reporterUser.id, role: "MEMBER" },
          ],
        },
      },
    });

    // 默认 allowProjectIm = false：@Mimo 不应入队命令
    const mOff = await imService.sendTextMessage(db, {
      conversationId: conv.id,
      senderId: reporterUser.id,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "@Mimo 你现在关闭了" }] }] },
    });
    const resOff = await dispatchProjectGroupOrcaMentions(db, mOff.message.id);
    assert.equal(resOff.length, 0);

    // 项目管理员开启该 Bot 的 allowProjectIm
    await setProjectBotAllowIm(db, adminUser, {
      projectId: boundProjectId,
      botId: primaryBotId,
      allowProjectIm: true,
    });

    const mentionOpts = await listProjectImOrcaMentions(db, boundProjectId);
    assert.equal(mentionOpts.length, 1);
    assert.equal(mentionOpts[0].label, "Orca · Mimo");

    // 在项目群 @Mimo 发问 -> 自动创建独立 OrcaImThreadBinding + 激活 #74 思考气泡 + 入队命令
    const mOn = await imService.sendTextMessage(db, {
      conversationId: conv.id,
      senderId: reporterUser.id,
      content: { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "@Mimo 请帮我查下今天的构建状态" }] }] },
    });
    const dispatched = await dispatchProjectGroupOrcaMentions(db, mOn.message.id);
    assert.equal(dispatched.length, 1);
    const activeStatuses = listActiveBotStatusesForConversation(conv.id);
    assert.equal(activeStatuses.length, 1, "应立即激活 #74 实时思考状态气泡");

    // Bridge 认领并回写回复 -> 话题内落库 Bot 消息 + 自动清除 #74 思考气泡
    const claimIm = await claimOrcaCommands(db, node, { limit: 10 });
    const imCmd = claimIm.find((c) => c.id === dispatched[0].commandId);
    assert.ok(imCmd);
    const payload = imCmd.payload as { mode?: string; orcaSessionId?: string | null; threadRootId?: string };
    assert.equal(payload.mode, "im_thread");
    assert.equal(payload.orcaSessionId ?? null, null, "项目群首条 @Bot 话题必须创建独立新会话，绝不复用 Home 主会话");
    assert.equal(payload.threadRootId, mOn.message.id);

    await completeBridgeCommand(db, node, imCmd.id, {
      orcaSessionId: "sess-im-thread-1",
      replyText: "最新 develop 分支构建绿色通过（1600/1600）。",
    });

    assert.equal(listActiveBotStatusesForConversation(conv.id).length, 0, "回写后应自动清除 #74 思考气泡");
    const replies = await db.message.findMany({
      where: { conversationId: conv.id, threadRootId: mOn.message.id },
    });
    assert.equal(replies.length, 1);
    assert.match(replies[0].text, /构建绿色通过/);

    const binding = await db.orcaImThreadBinding.findFirst({
      where: { conversationId: conv.id, threadRootId: mOn.message.id, orcaBotId: primaryBotId },
    });
    assert.equal(binding?.orcaSessionId, "sess-im-thread-1");
  });

  it("Phase 2 全部 HTTP Route Handlers 接缝验证（dispatch / plan / consult / pr / sessions / bots / bridge）", async () => {
    const t = await pmsService.createTask(db, reporterUser, boundProjectId, {
      title: "HTTP 路由接缝验证任务",
      priority: "MEDIUM",
    });

    currentUser = reporterUser;
    const dRes = await postTaskDispatchRoute(
      new NextRequest(`http://localhost/api/orca/tasks/${t.id}/dispatch`, {
        method: "POST",
        body: JSON.stringify({ targetRepoId: repoId, assignedBotId: primaryBotId, executionMode: "PLAN_FIRST", startNow: true }),
      }),
      { params: Promise.resolve({ taskId: t.id }) },
    );
    assert.equal(dRes.status, 200);
    const dJson = await dRes.json();
    assert.ok(dJson.runId && dJson.commandId);

    const gRes = await getTaskOrcaRoute(new NextRequest(`http://localhost/api/orca/tasks/${t.id}`), {
      params: Promise.resolve({ taskId: t.id }),
    });
    assert.equal(gRes.status, 200);
    assert.equal((await gRes.json()).run.id, dJson.runId);

    // Bridge claim/progress/complete 通过真实 Route Handler 驱动
    const cRes = await postBridgeClaimRoute(
      new NextRequest("http://localhost/api/orca/bridge/commands/claim", {
        method: "POST",
        headers: { Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({ limit: 15 }),
      }),
    );
    assert.equal(cRes.status, 200);
    const cJson = await cRes.json();
    const myCmd = cJson.commands.find((c: { id: string }) => c.id === dJson.commandId);
    assert.ok(myCmd);

    const pRes = await postBridgeProgressRoute(
      new NextRequest(`http://localhost/api/orca/bridge/commands/${myCmd.id}/progress`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({ statusText: "正在分析", phaseStatus: "PLANNING" }),
      }),
      { params: Promise.resolve({ id: myCmd.id }) },
    );
    assert.equal(pRes.status, 200);

    const doneRes = await postBridgeCompleteRoute(
      new NextRequest(`http://localhost/api/orca/bridge/commands/${myCmd.id}/complete`, {
        method: "POST",
        headers: { Authorization: `Bearer ${bridgeToken}` },
        body: JSON.stringify({
          planMarkdown: "route plan v1",
          questions: [],
        }),
      }),
      { params: Promise.resolve({ id: myCmd.id }) },
    );
    assert.equal(doneRes.status, 200);

    // 普通非创建人成员通过 HTTP POST /plan 拍板 -> 403
    currentUser = peerMemberUser;
    const deniedPlan = await postTaskPlanRoute(
      new NextRequest(`http://localhost/api/orca/tasks/${t.id}/plan`, {
        method: "POST",
        body: JSON.stringify({ action: "approve" }),
      }),
      { params: Promise.resolve({ taskId: t.id }) },
    );
    assert.equal(deniedPlan.status, 403);

    // 会诊路由与 PR 取消路由验证
    const consultHttp = await withTemporaryBotGrant(frontendBotId, peerMemberUser.id, () =>
      postTaskConsultRoute(
        new NextRequest(`http://localhost/api/orca/tasks/${t.id}/consult`, {
          method: "POST",
          body: JSON.stringify({ botId: frontendBotId, prompt: "检查路由接缝" }),
        }),
        { params: Promise.resolve({ taskId: t.id }) },
      ),
    );
    assert.equal(consultHttp.status, 200);

    currentUser = reporterUser;
    const cancelHttp = await postTaskPrRoute(
      new NextRequest(`http://localhost/api/orca/tasks/${t.id}/pr`, {
        method: "POST",
        body: JSON.stringify({ action: "cancel" }),
      }),
      { params: Promise.resolve({ taskId: t.id }) },
    );
    assert.equal(cancelHttp.status, 200);

    // 会话转任务路由与 Bot Item 回复路由鉴权验证
    currentUser = reporterUser;
    const sConvRes = await postSessionCreateTaskRoute(
      new NextRequest(`http://localhost/api/orca/sessions/${sharedSessionId}/create-task`, {
        method: "POST",
        body: JSON.stringify({ projectId: boundProjectId, title: "路由转出的任务", autoDispatch: false }),
      }),
      { params: Promise.resolve({ id: sharedSessionId }) },
    );
    assert.equal(sConvRes.status, 201);

    currentUser = peerMemberUser;
    const botRepDenied = await postBotItemReplyRoute(
      new NextRequest("http://localhost/api/orca/bots/items/reply", {
        method: "POST",
        body: JSON.stringify({ botId: primaryBotId, itemNumber: 86, comment: "越权" }),
      }),
    );
    assert.equal(botRepDenied.status, 404, "v5：非所有者/非被授权人回复他人 Bot 事项 → 404");
  });
});
