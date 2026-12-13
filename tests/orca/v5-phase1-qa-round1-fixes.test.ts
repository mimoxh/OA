// OA × Orca v5 Phase 1 QA round-1 修复回归：所有权脱敏、授权可写、绑定原子性、
// PMS 指派拦截、ingest 虚拟用户、节点配对与无主节点竞态认领。
import "./setup-db";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { bindLogicalProject, enqueueBotTopic } from "@/lib/orca/v3/write-actions";
import { getProjectOrcaSummary, getSessionDetail, listBridgeNodesAndHosts, listSessions, searchOrcaForUser, setProjectBots, setSessionSharedProject, updateProjectBindingPolicy } from "@/lib/orca/service";
import { resolveProjectOrcaTab } from "@/lib/orca/types";
import { stripInternalHostsDeep } from "@/lib/orca/remotes";
import { claimOrphanBridgeNode, grantOrcaBot, listOrcaBotGrants, revokeOrcaBotGrant } from "@/lib/orca/ownership";
import { convertSessionToTask, orcaSessionAudienceIds, replyOrcaBotItem, sendOrcaSessionMessage, submitBotItemDecision } from "@/lib/orca/session-chat";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { exchangeBridgePairCode, issueBridgePairToken, revokeBridgeNode } from "@/lib/orca/bridge";
import { approvePlanAndDevelop, dispatchTaskToOrca as dispatchTaskToOrcaRaw, getTaskOrcaRun, requestBotConsult, resumeOrcaRunStep, retryOrcaRun, submitPlanFeedback } from "@/lib/orca/task-loop";
import { ensureOrcaBotVirtualUser, getProjectOrcaDispatchOptions } from "@/lib/orca/virtual-user";
import { buildTaskRunEventBatch, taskRunEventBotIds } from "@/lib/orca/task-run-events";
import { getV3Bot, listV3Bots } from "@/lib/orca/v3/bots-view";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { listOrcaLinksForTask } from "@/lib/orca/v3/task-links";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { loadLogicalProjectTasks } from "@/lib/orca/v3/project-tasks";
import * as pms from "@/lib/pms/service";
import { PmsForbiddenError } from "@/lib/pms/access";
import { HIDDEN_ORCA_ASSIGNEE_ID, HIDDEN_ORCA_BOT_NAME, INTERNAL_AUDIT_ENTITY_TYPES, loadHiddenOrcaVirtualUsers, maskHiddenTaskAssignees, ORCA_BOT_RENAME_AUDIT, redactAuditDetailsForViewer, redactBotIdentityDeep, redactBotIdentityText, redactTaskActivityDetail, searchAuditForViewer, TASK_ASSIGNEE_AUDIT } from "@/lib/orca/bot-identity";
import { keepSelectableBotId, removeRevokedBotFromDispatchOptions, resolveDispatchBotId, resolveDispatchWorkMode, shouldRenderDispatchForm } from "@/lib/orca/dispatch-options-live";
import { queryRows } from "@/lib/base/server/service";
import type { BaseContext } from "@/lib/base/server/source";
import { loadTaskDetail } from "@/app/(app)/pms/tasks/load-task-detail";
import type { CurrentUser } from "@/lib/auth/dal";
import { getEnabledAppKeys } from "@/lib/apps-store";
import { syncActorRole } from "./actor-role";
import { NextRequest } from "next/server";

// 路由 / Server Action 入口测试：dal 打桩为可切换的 currentUser（路由 / action 模块在桩就位后动态 import）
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

function routeUserOf(key: string, permissions: string[], scope: "ALL" | "SELF" = "ALL", superAdmin = false): CurrentUser {
  return {
    id: ids[key], name: key, email: `${key}@qa-r1.test`, avatarColor: "#334155", title: null,
    roleKey: superAdmin ? "admin" : "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
    permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope }, superAdmin, railPins: [], railOrder: [],
  } as CurrentUser;
}

const ids: Record<string, string> = {};

/** 派单在写锁事务内按数据库角色重新鉴权：先把合成 actor 的权限 / 数据范围同步成数据库角色，再派单。 */
const dispatchTaskToOrca: typeof dispatchTaskToOrcaRaw = async (client, user, ...rest) => {
  await syncActorRole(db, user);
  return dispatchTaskToOrcaRaw(client, user, ...rest);
};

function actorOf(key: string, permissions: string[], scope: "ALL" | "SELF" = "SELF"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}

async function expectPluginError(promise: Promise<unknown>, status: number, code: string) {
  try {
    await promise;
    assert.fail(`expected ${status}/${code}`);
  } catch (err) {
    assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
  }
}

function inventoryPayload(installationId: string, opts: {
  machine: string;
  repoKey: string;
  projectKey: string;
  localPath: string;
  botKey: string;
  botName: string;
}) {
  const question = {
    eventId: `ev-${opts.botKey}`,
    context: "需要拍板",
    decisions: [{ question: "是否继续？", replies: [{ label: "继续", detail: null, recommended: true }] }],
  };
  return {
    protocolVersion: 3 as const,
    bridgeVersion: "3.5.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory" as const,
    instance: {
      installationId,
      runtimeId: `runtime-${installationId}`,
      name: opts.machine,
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: opts.repoKey,
      orcaProjectId: opts.projectKey,
      displayName: opts.projectKey.split("/").pop(),
      kind: "git",
      localPath: opts.localPath,
      dirExists: true,
      remotes: [{ name: "origin", url: `https://github.com/${opts.projectKey.replace(/^github:/, "")}.git` }],
      currentBranch: "main",
      defaultBranch: "main",
      headSha: "1111111111111111111111111111111111111111",
      branches: [{ name: "main", head: "1111111111111111111111111111111111111111", upstream: null, ahead: 0, behind: 0 }],
      unpushedBranches: [],
      rootCommits: [],
      recentCommits: [],
      dirtyCount: 0,
    }],
    worktrees: [],
    bots: [{
      orcaBotId: opts.botKey,
      name: opts.botName,
      agent: "codex",
      specialty: "全栈研发",
      paused: false,
      chatCount: 1,
      tools: [],
      itemCounts: { needs_you: 1 },
      items: [{
        uid: `item-${opts.botKey}`,
        number: 1,
        title: "请拍板",
        status: "needs_you",
        question,
        version: 1,
        chat: { id: `home-${opts.botKey}`, title: "主会话" },
        links: [],
      }],
    }],
    automations: [],
    runs: [],
    workers: [],
    sessions: [{
      orcaSessionId: `home-${opts.botKey}`,
      sessionKind: "bot_chat",
      orcaBotId: opts.botKey,
      title: "主会话",
      state: "waiting",
      isHomeChat: true,
      messageCount: 0,
      entries: [],
    }],
    usage: [],
    ports: [],
  } as never;
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r1-${suffix}`, name: "qa-r1", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "foreign", "member", "strangerAdmin", "grantee", "pairUser", "otherUser", "claimA", "claimB"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r1-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }

  const nodeA = await db.orcaBridgeNode.create({
    data: { name: "OwnerNode", tokenHash: `qa-r1-a-${suffix}`, tokenPrefix: `oa_qa_a_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  const nodeB = await db.orcaBridgeNode.create({
    data: { name: "ForeignNode", tokenHash: `qa-r1-b-${suffix}`, tokenPrefix: `oa_qa_b_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.foreign },
  });
  ids.nodeA = nodeA.id;
  ids.nodeB = nodeB.id;

  await ingestBridgeSyncV3(db, nodeA, inventoryPayload("inst-qa-a", {
    machine: "OwnerNode",
    repoKey: "repo-alpha",
    projectKey: "github:acme/alpha",
    localPath: "/private/owner-alpha",
    botKey: "bot-alpha",
    botName: "AlphaBot",
  }), new Date());
  await ingestBridgeSyncV3(db, nodeB, inventoryPayload("inst-qa-b", {
    machine: "ForeignNode",
    repoKey: "repo-zeta",
    projectKey: "github:acme/zeta",
    localPath: "/private/foreign-zeta",
    botKey: "bot-zeta",
    botName: "ZetaBot",
  }), new Date());

  const setupA = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-alpha" } });
  const setupB = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-zeta" } });
  ids.setupA = setupA.id;
  ids.setupB = setupB.id;
  ids.logicalA = setupA.projectId!;
  ids.logicalB = setupB.projectId!;
  ids.repoA = setupA.legacyRepoId!;
  ids.repoB = setupB.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-alpha" } });
  const botB = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-zeta" } });
  ids.botA = botA.id;
  ids.botB = botB.id;
  const sessionA = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "home-bot-alpha" } });
  ids.sessionA = sessionA.id;
  ids.itemA = `item-bot-alpha`;

  const project = await db.project.create({
    data: {
      code: `QAR1${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round1 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: {
        create: [
          { userId: ids.owner, role: "owner" },
          { userId: ids.member, role: "member" },
          { userId: ids.strangerAdmin, role: "owner" },
        ],
      },
    },
  });
  ids.project = project.id;
  const binding = await db.projectOrcaBinding.create({
    data: {
      projectId: project.id,
      repoId: ids.repoA,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: ids.logicalA,
      defaultHostSetupId: ids.setupA,
      hostPolicy: "PINNED",
      defaultWorkMode: "WORKER_DIRECT",
      createdById: ids.owner,
    },
  });
  ids.binding = binding.id;
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botA, isPrimary: true, createdById: ids.owner } });
});

describe("1/10. 项目 Orca 摘要隐私与无 orca:view 成员投影", () => {
  it("超管项目管理者但不拥有资产：无 localPath/他人 Bot/他人逻辑项目；资产所有者仍见自己的 localPath", async () => {
    const stranger = await getProjectOrcaSummary(db, actorOf("strangerAdmin", ["admin", "pms:view"], "ALL"), ids.project);
    assert.equal(stranger.showTab, true);
    const strangerJson = JSON.stringify(stranger);
    assert.equal(strangerJson.includes("/private/"), false, "非资产所有者摘要任何位置都不得含 localPath");
    assert.equal(JSON.stringify(stranger.availableBots ?? []).includes(ids.botB), false);
    assert.equal(JSON.stringify(stranger.availableLogicalProjects ?? []).includes(ids.logicalB), false);
    assert.equal(stranger.canManage, true, "超管项目管理者保留首次绑定入口");
    assert.equal(stranger.isAdmin, false, "所有权不满足时超管也不能是 Orca 管理员投影");
    assert.deepEqual(stranger.availableBots ?? [], [], "不拥有资产的超管没有可装配 Bot");
    assert.deepEqual(stranger.availableLogicalProjects ?? [], [], "不拥有资产的超管没有可绑定逻辑项目");
    const stripped = stripInternalHostsDeep({ hostNodeId: "node-secret", nested: [{ installationId: "install-secret", nodeId: "node-secret", ok: "1" }] });
    assert.deepEqual(stripped, { nested: [{ ok: "1" }] }, "非所有者最终投影递归移除 nodeId/installationId");

    const owner = await getProjectOrcaSummary(db, actorOf("owner", ["admin", "pms:view"], "ALL"), ids.project);
    const ownerJson = JSON.stringify(owner);
    assert.equal(owner.isAdmin, true);
    assert.equal(ownerJson.includes("/private/owner-alpha"), true, "所有者保留自己的 localPath");
    assert.equal(ownerJson.includes("/private/foreign-zeta"), false, "所有者也不见他人资产路径");
    assert.deepEqual((owner.availableBots ?? []).map((b) => b.id), [ids.botA], "可装配 Bot 只列本人所有");
    assert.equal((owner.availableLogicalProjects ?? []).some((p) => p.id === ids.logicalB), false, "逻辑项目候选不含他人实例项目");
  });

  it("零绑定项目：orca:admin 项目管理者仍有首次绑定入口，候选资产严格限于本人", async () => {
    const emptyProject = await db.project.create({
      data: {
        code: `QAR1E${Math.random().toString(36).slice(2, 7)}`.toUpperCase().slice(0, 20),
        name: "QA Round1 零绑定项目",
        ownerId: ids.owner,
        status: "ACTIVE",
        members: { create: [{ userId: ids.owner, role: "owner" }] },
      },
    });
    const summary = await getProjectOrcaSummary(db, actorOf("owner", ["orca:admin", "pms:view"], "ALL"), emptyProject.id);
    assert.equal(summary.canManage, true);
    assert.equal(summary.showTab, true, "零绑定项目也必须能进入「代码与 Orca」完成首次绑定");
    assert.deepEqual((summary.availableBots ?? []).map((b) => b.id), [ids.botA], "候选 Bot 只列本人所有");
    assert.equal((summary.availableBots ?? []).some((b) => b.id === ids.botB), false);
    assert.equal((summary.availableLogicalProjects ?? []).some((lp) => lp.id === ids.logicalA), true, "本人逻辑项目可作为候选");
    assert.equal((summary.availableLogicalProjects ?? []).some((lp) => lp.id === ids.logicalB), false, "他人逻辑项目不可作为候选");
  });

  it("无 orca:view 的项目成员看到已连接 chip，但摘要保持脱敏且无 localPath/私有 Bot", async () => {
    const summary = await getProjectOrcaSummary(db, actorOf("member", ["pms:view"], "SELF"), ids.project);
    assert.equal(summary.showTab, true);
    assert.ok(summary.connected[0]?.name, "connected[0].name 存在");
    assert.equal(resolveProjectOrcaTab(summary).chipLabel, summary.connected[0].name);
    const json = JSON.stringify(summary);
    assert.equal(json.includes("/private/"), false);
    assert.equal(json.includes("ZetaBot"), false);
    assert.equal(json.includes("AlphaBot"), false, "无 Orca 入口成员不得到私有/挂载 Bot 清单");
  });
});

describe("Round 2. 项目摘要中的挂载私有 Bot 零泄露", () => {
  it("已挂载私有 Bot 投影：非所有者/非被授权人不得看到 id、名称、策略引用或共享会话 Bot 字段", async () => {
    const ownerActor = actorOf("owner", ["admin", "pms:view"], "ALL");
    const strangerActor = actorOf("strangerAdmin", ["admin", "pms:view"], "ALL");
    const memberActor = actorOf("member", ["pms:view", "orca:view"], "SELF");
    const memberNoOrcaActor = actorOf("member", ["pms:view"], "SELF");
    const bindingBefore = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: ids.binding } });
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    await db.projectOrcaBinding.update({
      where: { id: ids.binding },
      data: { leadBotId: ids.botA, autoPostMergeBotId: ids.botA },
    });
    await db.orcaSession.update({
      where: { id: ids.sessionA },
      data: { sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner },
    });

    const summaryFor = (actor: OrcaActor) => getProjectOrcaSummary(db, actor, ids.project);
    const assertHidden = (summary: Awaited<ReturnType<typeof summaryFor>>, label: string) => {
      assert.deepEqual(summary.bots.map((b) => b.bot.id), [], `${label} 不得看到挂载 Bot`);
      const json = JSON.stringify(summary);
      assert.equal(json.includes(ids.botA), false, `${label} 摘要 JSON 不得含 Bot id`);
      assert.equal(json.includes("AlphaBot"), false, `${label} 摘要 JSON 不得含 Bot 名称`);
      assert.equal(summary.logicalProjects?.[0]?.policy?.leadBotId ?? null, null, `${label} policy.leadBotId 必须置空`);
      assert.equal(summary.logicalProjects?.[0]?.policy?.autoPostMergeBotId ?? null, null, `${label} policy.autoPostMergeBotId 必须置空`);
      assert.equal(summary.bindings[0]?.autoPostMergeBotId ?? null, null, `${label} binding.autoPostMergeBotId 必须置空`);
      const shared = summary.sharedSessions.find((s) => s.id === ids.sessionA);
      assert.ok(shared, `${label} 仍看到显式共享到项目的会话`);
      assert.equal(shared.botId, null, `${label} 共享会话 botId 必须置空`);
      assert.equal(shared.botName, null, `${label} 共享会话 botName 必须置空`);
    };

    try {
      const ownerSummary = await summaryFor(ownerActor);
      assert.deepEqual(ownerSummary.bots.map((b) => b.bot.id), [ids.botA]);
      assert.equal(ownerSummary.bots[0]?.bot.name, "AlphaBot");
      assert.equal(ownerSummary.logicalProjects?.[0]?.policy?.leadBotId, ids.botA);
      assert.equal(ownerSummary.logicalProjects?.[0]?.policy?.autoPostMergeBotId, ids.botA);
      assert.equal(ownerSummary.bindings[0]?.autoPostMergeBotId, ids.botA);
      assert.equal(ownerSummary.sharedSessions.find((s) => s.id === ids.sessionA)?.botName, "AlphaBot");

      assertHidden(await summaryFor(strangerActor), "超管非所有者");
      assertHidden(await summaryFor(memberActor), "orca:view 项目成员");
      assertHidden(await summaryFor(memberNoOrcaActor), "无 orca:view 项目成员");

      await grantOrcaBot(db, ownerActor, ids.botA, ids.member);
      try {
        assert.deepEqual((await summaryFor(memberActor)).bots.map((b) => b.bot.id), [ids.botA], "授权后成员立即可见该 Bot");
        assertHidden(await summaryFor(strangerActor), "授权他人后超管非所有者");
      } finally {
        await revokeOrcaBotGrant(db, ownerActor, ids.botA, ids.member);
      }
      assertHidden(await summaryFor(memberActor), "撤销授权后的项目成员");
      assertHidden(await summaryFor(strangerActor), "撤销授权后的超管非所有者");
    } finally {
      await db.projectOrcaBinding.update({
        where: { id: ids.binding },
        data: { leadBotId: bindingBefore.leadBotId, autoPostMergeBotId: bindingBefore.autoPostMergeBotId },
      });
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("无权管理者保存不破坏隐藏挂载或隐藏策略 Bot；所有者空保存仍可卸载", async () => {
    const ownerActor = actorOf("owner", ["admin", "pms:view"], "ALL");
    const strangerActor = actorOf("strangerAdmin", ["admin", "pms:view"], "ALL");
    const bindingBefore = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: ids.binding } });
    const mountBefore = await db.projectOrcaBot.findUniqueOrThrow({ where: { projectId_botId: { projectId: ids.project, botId: ids.botA } } });

    try {
      await setProjectBots(db, strangerActor, { projectId: ids.project, botIds: [] });
      const hiddenMount = await db.projectOrcaBot.findUniqueOrThrow({ where: { projectId_botId: { projectId: ids.project, botId: ids.botA } } });
      assert.equal(hiddenMount.isPrimary, mountBefore.isPrimary, "隐藏主责挂载不被无权管理者改动");

      await db.projectOrcaBinding.update({
        where: { id: ids.binding },
        data: { leadBotId: ids.botA, autoPostMergeBotId: ids.botA },
      });
      await updateProjectBindingPolicy(db, strangerActor, {
        projectId: ids.project,
        repoId: ids.repoA,
        leadBotId: null,
        autoPostMergeBotId: null,
      });
      const kept = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: ids.binding } });
      assert.equal(kept.leadBotId, ids.botA, "隐藏 leadBotId 不被无权管理者清空");
      assert.equal(kept.autoPostMergeBotId, ids.botA, "隐藏 autoPostMergeBotId 不被无权管理者清空");

      await setProjectBots(db, ownerActor, { projectId: ids.project, botIds: [] });
      assert.equal(await db.projectOrcaBot.count({ where: { projectId: ids.project, botId: ids.botA } }), 0, "所有者空保存仍按原行为卸载可见 Bot");
    } finally {
      await db.projectOrcaBinding.update({
        where: { id: ids.binding },
        data: { leadBotId: bindingBefore.leadBotId, autoPostMergeBotId: bindingBefore.autoPostMergeBotId },
      });
      await db.projectOrcaBot.upsert({
        where: { projectId_botId: { projectId: ids.project, botId: ids.botA } },
        create: { projectId: ids.project, botId: ids.botA, isPrimary: true, allowProjectIm: mountBefore.allowProjectIm, createdById: ids.owner },
        update: { isPrimary: true, allowProjectIm: mountBefore.allowProjectIm, createdById: ids.owner },
      });
    }
  });
});


describe("Round 2 补充：派单选项 / 总览 / 项目任务 / 派发按可访问 Bot 收口", () => {
  const createdTaskIds = new Set<string>();

  const ownerActor = () => actorOf("owner", ["pms:view", "orca:view", "orca:dispatch", "orca:admin"], "ALL");
  const strangerActor = () => actorOf("strangerAdmin", ["admin", "pms:view"], "ALL");
  const memberActor = () => actorOf("member", ["pms:view", "orca:view", "orca:dispatch"], "SELF");

  function assertNoBotLeak(dto: unknown, label: string) {
    const json = JSON.stringify(dto);
    assert.equal(json.includes(ids.botA), false, `${label} 不得含 Bot id`);
    assert.equal(json.includes("AlphaBot"), false, `${label} 不得含 Bot 名称`);
  }

  async function createProjectTask(actor: OrcaActor, title: string, assigneeId?: string) {
    const task = await pms.createTask(db, { ...actor, name: actor.name ?? "actor" }, ids.project, {
      title,
      ...(assigneeId ? { assigneeId } : {}),
    });
    createdTaskIds.add(task.id);
    return task;
  }

  async function createOwnerDispatchedTask(title: string) {
    const task = await createProjectTask(ownerActor(), title);
    const dispatched = await dispatchTaskToOrca(db, ownerActor(), {
      taskId: task.id,
      hostSetupId: ids.setupA,
      assignedBotId: ids.botA,
      executionMode: "PLAN_FIRST",
      startNow: false,
    });
    await db.taskOrcaRun.update({
      where: { id: dispatched.runId },
      data: { status: "AWAITING_APPROVAL", workMode: "BOT_LED", botItemUid: ids.itemA },
    });
    return { task, runId: dispatched.runId };
  }

  async function cleanupTask(taskId: string) {
    const runIds = (await db.taskOrcaRun.findMany({ where: { taskId }, select: { id: true } })).map((r) => r.id);
    if (runIds.length) await db.taskOrcaEvent.deleteMany({ where: { runId: { in: runIds } } });
    await db.taskOrcaRun.deleteMany({ where: { taskId } });
    await db.taskCollaborator.deleteMany({ where: { taskId } });
    await db.comment.deleteMany({ where: { targetType: "task", targetId: taskId } });
    await db.orcaCommand.deleteMany({ where: { taskId } });
    await db.task.deleteMany({ where: { id: taskId } });
  }

  after(async () => {
    for (const taskId of createdTaskIds) await cleanupTask(taskId);
  });

  it("派单候选严格限于所有者/被授权人，leadBotId 同步脱敏", async () => {
    await createOwnerDispatchedTask("QA R2 派单选项背景任务");
    const bindingBefore = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: ids.binding } });
    await db.projectOrcaBinding.update({ where: { id: ids.binding }, data: { leadBotId: ids.botA } });
    try {
      const ownerOptions = await getProjectOrcaDispatchOptions(db, ownerActor(), ids.project);
      assert.equal(ownerOptions.bots.some((b) => b.id === ids.botA), true, "所有者看到 BotA");
      assert.equal(ownerOptions.leadBotId, ids.botA);

      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const options = await getProjectOrcaDispatchOptions(db, actor, ids.project);
        assert.deepEqual(options.bots, [], `${label}看不到挂载 Bot`);
        assert.equal(options.leadBotId, null, `${label}看不到 leadBotId`);
        assertNoBotLeak(options, `${label}派单候选`);
      }
    } finally {
      await db.projectOrcaBinding.update({ where: { id: ids.binding }, data: { leadBotId: bindingBefore.leadBotId } });
    }
  });

  it("/orca 总览对非所有者零泄露且计数不含挂载 Bot", async () => {
    await createOwnerDispatchedTask("QA R2 总览背景任务");

    for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
      const overview = await loadOrcaOverview(db, actor);
      assert.equal(overview.counts.bots, 0, `${label} counts.bots 不含他人挂载 Bot`);
      assertNoBotLeak(overview, `${label} /orca 总览`);
    }

    const ownerOverview = await loadOrcaOverview(db, ownerActor());
    assert.ok(ownerOverview.counts.bots >= 1, "所有者计数包含自己的 Bot");
  });

  it("逻辑项目任务保留任务行与事项状态但掏空无权 Bot 链接和负责人身份", async () => {
    const { task } = await createOwnerDispatchedTask("QA R2 项目任务背景任务");

    for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
      const dto = await loadLogicalProjectTasks(db, actor, ids.logicalA);
      assert.deepEqual(dto.projectBots, [], `${label} projectBots 为空`);
      const row = dto.tasks.find((t) => t.id === task.id);
      assert.ok(row, `${label}仍看到 run 关联的可见任务行`);
      assert.equal(row.status, "TODO");
      assert.ok(row.botLink, `${label}仍保留 botLink 事项状态壳`);
      assert.equal(row.botLink.botId, null);
      assert.equal(row.botLink.botName, null);
      assert.equal(row.botLink.sessionId, null);
      assert.equal(row.botLink.sessionHref, null);
      assert.equal(row.botLink.itemNumber, null, "事项编号属于私有 Bot，无授权时置空");
      assert.equal(row.botLink.itemStatusKey, null, "事项状态同样置空");
      assert.equal(row.assignee?.id, "", `${label}负责人 id 掏空`);
      assert.equal(row.assignee?.name, "Orca Bot", `${label}负责人使用通用占位`);
      assertNoBotLeak(dto, `${label}逻辑项目任务`);
    }

    const ownerDto = await loadLogicalProjectTasks(db, ownerActor(), ids.logicalA);
    assert.equal(ownerDto.projectBots.some((b) => b.id === ids.botA), true, "所有者 projectBots 含 BotA");
    const ownerRow = ownerDto.tasks.find((t) => t.id === task.id);
    assert.equal(ownerRow?.botLink?.botName, "AlphaBot");
    assert.equal(ownerRow?.assignee?.name.includes("AlphaBot"), true);
  });

  it("直接派单、会话转任务与会诊写路径在创建任何记录前拒绝无权 Bot", async () => {
    for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
      const explicitTask = await createProjectTask(ownerActor(), `QA R2 显式派单拒绝 ${label}`);
      await expectPluginError(
        dispatchTaskToOrca(db, actor, { taskId: explicitTask.id, hostSetupId: ids.setupA, assignedBotId: ids.botA, executionMode: "PLAN_FIRST", startNow: false }),
        403,
        "bot_not_mounted",
      );
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: explicitTask.id } }), 0, `${label}显式派单不得创建 run`);
      assert.equal((await db.task.findUniqueOrThrow({ where: { id: explicitTask.id } })).assigneeId, null, `${label}显式派单不得变更负责人`);

      await expectPluginError(
        dispatchTaskToOrca(db, actor, { taskId: explicitTask.id, hostSetupId: ids.setupA, executionMode: "PLAN_FIRST", startNow: false }),
        400,
        "no_project_bot",
      );
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: explicitTask.id } }), 0, `${label}默认派单不得创建 run`);
      assert.ok(
        await db.auditLog.findFirst({ where: { entityType: "orca_task_run", entityId: explicitTask.id, action: "denied", userId: actor.id } }),
        `${label}派单拒绝写入 denied 审计`,
      );

      const consultTask = await createProjectTask(ownerActor(), `QA R2 会诊拒绝 ${label}`);
      await expectPluginError(requestBotConsult(db, actor, consultTask.id, { botId: ids.botA, prompt: "请会诊" }), 403, "bot_not_mounted");
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: consultTask.id } }), 0, `${label}会诊不得创建 run`);
    }

    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    await db.orcaSession.update({ where: { id: ids.sessionA }, data: { sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner } });
    try {
      const beforeCount = await db.task.count({ where: { projectId: ids.project } });
      await expectPluginError(
        convertSessionToTask(db, strangerActor(), ids.sessionA, { projectId: ids.project, title: "QA R2 会话转任务拒绝", assignedBotId: ids.botA }),
        403,
        "bot_not_mounted",
      );
      const afterCount = await db.task.count({ where: { projectId: ids.project } });
      assert.equal(afterCount, beforeCount, "会话转任务预检失败不得创建任务");
    } finally {
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("授权后立即可派单，撤销后立即恢复零可见且写入被拒绝", async () => {
    const bot = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.botA } });
    assert.ok(bot.virtualUserId, "fixture Bot 已有虚拟用户");
    const grantedTask = await createProjectTask(ownerActor(), "QA R2 授权后可派单", bot.virtualUserId!);
    const revokedTask = await createProjectTask(ownerActor(), "QA R2 撤销后拒绝", bot.virtualUserId!);
    const member = memberActor();

    await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
    try {
      const options = await getProjectOrcaDispatchOptions(db, member, ids.project);
      assert.equal(options.bots.some((b) => b.id === ids.botA), true, "授权后成员看到 BotA");
      const dispatched = await dispatchTaskToOrca(db, member, {
        taskId: grantedTask.id,
        hostSetupId: ids.setupA,
        assignedBotId: ids.botA,
        executionMode: "PLAN_FIRST",
        startNow: false,
      });
      assert.ok(dispatched.runId, "被授权成员可对已指派给该 Bot 虚拟用户的任务派单");
    } finally {
      await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
    }

    const revokedOptions = await getProjectOrcaDispatchOptions(db, member, ids.project);
    assert.deepEqual(revokedOptions.bots, [], "撤销后成员派单候选立即为空");
    await expectPluginError(
      dispatchTaskToOrca(db, member, { taskId: revokedTask.id, hostSetupId: ids.setupA, assignedBotId: ids.botA, executionMode: "PLAN_FIRST", startNow: false }),
      403,
      "bot_not_mounted",
    );
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: revokedTask.id } }), 0, "撤销后派单不得创建 run");

    const strangerOptions = await getProjectOrcaDispatchOptions(db, strangerActor(), ids.project);
    assert.deepEqual(strangerOptions.bots, [], "超管非所有者始终不可见");
    await expectPluginError(
      dispatchTaskToOrca(db, strangerActor(), { taskId: revokedTask.id, hostSetupId: ids.setupA, assignedBotId: ids.botA, executionMode: "PLAN_FIRST", startNow: false }),
      403,
      "bot_not_mounted",
    );
  });

  it("任务负责人指派校验与未知用户同形；未变更负责人时普通编辑不受新增拦截影响", async () => {
    const bot = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.botA } });
    assert.ok(bot.virtualUserId);
    const task = await createProjectTask(ownerActor(), "QA R2 指派校验");
    const stranger = { ...strangerActor(), name: "strangerAdmin" };
    const owner = { ...ownerActor(), name: "owner" };

    const beforeBotDenied = await db.auditLog.count({ where: { entityType: "orca_bot", entityId: ids.botA, action: "denied", userId: ids.strangerAdmin } });
    await assert.rejects(
      pms.withPmsDenialAudit(stranger, () => pms.updateTask(db, stranger, task.id, { assigneeId: bot.virtualUserId! })),
      (e: unknown) => e instanceof Error && e.message === "负责人不存在或已停用",
    );
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, null, "无权指派不得变更负责人");
    const denied = await db.auditLog.findFirst({
      where: { entityType: "task", entityId: task.id, action: "denied", userId: ids.strangerAdmin },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    });
    assert.equal(denied?.detail, "越权拦截：提交了不存在、已停用或无权使用的任务成员", "无权指派写入同形 task denied 审计");
    assert.equal(
      await db.auditLog.count({ where: { entityType: "orca_bot", entityId: ids.botA, action: "denied", userId: ids.strangerAdmin } }),
      beforeBotDenied,
      "同形拒绝不再暴露或写入 orca_bot 侧信道审计",
    );

    await pms.updateTask(db, owner, task.id, { assigneeId: bot.virtualUserId! });
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, bot.virtualUserId, "所有者可指派自己的 Bot");

    await assert.rejects(
      pms.updateTask(db, stranger, task.id, { title: "QA R2 指派校验（显式回传）", assigneeId: bot.virtualUserId! }),
      (e: unknown) => e instanceof Error && e.message === "负责人不存在或已停用",
      "即使负责人未变，显式回传无权 Bot 真实 id 也与未知用户同形拒绝",
    );
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).title, "QA R2 指派校验", "显式回传拒绝时零写入");

    const edited = await pms.updateTask(db, stranger, task.id, { title: "QA R2 指派校验（已编辑）", assigneeId: HIDDEN_ORCA_ASSIGNEE_ID });
    assert.equal(edited.after.title, "QA R2 指派校验（已编辑）", "负责人占位回传表示未变更，不触发新增 Bot 使用权拦截");
    assert.equal(edited.after.assigneeId, bot.virtualUserId, "占位回传不覆盖真实负责人");
  });

  // ── Round 3：身份投影（PMS 任务 / 研发运行 / 共享会话）与派单栏撤权刷新 ──

  async function botVirtualUserId() {
    const bot = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.botA } });
    assert.ok(bot.virtualUserId, "fixture Bot 已有虚拟用户");
    return bot.virtualUserId!;
  }

  function assertNoIdentityLeak(dto: unknown, vuId: string, label: string) {
    assertNoBotLeak(dto, label);
    assert.equal(JSON.stringify(dto).includes(vuId), false, `${label} 不得含虚拟用户 id`);
  }

  it("R3-1 PMS 任务详情 / 多维表格行 / 分组键对无权者隐藏私有 Bot 名称与虚拟用户 id，占位回传不改负责人", async () => {
    const vuId = await botVirtualUserId();
    const task = await createProjectTask(ownerActor(), "QA R3 看板身份脱敏");
    await pms.updateTask(db, { ...ownerActor(), name: "owner" }, task.id, { assigneeId: vuId });
    await db.comment.create({ data: { targetType: "task", targetId: task.id, authorId: vuId, content: "🤖 AlphaBot 已提交方案" } });
    await db.auditLog.create({ data: { entityType: "task", entityId: task.id, action: "update", detail: "将任务指派给 AlphaBot", userId: ids.owner } });
    const titleFilter = { filters: [{ propertyId: "sys_title", operator: "equals" as const, value: "QA R3 看板身份脱敏" }] };
    const viewer = (actor: OrcaActor) => ({ ...actor }) as unknown as CurrentUser;
    const baseCtx = (actor: OrcaActor) => ({ client: db, user: actor }) as unknown as BaseContext;

    const check = async (label: string, actor: OrcaActor) => {
      const hidden = await loadHiddenOrcaVirtualUsers(db, actor, [vuId, ids.owner]);
      assert.deepEqual([...hidden.keys()], [vuId], `${label} 仅私有 Bot 虚拟用户被判定为隐藏`);

      const detail = await loadTaskDetail(viewer(actor), task.id);
      assert.ok(detail, `${label} 仍可查看任务`);
      assert.equal(detail.task.assigneeId, HIDDEN_ORCA_ASSIGNEE_ID);
      assert.equal(detail.task.comments[0]?.author.name, HIDDEN_ORCA_BOT_NAME);
      assert.equal(detail.task.comments[0]?.content.includes("Orca Bot 已提交方案"), true, "评论正文保留、Bot 名称脱敏");
      assertNoIdentityLeak(detail, vuId, `${label} 任务详情`);

      const rows = (await queryRows(baseCtx(actor), "pms", "task", titleFilter)).rows;
      assert.equal(rows.length, 1);
      assert.equal(rows[0].properties.sys_assignee, HIDDEN_ORCA_ASSIGNEE_ID);
      const grouped = await queryRows(baseCtx(actor), "pms", "task", { ...titleFilter, groupPropertyId: "sys_assignee" });
      assertNoIdentityLeak({ rows, grouped }, vuId, `${label} 多维表格`);

      const [masked] = await maskHiddenTaskAssignees(db, actor, [{ assigneeId: vuId, assignee: { id: vuId, name: "AlphaBot" } }]);
      assert.deepEqual(masked, { assigneeId: HIDDEN_ORCA_ASSIGNEE_ID, assignee: { id: HIDDEN_ORCA_ASSIGNEE_ID, name: HIDDEN_ORCA_BOT_NAME } });
    };
    await check("超管非所有者", strangerActor());
    await check("未授权项目成员", memberActor());

    // 表单把占位 id 原样回传 = 负责人未改动；真实负责人保持不变
    const edited = await pms.updateTask(db, { ...strangerActor(), name: "strangerAdmin" }, task.id, { title: "QA R3 看板身份脱敏", priority: "HIGH", assigneeId: HIDDEN_ORCA_ASSIGNEE_ID });
    assert.equal(edited.after.priority, "HIGH");
    assert.equal(edited.after.assigneeId, vuId, "占位 id 不会覆盖真实负责人");

    const ownerDetail = await loadTaskDetail(viewer(ownerActor()), task.id);
    assert.equal(ownerDetail?.task.assigneeId, vuId, "所有者看到真实负责人");
    assert.equal(ownerDetail?.task.comments[0]?.author.name.includes("AlphaBot"), true);

    await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
    try {
      assert.equal((await loadTaskDetail(viewer(memberActor()), task.id))?.task.assigneeId, vuId, "授权后成员看到真实负责人");
      assert.equal((await queryRows(baseCtx(memberActor()), "pms", "task", titleFilter)).rows[0].properties.sys_assignee, vuId);
    } finally {
      await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
    }
    assert.equal((await loadTaskDetail(viewer(memberActor()), task.id))?.task.assigneeId, HIDDEN_ORCA_ASSIGNEE_ID, "撤权后立即恢复占位");

    const pageSrc = readFileSync(new URL("../../src/app/(app)/pms/projects/[id]/page.tsx", import.meta.url), "utf8");
    assert.match(pageSrc, /loadHiddenOrcaVirtualUsers\(db, user, tasks\.map/, "项目看板页在序列化前按查看者脱敏负责人");
    assert.match(pageSrc, /t\.assigneeId = HIDDEN_ORCA_ASSIGNEE_ID/);
  });

  it("R3-2 getTaskOrcaRun 对无权者脱敏负责 Bot / 会诊 Bot / 事件身份，保留运行态与拍板；retry/resume 不可借机驱动私有 Bot", async () => {
    const vuId = await botVirtualUserId();
    const { task, runId } = await createOwnerDispatchedTask("QA R3 研发运行身份脱敏");
    await db.taskOrcaRun.update({
      where: { id: runId },
      data: { planSessionId: ids.sessionA, workBranch: "feat/qa-r3", prNumber: 42, prUrl: "https://github.com/acme/alpha/pull/42", statusText: "AlphaBot 正在等待拍板" },
    });
    await db.taskOrcaEvent.create({
      data: {
        runId,
        kind: "bot_consult",
        title: "已邀请 AlphaBot 会诊",
        bodyMarkdown: `会诊 Bot：AlphaBot（${ids.botA}）`,
        payloadJson: JSON.stringify({ botId: ids.botA, botName: "AlphaBot", virtualUserId: vuId }),
        actorBotId: ids.botA,
        actorBotName: "AlphaBot",
        relatedSessionId: ids.sessionA,
      },
    });

    for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
      const dto = await getTaskOrcaRun(db, actor, task.id);
      assert.ok(dto, `${label} 仍可读取任务研发运行`);
      assert.equal(dto.status, "AWAITING_APPROVAL", "运行状态保留");
      assert.equal(dto.workBranch, "feat/qa-r3", "分支保留");
      assert.equal(dto.prNumber, 42, "PR 保留");
      assert.equal(dto.statusText, "Orca Bot 正在等待拍板", "状态文案保留、Bot 名称脱敏");
      assert.equal(dto.assignedBotId, "");
      assert.deepEqual(dto.assignedBot, { id: "", name: HIDDEN_ORCA_BOT_NAME, roleTag: "general", specialty: null, virtualUserId: null });
      assert.equal(dto.planSessionId, null);
      assert.equal(dto.consultations.length, 1, "会诊记录保留");
      assert.equal(dto.consultations[0].actorBotId, null);
      assert.equal(dto.consultations[0].actorBotName, HIDDEN_ORCA_BOT_NAME);
      assert.equal(dto.consultations[0].relatedSessionId, null);
      assert.equal(dto.botLed?.bot.id, "");
      assert.equal(dto.botLed?.item ?? null, null, "BOT_LED 事项属于私有 Bot：无授权时事项本体不进 DTO");
      assert.deepEqual(dto.questions, [], "无授权时不回退到持久化的旧问题");
      assert.equal(dto.recovery?.canRetryStep, false);
      assertNoIdentityLeak(dto, vuId, `${label} 任务研发运行`);
      assert.equal(JSON.stringify(dto).includes(ids.sessionA), false, `${label} 不得含私有 Bot 会话 id`);
    }
    assert.equal((await getTaskOrcaRun(db, strangerActor(), task.id))?.canApproveOrMerge, true, "项目管理者的拍板权不受影响");

    const ownerDto = await getTaskOrcaRun(db, ownerActor(), task.id);
    assert.equal(ownerDto?.assignedBot.id, ids.botA);
    assert.equal(ownerDto?.assignedBot.name, "AlphaBot");
    assert.equal(ownerDto?.consultations[0].actorBotId, ids.botA);
    assert.equal(ownerDto?.planSessionId, ids.sessionA);

    await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
    try {
      assert.equal((await getTaskOrcaRun(db, memberActor(), task.id))?.assignedBot.name, "AlphaBot", "授权后成员看到负责 Bot");
    } finally {
      await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
    }
    assert.equal((await getTaskOrcaRun(db, memberActor(), task.id))?.assignedBot.name, HIDDEN_ORCA_BOT_NAME, "撤权后立即脱敏");

    await db.taskOrcaRun.update({ where: { id: runId }, data: { status: "FAILED" } });
    const commandsBefore = await db.orcaCommand.count({ where: { taskId: task.id } });
    await expectPluginError(retryOrcaRun(db, strangerActor(), task.id), 403, "forbidden");
    await expectPluginError(resumeOrcaRunStep(db, strangerActor(), task.id), 403, "forbidden");
    assert.equal(await db.orcaCommand.count({ where: { taskId: task.id } }), commandsBefore, "被拒绝的重试 / 恢复不产生任何指令");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } })).status, "FAILED");
    const denied = await db.auditLog.findMany({ where: { entityType: "orca_task_run", entityId: task.id, action: "denied", userId: ids.strangerAdmin } });
    assert.ok(denied.length >= 2, "retry / resume 拒绝均写 denied 审计");
  });

  it("R3-3 共享会话详情与列表对无权者置空私有 Bot id / 名称，授权可见、撤权即失", async () => {
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    await db.orcaSession.update({ where: { id: ids.sessionA }, data: { sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner } });
    try {
      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const detail = await getSessionDetail(db, actor, ids.sessionA);
        assert.equal(detail.id, ids.sessionA, `${label} 仍可读共享会话`);
        assert.equal(detail.botId, null);
        assert.equal(detail.botName, null);
        assert.equal(detail.canReply, false);
        assertNoBotLeak(detail, `${label} 共享会话详情`);

        const list = await listSessions(db, actor, { projectId: ids.project });
        const row = list.items.find((s) => s.id === ids.sessionA);
        assert.ok(row, `${label} 列表仍含共享会话`);
        assert.equal(row.botId, null);
        assert.equal(row.botName, null);
        assertNoBotLeak(list, `${label} 共享会话列表`);
        assert.deepEqual(await listSessions(db, actor, { botId: ids.botA }), { items: [], total: 0 }, `${label} 按无权 Bot 过滤视同无结果`);
      }

      const ownerDetail = await getSessionDetail(db, ownerActor(), ids.sessionA);
      assert.equal(ownerDetail.botId, ids.botA);
      assert.equal(ownerDetail.botName, "AlphaBot");

      await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
      try {
        assert.equal((await getSessionDetail(db, memberActor(), ids.sessionA)).botId, ids.botA, "授权后成员看到会话所属 Bot");
      } finally {
        await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
      }
      assert.equal((await getSessionDetail(db, memberActor(), ids.sessionA)).botId, null, "撤权后立即置空");
    } finally {
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("R3-4 派单栏收到撤权事件即从内存候选摘除该 Bot、清空选中态并静默重拉 dispatch-options", async () => {
    await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
    let granted: Awaited<ReturnType<typeof getProjectOrcaDispatchOptions>>;
    try {
      granted = await getProjectOrcaDispatchOptions(db, memberActor(), ids.project);
    } finally {
      await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
    }
    assert.equal(granted.bots.some((b) => b.id === ids.botA), true);
    assert.equal(keepSelectableBotId(granted, ids.botA, ""), ids.botA, "仍在候选里的选中态保留");

    const withLead = { ...granted, leadBotId: ids.botA };
    const afterRevoke = removeRevokedBotFromDispatchOptions(withLead, ids.botA);
    assert.deepEqual(afterRevoke?.bots, [], "被撤权 Bot 立即从候选消失");
    assert.equal(afterRevoke?.leadBotId, null, "主责 Bot 引用同步清空");
    assert.equal(keepSelectableBotId(afterRevoke, ids.botA, ""), "", "派单栏选中态清空");
    assert.equal(keepSelectableBotId(afterRevoke, ids.botA, null), null, "会诊栏选中态清空");
    assert.equal(removeRevokedBotFromDispatchOptions(granted, "other-bot"), granted, "无关 Bot 的撤权事件不改动候选");
    assert.equal(removeRevokedBotFromDispatchOptions(null, ids.botA), null);
    assert.deepEqual(afterRevoke?.bots, (await getProjectOrcaDispatchOptions(db, memberActor(), ids.project)).bots, "内存结果与撤权后服务端重拉一致");

    const barSrc = readFileSync(new URL("../../src/components/orca/task-orca-assign-bar.tsx", import.meta.url), "utf8");
    const hookSrc = barSrc.slice(barSrc.indexOf("export function useLiveOrcaDispatchOptions"), barSrc.indexOf("export function useProjectOrcaDispatchOptions"));
    assert.match(hookSrc, /subscribeRealtime/);
    assert.match(hookSrc, /ev\.type !== "orca\.bot\.revoked"/);
    assert.match(hookSrc, /removeRevokedBotFromDispatchOptions/);
    assert.match(hookSrc, /\/dispatch-options`, \{ cache: "no-store" \}/, "撤权后静默重拉一次 dispatch-options");
    assert.match(barSrc, /return useLiveOrcaDispatchOptions\(base\)/, "新建任务 / 快捷任务弹窗共用的候选 hook 同样随撤权收敛");
    const cockpitSrc = readFileSync(new URL("../../src/components/orca/task-orca-cockpit.tsx", import.meta.url), "utf8");
    assert.match(cockpitSrc, /const dispatchOptions = useLiveOrcaDispatchOptions\(initialDispatchOptions\)/);
    assert.match(cockpitSrc, /keepSelectableBotId\(dispatchOptions, pickedConsultBotId, null\)/);
    const formSrc = readFileSync(new URL("../../src/components/orca/cockpit/dispatch-form.tsx", import.meta.url), "utf8");
    assert.match(formSrc, /resolveDispatchBotId\(dispatchOptions, pickedBotId\)/);
  });

  // ── Round 4：v3 会话列表、任务拍板响应、改派 + 卸载后的历史文案、派单表单选中态 ──

  it("R4-1 listV3Sessions 对无权者置空共享会话的私有 Bot id / 名称，按无权 botId 过滤返回空", async () => {
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    await db.orcaSession.update({ where: { id: ids.sessionA }, data: { sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner } });
    try {
      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const list = await listV3Sessions(db, actor, {});
        const row = list.items.find((s) => s.id === ids.sessionA);
        assert.ok(row, `${label} 列表仍含共享会话`);
        assert.equal(row.botId, null);
        assert.equal(row.botName, null);
        assert.equal(row.item, null);
        assertNoBotLeak(list, `${label} v3 会话列表`);
        assertNoBotLeak(await listV3Sessions(db, actor, { q: "主会话" }), `${label} v3 会话搜索`);
        assert.deepEqual(await listV3Sessions(db, actor, { botId: ids.botA }), { items: [], total: 0, nextCursor: null }, `${label} 按无权 Bot 过滤视同无结果`);
      }

      const ownerList = await listV3Sessions(db, ownerActor(), { botId: ids.botA });
      const ownerRow = ownerList.items.find((s) => s.id === ids.sessionA);
      assert.equal(ownerRow?.botId, ids.botA, "所有者按 Bot 过滤可见");
      assert.equal(ownerRow?.botName, "AlphaBot");

      await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
      try {
        const granted = await listV3Sessions(db, memberActor(), { botId: ids.botA });
        assert.equal(granted.items.find((s) => s.id === ids.sessionA)?.botName, "AlphaBot", "授权后成员看到会话所属 Bot");
      } finally {
        await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
      }
      assert.equal((await listV3Sessions(db, memberActor(), { botId: ids.botA })).total, 0, "撤权后按该 Bot 过滤立即为空");
      assert.equal((await listV3Sessions(db, memberActor(), {})).items.find((s) => s.id === ids.sessionA)?.botId, null, "撤权后立即置空");
    } finally {
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("R4-2 任务入口拍板要求事项所属 Bot 的访问权：无授权统一 403 不入队，授权 / 所有者成功且响应拿到 botId / sessionId", async () => {
    const { task, runId } = await createOwnerDispatchedTask("QA R4 任务拍板响应脱敏");
    const itemBefore = await db.orcaBotItem.findUniqueOrThrow({ where: { botId_uid: { botId: ids.botA, uid: ids.itemA } } });
    await db.orcaBotItem.update({ where: { id: itemBefore.id }, data: { chatOrcaId: "home-bot-alpha" } });
    try {
      const input = { botId: ids.botA, itemUid: ids.itemA, version: itemBefore.version, picks: {}, note: "按任务角色拍板", via: { kind: "task" as const, taskId: task.id, runId } };
      const before = await db.orcaCommand.count();
      await expectPluginError(submitBotItemDecision(db, strangerActor(), input), 403, "forbidden");
      assert.equal(await db.orcaCommand.count(), before, "无 Bot 授权不得入队");

      await grantOrcaBot(db, ownerActor(), ids.botA, ids.strangerAdmin);
      try {
        await syncActorRole(db, strangerActor());
        const res = await submitBotItemDecision(db, strangerActor(), input);
        assert.ok(res.commandId, "被授权的项目管理者可经任务拍板");
        assert.equal(res.queued, true);
        assert.equal(res.botId, ids.botA);
        const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId } });
        assert.equal(cmd.sessionId, ids.sessionA, "指令仍投递到 Bot 原会话");
      } finally {
        await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.strangerAdmin);
      }

      await syncActorRole(db, ownerActor());
      const ownerRes = await submitBotItemDecision(db, ownerActor(), input);
      assert.equal(ownerRes.botId, ids.botA);
      assert.equal(ownerRes.sessionId, ids.sessionA);
    } finally {
      await db.orcaBotItem.update({ where: { id: itemBefore.id }, data: { chatOrcaId: itemBefore.chatOrcaId } });
    }
  });

  it("R4-3 任务改派且 Bot 从项目卸载后，任务详情的历史动态 / 评论对无权者仍零泄露私有 Bot 名称", async () => {
    const vuId = await botVirtualUserId();
    const owner = { ...ownerActor(), name: "owner" };
    const task = await createProjectTask(ownerActor(), "QA R4 改派卸载历史脱敏");
    await pms.updateTask(db, owner, task.id, { assigneeId: vuId });
    await pms.updateTask(db, owner, task.id, { assigneeId: ids.member });
    await db.auditLog.create({ data: { entityType: "task", entityId: task.id, action: "update", detail: "将任务指派给 AlphaBot", userId: ids.owner } });
    await db.auditLog.create({ data: { entityType: "task", entityId: task.id, action: "update", detail: "负责人由 AlphaBot 改为 member", userId: ids.owner } });
    await db.comment.create({ data: { targetType: "task", targetId: task.id, authorId: ids.owner, content: "之前交给 AlphaBot 做过一版" } });
    const mount = await db.projectOrcaBot.findFirstOrThrow({ where: { projectId: ids.project, botId: ids.botA } });
    await db.projectOrcaBot.delete({ where: { id: mount.id } });
    const viewer = (actor: OrcaActor) => ({ ...actor }) as unknown as CurrentUser;
    try {
      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const detail = await loadTaskDetail(viewer(actor), task.id);
        assert.ok(detail, `${label} 仍可查看任务`);
        assert.equal(detail.task.assigneeId, ids.member, "当前负责人是真人，原样返回");
        assert.equal(detail.task.activity.some((a) => a.detail === "将任务指派给 Orca Bot"), true, "历史指派动态保留、Bot 名称换成占位");
        assert.equal(detail.task.activity.some((a) => a.detail === "负责人由 Orca Bot 改为 member"), true);
        assert.equal(detail.task.comments.some((c) => c.content === "之前交给 AlphaBot 做过一版"), true, "真人评论正文原样保留（R6-3：不对自由文本做名称替换）");
        assertNoIdentityLeak({ ...detail, task: { ...detail.task, comments: [] } }, vuId, `${label} 改派 + 卸载后的任务详情`);
      }
      const ownerDetail = await loadTaskDetail(viewer(ownerActor()), task.id);
      assert.equal(ownerDetail?.task.activity.some((a) => a.detail === "将任务指派给 AlphaBot"), true, "所有者看到真实历史");

      await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
      try {
        const granted = await loadTaskDetail(viewer(memberActor()), task.id);
        assert.equal(granted?.task.activity.some((a) => a.detail === "将任务指派给 AlphaBot"), true, "授权后成员看到真实历史");
      } finally {
        await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
      }
      const revoked = await loadTaskDetail(viewer(memberActor()), task.id);
      assert.ok(revoked);
      assertNoIdentityLeak({ ...revoked, task: { ...revoked.task, comments: [] } }, vuId, "撤权后的任务详情");
    } finally {
      await db.projectOrcaBot.create({ data: { id: mount.id, projectId: mount.projectId, botId: mount.botId, isPrimary: mount.isPrimary, createdById: mount.createdById } });
    }
  });

  it("R4-4 派单表单：被选 Bot 撤权后选中态同步切到剩余 Bot，无候选时为空且提交禁用", async () => {
    await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
    let granted: Awaited<ReturnType<typeof getProjectOrcaDispatchOptions>>;
    try {
      granted = await getProjectOrcaDispatchOptions(db, memberActor(), ids.project);
    } finally {
      await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
    }
    const alpha = granted.bots.find((b) => b.id === ids.botA);
    assert.ok(alpha);
    const other = { ...alpha, id: "bot-other", name: "OtherBot", virtualUserId: "vu-other", isPrimary: false };
    const third = { ...other, id: "bot-third", name: "ThirdBot", virtualUserId: "vu-third", isPrimary: true };
    const two = { ...granted, bots: [alpha, other] };

    assert.equal(resolveDispatchBotId(two, ids.botA), ids.botA, "仍在候选里的选中 Bot 保留");
    assert.equal(resolveDispatchBotId(two, "bot-other"), "bot-other");
    const afterRevoke = removeRevokedBotFromDispatchOptions(two, ids.botA);
    assert.equal(resolveDispatchBotId(afterRevoke, ids.botA), "bot-other", "被选 Bot 撤权后受控状态同步切到剩余 Bot，与 <select> 显示一致");
    assert.equal(resolveDispatchBotId(removeRevokedBotFromDispatchOptions({ ...granted, bots: [alpha, other, third] }, ids.botA), ids.botA), "bot-third", "剩余候选优先主责 Bot");
    assert.equal(resolveDispatchBotId(removeRevokedBotFromDispatchOptions(granted, ids.botA), ids.botA), "", "无剩余候选时为空");
    assert.equal(resolveDispatchBotId(null, ids.botA), "");
    assert.equal(resolveDispatchBotId(two, ""), ids.botA, "未选择时落到主责 Bot");

    const formSrc = readFileSync(new URL("../../src/components/orca/cockpit/dispatch-form.tsx", import.meta.url), "utf8");
    assert.match(formSrc, /const dBotId = resolveDispatchBotId\(dispatchOptions, pickedBotId\)/, "<select> 值与提交 botId 同源");
    assert.match(formSrc, /<Select value=\{dBotId\}/);
    assert.match(formSrc, /assignedBotId: dBotId/);
    assert.match(formSrc, /const canSubmit = !!dBotId && !!config\.targetRepoId/);
    assert.match(formSrc, /if \(!canSubmit\) return;/);
    assert.match(formSrc, /disabled=\{!canSubmit\} onClick=\{submitDispatch\}/, "不可提交时按钮禁用，绝不出现启用按钮点击无请求");
    assert.match(formSrc, /\{!dBotId && <option value="">暂无可用 Bot<\/option>\}/, "无选中 Bot 时渲染受控空选项");
    assert.equal(formSrc.includes("keepSelectableBotId"), false);
  });

  // ── Round 5：单字 Bot 名 / 无关评论零误伤；主责 Bot 撤权后的闭环模式与空候选表单 ──

  /** 在所有者节点上再造一个私有 Bot（含虚拟用户），用完即删 */
  async function createOwnerBot(name: string, roleTag = "general") {
    const base = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.botA } });
    const key = `qa-r5-${Math.random().toString(36).slice(2, 10)}`;
    const bot = await db.orcaBot.create({
      data: { botKey: key, hostId: base.hostId, instanceId: base.instanceId, orcaBotId: key, name, agent: base.agent, roleTag, ownerUserId: ids.owner },
    });
    const vu = await ensureOrcaBotVirtualUser(db, bot);
    return { id: bot.id, name, virtualUserId: vu.userId, userName: vu.name };
  }
  async function removeBot(bot: { id: string; virtualUserId: string }) {
    await db.projectOrcaBot.deleteMany({ where: { botId: bot.id } });
    await db.orcaBotGrant.deleteMany({ where: { botId: bot.id } });
    await db.orcaBot.deleteMany({ where: { id: bot.id } });
    await db.auditLog.deleteMany({ where: { userId: bot.virtualUserId } });
    await db.user.deleteMany({ where: { id: bot.virtualUserId } });
  }

  it("R5-1 单字私有 Bot 名「岚」在共享会话标题与改派 + 卸载后的任务动态中零泄露；无关任务评论原样保留", async () => {
    const owner = { ...ownerActor(), name: "owner" };
    const viewer = (actor: OrcaActor) => ({ ...actor }) as unknown as CurrentUser;
    const lan = await createOwnerBot("岚");
    const dev = await createOwnerBot("开发");
    const env = await createOwnerBot("环境");
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    try {
      for (const b of [lan, dev, env]) await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: b.id, isPrimary: false, createdById: ids.owner } });

      // 改派 + 卸载：真实写路径产生「将任务指派给 Orca · 岚」动态
      const task = await createProjectTask(ownerActor(), "QA R5 单字名历史脱敏");
      await pms.updateTask(db, owner, task.id, { assigneeId: lan.virtualUserId });
      await pms.updateTask(db, owner, task.id, { assigneeId: ids.member });
      await db.projectOrcaBot.deleteMany({ where: { projectId: ids.project, botId: lan.id } });
      const rawActivity = await db.auditLog.findMany({ where: { entityType: "task", entityId: task.id } });
      assert.equal(rawActivity.some((a) => a.detail === `将任务指派给 ${lan.userName}`), true, "fixture：动态里存的是虚拟用户显示名");
      assert.equal(lan.userName.includes("岚"), true);

      // 留痕上线前的旧动态（没有结构化留痕）：按名称槽位整体相等兜底
      const legacyTask = await createProjectTask(ownerActor(), "QA R5 旧动态兜底");
      await db.auditLog.create({ data: { entityType: "task", entityId: legacyTask.id, action: "updated", detail: "将任务指派给 岚", userId: ids.owner } });
      await db.auditLog.create({ data: { entityType: "task", entityId: legacyTask.id, action: "updated", detail: `将任务指派给 ${lan.userName}`, userId: ids.owner } });

      // 无关任务：与任何 Bot 都没有关联，即使库里（且同项目挂载）有名为「开发」「环境」的私有 Bot
      const plainTask = await createProjectTask(ownerActor(), "QA R5 无关任务");
      await pms.updateTask(db, owner, plainTask.id, { assigneeId: ids.member });
      await db.comment.create({ data: { targetType: "task", targetId: plainTask.id, authorId: ids.member, content: "开发环境已经准备好" } });
      await db.comment.create({ data: { targetType: "task", targetId: plainTask.id, authorId: ids.member, content: "山岚很美，岚 也不错" } });

      // 共享会话挂到单字名 Bot 上，标题留空走兜底标题
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { botId: lan.id, title: "", worktreeName: "岚", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner },
      });

      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const detail = await loadTaskDetail(viewer(actor), task.id);
        assert.ok(detail, `${label} 仍可查看任务`);
        assert.equal(detail.task.activity.some((a) => a.detail === "将任务指派给 Orca Bot"), true, `${label} 历史指派保留为占位`);
        assert.equal(JSON.stringify(detail).includes("岚"), false, `${label} 改派 + 卸载后任务详情不得含单字 Bot 名`);
        assert.equal(JSON.stringify(detail).includes(lan.virtualUserId), false);

        const legacy = await loadTaskDetail(viewer(actor), legacyTask.id);
        assert.equal(JSON.stringify(legacy).includes("岚"), false, `${label} 旧动态同样零泄露`);
        assert.equal(legacy?.task.activity.filter((a) => a.detail === "将任务指派给 Orca Bot").length, 2);

        const plain = await loadTaskDetail(viewer(actor), plainTask.id);
        assert.deepEqual(plain?.task.comments.map((c) => c.content), ["开发环境已经准备好", "山岚很美，岚 也不错"], `${label} 无关任务评论 100% 原样保留`);

        const list = await listV3Sessions(db, actor, {});
        const row = list.items.find((s) => s.id === ids.sessionA);
        assert.ok(row, `${label} 列表仍含共享会话`);
        assert.equal(row.botId, null);
        assert.equal(row.botName, null);
        assert.equal(row.displayTitle.startsWith("Orca Bot · "), true, `${label} 兜底标题用通用占位`);
        assert.equal(JSON.stringify(row).includes("岚"), false, `${label} 共享会话条目不得含单字 Bot 名`);
        assert.equal(JSON.stringify(row).includes(lan.id), false);
      }

      const ownerDetail = await loadTaskDetail(viewer(ownerActor()), task.id);
      assert.equal(ownerDetail?.task.activity.some((a) => a.detail === `将任务指派给 ${lan.userName}`), true, "所有者看到真实历史");
      const ownerRow = (await listV3Sessions(db, ownerActor(), {})).items.find((s) => s.id === ids.sessionA);
      assert.equal(ownerRow?.botName, "岚");
      assert.equal(ownerRow?.displayTitle.startsWith("岚 · "), true);

      // 纯函数：单字名只在独立成词时替换，任意长度的整体槽位都替换
      const hidden = [{ botId: lan.id, name: "岚", virtualUserId: lan.virtualUserId, userName: lan.userName }];
      assert.equal(redactBotIdentityText("交给 岚 处理，山岚不变", hidden), "交给 Orca Bot 处理，山岚不变");
      assert.equal(redactBotIdentityText(`${lan.userName} 已提交方案`, hidden), "Orca Bot 已提交方案");
      assert.equal(redactTaskActivityDetail("将任务指派给 岚", hidden), "将任务指派给 Orca Bot");
      assert.equal(redactTaskActivityDetail("将任务指派给 山岚", hidden), "将任务指派给 山岚", "同字不同名的真人不受影响");
    } finally {
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { botId: sessionBefore.botId, title: sessionBefore.title, worktreeName: sessionBefore.worktreeName, sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
      for (const b of [lan, dev, env]) await removeBot(b);
    }
  });

  it("R5-2 主责 Bot 撤权后闭环模式降级为 WORKER_DIRECT 并以剩余 Bot 派单入队；最后一个候选撤权后表单仍渲染且禁用提交", async () => {
    const lead = await createOwnerBot("LeadBot", "coordinator");
    const bindingBefore = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: ids.binding } });
    const member = memberActor();
    try {
      await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: lead.id, isPrimary: false, createdById: ids.owner } });
      await db.projectOrcaBinding.update({ where: { id: ids.binding }, data: { leadBotId: lead.id, defaultWorkMode: "BOT_LED" } });
      await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
      await grantOrcaBot(db, ownerActor(), lead.id, ids.member);

      const before = await getProjectOrcaDispatchOptions(db, member, ids.project);
      assert.equal(before.leadBotId, lead.id);
      assert.equal(resolveDispatchWorkMode(before, "BOT_LED"), "BOT_LED", "主责 Bot 可用时 BOT_LED 成立");
      assert.equal(resolveDispatchBotId(before, lead.id), lead.id);

      // A 撤销主责 Bot 授权：内存候选与服务端重拉一致
      await revokeOrcaBotGrant(db, ownerActor(), lead.id, ids.member);
      const inMemory = removeRevokedBotFromDispatchOptions(before, lead.id);
      const refetched = await getProjectOrcaDispatchOptions(db, member, ids.project);
      for (const [label, opts] of [["内存候选", inMemory], ["服务端重拉", refetched]] as const) {
        assert.equal(resolveDispatchBotId(opts, lead.id), ids.botA, `${label}：选中态切到剩余授权 Bot`);
        assert.equal(resolveDispatchWorkMode(opts, "BOT_LED"), "WORKER_DIRECT", `${label}：旧 BOT_LED 自动降级`);
        assert.equal(resolveDispatchWorkMode(opts, "WORKER_DIRECT"), "WORKER_DIRECT");
      }

      // 表单按派生值提交：成功创建 run 并入队指令（不再 lead_bot_required）
      const bot = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.botA } });
      const task = await createProjectTask(ownerActor(), "QA R5 主责撤权后直驱派单", bot.virtualUserId!);
      await expectPluginError(
        dispatchTaskToOrca(db, member, { taskId: task.id, hostSetupId: ids.setupA, assignedBotId: ids.botA, executionMode: "PLAN_FIRST", startNow: true, workMode: "BOT_LED" }),
        400,
        "lead_bot_required",
      );
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0, "对照：带旧 BOT_LED 提交会被拒绝且无 run");
      const dispatched = await dispatchTaskToOrca(db, member, {
        taskId: task.id,
        hostSetupId: ids.setupA,
        assignedBotId: resolveDispatchBotId(refetched, lead.id),
        executionMode: "PLAN_FIRST",
        startNow: true,
        workMode: resolveDispatchWorkMode(refetched, "BOT_LED"),
      });
      assert.ok(dispatched.runId);
      assert.ok(dispatched.commandId, "指令已入队");
      const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: dispatched.runId } });
      assert.equal(run.workMode, "WORKER_DIRECT");
      assert.equal(run.assignedBotId, ids.botA);
      assert.equal(await db.orcaCommand.count({ where: { id: dispatched.commandId! } }), 1);
      await db.orcaCommand.deleteMany({ where: { taskId: task.id } });

      // 撤销最后一个候选：表单保持渲染、选中为空、不可提交
      await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
      const empty = removeRevokedBotFromDispatchOptions(refetched, ids.botA);
      assert.deepEqual(empty?.bots, []);
      assert.deepEqual((await getProjectOrcaDispatchOptions(db, member, ids.project)).bots, []);
      assert.equal(resolveDispatchBotId(empty, ids.botA), "");
      assert.equal(shouldRenderDispatchForm(empty, true), true, "出现过候选后被撤权清空：表单保持挂载");
      assert.equal(shouldRenderDispatchForm(empty, false), false, "从未有过候选：不渲染派单入口");
      assert.equal(shouldRenderDispatchForm(refetched, false), true);
      assert.equal(shouldRenderDispatchForm({ ...refetched, canDispatch: false }, true), false);
      assert.equal(shouldRenderDispatchForm(null, true), false);
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: { in: [ids.botA, lead.id] }, granteeUserId: ids.member } });
      await db.projectOrcaBinding.update({ where: { id: ids.binding }, data: { leadBotId: bindingBefore.leadBotId, defaultWorkMode: bindingBefore.defaultWorkMode } });
      await removeBot(lead);
    }

    const formSrc = readFileSync(new URL("../../src/components/orca/cockpit/dispatch-form.tsx", import.meta.url), "utf8");
    assert.match(formSrc, /const config = \{ \.\.\.draftConfig, workMode: resolveDispatchWorkMode\(dispatchOptions, draftConfig\.workMode\) \}/, "提交与界面共用派生后的闭环模式");
    assert.match(formSrc, /workMode: config\.workMode/);
    assert.equal(/bots\.length\) return null/.test(formSrc), false, "候选为空时表单不再整块返回 null");
    assert.match(formSrc, /<Select value=\{dBotId\} disabled=\{!dispatchOptions\.bots\.length\}/);
    const cockpitSrc = readFileSync(new URL("../../src/components/orca/task-orca-cockpit.tsx", import.meta.url), "utf8");
    assert.match(cockpitSrc, /const hasDispatchForm = shouldRenderDispatchForm\(dispatchOptions, hadDispatchBots\)/);
    assert.match(cockpitSrc, /if \(hasDispatchBots && !hadDispatchBots\) setHadDispatchBots\(true\)/);
    const barSrc = readFileSync(new URL("../../src/components/orca/task-orca-assign-bar.tsx", import.meta.url), "utf8");
    assert.match(barSrc, /const value = \{ \.\.\.draftValue, workMode: resolveDispatchWorkMode\(options, draftValue\.workMode\) \}/);
    for (const file of ["pms/task-dialog.tsx", "pms/task-center.tsx", "im/quick-task-dialog.tsx"]) {
      const src = readFileSync(new URL(`../../src/components/${file}`, import.meta.url), "utf8");
      assert.match(src, /workMode: resolveDispatchWorkMode\(orca(Dispatch)?Options, orcaConfig\.workMode\)/, `${file} 提交前同样降级闭环模式`);
    }
  });

  it("R6-1 共享会话详情、项目页共享会话列表与 V3 列表对无权 S/B 零泄露单字 Bot 名（含「岚 · Agent」「Orca · 岚」「岚研发会话」）", async () => {
    const lan = await createOwnerBot("岚");
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    try {
      await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: lan.id, isPrimary: false, createdById: ids.owner } });
      for (const [title, expected] of [
        ["岚研发会话", "Orca Bot 研发会话"],
        ["岚 · Agent", "Orca Bot · Agent"],
        ["Orca · 岚", "Orca Bot"],
      ] as const) {
        await db.orcaSession.update({
          where: { id: ids.sessionA },
          data: { botId: lan.id, title, worktreeName: "岚 · Agent", lastAsked: "请岚看一下", lastSaid: "Orca · 岚 已完成", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner },
        });
        for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
          const detail = await getSessionDetail(db, actor, ids.sessionA);
          assert.equal(detail.botId, null);
          assert.equal(detail.botName, null);
          assert.equal(detail.title, expected, `${label} 详情标题「${title}」`);
          assert.equal((detail.breadcrumb ?? []).some((c) => c.type === "bot"), false, `${label} 面包屑不带 Bot 节点`);
          assert.deepEqual(detail.items, []);
          const summary = await getProjectOrcaSummary(db, actor, ids.project);
          const shared = summary.sharedSessions.find((x) => x.id === ids.sessionA);
          assert.ok(shared, `${label} 项目页仍列出共享会话`);
          assert.equal(shared.title, expected);
          const v3 = (await listV3Sessions(db, actor, {})).items.find((x) => x.id === ids.sessionA);
          assert.ok(v3);
          assert.equal(v3.title, expected);
          const legacy = (await listSessions(db, actor, {})).items.find((x) => x.id === ids.sessionA);
          for (const [surface, dto] of [["详情", detail], ["项目页", shared], ["V3 列表", v3], ["会话列表", legacy]] as const) {
            if (!dto) continue;
            const json = JSON.stringify(dto);
            assert.equal(json.includes("岚"), false, `${label} ${surface}「${title}」不得含单字 Bot 名`);
            assert.equal(json.includes(lan.id), false);
            assert.equal(json.includes(lan.virtualUserId), false);
          }
        }
      }
      const ownerDetail = await getSessionDetail(db, ownerActor(), ids.sessionA);
      assert.equal(ownerDetail.botName, "岚");
      assert.equal(ownerDetail.title, "Orca · 岚", "所有者看到原文");
    } finally {
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: {
          botId: sessionBefore.botId, title: sessionBefore.title, worktreeName: sessionBefore.worktreeName, lastAsked: sessionBefore.lastAsked, lastSaid: sessionBefore.lastSaid,
          sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById,
        },
      });
      await removeBot(lan);
    }
    // strict 纯函数：紧贴中文也替换并补空格；单个 ASCII 字符仍只按独立成词处理
    const h = [{ botId: "b-x", name: "岚", virtualUserId: null }];
    assert.equal(redactBotIdentityText("岚研发会话", h, { strict: true }), "Orca Bot 研发会话");
    assert.equal(redactBotIdentityText("交给岚处理", h, { strict: true }), "交给 Orca Bot 处理");
    assert.equal(redactBotIdentityText("Orca · 岚 · Agent", h, { strict: true }), "Orca Bot · Agent");
    assert.equal(redactBotIdentityText("state ACTIVE / A 组", [{ botId: "b-y", name: "A", virtualUserId: null }], { strict: true }), "state ACTIVE / Orca Bot 组");
  });

  it("R6-2 旧格式「将任务指派给 岚」5 秒后同一人改派给真人、Bot 事后更名：S/B 看不到旧名与新名", async () => {
    const owner = { ...ownerActor(), name: "owner" };
    const viewer = (actor: OrcaActor) => ({ ...actor }) as unknown as CurrentUser;
    const lan = await createOwnerBot("岚");
    try {
      await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: lan.id, isPrimary: false, createdById: ids.owner } });
      // 旧数据：负责人是 Bot，但只有旧格式动态（没有结构化留痕）
      const task = await createProjectTask(ownerActor(), "QA R6 快速改派 + 更名");
      await db.task.update({ where: { id: task.id }, data: { assigneeId: lan.virtualUserId } });
      const t0 = new Date(Date.now() - 60_000);
      await db.auditLog.create({ data: { entityType: "task", entityId: task.id, action: "updated", detail: "将任务指派给 岚", userId: ids.owner, createdAt: t0 } });
      await db.auditLog.create({ data: { entityType: "task", entityId: task.id, action: "updated", detail: `将任务指派给 ${lan.userName}`, userId: ids.owner, createdAt: t0 } });
      // 同一人随即改派给真人（真实写路径）；把留痕时间拨到旧动态 5 秒后
      await pms.updateTask(db, owner, task.id, { assigneeId: ids.member });
      const log = await db.auditLog.findFirstOrThrow({ where: { entityType: TASK_ASSIGNEE_AUDIT, entityId: task.id } });
      assert.deepEqual(JSON.parse(log.detail!), { from: lan.virtualUserId, to: ids.member, fromName: lan.userName, toName: (await db.user.findUniqueOrThrow({ where: { id: ids.member } })).name });
      await db.auditLog.updateMany({ where: { entityId: task.id, createdAt: { gt: t0 } }, data: { createdAt: new Date(t0.getTime() + 5_000) } });
      await db.projectOrcaBot.deleteMany({ where: { projectId: ids.project, botId: lan.id } });

      // 新格式任务：真实指派给 Bot 再改派
      const task2 = await createProjectTask(ownerActor(), "QA R6 新格式 + 更名");
      await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: lan.id, isPrimary: false, createdById: ids.owner } });
      await pms.updateTask(db, owner, task2.id, { assigneeId: lan.virtualUserId });
      await pms.updateTask(db, owner, task2.id, { assigneeId: ids.member });
      await db.projectOrcaBot.deleteMany({ where: { projectId: ids.project, botId: lan.id } });

      const check = async (stage: string, banned: string[]) => {
        for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
          for (const [id, n] of [[task.id, 2], [task2.id, 1]] as const) {
            const detail = await loadTaskDetail(viewer(actor), id);
            assert.ok(detail);
            const json = JSON.stringify(detail);
            for (const word of banned) assert.equal(json.includes(word), false, `${stage} ${label} 任务详情不得含「${word}」`);
            assert.equal(detail.task.activity.filter((a) => a.detail === "将任务指派给 Orca Bot").length, n, `${stage} ${label} 历史 Bot 指派逐条替换`);
            assert.equal(detail.task.activity.some((a) => a.detail?.startsWith("将任务指派给 ") && a.detail !== "将任务指派给 Orca Bot"), true, `${stage} ${label} 改派给真人的动态保留`);
          }
        }
      };
      await check("更名前", ["岚"]);

      // Bot 事后更名（虚拟用户显示名随之变化）
      await db.orcaBot.update({ where: { id: lan.id }, data: { name: "霁" } });
      await db.user.update({ where: { id: lan.virtualUserId }, data: { name: "Orca · 霁" } });
      await check("更名后", ["岚", "霁"]);
    } finally {
      await removeBot(lan);
    }
  });

  it("R6-3 任务曾由私有 Bot「开发」负责：真人评论「开发环境已经准备好」对 S/B 原样保留，指派动态仍脱敏", async () => {
    const owner = { ...ownerActor(), name: "owner" };
    const viewer = (actor: OrcaActor) => ({ ...actor }) as unknown as CurrentUser;
    const dev = await createOwnerBot("开发");
    try {
      await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: dev.id, isPrimary: false, createdById: ids.owner } });
      const task = await createProjectTask(ownerActor(), "QA R6 开发环境搭建");
      await pms.updateTask(db, owner, task.id, { assigneeId: dev.virtualUserId });
      await pms.updateTask(db, owner, task.id, { title: "QA R6 开发环境搭建 v2" });
      await db.comment.create({ data: { targetType: "task", targetId: task.id, authorId: ids.member, content: "开发环境已经准备好" } });
      await db.comment.create({ data: { targetType: "task", targetId: task.id, authorId: dev.virtualUserId, content: "开发 已提交方案" } });
      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const detail = await loadTaskDetail(viewer(actor), task.id);
        assert.ok(detail);
        assert.equal(detail.task.assigneeId, HIDDEN_ORCA_ASSIGNEE_ID);
        assert.equal(detail.task.title, "QA R6 开发环境搭建 v2", `${label} 任务标题不被改写`);
        assert.equal(detail.task.comments[0].content, "开发环境已经准备好", `${label} 真人评论 100% 原样保留`);
        assert.equal(detail.task.comments[1].authorId, HIDDEN_ORCA_ASSIGNEE_ID, `${label} Bot 评论作者脱敏`);
        assert.equal(detail.task.comments[1].author?.name, HIDDEN_ORCA_BOT_NAME);
        assert.equal(detail.task.comments[1].content, "Orca Bot 已提交方案");
        assert.equal(detail.task.activity.some((a) => a.detail === "将任务指派给 Orca Bot"), true);
        assert.equal(detail.task.activity.some((a) => a.detail === "将标题改为「QA R6 开发环境搭建 v2」"), true, `${label} 非指派动态不被改写`);
        assert.equal(detail.task.activity.some((a) => a.detail?.includes(dev.userName)), false);
        assert.equal(JSON.stringify(detail).includes(dev.virtualUserId), false);
      }
      const src = readFileSync(new URL("../../src/app/(app)/pms/tasks/load-task-detail.ts", import.meta.url), "utf8");
      assert.equal(/redactBotIdentityText\(c\.content, hiddenList\)/.test(src), false, "评论正文不再按任务关联 Bot 名做子串替换");
    } finally {
      await db.comment.deleteMany({ where: { authorId: dev.virtualUserId } });
      await removeBot(dev);
    }
  });

  it("R6-4 设置审计页：无权超管 S 加载旧 task 审计行与 orca_* 行零泄露私有 Bot 名（含更名前旧名）", async () => {
    const owner = { ...ownerActor(), name: "owner" };
    const lan = await createOwnerBot("岚");
    const created: string[] = [];
    const row = async (entityType: string, entityId: string, detail: string) => {
      const r = await db.auditLog.create({ data: { entityType, entityId, action: "updated", detail, userId: ids.owner } });
      created.push(r.id);
      return r;
    };
    try {
      await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: lan.id, isPrimary: false, createdById: ids.owner } });
      const task = await createProjectTask(ownerActor(), "QA R6 审计页脱敏");
      const memberName = (await db.user.findUniqueOrThrow({ where: { id: ids.member } })).name;
      const rows = [
        await row("task", task.id, "将任务指派给 Orca · 岚"),
        await row("task", task.id, "将任务指派给 岚"),
        await row("task", task.id, `将任务指派给 ${memberName}`),
        await row("task", task.id, "将标题改为「山岚开发环境」"),
        await row("orca_task_run", task.id, "将任务 X-1 派单给 Orca Bot「岚」（仓库 demo @ main，模式 PLAN_FIRST）"),
        await row("orca_project_bot", ids.project, "更新项目「P」（P1）专职 Bot 团队：岚(主责)、AlphaBot"),
        await row("orca_bot", lan.id, "授权 u1 使用 Bot「旧名岚」"),
        await row("orca_binding", ids.project, "将仓库「岚的仓库」绑定至项目「P」"),
      ];
      // 真实写路径产生的新审计行
      await pms.updateTask(db, owner, task.id, { assigneeId: lan.virtualUserId });
      const fresh = await db.auditLog.findMany({ where: { entityType: "task", entityId: task.id, detail: `将任务指派给 ${lan.userName}`, id: { notIn: rows.map((r) => r.id) } } });
      assert.equal(fresh.length, 1);
      const all = [...rows, ...fresh];

      const forStranger = await redactAuditDetailsForViewer(db, strangerActor(), all);
      assert.deepEqual(
        forStranger.map((r) => r.detail),
        [
          "将任务指派给 Orca Bot",
          "将任务指派给 Orca Bot",
          `将任务指派给 ${memberName}`,
          "将标题改为「山岚开发环境」",
          "将任务 X-1 派单给 Orca Bot「Orca Bot」（仓库 demo @ main，模式 PLAN_FIRST）",
          "更新项目「P」（P1）专职 Bot 团队：Orca Bot(主责)、Orca Bot",
          "授权 u1 使用 Bot「Orca Bot」",
          "将仓库「岚的仓库」绑定至项目「P」",
          "将任务指派给 Orca Bot",
        ],
        "S：Bot 名槽位全部为占位，其它文案原样",
      );
      const forOwner = await redactAuditDetailsForViewer(db, ownerActor(), all);
      assert.equal(forOwner[0].detail, "将任务指派给 Orca · 岚", "所有者看到真实指派");
      assert.equal(forOwner[4].detail, all[4].detail);
      assert.equal(forOwner[5].detail, all[5].detail);
      assert.equal(forOwner[6].detail, "授权 u1 使用 Bot「Orca Bot」", "对不上有权 Bot 当前名称的槽位默认拒绝");

      // 更名后：旧 task 行里的「Orca · 岚」对 S 仍是占位
      await db.orcaBot.update({ where: { id: lan.id }, data: { name: "霁" } });
      await db.user.update({ where: { id: lan.virtualUserId }, data: { name: "Orca · 霁" } });
      const renamed = await redactAuditDetailsForViewer(db, strangerActor(), all);
      assert.equal(renamed.filter((r) => r.entityType === "task").some((r) => r.detail?.includes("岚") && !r.detail.includes("山岚")), false);
      assert.equal(renamed[0].detail, "将任务指派给 Orca Bot");
      assert.equal(renamed[8].detail, "将任务指派给 Orca Bot");

      const pageSrc = readFileSync(new URL("../../src/app/(app)/settings/audit/page.tsx", import.meta.url), "utf8");
      const auditViewSrc = readFileSync(new URL("../../src/lib/audit-view.ts", import.meta.url), "utf8");
      assert.match(pageSrc, /loadAuditListForViewer\(db, viewer,/, "审计页经查看者感知服务取数");
      assert.match(auditViewSrc, /redactAuditDetailsForViewer\(client, viewer, rawRows\)/, "审计列表渲染前按查看者脱敏");
      assert.match(auditViewSrc, /const rows = redacted\.map/);
      assert.equal(/\{rawRows\.map/.test(pageSrc), false, "页面只渲染脱敏后的行");
      assert.match(pageSrc, /\{rows\.map\(\(r\) => \(/);
    } finally {
      await db.auditLog.deleteMany({ where: { id: { in: created } } });
      await removeBot(lan);
    }
  });

  it("R7-1/R7-2 全局搜索：超管 S 搜不到他人私有会话 / Bot 链接，共享会话标题脱敏且私有 Bot 名不构成命中；真实共享操作的审计行对 S 零泄露", async () => {
    const lan = await createOwnerBot("岚");
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    const since = new Date();
    const find = async (actor: OrcaActor, q: string) => (await searchOrcaForUser(db, actor, q, 5)).filter((h) => h.id === ids.sessionA);
    const noLeak = (hits: unknown, label: string) => {
      const json = JSON.stringify(hits);
      assert.equal(json.includes("岚"), false, `${label} 搜索结果不得含私有 Bot 名`);
      assert.equal(json.includes(lan.id), false, `${label} 搜索结果不得含私有 Bot 链接`);
    };
    try {
      // 私有（未共享）会话：只有所有者搜得到
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { botId: lan.id, title: "岚研发会话", lastAsked: "请岚排查登录问题", lastSaid: "Orca · 岚 已定位", sharedProjectId: null, sharedAt: null, sharedById: null },
      });
      for (const q of ["研发会话", "岚", "登录问题"]) {
        const all = await searchOrcaForUser(db, strangerActor(), q, 5);
        assert.deepEqual(all, [], `超管 S 搜「${q}」不返回他人任何 Orca 私有资产`);
        assert.deepEqual(await find(memberActor(), q), []);
      }
      const ownerPrivate = await find(ownerActor(), "岚");
      assert.equal(ownerPrivate.length, 1);
      assert.equal(ownerPrivate[0].title, "岚研发会话");
      assert.equal(ownerPrivate[0].href.includes(lan.id), true, "所有者仍直达自己的 Bot 会话");
      assert.equal((await searchOrcaForUser(db, strangerActor(), "repo", 20)).some((h) => h.type === "orca_repo"), false, "超管 S 搜不到他人仓库");

      // 真实共享操作
      await setSessionSharedProject(db, ownerActor(), ids.sessionA, ids.project);
      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const hits = await find(actor, "研发会话");
        assert.equal(hits.length, 1, `${label} 仍能搜到共享会话`);
        assert.equal(hits[0].title, "Orca Bot 研发会话");
        assert.equal(hits[0].href, `/pms/projects/${ids.project}?view=orca&session=${ids.sessionA}`);
        noLeak(hits, label);
        assert.equal((await find(actor, "登录问题")).length, 1, `${label} 按摘要里的普通词仍命中`);
        noLeak(await find(actor, "登录问题"), label);
        for (const q of ["岚", "岚研发", "Orca · 岚", "请岚"]) assert.deepEqual(await find(actor, q), [], `${label} 拿私有 Bot 名「${q}」搜不到共享会话`);
        noLeak(await searchOrcaForUser(db, actor, "岚", 20), label);
      }
      // 授权后可见原文并可按 Bot 名命中；撤权即失
      await grantOrcaBot(db, ownerActor(), lan.id, ids.member);
      const granted = await find(memberActor(), "岚");
      assert.equal(granted.length, 1);
      assert.equal(granted[0].title, "岚研发会话");
      await revokeOrcaBotGrant(db, ownerActor(), lan.id, ids.member);
      assert.deepEqual(await find(memberActor(), "岚"), []);

      // R7-2：共享 / 取消共享真实写出的审计行
      await setSessionSharedProject(db, ownerActor(), ids.sessionA, null);
      const logs = await db.auditLog.findMany({ where: { entityType: "orca_session", entityId: ids.sessionA, action: { in: ["share_session", "unshare_session"] }, createdAt: { gte: since } }, orderBy: { createdAt: "asc" } });
      assert.equal(logs.length, 2);
      assert.equal(logs.every((l) => l.detail?.includes("会话「岚研发会话」")), true, "库内审计保留原文");
      const extra = [
        { entityType: "orca_session", entityId: ids.sessionA, detail: "在 Orca 会话「Orca · 岚」发送跨端续聊指令" },
        { entityType: "orca_session", entityId: ids.sessionA, detail: "将会话「岚 · Agent」沉淀为云文档「岚 · Agent」（docId: d1）" },
      ];
      const forStranger = await redactAuditDetailsForViewer(db, strangerActor(), [...logs, ...extra]);
      assert.equal(forStranger.some((r) => r.detail?.includes("岚")), false, "S 审计页零泄露单字 Bot 名");
      assert.equal(forStranger[0].detail?.startsWith("将会话「Orca 会话」共享至项目「"), true);
      assert.equal(forStranger[1].detail, "取消会话「Orca 会话」的项目共享，恢复为仅管理员私有");
      assert.equal(forStranger[2].detail, "在 Orca 会话「Orca 会话」发送跨端续聊指令");
      assert.equal(forStranger[3].detail, "将会话「Orca 会话」沉淀为云文档「Orca 会话」（docId: d1）");
      const forOwner = await redactAuditDetailsForViewer(db, ownerActor(), logs);
      assert.deepEqual(forOwner.map((r) => r.detail), logs.map((l) => l.detail), "所有者看到原文");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: lan.id } });
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: {
          botId: sessionBefore.botId, title: sessionBefore.title, lastAsked: sessionBefore.lastAsked, lastSaid: sessionBefore.lastSaid,
          sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById,
        },
      });
      await removeBot(lan);
    }
  });

  it("R7-3 升级前只存 { from, to } 的指派留痕：改派给真人且 Bot 事后更名后，S/B 的任务详情与审计页看不到旧名", async () => {
    const viewer = (actor: OrcaActor) => ({ ...actor }) as unknown as CurrentUser;
    const lan = await createOwnerBot("岚");
    try {
      const memberName = (await db.user.findUniqueOrThrow({ where: { id: ids.member } })).name;
      const task = await createProjectTask(ownerActor(), "QA R7 旧留痕 + 更名");
      const other = await createProjectTask(ownerActor(), "QA R7 无留痕对照");
      const t0 = new Date(Date.now() - 60_000);
      const at = (ms: number) => new Date(t0.getTime() + ms);
      // 升级前的数据：动态里是当时的名字，留痕只有用户 id
      await db.auditLog.create({ data: { entityType: "task", entityId: task.id, action: "updated", detail: "将任务指派给 岚", userId: ids.owner, createdAt: at(0) } });
      await db.auditLog.create({ data: { entityType: TASK_ASSIGNEE_AUDIT, entityId: task.id, action: "updated", detail: JSON.stringify({ from: null, to: lan.virtualUserId }), userId: ids.owner, createdAt: at(0) } });
      await db.auditLog.create({ data: { entityType: "task", entityId: task.id, action: "updated", detail: `将任务指派给 ${memberName}`, userId: ids.owner, createdAt: at(5_000) } });
      await db.auditLog.create({ data: { entityType: TASK_ASSIGNEE_AUDIT, entityId: task.id, action: "updated", detail: JSON.stringify({ from: lan.virtualUserId, to: ids.member }), userId: ids.owner, createdAt: at(5_000) } });
      await db.auditLog.create({ data: { entityType: "task", entityId: task.id, action: "updated", detail: "将标题改为「岚的旧标题」", userId: ids.owner, createdAt: at(6_000) } });
      await db.task.update({ where: { id: task.id }, data: { assigneeId: ids.member } });
      await db.auditLog.create({ data: { entityType: "task", entityId: other.id, action: "updated", detail: "将任务指派给 已离职同事", userId: ids.owner, createdAt: at(0) } });
      // Bot 事后更名：旧名「岚」在库里已无处可查
      await db.orcaBot.update({ where: { id: lan.id }, data: { name: "霁" } });
      await db.user.update({ where: { id: lan.virtualUserId }, data: { name: "Orca · 霁" } });

      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const detail = await loadTaskDetail(viewer(actor), task.id);
        assert.ok(detail);
        const details = detail.task.activity.map((a) => a.detail);
        assert.equal(details.includes("将任务指派给 岚"), false, `${label} 旧名不可见`);
        assert.equal(details.includes("将任务指派给 Orca Bot"), true, `${label} 旧名槽位换成占位`);
        assert.equal(details.includes(`将任务指派给 ${memberName}`), true, `${label} 改派给真人的动态保留`);
        assert.equal(details.includes("将标题改为「岚的旧标题」"), true, `${label} 非指派动态原样`);
        assert.equal(JSON.stringify(detail.task.activity.filter((a) => a.detail?.startsWith("将任务指派给"))).includes("岚"), false);
        assert.equal(JSON.stringify(detail).includes("霁"), false, `${label} 新名同样不可见`);
        const control = await loadTaskDetail(viewer(actor), other.id);
        assert.ok(control);
        assert.equal(control.task.activity.some((a) => a.detail === "将任务指派给 已离职同事"), true, `${label} 没有这类留痕的任务不受影响`);
      }
      const rows = await db.auditLog.findMany({ where: { entityType: "task", entityId: { in: [task.id, other.id] }, detail: { startsWith: "将任务指派给" } }, orderBy: [{ createdAt: "asc" }, { entityId: "asc" }] });
      const forStranger = await redactAuditDetailsForViewer(db, strangerActor(), rows);
      assert.equal(forStranger.some((r) => r.detail?.includes("岚")), false, "审计页同样不显示旧名");
      assert.equal(forStranger.some((r) => r.detail === `将任务指派给 ${memberName}`), true);
      assert.equal(forStranger.some((r) => r.detail === "将任务指派给 已离职同事"), true, "审计页按任务区分，其他任务的槽位不受影响");
      const ownerDetail = await loadTaskDetail(viewer(ownerActor()), task.id);
      assert.equal(ownerDetail?.task.activity.some((a) => a.detail === "将任务指派给 岚"), true, "所有者看到原文");
    } finally {
      await removeBot(lan);
    }
  });

  it("R8-1 名称脱敏不分大小写：私有 Bot「AsterSecret」的共享标题「ASTERSECRET 研发会话」对 S/B 脱敏，按任意大小写的 Bot 名搜索 0 命中", async () => {
    const bot = await createOwnerBot("AsterSecret");
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    const find = async (actor: OrcaActor, q: string) => (await searchOrcaForUser(db, actor, q, 5)).filter((h) => h.id === ids.sessionA);
    try {
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { botId: bot.id, title: "ASTERSECRET 研发会话", lastAsked: "请 astersecret 看一下", lastSaid: "orca · AsterSECRET 已完成", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner },
      });
      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const detail = await getSessionDetail(db, actor, ids.sessionA);
        const summary = (await getProjectOrcaSummary(db, actor, ids.project)).sharedSessions.find((x) => x.id === ids.sessionA);
        const v3 = (await listV3Sessions(db, actor, {})).items.find((x) => x.id === ids.sessionA);
        const hits = await find(actor, "研发会话");
        assert.equal(hits.length, 1, `${label} 按普通词仍能搜到`);
        for (const [surface, dto] of [["详情", detail], ["项目页", summary], ["V3 列表", v3], ["全局搜索", hits[0]]] as const) {
          assert.ok(dto, `${label} ${surface}`);
          assert.equal(dto.title, "Orca Bot 研发会话", `${label} ${surface} 标题脱敏`);
          assert.equal(/astersecret/i.test(JSON.stringify(dto)), false, `${label} ${surface} 不含任何大小写形态的 Bot 名`);
        }
        for (const q of ["AsterSecret", "astersecret", "ASTERSECRET", "Aster"]) assert.deepEqual(await find(actor, q), [], `${label} 搜「${q}」0 命中`);
      }
      assert.equal((await find(ownerActor(), "astersecret"))[0]?.title, "ASTERSECRET 研发会话", "所有者看到原文");
    } finally {
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: {
          botId: sessionBefore.botId, title: sessionBefore.title, lastAsked: sessionBefore.lastAsked, lastSaid: sessionBefore.lastSaid,
          sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById,
        },
      });
      await removeBot(bot);
    }
    // 槽位与正文的纯函数同样不分大小写
    const h = [{ botId: "b-x", name: "AsterSecret", virtualUserId: null }];
    assert.equal(redactBotIdentityText("交给 ASTERSECRET 处理，astersecret 已回复", h), "交给 Orca Bot 处理，Orca Bot 已回复");
    assert.equal(redactTaskActivityDetail("将任务指派给 ORCA · astersecret", h), "将任务指派给 Orca Bot");
    assert.equal(redactTaskActivityDetail("将任务指派给 ASTERSECRET", h), "将任务指派给 Orca Bot");
  });

  it("R8-2 共享「岚迭代规划」后 Bot 更名为「霁」：S 的审计行不露旧名，审计关键字按脱敏后的详情筛选（搜「岚」0 条）", async () => {
    const lan = await createOwnerBot("岚");
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    const since = new Date();
    const created: string[] = [];
    try {
      await db.orcaSession.update({ where: { id: ids.sessionA }, data: { botId: lan.id, title: "岚迭代规划", sharedProjectId: null, sharedAt: null, sharedById: null } });
      await setSessionSharedProject(db, ownerActor(), ids.sessionA, ids.project);
      // Bot 事后更名（Bridge 同步后 Bot 与虚拟用户都换了名字）
      await db.orcaBot.update({ where: { id: lan.id }, data: { name: "霁" } });
      await db.user.update({ where: { id: lan.virtualUserId }, data: { name: "Orca · 霁" } });
      const gone = await db.auditLog.create({ data: { entityType: "orca_session", entityId: "qa-r8-deleted-session", action: "share_session", detail: "将会话「岚的旧会话」共享至项目「P」（P1）", userId: ids.owner } });
      created.push(gone.id);

      const where = { entityType: "orca_session", entityId: { in: [ids.sessionA, "qa-r8-deleted-session"] }, createdAt: { gte: since } };
      const logs = await db.auditLog.findMany({ where, orderBy: { createdAt: "asc" } });
      assert.equal(logs.length, 2);
      assert.equal(logs[0].detail?.includes("会话「岚迭代规划」"), true, "库内审计保留原文");
      const forStranger = await redactAuditDetailsForViewer(db, strangerActor(), logs);
      assert.equal(forStranger.some((r) => r.detail?.includes("岚") || r.detail?.includes("霁")), false, "S 审计页不露旧名与新名");
      assert.equal(forStranger[0].detail?.startsWith("将会话「Orca 会话」共享至项目「"), true);
      assert.equal(forStranger[1].detail, "将会话「Orca 会话」共享至项目「P」（P1）", "会话已删除同样只显示占位");
      assert.deepEqual((await redactAuditDetailsForViewer(db, ownerActor(), logs))[0].detail, logs[0].detail, "所有者看到原文");

      // 关键字筛选：先脱敏再匹配
      const page = { skip: 0, take: 30 };
      for (const q of ["岚", "迭代规划", "岚迭代规划", "霁"]) {
        assert.deepEqual(await searchAuditForViewer(db, strangerActor(), where, q, page), { total: 0, ids: [] }, `S 搜「${q}」0 条`);
      }
      const byPlaceholder = await searchAuditForViewer(db, strangerActor(), where, "Orca 会话", page);
      assert.equal(byPlaceholder.total, 2, "按脱敏后的展示文字可以筛到");
      assert.equal((await searchAuditForViewer(db, strangerActor(), where, "共享至项目", page)).total, 2, "普通关键字不受影响");
      assert.equal((await searchAuditForViewer(db, strangerActor(), where, "共享至项目", { skip: 1, take: 1 })).ids.length, 1, "分页基于脱敏后的命中");
      const ownerHit = await searchAuditForViewer(db, ownerActor(), where, "岚迭代规划", page);
      assert.deepEqual(ownerHit, { total: 1, ids: [logs[0].id] }, "所有者按原文命中自己的会话");

      const pageSrc = readFileSync(new URL("../../src/app/(app)/settings/audit/page.tsx", import.meta.url), "utf8");
      const auditViewSrc = readFileSync(new URL("../../src/lib/audit-view.ts", import.meta.url), "utf8");
      assert.match(pageSrc, /loadAuditListForViewer\(db, viewer,/, "审计页经查看者感知服务取数");
      assert.match(auditViewSrc, /searchAuditForViewer\(client, viewer, where, q,/, "审计关键字走脱敏后筛选");
      assert.equal(/detail: \{ contains: q \}/.test(auditViewSrc), false, "列表服务不按库内原文直接返回命中");
      assert.match(auditViewSrc, /hit \? hit\.total : client\.auditLog\.count/, "计数基于脱敏后的命中");
    } finally {
      await db.auditLog.deleteMany({ where: { id: { in: created } } });
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { botId: sessionBefore.botId, title: sessionBefore.title, sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
      await removeBot(lan);
    }
  });

  it("R8-3 只存 { from, to } 的指派留痕 + 库里另有同名真人「岚」：改派、Bot 更名后任务详情与审计行对 S/B 仍不显示旧 Bot 指派", async () => {
    const viewer = (actor: OrcaActor) => ({ ...actor }) as unknown as CurrentUser;
    const lan = await createOwnerBot("岚");
    const memberRow = await db.user.findUniqueOrThrow({ where: { id: ids.member } });
    const human = await db.user.create({ data: { email: `qa-r8-lan-${Date.now()}@oa.test`, name: "岚", passwordHash: "x", roleId: memberRow.roleId } });
    try {
      const t0 = new Date(Date.now() - 60_000);
      const at = (ms: number) => new Date(t0.getTime() + ms);
      const log = (entityType: string, entityId: string, detail: string, ms: number) =>
        db.auditLog.create({ data: { entityType, entityId, action: "updated", detail, userId: ids.owner, createdAt: at(ms) } });
      // 任务一：Bot「岚」→ 改派给 member；同名真人与本任务无关
      const task = await createProjectTask(ownerActor(), "QA R8 同名无关真人");
      await log("task", task.id, "将任务指派给 岚", 0);
      await log(TASK_ASSIGNEE_AUDIT, task.id, JSON.stringify({ from: null, to: lan.virtualUserId }), 0);
      await log("task", task.id, `将任务指派给 ${memberRow.name}`, 5_000);
      await log(TASK_ASSIGNEE_AUDIT, task.id, JSON.stringify({ from: lan.virtualUserId, to: ids.member }), 5_000);
      await db.task.update({ where: { id: task.id }, data: { assigneeId: ids.member } });
      // 任务二：Bot「岚」→ 5 秒后改派给同名真人「岚」（本任务登记的真人负责人）
      const task2 = await createProjectTask(ownerActor(), "QA R8 同名真人接手");
      const botRow = await log("task", task2.id, "将任务指派给 岚", 0);
      await log(TASK_ASSIGNEE_AUDIT, task2.id, JSON.stringify({ from: null, to: lan.virtualUserId }), 0);
      const humanRow = await log("task", task2.id, "将任务指派给 岚", 5_000);
      await log(TASK_ASSIGNEE_AUDIT, task2.id, JSON.stringify({ from: lan.virtualUserId, to: human.id }), 5_000);
      await db.task.update({ where: { id: task2.id }, data: { assigneeId: human.id } });
      // Bot 事后更名
      await db.orcaBot.update({ where: { id: lan.id }, data: { name: "霁" } });
      await db.user.update({ where: { id: lan.virtualUserId }, data: { name: "Orca · 霁" } });

      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const detail = await loadTaskDetail(viewer(actor), task.id);
        assert.ok(detail);
        const assigns = detail.task.activity.filter((a) => a.detail?.startsWith("将任务指派给"));
        assert.deepEqual(assigns.map((a) => a.detail).sort(), ["将任务指派给 Orca Bot", `将任务指派给 ${memberRow.name}`].sort(), `${label} 同名无关真人不构成放行`);
        assert.equal(JSON.stringify(assigns).includes("岚"), false);
        assert.equal(JSON.stringify(detail).includes("霁"), false);

        const detail2 = await loadTaskDetail(viewer(actor), task2.id);
        assert.ok(detail2);
        const byId = new Map(detail2.task.activity.map((a) => [a.id, a.detail]));
        assert.equal(byId.get(botRow.id), "将任务指派给 Orca Bot", `${label} 与无名留痕配对上的那条 Bot 指派必定替换，即便本任务有同名真人`);
        assert.equal(byId.get(humanRow.id), "将任务指派给 岚", `${label} 本任务登记的真人负责人照常显示`);
      }
      const rows = await db.auditLog.findMany({ where: { entityType: "task", entityId: { in: [task.id, task2.id] }, detail: { startsWith: "将任务指派给" } } });
      const forStranger = new Map((await redactAuditDetailsForViewer(db, strangerActor(), rows)).map((r) => [r.id, r.detail]));
      assert.equal([...forStranger.entries()].filter(([id, d]) => id !== humanRow.id && d?.includes("岚")).length, 0, "审计行：Bot 指派不露旧名");
      assert.equal(forStranger.get(botRow.id), "将任务指派给 Orca Bot");
      assert.equal(forStranger.get(humanRow.id), "将任务指派给 岚");
      assert.equal(rows.filter((r) => r.entityId === task.id).every((r) => !forStranger.get(r.id)?.includes("岚")), true);
      const hit = await searchAuditForViewer(db, strangerActor(), { entityType: "task", entityId: task.id }, "岚", { skip: 0, take: 30 });
      assert.equal(hit.total, 0, "审计关键字搜「岚」筛不出任务一的 Bot 指派");
      const owner2 = await loadTaskDetail(viewer(ownerActor()), task.id);
      assert.equal(owner2?.task.activity.some((a) => a.detail === "将任务指派给 岚"), true, "所有者看到原文");
    } finally {
      await db.task.updateMany({ where: { assigneeId: human.id }, data: { assigneeId: null } });
      await db.user.delete({ where: { id: human.id } });
      await removeBot(lan);
    }
  });

  it("R9-1 同任务、同操作人、同毫秒：无名 { from, to } 隐藏 Bot 留痕与同名真人「岚」的指派并存，任务详情 / 审计列表 / 审计搜索对 S/B 0 泄露", async () => {
    const viewer = (actor: OrcaActor) => ({ ...actor }) as unknown as CurrentUser;
    const lan = await createOwnerBot("岚");
    const memberRow = await db.user.findUniqueOrThrow({ where: { id: ids.member } });
    const human = await db.user.create({ data: { email: `qa-r9-lan-${Date.now()}@oa.test`, name: "岚", passwordHash: "x", roleId: memberRow.roleId } });
    try {
      const at = new Date(Date.now() - 60_000);
      const log = (entityType: string, entityId: string, detail: string, createdAt = at) =>
        db.auditLog.create({ data: { entityType, entityId, action: "updated", detail, userId: ids.owner, createdAt } });
      // 两种落库顺序都要挡住：真人行先写 / Bot 行先写（同一毫秒，只能靠 id 排序，时间上无法区分）
      for (const humanFirst of [true, false]) {
        const task = await createProjectTask(ownerActor(), `QA R9 同毫秒 ${humanFirst ? "真人先" : "Bot 先"}`);
        const writeHuman = async () => {
          await log("task", task.id, "将任务指派给 岚");
          await log(TASK_ASSIGNEE_AUDIT, task.id, JSON.stringify({ from: lan.virtualUserId, to: human.id }));
        };
        const writeBot = async () => {
          await log("task", task.id, "将任务指派给 岚");
          await log(TASK_ASSIGNEE_AUDIT, task.id, JSON.stringify({ from: null, to: lan.virtualUserId }));
        };
        if (humanFirst) { await writeHuman(); await writeBot(); } else { await writeBot(); await writeHuman(); }
        // 一分钟后才指派给真人的那条不在碰撞窗口内，照常显示
        const later = await log("task", task.id, "将任务指派给 岚", new Date(at.getTime() + 60_000 - 1));
        await log(TASK_ASSIGNEE_AUDIT, task.id, JSON.stringify({ from: human.id, to: human.id }), new Date(at.getTime() + 60_000 - 1));
        await db.task.update({ where: { id: task.id }, data: { assigneeId: human.id } });
        await db.orcaBot.update({ where: { id: lan.id }, data: { name: "霁" } });
        await db.user.update({ where: { id: lan.virtualUserId }, data: { name: "Orca · 霁" } });

        const where = { entityType: "task", entityId: task.id };
        const rows = await db.auditLog.findMany({ where: { ...where, detail: { startsWith: "将任务指派给" } }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
        assert.equal(rows.length, 3);
        for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
          const detail = await loadTaskDetail(viewer(actor), task.id);
          assert.ok(detail);
          const byId = new Map(detail.task.activity.map((a) => [a.id, a.detail]));
          const audit = new Map((await redactAuditDetailsForViewer(db, actor, rows)).map((r) => [r.id, r.detail]));
          for (const r of rows) {
            const expected = r.id === later.id ? "将任务指派给 岚" : "将任务指派给 Orca Bot";
            assert.equal(byId.get(r.id), expected, `${label} 任务详情（${humanFirst ? "真人先" : "Bot 先"}）`);
            assert.equal(audit.get(r.id), expected, `${label} 审计列表与任务详情口径一致`);
          }
          const hit = await searchAuditForViewer(db, actor, where, "岚", { skip: 0, take: 30 });
          assert.deepEqual(hit, { total: 1, ids: [later.id] }, `${label} 审计搜「岚」只剩窗口外的真人指派`);
        }
      }
    } finally {
      await db.task.updateMany({ where: { assigneeId: human.id }, data: { assigneeId: null } });
      await db.auditLog.deleteMany({ where: { entityType: TASK_ASSIGNEE_AUDIT, detail: { contains: human.id } } });
      await db.user.delete({ where: { id: human.id } });
      await removeBot(lan);
    }
  });

  it("R9-2 Bridge 同步把私有 Bot「岚」更名为「霁」：共享会话详情 / 项目摘要 / V3 列表 / 全局搜索对 S/B 不露「岚迭代规划」，搜「岚」0 条；更名留痕不进审计页", async () => {
    const node = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: ids.nodeA } });
    const sync = (botName: string) =>
      ingestBridgeSyncV3(db, node, inventoryPayload("inst-qa-a", { machine: "OwnerNode", repoKey: "repo-alpha", projectKey: "github:acme/alpha", localPath: "/private/owner-alpha", botKey: "bot-alpha", botName }), new Date());
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    const find = async (actor: OrcaActor, q: string) => (await searchOrcaForUser(db, actor, q, 5)).filter((h) => h.id === ids.sessionA);
    try {
      await sync("岚");
      await db.orcaSession.update({ where: { id: ids.sessionA }, data: { title: "岚迭代规划", lastAsked: "请岚排期", lastSaid: "Orca · 岚 已排期", sharedProjectId: null, sharedAt: null, sharedById: null } });
      await setSessionSharedProject(db, ownerActor(), ids.sessionA, ids.project);
      // 真实 Bridge 同步更名（同步会带回会话原标题，这里保留用户改过的标题）
      await sync("霁");
      assert.equal((await db.orcaBot.findUniqueOrThrow({ where: { id: ids.botA } })).name, "霁");
      const renames = await db.auditLog.findMany({ where: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: ids.botA }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] });
      assert.deepEqual(renames.map((r) => [r.action, r.detail]), [
        ["rename", JSON.stringify({ fromName: "AlphaBot", toName: "岚" })],
        ["rename", JSON.stringify({ fromName: "岚", toName: "霁" })],
      ], "每次更名各记一条结构化留痕");
      await sync("霁");
      assert.equal(await db.auditLog.count({ where: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: ids.botA } }), 2, "名称未变不重复留痕");
      await db.orcaSession.update({ where: { id: ids.sessionA }, data: { title: "岚迭代规划", lastAsked: "请岚排期", lastSaid: "Orca · 岚 已排期" } });

      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const detail = await getSessionDetail(db, actor, ids.sessionA);
        const summary = (await getProjectOrcaSummary(db, actor, ids.project)).sharedSessions.find((x) => x.id === ids.sessionA);
        const v3 = (await listV3Sessions(db, actor, {})).items.find((x) => x.id === ids.sessionA);
        const hits = await find(actor, "迭代规划");
        assert.equal(hits.length, 1, `${label} 按普通词仍能搜到`);
        for (const [surface, dto] of [["详情", detail], ["项目页", summary], ["V3 列表", v3], ["全局搜索", hits[0]]] as const) {
          assert.ok(dto, `${label} ${surface}`);
          assert.equal(dto.title, "Orca Bot 迭代规划", `${label} ${surface} 标题按历史名称脱敏`);
          assert.equal(/岚|霁|AlphaBot/.test(JSON.stringify(dto)), false, `${label} ${surface} 新旧名称都不出现`);
        }
        for (const q of ["岚", "岚迭代规划", "霁", "alphabot"]) {
          assert.deepEqual(await find(actor, q), [], `${label} 全局搜「${q}」0 条`);
          assert.equal((await listV3Sessions(db, actor, { q })).items.some((x) => x.id === ids.sessionA), false, `${label} V3 列表搜「${q}」0 条`);
        }
        assert.equal((await listV3Sessions(db, actor, { q: "迭代规划" })).items.some((x) => x.id === ids.sessionA), true, `${label} V3 列表按普通词仍能搜到`);
      }
      assert.equal((await find(ownerActor(), "岚"))[0]?.title, "岚迭代规划", "所有者看到原文");

      // 更名留痕不进设置审计页；即便被传进脱敏函数也不带出详情
      const auditIdentitySrc = readFileSync(new URL("../../src/lib/orca/bot-identity.ts", import.meta.url), "utf8");
      assert.match(auditIdentitySrc, /NOT: \{ entityType: \{ in: \[\.\.\.INTERNAL_AUDIT_ENTITY_TYPES\] \} \}/, "审计可见性 where 排除内部留痕");
      assert.deepEqual([...INTERNAL_AUDIT_ENTITY_TYPES].sort(), [ORCA_BOT_RENAME_AUDIT, TASK_ASSIGNEE_AUDIT].sort());
      const visible = { NOT: { entityType: { in: [...INTERNAL_AUDIT_ENTITY_TYPES] } } };
      assert.equal(await db.auditLog.count({ where: { AND: [visible, { entityId: ids.botA, entityType: ORCA_BOT_RENAME_AUDIT }] } }), 0);
      for (const q of ["岚", "霁", "fromName"]) {
        const hit = await searchAuditForViewer(db, strangerActor(), { ...visible, entityId: ids.botA }, q, { skip: 0, take: 30 });
        assert.equal(hit.total, 0, `审计页搜「${q}」筛不出更名留痕`);
      }
      assert.equal((await redactAuditDetailsForViewer(db, strangerActor(), renames)).every((r) => r.detail === null), true);
    } finally {
      await sync("AlphaBot");
      await db.auditLog.deleteMany({ where: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: ids.botA } });
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { title: sessionBefore.title, lastAsked: sessionBefore.lastAsked, lastSaid: sessionBefore.lastSaid, sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("R9-3 非 strict 文本脱敏不改 URL：Bot「mimo」不损坏 https://github.com/mimoxh/oa，URL 之外的同名独立词照常替换", () => {
    const h = [{ botId: "b-mimo", name: "mimo", virtualUserId: null }];
    assert.equal(redactBotIdentityText("仓库 https://github.com/mimoxh/oa 已同步", h), "仓库 https://github.com/mimoxh/oa 已同步");
    assert.equal(redactBotIdentityText("见 https://github.com/mimo/oa 与 http://mimo.example.com/x?bot=mimo", h), "见 https://github.com/mimo/oa 与 http://mimo.example.com/x?bot=mimo", "URL 片段整体跳过");
    assert.equal(redactBotIdentityText("mimoxh、xmimo、mimo_1 与 Mimo2 都是别的词", h), "mimoxh、xmimo、mimo_1 与 Mimo2 都是别的词", "两侧紧贴 [A-Za-z0-9_] 不替换，不论大小写");
    assert.equal(redactBotIdentityText("交给 mimo 处理，MIMO 已回复（mimo）；仓库 https://github.com/mimoxh/oa", h), "交给 Orca Bot 处理，Orca Bot 已回复（Orca Bot）；仓库 https://github.com/mimoxh/oa");
    assert.equal(redactBotIdentityText("请mimo看一下", h), "请Orca Bot看一下", "紧贴中文仍替换");
    assert.equal(redactBotIdentityText("链接 https://x.test/b-mimo/chat", h), "链接 https://x.test//chat", "URL 里的 Bot id 仍抹除");
    assert.deepEqual(redactBotIdentityDeep({ url: "https://github.com/mimoxh/oa", note: "mimo 提交" }, h), { url: "https://github.com/mimoxh/oa", note: "Orca Bot 提交" });
  });

  it("R10-1/2 Bridge 更名「岚」→「霁」后：任务关联与研发运行对 S/B 不露「岚迭代规划」；planMarkdown 里中文逗号后的 Bot 名照常脱敏、URL 原样保留", async () => {
    const node = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: ids.nodeA } });
    const sync = (botName: string) =>
      ingestBridgeSyncV3(db, node, inventoryPayload("inst-qa-a", { machine: "OwnerNode", repoKey: "repo-alpha", projectKey: "github:acme/alpha", localPath: "/private/owner-alpha", botKey: "bot-alpha", botName }), new Date());
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    try {
      await sync("岚");
      await db.orcaSession.update({ where: { id: ids.sessionA }, data: { sharedProjectId: null, sharedAt: null, sharedById: null } });
      await setSessionSharedProject(db, ownerActor(), ids.sessionA, ids.project);
      await sync("霁");
      await db.orcaSession.update({ where: { id: ids.sessionA }, data: { title: "岚迭代规划" } });

      const task = await createProjectTask(ownerActor(), "QA R10 更名后的任务关联");
      const dispatched = await dispatchTaskToOrca(db, ownerActor(), { taskId: task.id, hostSetupId: ids.setupA, assignedBotId: ids.botA, executionMode: "PLAN_FIRST", startNow: false, sourceSessionId: ids.sessionA });
      await db.taskOrcaRun.update({
        where: { id: dispatched.runId },
        data: { planMarkdown: "仓库 https://github.com/mimoxh/oa，由 岚 负责；参考 https://github.com/org/repo，霁 已完成（见 https://github.com/org/repo/pull/1）。" },
      });
      await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, sessionId: ids.sessionA, source: "task_drawer", createdById: ids.owner } });

      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()]] as const) {
        const links = await listOrcaLinksForTask(db, actor, task.id);
        const withSession = links.filter((l) => l.sessionId === ids.sessionA);
        assert.ok(withSession.length > 0, `${label} 共享会话的任务关联仍可见`);
        for (const l of withSession) assert.equal(l.sessionTitle, "Orca Bot 迭代规划", `${label} 任务关联标题按历史名称脱敏`);
        assert.equal(/岚|霁|AlphaBot/.test(JSON.stringify(links)), false, `${label} 任务关联不含新旧名称`);
        assert.equal(JSON.stringify(links).includes(ids.botA), false, `${label} 任务关联不含 Bot id`);

        const run = await getTaskOrcaRun(db, actor, task.id);
        assert.ok(run, `${label} 研发运行可见`);
        assert.equal(run.sourceSessionTitle, "Orca Bot 迭代规划", `${label} 研发运行来源会话标题按历史名称脱敏`);
        assert.equal(
          run.planMarkdown,
          "仓库 https://github.com/mimoxh/oa，由 Orca Bot 负责；参考 https://github.com/org/repo，Orca Bot 已完成（见 https://github.com/org/repo/pull/1）。",
          `${label} planMarkdown：URL 原样保留，中文逗号后的 Bot 名脱敏`,
        );
        assert.equal(/岚|霁|AlphaBot/.test(JSON.stringify(run)), false, `${label} 研发运行不含新旧名称`);
      }
      const ownerLinks = await listOrcaLinksForTask(db, ownerActor(), task.id);
      assert.equal(ownerLinks.some((l) => l.sessionTitle === "岚迭代规划"), true, "所有者看到原文");
      assert.equal((await getTaskOrcaRun(db, ownerActor(), task.id))?.sourceSessionTitle, "岚迭代规划");
    } finally {
      await sync("AlphaBot");
      await db.auditLog.deleteMany({ where: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: ids.botA } });
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { title: sessionBefore.title, sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }

    // URL 只吃合法 ASCII URL 字符：中文标点 / 中文 / 括号 / 引号 / 尖括号都是边界
    const h = [{ botId: "b-lan", name: "岚", virtualUserId: null }];
    assert.equal(redactBotIdentityText("https://github.com/mimoxh/oa，由 岚 负责", h), "https://github.com/mimoxh/oa，由 Orca Bot 负责");
    assert.equal(redactBotIdentityText("https://github.com/org/repo，岚 已完成", h), "https://github.com/org/repo，Orca Bot 已完成");
    for (const sep of ["，", "。", "、", "；", "：", "！", "？", "（", "）", "【", "】", "<", ">", "(", ")", "\""]) {
      assert.equal(redactBotIdentityText(`https://github.com/org/repo${sep}岚`, h), `https://github.com/org/repo${sep}Orca Bot`, `边界「${sep}」之后的 Bot 名照常脱敏`);
    }
    const mimo = [{ botId: "b-mimo", name: "mimo", virtualUserId: null }];
    assert.equal(redactBotIdentityText("https://github.com/mimoxh/oa，mimo 已完成", mimo), "https://github.com/mimoxh/oa，Orca Bot 已完成");
    assert.equal(redactBotIdentityText("见 https://github.com/mimo/oa?x=mimo#mimo 与 mimo", mimo), "见 https://github.com/mimo/oa?x=mimo#mimo 与 Orca Bot", "URL 自身仍完整保留");
  });

  it("R10-3 会话状态广播的接收人：未共享私有会话只发给所有者与 Bot 被授权人，超管 S / 项目成员 B 不在其中", async () => {
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    const strangerRow = await db.user.findUniqueOrThrow({ where: { id: ids.strangerAdmin } });
    // S 在库里是真正的超级管理员（admin + orca:admin），旧实现会因此收到广播
    const adminRole = await db.role.create({ data: { key: `qa-r10-admin-${Date.now()}`, name: "qa-r10-admin", permissions: JSON.stringify(["admin", "orca:admin", "orca:view", "pms:view"]), permVersion: 1 } });
    const audience = async (input: Parameters<typeof orcaSessionAudienceIds>[1]) => (await orcaSessionAudienceIds(db, input)).sort();
    try {
      await db.user.update({ where: { id: ids.strangerAdmin }, data: { roleId: adminRole.id } });
      await db.orcaSession.update({ where: { id: ids.sessionA }, data: { sharedProjectId: null, sharedAt: null, sharedById: null } });

      assert.deepEqual(await audience({ sessionId: ids.sessionA, sharedProjectId: null }), [ids.owner], "未共享：只有所有者 A");
      // 调用方传入过期的 sharedProjectId 也不会把项目成员带进来（以库内会话为准）
      assert.deepEqual(await audience({ sessionId: ids.sessionA, sharedProjectId: ids.project }), [ids.owner]);

      await grantOrcaBot(db, ownerActor(), ids.botA, ids.grantee);
      const granted = await audience({ sessionId: ids.sessionA, sharedProjectId: null });
      assert.deepEqual(granted, [ids.owner, ids.grantee].sort(), "未共享：所有者 A ∪ 有效 OrcaBotGrant 被授权人");
      assert.equal(granted.includes(ids.strangerAdmin), false, "无权超管 S 不接收");
      assert.equal(granted.includes(ids.member), false, "无权成员 B 不接收");
      // 按工作项 uid / 指令 id 广播（找不到会话行）：只按给出的 Bot 计算；什么都没有则无人接收
      assert.deepEqual(await audience({ sessionId: "item-bot-alpha", botId: ids.botA }), [ids.owner, ids.grantee].sort());
      assert.deepEqual(await audience({ sessionId: "qa-r10-unknown" }), []);
      await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.grantee);
      assert.deepEqual(await audience({ sessionId: ids.sessionA }), [ids.owner], "撤销授权后不再接收");

      // 已共享：项目成员按项目可见性接收（事件只有会话 id 与状态，不带 botId / botName）
      await setSessionSharedProject(db, ownerActor(), ids.sessionA, ids.project);
      assert.deepEqual(await audience({ sessionId: ids.sessionA }), [ids.owner, ids.member, ids.strangerAdmin].sort());

      const src = readFileSync(new URL("../../src/lib/orca/session-chat.ts", import.meta.url), "utf8");
      const fn = src.slice(src.indexOf("async function publishSessionUpdated("), src.indexOf("export async function publishOrcaSessionsClosed"));
      assert.match(fn, /const userIds = await orcaSessionAudienceIds\(client, \{ sessionId, sharedProjectId, botId: extra\.botId \}\);/, "广播走统一的接收人计算");
      assert.equal(/"admin"|orca:admin|permissions/.test(src.slice(src.indexOf("export async function orcaSessionAudienceIds("), src.indexOf("export async function publishOrcaSessionsClosed"))), false, "接收人计算不看 admin / orca:admin 权限");
      assert.equal(/botId|botName/.test(fn.slice(fn.indexOf("const event = {"), fn.indexOf("if (hasRealtimeBuffer())"))), false, "事件体不带 botId / botName");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botA, granteeUserId: ids.grantee } });
      await db.user.update({ where: { id: ids.strangerAdmin }, data: { roleId: strangerRow.roleId } });
      await db.role.delete({ where: { id: adminRole.id } });
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("R11-1 任务关联：只获授权 Bot B 的成员看不到 Bot A 未共享来源会话的 id / 标题 / 链接（关联行与研发运行两条路径）", async () => {
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    const foreignActor = actorOf("foreign", ["orca:view", "orca:admin", "pms:view"], "ALL");
    const assertHidden = (links: Awaited<ReturnType<typeof listOrcaLinksForTask>>, label: string) => {
      assert.ok(links.length > 0, `${label} 关联行仍在`);
      for (const l of links) {
        assert.equal(l.sessionId, null, `${label} 不带会话 id`);
        assert.equal(l.sessionTitle, null, `${label} 不带会话标题`);
        assert.equal(l.sessionHref, null, `${label} 不带会话链接`);
        assert.equal(l.sessionState, null);
        assert.equal(l.botId, ids.botB, `${label} 自己获授权的 Bot B 照常显示`);
        assert.equal(l.botName, "ZetaBot");
      }
      const json = JSON.stringify(links);
      assert.equal(json.includes(ids.sessionA), false, `${label} 不含 Bot A 的会话 id`);
      assert.equal(/AlphaBot|私有排障/.test(json), false, `${label} 不含 Bot A 名称与会话标题`);
      assert.equal(json.includes(ids.botA), false, `${label} 不含 Bot A id`);
    };
    try {
      await db.orcaSession.update({ where: { id: ids.sessionA }, data: { title: "AlphaBot 私有排障", sharedProjectId: null, sharedAt: null, sharedById: null } });
      await grantOrcaBot(db, foreignActor, ids.botB, ids.member);

      // 路径一：研发运行的虚拟关联 —— 负责 Bot 是 B，来源会话是 Bot A 的未共享会话
      const task = await createProjectTask(ownerActor(), "QA R11 跨 Bot 来源会话");
      const dispatched = await dispatchTaskToOrca(db, ownerActor(), { taskId: task.id, hostSetupId: ids.setupA, assignedBotId: ids.botA, executionMode: "PLAN_FIRST", startNow: false, sourceSessionId: ids.sessionA });
      await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data: { assignedBotId: ids.botB, workMode: "BOT_LED", botItemUid: "item-bot-zeta", botChatOrcaId: "home-bot-zeta" } });
      const viaRun = await listOrcaLinksForTask(db, memberActor(), task.id);
      assert.deepEqual(viaRun.map((l) => l.source), ["run"]);
      assertHidden(viaRun, "研发运行关联");

      // 路径二：显式关联行 —— 关联的 Bot 是 B，会话是 Bot A 的未共享会话
      await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botB, sessionId: ids.sessionA, source: "task_drawer", createdById: ids.owner } });
      const viaLink = await listOrcaLinksForTask(db, memberActor(), task.id);
      assert.equal(viaLink.some((l) => l.source === "task_drawer"), false, "R22：未共享会话的显式关联行整条省略");
      assertHidden(viaLink, "任务关联行");

      // 会话自己的所有者照常看到；成员拿到 Bot A 的授权后才看到，撤权即失
      const ownerLinks = await listOrcaLinksForTask(db, ownerActor(), task.id);
      assert.equal(ownerLinks.some((l) => l.sessionId === ids.sessionA && l.sessionTitle === "AlphaBot 私有排障" && !!l.sessionHref), true, "节点所有者看到原文");
      await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
      try {
        const granted = await listOrcaLinksForTask(db, memberActor(), task.id);
        assert.equal(granted.some((l) => l.sessionId === ids.sessionA && l.sessionTitle === "AlphaBot 私有排障"), true, "获 Bot A 授权后可见");
      } finally {
        await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
      }
      assertHidden(await listOrcaLinksForTask(db, memberActor(), task.id), "撤销 Bot A 授权后");

      // 共享到成员可见的项目后：会话可见，但标题里 Bot A 的名字仍脱敏，链接走项目页而不是 Bot B 的聊天页
      await setSessionSharedProject(db, ownerActor(), ids.sessionA, ids.project);
      const shared = (await listOrcaLinksForTask(db, memberActor(), task.id)).filter((l) => l.sessionId === ids.sessionA);
      assert.ok(shared.length > 0);
      for (const l of shared) {
        assert.equal(l.sessionTitle, "Orca Bot 私有排障");
        assert.equal(l.sessionHref, `/pms/projects/${ids.project}?view=orca&session=${ids.sessionA}`);
      }
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { granteeUserId: ids.member, botId: { in: [ids.botA, ids.botB] } } });
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { title: sessionBefore.title, sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("R11-2 任务运行事件只推给负责 Bot 的可见者：所有者 / 被授权人收到含 Bot 名的原文，未授权项目成员与未授权超管不在接收人里（v5 负责人决定 A）", async () => {
    const strangerRow = await db.user.findUniqueOrThrow({ where: { id: ids.strangerAdmin } });
    const adminRole = await db.role.create({ data: { key: `qa-r11-admin-${Date.now()}`, name: "qa-r11-admin", permissions: JSON.stringify(["admin", "orca:admin", "orca:view", "pms:view"]), permVersion: 1 } });
    const node = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: ids.nodeA } });
    const sync = (botName: string) =>
      ingestBridgeSyncV3(db, node, inventoryPayload("inst-qa-a", { machine: "OwnerNode", repoKey: "repo-alpha", projectKey: "github:acme/alpha", localPath: "/private/owner-alpha", botKey: "bot-alpha", botName }), new Date());
    try {
      await db.user.update({ where: { id: ids.strangerAdmin }, data: { roleId: adminRole.id } });
      await db.projectMember.create({ data: { projectId: ids.project, userId: ids.grantee, role: "member" } });
      await grantOrcaBot(db, ownerActor(), ids.botA, ids.grantee);
      const task = await createProjectTask(ownerActor(), "QA R11 运行事件广播");
      await dispatchTaskToOrca(db, ownerActor(), { taskId: task.id, hostSetupId: ids.setupA, assignedBotId: ids.botA, executionMode: "PLAN_FIRST", startNow: false });

      const textFor = async (statusText: string | null) => {
        const batch = await buildTaskRunEventBatch(db, task.id, ids.project, "QUEUED", statusText);
        const all = batch.flatMap((b) => b.userIds);
        assert.equal(new Set(all).size, all.length, "每个接收人只在一个桶里");
        for (const key of ["owner", "grantee"]) assert.equal(all.includes(ids[key]), true, `${key} 在接收人里`);
        for (const key of ["member", "strangerAdmin"]) assert.equal(all.includes(ids[key]), false, `${key} 无权看到负责 Bot，不在接收人里`);
        for (const b of batch) {
          assert.equal(b.event.type, "orca.run.updated");
          assert.equal(b.event.taskId, task.id);
          assert.equal(b.event.status, "QUEUED");
        }
        return (key: string) => batch.find((b) => b.userIds.includes(ids[key]))!.event;
      };

      for (const [raw, safe] of [
        ["已派单给 AlphaBot，排队等待只读摸底代码并完善需求规划…", "已派单给 Orca Bot，排队等待只读摸底代码并完善需求规划…"],
        ["已派单给 AlphaBot（免确认直通模式），排队等待拉起开发 Worker…", "已派单给 Orca Bot（免确认直通模式），排队等待拉起开发 Worker…"],
        ["正在等待 @AlphaBot 回写专项会诊报告…", "正在等待 @Orca Bot 回写专项会诊报告…"],
        ["已提交第 v1 版方案修订意见，等待 alphabot 更新规划…", "已提交第 v1 版方案修订意见，等待 Orca Bot 更新规划…"],
      ] as const) {
        const eventOf = await textFor(raw);
        for (const key of ["owner", "grantee"]) assert.equal(eventOf(key).statusText, raw, `${key} 收到原文`);
        assert.notEqual(raw, safe);
      }

      // 不含 Bot 名的状态：所有人同一份；空文本照常下发
      const plain = await buildTaskRunEventBatch(db, task.id, ids.project, "CANCELED", "研发流程已中止");
      assert.equal(plain.length, 1);
      assert.equal((await buildTaskRunEventBatch(db, task.id, ids.project, "CANCELED", null)).length, 1);

      // Bot 事后更名：旧状态文本里的旧名对无权者同样不外露
      await sync("岚");
      await sync("霁");
      const renamed = await textFor("已派单给 岚，排队等待…；霁 已接手");
      assert.equal(renamed("owner").statusText, "已派单给 岚，排队等待…；霁 已接手");

      // 撤销授权后，原被授权人不再收到运行事件
      await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.grantee);
      const revoked = await buildTaskRunEventBatch(db, task.id, ids.project, "QUEUED", "已派单给 霁，排队等待…");
      assert.equal(revoked.some((b) => b.userIds.includes(ids.grantee)), false, "被收回授权者不在接收人里");
      assert.equal(revoked.find((b) => b.userIds.includes(ids.owner))!.event.statusText, "已派单给 霁，排队等待…");

      const src = readFileSync(new URL("../../src/lib/orca/task-run-events.ts", import.meta.url), "utf8");
      const fn = src.slice(src.indexOf("export async function publishTaskRunEvent("));
      assert.match(fn, /const batch = await buildTaskRunEventBatch\(client, taskId, projectId, status, statusText, opts\);/, "广播只走分桶后的载荷");
      assert.equal(/taskAudienceIds|statusText,\s*at:/.test(fn), false, "发布函数不再自己拼未脱敏事件");
    } finally {
      await sync("AlphaBot");
      await db.auditLog.deleteMany({ where: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: ids.botA } });
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botA, granteeUserId: ids.grantee } });
      await db.projectMember.deleteMany({ where: { projectId: ids.project, userId: ids.grantee } });
      await db.user.update({ where: { id: ids.strangerAdmin }, data: { roleId: strangerRow.roleId } });
      await db.role.delete({ where: { id: adminRole.id } });
    }
  });

  it("R11-3 共享会话响应：非节点所有者（项目成员 / 非所有者超管 / Bot 被授权人）拿不到 hostId / hostName / hostOnline / 实例信息，所有者照常", async () => {
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA }, include: { host: true } });
    const hostNeedles = [sessionBefore.hostId, sessionBefore.host.name, ids.nodeA, ...(sessionBefore.instanceId ? [sessionBefore.instanceId] : [])];
    const granteeActor = actorOf("grantee", ["pms:view", "orca:view"], "ALL");
    const assertNoHost = (dto: unknown, label: string) => {
      const json = JSON.stringify(dto);
      for (const needle of hostNeedles) assert.equal(json.includes(needle), false, `${label} 不含外部节点 / 主机标识 ${needle}`);
      assert.equal(/"hostOnline"|"hostPlatform"|"nodeId":"/.test(json), false, `${label} 不带主机在线 / 平台 / 节点字段`);
    };
    await db.orcaSession.update({ where: { id: ids.sessionA }, data: { sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner } });
    await db.projectMember.create({ data: { projectId: ids.project, userId: ids.grantee, role: "member" } });
    await grantOrcaBot(db, ownerActor(), ids.botA, ids.grantee);
    try {
      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()], ["Bot 被授权人", granteeActor]] as const) {
        const detail = await getSessionDetail(db, actor, ids.sessionA);
        assert.equal(detail.id, ids.sessionA, `${label} 仍可读共享会话`);
        assert.equal(detail.hostId, null);
        assert.equal(detail.hostName, null);
        assert.equal("hostOnline" in detail, false);
        assertNoHost(detail, `${label} 会话详情`);

        const list = await listSessions(db, actor, { projectId: ids.project });
        const row = list.items.find((s) => s.id === ids.sessionA);
        assert.ok(row, `${label} 列表仍含共享会话`);
        assert.equal(row.hostId, null);
        assert.equal(row.hostName, null);
        assertNoHost(list, `${label} 会话列表`);
        assert.deepEqual(await listSessions(db, actor, { hostId: sessionBefore.hostId }), { items: [], total: 0 }, `${label} 按他人主机过滤视同无结果`);

        const shared = (await getProjectOrcaSummary(db, actor, ids.project)).sharedSessions;
        const sharedRow = shared.find((s) => s.id === ids.sessionA);
        assert.ok(sharedRow, `${label} 项目摘要仍含共享会话`);
        assert.equal(sharedRow.hostId, null);
        assert.equal(sharedRow.hostName, null);
        assertNoHost(shared, `${label} 项目摘要共享会话`);

        const v3 = await listV3Sessions(db, actor, {});
        const v3Row = v3.items.find((s) => s.id === ids.sessionA);
        assert.ok(v3Row, `${label} v3 列表仍含共享会话`);
        assert.equal(v3Row.hostId, null);
        assert.equal(v3Row.hostName, null);
        assert.equal(v3Row.instanceId, null);
        assert.equal(v3Row.instanceName, null);
        assertNoHost(v3Row, `${label} v3 会话列表`);
        assert.deepEqual(await listV3Sessions(db, actor, { hostId: sessionBefore.hostId }), { items: [], total: 0, nextCursor: null }, `${label} v3 按他人主机过滤视同无结果`);
      }
      // 被授权人仍可回复（只是看不到主机信息）
      assert.equal((await getSessionDetail(db, granteeActor, ids.sessionA)).canReply, true);

      const ownerDetail = await getSessionDetail(db, ownerActor(), ids.sessionA);
      assert.equal(ownerDetail.hostId, sessionBefore.hostId);
      assert.equal(ownerDetail.hostName, sessionBefore.host.name);
      assert.equal(typeof ownerDetail.hostOnline, "boolean");
      const ownerRow = (await listSessions(db, ownerActor(), { hostId: sessionBefore.hostId })).items.find((s) => s.id === ids.sessionA);
      assert.equal(ownerRow?.hostName, sessionBefore.host.name, "节点所有者按主机过滤可见");
      assert.equal((await getProjectOrcaSummary(db, ownerActor(), ids.project)).sharedSessions.find((s) => s.id === ids.sessionA)?.hostId, sessionBefore.hostId);
      assert.equal((await listV3Sessions(db, ownerActor(), { hostId: sessionBefore.hostId })).items.find((s) => s.id === ids.sessionA)?.hostId, sessionBefore.hostId);
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botA, granteeUserId: ids.grantee } });
      await db.projectMember.deleteMany({ where: { projectId: ids.project, userId: ids.grantee } });
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("R11-4 非 strict URL 跳过在英文逗号 / 引号 / 分号 / 括号处结束：其后的私有 Bot 名照常脱敏，常规 URL（路径 / query / fragment）原样保留", () => {
    const h = [{ botId: "b-secret", name: "SecretBot", virtualUserId: null }];
    assert.equal(redactBotIdentityText("https://example.com/a,SecretBot", h), "https://example.com/a,Orca Bot");
    assert.equal(redactBotIdentityText("'https://example.com/a'SecretBot", h), "'https://example.com/a'Orca Bot");
    assert.equal(redactBotIdentityText("https://example.com/SecretBot/repo, SecretBot", h), "https://example.com/SecretBot/repo, Orca Bot", "URL 内的同名路径保留");
    for (const sep of [",", "'", "\"", ";", "<", ">", "(", ")", "[", "]", "{", "}", "!", "*"]) {
      assert.equal(redactBotIdentityText(`https://example.com/a${sep}SecretBot`, h), `https://example.com/a${sep}Orca Bot`, `边界「${sep}」之后的 Bot 名照常脱敏`);
      assert.equal(redactBotIdentityText(`https://example.com/a${sep} SecretBot 已完成`, h), `https://example.com/a${sep} Orca Bot 已完成`);
    }
    for (const url of [
      "https://example.com/SecretBot/repo/pull/12",
      "https://example.com/a?a=1&b=2",
      "https://example.com/a?bot=SecretBot&b=2#sec",
      "http://secretbot.example.com:8080/x/y.z~w-v_u?q=%E5%B2%9A+1#SecretBot",
      "https://user@example.com/@SecretBot/repo",
    ]) {
      assert.equal(redactBotIdentityText(url, h), url, "常规 URL 不改写");
      assert.equal(redactBotIdentityText(`见 ${url} 与 SecretBot`, h), `见 ${url} 与 Orca Bot`);
      assert.equal(redactBotIdentityText(`(${url}), SecretBot; "${url}" 'SecretBot'`, h), `(${url}), Orca Bot; "${url}" 'Orca Bot'`);
    }
    assert.deepEqual(redactBotIdentityDeep({ md: "[PR](https://example.com/SecretBot/repo), SecretBot 已提交" }, h), { md: "[PR](https://example.com/SecretBot/repo), Orca Bot 已提交" });
  });

  it("R12-1 任务关联里的事项与待拍板原文按事项自己的 Bot 鉴权：只有 Bot B 授权或无授权的项目成员 / 超管拿不到 Bot A 的事项，Bot A 所有者与被授权人照常", async () => {
    const foreignActor = actorOf("foreign", ["orca:view", "orca:admin", "pms:view"], "ALL");
    const granteeActor = actorOf("grantee", ["pms:view", "orca:view"], "ALL");
    const { task } = await createOwnerDispatchedTask("QA R12 私有事项与拍板原文");
    await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, botItemUid: ids.itemA, source: "task_drawer", createdById: ids.owner } });
    const assertNoItem = async (actor: OrcaActor, label: string) => {
      const links = await listOrcaLinksForTask(db, actor, task.id);
      assert.ok(links.length > 0, `${label} 关联行仍在`);
      for (const l of links) assert.equal(l.item, null, `${label} 不带事项`);
      const json = JSON.stringify(links);
      assert.equal(/请拍板|需要拍板|是否继续|继续/.test(json), false, `${label} 不含事项标题与拍板原文`);
      assert.equal(json.includes(ids.itemA), false, `${label} 不含事项 uid`);
      assertNoBotLeak(links, `${label} 任务关联`);
    };
    const assertItem = async (actor: OrcaActor, label: string) => {
      const links = await listOrcaLinksForTask(db, actor, task.id);
      const withItem = links.filter((l) => l.item);
      assert.ok(withItem.length > 0, `${label} 看到事项`);
      for (const l of withItem) {
        assert.equal(l.item?.uid, ids.itemA);
        assert.equal(l.item?.title, "请拍板");
        assert.equal(l.item?.decision?.context, "需要拍板", `${label} 看到待拍板原文`);
      }
    };
    await db.projectMember.create({ data: { projectId: ids.project, userId: ids.grantee, role: "member" } });
    try {
      await assertNoItem(strangerActor(), "超管非所有者");
      await assertNoItem(memberActor(), "未授权项目成员");
      await assertNoItem(granteeActor, "未授权项目成员（授权前）");

      await grantOrcaBot(db, foreignActor, ids.botB, ids.member);
      await assertNoItem(memberActor(), "仅获 Bot B 授权的成员");

      await assertItem(ownerActor(), "Bot A 所有者");
      await grantOrcaBot(db, ownerActor(), ids.botA, ids.grantee);
      await assertItem(granteeActor, "Bot A 被授权人");
      await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.grantee);
      await assertNoItem(granteeActor, "撤销 Bot A 授权后");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { OR: [{ botId: ids.botB, granteeUserId: ids.member }, { botId: ids.botA, granteeUserId: ids.grantee }] } });
      await db.projectMember.deleteMany({ where: { projectId: ids.project, userId: ids.grantee } });
    }
  });

  it("R12-2 任务运行事件：来源 / 阶段会话与任务关联所属的私有 Bot A（含更名前旧名）进入脱敏集合，能看到负责 Bot B 却无权看 Bot A 的成员收到的文案 0 泄露", async () => {
    const foreignActor = actorOf("foreign", ["orca:view", "orca:admin", "pms:view"], "ALL");
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    const mountBefore = await db.projectOrcaBot.findFirstOrThrow({ where: { projectId: ids.project, botId: ids.botA } });
    const node = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: ids.nodeA } });
    const sync = (botName: string) =>
      ingestBridgeSyncV3(db, node, inventoryPayload("inst-qa-a", { machine: "OwnerNode", repoKey: "repo-alpha", projectKey: "github:acme/alpha", localPath: "/private/owner-alpha", botKey: "bot-alpha", botName }), new Date());
    try {
      // 运行的负责 Bot 是 B，Bot A 不挂载在项目上、也不在运行事件里：它只通过会话 / 关联行与这次运行相关
      const task = await createProjectTask(ownerActor(), "QA R12 来源会话 Bot 脱敏");
      const dispatched = await dispatchTaskToOrca(db, ownerActor(), { taskId: task.id, hostSetupId: ids.setupA, assignedBotId: ids.botA, executionMode: "PLAN_FIRST", startNow: false, sourceSessionId: ids.sessionA });
      await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data: { assignedBotId: ids.botB } });
      await db.taskOrcaEvent.updateMany({ where: { runId: dispatched.runId }, data: { actorBotId: null } });
      await db.projectOrcaBot.deleteMany({ where: { projectId: ids.project, botId: ids.botA } });
      // 运行事件只推给负责 Bot B 的可见者（v5 负责人决定 A）：所有者与成员都获授权 B，超管不获授权
      await grantOrcaBot(db, foreignActor, ids.botB, ids.owner);
      await grantOrcaBot(db, foreignActor, ids.botB, ids.member);
      await sync("岚");
      await sync("霁");

      const raw = "来源会话由 霁 发起（原名 岚，更早叫 AlphaBot），已转交其他执行者";
      const assertRedacted = async (label: string) => {
        assert.equal((await taskRunEventBotIds(db, task.id, ids.project)).includes(ids.botA), true, `${label}：Bot A 在脱敏集合里`);
        const batch = await buildTaskRunEventBatch(db, task.id, ids.project, "PLANNING", raw);
        const eventOf = (key: string) => batch.find((b) => b.userIds.includes(ids[key]))!.event;
        assert.equal(eventOf("owner").statusText, raw, `${label}：Bot A 所有者收到原文`);
        const json = JSON.stringify(eventOf("member"));
        assert.equal(/岚|霁|AlphaBot/.test(json), false, `${label}：member 的文案不含 Bot A 新旧名称`);
        assert.equal(json.includes(ids.botA), false);
        assert.equal(eventOf("member").statusText, "来源会话由 Orca Bot 发起（原名 Orca Bot，更早叫 Orca Bot），已转交其他执行者");
        assert.equal(batch.some((b) => b.userIds.includes(ids.strangerAdmin)), false, `${label}：超管无权看到负责 Bot，不在接收人里`);
      };
      const clearRun = { sourceSessionId: null, planSessionId: null, devSessionId: null, qaSessionId: null, botChatOrcaId: null };

      await assertRedacted("来源会话");
      for (const field of ["planSessionId", "devSessionId", "qaSessionId"] as const) {
        await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data: { ...clearRun, [field]: ids.sessionA } });
        await assertRedacted(field);
      }
      await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data: { ...clearRun, botChatOrcaId: sessionBefore.orcaSessionId } });
      await assertRedacted("Bot 主会话");

      // 运行上不再有任何会话：Bot A 与本次运行无关，不拿它的名字去改写文案
      await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data: clearRun });
      assert.equal((await taskRunEventBotIds(db, task.id, ids.project)).includes(ids.botA), false);

      // 任务关联行：会话所属的 Bot、关联行自己的 Bot
      const link = await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botB, sessionId: ids.sessionA, source: "task_drawer", createdById: ids.owner } });
      await assertRedacted("关联行的会话");
      await db.orcaTaskLink.update({ where: { id: link.id }, data: { botId: ids.botA, sessionId: null } });
      await assertRedacted("关联行的 Bot");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: { in: [ids.owner, ids.member] } } });
      await sync("AlphaBot");
      await db.auditLog.deleteMany({ where: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: ids.botA } });
      if (!(await db.projectOrcaBot.findFirst({ where: { projectId: ids.project, botId: ids.botA } }))) {
        await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: ids.botA, isPrimary: mountBefore.isPrimary, allowProjectIm: mountBefore.allowProjectIm, createdById: mountBefore.createdById } });
      }
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { title: sessionBefore.title, sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("R12-3 群会话 groupKey：非节点所有者的会话列表 / Bot 详情响应全文不含外部 installationId 与 nodeId，分组键为不可逆短哈希；所有者照常", async () => {
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    const rawKey = "inst-qa-a:group:ws-qa-r12";
    const granteeActor = actorOf("grantee", ["pms:view", "orca:view"], "ALL");
    await db.orcaSession.update({ where: { id: ids.sessionA }, data: { groupKey: rawKey, chatKind: "group", isHomeChat: false, sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner } });
    await db.projectMember.create({ data: { projectId: ids.project, userId: ids.grantee, role: "member" } });
    await grantOrcaBot(db, ownerActor(), ids.botA, ids.grantee);
    try {
      const safeKeys = new Set<string>();
      for (const [label, actor] of [["超管非所有者", strangerActor()], ["未授权项目成员", memberActor()], ["Bot 被授权人", granteeActor]] as const) {
        const list = await listV3Sessions(db, actor, {});
        const row = list.items.find((s) => s.id === ids.sessionA);
        assert.ok(row, `${label} 列表仍含共享群会话`);
        assert.equal(row.typeKey, "group_chat", `${label} 仍按群会话展示`);
        assert.match(row.groupKey ?? "", /^grp_[0-9a-f]{12}$/, `${label} 分组键为短哈希`);
        safeKeys.add(row.groupKey!);
        for (const dto of [list, await listV3Sessions(db, actor, { kind: "group_chat" }), await listSessions(db, actor, {}), await getSessionDetail(db, actor, ids.sessionA)]) {
          const json = JSON.stringify(dto);
          assert.equal(json.includes("inst-qa-a"), false, `${label} 响应全文不含外部 installationId`);
          assert.equal(json.includes(ids.nodeA), false, `${label} 响应全文不含 nodeId`);
        }
      }
      assert.equal(safeKeys.size, 1, "同一分组对所有非所有者是同一个键，分组功能不受影响");

      const granteeBot = await getV3Bot(db, granteeActor, ids.botA);
      assert.equal(granteeBot.chats.groups.length > 0, true);
      for (const g of granteeBot.chats.groups) assert.match(g.groupKey, /^grp_[0-9a-f]{12}$/);
      assert.equal(JSON.stringify(granteeBot.chats).includes("inst-qa-a"), false, "被授权人的 Bot 详情会话分组不含 installationId");

      const ownerRow = (await listV3Sessions(db, ownerActor(), {})).items.find((s) => s.id === ids.sessionA);
      assert.equal(ownerRow?.groupKey, rawKey, "节点所有者拿到原始分组键");
      assert.equal((await getV3Bot(db, ownerActor(), ids.botA)).chats.groups.some((g) => g.groupKey === rawKey), true);
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botA, granteeUserId: ids.grantee } });
      await db.projectMember.deleteMany({ where: { projectId: ids.project, userId: ids.grantee } });
      await db.orcaSession.update({
        where: { id: ids.sessionA },
        data: { groupKey: sessionBefore.groupKey, chatKind: sessionBefore.chatKind, isHomeChat: sessionBefore.isHomeChat, sharedProjectId: sessionBefore.sharedProjectId, sharedAt: sessionBefore.sharedAt, sharedById: sessionBefore.sharedById },
      });
    }
  });

  it("R12-4 非 strict URL 跳过：IPv6 字面量与路径内含逗号的 URL 原样保留，英文逗号 / 单引号后的私有 Bot 名仍脱敏", () => {
    const h = [{ botId: "b-secret", name: "SecretBot", virtualUserId: null }];
    const red = (text: string) => redactBotIdentityText(text, h);
    for (const url of [
      "http://[2001:db8::1]:8080/SecretBot/x",
      "http://[2001:db8::1]:8080/SecretBot/api",
      "https://[::1]/SecretBot",
      "http://[::ffff:192.168.1.10]:3000/a?bot=SecretBot#SecretBot",
      "https://example.com/v1/foo,SecretBot/bar",
      "https://example.com/v1/SecretBot,v2/items",
      "https://example.com/v1/a,b/items",
      "https://example.com/files/a,SecretBot.json",
      "https://example.com/x?ids=1,2,3&bot=SecretBot,SecretBot2",
    ]) {
      assert.equal(red(url), url, "合法 URL 原样保留");
      assert.equal(red(`见 ${url} 与 SecretBot`), `见 ${url} 与 Orca Bot`);
      assert.equal(red(`${url}, SecretBot 已完成`), `${url}, Orca Bot 已完成`);
      assert.equal(red(`'${url}'SecretBot`), `'${url}'Orca Bot`);
      assert.equal(red(`${url},SecretBot`), `${url},Orca Bot`, "URL 之后逗号紧跟 Bot 名并结束：逗号是分隔符");
    }
    assert.equal(red("https://example.com/a,SecretBot"), "https://example.com/a,Orca Bot");
    assert.equal(red("https://example.com/a, SecretBot"), "https://example.com/a, Orca Bot");
    assert.equal(red("'https://example.com/a'SecretBot"), "'https://example.com/a'Orca Bot");
    assert.equal(red("https://example.com/a,secretbot 已提交"), "https://example.com/a,Orca Bot 已提交", "不分大小写");
    assert.equal(red("https://example.com/a,SecretBot。"), "https://example.com/a,Orca Bot。");
    assert.equal(red("https://example.com/a,SecretBot."), "https://example.com/a,Orca Bot.", "句末英文句点不算 URL 延续");
    assert.equal(red("https://example.com/a,SecretBot,SecretBot"), "https://example.com/a,Orca Bot,Orca Bot");
    assert.equal(red("http://[2001:db8::1]:8080/a,SecretBot"), "http://[2001:db8::1]:8080/a,Orca Bot");
    assert.equal(red("[SecretBot] http://[2001:db8::1]/a [SecretBot]"), "[Orca Bot] http://[2001:db8::1]/a [Orca Bot]", "方括号只在 IPv6 authority 里属于 URL");
    // 多个名称、长名优先：任一名称后不是 URL 延续即视为分隔
    const two = [{ botId: "b-1", name: "Secret", virtualUserId: null }, { botId: "b-2", name: "SecretBot", virtualUserId: null }];
    assert.equal(redactBotIdentityText("https://example.com/a,SecretBot", two), "https://example.com/a,Orca Bot");
    assert.equal(redactBotIdentityText("https://example.com/a,SecretBot/x 与 Secret", two), "https://example.com/a,SecretBot/x 与 Orca Bot");
  });

  it("R13-1 任务侧 botLed 事项读写按事项自己的 Bot 鉴权：项目管理员 / 创建人 / 负责人 / 超管无授权统一 403 且 DTO 零泄露，授权与所有者照常", async () => {
    const { task, runId } = await createOwnerDispatchedTask("QA R13 任务侧事项 Bot 鉴权");
    await db.task.update({ where: { id: task.id }, data: { reporterId: ids.member, assigneeId: ids.otherUser } });
    await db.projectMember.create({ data: { projectId: ids.project, userId: ids.pairUser, role: "owner" } });
    await db.projectMember.create({ data: { projectId: ids.project, userId: ids.otherUser, role: "member" } });
    const item = await db.orcaBotItem.findUniqueOrThrow({ where: { botId_uid: { botId: ids.botA, uid: ids.itemA } } });
    const { POST: postItemReply } = await import("@/app/api/orca/tasks/[taskId]/item-reply/route");
    const { replyTaskBotItemAction } = await import("@/app/(app)/orca/actions");
    const callRoute = (body: unknown) =>
      postItemReply(
        new NextRequest(`http://oa.test/api/orca/tasks/${task.id}/item-reply`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        { params: Promise.resolve({ taskId: task.id }) },
      );
    const cases = [
      ["项目管理员", "pairUser", actorOf("pairUser", ["pms:view", "orca:view"], "SELF"), ["pms:view", "orca:view"]],
      ["任务创建人", "member", actorOf("member", ["pms:view", "orca:view"], "SELF"), ["pms:view", "orca:view"]],
      ["任务负责人", "otherUser", actorOf("otherUser", ["pms:view", "orca:view"], "SELF"), ["pms:view", "orca:view"]],
      ["超管非所有者", "claimA", actorOf("claimA", ["admin", "pms:view"], "ALL"), ["admin", "pms:view"]],
    ] as const;
    try {
      for (const [label, key, actor, perms] of cases) {
        const dto = await getTaskOrcaRun(db, actor, task.id);
        assert.ok(dto, `${label} 仍可读取任务研发运行`);
        assert.equal(dto.botLed?.item ?? null, null, `${label} 拿不到事项本体`);
        assert.deepEqual(dto.questions, [], `${label} questions 为空`);
        const json = JSON.stringify(dto);
        for (const leak of ["请拍板", "需要拍板", "是否继续", "继续", ids.itemA]) {
          assert.equal(json.includes(leak), false, `${label} DTO 不含「${leak}」`);
        }

        currentUser = routeUserOf(key, [...perms], "ALL", key === "claimA");
        const before = await db.orcaCommand.count();
        const res = await callRoute({ answer: "越权拍板", version: item.version });
        assert.equal(res.status, 403, `${label} 路由拍板 403`);
        const body = await res.json();
        assert.equal(body.code, "forbidden");
        // 项目任务的负责人在拍板守卫层即 403（不在项目任务拍板角色里）；其余角色穿过守卫后由 Bot 访问权统一拦截
        if (label !== "任务负责人") {
          assert.equal(body.error, "无权访问该事项所属的 Bot，不能在任务里拍板", `${label} 403 来自 Bot 访问权`);
        }

        // 错误版本 / 不存在的事项：与正常请求完全相同的 403，零状态探测
        for (const probe of [{ answer: "x", version: 0 }, { answer: "x", version: item.version, itemUid: "item-nonexistent", botId: ids.botA }]) {
          const probeRes = await callRoute(probe);
          assert.equal(probeRes.status, 403, `${label} 探测请求同样 403`);
          assert.deepEqual(await probeRes.json(), body, `${label} 探测响应与正常 403 字节级一致`);
        }

        await expectPluginError(
          submitBotItemDecision(db, actor, { botId: ids.botA, itemUid: ids.itemA, version: item.version, picks: {}, note: "越权", via: { kind: "task", taskId: task.id, runId } }),
          403,
          "forbidden",
        );
        await expectPluginError(
          submitBotItemDecision(db, actor, { botId: ids.botA, itemUid: "item-nonexistent", version: 0, picks: {}, note: "越权", via: { kind: "task", taskId: task.id, runId } }),
          403,
          "forbidden",
        );

        const actionRes = await replyTaskBotItemAction(task.id, { version: item.version, answer: "越权" });
        assert.equal(actionRes.ok, false, `${label} Server Action 拒绝`);
        assert.equal(actionRes.ok ? undefined : actionRes.code, "forbidden");

        assert.equal(await db.orcaCommand.count(), before, `${label} 全部拒绝均不入队`);
      }
      // 方案反馈 / 方案拍板服务函数（BOT_LED 同样写入事项所属 Bot）：无授权统一 403，状态 / 事件 / 指令零写入
      for (const [label, actor] of [["项目管理员", actorOf("pairUser", ["pms:view", "orca:view"], "SELF")], ["任务创建人", actorOf("member", ["pms:view", "orca:view"], "SELF")], ["超管非所有者", actorOf("claimA", ["admin", "pms:view"], "ALL")]] as const) {
        const runBefore = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } });
        const eventsBefore = await db.taskOrcaEvent.count({ where: { runId } });
        const cmdsBefore = await db.orcaCommand.count();
        const taskBefore = await db.task.findUniqueOrThrow({ where: { id: task.id } });
        await expectPluginError(submitPlanFeedback(db, actor, task.id, { answers: [], extraFeedback: "越权反馈" }), 403, "forbidden");
        await expectPluginError(approvePlanAndDevelop(db, actor, task.id, {}), 403, "forbidden");
        const runAfter = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } });
        assert.equal(runAfter.status, runBefore.status, `${label} 反馈 / 拍板被拒后运行状态不变`);
        assert.equal(runAfter.statusText, runBefore.statusText, `${label} 状态文案不变`);
        assert.equal(await db.taskOrcaEvent.count({ where: { runId } }), eventsBefore, `${label} 零事件写入`);
        assert.equal(await db.orcaCommand.count(), cmdsBefore, `${label} 零指令入队`);
        assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status, taskBefore.status, `${label} 任务状态不变`);
      }
      const planDenied = await db.auditLog.findMany({ where: { entityType: "orca_bot", entityId: ids.botA, action: "denied", detail: { contains: "task_plan_" } } });
      assert.ok(planDenied.length >= 2, "方案反馈 / 拍板拒绝均写 denied 审计");

      // 逻辑项目任务装载器：无授权时事项编号 / 状态置空，授权后恢复
      const projectRowOf = async (actor: OrcaActor) => (await loadLogicalProjectTasks(db, actor, ids.logicalA)).tasks.find((t) => t.id === task.id);
      const ungrantedRow = await projectRowOf(actorOf("member", ["pms:view", "orca:view"], "SELF"));
      assert.ok(ungrantedRow?.botLink, "无授权仍保留 botLink 壳");
      assert.equal(ungrantedRow.botLink.itemNumber, null, "无授权事项编号置空");
      assert.equal(ungrantedRow.botLink.itemStatusKey, null, "无授权事项状态置空");

      const denied = await db.auditLog.findFirst({ where: { entityType: "orca_bot", entityId: ids.botA, action: "denied", detail: { contains: "无权访问事项所属 Bot" } } });
      assert.ok(denied, "拒绝写入 denied 审计");

      // 授权后：事项与拍板可见，回复成功入队
      await grantOrcaBot(db, ownerActor(), ids.botA, ids.member);
      try {
        await syncActorRole(db, actorOf("member", ["pms:view", "orca:view"], "SELF"));
        const grantedDto = await getTaskOrcaRun(db, actorOf("member", ["pms:view", "orca:view"], "SELF"), task.id);
        assert.equal(grantedDto?.botLed?.item?.uid, ids.itemA, "授权后看到事项");
        assert.ok(grantedDto?.botLed?.item?.decision, "授权后看到拍板原文");
        const itemNow = await db.orcaBotItem.findUniqueOrThrow({ where: { id: item.id } });
        currentUser = routeUserOf("member", ["pms:view", "orca:view"]);
        const beforeOk = await db.orcaCommand.count();
        const okRes = await callRoute({ answer: "授权后拍板", version: itemNow.version });
        assert.equal(okRes.status, 200, "授权后路由拍板成功");
        assert.ok((await db.orcaCommand.count()) > beforeOk, "授权后回复入队");

        const grantedRow = await projectRowOf(actorOf("member", ["pms:view", "orca:view"], "SELF"));
        assert.equal(grantedRow?.botLink?.itemNumber, 1, "授权后事项编号可见");
        assert.equal(typeof grantedRow?.botLink?.itemStatusKey, "string", "授权后事项状态可见");

        // 授权后方案反馈 / 拍板成功（拍板前先复位运行状态）
        const fb = await submitPlanFeedback(db, actorOf("member", ["pms:view", "orca:view"], "SELF"), task.id, { answers: [], extraFeedback: "授权后反馈" });
        assert.ok(fb.commandId, "授权后方案反馈入队");
        await db.taskOrcaRun.update({ where: { id: runId }, data: { status: "AWAITING_APPROVAL" } });
        await syncActorRole(db, ownerActor());
        const ap = await approvePlanAndDevelop(db, ownerActor(), task.id, {});
        assert.ok(ap.commandId, "所有者方案拍板入队");
        await db.taskOrcaRun.update({ where: { id: runId }, data: { status: "AWAITING_APPROVAL" } });
      } finally {
        await revokeOrcaBotGrant(db, ownerActor(), ids.botA, ids.member);
      }

      // Bot 所有者：读 + 写照常
      const ownerDto = await getTaskOrcaRun(db, ownerActor(), task.id);
      assert.equal(ownerDto?.botLed?.item?.uid, ids.itemA);
      const itemNow = await db.orcaBotItem.findUniqueOrThrow({ where: { id: item.id } });
      await syncActorRole(db, ownerActor());
      const ownerRes = await submitBotItemDecision(db, ownerActor(), { botId: ids.botA, itemUid: ids.itemA, version: itemNow.version, picks: {}, note: "所有者拍板", via: { kind: "task", taskId: task.id, runId } });
      assert.ok(ownerRes.commandId, "所有者拍板入队");
    } finally {
      currentUser = null;
      await db.projectMember.deleteMany({ where: { projectId: ids.project, userId: { in: [ids.pairUser, ids.otherUser] } } });
    }
  });

  it("R13-2 strict 模式单个 ASCII 字母 / 数字 Bot 名：紧贴中文按 ASCII 词界替换、词内与 URL 内不命中", async () => {
    const hidden = [{ botId: "b-x", name: "X", virtualUserId: null, aliases: ["Z"] }];
    assert.equal(redactBotIdentityText("来源会话由X发起，原名Z", hidden, { strict: true }), "来源会话由 Orca Bot 发起，原名 Orca Bot");
    assert.equal(redactBotIdentityText("由x发起", hidden, { strict: true }), "由 Orca Bot 发起", "不分大小写");
    assert.equal(
      redactBotIdentityText("Export 与 Fix 以及 Next，见 https://example.com/x/z", hidden, { strict: true }),
      "Export 与 Fix 以及 Next，见 https://example.com/x/z",
      "词内与 URL 内的单字母不替换",
    );

    const node = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: ids.nodeA } });
    const sync = (botName: string) =>
      ingestBridgeSyncV3(db, node, inventoryPayload("inst-qa-a", { machine: "OwnerNode", repoKey: "repo-alpha", projectKey: "github:acme/alpha", localPath: "/private/owner-alpha", botKey: "bot-alpha", botName }), new Date());
    await db.projectMember.create({ data: { projectId: ids.project, userId: ids.grantee, role: "member" } });
    await grantOrcaBot(db, ownerActor(), ids.botA, ids.grantee);
    try {
      await sync("Z");
      await sync("X");
      const { task } = await createOwnerDispatchedTask("QA R13 单字母 Bot 事件脱敏");
      const raw = "来源会话由X发起，原名Z，Export 与 Fix 不受影响";
      const batch = await buildTaskRunEventBatch(db, task.id, ids.project, "PLANNING", raw);
      const eventOf = (key: string) => batch.find((b) => b.userIds.includes(ids[key]))!.event;
      assert.equal(eventOf("owner").statusText, raw, "Bot 所有者收到原文");
      assert.equal(eventOf("grantee").statusText, raw, "被授权人收到原文");
      for (const key of ["member", "strangerAdmin"]) assert.equal(batch.some((b) => b.userIds.includes(ids[key])), false, `${key} 无权看到负责 Bot，不在接收人里（v5 负责人决定 A）`);
    } finally {
      await sync("AlphaBot");
      await db.auditLog.deleteMany({ where: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: ids.botA } });
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botA, granteeUserId: ids.grantee } });
      await db.projectMember.deleteMany({ where: { projectId: ids.project, userId: ids.grantee } });
    }
  });

  it("R13-3 Bot 详情 groupKey 按节点所有权：Bot 所有者但非节点接入人拿到哈希键，节点接入人保留原始键", async () => {
    const sessionBefore = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionA } });
    const botBefore = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.botA } });
    const suffix = Math.random().toString(36).slice(2, 8);
    const rawKey1 = `inst-qa-a:group:ws-r13-${suffix}`;
    const rawKey2 = `inst-qa-a:group:ws-r13-b-${suffix}`;
    const mkSession = async (orcaSessionId: string, groupKey: string, title: string) =>
      db.orcaSession.create({
        data: {
          sessionKey: `r13-${orcaSessionId}-${suffix}`,
          orcaSessionId,
          sessionKind: "workspace_agent",
          hostId: sessionBefore.hostId,
          botId: ids.botA,
          title,
          state: "waiting",
          chatKind: "group",
          groupKey,
        },
      });
    const g1a = await mkSession(`r13-g1a-${suffix}`, rawKey1, "群组一甲");
    const g1b = await mkSession(`r13-g1b-${suffix}`, rawKey1, "群组一乙");
    const g2 = await mkSession(`r13-g2-${suffix}`, rawKey2, "群组二");
    const granteeActor = actorOf("grantee", ["pms:view", "orca:view"], "ALL");
    const pActor = actorOf("pairUser", ["pms:view", "orca:view"], "ALL");
    await db.orcaBot.update({ where: { id: ids.botA }, data: { ownerUserId: ids.pairUser } });
    try {
      const assertMasked = async (actor: OrcaActor, label: string) => {
        const detail = await getV3Bot(db, actor, ids.botA);
        const json = JSON.stringify(detail);
        assert.equal(json.includes("inst-qa-a"), false, `${label} 响应全文不含 installationId`);
        assert.equal(json.includes(ids.nodeA), false, `${label} 响应全文不含 nodeId`);
        assert.equal(detail.chats.groups.length, 2, `${label} 分组数完整`);
        for (const g of detail.chats.groups) {
          assert.match(g.groupKey, /^grp_[0-9a-f]{12}$/, `${label} 分组键为短哈希`);
        }
        const sizes = detail.chats.groups.map((g) => g.members.length).sort();
        assert.deepEqual(sizes, [1, 2], `${label} 分组成员数完整`);
      };
      await assertMasked(pActor, "Bot 所有者（非节点接入人）");
      await grantOrcaBot(db, pActor, ids.botA, ids.grantee);
      await assertMasked(granteeActor, "被授权人");

      // 列表出口同规则：非节点接入人的行不含 nodeId / installationId / botKey
      const botKey = botBefore.botKey;
      for (const [label, actor] of [["Bot 所有者（非节点接入人）", pActor], ["被授权人", granteeActor]] as const) {
        const list = await listV3Bots(db, actor, {});
        const row = list.find((b) => b.id === ids.botA);
        assert.ok(row, `${label} 列表仍含该 Bot`);
        const json = JSON.stringify(row);
        assert.equal(json.includes(ids.nodeA), false, `${label} 列表行不含 nodeId`);
        assert.equal(json.includes("inst-qa-a"), false, `${label} 列表行不含 installationId`);
        assert.equal(json.includes(botKey), false, `${label} 列表行不含 botKey`);
        assert.equal(row.isOwner, label.startsWith("Bot 所有者"), `${label} isOwner 语义不变`);
      }

      // 节点接入人（经授权能访问该 Bot）：组内会话主机全部属于自己节点，保留原始键
      await grantOrcaBot(db, pActor, ids.botA, ids.owner);
      const ownerDetail = await getV3Bot(db, ownerActor(), ids.botA);
      assert.equal(ownerDetail.chats.groups.some((g) => g.groupKey === rawKey1), true, "节点接入人拿到原始分组键");
      assert.equal(ownerDetail.chats.groups.some((g) => g.groupKey === rawKey2), true);
      const ownerListRow = (await listV3Bots(db, ownerActor(), {})).find((b) => b.id === ids.botA);
      assert.equal(ownerListRow && "botKey" in ownerListRow && ownerListRow.botKey, botKey, "节点接入人列表行保留 botKey");
    } finally {
      await db.orcaBot.update({ where: { id: ids.botA }, data: { ownerUserId: botBefore.ownerUserId } });
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botA, granteeUserId: { in: [ids.grantee, ids.owner] } } });
      await db.orcaSession.deleteMany({ where: { id: { in: [g1a.id, g1b.id, g2.id] } } });
    }
  });

  it("R13-4 非 strict URL 跳过：userinfo / IPv6 / 逗号相连多名称的 URL 原样保留，句中逗号后的 Bot 名仍脱敏", () => {
    const h = [{ botId: "b-secret", name: "SecretBot", virtualUserId: null }];
    const red = (text: string) => redactBotIdentityText(text, h);
    for (const url of [
      "http://user@[2001:db8::1]:8080/SecretBot/api",
      "http://user:pass@[2001:db8::1]:8080/SecretBot/x",
      "http://[2001:db8::1]:8080/SecretBot",
      "https://example.com/v1/a,SecretBot,b/items",
      "https://example.com/v1/a,b,SecretBot/c",
      "https://example.com/v1/a,b,SecretBot,c",
      "https://example.com/v1/foo,SecretBot,bar.json",
      "https://example.com/v1/foo,SecretBot.json",
    ]) {
      assert.equal(red(url), url, `URL 原样保留：${url}`);
    }
    assert.equal(red("https://example.com/a,SecretBot"), "https://example.com/a,Orca Bot");
    assert.equal(red("https://example.com/a,b,SecretBot"), "https://example.com/a,b,Orca Bot");
    assert.equal(red("https://example.com/a,SecretBot。"), "https://example.com/a,Orca Bot。");
    assert.equal(red("https://example.com/a,SecretBot, 然后"), "https://example.com/a,Orca Bot, 然后");
    assert.equal(red("https://example.com/a,SecretBot,SecretBot"), "https://example.com/a,Orca Bot,Orca Bot");
    assert.equal(red("'https://example.com/a'SecretBot"), "'https://example.com/a'Orca Bot");
    assert.equal(red("联系 user@[2001:db8::1] 的 SecretBot"), "联系 user@[2001:db8::1] 的 Orca Bot", "无 scheme 不是 URL");
    assert.equal(red("邮箱 SecretBot@example.com"), "邮箱 Orca Bot@example.com", "邮箱形态保持既有行为");
    assert.equal(red("http://user@ SecretBot"), "http://user@ Orca Bot", "userinfo 后不跟主机则 URL 到 @ 为止");
  });
});

describe("3. 被授权人可读可写，授权管理仍仅所有者", () => {
  it("grantee 发消息/拍板/新话题成功且 canReply=true；不能管理授权；撤销后全部 404", async () => {
    const owner = actorOf("owner", ["orca:view", "orca:admin"], "ALL");
    const grantee = actorOf("grantee", ["orca:view"], "ALL");
    // 写锁内按数据库角色重新鉴权：先把合成 actor 的权限同步进 DB 角色
    await syncActorRole(db, grantee);
    await grantOrcaBot(db, owner, ids.botA, ids.grantee);

    const detail = await getSessionDetail(db, grantee, ids.sessionA);
    assert.equal(detail.canReply, true);
    const sent = await sendOrcaSessionMessage(db, grantee, ids.sessionA, { message: "被授权人续聊" });
    assert.ok(sent.commandId);
    const item = await db.orcaBotItem.findUniqueOrThrow({ where: { botId_uid: { botId: ids.botA, uid: ids.itemA } } });
    const reply = await replyOrcaBotItem(db, grantee, { botId: ids.botA, itemUid: ids.itemA, version: item.version, note: "按授权继续" });
    assert.ok(reply.commandId);
    const decision = await submitBotItemDecision(db, grantee, { botId: ids.botA, itemUid: ids.itemA, version: item.version, picks: {}, note: "再次确认", via: { kind: "admin" } });
    assert.ok(decision.commandId);
    const topic = await enqueueBotTopic(db, grantee, ids.botA, { subject: "授权新话题", body: "请处理授权范围事项" });
    assert.equal(topic.queued, true);

    await expectPluginError(listOrcaBotGrants(db, grantee, ids.botA), 403, "forbidden");
    await expectPluginError(grantOrcaBot(db, grantee, ids.botA, ids.otherUser), 403, "forbidden");
    await expectPluginError(revokeOrcaBotGrant(db, grantee, ids.botA, ids.otherUser), 403, "forbidden");

    await revokeOrcaBotGrant(db, owner, ids.botA, ids.grantee);
    await expectPluginError(sendOrcaSessionMessage(db, grantee, ids.sessionA, { message: " revoked " }), 404, "not_found");
    await expectPluginError(replyOrcaBotItem(db, grantee, { botId: ids.botA, itemUid: ids.itemA, version: item.version, note: "x" }), 404, "not_found");
    await expectPluginError(submitBotItemDecision(db, grantee, { botId: ids.botA, itemUid: ids.itemA, version: item.version, picks: {}, note: "x", via: { kind: "admin" } }), 404, "not_found");
    await expectPluginError(enqueueBotTopic(db, grantee, ids.botA, { subject: "x", body: "y" }), 404, "not_found");
    await expectPluginError(getSessionDetail(db, grantee, ids.sessionA), 404, "not_found");
  });
});

describe("5. bindLogicalProject 预检失败不产生任何绑定写入", () => {
  it("非项目管理者的资产所有者重绑既有绑定 → 403，绑定行字节级不变且有 denied 审计", async () => {
    const foreignBinding = await db.projectOrcaBinding.create({
      data: {
        projectId: ids.project,
        repoId: ids.repoB,
        isPrimary: false,
        targetBranch: "main",
        orcaProjectRefId: ids.logicalB,
        defaultHostSetupId: ids.setupB,
        hostPolicy: "PINNED",
        createdById: ids.owner,
      },
    });
    const beforeRow = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: foreignBinding.id } });
    const beforeJson = JSON.stringify(beforeRow);
    const foreign = actorOf("foreign", ["orca:view", "orca:admin", "pms:view"], "ALL");
    await expectPluginError(
      bindLogicalProject(db, foreign, ids.logicalB, {
        mode: "bind",
        oaProjectId: ids.project,
        defaultHostSetupId: ids.setupB,
        workMode: "WORKER_DIRECT",
      }),
      403,
      "forbidden",
    );
    const afterRow = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: foreignBinding.id } });
    assert.equal(JSON.stringify(afterRow), beforeJson, "403 时绑定行完全未变");
    const audit = await db.auditLog.findFirst({
      where: { entityType: "orca_binding", entityId: ids.project, action: "denied", userId: ids.foreign },
      orderBy: { createdAt: "desc" },
    });
    assert.ok(audit, "预检拒绝写入 denied 审计");
  });
});

describe("6. PMS 负责人/协作者指派不可经 Orca 或移入项目绕过", () => {
  it("非项目管理者 dispatchTaskToOrca → 403、负责人不变、无 run、有 denied；管理者仍可派单", async () => {
    const member = actorOf("member", ["pms:view", "orca:view", "orca:dispatch"], "SELF");
    const owner = actorOf("owner", ["pms:view", "orca:view", "orca:dispatch", "orca:admin"], "SELF");
    const serviceMember = { ...member, name: "member" };
    const task = await pms.createTask(db, serviceMember, ids.project, { title: "QA 派单权限任务" });
    // 本用例验证 PMS 负责人写 ACL；临时授权让成员通过新的 Bot 使用权前置过滤，触达原断言路径
    await grantOrcaBot(db, owner, ids.botA, ids.member);
    try {
      await assert.rejects(
        dispatchTaskToOrca(db, member, { taskId: task.id, hostSetupId: ids.setupA, executionMode: "PLAN_FIRST", startNow: false }),
        (e: unknown) => e instanceof OrcaPluginError && e.status === 403 && e.message === "仅项目管理者可安排任务负责人",
      );
      const unchanged = await db.task.findUniqueOrThrow({ where: { id: task.id } });
      assert.equal(unchanged.assigneeId, null);
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0, "403 前不得创建 run");
      assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: task.id, action: "denied", userId: ids.member } }), "派单越权审计存在");
    } finally {
      await revokeOrcaBotGrant(db, owner, ids.botA, ids.member);
    }

    const ok = await dispatchTaskToOrca(db, owner, { taskId: task.id, hostSetupId: ids.setupA, executionMode: "PLAN_FIRST", startNow: false });
    assert.ok(ok.runId, "项目管理者仍可派单");
    assert.ok((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, "管理者派单后负责人为 Orca 虚拟执行者");
  });

  it("非管理者把带负责人/协作者的独立任务移入项目 → PmsForbiddenError、任务不变、事务外审计；管理者可移动", async () => {
    const member = { ...actorOf("member", ["pms:view"], "SELF"), name: "member" };
    const owner = { ...actorOf("owner", ["pms:view"], "SELF"), name: "owner" };
    const assigned = await pms.createTask(db, member, null, { title: "独立-带负责人", assigneeId: ids.member });
    const collab = await pms.createTask(db, member, null, { title: "独立-带协作者", collaboratorIds: [ids.otherUser] });

    const move = (taskId: string) => pms.withPmsDenialAudit(member, () => db.$transaction((tx) => pms.moveTaskToProject(tx, member, taskId, ids.project)));
    await assert.rejects(move(assigned.id), (e: unknown) => e instanceof PmsForbiddenError && e.message === "仅项目管理者可安排任务负责人");
    await assert.rejects(move(collab.id), (e: unknown) => e instanceof PmsForbiddenError && e.message === "仅任务负责人或项目管理者可管理协作者");
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: assigned.id } })).projectId, null);
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: assigned.id } })).assigneeId, ids.member);
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: collab.id } })).projectId, null);
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: assigned.id, action: "denied", userId: ids.member } }));
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: collab.id, action: "denied", userId: ids.member } }));

    const managerTask = await pms.createTask(db, owner, null, { title: "管理者移动", assigneeId: ids.owner, collaboratorIds: [ids.member] });
    await pms.withPmsDenialAudit(owner, () => db.$transaction((tx) => pms.moveTaskToProject(tx, owner, managerTask.id, ids.project)));
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: managerTask.id } })).projectId, ids.project);
  });
});

describe("8. ingest 即建虚拟用户，通讯录授权入口可判定真实所有者", () => {
  it("新 bot ingest 创建/复用/同步虚拟用户；legacy ownerUserId=null 也按节点接入人显示 isOwner", async () => {
    const bot = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.botA } });
    assert.ok(bot.virtualUserId, "ingest 已回写 virtualUserId");
    const vu = await db.user.findUniqueOrThrow({ where: { id: bot.virtualUserId! }, include: { role: true } });
    assert.equal(vu.isBot, true);
    assert.equal(vu.role.key, "orca_bot");
    assert.match(vu.passwordHash, /^!orca-bot:/);

    const nodeA = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: ids.nodeA } });
    const renamedPayload = inventoryPayload("inst-qa-a", {
      machine: "OwnerNode",
      repoKey: "repo-alpha",
      projectKey: "github:acme/alpha",
      localPath: "/private/owner-alpha",
      botKey: "bot-alpha",
      botName: "AlphaBotRenamed",
    });
    await ingestBridgeSyncV3(db, nodeA, renamedPayload, new Date());
    const botAfter = await db.orcaBot.findUniqueOrThrow({ where: { id: ids.botA } });
    assert.equal(botAfter.virtualUserId, bot.virtualUserId, "重复 ingest 幂等复用虚拟用户");
    assert.equal((await db.user.findUniqueOrThrow({ where: { id: bot.virtualUserId! } })).name.includes("AlphaBotRenamed"), true, "重命名同步到虚拟用户");
    assert.equal((await db.orcaBotVirtualUser.findMany({ where: { botId: ids.botA } })).length, 1);

    await db.orcaBot.update({ where: { id: ids.botA }, data: { ownerUserId: null } });
    const contacts = await loadContactsOrcaBots(db, actorOf("owner", ["orca:view"], "ALL"));
    const row = contacts.find((x) => x.botId === ids.botA);
    assert.ok(row, "联系人 loader 不依赖 virtualUser 预存在过滤");
    assert.equal(row!.isOwner, true, "legacy ownerUserId=null 回退节点接入人");
    await db.orcaBot.update({ where: { id: ids.botA }, data: { ownerUserId: ids.owner } });
  });
});

describe("9. orca:view 用户可配对并只管理自己的节点", () => {
  it("issueBridgePairToken 成功；exchange 后归属本人；列表只含 own；他人 revoke 404；action wiring 为 orca:view", async () => {
    const pairUser = actorOf("pairUser", ["orca:view"], "ALL");
    const pair = await issueBridgePairToken(db, pairUser, { nodeName: "PairOwned", baseUrl: "http://oa.test" });
    assert.ok(pair.code);
    const exchanged = await exchangeBridgePairCode(db, { code: pair.code, nodeName: "PairOwned", platform: "darwin", bridgeVersion: "3.5.0" });
    const node = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: exchanged.nodeId } });
    assert.equal(node.createdById, ids.pairUser);

    const mine = await listBridgeNodesAndHosts(db, pairUser);
    assert.deepEqual(mine.nodes.map((n) => n.id), [node.id], "普通用户节点列表只含自己的节点");
    const ownerList = await listBridgeNodesAndHosts(db, actorOf("owner", ["orca:view"], "ALL"));
    assert.equal(ownerList.nodes.some((n) => n.id === node.id), false);
    await expectPluginError(revokeBridgeNode(db, actorOf("otherUser", ["orca:view", "orca:admin"], "ALL"), node.id), 404, "not_found");

    const src = readFileSync(new URL("../../src/app/(app)/orca/actions.ts", import.meta.url), "utf8");
    const issueFn = src.slice(src.indexOf("export async function issuePairCodeAction"), src.indexOf("export async function revokeNodeAction"));
    assert.ok(issueFn.includes('runAction("orca:view"'), "配对 Server Action 不再要求 orca:admin");
    const revokeFn = src.slice(src.indexOf("export async function revokeNodeAction"), src.indexOf("export async function unbindRepoFromProjectAction"));
    assert.ok(revokeFn.includes('runAction("orca:view"'), "吊销节点 Server Action 不再要求 orca:admin");
  });
});

describe("12. 无主节点并发认领只允许一个成功", () => {
  it("两个超管 Promise.allSettled：一成功一 409 already_claimed；已有 owner 的 Bot 不被改写", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    const orphan = await db.orcaBridgeNode.create({ data: { name: `orphan-${suffix}`, tokenHash: `orphan-h-${suffix}`, tokenPrefix: `oa_orphan_${suffix}`, createdById: null } });
    const host = await db.orcaHost.create({ data: { hostKey: `${orphan.id}:local`, nodeId: orphan.id, orcaHostId: "local", name: "orphan-host" } });
    const unownedBot = await db.orcaBot.create({ data: { botKey: `unowned-${suffix}`, orcaBotId: `unowned-${suffix}`, name: "Unowned", hostId: host.id, ownerUserId: null } });
    const ownedBot = await db.orcaBot.create({ data: { botKey: `owned-${suffix}`, orcaBotId: `owned-${suffix}`, name: "Owned", hostId: host.id, ownerUserId: ids.foreign } });
    const a = actorOf("claimA", ["admin"], "ALL");
    const b = actorOf("claimB", ["admin"], "ALL");
    const results = await Promise.allSettled([claimOrphanBridgeNode(db, a, orphan.id), claimOrphanBridgeNode(db, b, orphan.id)]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1, JSON.stringify(results));
    const rejected = results.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
    assert.ok(rejected, "另一认领必须失败");
    assert.ok(rejected.reason instanceof OrcaPluginError);
    assert.equal(rejected.reason.status, 409);
    assert.equal(rejected.reason.code, "already_claimed");
    const winnerId = results[0].status === "fulfilled" ? ids.claimA : ids.claimB;
    assert.equal((await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: orphan.id } })).createdById, winnerId);
    assert.equal((await db.orcaBot.findUniqueOrThrow({ where: { id: unownedBot.id } })).ownerUserId, winnerId);
    assert.equal((await db.orcaBot.findUniqueOrThrow({ where: { id: ownedBot.id } })).ownerUserId, ids.foreign, "既有 owner 的 Bot 不被覆盖");
  });
});
