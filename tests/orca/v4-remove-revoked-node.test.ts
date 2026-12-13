// 已撤销 Orca Bridge 节点「移除记录」的事务清理、阻断与跨节点隔离回归
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { removeRevokedBridgeNode } from "@/lib/orca/bridge";
import { syncActorRole } from "./actor-role";
import { bindRepoToProject, updateProjectBindingPolicy } from "@/lib/orca/service";
import { bindLogicalProject } from "@/lib/orca/v3/write-actions";
import { foldLegacyViews, moveRepo } from "@/lib/orca/v3/legacy-fold";
import { resolveDispatchHostSetup } from "@/lib/orca/v3/dispatch-host";
import { reconcileAndPersistProjects } from "@/lib/orca/v3/projects";
import { withOrcaWriteTransaction } from "@/lib/orca/v3/tx";
import { setSessionSharedProject } from "@/lib/orca/service";
import { OrcaPluginError } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { dispatchTaskToOrca } from "@/lib/orca/task-loop";
import { getProjectOrcaDispatchOptions } from "@/lib/orca/virtual-user";
import { defaultOrcaDraftConfig, orcaDraftChosenHost, orcaDraftInheritedPushRemote, orcaDraftInheritedPushRemoteMissing, orcaDraftPushRemoteOverride, orcaDraftShowsPushRemotePicker, orcaDraftWithHost } from "@/lib/orca/dispatch-draft";
import { listV3Bots } from "@/lib/orca/v3/bots-view";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { listOrcaLinksForTask } from "@/lib/orca/v3/task-links";
import { loadOrcaUsage } from "@/lib/orca/v3/usage-view";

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

let getNodesRoute: typeof import("@/app/api/orca/nodes/route").GET;
let getOverviewRoute: typeof import("@/app/api/orca/overview/route").GET;

function makeUser(id: string, name: string, permissions: string[], superAdmin = false): CurrentUser {
  return {
    id,
    name,
    email: `${id}@remove-node.test`,
    avatarColor: "#334155",
    title: null,
    roleKey: superAdmin ? "admin" : "member",
    roleName: superAdmin ? "超级管理员" : "普通成员",
    roles: [],
    departmentId: null,
    departmentName: null,
    permissions,
    dataScopes: { ...ALL_DATA_SCOPES, pms: superAdmin ? "ALL" : "SELF" },
    superAdmin,
    railPins: [],
    railOrder: [],
  } as CurrentUser;
}

async function expectPluginError(promise: Promise<unknown>, status: number, code: string): Promise<OrcaPluginError> {
  const err = await promise.then(
    () => null,
    (e: unknown) => e,
  );
  assert.ok(err instanceof OrcaPluginError, `期望 OrcaPluginError，实际 ${String(err)}`);
  assert.equal(err.status, status);
  assert.equal(err.code, code);
  return err;
}

describe("移除已撤销 Orca Bridge 节点记录", () => {
  const suffix = Math.random().toString(36).slice(2, 8);
  let adminDbId: string;
  let memberDbId: string;
  let roleId: string;
  let admin: CurrentUser;
  let member: CurrentUser;
  let projectSeq = 0;
  let taskSeq = 0;

  before(async () => {
    ({ GET: getNodesRoute } = await import("@/app/api/orca/nodes/route"));
    ({ GET: getOverviewRoute } = await import("@/app/api/orca/overview/route"));

    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
    const role = await db.role.create({
      data: { key: `rmnode-${suffix}`, name: "rmnode", permissions: JSON.stringify(["orca:view", "pms:view"]), permVersion: 2 },
    });
    roleId = role.id;
    const adminRow = await db.user.create({ data: { email: `rm-admin-${suffix}@oa.test`, name: "Orca管理员", passwordHash: "h", roleId } });
    const memberRow = await db.user.create({ data: { email: `rm-member-${suffix}@oa.test`, name: "普通成员", passwordHash: "h", roleId } });
    adminDbId = adminRow.id;
    memberDbId = memberRow.id;
    admin = makeUser(adminDbId, "Orca管理员", ["admin", "orca:admin", "orca:view", "pms:view", "pms:manage"], true);
    member = makeUser(memberDbId, "普通成员", ["orca:view", "pms:view"], false);
    currentUser = admin;
  });

  async function createNode(tag: string, enabled: boolean, ownerId: string = adminDbId) {
    return db.orcaBridgeNode.create({
      data: {
        name: `Node-${tag}-${suffix}`,
        tokenHash: `secret-hash-${tag}-${suffix}`,
        tokenPrefix: `secret-prefix-${tag}-${suffix}`,
        platform: "darwin",
        bridgeVersion: "3.5.0",
        enabled,
        createdById: ownerId,
      },
    });
  }

  async function createProjectAndTask(tag: string) {
    projectSeq += 1;
    taskSeq += 1;
    const project = await db.project.create({
      data: {
        code: `RM${suffix.slice(0, 3).toUpperCase()}${projectSeq}`,
        name: `移除节点测试项目-${tag}-${suffix}`,
        ownerId: adminDbId,
        members: { create: [{ userId: adminDbId, role: "owner" }] },
      },
    });
    const task = await db.task.create({
      data: { projectId: project.id, no: taskSeq, title: `移除节点测试任务-${tag}`, reporterId: adminDbId },
    });
    return { project, task };
  }

  async function createHost(nodeId: string, tag: string) {
    return db.orcaHost.create({
      data: {
        hostKey: `${nodeId}:local`,
        nodeId,
        orcaHostId: "local",
        name: `Host-${tag}-${suffix}`,
        kind: "local",
        platform: "darwin",
        online: true,
      },
    });
  }

  async function createPairToken(nodeId: string, tag: string) {
    return db.orcaBridgePairToken.create({
      data: {
        tokenHash: `pair-hash-${tag}-${suffix}`,
        tokenPrefix: `pair-prefix-${tag}-${suffix}`,
        createdById: adminDbId,
        expiresAt: new Date(Date.now() + 60_000),
        consumedAt: new Date(),
        consumedNodeId: nodeId,
      },
    });
  }

  async function createCoreAssets(nodeId: string, tag: string) {
    const host = await createHost(nodeId, tag);
    const repo = await db.orcaRepo.create({
      data: {
        repoKey: `${nodeId}:repo-${tag}`,
        hostId: host.id,
        orcaRepoId: `repo-${tag}-${suffix}`,
        displayName: `Repo-${tag}-${suffix}`,
        localPath: `/tmp/${tag}-${suffix}`,
      },
    });
    const bot = await db.orcaBot.create({
      data: {
        botKey: `${nodeId}:bot-${tag}`,
        hostId: host.id,
        orcaBotId: `bot-${tag}-${suffix}`,
        name: `Bot-${tag}-${suffix}`,
        agent: "codex",
      },
    });
    const session = await db.orcaSession.create({
      data: {
        sessionKey: `${nodeId}:session-${tag}`,
        hostId: host.id,
        botId: bot.id,
        repoId: repo.id,
        orcaSessionId: `session-${tag}-${suffix}`,
        title: `Session-${tag}-${suffix}`,
        state: "waiting",
      },
    });
    const command = await db.orcaCommand.create({
      data: { nodeId, hostId: host.id, commandType: "session.send_message", payloadJson: "{}", status: "SUCCEEDED" },
    });
    return { host, repo, bot, session, command };
  }

  async function createRemovalCandidate(tag: string) {
    const node = await createNode(tag, false);
    const assets = await createCoreAssets(node.id, tag);
    const entry = await db.orcaSessionEntry.create({
      data: {
        sessionId: assets.session.id,
        seq: 0,
        fingerprint: `fp-${tag}-${suffix}`,
        kind: "message",
        role: "assistant",
        content: `候选会话-${tag}`,
      },
    });
    const pairToken = await createPairToken(node.id, tag);
    const instance = await db.orcaInstance.create({
      data: {
        installationId: `inst-${tag}-${suffix}`,
        name: `Inst-${tag}-${suffix}`,
        authority: "bridge",
        nodeId: node.id,
        legacyHostId: assets.host.id,
      },
    });
    return { node, ...assets, entry, pairToken, instance };
  }

  async function snapshotRemovalCandidate(candidate: Awaited<ReturnType<typeof createRemovalCandidate>>) {
    return {
      node: await db.orcaBridgeNode.findUnique({ where: { id: candidate.node.id } }),
      host: await db.orcaHost.findUnique({ where: { id: candidate.host.id } }),
      repo: await db.orcaRepo.findUnique({ where: { id: candidate.repo.id } }),
      bot: await db.orcaBot.findUnique({ where: { id: candidate.bot.id } }),
      session: await db.orcaSession.findUnique({ where: { id: candidate.session.id } }),
      entries: await db.orcaSessionEntry.findMany({
        where: { sessionId: candidate.session.id },
        orderBy: [{ seq: "asc" }, { id: "asc" }],
      }),
      commands: await db.orcaCommand.findMany({
        where: { nodeId: candidate.node.id },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
      pairToken: await db.orcaBridgePairToken.findUnique({ where: { id: candidate.pairToken.id } }),
      instance: await db.orcaInstance.findUnique({ where: { id: candidate.instance.id } }),
    };
  }

  it("插件停用时返回 403 plugin_disabled 且节点仍保留", async () => {
    const node = await createNode("disabled", false);
    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    try {
      await expectPluginError(removeRevokedBridgeNode(db, admin, node.id), 403, "plugin_disabled");
    } finally {
      await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
    }
    assert.ok(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }));
  });

  it("普通成员（非接入人）返回 404 not_found，写入 denied 审计且节点仍保留", async () => {
    const node = await createNode("member-denied", false);
    await expectPluginError(removeRevokedBridgeNode(db, member, node.id), 404, "not_found");
    const denied = await db.auditLog.findFirst({
      where: { action: "denied", entityType: "orca_bridge", entityId: node.id, userId: memberDbId },
    });
    assert.ok(denied);
    assert.ok(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }));
  });

  it("节点仍处于启用状态时返回 409 node_enabled", async () => {
    const node = await createNode("enabled", true);
    const host = await createHost(node.id, "enabled");
    const err = await expectPluginError(removeRevokedBridgeNode(db, admin, node.id), 409, "node_enabled");
    assert.match(err.message, /请先撤销该节点接入后再移除记录/);
    assert.ok(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }));
    assert.ok(await db.orcaHost.findUnique({ where: { id: host.id } }));
  });

  it("未知节点返回 404 not_found", async () => {
    await expectPluginError(removeRevokedBridgeNode(db, admin, `missing-${suffix}`), 404, "not_found");
  });

  it("项目绑定与任务研发记录引用时返回 409 node_in_use，且任何事物都不变", async () => {
    const node = await createNode("blocked", false);
    const { host, repo, bot, command } = await createCoreAssets(node.id, "blocked");
    const pairToken = await createPairToken(node.id, "blocked");
    const instance = await db.orcaInstance.create({
      data: { installationId: `inst-blocked-${suffix}`, name: `BlockedInst-${suffix}`, authority: "bridge", nodeId: node.id, legacyHostId: host.id },
    });
    const { project, task } = await createProjectAndTask("blocked");
    const binding = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: repo.id, isPrimary: true } });
    const run = await db.taskOrcaRun.create({
      data: { taskId: task.id, projectId: project.id, targetRepoId: repo.id, assignedBotId: bot.id, baseBranch: "main", status: "QUEUED" },
    });

    const err = await expectPluginError(removeRevokedBridgeNode(db, admin, node.id), 409, "node_in_use");
    assert.match(err.message, /项目仓库绑定 1 个/);
    assert.match(err.message, /任务研发记录 1 条/);

    assert.ok(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }));
    assert.ok(await db.orcaHost.findUnique({ where: { id: host.id } }));
    assert.ok(await db.orcaRepo.findUnique({ where: { id: repo.id } }));
    assert.ok(await db.orcaBot.findUnique({ where: { id: bot.id } }));
    assert.ok(await db.orcaCommand.findUnique({ where: { id: command.id } }));
    assert.ok(await db.projectOrcaBinding.findUnique({ where: { id: binding.id } }));
    assert.ok(await db.taskOrcaRun.findUnique({ where: { id: run.id } }));
    assert.equal((await db.orcaBridgePairToken.findUniqueOrThrow({ where: { id: pairToken.id } })).consumedNodeId, node.id);
    assert.equal((await db.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } })).nodeId, node.id);
    assert.equal((await db.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } })).legacyHostId, host.id);
  });

  it("未结束的 QUEUED/CLAIMED/RUNNING 指令会阻断移除，且任何事物都不变", async () => {
    for (const status of ["QUEUED", "CLAIMED", "RUNNING"] as const) {
      const tag = `cmd-${status.toLowerCase()}`;
      const candidate = await createRemovalCandidate(tag);
      const targetNode = await createNode(`${tag}-target`, true);
      const targetInstance = await db.orcaInstance.create({
        data: { installationId: `inst-${tag}-target-${suffix}`, name: `Target-${tag}-${suffix}`, authority: "bridge", nodeId: targetNode.id },
      });
      await db.orcaCommand.update({
        where: { id: candidate.command.id },
        data: { status, targetInstanceId: targetInstance.id },
      });
      const before = await snapshotRemovalCandidate(candidate);

      const err = await expectPluginError(removeRevokedBridgeNode(db, admin, candidate.node.id), 409, "node_in_use");
      assert.match(err.message, /未结束的指令 1 条/);
      assert.deepEqual(await snapshotRemovalCandidate(candidate), before);
    }
  });

  it("旧会话被任务关联时返回 409 node_in_use，且关联和节点资产都不变", async () => {
    const candidate = await createRemovalCandidate("task-link-session");
    const { project, task } = await createProjectAndTask("task-link-session");
    const link = await db.orcaTaskLink.create({
      data: {
        taskId: task.id,
        projectId: project.id,
        sessionId: candidate.session.id,
        source: "task_drawer",
        createdById: adminDbId,
      },
    });
    const beforeGraph = await snapshotRemovalCandidate(candidate);
    const beforeLink = await db.orcaTaskLink.findUniqueOrThrow({ where: { id: link.id } });

    const err = await expectPluginError(removeRevokedBridgeNode(db, admin, candidate.node.id), 409, "node_in_use");
    assert.match(err.message, /任务关联 1 条/);
    assert.deepEqual(await snapshotRemovalCandidate(candidate), beforeGraph);
    assert.deepEqual(await db.orcaTaskLink.findUniqueOrThrow({ where: { id: link.id } }), beforeLink);
  });

  it("新节点任务研发记录引用旧会话时返回 409 node_in_use，且记录和节点资产都不变", async () => {
    const candidate = await createRemovalCandidate("run-source-session");
    const targetNode = await createNode("run-source-target", true);
    const targetAssets = await createCoreAssets(targetNode.id, "run-source-target");
    const { project, task } = await createProjectAndTask("run-source-session");
    const run = await db.taskOrcaRun.create({
      data: {
        taskId: task.id,
        projectId: project.id,
        targetRepoId: targetAssets.repo.id,
        assignedBotId: targetAssets.bot.id,
        sourceSessionId: candidate.session.id,
        baseBranch: "main",
        status: "QUEUED",
      },
    });
    const beforeGraph = await snapshotRemovalCandidate(candidate);
    const beforeRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });

    const err = await expectPluginError(removeRevokedBridgeNode(db, admin, candidate.node.id), 409, "node_in_use");
    assert.match(err.message, /任务研发记录 1 条/);
    assert.deepEqual(await snapshotRemovalCandidate(candidate), beforeGraph);
    assert.deepEqual(await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } }), beforeRun);
  });

  it("成功移除已撤销节点：级联清理旧资产、保留真实实例身份且绝不影响同机重新配对的新节点", async () => {
    const n1 = await createNode("old", false);
    const n2Seed = await createNode("new", true);
    const n2 = await db.orcaBridgeNode.update({ where: { id: n2Seed.id }, data: { name: n1.name } });
    assert.equal(n2.platform, n1.platform);
    const oldAssets = await createCoreAssets(n1.id, "old");
    const oldCommand2 = await db.orcaCommand.create({ data: { nodeId: n1.id, commandType: "task.cancel_requested", payloadJson: "{}", status: "FAILED" } });
    const oldEntry = await db.orcaSessionEntry.create({
      data: { sessionId: oldAssets.session.id, seq: 0, fingerprint: `fp-old-${suffix}`, kind: "message", role: "assistant", content: "旧会话正文" },
    });
    const oldItem = await db.orcaBotItem.create({
      data: { botId: oldAssets.bot.id, uid: `item-old-${suffix}`, number: 1, title: "旧 Bot 工作项", status: "in_progress", version: 1 },
    });
    const oldBotUser = await db.user.create({
      data: { email: `rm-old-bot-${suffix}@oa.test`, name: `旧Bot虚拟账号-${suffix}`, passwordHash: "h", roleId, isBot: true, active: true },
    });
    await db.orcaBotVirtualUser.create({ data: { botId: oldAssets.bot.id, userId: oldBotUser.id } });
    const oldPairToken = await createPairToken(n1.id, "old");
    const i1 = await db.orcaInstance.create({
      data: {
        installationId: `inst-old-${suffix}`,
        name: `OldMachine-${suffix}`,
        platform: "darwin",
        authority: "bridge",
        nodeId: n1.id,
        legacyHostId: oldAssets.host.id,
      },
    });
    const i1Setup = await db.orcaHostSetup.create({
      data: {
        instanceId: i1.id,
        legacyRepoId: oldAssets.repo.id,
        orcaRepoId: `setup-old-${suffix}`,
        displayName: `OldSetup-${suffix}`,
        kind: "git",
      },
    });
    const peerInstance = await db.orcaInstance.create({
      data: { installationId: `peer-view:${n1.id}:env-1`, name: `PeerView-${suffix}`, authority: "peer_view" },
    });
    const peerSetup = await db.orcaHostSetup.create({
      data: { instanceId: peerInstance.id, orcaRepoId: `peer-setup-${suffix}`, displayName: `PeerSetup-${suffix}`, kind: "git" },
    });

    const { project, task } = await createProjectAndTask("main");

    const newAssets = await createCoreAssets(n2.id, "new");
    const newPairToken = await createPairToken(n2.id, "new");
    const i2 = await db.orcaInstance.create({
      data: {
        installationId: `inst-new-${suffix}`,
        name: `NewMachine-${suffix}`,
        platform: "darwin",
        authority: "bridge",
        nodeId: n2.id,
        legacyHostId: newAssets.host.id,
      },
    });
    const i2Setup = await db.orcaHostSetup.create({
      data: {
        instanceId: i2.id,
        legacyRepoId: newAssets.repo.id,
        orcaRepoId: `setup-new-${suffix}`,
        displayName: `NewSetup-${suffix}`,
        kind: "git",
      },
    });
    const newBinding = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: newAssets.repo.id, isPrimary: false } });

    const beforeN2 = {
      node: await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: n2.id } }),
      host: await db.orcaHost.findUniqueOrThrow({ where: { id: newAssets.host.id } }),
      repo: await db.orcaRepo.findUniqueOrThrow({ where: { id: newAssets.repo.id } }),
      bot: await db.orcaBot.findUniqueOrThrow({ where: { id: newAssets.bot.id } }),
      session: await db.orcaSession.findUniqueOrThrow({ where: { id: newAssets.session.id } }),
      command: await db.orcaCommand.findUniqueOrThrow({ where: { id: newAssets.command.id } }),
      pairToken: await db.orcaBridgePairToken.findUniqueOrThrow({ where: { id: newPairToken.id } }),
      instance: await db.orcaInstance.findUniqueOrThrow({ where: { id: i2.id } }),
      setup: await db.orcaHostSetup.findUniqueOrThrow({ where: { id: i2Setup.id } }),
      binding: await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: newBinding.id } }),
    };

    const result = await removeRevokedBridgeNode(db, admin, n1.id);
    assert.deepEqual(result, { nodeId: n1.id, nodeName: n1.name });

    assert.equal(await db.orcaBridgeNode.findUnique({ where: { id: n1.id } }), null);
    assert.equal(await db.orcaHost.findUnique({ where: { id: oldAssets.host.id } }), null);
    assert.equal(await db.orcaRepo.findUnique({ where: { id: oldAssets.repo.id } }), null);
    assert.equal(await db.orcaBot.findUnique({ where: { id: oldAssets.bot.id } }), null);
    assert.equal(await db.orcaBotItem.findUnique({ where: { id: oldItem.id } }), null);
    assert.equal(await db.orcaSession.findUnique({ where: { id: oldAssets.session.id } }), null);
    assert.equal(await db.orcaSessionEntry.findUnique({ where: { id: oldEntry.id } }), null);
    assert.equal(await db.orcaCommand.findUnique({ where: { id: oldAssets.command.id } }), null);
    assert.equal(await db.orcaCommand.findUnique({ where: { id: oldCommand2.id } }), null);

    const oldPairAfter = await db.orcaBridgePairToken.findUniqueOrThrow({ where: { id: oldPairToken.id } });
    assert.equal(oldPairAfter.consumedNodeId, null);
    const i1After = await db.orcaInstance.findUniqueOrThrow({ where: { id: i1.id } });
    assert.equal(i1After.nodeId, null);
    assert.equal(i1After.legacyHostId, null);
    const i1SetupAfter = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: i1Setup.id } });
    assert.equal(i1SetupAfter.legacyRepoId, null);
    assert.equal(await db.orcaInstance.findUnique({ where: { id: peerInstance.id } }), null);
    assert.equal(await db.orcaHostSetup.findUnique({ where: { id: peerSetup.id } }), null);

    assert.equal((await db.user.findUniqueOrThrow({ where: { id: oldBotUser.id } })).active, false);

    assert.deepEqual(await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: n2.id } }), beforeN2.node);
    assert.deepEqual(await db.orcaHost.findUniqueOrThrow({ where: { id: newAssets.host.id } }), beforeN2.host);
    assert.deepEqual(await db.orcaRepo.findUniqueOrThrow({ where: { id: newAssets.repo.id } }), beforeN2.repo);
    assert.deepEqual(await db.orcaBot.findUniqueOrThrow({ where: { id: newAssets.bot.id } }), beforeN2.bot);
    assert.deepEqual(await db.orcaSession.findUniqueOrThrow({ where: { id: newAssets.session.id } }), beforeN2.session);
    assert.deepEqual(await db.orcaCommand.findUniqueOrThrow({ where: { id: newAssets.command.id } }), beforeN2.command);
    assert.deepEqual(await db.orcaBridgePairToken.findUniqueOrThrow({ where: { id: newPairToken.id } }), beforeN2.pairToken);
    assert.deepEqual(await db.orcaInstance.findUniqueOrThrow({ where: { id: i2.id } }), beforeN2.instance);
    assert.deepEqual(await db.orcaHostSetup.findUniqueOrThrow({ where: { id: i2Setup.id } }), beforeN2.setup);
    assert.deepEqual(await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: newBinding.id } }), beforeN2.binding);

    const removeAudit = await db.auditLog.findFirst({
      where: { action: "remove", entityType: "orca_bridge", entityId: n1.id, userId: adminDbId },
      orderBy: { createdAt: "desc" },
    });
    assert.ok(removeAudit);
    assert.match(removeAudit.detail ?? "", new RegExp(n1.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal((removeAudit.detail ?? "").includes(n1.tokenHash), false);
    assert.equal((removeAudit.detail ?? "").includes(n1.tokenPrefix), false);

    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA foreign_key_check"), []);

    currentUser = admin;
    const nodesRes = await getNodesRoute();
    assert.equal(nodesRes.status, 200);
    const nodesBody = (await nodesRes.json()) as { nodes: { id: string }[]; hosts: { nodeId: string }[] };
    assert.ok(nodesBody.nodes.some((n) => n.id === n2.id));
    assert.equal(nodesBody.nodes.some((n) => n.id === n1.id), false);
    assert.equal(nodesBody.hosts.some((h) => h.nodeId === n1.id), false);

    const overviewRes = await getOverviewRoute();
    assert.equal(overviewRes.status, 200);
    assert.equal(((await overviewRes.json()) as { mode?: string }).mode, "admin");

    await listV3Bots(db, admin);
    await listV3Sessions(db, admin, {});
    await loadOrcaUsage(db, admin);
    await listOrcaLinksForTask(db, admin, task.id);

    const n3 = await createNode("repaired", true);
    await ingestBridgeSyncV3(db, n3, {
      protocolVersion: 3,
      bridgeVersion: "3.5.0",
      platform: "darwin",
      syncedAt: new Date().toISOString(),
      layer: "inventory",
      instance: {
        installationId: `inst-old-${suffix}`,
        runtimeId: `runtime-repaired-${suffix}`,
        name: `RepairedMachine-${suffix}`,
        platform: "darwin",
        agents: [],
      },
      complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
      peers: [],
      setups: [],
      worktrees: [],
      bots: [],
      automations: [],
      runs: [],
      workers: [],
      sessions: [],
      usage: [],
      ports: [],
    } as never, new Date());
    assert.equal((await db.orcaInstance.findUniqueOrThrow({ where: { id: i1.id } })).nodeId, n3.id);
  });

  it("共享会话与移除节点并发时结果必居其一，绝不出现共享成功但会话被删", async () => {
    async function runAfterHops<T>(fn: () => Promise<T>, hops: number): Promise<T> {
      for (let hop = 0; hop < hops; hop += 1) {
        if (hop % 2 === 0) await Promise.resolve();
        else await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return fn();
    }

    let shareWon = 0;
    let removeWon = 0;
    for (let i = 0; i < 32; i += 1) {
      const tag = `race-${i}`;
      const node = await createNode(tag, false);
      const host = await createHost(node.id, tag);
      const session = await db.orcaSession.create({
        data: {
          sessionKey: `${node.id}:session-${tag}`,
          hostId: host.id,
          orcaSessionId: `session-${tag}-${suffix}`,
          title: `Race-${tag}-${suffix}`,
          state: "waiting",
        },
      });
      const entry = await db.orcaSessionEntry.create({
        data: {
          sessionId: session.id,
          seq: 0,
          fingerprint: `fp-${tag}-${suffix}`,
          kind: "message",
          role: "assistant",
          content: "并发竞态会话正文",
        },
      });
      const { project } = await createProjectAndTask(tag);

      const share = () => runAfterHops(() => setSessionSharedProject(db, admin, session.id, project.id), i % 4);
      const remove = () => runAfterHops(() => removeRevokedBridgeNode(db, admin, node.id), (i + 1) % 4);
      let sharePromise: Promise<unknown>;
      let removePromise: Promise<unknown>;
      if (i % 2 === 0) {
        sharePromise = share();
        removePromise = remove();
      } else {
        removePromise = remove();
        sharePromise = share();
      }
      const [shareResult, removeResult] = await Promise.allSettled([sharePromise, removePromise]);

      if (shareResult.status === "fulfilled") {
        shareWon += 1;
        assert.equal(removeResult.status, "rejected", `第 ${i} 轮：共享成功后移除必须被拒绝`);
        if (removeResult.status === "rejected") {
          assert.ok(removeResult.reason instanceof OrcaPluginError, `第 ${i} 轮移除错误类型`);
          assert.equal((removeResult.reason as OrcaPluginError).status, 409);
          assert.equal((removeResult.reason as OrcaPluginError).code, "node_in_use");
        }
        const sessionAfter = await db.orcaSession.findUniqueOrThrow({ where: { id: session.id } });
        assert.equal(sessionAfter.sharedProjectId, project.id);
        assert.ok(await db.orcaSessionEntry.findUnique({ where: { id: entry.id } }));
        assert.ok(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }));
      } else {
        removeWon += 1;
        assert.ok(shareResult.reason instanceof OrcaPluginError, `第 ${i} 轮共享错误类型`);
        assert.equal((shareResult.reason as OrcaPluginError).status, 404);
        assert.equal((shareResult.reason as OrcaPluginError).code, "not_found");
        assert.equal(removeResult.status, "fulfilled", `第 ${i} 轮：共享 404 时移除必须成功`);
        assert.equal(await db.orcaSession.findUnique({ where: { id: session.id } }), null);
        assert.equal(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }), null);
      }
    }
    console.log(`[v4-remove-revoked-node] 并发结果：共享先完成 ${shareWon} 次，移除先完成 ${removeWon} 次`);
  });

  it("withOrcaWriteTransaction 首条语句即占 SQLite 写锁（跨进程 BEGIN IMMEDIATE 必然 BUSY）", async () => {
    // 注意：同进程第二条连接探测不到冲突（POSIX 锁不按进程内连接隔离），必须用独立子进程做跨进程探针
    const dbFile = path.resolve(__dirname, "../..", (process.env.DATABASE_URL ?? "").replace(/^file:/, ""));
    const script = `const Database = require("better-sqlite3");
const d = new Database(${JSON.stringify(dbFile)}, { timeout: 0 });
try { d.exec("BEGIN IMMEDIATE"); console.log("NO_BUSY"); d.exec("ROLLBACK"); }
catch (e) { console.log("BUSY:" + (e.code || e.message)); }
d.close();`;
    const probe = () => execFileSync(process.execPath, ["-e", script], { encoding: "utf8", cwd: path.resolve(__dirname, "../..") }).trim();
    assert.match(probe(), /^NO_BUSY/, "无争用时跨进程探针必须能拿到写锁");
    await withOrcaWriteTransaction(db, async (tx) => {
      const out = probe();
      assert.match(out, /^BUSY:SQLITE_BUSY/, `写事务内跨进程探针必须 BUSY，实际 ${out}`);
      await tx.orcaBridgeNode.count();
    });
    assert.match(probe(), /^NO_BUSY/, "事务提交后写锁必须释放");
  });

  async function createSynthSetup(nodeId: string, tag: string, kind: "legacy" | "peer" | "real", orcaProjectId?: string) {
    const installationId =
      kind === "legacy" ? `legacy-node:${nodeId}` : kind === "peer" ? `peer-view:${nodeId}:env-${tag}` : `inst-real-${tag}-${suffix}`;
    const instance = await db.orcaInstance.create({
      data: {
        installationId,
        name: `Inst-${tag}-${suffix}`,
        authority: kind === "peer" ? "peer_view" : "bridge",
        ...(kind === "real" ? { nodeId } : {}),
      },
    });
    const setup = await db.orcaHostSetup.create({
      data: {
        instanceId: instance.id,
        orcaRepoId: `setup-${tag}-${suffix}`,
        displayName: `Setup-${tag}-${suffix}`,
        kind: "git",
        ...(orcaProjectId ? { projectId: orcaProjectId } : {}),
      },
    });
    return { instance, setup };
  }

  it("默认检出指向撤销节点 legacy 合成检出或真实实例检出时移除被 409 阻断且任何事物不变", async () => {
    for (const kind of ["legacy", "real"] as const) {
      const tag = `defsetup-${kind}`;
      const keeper = await createNode(`${tag}-keeper`, true);
      const keeperAssets = await createCoreAssets(keeper.id, `${tag}-keeper`);
      const revoked = await createNode(`${tag}-revoked`, false);
      await createCoreAssets(revoked.id, tag);
      const { setup } = await createSynthSetup(revoked.id, tag, kind);
      const { project } = await createProjectAndTask(tag);
      const binding = await db.projectOrcaBinding.create({
        data: { projectId: project.id, repoId: keeperAssets.repo.id, isPrimary: true, defaultHostSetupId: setup.id },
      });
      const beforeBinding = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });

      const err = await expectPluginError(removeRevokedBridgeNode(db, admin, revoked.id), 409, "node_in_use");
      assert.match(err.message, /项目默认检出引用 1 个/);
      assert.match(err.message, /改选项目默认检出/);
      assert.ok(await db.orcaBridgeNode.findUnique({ where: { id: revoked.id } }));
      assert.ok(await db.orcaHostSetup.findUnique({ where: { id: setup.id } }));
      assert.deepEqual(await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } }), beforeBinding);
    }
  });

  it("updateProjectBindingPolicy 拒绝撤销节点检出为默认检出；节点移除后报 400；沿用既有值可改其他策略", async () => {
    const tag = "policy-guard";
    const keeper = await createNode(`${tag}-keeper`, true);
    const keeperAssets = await createCoreAssets(keeper.id, `${tag}-keeper`);
    const revoked = await createNode(`${tag}-revoked`, false);
    await createCoreAssets(revoked.id, tag);
    const { setup } = await createSynthSetup(revoked.id, tag, "legacy");
    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: keeperAssets.repo.id, isPrimary: true },
    });

    const err = await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: keeperAssets.repo.id, defaultHostSetupId: setup.id }),
      409,
      "host_setup_node_revoked",
    );
    assert.match(err.message, /已撤销或已移除/);
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).defaultHostSetupId, null);

    // 节点被移除（合成检出一并删除）后：同一检出 id 报 400 invalid_payload
    await removeRevokedBridgeNode(db, admin, revoked.id);
    assert.equal(await db.orcaHostSetup.findUnique({ where: { id: setup.id } }), null);
    await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: keeperAssets.repo.id, defaultHostSetupId: setup.id }),
      400,
      "invalid_payload",
    );

    // 既有默认检出已位于撤销节点：沿用同值时其他策略字段仍可更新
    const tag2 = "policy-legacy";
    const revoked2 = await createNode(`${tag2}-revoked`, false);
    await createCoreAssets(revoked2.id, tag2);
    const { setup: setup2 } = await createSynthSetup(revoked2.id, tag2, "legacy");
    const keeper2 = await createNode(`${tag2}-keeper`, true);
    const keeper2Assets = await createCoreAssets(keeper2.id, `${tag2}-keeper`);
    const binding2 = await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: keeper2Assets.repo.id, isPrimary: false, defaultHostSetupId: setup2.id },
    });
    const updated = await updateProjectBindingPolicy(db, admin, {
      projectId: project.id,
      repoId: binding2.repoId,
      defaultHostSetupId: setup2.id,
      enableQaReview: false,
    });
    assert.ok(updated.id);
    const after = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding2.id } });
    assert.equal(after.enableQaReview, false);
    assert.equal(after.defaultHostSetupId, setup2.id);
    // 完全不传 defaultHostSetupId 时也不受撤销节点影响
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: binding2.repoId, enableQaReview: true });
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding2.id } })).enableQaReview, true);
  });

  it("默认检出策略更新与移除节点并发时结果必居其一，绝无悬空默认检出", async () => {
    async function runAfterHops<T>(fn: () => Promise<T>, hops: number): Promise<T> {
      for (let hop = 0; hop < hops; hop += 1) {
        if (hop % 2 === 0) await Promise.resolve();
        else await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return fn();
    }

    async function assertNoDanglingDefaults() {
      const rows = await db.projectOrcaBinding.findMany({ where: { defaultHostSetupId: { not: null } }, select: { id: true, defaultHostSetupId: true } });
      for (const row of rows) {
        const setup = await db.orcaHostSetup.findUnique({ where: { id: row.defaultHostSetupId! }, select: { id: true } });
        assert.ok(setup, `绑定 ${row.id} 的默认检出 ${row.defaultHostSetupId} 悬空`);
      }
    }

    let policyWon = 0;
    let removeWon = 0;
    for (let i = 0; i < 32; i += 1) {
      const tag = `defrace-${i}`;
      const keeper = await createNode(`${tag}-keeper`, true);
      const keeperAssets = await createCoreAssets(keeper.id, `${tag}-keeper`);
      const node = await createNode(tag, true);
      await createCoreAssets(node.id, tag);
      const orcaProject = await db.orcaProject.create({
        data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` },
      });
      const { setup } = await createSynthSetup(node.id, tag, "legacy", orcaProject.id);
      const { project } = await createProjectAndTask(tag);
      const binding = await db.projectOrcaBinding.create({
        data: { projectId: project.id, repoId: keeperAssets.repo.id, isPrimary: true, orcaProjectRefId: orcaProject.id },
      });

      const policy = () =>
        runAfterHops(
          () => updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: keeperAssets.repo.id, defaultHostSetupId: setup.id }),
          i % 4,
        );
      const remove = () =>
        runAfterHops(async () => {
          await db.orcaBridgeNode.update({ where: { id: node.id }, data: { enabled: false } });
          return removeRevokedBridgeNode(db, admin, node.id);
        }, (i + 2) % 4);
      let policyPromise: Promise<unknown>;
      let removePromise: Promise<unknown>;
      if (i % 2 === 0) {
        policyPromise = policy();
        removePromise = remove();
      } else {
        removePromise = remove();
        policyPromise = policy();
      }
      const [policyResult, removeResult] = await Promise.allSettled([policyPromise, removePromise]);

      if (policyResult.status === "fulfilled") {
        policyWon += 1;
        assert.equal(removeResult.status, "rejected", `第 ${i} 轮：策略生效后移除必须被拒绝`);
        if (removeResult.status === "rejected") {
          assert.ok(removeResult.reason instanceof OrcaPluginError, `第 ${i} 轮移除错误类型`);
          assert.equal((removeResult.reason as OrcaPluginError).status, 409);
          assert.equal((removeResult.reason as OrcaPluginError).code, "node_in_use");
        }
        assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).defaultHostSetupId, setup.id);
        assert.ok(await db.orcaHostSetup.findUnique({ where: { id: setup.id } }), `第 ${i} 轮：策略生效后检出必须仍在`);
      } else {
        removeWon += 1;
        assert.ok(policyResult.reason instanceof OrcaPluginError, `第 ${i} 轮策略错误类型`);
        const perr = policyResult.reason as OrcaPluginError;
        assert.ok(
          (perr.status === 409 && perr.code === "host_setup_node_revoked") || (perr.status === 400 && perr.code === "invalid_payload"),
          `第 ${i} 轮策略错误应为 host_setup_node_revoked / invalid_payload，实际 ${perr.status} ${perr.code}`,
        );
        assert.equal(removeResult.status, "fulfilled", `第 ${i} 轮：策略被拒绝时移除必须成功`);
        assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).defaultHostSetupId, null);
        assert.equal(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }), null);
      }
      await assertNoDanglingDefaults();
    }
    console.log(`[v4-remove-revoked-node] 默认检出并发结果：策略先完成 ${policyWon} 次，移除先完成 ${removeWon} 次`);
  });

  it("节点已撤销时默认检出策略更新必然被拒、移除必然成功", async () => {
    for (let i = 0; i < 8; i += 1) {
      const tag = `defrace-revoked-${i}`;
      const keeper = await createNode(`${tag}-keeper`, true);
      const keeperAssets = await createCoreAssets(keeper.id, `${tag}-keeper`);
      const node = await createNode(tag, false);
      await createCoreAssets(node.id, tag);
      const orcaProject = await db.orcaProject.create({
        data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` },
      });
      const { setup } = await createSynthSetup(node.id, tag, "legacy", orcaProject.id);
      const { project } = await createProjectAndTask(tag);
      await db.projectOrcaBinding.create({
        data: { projectId: project.id, repoId: keeperAssets.repo.id, isPrimary: true, orcaProjectRefId: orcaProject.id },
      });
      const err = await expectPluginError(
        updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: keeperAssets.repo.id, defaultHostSetupId: setup.id }),
        409,
        "host_setup_node_revoked",
      );
      assert.match(err.message, /已撤销或已移除/);
      await removeRevokedBridgeNode(db, admin, node.id);
      assert.equal(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }), null);
    }
  });

  async function volumeRemovalCase(sessionCount: number) {
    const tag = `vol${sessionCount}`;
    const node = await createNode(tag, false);
    const host = await createHost(node.id, tag);
    const startedAt = Date.now();

    const chunkSize = 250;
    for (let start = 0; start < sessionCount; start += chunkSize) {
      const len = Math.min(chunkSize, sessionCount - start);
      await db.orcaSession.createMany({
        data: Array.from({ length: len }, (_, k) => ({
          sessionKey: `${node.id}:vsession-${start + k}`,
          hostId: host.id,
          orcaSessionId: `vsession-${tag}-${start + k}-${suffix}`,
          title: `VSession-${tag}-${start + k}`,
          state: "waiting",
        })),
      });
    }
    for (let start = 0; start < 300; start += chunkSize) {
      const len = Math.min(chunkSize, 300 - start);
      await db.orcaRepo.createMany({
        data: Array.from({ length: len }, (_, k) => ({
          repoKey: `${node.id}:vrepo-${start + k}`,
          hostId: host.id,
          orcaRepoId: `vrepo-${tag}-${start + k}-${suffix}`,
          displayName: `VRepo-${tag}-${start + k}`,
        })),
      });
      await db.orcaBot.createMany({
        data: Array.from({ length: len }, (_, k) => ({
          botKey: `${node.id}:vbot-${start + k}`,
          hostId: host.id,
          orcaBotId: `vbot-${tag}-${start + k}-${suffix}`,
          name: `VBot-${tag}-${start + k}`,
        })),
      });
      await db.orcaCommand.createMany({
        data: Array.from({ length: len }, (_, k) => ({
          nodeId: node.id,
          hostId: host.id,
          commandType: "session.send_message",
          payloadJson: `{"seq":${start + k}}`,
          status: "SUCCEEDED",
        })),
      });
    }
    for (let start = 0; start < 300; start += chunkSize) {
      const len = Math.min(chunkSize, 300 - start);
      const instances = await Promise.all(
        Array.from({ length: len }, (_, k) =>
          db.orcaInstance.create({
            data: { installationId: `peer-view:${node.id}:env-${start + k}`, name: `VPeer-${tag}-${start + k}`, authority: "peer_view" },
          }),
        ),
      );
      await db.orcaHostSetup.createMany({
        data: instances.map((inst, k) => ({
          instanceId: inst.id,
          orcaRepoId: `vpeersetup-${tag}-${start + k}-${suffix}`,
          displayName: `VPeerSetup-${tag}-${start + k}`,
          kind: "git",
        })),
      });
    }
    const bots = await db.orcaBot.findMany({ where: { hostId: host.id }, select: { id: true }, take: 130 });
    for (let start = 0; start < bots.length; start += chunkSize) {
      const slice = bots.slice(start, start + chunkSize);
      await db.user.createMany({
        data: slice.map((b, k) => ({
          email: `vbot-user-${tag}-${start + k}-${suffix}@oa.test`,
          name: `VBotUser-${tag}-${start + k}`,
          passwordHash: "h",
          roleId,
          isBot: true,
          active: true,
        })),
      });
      const users = await db.user.findMany({
        where: { email: { in: slice.map((_, k) => `vbot-user-${tag}-${start + k}-${suffix}@oa.test`) } },
        select: { id: true, email: true },
      });
      await db.orcaBotVirtualUser.createMany({
        data: slice.map((b, k) => ({ botId: b.id, userId: users.find((u) => u.email === `vbot-user-${tag}-${start + k}-${suffix}@oa.test`)!.id })),
      });
    }

    await removeRevokedBridgeNode(db, admin, node.id);
    const elapsed = Date.now() - startedAt;

    assert.equal(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }), null);
    assert.equal(await db.orcaHost.count({ where: { nodeId: node.id } }), 0);
    assert.equal(await db.orcaSession.count({ where: { hostId: host.id } }), 0);
    assert.equal(await db.orcaBot.count({ where: { hostId: host.id } }), 0);
    assert.equal(await db.orcaRepo.count({ where: { hostId: host.id } }), 0);
    assert.equal(await db.orcaCommand.count({ where: { nodeId: node.id } }), 0);
    assert.equal(
      await db.orcaInstance.count({ where: { installationId: { startsWith: `peer-view:${node.id}:` } } }),
      0,
    );
    assert.equal(await db.orcaHostSetup.count({ where: { orcaRepoId: { startsWith: `vpeersetup-${tag}-` } } }), 0);
    const activeVirtuals = await db.user.count({ where: { email: { startsWith: `vbot-user-${tag}-` }, active: true } });
    assert.equal(activeVirtuals, 0);
    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA foreign_key_check"), []);
    return elapsed;
  }

  it("海量残留数据（300 会话）移除无 P2029 且全部清理干净", async () => {
    const elapsed = await volumeRemovalCase(300);
    console.log(`[v4-remove-revoked-node] 300 会话体积移除耗时 ${elapsed}ms`);
  });

  it("海量残留数据（1500 会话 + 300 仓/Bot/指令/合成实例）移除无 P2029 且全部清理干净", async () => {
    const elapsed = await volumeRemovalCase(1500);
    console.log(`[v4-remove-revoked-node] 1500 会话体积移除耗时 ${elapsed}ms`);
  });
  async function createSetupOnInstance(instanceId: string, tag: string, orcaProjectId?: string) {
    return db.orcaHostSetup.create({
      data: {
        instanceId,
        orcaRepoId: `setup-${tag}-${suffix}`,
        displayName: `Setup-${tag}-${suffix}`,
        kind: "git",
        ...(orcaProjectId ? { projectId: orcaProjectId } : {}),
      },
    });
  }

  it("脱管实例的检出不可新绑定：两个仓库入口 409 host_setup_unmanaged、逻辑项目入口 404 not_found（v5 脱管实例无属主不可见），沿用旧值仍可改其他字段", async () => {
    const tag = "unmanaged";
    const keeper = await createNode(`${tag}-k`, true);
    const keeperAssets = await createCoreAssets(keeper.id, `${tag}-k`);
    const revoked = await createNode(`${tag}-r`, false);
    await createCoreAssets(revoked.id, tag);
    const { instance, setup } = await createSynthSetup(revoked.id, tag, "real");
    await removeRevokedBridgeNode(db, admin, revoked.id);
    const instAfter = await db.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } });
    assert.equal(instAfter.nodeId, null, "真实实例在节点移除后脱管");
    assert.ok(await db.orcaHostSetup.findUnique({ where: { id: setup.id } }), "真实实例的检出存活");

    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: keeperAssets.repo.id, isPrimary: true },
    });
    const err1 = await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: keeperAssets.repo.id, defaultHostSetupId: setup.id }),
      409,
      "host_setup_unmanaged",
    );
    assert.match(err1.message, /脱管/);
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).defaultHostSetupId, null);

    const repo2 = await db.orcaRepo.create({
      data: { repoKey: `${keeper.id}:repo2-${tag}`, hostId: keeperAssets.host.id, orcaRepoId: `repo2-${tag}-${suffix}`, displayName: `Repo2-${tag}` },
    });
    await expectPluginError(
      bindRepoToProject(db, admin, { projectId: project.id, repoId: repo2.id, defaultHostSetupId: setup.id }),
      409,
      "host_setup_unmanaged",
    );
    assert.equal(await db.projectOrcaBinding.count({ where: { repoId: repo2.id } }), 0);

    const op = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` } });
    await db.orcaHostSetup.update({ where: { id: setup.id }, data: { projectId: op.id } });
    const { project: project2 } = await createProjectAndTask(`${tag}-2`);
    // v5：节点移除后真实实例不再归属任何人，他人资产不可见 → 404 not_found（同样零写入，且比 409 更强：存在性不可探测）
    await expectPluginError(
      bindLogicalProject(db, admin, op.id, { mode: "bind", oaProjectId: project2.id, defaultHostSetupId: setup.id, workMode: "WORKER_DIRECT" }),
      404,
      "not_found",
    );
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: project2.id } }), 0);

    // 沿用既有值（不重新传入 defaultHostSetupId）：其他策略字段仍可编辑
    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { defaultHostSetupId: setup.id } });
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: keeperAssets.repo.id, enableQaReview: false });
    const kept = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(kept.enableQaReview, false);
    assert.equal(kept.defaultHostSetupId, setup.id);
    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { defaultHostSetupId: null } });
  });

  it("PINNED 受管判据：peer-view 检出 PINNED 绑定被拒、AUTO 接受，切到 PINNED 同样被拒", async () => {
    const tag = "pinned-crit";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const { setup } = await createSynthSetup(node.id, tag, "peer");
    const { project } = await createProjectAndTask(tag);

    await expectPluginError(
      bindRepoToProject(db, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: setup.id, hostPolicy: "PINNED" }),
      409,
      "host_setup_unmanaged",
    );
    assert.equal(await db.projectOrcaBinding.count({ where: { repoId: assets.repo.id } }), 0);

    const bound = await bindRepoToProject(db, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: setup.id, hostPolicy: "AUTO" });
    assert.ok(bound.id);
    const binding = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: project.id, repoId: assets.repo.id } });
    assert.equal(binding.defaultHostSetupId, setup.id);
    assert.equal(binding.hostPolicy, "AUTO");

    await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, hostPolicy: "PINNED" }),
      409,
      "host_setup_unmanaged",
    );
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).hostPolicy, "AUTO");
  });

  it("真实实例 PINNED 默认检出策略更新与移除节点并发：结果必居其一，绝不脱管", async () => {
    async function runAfterHops<T>(fn: () => Promise<T>, hops: number): Promise<T> {
      for (let hop = 0; hop < hops; hop += 1) {
        if (hop % 2 === 0) await Promise.resolve();
        else await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return fn();
    }
    async function settle<T>(p: Promise<T>) {
      try {
        return { ok: true as const, value: await p };
      } catch (error) {
        return { ok: false as const, error };
      }
    }

    let policyWon = 0;
    let removeWon = 0;
    for (let i = 0; i < 32; i += 1) {
      const tag = `pinrace-${i}`;
      const keeper = await createNode(`${tag}-k`, true);
      const keeperAssets = await createCoreAssets(keeper.id, `${tag}-k`);
      const node = await createNode(tag, true);
      await createCoreAssets(node.id, tag);
      const orcaProject = await db.orcaProject.create({
        data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` },
      });
      const { instance, setup } = await createSynthSetup(node.id, tag, "real", orcaProject.id);
      const { project } = await createProjectAndTask(tag);
      const binding = await db.projectOrcaBinding.create({
        data: { projectId: project.id, repoId: keeperAssets.repo.id, isPrimary: true, orcaProjectRefId: orcaProject.id },
      });

      const policy = () =>
        runAfterHops(
          () =>
            updateProjectBindingPolicy(db, admin, {
              projectId: project.id,
              repoId: keeperAssets.repo.id,
              defaultHostSetupId: setup.id,
              hostPolicy: "PINNED",
            }),
          i % 4,
        );
      const remove = () =>
        runAfterHops(async () => {
          await db.orcaBridgeNode.update({ where: { id: node.id }, data: { enabled: false } });
          await removeRevokedBridgeNode(db, admin, node.id);
        }, (i + 2) % 4);
      const [pr, rr] = await Promise.all([settle(policy()), settle(remove())]);

      const after = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
      if (pr.ok) {
        policyWon += 1;
        assert.ok(!rr.ok, "策略成功后移除必须被拒绝");
        assert.ok(rr.error instanceof OrcaPluginError && rr.error.status === 409 && rr.error.code === "node_in_use");
        assert.equal(after.defaultHostSetupId, setup.id);
        const inst = await db.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } });
        assert.equal(inst.nodeId, node.id, "策略成功后实例绝不脱管");
        // 回合收尾：恢复节点可用（移除已被守卫拒绝，实例从未脱管）
        await db.orcaBridgeNode.update({ where: { id: node.id }, data: { enabled: true } });
      } else {
        removeWon += 1;
        assert.ok(pr.error instanceof OrcaPluginError && pr.error.status === 409, `策略失败应为 409，实际 ${String(pr.error)}`);
        assert.ok(
          ["host_setup_node_revoked", "host_setup_unmanaged"].includes((pr.error as OrcaPluginError).code),
          `策略失败码非法: ${(pr.error as OrcaPluginError).code}`,
        );
        assert.ok(rr.ok, `策略被拒时移除必须成功: ${rr.ok ? "" : String(rr.error)}`);
        assert.equal(after.defaultHostSetupId, null);
      }
    }
    console.log(`[v4-remove-revoked-node] PINNED 真实实例竞争：策略胜 ${policyWon}，移除胜 ${removeWon}`);
    assert.equal(policyWon + removeWon, 32);
  });

  function zeroFoldResult() {
    return {
      instancesCreated: 0,
      hostsFolded: 0,
      reposMoved: 0,
      botsMoved: 0,
      bindingsMoved: 0,
      sessionsMerged: 0,
      sessionsReparented: 0,
      peerLinksUpserted: 0,
      peerViewInstances: 0,
    };
  }

  async function setupMoveRepoFixture(tag: string, authorityOnRevokedNode: boolean) {
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const authorityNode = authorityOnRevokedNode ? await createNode(`${tag}-auth`, false) : node;
    const authorityAssets = authorityOnRevokedNode ? await createCoreAssets(authorityNode.id, `${tag}-auth`) : assets;
    const lr = await db.orcaRepo.create({
      data: { repoKey: `${authorityNode.id}:lr-${tag}`, hostId: authorityAssets.host.id, orcaRepoId: `lr-${tag}-${suffix}`, displayName: `LR-${tag}` },
    });
    const er = assets.repo;
    const { setup: shadow } = await createSynthSetup(node.id, `${tag}-sh`, "legacy");
    const { setup: authority } = await createSynthSetup(authorityNode.id, `${tag}-au`, "real");
    await db.orcaHostSetup.update({ where: { id: shadow.id }, data: { legacyRepoId: er.id } });
    await db.orcaHostSetup.update({ where: { id: authority.id }, data: { legacyRepoId: lr.id } });
    const { project } = await createProjectAndTask(tag);
    return { node, assets, er, lr, shadow, authority, project };
  }

  it("moveRepo 重指默认检出：权威可绑定则改指、撤销则置空、无关默认不受影响", async () => {
    // (a) 权威检出可绑定 → 重指
    const fa = await setupMoveRepoFixture("mvrepo-a", false);
    const bindingA = await db.projectOrcaBinding.create({
      data: { projectId: fa.project.id, repoId: fa.er.id, isPrimary: true, defaultHostSetupId: fa.shadow.id },
    });
    await moveRepo(db, { id: fa.er.id, orcaRepoId: fa.er.orcaRepoId }, { id: fa.lr.id }, zeroFoldResult());
    const afterA = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: bindingA.id } });
    assert.equal(afterA.repoId, fa.lr.id);
    assert.equal(afterA.defaultHostSetupId, fa.authority.id, "默认检出应重指到权威检出");
    assert.equal(await db.orcaHostSetup.count({ where: { legacyRepoId: fa.er.id } }), 0, "影子检出一并删除");
    assert.equal(await db.orcaRepo.findUnique({ where: { id: fa.er.id } }), null);

    // (b) 权威仓库位于撤销节点 → 整体 no-op：影子仓库、影子检出、绑定与默认全部不变
    const fb = await setupMoveRepoFixture("mvrepo-b", true);
    const bindingB = await db.projectOrcaBinding.create({
      data: { projectId: fb.project.id, repoId: fb.er.id, isPrimary: true, defaultHostSetupId: fb.shadow.id },
    });
    await moveRepo(db, { id: fb.er.id, orcaRepoId: fb.er.orcaRepoId }, { id: fb.lr.id }, zeroFoldResult());
    const afterB = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: bindingB.id } });
    assert.equal(afterB.repoId, fb.er.id, "no-op：绑定仍指向影子仓库");
    assert.equal(afterB.defaultHostSetupId, fb.shadow.id, "no-op：默认检出不变");
    assert.ok(await db.orcaHostSetup.findUnique({ where: { id: fb.shadow.id } }), "no-op：影子检出保留");
    assert.ok(await db.orcaRepo.findUnique({ where: { id: fb.er.id } }), "no-op：影子仓库保留");

    // (c) 默认检出指向其他检出 → 不受影响
    const fc = await setupMoveRepoFixture("mvrepo-c", false);
    const otherNode = await createNode("mvrepo-c-other", true);
    await createCoreAssets(otherNode.id, "mvrepo-c-other");
    const { setup: otherSetup } = await createSynthSetup(otherNode.id, "mvrepo-c-o", "real");
    const bindingC = await db.projectOrcaBinding.create({
      data: { projectId: fc.project.id, repoId: fc.er.id, isPrimary: true, defaultHostSetupId: otherSetup.id },
    });
    await moveRepo(db, { id: fc.er.id, orcaRepoId: fc.er.orcaRepoId }, { id: fc.lr.id }, zeroFoldResult());
    const afterC = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: bindingC.id } });
    assert.equal(afterC.defaultHostSetupId, otherSetup.id, "指向其他检出的默认不受影响");
    assert.equal(afterC.repoId, fc.lr.id);
  });

  it("moveRepo 与撤销并移除权威节点并发：默认检出永不悬空、属主节点必存活且可用", async () => {
    async function runAfterHops<T>(fn: () => Promise<T>, hops: number): Promise<T> {
      for (let hop = 0; hop < hops; hop += 1) {
        if (hop % 2 === 0) await Promise.resolve();
        else await new Promise<void>((resolve) => setImmediate(resolve));
      }
      return fn();
    }
    async function settle<T>(p: Promise<T>) {
      try {
        return { ok: true as const, value: await p };
      } catch (error) {
        return { ok: false as const, error };
      }
    }

    const trackedBindingIds: string[] = [];
    for (let i = 0; i < 16; i += 1) {
      const tag = `mvrace-${i}`;
      const fx = await setupMoveRepoFixture(tag, false);
      const binding = await db.projectOrcaBinding.create({
        data: { projectId: fx.project.id, repoId: fx.er.id, isPrimary: true, defaultHostSetupId: fx.shadow.id },
      });
      trackedBindingIds.push(binding.id);

      const move = () => runAfterHops(() => moveRepo(db, { id: fx.er.id, orcaRepoId: fx.er.orcaRepoId }, { id: fx.lr.id }, zeroFoldResult()), i % 4);
      const remove = () =>
        runAfterHops(async () => {
          await db.orcaBridgeNode.update({ where: { id: fx.node.id }, data: { enabled: false } });
          await removeRevokedBridgeNode(db, admin, fx.node.id);
        }, (i + 2) % 4);
      const [mr, rr] = await Promise.all([settle(move()), settle(remove())]);
      assert.ok(mr.ok, `moveRepo 本身不应失败: ${mr.ok ? "" : String(mr.error)}`);
      if (!rr.ok) {
        // 移除被守卫拒绝：恢复节点可用后再校验属主可用性
        assert.ok(rr.error instanceof OrcaPluginError && (rr.error as OrcaPluginError).code === "node_in_use", `移除只应被 node_in_use 拦截: ${String(rr.error)}`);
        await db.orcaBridgeNode.update({ where: { id: fx.node.id }, data: { enabled: true } });
      }

      const rows = await db.projectOrcaBinding.findMany({
        where: { id: { in: trackedBindingIds }, defaultHostSetupId: { not: null } },
        select: { id: true, defaultHostSetupId: true },
      });
      for (const row of rows) {
        const setup = await db.orcaHostSetup.findUnique({ where: { id: row.defaultHostSetupId! }, include: { instance: true } });
        assert.ok(setup, `绑定 ${row.id} 默认检出悬空`);
        const ownerNodeId =
          setup.instance.nodeId ??
          (setup.instance.installationId.startsWith("legacy-node:") ? setup.instance.installationId.slice("legacy-node:".length) : null) ??
          (setup.instance.installationId.startsWith("peer-view:") ? setup.instance.installationId.split(":")[1] : null);
        assert.ok(ownerNodeId, `绑定 ${row.id} 默认检出属主不可解析`);
        const owner = await db.orcaBridgeNode.findUnique({ where: { id: ownerNodeId } });
        assert.ok(owner?.enabled, `绑定 ${row.id} 默认检出属主节点必须存在且可用`);
      }
    }
  });

  it("reconcile 上提为条件写入：快照后手工改默认检出不被覆盖", async () => {
    const tag = "lift-cas";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const { instance, setup } = await createSynthSetup(node.id, tag, "real");
    assert.ok(instance.nodeId);
    await db.orcaHostSetup.update({ where: { id: setup.id }, data: { legacyRepoId: assets.repo.id } });
    const manualSetup = await createSetupOnInstance(instance.id, `${tag}-manual`);
    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: assets.repo.id, isPrimary: true, hostPolicy: "PINNED" },
    });
    assert.equal(binding.orcaProjectRefId, null);

    let triggered = false;
    const proxied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "projectOrcaBinding") {
          return new Proxy(target.projectOrcaBinding, {
            get(inner, innerProp) {
              const orig = Reflect.get(inner, innerProp);
              if (innerProp === "findMany") {
                return async (...args: unknown[]) => {
                  if (!triggered) {
                    triggered = true;
                    // 策略入口现已拒绝跨逻辑项目默认检出，这里直接写行模拟并发的人工值
                    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { defaultHostSetupId: manualSetup.id } });
                  }
                  return (orig as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
                };
              }
              return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown).bind(inner) : orig;
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await reconcileAndPersistProjects(proxied);
    assert.ok(triggered, "代理拦截应当触发");
    const after = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(after.defaultHostSetupId, manualSetup.id, "手工设置的默认检出不得被上提覆盖");
    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { defaultHostSetupId: null, hostPolicy: "AUTO" } });
  });

  it("reconcile 修复为 CAS 写入：快照后手工变更则跳过且不写修复审计", async () => {
    const tag = "repair-cas";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const { instance: oldInstance, setup: setupOld } = await createSynthSetup(node.id, `${tag}-old`, "real");
    const manualSetup = await createSetupOnInstance(oldInstance.id, `${tag}-manual`);
    // 先跑一次 reconcile 让分组稳定（两个检出各归各的逻辑项目）
    await reconcileAndPersistProjects(db);
    const old = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setupOld.id } });
    const manual = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: manualSetup.id } });
    assert.ok(old.projectId && manual.projectId && old.projectId !== manual.projectId, "两个检出应归属不同逻辑项目");

    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({
      data: {
        projectId: project.id,
        repoId: assets.repo.id,
        isPrimary: true,
        hostPolicy: "PINNED",
        orcaProjectRefId: manual.projectId,
        defaultHostSetupId: setupOld.id,
      },
    });

    let triggered = false;
    const proxied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "projectOrcaBinding") {
          return new Proxy(target.projectOrcaBinding, {
            get(inner, innerProp) {
              const orig = Reflect.get(inner, innerProp);
              if (innerProp === "findMany") {
                return async (...args: unknown[]) => {
                  if (!triggered) {
                    triggered = true;
                    await updateProjectBindingPolicy(db, admin, {
                      projectId: project.id,
                      repoId: assets.repo.id,
                      defaultHostSetupId: manualSetup.id,
                    });
                  }
                  return (orig as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
                };
              }
              return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown).bind(inner) : orig;
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await reconcileAndPersistProjects(proxied);
    assert.ok(triggered, "代理拦截应当触发");
    const after = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(after.defaultHostSetupId, manualSetup.id, "修复不得覆盖手工变更");
    assert.equal(after.orcaProjectRefId, manual.projectId, "CAS 跳过时归属引用也不被修复改写");
    const repairAudit = await db.auditLog.findFirst({
      where: { action: "repair_project_binding", entityId: binding.id },
    });
    assert.equal(repairAudit, null, "CAS 跳过时不写修复审计");
    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { defaultHostSetupId: null, hostPolicy: "AUTO" } });
  });

  it("bindLogicalProject 事务内节点被撤销：整体 409 回滚且节点随后可移除", async () => {
    for (const mode of ["bind", "create"] as const) {
      const tag = `lp-${mode}`;
      const node = await createNode(tag, true);
      const assets = await createCoreAssets(node.id, tag);
      const op = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` } });
      const { setup } = await createSynthSetup(node.id, tag, "real", op.id);
      await db.orcaHostSetup.update({ where: { id: setup.id }, data: { legacyRepoId: assets.repo.id } });

      const input =
        mode === "bind"
          ? { mode, oaProjectId: (await createProjectAndTask(tag)).project.id, defaultHostSetupId: setup.id, workMode: "WORKER_DIRECT" as const }
          : { mode, newProject: { name: `LP新项目-${tag}-${suffix}` }, defaultHostSetupId: setup.id, workMode: "WORKER_DIRECT" as const };

      const proxied = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "$transaction") {
            return async (fn: unknown, opts?: unknown) => {
              await db.orcaBridgeNode.update({ where: { id: node.id }, data: { enabled: false } });
              const real = Reflect.get(target, prop) as (f: unknown, o?: unknown) => Promise<unknown>;
              return real.call(target, fn, opts);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });

      await expectPluginError(bindLogicalProject(proxied, admin, op.id, input), 409, "host_setup_node_revoked");
      assert.equal(await db.projectOrcaBinding.count({ where: { repoId: assets.repo.id } }), 0, `${mode} 模式不得留下绑定`);
      if (mode === "create") {
        assert.equal(await db.project.count({ where: { name: `LP新项目-${tag}-${suffix}` } }), 0, "create 模式不得留下新项目");
      }
      // 节点已撤销且无任何引用：移除成功
      await removeRevokedBridgeNode(db, admin, node.id);
      assert.equal(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }), null);
    }
  });

  it("bindLogicalProject 后段失败整体回滚：非法 pushRemoteName 不留绑定；正常路径仍成功", async () => {
    const tag = "lp-rollback";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const op = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` } });
    const { setup } = await createSynthSetup(node.id, tag, "real", op.id);
    await db.orcaHostSetup.update({ where: { id: setup.id }, data: { legacyRepoId: assets.repo.id } });
    const { project } = await createProjectAndTask(tag);

    await expectPluginError(
      bindLogicalProject(db, admin, op.id, {
        mode: "bind",
        oaProjectId: project.id,
        defaultHostSetupId: setup.id,
        workMode: "WORKER_DIRECT",
        pushRemoteName: "nonexistent-remote",
      }),
      400,
      "push_remote_forbidden",
    );
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: project.id, repoId: assets.repo.id } }), 0, "后段失败不得留下绑定");

    const ok = await bindLogicalProject(db, admin, op.id, {
      mode: "bind",
      oaProjectId: project.id,
      defaultHostSetupId: setup.id,
      workMode: "WORKER_DIRECT",
    });
    assert.ok(ok);
    const binding = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: project.id, repoId: assets.repo.id } });
    assert.equal(binding.defaultHostSetupId, setup.id);
    assert.equal(binding.orcaProjectRefId, op.id);
  });

  it("任务历史报告引用的会话阻断移除，删除事件后放行", async () => {
    const tag = "evtsession";
    const node = await createNode(tag, false);
    const assets = await createCoreAssets(node.id, tag);
    const keeper = await createNode(`${tag}-k`, true);
    const keeperAssets = await createCoreAssets(keeper.id, `${tag}-k`);
    const { project, task } = await createProjectAndTask(tag);
    const run = await db.taskOrcaRun.create({
      data: { taskId: task.id, projectId: project.id, targetRepoId: keeperAssets.repo.id, assignedBotId: keeperAssets.bot.id, baseBranch: "main", status: "COMPLETED" },
    });
    const event = await db.taskOrcaEvent.create({
      data: { runId: run.id, kind: "bot_consult", title: "会诊报告", bodyMarkdown: "引用撤销节点会话", relatedSessionId: assets.session.id },
    });

    const err = await expectPluginError(removeRevokedBridgeNode(db, admin, node.id), 409, "node_in_use");
    assert.match(err.message, /任务历史报告引用的会话 1 条/);
    assert.ok(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }));
    assert.ok(await db.orcaSession.findUnique({ where: { id: assets.session.id } }), "会话未被改动");

    await db.taskOrcaEvent.delete({ where: { id: event.id } });
    await removeRevokedBridgeNode(db, admin, node.id);
    assert.equal(await db.orcaBridgeNode.findUnique({ where: { id: node.id } }), null);
  });

  it("PINNED 必须配置默认检出：策略更新与绑定入口均 400 pinned_requires_default_setup", async () => {
    const tag = "pinreq";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const { setup } = await createSynthSetup(node.id, tag, "real");
    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: assets.repo.id, isPrimary: true },
    });

    // 显式 PINNED + 显式 null 默认
    const err1 = await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, hostPolicy: "PINNED", defaultHostSetupId: null }),
      400,
      "pinned_requires_default_setup",
    );
    assert.match(err1.message, /必须指定默认主机检出/);
    // AUTO + null 默认切换到 PINNED（不传入默认）
    await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, hostPolicy: "PINNED" }),
      400,
      "pinned_requires_default_setup",
    );
    const unchanged = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(unchanged.hostPolicy, "AUTO");
    assert.equal(unchanged.defaultHostSetupId, null);

    // PINNED 绑定上清空默认检出
    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { hostPolicy: "PINNED", defaultHostSetupId: setup.id } });
    await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: null }),
      400,
      "pinned_requires_default_setup",
    );
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).defaultHostSetupId, setup.id);

    // PINNED + 受管 bridge 检出：成功
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, hostPolicy: "PINNED", defaultHostSetupId: setup.id });
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).hostPolicy, "PINNED");

    // 不触碰这两个字段时，legacy PINNED+null 行仍可编辑其他字段
    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { defaultHostSetupId: null } });
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, enableQaReview: false });
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).enableQaReview, false);
    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { hostPolicy: "AUTO" } });

    // bindRepoToProject PINNED 无默认
    const repo2 = await db.orcaRepo.create({
      data: { repoKey: `${node.id}:repo2-${tag}`, hostId: assets.host.id, orcaRepoId: `repo2-${tag}-${suffix}`, displayName: `Repo2-${tag}` },
    });
    await expectPluginError(
      bindRepoToProject(db, admin, { projectId: project.id, repoId: repo2.id, hostPolicy: "PINNED" }),
      400,
      "pinned_requires_default_setup",
    );
    assert.equal(await db.projectOrcaBinding.count({ where: { repoId: repo2.id } }), 0);
  });

  it("派单解析：PINNED 无默认检出拒绝静默改派，AUTO 正常选择", async () => {
    const tag = "pindispatch";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const op = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` } });
    const { instance, setup } = await createSynthSetup(node.id, tag, "real", op.id);
    await db.orcaInstance.update({ where: { id: instance.id }, data: { protocolVersion: 3, lastHeartbeatAt: new Date() } });
    const setup2 = await createSetupOnInstance(instance.id, `${tag}-b`, op.id);

    await expectPluginError(
      resolveDispatchHostSetup(db, {
        binding: { hostPolicy: "PINNED", defaultHostSetupId: null, orcaProjectRefId: op.id },
        legacyRepoId: assets.repo.id,
        baseBranch: "main",
      }),
      409,
      "pinned_setup_not_ready",
    );

    const resolved = await resolveDispatchHostSetup(db, {
      binding: { hostPolicy: "AUTO", defaultHostSetupId: null, orcaProjectRefId: op.id },
      legacyRepoId: assets.repo.id,
      baseBranch: "main",
    });
    assert.ok([setup.id, setup2.id].includes(resolved.selection.selected.setupId), "AUTO 应选出一台可用宿主机");
  });

  it("reconcile 上提遵守 PINNED 受管判据：peer-view 检出不写入 PINNED 绑定、AUTO 绑定正常填充", async () => {
    const tag = "pinlift";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const { setup } = await createSynthSetup(node.id, tag, "peer");
    await db.orcaHostSetup.update({ where: { id: setup.id }, data: { legacyRepoId: assets.repo.id } });
    const { project: p1 } = await createProjectAndTask(`${tag}-1`);
    const { project: p2 } = await createProjectAndTask(`${tag}-2`);
    const pinned = await db.projectOrcaBinding.create({
      data: { projectId: p1.id, repoId: assets.repo.id, isPrimary: true, hostPolicy: "PINNED" },
    });
    const auto = await db.projectOrcaBinding.create({
      data: { projectId: p2.id, repoId: assets.repo.id, isPrimary: true, hostPolicy: "AUTO" },
    });

    await reconcileAndPersistProjects(db);
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: pinned.id } })).defaultHostSetupId, null, "peer-view 检出不得写入 PINNED 绑定");
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: auto.id } })).defaultHostSetupId, setup.id, "AUTO 绑定正常填充");
    // 清理，避免影响其他用例的全局检查
    await db.projectOrcaBinding.update({ where: { id: auto.id }, data: { defaultHostSetupId: null } });
    await db.projectOrcaBinding.update({ where: { id: pinned.id }, data: { hostPolicy: "AUTO" } });
  });

  it("foldLegacyViews：权威节点在快照后被移除/撤销时整体 no-op 且不抛 P2003/P2025", async () => {
    // 折叠遍历全量宿主/实例：清空前序用例遗留的 Orca 资产，保证实例归并行为确定
    await db.$executeRawUnsafe("PRAGMA foreign_keys = OFF");
    for (const table of [
      "TaskOrcaEvent", "TaskOrcaRun", "OrcaTaskLink", "ProjectOrcaBot", "ProjectOrcaBinding", "OrcaImThreadBinding",
      "OrcaCommand", "OrcaBotItemLink", "OrcaBotItem", "OrcaBotVirtualUser", "OrcaSessionEntry", "OrcaSession",
      "OrcaWorktree", "OrcaAutomation", "OrcaWorker", "OrcaPeerLink", "OrcaHostSetup", "OrcaInstance",
      "OrcaBot", "OrcaRepo", "OrcaHost", "OrcaBridgePairToken", "OrcaBridgeNode",
      "OrcaProjectMergeOverride", "OrcaProjectMergeSuggestion", "OrcaProject",
    ]) {
      await db.$executeRawUnsafe(`DELETE FROM "${table}"`).catch(() => {});
    }
    await db.$executeRawUnsafe("PRAGMA foreign_keys = ON");

    async function buildFoldFixture(tag: string) {
      const nodeA = await createNode(`${tag}-a`, true);
      const hostA = await createHost(nodeA.id, `${tag}-a`);
      const hostAEnv = await db.orcaHost.create({
        data: {
          hostKey: `${nodeA.id}:env-${tag}`,
          nodeId: nodeA.id,
          orcaHostId: `env-${tag}-${suffix}`,
          name: `Env-${tag}-${suffix}`,
          kind: "environment",
          platform: "darwin",
          online: true,
        },
      });
      const nodeB = await createNode(`${tag}-b`, true);
      const hostB = await createHost(nodeB.id, `${tag}-b`);
      const sharedRepoId = `shared-${tag}-${suffix}`;
      const envRepo = await db.orcaRepo.create({
        data: { repoKey: `${hostAEnv.id}:r`, hostId: hostAEnv.id, orcaRepoId: sharedRepoId, displayName: `Shared-${tag}` },
      });
      const authRepo = await db.orcaRepo.create({
        data: { repoKey: `${hostB.id}:r`, hostId: hostB.id, orcaRepoId: sharedRepoId, displayName: `Shared-${tag}` },
      });
      const peerInstance = await db.orcaInstance.create({
        data: { installationId: `peer-view:${nodeA.id}:env-${tag}-${suffix}`, name: `PV-${tag}`, authority: "peer_view" },
      });
      const shadowSetup = await db.orcaHostSetup.create({
        data: {
          instanceId: peerInstance.id,
          orcaRepoId: sharedRepoId,
          displayName: `Shared-${tag}`,
          kind: "git",
          legacyRepoId: envRepo.id,
        },
      });
      const { project } = await createProjectAndTask(tag);
      const binding = await db.projectOrcaBinding.create({
        data: { projectId: project.id, repoId: envRepo.id, isPrimary: true, defaultHostSetupId: shadowSetup.id },
      });
      return { nodeA, hostA, hostAEnv, nodeB, hostB, envRepo, authRepo, shadowSetup, binding, project };
    }

    async function proxyRevokingAuthority(nodeBId: string, remove: boolean) {
      let fired = false;
      return {
        proxied: new Proxy(db, {
          get(target, prop, receiver) {
            if (prop === "orcaHost") {
              return new Proxy(target.orcaHost, {
                get(inner, innerProp) {
                  const orig = Reflect.get(inner, innerProp);
                  if (innerProp === "findMany") {
                    return async (...args: unknown[]) => {
                      const out = await (orig as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
                      if (!fired) {
                        fired = true;
                        await db.orcaBridgeNode.update({ where: { id: nodeBId }, data: { enabled: false } });
                        if (remove) await removeRevokedBridgeNode(db, admin, nodeBId);
                      }
                      return out;
                    };
                  }
                  return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown).bind(inner) : orig;
                },
              });
            }
            return Reflect.get(target, prop, receiver);
          },
        }),
        wasFired: () => fired,
      };
    }

    // 变体一：权威节点快照后被移除
    const f1 = await buildFoldFixture("foldrm");
    const hook1 = await proxyRevokingAuthority(f1.nodeB.id, true);
    await foldLegacyViews(hook1.proxied);
    assert.ok(hook1.wasFired());
    const afterBinding1 = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: f1.binding.id } });
    assert.equal(afterBinding1.repoId, f1.envRepo.id, "no-op：绑定仍指向影子仓库");
    assert.equal(afterBinding1.defaultHostSetupId, f1.shadowSetup.id, "no-op：默认检出不变");
    assert.ok(await db.orcaHost.findUnique({ where: { id: f1.hostAEnv.id } }), "no-op：环境宿主完整保留");
    assert.ok(await db.orcaRepo.findUnique({ where: { id: f1.envRepo.id } }), "no-op：影子仓库完整保留");
    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA foreign_key_check"), []);
    const dangling1 = await db.projectOrcaBinding.findMany({ where: { defaultHostSetupId: { not: null } }, select: { defaultHostSetupId: true } });
    for (const row of dangling1) {
      assert.ok(await db.orcaHostSetup.findUnique({ where: { id: row.defaultHostSetupId! }, select: { id: true } }), "无悬空默认检出");
    }

    // 变体二：权威节点仅被撤销（未移除）
    const f2 = await buildFoldFixture("foldrev");
    const hook2 = await proxyRevokingAuthority(f2.nodeB.id, false);
    await foldLegacyViews(hook2.proxied);
    assert.ok(hook2.wasFired());
    const afterBinding2 = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: f2.binding.id } });
    assert.equal(afterBinding2.repoId, f2.envRepo.id);
    assert.equal(afterBinding2.defaultHostSetupId, f2.shadowSetup.id, "撤销权威时默认检出不变");
    assert.ok(await db.orcaHost.findUnique({ where: { id: f2.hostAEnv.id } }), "环境宿主完整保留");

    // 对照组（无钩子）：同一夹具正常折叠
    const f3 = await buildFoldFixture("foldok");
    await foldLegacyViews(db);
    assert.equal(await db.orcaHost.findUnique({ where: { id: f3.hostAEnv.id } }), null, "环境宿主已折叠删除");
    const afterBinding3 = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: f3.binding.id } });
    assert.equal(afterBinding3.repoId, f3.authRepo.id, "绑定改指权威仓库");
    assert.ok(afterBinding3.defaultHostSetupId, "默认检出非空");
    assert.notEqual(afterBinding3.defaultHostSetupId, f3.shadowSetup.id, "默认检出不再指向已删影子");
    assert.ok(await db.orcaHostSetup.findUnique({ where: { id: afterBinding3.defaultHostSetupId! } }), "默认检出指向现存检出");
    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA foreign_key_check"), []);
  });

  it("reconcile 上提尊重其他逻辑项目的人工默认检出：引用不改写、默认不动、无修复审计", async () => {
    const tag = "lift-respect";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const { instance, setup: setupP1 } = await createSynthSetup(node.id, `${tag}-p1`, "real");
    await db.orcaHostSetup.update({ where: { id: setupP1.id }, data: { legacyRepoId: assets.repo.id } });
    const setupX = await createSetupOnInstance(instance.id, `${tag}-x`);
    // 先跑一次 reconcile 让两个检出各归各的逻辑项目
    await reconcileAndPersistProjects(db);
    const p1Setup = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setupP1.id } });
    const xSetup = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setupX.id } });
    assert.ok(p1Setup.projectId && xSetup.projectId && p1Setup.projectId !== xSetup.projectId, "两个检出应归属不同逻辑项目");

    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: assets.repo.id, isPrimary: true },
    });

    let triggered = false;
    const proxied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "projectOrcaBinding") {
          return new Proxy(target.projectOrcaBinding, {
            get(inner, innerProp) {
              const orig = Reflect.get(inner, innerProp);
              if (innerProp === "findMany") {
                return async (...args: unknown[]) => {
                  const out = await (orig as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
                  if (!triggered) {
                    triggered = true;
                    // 策略入口现已拒绝跨逻辑项目默认检出（见第六轮用例），这里直接写行模拟存量人工值
                    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { defaultHostSetupId: setupX.id } });
                  }
                  return out;
                };
              }
              return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown).bind(inner) : orig;
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });

    await reconcileAndPersistProjects(proxied);
    assert.ok(triggered, "代理拦截应当触发");
    const after = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(after.defaultHostSetupId, setupX.id, "人工选择的默认检出不得被清除或改写");
    assert.notEqual(after.orcaProjectRefId, p1Setup.projectId, "归属引用不得改写为影子仓库的逻辑项目");
    assert.equal(
      await db.auditLog.count({ where: { action: "repair_project_binding", entityId: binding.id } }),
      0,
      "不得写入修复审计",
    );
    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { defaultHostSetupId: null } });
  });

  it("bindLogicalProject 锁内越权：denied 审计在回滚后补写且恰好一条；预检越权同样恰好一条", async () => {
    const tag = "deniedaudit";
    const role = await db.role.create({
      data: { key: `orcaop-${suffix}-${tag}`, name: "Orca操作员", permissions: JSON.stringify(["orca:admin", "orca:view", "pms:view"]), permVersion: 2 },
    });
    const operatorRow = await db.user.create({ data: { email: `orcaop-${suffix}-${tag}@oa.test`, name: "Orca操作员", passwordHash: "h", roleId: role.id } });
    const operator = makeUser(operatorRow.id, "Orca操作员", ["orca:admin", "orca:view", "pms:view"], false);

    // v5：实例/Bot/仓库严格按接入人归属，操作员必须是节点接入人本人才谈得上后续的项目管理权校验
    const node = await createNode(tag, true, operatorRow.id);
    const assets = await createCoreAssets(node.id, tag);
    const op = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` } });
    const { setup } = await createSynthSetup(node.id, tag, "real", op.id);
    await db.orcaHostSetup.update({ where: { id: setup.id }, data: { legacyRepoId: assets.repo.id } });

    // 锁内越权：预检时操作员仍是项目管理员，入事务前被换掉
    const project = await db.project.create({
      data: {
        code: `DA${suffix.slice(0, 3).toUpperCase()}1`,
        name: `越权审计项目-${tag}`,
        ownerId: operatorRow.id,
        members: { create: [{ userId: operatorRow.id, role: "owner" }] },
      },
    });
    let swapped = false;
    const proxied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "$transaction") {
          return async (fn: unknown, opts?: unknown) => {
            if (!swapped) {
              swapped = true;
              await db.projectMember.deleteMany({ where: { projectId: project.id, userId: operatorRow.id } });
              await db.project.update({ where: { id: project.id }, data: { ownerId: adminDbId } });
            }
            const real = Reflect.get(target, prop) as (f: unknown, o?: unknown) => Promise<unknown>;
            return real.call(target, fn, opts);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await expectPluginError(
      bindLogicalProject(proxied, operator, op.id, { mode: "bind", oaProjectId: project.id, defaultHostSetupId: setup.id, workMode: "WORKER_DIRECT" }),
      403,
      "forbidden",
    );
    assert.ok(swapped, "钩子应当触发");
    assert.equal(
      await db.auditLog.count({ where: { action: "denied", entityType: "orca_binding", entityId: project.id, userId: operatorRow.id } }),
      1,
      "锁内越权补写后恰好一条 denied 审计",
    );
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: project.id } }), 0, "零业务写入");
    assert.equal(await db.projectOrcaBot.count({ where: { projectId: project.id } }), 0, "零 Bot 装配");

    // 预检越权：操作员对该项目毫无管理权，未入事务即被拒
    const { project: otherProject } = await createProjectAndTask(`${tag}-other`);
    await expectPluginError(
      bindLogicalProject(db, operator, op.id, { mode: "bind", oaProjectId: otherProject.id, defaultHostSetupId: setup.id, workMode: "WORKER_DIRECT" }),
      403,
      "forbidden",
    );
    assert.equal(
      await db.auditLog.count({ where: { action: "denied", entityType: "orca_binding", entityId: otherProject.id, userId: operatorRow.id } }),
      1,
      "预检越权恰好一条 denied 审计",
    );
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: otherProject.id } }), 0);
  });

  it("派单解析空检出分支：PINNED/指定宿主机绝不回退 legacy 路由", async () => {
    const tag = "nofallback";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const { setup: removedSetup } = await createSynthSetup(node.id, tag, "real");
    await db.orcaHostSetup.update({ where: { id: removedSetup.id }, data: { legacyRepoId: assets.repo.id, removedAt: new Date() } });

    // (a) PINNED + 默认指向已移除检出
    await expectPluginError(
      resolveDispatchHostSetup(db, {
        binding: { hostPolicy: "PINNED", defaultHostSetupId: removedSetup.id, orcaProjectRefId: null },
        legacyRepoId: assets.repo.id,
        baseBranch: "main",
      }),
      409,
      "pinned_setup_not_ready",
    );
    // (b) PINNED + 空默认
    await expectPluginError(
      resolveDispatchHostSetup(db, {
        binding: { hostPolicy: "PINNED", defaultHostSetupId: null, orcaProjectRefId: null },
        legacyRepoId: assets.repo.id,
        baseBranch: "main",
      }),
      409,
      "pinned_setup_not_ready",
    );
    // (c) AUTO + 指定不存在/已移除检出
    await expectPluginError(
      resolveDispatchHostSetup(db, {
        binding: { hostPolicy: "AUTO", defaultHostSetupId: null, orcaProjectRefId: null },
        legacyRepoId: assets.repo.id,
        requestedHostSetupId: removedSetup.id,
        baseBranch: "main",
      }),
      409,
      "host_setup_not_ready",
    );
    // (d) AUTO 无指定：legacy 回退保持不变
    const fallback = await resolveDispatchHostSetup(db, {
      binding: { hostPolicy: "AUTO", defaultHostSetupId: null, orcaProjectRefId: null },
      legacyRepoId: assets.repo.id,
      baseBranch: "main",
    });
    assert.equal(fallback.setup.id, null);
    assert.equal(fallback.setup.legacyRepoId, assets.repo.id);
  });

  it("reconcile 分组持久化：并发移除合成实例不抛 P2025/P2003", async () => {
    // 隔离前序用例遗留的 Orca 资产，保证折叠/归并行为确定
    await db.$executeRawUnsafe("PRAGMA foreign_keys = OFF");
    for (const table of [
      "TaskOrcaEvent", "TaskOrcaRun", "OrcaTaskLink", "ProjectOrcaBot", "ProjectOrcaBinding", "OrcaImThreadBinding",
      "OrcaCommand", "OrcaBotItemLink", "OrcaBotItem", "OrcaBotVirtualUser", "OrcaSessionEntry", "OrcaSession",
      "OrcaWorktree", "OrcaAutomation", "OrcaWorker", "OrcaPeerLink", "OrcaHostSetup", "OrcaInstance",
      "OrcaBot", "OrcaRepo", "OrcaHost", "OrcaBridgePairToken", "OrcaBridgeNode",
      "OrcaProjectMergeOverride", "OrcaProjectMergeSuggestion", "OrcaProject",
    ]) {
      await db.$executeRawUnsafe(`DELETE FROM "${table}"`).catch(() => {});
    }
    await db.$executeRawUnsafe("PRAGMA foreign_keys = ON");

    async function buildReconcileFixture(tag: string) {
      const victim = await createNode(`${tag}-victim`, true);
      const keeper = await createNode(`${tag}-keeper`, true);
      await createCoreAssets(keeper.id, `${tag}-keeper`);
      const { setup: victimSetup } = await createSynthSetup(victim.id, `${tag}-v`, "legacy");
      const { setup: keeperSetup } = await createSynthSetup(keeper.id, `${tag}-k`, "real");
      return { victim, keeper, victimSetup, keeperSetup };
    }

    function proxyRemovingOnProjectSnapshot(nodeId: string) {
      let fired = false;
      return {
        proxied: new Proxy(db, {
          get(target, prop, receiver) {
            if (prop === "orcaProjectMergeOverride") {
              return new Proxy(target.orcaProjectMergeOverride, {
                get(inner, innerProp) {
                  const orig = Reflect.get(inner, innerProp);
                  if (innerProp === "findMany") {
                    return async (...args: unknown[]) => {
                      const out = await (orig as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
                      if (!fired) {
                        fired = true;
                        await db.orcaBridgeNode.update({ where: { id: nodeId }, data: { enabled: false } });
                        await removeRevokedBridgeNode(db, admin, nodeId);
                      }
                      return out;
                    };
                  }
                  return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown).bind(inner) : orig;
                },
              });
            }
            return Reflect.get(target, prop, receiver);
          },
        }),
        wasFired: () => fired,
      };
    }

    // 直接 reconcile 路径
    const f1 = await buildReconcileFixture("rc-persist");
    const h1 = proxyRemovingOnProjectSnapshot(f1.victim.id);
    await reconcileAndPersistProjects(h1.proxied);
    assert.ok(h1.wasFired(), "钩子应当触发");
    assert.equal(await db.orcaHostSetup.findUnique({ where: { id: f1.victimSetup.id } }), null, "被移除节点的合成检出一并删除");
    const keeperSetupAfter = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: f1.keeperSetup.id } });
    assert.ok(keeperSetupAfter.projectId, "其余检出正常获得逻辑项目");
    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA foreign_key_check"), []);
    assert.equal(await db.orcaProject.count({ where: { hostSetups: { none: {} } } }), 0, "最后一个合成检出被并发移除后不得留下空逻辑项目");

    // foldLegacyViews 尾部 reconcile 路径（评审报告的原始调用链）
    const f2 = await buildReconcileFixture("fold-persist");
    const h2 = proxyRemovingOnProjectSnapshot(f2.victim.id);
    await foldLegacyViews(h2.proxied);
    assert.ok(h2.wasFired(), "钩子应当触发");
    assert.equal(await db.orcaHostSetup.findUnique({ where: { id: f2.victimSetup.id } }), null);
    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA foreign_key_check"), []);
    assert.equal(await db.orcaProject.count({ where: { hostSetups: { none: {} } } }), 0, "折叠路径同样不留空逻辑项目");
  });

  it("默认检出归属锁内复核：并发移动检出或改引用时拒绝写入", async () => {
    const tag = "ownercheck";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const p1 = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-p1-${suffix}`, kind: "git", displayName: `P1-${tag}-${suffix}` } });
    const p2 = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-p2-${suffix}`, kind: "git", displayName: `P2-${tag}-${suffix}` } });
    const { instance, setup } = await createSynthSetup(node.id, tag, "real", p1.id);
    const setup2 = await createSetupOnInstance(instance.id, `${tag}-b`, p1.id);
    await db.orcaHostSetup.update({ where: { id: setup.id }, data: { legacyRepoId: assets.repo.id } });
    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({
      data: { projectId: project.id, repoId: assets.repo.id, isPrimary: true, orcaProjectRefId: p1.id },
    });

    function proxyWithTxHook(hook: () => Promise<void>) {
      let fired = false;
      return new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "$transaction") {
            return async (fn: unknown, opts?: unknown) => {
              if (!fired) {
                fired = true;
                await hook();
              }
              const real = Reflect.get(target, prop) as (f: unknown, o?: unknown) => Promise<unknown>;
              return real.call(target, fn, opts);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    }

    // (a) 锁前检出被移动到另一逻辑项目 → 400 invalid_default_setup
    const proxiedA = proxyWithTxHook(async () => {
      await db.orcaHostSetup.update({ where: { id: setup.id }, data: { projectId: p2.id } });
    });
    await expectPluginError(
      updateProjectBindingPolicy(proxiedA, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: setup.id }),
      400,
      "invalid_default_setup",
    );
    const afterA = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(afterA.defaultHostSetupId, null, "绑定行不变");
    assert.equal(await db.auditLog.count({ where: { action: "repair_project_binding", entityId: binding.id } }), 0);
    await db.orcaHostSetup.update({ where: { id: setup.id }, data: { projectId: p1.id } });

    // (b) 锁前绑定引用被改到另一逻辑项目 → 同样拒绝
    const proxiedB = proxyWithTxHook(async () => {
      await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { orcaProjectRefId: p2.id } });
    });
    await expectPluginError(
      updateProjectBindingPolicy(proxiedB, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: setup.id }),
      400,
      "invalid_default_setup",
    );
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).defaultHostSetupId, null);
    await db.projectOrcaBinding.update({ where: { id: binding.id }, data: { orcaProjectRefId: p1.id } });

    // (c) bindRepoToProject：锁前默认检出被移动到另一逻辑项目 → 400 且不建绑定
    const { project: project3 } = await createProjectAndTask(`${tag}-c`);
    const repo3 = await db.orcaRepo.create({
      data: { repoKey: `${node.id}:repo3-${tag}`, hostId: assets.host.id, orcaRepoId: `repo3-${tag}-${suffix}`, displayName: `Repo3-${tag}` },
    });
    const proxiedC = proxyWithTxHook(async () => {
      await db.orcaHostSetup.update({ where: { id: setup2.id }, data: { projectId: p2.id } });
    });
    await expectPluginError(
      bindRepoToProject(proxiedC, admin, { projectId: project3.id, repoId: repo3.id, defaultHostSetupId: setup2.id, orcaProjectRefId: p1.id }),
      400,
      "invalid_default_setup",
    );
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: project3.id, repoId: repo3.id } }), 0, "不得留下绑定行");
    await db.orcaHostSetup.update({ where: { id: setup2.id }, data: { projectId: p1.id } });

    // (d) 正向：受管默认正常保存，reconcile 后不变、无修复审计
    await db.projectOrcaBinding.delete({ where: { id: binding.id } }).catch(() => {});
    const node2 = await createNode(`${tag}-pos`, true);
    const assets2 = await createCoreAssets(node2.id, `${tag}-pos`);
    const { setup: posSetup } = await createSynthSetup(node2.id, `${tag}-pos`, "real");
    await db.orcaHostSetup.update({ where: { id: posSetup.id }, data: { legacyRepoId: assets2.repo.id } });
    await reconcileAndPersistProjects(db);
    const settledSetup = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: posSetup.id } });
    assert.ok(settledSetup.projectId, "reconcile 已指派逻辑项目");
    const { project: project4 } = await createProjectAndTask(`${tag}-d`);
    await db.projectOrcaBinding.create({
      data: { projectId: project4.id, repoId: assets2.repo.id, isPrimary: true, orcaProjectRefId: settledSetup.projectId },
    });
    await updateProjectBindingPolicy(db, admin, { projectId: project4.id, repoId: assets2.repo.id, defaultHostSetupId: posSetup.id });
    const saved = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: project4.id, repoId: assets2.repo.id } });
    assert.equal(saved.defaultHostSetupId, posSetup.id);
    await reconcileAndPersistProjects(db);
    const afterReconcile = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: saved.id } });
    assert.equal(afterReconcile.defaultHostSetupId, posSetup.id, "归属一致的默认检出在 reconcile 后不变");
    assert.equal(await db.auditLog.count({ where: { action: "repair_project_binding", entityId: saved.id } }), 0, "无修复审计");
  });

  it("并发双归并：两次都读到空项目快照也不撞 projectKey 唯一约束（零 P2002）", async () => {
    const tag = "dual-reconcile";
    const node = await createNode(tag, true);
    const { instance, setup } = await createSynthSetup(node.id, tag, "real");
    const projectsBefore = await db.orcaProject.count();

    // 外层归并读完快照后，另一次完整归并先提交（两者锁前都没有看到该分组的项目）
    let fired = false;
    const proxied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "orcaProjectMergeOverride") {
          return new Proxy(target.orcaProjectMergeOverride, {
            get(inner, innerProp) {
              const orig = Reflect.get(inner, innerProp);
              if (innerProp === "findMany") {
                return async (...args: unknown[]) => {
                  const out = await (orig as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
                  if (!fired) {
                    fired = true;
                    await reconcileAndPersistProjects(db);
                  }
                  return out;
                };
              }
              return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown).bind(inner) : orig;
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await reconcileAndPersistProjects(proxied);
    assert.ok(fired, "钩子应当触发");
    const settled = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setup.id } });
    assert.ok(settled.projectId, "检出获得逻辑项目");
    assert.equal(await db.orcaProject.count(), projectsBefore + 1, "两次归并只产生一个逻辑项目");

    // 真并发：多轮同时归并全部成功且结果稳定
    for (let round = 0; round < 4; round++) {
      await createSetupOnInstance(instance.id, `${tag}-r${round}`);
      await Promise.all([reconcileAndPersistProjects(db), reconcileAndPersistProjects(db)]);
    }
    assert.equal(await db.orcaProject.count({ where: { hostSetups: { none: {} } } }), 0, "不留空逻辑项目");
    assert.deepEqual(await db.$queryRawUnsafe("PRAGMA foreign_key_check"), []);
  });

  it("未上提旧绑定：跨逻辑项目默认检出被拒；合法保存同步上提且派单直接命中", async () => {
    const tag = "unlifted";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const p1 = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-p1-${suffix}`, kind: "git", displayName: `P1-${tag}-${suffix}` } });
    const p2 = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-p2-${suffix}`, kind: "git", displayName: `P2-${tag}-${suffix}` } });
    const { instance, setup: repoSetup } = await createSynthSetup(node.id, tag, "real", p1.id);
    await db.orcaInstance.update({ where: { id: instance.id }, data: { protocolVersion: 3, lastHeartbeatAt: new Date() } });
    await db.orcaHostSetup.update({ where: { id: repoSetup.id }, data: { legacyRepoId: assets.repo.id } });
    const otherSetup = await createSetupOnInstance(instance.id, `${tag}-x`, p2.id);
    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: assets.repo.id, isPrimary: true } });
    assert.equal(binding.orcaProjectRefId, null);

    // (a) 跨逻辑项目：PINNED 与 AUTO 都拒绝，绑定行不变
    for (const hostPolicy of ["PINNED", "AUTO"] as const) {
      await expectPluginError(
        updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: otherSetup.id, hostPolicy }),
        400,
        "invalid_default_setup",
      );
    }
    const afterReject = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(afterReject.defaultHostSetupId, null);
    assert.equal(afterReject.orcaProjectRefId, null);
    assert.equal(afterReject.hostPolicy, "AUTO");

    // (b) 合法 PINNED：同步上提引用，派单直接命中，随后归并不改写
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: repoSetup.id, hostPolicy: "PINNED" });
    const saved = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(saved.defaultHostSetupId, repoSetup.id);
    assert.equal(saved.orcaProjectRefId, p1.id, "保存时同步上提逻辑项目引用");
    const resolved = await resolveDispatchHostSetup(db, { binding: saved, legacyRepoId: assets.repo.id, baseBranch: "main" });
    assert.equal(resolved.setup.id, repoSetup.id, "保存成功后派单直接命中该检出");

    // (c) 存量 AUTO 默认检出跨逻辑项目的旧绑定切 PINNED 同样被拒
    const { project: project2 } = await createProjectAndTask(`${tag}-c`);
    const repo2 = await db.orcaRepo.create({
      data: { repoKey: `${node.id}:repo2-${tag}`, hostId: assets.host.id, orcaRepoId: `repo2-${tag}-${suffix}`, displayName: `Repo2-${tag}` },
    });
    const p3 = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-p3-${suffix}`, kind: "git", displayName: `P3-${tag}-${suffix}` } });
    const repo2Setup = await createSetupOnInstance(instance.id, `${tag}-r2`, p3.id);
    await db.orcaHostSetup.update({ where: { id: repo2Setup.id }, data: { legacyRepoId: repo2.id } });
    const legacyBinding = await db.projectOrcaBinding.create({
      data: { projectId: project2.id, repoId: repo2.id, isPrimary: true, defaultHostSetupId: otherSetup.id },
    });
    await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project2.id, repoId: repo2.id, hostPolicy: "PINNED" }),
      400,
      "invalid_default_setup",
    );
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: legacyBinding.id } })).hostPolicy, "AUTO");

    // (d) 仓库尚无 v3 检出：默认检出的逻辑项目随保存上提，PINNED 派单命中（两个写入口一致）
    const { project: project3 } = await createProjectAndTask(`${tag}-d`);
    const repo3 = await db.orcaRepo.create({
      data: { repoKey: `${node.id}:repo3-${tag}`, hostId: assets.host.id, orcaRepoId: `repo3-${tag}-${suffix}`, displayName: `Repo3-${tag}` },
    });
    await bindRepoToProject(db, admin, { projectId: project3.id, repoId: repo3.id, defaultHostSetupId: otherSetup.id, hostPolicy: "PINNED" });
    const bound3 = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: project3.id, repoId: repo3.id } });
    assert.equal(bound3.orcaProjectRefId, p2.id);
    assert.equal((await resolveDispatchHostSetup(db, { binding: bound3, legacyRepoId: repo3.id, baseBranch: "main" })).setup.id, otherSetup.id);
    await db.projectOrcaBinding.update({ where: { id: bound3.id }, data: { orcaProjectRefId: null, defaultHostSetupId: null, hostPolicy: "AUTO" } });
    await updateProjectBindingPolicy(db, admin, { projectId: project3.id, repoId: repo3.id, defaultHostSetupId: otherSetup.id, hostPolicy: "PINNED" });
    const saved3 = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: bound3.id } });
    assert.equal(saved3.orcaProjectRefId, p2.id);
    assert.equal((await resolveDispatchHostSetup(db, { binding: saved3, legacyRepoId: repo3.id, baseBranch: "main" })).setup.id, otherSetup.id);

    await reconcileAndPersistProjects(db);
    for (const id of [binding.id, bound3.id]) {
      assert.equal(await db.auditLog.count({ where: { action: "repair_project_binding", entityId: id } }), 0, "合法保存不会被随后归并修复");
    }
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).defaultHostSetupId, repoSetup.id);
  });

  it("派单解析：物理缺失的旧默认检出不掩盖 PINNED/指定宿主机的 409", async () => {
    const tag = "missing-default";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const emptyProject = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` } });
    const missingId = `missing-setup-${suffix}`;

    for (const orcaProjectRefId of [null, emptyProject.id]) {
      // PINNED + 物理缺失默认检出
      await expectPluginError(
        resolveDispatchHostSetup(db, {
          binding: { hostPolicy: "PINNED", defaultHostSetupId: missingId, orcaProjectRefId },
          legacyRepoId: assets.repo.id,
          baseBranch: "main",
        }),
        409,
        "pinned_setup_not_ready",
      );
      // 显式指定失效检出优先于 PINNED 与默认值校验
      for (const hostPolicy of ["AUTO", "PINNED"]) {
        await expectPluginError(
          resolveDispatchHostSetup(db, {
            binding: { hostPolicy, defaultHostSetupId: missingId, orcaProjectRefId },
            legacyRepoId: assets.repo.id,
            requestedHostSetupId: `missing-request-${suffix}`,
            baseBranch: "main",
          }),
          409,
          "host_setup_not_ready",
        );
      }
      // AUTO 无指定：物理缺失的默认值仍报 400，不回退 legacy 路由
      await expectPluginError(
        resolveDispatchHostSetup(db, {
          binding: { hostPolicy: "AUTO", defaultHostSetupId: missingId, orcaProjectRefId },
          legacyRepoId: assets.repo.id,
          baseBranch: "main",
        }),
        400,
        "invalid_default_setup",
      );
    }
    // 普通 AUTO 旧路由回退保持正常
    const fallback = await resolveDispatchHostSetup(db, {
      binding: { hostPolicy: "AUTO", defaultHostSetupId: null, orcaProjectRefId: null },
      legacyRepoId: assets.repo.id,
      baseBranch: "main",
    });
    assert.equal(fallback.setup.id, null);
    assert.equal(fallback.setup.legacyRepoId, assets.repo.id);
  });

  it("reconcile 锁内只归组活跃检出：快照后被软移除的唯一检出不重新归组、不留空活跃项目", async () => {
    const tag = "soft-removed";
    const node = await createNode(tag, true);
    const { setup } = await createSynthSetup(node.id, tag, "real");
    const projectIdsBefore = new Set((await db.orcaProject.findMany({ select: { id: true } })).map((p) => p.id));

    let fired = false;
    const proxied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "orcaProjectMergeOverride") {
          return new Proxy(target.orcaProjectMergeOverride, {
            get(inner, innerProp) {
              const orig = Reflect.get(inner, innerProp);
              if (innerProp === "findMany") {
                return async (...args: unknown[]) => {
                  const out = await (orig as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
                  if (!fired) {
                    fired = true;
                    await db.orcaHostSetup.update({ where: { id: setup.id }, data: { removedAt: new Date() } });
                  }
                  return out;
                };
              }
              return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown).bind(inner) : orig;
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await reconcileAndPersistProjects(proxied);
    assert.ok(fired, "钩子应当触发");
    const after = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setup.id } });
    assert.ok(after.removedAt, "检出保持软移除");
    assert.equal(after.projectId, null, "已软移除的检出不得被重新挂到逻辑项目");
    const created = (await db.orcaProject.findMany({ select: { id: true } })).filter((p) => !projectIdsBefore.has(p.id));
    assert.deepEqual(created, [], "不得为已软移除的检出新建空逻辑项目");
  });

  it("绑定仓库归属口径统一：仓库检出已软移除时两个写入口对跨逻辑项目默认检出同样 400", async () => {
    const tag = "soft-owner";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const p1 = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-p1-${suffix}`, kind: "git", displayName: `P1-${tag}-${suffix}` } });
    const p2 = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-p2-${suffix}`, kind: "git", displayName: `P2-${tag}-${suffix}` } });
    const { instance, setup: repoSetup } = await createSynthSetup(node.id, tag, "real", p1.id);
    await db.orcaHostSetup.update({ where: { id: repoSetup.id }, data: { legacyRepoId: assets.repo.id, removedAt: new Date() } });
    const otherSetup = await createSetupOnInstance(instance.id, `${tag}-x`, p2.id);
    const sameProjectSetup = await createSetupOnInstance(instance.id, `${tag}-same`, p1.id);
    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: assets.repo.id, isPrimary: true } });
    const { project: project2 } = await createProjectAndTask(`${tag}-b`);

    for (const hostPolicy of ["AUTO", "PINNED"] as const) {
      await expectPluginError(
        updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: otherSetup.id, hostPolicy }),
        400,
        "invalid_default_setup",
      );
      await expectPluginError(
        bindRepoToProject(db, admin, { projectId: project2.id, repoId: assets.repo.id, defaultHostSetupId: otherSetup.id, hostPolicy }),
        400,
        "invalid_default_setup",
      );
    }
    const unchanged = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(unchanged.defaultHostSetupId, null);
    assert.equal(unchanged.orcaProjectRefId, null);
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: project2.id } }), 0, "不得留下绑定行");

    // 同一逻辑项目的活跃检出在两个入口同样被接受并上提到同一引用
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: sameProjectSetup.id });
    await bindRepoToProject(db, admin, { projectId: project2.id, repoId: assets.repo.id, defaultHostSetupId: sameProjectSetup.id });
    const viaPolicy = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    const viaBind = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: project2.id, repoId: assets.repo.id } });
    assert.equal(viaPolicy.orcaProjectRefId, p1.id);
    assert.equal(viaBind.orcaProjectRefId, p1.id);
    assert.equal(viaPolicy.defaultHostSetupId, sameProjectSetup.id);
    assert.equal(viaBind.defaultHostSetupId, sameProjectSetup.id);
  });

  it("push 远端按上提后的最终逻辑项目校验：范围外远端写入即拒，保存成功的远端派单可用", async () => {
    const tag = "push-scope";
    const node = await createNode(tag, true);
    const assets = await createCoreAssets(node.id, tag);
    const p2 = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-p2-${suffix}`, kind: "git", displayName: `P2-${tag}-${suffix}` } });
    const p3 = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-p3-${suffix}`, kind: "git", displayName: `P3-${tag}-${suffix}` } });
    const { instance, setup: target } = await createSynthSetup(node.id, tag, "real", p2.id);
    await db.orcaInstance.update({ where: { id: instance.id }, data: { protocolVersion: 3, lastHeartbeatAt: new Date() } });
    await db.orcaHostSetup.update({
      where: { id: target.id },
      data: { remotesJson: JSON.stringify([{ name: "origin", url: `https://git.example.com/${tag}/target.git` }]) },
    });
    // 无关逻辑项目的检出才有 fork 远端：旧的全局范围会放行它
    const unrelated = await createSetupOnInstance(instance.id, `${tag}-unrelated`, p3.id);
    await db.orcaHostSetup.update({
      where: { id: unrelated.id },
      data: { remotesJson: JSON.stringify([{ name: "fork", url: `https://git.example.com/${tag}/fork.git` }]) },
    });
    const { project } = await createProjectAndTask(tag);
    const binding = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: assets.repo.id, isPrimary: true } });
    const { project: project2 } = await createProjectAndTask(`${tag}-b`);
    const repo2 = await db.orcaRepo.create({
      data: { repoKey: `${node.id}:repo2-${tag}`, hostId: assets.host.id, orcaRepoId: `repo2-${tag}-${suffix}`, displayName: `Repo2-${tag}` },
    });

    // (a) AUTO + 本次上提到 p2：p2 范围内没有 fork 远端 → 两个入口都在写入时拒绝
    await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: target.id, pushRemoteName: "fork" }),
      400,
      "push_remote_forbidden",
    );
    const unchanged = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(unchanged.defaultHostSetupId, null);
    assert.equal(unchanged.orcaProjectRefId, null);
    assert.equal(unchanged.pushRemoteName, null);
    await expectPluginError(
      bindRepoToProject(db, admin, { projectId: project2.id, repoId: repo2.id, defaultHostSetupId: target.id, pushRemoteName: "fork" }),
      400,
      "push_remote_forbidden",
    );
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: project2.id } }), 0, "不得留下绑定行");

    // (b) 最终逻辑项目范围内的远端：保存成功且派单直接可用
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, defaultHostSetupId: target.id, pushRemoteName: "origin" });
    await bindRepoToProject(db, admin, { projectId: project2.id, repoId: repo2.id, defaultHostSetupId: target.id, pushRemoteName: "origin" });
    for (const [row, legacyRepoId] of [
      [await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } }), assets.repo.id],
      [await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: project2.id, repoId: repo2.id } }), repo2.id],
    ] as const) {
      assert.equal(row.orcaProjectRefId, p2.id);
      assert.equal(row.pushRemoteName, "origin");
      const resolved = await resolveDispatchHostSetup(db, { binding: row, legacyRepoId, baseBranch: "main" });
      assert.equal(resolved.setup.id, target.id);
      assert.equal(resolved.pushRemoteName, "origin");
    }

    // (c) 已上提绑定沿用旧远端改其他字段不受影响；改成范围外远端仍被拒
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, enableQaReview: false });
    await expectPluginError(
      updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, pushRemoteName: "fork" }),
      400,
      "push_remote_forbidden",
    );
  });

  it("reconcile 挂载只认活跃检出：锁内重读后被软移除则删除刚新建的空逻辑项目", async () => {
    const tag = "interleave";
    const node = await createNode(tag, true);
    const { setup } = await createSynthSetup(node.id, tag, "real");
    const projectIdsBefore = new Set((await db.orcaProject.findMany({ select: { id: true } })).map((p) => p.id));

    // 模拟同连接穿插：分组事务内刚新建项目之后、挂载检出之前，该检出被软移除
    let fired = false;
    const proxied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "$transaction") {
          return (fn: (tx: unknown) => Promise<unknown>, opts?: unknown) =>
            (Reflect.get(target, prop) as (f: unknown, o?: unknown) => Promise<unknown>).call(
              target,
              (tx: typeof db) =>
                fn(
                  new Proxy(tx, {
                    get(txTarget, txProp, txReceiver) {
                      if (txProp === "orcaProject") {
                        return new Proxy(txTarget.orcaProject, {
                          get(inner, innerProp) {
                            const orig = Reflect.get(inner, innerProp);
                            if (innerProp === "create") {
                              return async (...args: unknown[]) => {
                                const out = await (orig as (...a: unknown[]) => Promise<unknown>).apply(inner, args);
                                if (!fired) {
                                  fired = true;
                                  await txTarget.orcaHostSetup.update({ where: { id: setup.id }, data: { removedAt: new Date() } });
                                }
                                return out;
                              };
                            }
                            return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown).bind(inner) : orig;
                          },
                        });
                      }
                      return Reflect.get(txTarget, txProp, txReceiver);
                    },
                  }),
                ),
              opts,
            );
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await reconcileAndPersistProjects(proxied);
    assert.ok(fired, "钩子应当触发");
    const after = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setup.id } });
    assert.ok(after.removedAt);
    assert.equal(after.projectId, null, "已软移除的检出不得被挂载");
    const created = (await db.orcaProject.findMany({ select: { id: true } })).filter((p) => !projectIdsBefore.has(p.id));
    assert.deepEqual(created, [], "刚新建的空逻辑项目必须在同一事务内删除");
  });

  it("ingest 软移除检出走写锁事务，且同步后不产生 0 活跃检出的逻辑项目", async () => {
    const tag = "ingest-soft";
    const node = await createNode(tag, true);
    const payload = {
      protocolVersion: 3,
      bridgeVersion: "3.5.0",
      platform: "darwin",
      syncedAt: new Date().toISOString(),
      layer: "inventory",
      instance: { installationId: `inst-${tag}-${suffix}`, runtimeId: `runtime-${tag}-${suffix}`, name: `Machine-${tag}-${suffix}`, platform: "darwin", agents: [] },
      complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
      peers: [], setups: [], worktrees: [], bots: [], automations: [], runs: [], workers: [], sessions: [], usage: [], ports: [],
    };
    const first = await ingestBridgeSyncV3(db, node, payload as never, new Date());
    const setup = await createSetupOnInstance(first.instanceId, tag);
    await reconcileAndPersistProjects(db);
    const assigned = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setup.id } });
    assert.ok(assigned.projectId, "检出先获得逻辑项目");

    // 根连接上不得直接软移除检出（必须在 withOrcaWriteTransaction 内）
    let rootSoftRemovals = 0;
    const proxied = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "orcaHostSetup") {
          return new Proxy(target.orcaHostSetup, {
            get(inner, innerProp) {
              const orig = Reflect.get(inner, innerProp);
              if (innerProp === "updateMany") {
                return (args: { data?: { removedAt?: unknown } }) => {
                  if (args?.data?.removedAt) rootSoftRemovals += 1;
                  return (orig as (a: unknown) => unknown).call(inner, args);
                };
              }
              return typeof orig === "function" ? (orig as (...a: unknown[]) => unknown).bind(inner) : orig;
            },
          });
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    await ingestBridgeSyncV3(proxied, node, payload as never, new Date());
    assert.equal(rootSoftRemovals, 0, "软移除不得绕过写锁事务");
    const after = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: setup.id } });
    assert.ok(after.removedAt, "清单外的检出被软移除");
    assert.equal(await db.orcaProject.count({ where: { id: assigned.projectId! } }), 0, "失去全部活跃检出且无引用的逻辑项目被清理");

    // 真并发：软移除同步与归并同时进行，新出现的逻辑项目都必须有活跃检出
    const before = new Set((await db.orcaProject.findMany({ select: { id: true } })).map((p) => p.id));
    for (let round = 0; round < 4; round++) {
      await createSetupOnInstance(first.instanceId, `${tag}-r${round}`);
      await Promise.all([ingestBridgeSyncV3(db, node, payload as never, new Date()), reconcileAndPersistProjects(db)]);
    }
    const fresh = await db.orcaProject.findMany({ where: { hostSetups: { none: { removedAt: null } } }, select: { id: true } });
    assert.deepEqual(fresh.filter((p) => !before.has(p.id)), [], "不产生 0 活跃检出的逻辑项目");
  });

  it("AUTO 派单：配置 push 远端时稳定选中具备该安全远端的就绪检出", async () => {
    const tag = "auto-push";
    const op = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` } });
    const nodeA = await createNode(`${tag}-a`, true);
    const nodeB = await createNode(`${tag}-b`, true);
    const assets = await createCoreAssets(nodeA.id, tag);
    // A 稳定顺序在前但缺 fork 远端；B 具备
    const { instance: instA, setup: lacking } = await createSynthSetup(nodeA.id, `${tag}-a`, "real", op.id);
    const { instance: instB, setup: capable } = await createSynthSetup(nodeB.id, `${tag}-b`, "real", op.id);
    const online = { protocolVersion: 3, lastHeartbeatAt: new Date() };
    await db.orcaInstance.update({ where: { id: instA.id }, data: online });
    await db.orcaInstance.update({ where: { id: instB.id }, data: online });
    await db.orcaHostSetup.update({ where: { id: lacking.id }, data: { remotesJson: JSON.stringify([{ name: "origin", url: `https://git.example.com/${tag}/a.git` }]) } });
    await db.orcaHostSetup.update({
      where: { id: capable.id },
      data: { remotesJson: JSON.stringify([{ name: "origin", url: `https://git.example.com/${tag}/a.git` }, { name: "fork", url: `https://git.example.com/${tag}/fork.git` }]) },
    });
    const { project } = await createProjectAndTask(tag);
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: assets.repo.id, isPrimary: true, orcaProjectRefId: op.id } });
    const resolve = (binding: { pushRemoteName: string | null; hostPolicy?: string; defaultHostSetupId?: string | null }, extra: { requestedPushRemoteName?: string } = {}) =>
      resolveDispatchHostSetup(db, {
        binding: { hostPolicy: "AUTO", defaultHostSetupId: null, orcaProjectRefId: op.id, ...binding },
        legacyRepoId: assets.repo.id,
        baseBranch: "main",
        ...extra,
      });

    // 基线：无 push 远端时按稳定顺序选中 A
    const baseline = await resolve({ pushRemoteName: null });
    assert.equal(baseline.setup.id, lacking.id);

    // 保存入口放行（B 具备该远端），派单必须稳定选中 B 而不是报 400
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, pushRemoteName: "fork" });
    for (let i = 0; i < 3; i++) {
      const resolved = await resolve({ pushRemoteName: "fork" });
      assert.equal(resolved.setup.id, capable.id);
      assert.equal(resolved.pushRemoteName, "fork");
      assert.equal(resolved.options.length, 2, "候选清单仍列出全部检出");
      assert.ok(resolved.options.every((o) => o.ready), "未选中的就绪检出仍标记为就绪");
      assert.equal(resolved.selection.candidates.length, 2);
    }
    // 派单时临时指定的 push 远端同样参与筛选
    assert.equal((await resolve({ pushRemoteName: null }, { requestedPushRemoteName: "fork" })).setup.id, capable.id);

    // PINNED 不改派：固定在缺远端的 A 上仍按契约报错
    await expectPluginError(resolve({ pushRemoteName: "fork", hostPolicy: "PINNED", defaultHostSetupId: lacking.id }), 400, "push_remote_forbidden");

    // 没有任何就绪检出具备该远端（B 离线）时才报 400 push_remote_forbidden
    await db.orcaInstance.update({ where: { id: instB.id }, data: { lastHeartbeatAt: new Date(Date.now() - 24 * 3600_000) } });
    await expectPluginError(resolve({ pushRemoteName: "fork" }), 400, "push_remote_forbidden");
  });

  it("派单表单默认继承绑定 push 远端：原样提交走 B/fork，仅显式选择才提交单次覆盖", async () => {
    const tag = "draft-push";
    // 写事务内会重新加载操作人的数据库角色权限：合成超管的 permissions 必须落库，锁内 orca:dispatch 校验才通过
    await syncActorRole(db, admin);
    const op = await db.orcaProject.create({ data: { projectKey: `opk-${tag}-${suffix}`, kind: "git", displayName: `OP-${tag}-${suffix}` } });
    const nodeA = await createNode(`${tag}-a`, true);
    const nodeB = await createNode(`${tag}-b`, true);
    const assets = await createCoreAssets(nodeA.id, tag);
    // A/B 都有 origin 且检出自身默认远端都是 origin；只有 B 有 fork
    const { instance: instA, setup: setupA } = await createSynthSetup(nodeA.id, `${tag}-a`, "real", op.id);
    const { instance: instB, setup: setupB } = await createSynthSetup(nodeB.id, `${tag}-b`, "real", op.id);
    const online = { protocolVersion: 3, lastHeartbeatAt: new Date() };
    await db.orcaInstance.update({ where: { id: instA.id }, data: online });
    await db.orcaInstance.update({ where: { id: instB.id }, data: online });
    const origin = { name: "origin", url: `https://git.example.com/${tag}/a.git` };
    await db.orcaHostSetup.update({ where: { id: setupA.id }, data: { pushRemoteName: "origin", remotesJson: JSON.stringify([origin]) } });
    await db.orcaHostSetup.update({
      where: { id: setupB.id },
      data: { pushRemoteName: "origin", remotesJson: JSON.stringify([origin, { name: "fork", url: `https://git.example.com/${tag}/fork.git` }]) },
    });
    const { project, task } = await createProjectAndTask(tag);
    taskSeq += 1;
    const task2 = await db.task.create({ data: { projectId: project.id, no: taskSeq, title: `移除节点测试任务-${tag}-2`, reporterId: adminDbId } });
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: assets.repo.id, isPrimary: true, orcaProjectRefId: op.id } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: assets.bot.id, isPrimary: true } });
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, hostPolicy: "AUTO", pushRemoteName: "fork" });

    // 派单选项：预选 B，继承远端为绑定配置的 fork（检出自身默认远端仍如实返回 origin）
    const options = await getProjectOrcaDispatchOptions(db, admin, project.id);
    const auto = options.hostOptions?.find((h) => h.autoSelected);
    assert.equal(auto?.setupId, setupB.id);
    assert.equal(auto?.pushRemoteName, "origin");
    assert.equal(auto?.defaultPushRemoteName, "fork");
    assert.equal(options.hostOptions?.find((h) => h.setupId === setupA.id)?.defaultPushRemoteName, "fork");

    // 表单默认值：不带任何单次覆盖，展示的默认远端是 fork
    const draft = defaultOrcaDraftConfig(options);
    assert.equal(draft.hostSetupId, "auto");
    assert.equal(draft.pushRemoteName, null);
    assert.equal(orcaDraftPushRemoteOverride(draft), undefined);
    assert.equal(orcaDraftInheritedPushRemote(orcaDraftChosenHost(options, draft.hostSetupId)), "fork");

    const submit = (taskId: string, config: typeof draft) =>
      dispatchTaskToOrca(db, admin, {
        taskId,
        targetRepoId: config.targetRepoId,
        assignedBotId: assets.bot.id,
        baseBranch: config.baseBranch,
        executionMode: config.executionMode,
        startNow: true,
        hostSetupId: config.hostSetupId === "auto" ? undefined : config.hostSetupId,
        workMode: config.workMode,
        pushRemoteName: orcaDraftPushRemoteOverride(config),
      } as never, { wakeFetch: (async () => new Response(null, { status: 204 })) as never });
    const landed = async (res: { runId: string; commandId: string | null }) => {
      const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: res.runId } });
      const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId! } });
      const payload = JSON.parse(cmd.payloadJson) as { hostSetupId?: string; pushRemoteName?: string };
      return { run, cmd, payload };
    };

    // 原样提交：任务与排队命令都落在 B/fork
    const untouched = await landed(await submit(task.id, draft));
    assert.equal(untouched.run.targetHostSetupId, setupB.id);
    assert.equal(untouched.run.targetInstanceId, instB.id);
    assert.equal(untouched.run.pushRemoteName, "fork");
    assert.equal(untouched.payload.hostSetupId, setupB.id);
    assert.equal(untouched.payload.pushRemoteName, "fork");
    assert.equal(untouched.cmd.targetInstanceId, instB.id);
    assert.equal(untouched.cmd.nodeId, nodeB.id);

    // 用户显式选择 origin 才提交单次覆盖，命令按覆盖值下发
    const explicit = { ...draft, pushRemoteName: "origin" };
    assert.equal(orcaDraftPushRemoteOverride(explicit), "origin");
    const overridden = await landed(await submit(task2.id, explicit));
    assert.equal(overridden.run.pushRemoteName, "origin");
    assert.equal(overridden.payload.pushRemoteName, "origin");
    assert.equal(overridden.payload.hostSetupId, overridden.run.targetHostSetupId);

    // 切换主机检出会清空单次覆盖，回到继承绑定配置
    const switched = orcaDraftWithHost(explicit, setupB.id);
    assert.equal(switched.hostSetupId, setupB.id);
    assert.equal(orcaDraftPushRemoteOverride(switched), undefined);
    assert.equal(orcaDraftInheritedPushRemote(orcaDraftChosenHost(options, switched.hostSetupId)), "fork");
    assert.equal(orcaDraftWithHost(switched, "auto").hostSetupId, "auto");

    // 手动切到只有 origin 的检出 A：覆盖被清空、继承的 fork 该检出没有，远端选择器必须保持可见
    const onA = orcaDraftWithHost(draft, setupA.id);
    const hostA = orcaDraftChosenHost(options, onA.hostSetupId);
    assert.deepEqual(hostA?.remotes, ["origin"]);
    assert.equal(orcaDraftPushRemoteOverride(onA), undefined);
    assert.equal(orcaDraftInheritedPushRemoteMissing(hostA), true);
    assert.equal(orcaDraftShowsPushRemotePicker(hostA), true);
    assert.equal(orcaDraftShowsPushRemotePicker(orcaDraftChosenHost(options, "auto")), true, "多远端检出照常展示");
    assert.equal(orcaDraftInheritedPushRemoteMissing(orcaDraftChosenHost(options, "auto")), false);
    assert.equal(orcaDraftShowsPushRemotePicker(null), false);
    taskSeq += 1;
    const task3 = await db.task.create({ data: { projectId: project.id, no: taskSeq, title: `移除节点测试任务-${tag}-3`, reporterId: adminDbId } });
    // 不改选直接提交会被拒绝，且不落任何研发流程
    await expectPluginError(submit(task3.id, onA), 400, "push_remote_forbidden");
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task3.id } }), 0);
    // 用户在选择器里选中 origin：提交带显式覆盖，并在 A 正常排队
    const pickedOnA = { ...onA, pushRemoteName: "origin" };
    assert.equal(orcaDraftPushRemoteOverride(pickedOnA), "origin");
    const queuedOnA = await landed(await submit(task3.id, pickedOnA));
    assert.equal(queuedOnA.run.targetHostSetupId, setupA.id);
    assert.equal(queuedOnA.run.targetInstanceId, instA.id);
    assert.equal(queuedOnA.run.pushRemoteName, "origin");
    assert.equal(queuedOnA.payload.hostSetupId, setupA.id);
    assert.equal(queuedOnA.payload.pushRemoteName, "origin");
    assert.equal(queuedOnA.cmd.targetInstanceId, instA.id);
    assert.equal(queuedOnA.cmd.nodeId, nodeA.id);
    assert.equal(queuedOnA.cmd.status, "QUEUED");

    // 绑定未配置 push 远端时继承检出自身默认远端
    await updateProjectBindingPolicy(db, admin, { projectId: project.id, repoId: assets.repo.id, pushRemoteName: null });
    const plain = await getProjectOrcaDispatchOptions(db, admin, project.id);
    assert.ok(plain.hostOptions?.length === 2 && plain.hostOptions.every((h) => h.defaultPushRemoteName === "origin"));
    assert.equal(orcaDraftPushRemoteOverride(defaultOrcaDraftConfig(plain)), undefined);
    // 唯一远端就是继承远端时无需选择器
    assert.equal(orcaDraftShowsPushRemotePicker(orcaDraftChosenHost(plain, setupA.id)), false);
    assert.equal(orcaDraftShowsPushRemotePicker(orcaDraftChosenHost(plain, setupB.id)), true);
  });

});
