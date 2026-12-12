// OA × Orca v5 Phase 1 QA round-1 修复回归：所有权脱敏、授权可写、绑定原子性、
// PMS 指派拦截、ingest 虚拟用户、节点配对与无主节点竞态认领。
import "./setup-db";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { bindLogicalProject, enqueueBotTopic } from "@/lib/orca/v3/write-actions";
import { getProjectOrcaSummary, getSessionDetail, listBridgeNodesAndHosts, setProjectBots, updateProjectBindingPolicy } from "@/lib/orca/service";
import { resolveProjectOrcaTab } from "@/lib/orca/types";
import { stripInternalHostsDeep } from "@/lib/orca/remotes";
import { claimOrphanBridgeNode, grantOrcaBot, listOrcaBotGrants, revokeOrcaBotGrant } from "@/lib/orca/ownership";
import { replyOrcaBotItem, sendOrcaSessionMessage, submitBotItemDecision } from "@/lib/orca/session-chat";
import { loadContactsOrcaBots } from "@/lib/orca/contacts";
import { exchangeBridgePairCode, issueBridgePairToken, revokeBridgeNode } from "@/lib/orca/bridge";
import { dispatchTaskToOrca } from "@/lib/orca/task-loop";
import * as pms from "@/lib/pms/service";
import { PmsForbiddenError } from "@/lib/pms/access";

const ids: Record<string, string> = {};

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

describe("3. 被授权人可读可写，授权管理仍仅所有者", () => {
  it("grantee 发消息/拍板/新话题成功且 canReply=true；不能管理授权；撤销后全部 404", async () => {
    const owner = actorOf("owner", ["orca:view", "orca:admin"], "ALL");
    const grantee = actorOf("grantee", ["orca:view"], "ALL");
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
    await assert.rejects(
      dispatchTaskToOrca(db, member, { taskId: task.id, hostSetupId: ids.setupA, executionMode: "PLAN_FIRST", startNow: false }),
      (e: unknown) => e instanceof OrcaPluginError && e.status === 403 && e.message === "仅项目管理者可安排任务负责人",
    );
    const unchanged = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(unchanged.assigneeId, null);
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0, "403 前不得创建 run");
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "task", entityId: task.id, action: "denied", userId: ids.member } }), "派单越权审计存在");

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
