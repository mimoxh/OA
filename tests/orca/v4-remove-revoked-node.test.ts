// 已撤销 Orca Bridge 节点「移除记录」的事务清理、阻断与跨节点隔离回归
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { removeRevokedBridgeNode } from "@/lib/orca/bridge";
import { OrcaPluginError } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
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

  async function createNode(tag: string, enabled: boolean) {
    return db.orcaBridgeNode.create({
      data: {
        name: `Node-${tag}-${suffix}`,
        tokenHash: `secret-hash-${tag}-${suffix}`,
        tokenPrefix: `secret-prefix-${tag}-${suffix}`,
        platform: "darwin",
        bridgeVersion: "3.5.0",
        enabled,
        createdById: adminDbId,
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
      data: { nodeId, hostId: host.id, commandType: "session.send_message", payloadJson: "{}" },
    });
    return { host, repo, bot, session, command };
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

  it("普通成员返回 403 forbidden，写入 denied 审计且节点仍保留", async () => {
    const node = await createNode("member-denied", false);
    await expectPluginError(removeRevokedBridgeNode(db, member, node.id), 403, "forbidden");
    const denied = await db.auditLog.findFirst({
      where: { action: "denied", entityType: "orca_bridge", entityId: `remove_node:${node.id}`, userId: memberDbId },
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

  it("成功移除已撤销节点：级联清理旧资产、保留真实实例身份且绝不影响同机重新配对的新节点", async () => {
    const n1 = await createNode("old", false);
    const n2Seed = await createNode("new", true);
    const n2 = await db.orcaBridgeNode.update({ where: { id: n2Seed.id }, data: { name: n1.name } });
    assert.equal(n2.platform, n1.platform);
    const oldAssets = await createCoreAssets(n1.id, "old");
    const oldCommand2 = await db.orcaCommand.create({ data: { nodeId: n1.id, commandType: "task.cancel_requested", payloadJson: "{}" } });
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
    const taskLink = await db.orcaTaskLink.create({
      data: {
        taskId: task.id,
        projectId: project.id,
        botId: oldAssets.bot.id,
        sessionId: oldAssets.session.id,
        commandId: oldAssets.command.id,
        source: "task_drawer",
        createdById: adminDbId,
      },
    });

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

    const linkAfter = await db.orcaTaskLink.findUniqueOrThrow({ where: { id: taskLink.id } });
    assert.equal(linkAfter.botId, null);
    assert.equal(linkAfter.sessionId, null);
    assert.equal(linkAfter.commandId, null);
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
});
