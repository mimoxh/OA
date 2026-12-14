// OA × Orca v5 Phase 1 QA round-25：同源会话折叠、孤儿实例 fail-closed、未知 task.* 回执零写入与脱敏文本上限收敛回归。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import {
  buildSessionRowResolver,
  canProjectSessionSnapshot,
  isSameSourceSessionRow,
  loadFailClosedHiddenWorkerDispatchIds,
  loadInstanceNodeIds,
  loadSessionOrcaIdVisibility,
} from "@/lib/orca/v3/session-link";
import { convertSessionToTask } from "@/lib/orca/session-chat";
import { completeBridgeCommand, failBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { taskRunReceiptScope } from "@/lib/orca/run-write-policy";
import { clampRedactedBotIdentityText, redactBotIdentityText, type HiddenBotIdentity } from "@/lib/orca/bot-identity";
import { syncActorRole } from "./actor-role";

const currentUser: CurrentUser | null = null;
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

const ids: Record<string, string> = {};
let suffix = "";
const wakeOk = async () => new Response(null);

function actorOf(key: string, permissions: readonly string[], scope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}
const ownerActor = () => actorOf("owner", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "ALL");
const memberActor = () => actorOf("member", ["pms:view", "orca:view"], "SELF");

async function expectPluginError(promise: Promise<unknown>, status: number, code: string): Promise<OrcaPluginError> {
  try {
    await promise;
    assert.fail(`expected ${status}/${code}`);
  } catch (err) {
    assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return err;
  }
  throw new Error("unreachable");
}

function inventoryPayload(installationId: string) {
  return {
    protocolVersion: 3 as const,
    bridgeVersion: "3.5.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory" as const,
    instance: {
      installationId,
      runtimeId: `runtime-${installationId}`,
      name: "R25OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r25-alpha",
      orcaProjectId: "github:acme/r25-alpha",
      displayName: "r25-alpha",
      kind: "git",
      localPath: "/private/r25-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r25-alpha.git" }],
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
      orcaBotId: "bot-r25-alpha",
      name: "R25AlphaBot",
      agent: "codex",
      specialty: "全栈研发",
      paused: false,
      chatCount: 1,
      tools: [],
      itemCounts: {},
      items: [],
    }],
    automations: [],
    runs: [],
    workers: [],
    sessions: [{
      orcaSessionId: "home-r25-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r25-alpha",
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

async function createTask(reporterId = ids.owner) {
  const max = await db.task.aggregate({ where: { projectId: ids.project }, _max: { no: true } });
  const no = (max._max.no ?? 0) + 1;
  return db.task.create({
    data: { projectId: ids.project, no, title: `R25 任务 ${no}`, reporterId, status: "TODO" },
  });
}

async function createRun(status = "DEVELOPING", extra: Record<string, unknown> = {}) {
  const task = await createTask();
  const roundToken = `r25-round-${task.id}`;
  const run = await db.taskOrcaRun.create({
    data: {
      taskId: task.id,
      projectId: ids.project,
      targetRepoId: ids.repoA,
      assignedBotId: ids.botA,
      baseBranch: "main",
      status,
      statusText: `status-${task.id}`,
      statusUpdatedAt: new Date("2024-01-01T00:00:00Z"),
      checkpointJson: JSON.stringify({ roundToken }),
      triggeredById: ids.owner,
      ...extra,
    } as never,
  });
  return { task, run, roundToken };
}

async function insertCommand(input: { taskId: string; commandType: string; payload: Record<string, unknown> }) {
  return db.orcaCommand.create({
    data: {
      nodeId: ids.nodeA,
      hostId: ids.hostA,
      targetInstanceId: ids.instanceA,
      projectId: ids.project,
      taskId: input.taskId,
      commandType: input.commandType,
      payloadJson: JSON.stringify(input.payload),
      status: "CLAIMED",
      claimLeaseUntil: new Date(Date.now() + 60_000),
    },
  });
}

async function createWorktree(workspaceKey: string, agents: unknown[]) {
  return db.orcaWorktree.create({
    data: {
      instanceId: ids.instanceA,
      hostSetupId: ids.setupA,
      workspaceKey,
      kind: "repo",
      name: workspaceKey,
      branch: "main",
      isMain: false,
      isArchived: false,
      agentsJson: JSON.stringify(agents),
      lastSeenAt: new Date(),
      lastActivityAt: new Date(),
    },
  });
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r25-${suffix}`, name: "qa-r25", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "userB", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r25-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());
  await syncActorRole(db, memberActor());

  const nodeA = await db.orcaBridgeNode.create({
    data: { name: "R25OwnerNode", tokenHash: `qa-r25-a-${suffix}`, tokenPrefix: `oa_qa_r25_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = nodeA.id;
  await ingestBridgeSyncV3(db, nodeA, inventoryPayload(`inst-r25-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r25-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r25-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  const nodeB = await db.orcaBridgeNode.create({
    data: { name: "R25ForeignNode", tokenHash: `qa-r25-b-${suffix}`, tokenPrefix: `oa_qa_r25b_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.userB },
  });
  ids.nodeB = nodeB.id;
  ids.hostB = (await db.orcaHost.create({ data: { hostKey: `${nodeB.id}:local`, nodeId: nodeB.id, orcaHostId: "local", name: "R25ForeignHost" } })).id;
  ids.instanceB = (await db.orcaInstance.create({ data: { installationId: `inst-r25-b-${suffix}`, nodeId: nodeB.id, legacyHostId: ids.hostB, name: "R25ForeignInstance" } })).id;

  const project = await db.project.create({
    data: {
      code: `QAR25${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round25 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "member" }] },
    },
  });
  ids.project = project.id;
  await db.projectOrcaBinding.create({
    data: {
      projectId: project.id,
      repoId: ids.repoA,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: ids.logicalA,
      defaultHostSetupId: ids.setupA,
      hostPolicy: "PINNED",
      createdById: ids.owner,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botA, isPrimary: true, createdById: ids.owner } });
});

after(async () => {
  await db.$disconnect();
});

const overviewAgentKeys = async () =>
  ((await loadOrcaOverview(db, ownerActor())).activeAgents as { workspaceKey?: string; sessionId?: string | null }[]);
const activeAgentCountA = async () =>
  (await listLogicalProjects(db, ownerActor())).find((p) => p.id === ids.logicalA)?.activeAgentCount;

describe("R25-M1 总览折叠只认快照同源副本", () => {
  it("agents：节点 B 的关闭 / 归档 / legacy 同名会话不折叠节点 A 快照；节点 A 同源副本折叠", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const raw = `r25-fold-${sfx}`;
    const workspaceKey = `r25-fold-wt-${sfx}`;
    await createWorktree(workspaceKey, [{ orcaSessionId: raw, agentType: "codex", state: "working", toolName: "foldtool" }]);

    const present = async () => (await overviewAgentKeys()).some((a) => a.workspaceKey === workspaceKey);
    assert.equal(await present(), true, "无会话行时快照可见");

    const foreign = await db.orcaSession.create({
      data: { sessionKey: `r25-fold-f-${sfx}`, orcaSessionId: raw, sessionKind: "worker_dispatch", hostId: ids.hostB, instanceId: ids.instanceB, botId: null, title: "外节点私有会话", state: "closed" },
    });
    assert.equal(await present(), true, "节点 B closed 行不得折叠节点 A 快照");
    assert.equal(await activeAgentCountA(), 1);

    await db.orcaSession.update({ where: { id: foreign.id }, data: { state: "ARCHIVED" } });
    assert.equal(await present(), true, "节点 B ARCHIVED 行不得折叠节点 A 快照");
    assert.equal(await activeAgentCountA(), 1);

    await db.orcaSession.update({ where: { id: foreign.id }, data: { instanceId: null } });
    assert.equal(await present(), true, "节点 B legacy 行不得折叠节点 A 快照");
    assert.equal(await activeAgentCountA(), 1);

    const own = await db.orcaSession.create({
      data: { sessionKey: `r25-fold-a-${sfx}`, orcaSessionId: raw, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "本节点同源会话", state: "closed" },
    });
    assert.equal(await present(), false, "节点 A 同源 closed 行折叠本节点快照");

    await db.orcaSession.update({ where: { id: own.id }, data: { instanceId: null } });
    assert.equal(await present(), false, "节点 A legacy 同源行同样折叠");

    await db.orcaSession.update({ where: { id: own.id }, data: { state: "working" } });
    const agents = await overviewAgentKeys();
    const entry = agents.find((a) => a.workspaceKey === workspaceKey);
    assert.ok(entry, "同源行恢复 working 后重新计入");
    assert.equal(entry?.sessionId, own.id, "sessionId 解析到本节点同源行");
  });

  it("bot chats：外节点关闭副本不折叠；本节点关闭副本折叠；同源去重、跨节点各自成条", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const raw2 = `r25-chat-${sfx}`;
    const botB = await db.orcaBot.create({
      data: { botKey: `r25-chat-botb-${sfx}`, hostId: ids.hostB, orcaBotId: `r25-chat-botb-orca-${sfx}`, name: `R25ChatBotB${sfx}`, agent: "codex", specialty: "外节点", instanceId: ids.instanceB, roleTag: "general", ownerUserId: ids.userB },
    });
    const ownerChat = await db.orcaSession.create({
      data: { sessionKey: `r25-chat-a-${sfx}`, orcaSessionId: raw2, sessionKind: "bot_chat", hostId: ids.hostA, instanceId: ids.instanceA, botId: ids.botA, title: `r25chatA${sfx}`, state: "working" },
    });
    const chatIds = async () => (await loadOrcaOverview(db, ownerActor())).activeBotChats.map((c: { sessionId: string }) => c.sessionId);
    assert.ok((await chatIds()).includes(ownerChat.id), "基线：进行中 bot_chat 可见");

    const foreignClosed = await db.orcaSession.create({
      data: { sessionKey: `r25-chat-f-${sfx}`, orcaSessionId: raw2, sessionKind: "bot_chat", hostId: ids.hostB, instanceId: ids.instanceB, botId: botB.id, title: `r25chatF${sfx}`, state: "closed" },
    });
    assert.ok((await chatIds()).includes(ownerChat.id), "节点 B 关闭副本不得折叠节点 A 会话");
    await db.orcaSession.update({ where: { id: foreignClosed.id }, data: { instanceId: null } });
    assert.ok((await chatIds()).includes(ownerChat.id), "节点 B legacy 关闭副本同样不得折叠");
    await db.orcaSession.delete({ where: { id: foreignClosed.id } });

    await db.orcaSession.create({
      data: { sessionKey: `r25-chat-ac-${sfx}`, orcaSessionId: raw2, sessionKind: "bot_chat", hostId: ids.hostA, instanceId: ids.instanceA, botId: ids.botA, title: `r25chatAC${sfx}`, state: "closed" },
    });
    assert.equal((await chatIds()).includes(ownerChat.id), false, "节点 A 同源关闭副本折叠本节点会话");
    await db.orcaSession.delete({ where: { sessionKey: `r25-chat-ac-${sfx}` } });
    assert.ok((await chatIds()).includes(ownerChat.id), "关闭副本移除后恢复");

    // 去重：节点 A 上实例行 + legacy 行两个 working 副本只出一条
    const raw3 = `r25-dup-${sfx}`;
    const dupTitle = `r25dup${sfx}`;
    await db.orcaSession.create({
      data: { sessionKey: `r25-dup-i-${sfx}`, orcaSessionId: raw3, sessionKind: "bot_chat", hostId: ids.hostA, instanceId: ids.instanceA, botId: ids.botA, title: dupTitle, state: "working", lastActivityAt: new Date() },
    });
    await db.orcaSession.create({
      data: { sessionKey: `r25-dup-l-${sfx}`, orcaSessionId: raw3, sessionKind: "bot_chat", hostId: ids.hostA, instanceId: null, botId: ids.botA, title: dupTitle, state: "working", lastActivityAt: new Date(Date.now() - 1000) },
    });
    const countByTitle = async () => (await loadOrcaOverview(db, ownerActor())).activeBotChats.filter((c: { title: string }) => c.title === dupTitle).length;
    assert.equal(await countByTitle(), 1, "同节点同源 working 副本去重为一条");

    // 节点 B 上同原始 id 的 working 副本（owner 经授权可见）不作为同源副本去重，各自成条
    await db.orcaBotGrant.create({ data: { botId: botB.id, granteeUserId: ids.owner, grantedById: ids.userB } });
    await db.orcaSession.create({
      data: { sessionKey: `r25-dup-b-${sfx}`, orcaSessionId: raw3, sessionKind: "bot_chat", hostId: ids.hostB, instanceId: ids.instanceB, botId: botB.id, title: dupTitle, state: "working", lastActivityAt: new Date(Date.now() - 500) },
    });
    assert.equal(await countByTitle(), 2, "跨节点同原始 id 会话各自成条");
  });
});

describe("R25-M2 孤儿实例 fail-closed", () => {
  it("无 nodeId / legacyHostId 的实例处处不匹配；legacyHostId 控制组可解析", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const orphan = await db.orcaInstance.create({ data: { installationId: `inst-r25-orphan-${sfx}`, name: "R25Orphan" } });
    const nodeByInstance = await loadInstanceNodeIds(db, [orphan.id, ids.instanceA]);
    assert.equal(nodeByInstance.get(orphan.id), null);
    const instanceRow = { instanceId: orphan.id, host: { nodeId: ids.nodeA } };
    const legacyRow = { instanceId: null, host: { nodeId: ids.nodeA } };
    assert.equal(isSameSourceSessionRow(instanceRow, orphan.id, nodeByInstance), false, "孤儿实例行 fail-closed");
    assert.equal(isSameSourceSessionRow(legacyRow, orphan.id, nodeByInstance), false, "孤儿实例 legacy 行 fail-closed");
    assert.equal(isSameSourceSessionRow({ instanceId: ids.instanceA, host: { nodeId: ids.nodeA } }, ids.instanceA, nodeByInstance), true);
    assert.equal(isSameSourceSessionRow(legacyRow, ids.instanceA, nodeByInstance), true);

    const raw = `r25-orphan-${sfx}`;
    const row = await db.orcaSession.create({
      data: { sessionKey: `r25-orphan-row-${sfx}`, orcaSessionId: raw, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: orphan.id, botId: null, title: "孤儿实例会话", state: "working", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner },
    });
    const snap = { instanceId: orphan.id, orcaSessionId: raw };
    const vis = await loadSessionOrcaIdVisibility(db, [snap], () => true);
    assert.equal(vis.visible.size, 0, "孤儿实例不进 visible");
    assert.equal(vis.hidden.size, 0, "孤儿实例也不进 hidden");
    assert.equal(canProjectSessionSnapshot(vis, snap, false), false);

    const ctrlRaw = `r25-ctrl-${sfx}`;
    const ctrlRow = await db.orcaSession.create({
      data: { sessionKey: `r25-ctrl-row-${sfx}`, orcaSessionId: ctrlRaw, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "控制组会话", state: "working", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner },
    });
    const pairs = [
      { instanceId: orphan.id, orcaSessionId: raw },
      { instanceId: ids.instanceA, orcaSessionId: ctrlRaw },
    ];
    let resolver = await buildSessionRowResolver(db, pairs);
    assert.equal(resolver(orphan.id, raw), null, "孤儿实例解析为 null");
    assert.equal(resolver(ids.instanceA, ctrlRaw), ctrlRow.id, "instanceA 控制组正常解析");
    assert.equal(resolver(ids.instanceA, raw), null, "孤儿行不为 instanceA 担保");

    await db.orcaSession.update({ where: { id: row.id }, data: { instanceId: null } });
    resolver = await buildSessionRowResolver(db, pairs);
    assert.equal(resolver(orphan.id, raw), null, "行转为 legacy 后孤儿实例仍为 null");
    assert.equal(resolver(ids.instanceA, raw), row.id, "同节点 legacy 行可为 instanceA 解析");

    const worker = {
      dispatchId: `r25-orphan-dispatch-${sfx}`,
      hostSetupId: ids.setupA,
      orcaSessionId: raw,
      originInstanceId: orphan.id,
      executorInstanceId: orphan.id,
    };
    const hidden = await loadFailClosedHiddenWorkerDispatchIds(db, [worker], { userId: ids.owner, sharedProjectIds: new Set([ids.project]) });
    assert.equal(hidden.has(worker.dispatchId), true, "孤儿实例 Worker 整条隐藏");
    assert.deepEqual(await filterVisibleWorkers(db, await resolveV3Access(db, memberActor()), [worker]), []);

    // 正向控制：仅带 legacyHostId（nodeA 下第二台主机）的实例可解析到 nodeA
    const hostA2 = await db.orcaHost.create({ data: { hostKey: `${ids.nodeA}:second-${sfx}`, nodeId: ids.nodeA, orcaHostId: `second-${sfx}`, name: "R25SecondHost" } });
    const instLegacy = await db.orcaInstance.create({ data: { installationId: `inst-r25-leg-${sfx}`, legacyHostId: hostA2.id, name: "R25LegacyInst" } });
    const legacyNodes = await loadInstanceNodeIds(db, [instLegacy.id]);
    assert.equal(legacyNodes.get(instLegacy.id), ids.nodeA);
    const legRaw = `r25-leg-${sfx}`;
    const legRow = await db.orcaSession.create({
      data: { sessionKey: `r25-leg-row-${sfx}`, orcaSessionId: legRaw, sessionKind: "worker_dispatch", hostId: hostA2.id, instanceId: instLegacy.id, botId: null, title: "legacy 控制会话", state: "working", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner },
    });
    let legResolver = await buildSessionRowResolver(db, [{ instanceId: instLegacy.id, orcaSessionId: legRaw }]);
    assert.equal(legResolver(instLegacy.id, legRaw), legRow.id, "legacyHostId 实例的实例行可解析");
    await db.orcaSession.update({ where: { id: legRow.id }, data: { instanceId: null } });
    legResolver = await buildSessionRowResolver(db, [{ instanceId: instLegacy.id, orcaSessionId: legRaw }]);
    assert.equal(legResolver(instLegacy.id, legRaw), legRow.id, "legacyHostId 实例的 legacy 行可解析");
  });
});

describe("R25-M3 未登记 task.* 回执只结算指令自身", () => {
  it("taskRunReceiptScope 单测：未知类型 / constructor / __proto__ 全 none", () => {
    for (const kind of ["progress", "complete", "fail"] as const) {
      assert.equal(taskRunReceiptScope("task.unknown_probe", kind), "none");
      assert.equal(taskRunReceiptScope("constructor", kind), "none");
      assert.equal(taskRunReceiptScope("__proto__", kind), "none");
    }
    assert.equal(taskRunReceiptScope("task.direct_develop", "progress"), "main");
    assert.equal(taskRunReceiptScope("task.direct_develop", "complete"), "main");
    assert.equal(taskRunReceiptScope("task.direct_develop", "fail"), "main");
    assert.equal(taskRunReceiptScope("task.cleanup_worktree", "progress"), "none");
    assert.equal(taskRunReceiptScope("task.cleanup_worktree", "complete"), "side");
    assert.equal(taskRunReceiptScope("task.cleanup_worktree", "fail"), "side");
  });

  it("MERGED / QUEUED 运行上 unknown_probe 回执对运行、任务与事件 0 写入，指令自身照结算", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const snapshotRun = async (runId: string) => db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } });
    const eventIds = async (runId: string) =>
      (await db.taskOrcaEvent.findMany({ where: { runId }, select: { id: true }, orderBy: { id: "asc" } })).map((e) => e.id);

    for (const status of ["MERGED", "QUEUED"] as const) {
      const key = status.toLowerCase();
      const token = `r25-u-token-${key}-${sfx}`;
      const marker = `r25-u-marker-${key}-${sfx}`;
      const { task, run } = await createRun(status, {
        statusText: `r25-u-status-${key}-${sfx}`,
        statusUpdatedAt: new Date("2024-03-04T05:06:07Z"),
        checkpointJson: JSON.stringify({ roundToken: token, marker }),
      });
      const before = await snapshotRun(run.id);
      const beforeEvents = await eventIds(run.id);
      const beforeTaskStatus = (await db.task.findUniqueOrThrow({ where: { id: task.id } })).status;
      const evilSession = `r25-evil-session-${key}-${sfx}`;
      const progressInput = {
        phaseStatus: "DEVELOPING",
        statusText: `evil-status-${key}-${sfx}`,
        checkpoint: { step: "evil", failedStep: "merge" },
        workBranch: `feat/evil-${key}-${sfx}`,
        remoteDispatchId: `evil-dispatch-${key}-${sfx}`,
        qaDispatchId: `evil-qa-${key}-${sfx}`,
        remoteWorktreeRef: `evilwt${key}${sfx}`,
        session: { orcaSessionId: evilSession, title: "evil session", state: "working", entries: [] },
      };
      const payloads = [
        { roundToken: token, runId: run.id, taskId: task.id },
        { runId: run.id, taskId: task.id },
      ];
      const assertUntouched = async (label: string) => {
        assert.deepEqual(await snapshotRun(run.id), before, `${status} ${label}：运行行 0 写入`);
        assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status, beforeTaskStatus, `${status} ${label}：任务状态不变`);
        assert.deepEqual(await eventIds(run.id), beforeEvents, `${status} ${label}：事件 0 新增`);
        assert.equal(await db.orcaSession.count({ where: { orcaSessionId: evilSession } }), 0, `${status} ${label}：不落 evil 会话`);
      };

      for (const [pi, payload] of payloads.entries()) {
        const progressCmd = await insertCommand({ taskId: task.id, commandType: "task.unknown_probe", payload });
        await reportBridgeCommandProgress(db, { id: ids.nodeA }, progressCmd.id, progressInput);
        await assertUntouched(`progress#${pi}`);
        const progressRow = await db.orcaCommand.findUniqueOrThrow({ where: { id: progressCmd.id } });
        assert.ok(progressRow.lastProgressAt, "progress 指令自身续租");
        assert.ok(progressRow.checkpointJson?.includes("evil"), "progress 指令自身 checkpoint 照写");

        const failCmd = await insertCommand({ taskId: task.id, commandType: "task.unknown_probe", payload });
        await failBridgeCommand(db, { id: ids.nodeA }, failCmd.id, { error: `evil-fail-${key}-${sfx}`, checkpoint: { failedStep: "merge" } });
        await assertUntouched(`fail#${pi}`);
        const failRow = await db.orcaCommand.findUniqueOrThrow({ where: { id: failCmd.id } });
        assert.equal(failRow.status, "FAILED");
        assert.ok(failRow.errorMessage?.includes(`evil-fail-${key}-${sfx}`));

        const failCmd2 = await insertCommand({ taskId: task.id, commandType: "task.unknown_probe", payload });
        await failBridgeCommand(db, { id: ids.nodeA }, failCmd2.id, { error: "evil cleanup", checkpoint: { failedStep: "cleanup" } });
        await assertUntouched(`fail-cleanup#${pi}`);

        const completeCmd = await insertCommand({ taskId: task.id, commandType: "task.unknown_probe", payload });
        await completeBridgeCommand(db, { id: ids.nodeA }, completeCmd.id, {
          mergeCommitSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
          worktreeCleaned: true,
          prUrl: "https://example.com/pr/1",
          botItemUid: `evil-item-${key}-${sfx}`,
          planMarkdown: "evil plan",
          session: { orcaSessionId: evilSession, title: "evil session", state: "working", entries: [] },
        });
        await assertUntouched(`complete#${pi}`);
        const completeRow = await db.orcaCommand.findUniqueOrThrow({ where: { id: completeCmd.id } });
        assert.equal(completeRow.status, "SUCCEEDED");
        assert.ok(completeRow.resultJson?.includes("evil plan"));
      }
    }
  });

  it("控制组：direct_develop 失败可翻转 QUEUED；cleanup 失败按 side 窄写 checkpoint", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);

    const queued = await createRun("QUEUED", {
      checkpointJson: JSON.stringify({ roundToken: `r25-c-token-q-${sfx}`, marker: `r25-c-marker-q-${sfx}` }),
    });
    const directPayload = { roundToken: `r25-c-token-q-${sfx}`, runId: queued.run.id, taskId: queued.task.id };
    const directFail = await insertCommand({ taskId: queued.task.id, commandType: "task.direct_develop", payload: directPayload });
    const eventsBefore = await db.taskOrcaEvent.count({ where: { runId: queued.run.id } });
    await failBridgeCommand(db, { id: ids.nodeA }, directFail.id, { error: `ctrl-fail-${sfx}`, checkpoint: { failedStep: "merge" } });
    const afterDirect = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: queued.run.id } });
    assert.equal(afterDirect.status, "FAILED", "direct_develop 主流程失败回执翻转状态");
    assert.ok((await db.taskOrcaEvent.count({ where: { runId: queued.run.id } })) > eventsBefore, "direct_develop 新增 failed 事件");

    const mergedToken = `r25-c-token-m-${sfx}`;
    const merged = await createRun("MERGED", {
      worktreeCleaned: false,
      checkpointJson: JSON.stringify({ roundToken: mergedToken, marker: `r25-c-marker-m-${sfx}` }),
    });
    const cleanupPayload = { roundToken: mergedToken, runId: merged.run.id, taskId: merged.task.id };
    const cleanupFail = await insertCommand({ taskId: merged.task.id, commandType: "task.cleanup_worktree", payload: cleanupPayload });
    await failBridgeCommand(db, { id: ids.nodeA }, cleanupFail.id, { error: "cleanup boom", checkpoint: { failedStep: "cleanup" } });
    const afterCleanup = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: merged.run.id } });
    assert.equal(afterCleanup.status, "MERGED", "清理失败不翻转主流程状态");
    assert.ok(afterCleanup.checkpointJson?.includes('"failedStep":"cleanup"'), "清理失败可写 failedStep cleanup");

    const cleanedToken = `r25-c-token-c-${sfx}`;
    const cleaned = await createRun("MERGED", {
      worktreeCleaned: true,
      checkpointJson: JSON.stringify({ roundToken: cleanedToken, marker: `r25-c-marker-c-${sfx}` }),
    });
    const cleanedBefore = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: cleaned.run.id } });
    const cleanedFail = await insertCommand({ taskId: cleaned.task.id, commandType: "task.cleanup_worktree", payload: { roundToken: cleanedToken, runId: cleaned.run.id, taskId: cleaned.task.id } });
    await failBridgeCommand(db, { id: ids.nodeA }, cleanedFail.id, { error: "cleanup boom", checkpoint: { failedStep: "cleanup" } });
    assert.deepEqual(await db.taskOrcaRun.findUniqueOrThrow({ where: { id: cleaned.run.id } }), cleanedBefore, "已清理运行完全不变");
  });
});

describe("R25-m1 脱敏增长收敛到字段上限", () => {
  async function cjkSecretSession(tag: string) {
    const bot = await db.orcaBot.create({
      data: { botKey: `r25-cjk-key-${tag}-${suffix}`, hostId: ids.hostB, orcaBotId: `r25-cjk-orca-${tag}-${suffix}`, name: "岚", agent: "codex", specialty: "秘密", instanceId: ids.instanceB, roleTag: "general", ownerUserId: ids.userB },
    });
    const session = await db.orcaSession.create({
      data: { sessionKey: `r25-cjk-session-${tag}-${suffix}`, orcaSessionId: `r25-cjk-orca-session-${tag}-${suffix}`, sessionKind: "bot_chat", hostId: ids.hostB, instanceId: ids.instanceB, botId: bot.id, title: `请岚检查方案${tag}`, state: "working", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.userB },
    });
    await db.orcaSessionEntry.create({ data: { sessionId: session.id, seq: 1, fingerprint: `fp-cjk-${tag}-${suffix}`, kind: "message", role: "assistant", content: "岚的私有结论" } });
    const grant = await db.orcaBotGrant.create({ data: { botId: bot.id, granteeUserId: ids.owner, grantedById: ids.userB } });
    return { bot, session, grant };
  }

  const notesInput = ("岚" + "x".repeat(9)).repeat(400);
  const descInput = ("岚" + "y".repeat(9)).repeat(5000);
  const titleInput = ("岚" + "z".repeat(9)).repeat(20);
  const partialPlaceholderTail = /(O|Or|Orc|Orca|Orca |Orca B|Orca Bo)$/;

  it("撤销授权后 4000 字验收说明 / 50000 字描述 / 200 字标题全部收敛且不泄露；超限输入仍 400", async () => {
    assert.equal(notesInput.length, 4000);
    assert.equal(descInput.length, 50_000);
    assert.equal(titleInput.length, 200);
    const { session, grant } = await cjkSecretSession("revoke");
    const converted = await convertSessionToTask(db, ownerActor(), session.id, {
      projectId: ids.project,
      title: titleInput,
      description: descInput,
      acceptanceNotes: notesInput,
      autoDispatch: true,
    }, {
      wakeFetch: wakeOk,
      beforeCommit: async () => { await db.orcaBotGrant.delete({ where: { id: grant.id } }); },
    });
    assert.ok(converted.taskId);
    assert.ok(converted.runId, "自动派单产生运行");
    const task = await db.task.findUniqueOrThrow({ where: { id: converted.taskId } });
    assert.ok(task.title.length <= 200, `标题收敛到 200（实际 ${task.title.length}）`);
    assert.ok((task.description ?? "").length <= 50_000, `描述收敛到 50000（实际 ${(task.description ?? "").length}）`);
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: converted.runId! } });
    assert.ok(run.acceptanceNotes, "验收说明已持久化");
    assert.ok(run.acceptanceNotes!.length <= 4000, `验收说明收敛到 4000（实际 ${run.acceptanceNotes!.length}）`);
    assert.ok(run.acceptanceNotes!.length >= 3980, `验收说明尽量贴满上限（实际 ${run.acceptanceNotes!.length}）`);
    assert.equal(task.title.includes("岚"), false, "标题不含 Bot 名");
    assert.equal((task.description ?? "").includes("岚"), false, "描述不含 Bot 名");
    assert.equal(run.acceptanceNotes!.includes("岚"), false, "验收说明不含 Bot 名");
    const stripped = run.acceptanceNotes!.split("Orca Bot").join("");
    assert.equal(partialPlaceholderTail.test(stripped), false, "结尾不是半个占位符");

    const events = await db.taskOrcaEvent.findMany({ where: { runId: run.id }, select: { title: true, bodyMarkdown: true, payloadJson: true } });
    for (const e of events) {
      assert.equal((e.title ?? "").includes("岚"), false, "事件标题不含 Bot 名");
      assert.equal((e.bodyMarkdown ?? "").includes("岚"), false, "事件正文不含 Bot 名");
      assert.equal((e.payloadJson ?? "").includes("岚"), false, "事件 payload 不含 Bot 名");
    }
    const commands = await db.orcaCommand.findMany({ where: { taskId: task.id }, select: { payloadJson: true } });
    for (const c of commands) assert.equal((c.payloadJson ?? "").includes("岚"), false, "指令 payload 不含 Bot 名");
    const audits = await db.auditLog.findMany({ where: { entityType: "orca_session", entityId: session.id, action: "convert_to_task" }, select: { detail: true } });
    assert.ok(audits.length > 0);
    for (const a of audits) assert.equal((a.detail ?? "").includes("岚"), false, "转换审计 detail 不含 Bot 名");

    // 超限输入仍被 schema 拒绝且不建任务
    const before = await db.task.count({ where: { projectId: ids.project } });
    await expectPluginError(convertSessionToTask(db, ownerActor(), session.id, {
      projectId: ids.project, title: "超限说明", acceptanceNotes: `${notesInput}n`, autoDispatch: true,
    }, { wakeFetch: wakeOk }), 400, "invalid_payload");
    await expectPluginError(convertSessionToTask(db, ownerActor(), session.id, {
      projectId: ids.project, title: "超限描述", description: `${descInput}d`, autoDispatch: true,
    }, { wakeFetch: wakeOk }), 400, "invalid_payload");
    assert.equal(await db.task.count({ where: { projectId: ids.project } }), before, "超限输入不建任务");

    // 未撤销授权对照组：4000 字说明逐字节原样持久化
    const control = await cjkSecretSession("control");
    const controlResult = await convertSessionToTask(db, ownerActor(), control.session.id, {
      projectId: ids.project,
      title: "对照组标题",
      acceptanceNotes: notesInput,
      autoDispatch: true,
    }, { wakeFetch: wakeOk });
    assert.ok(controlResult.runId);
    const controlRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: controlResult.runId! } });
    assert.equal(controlRun.acceptanceNotes, notesInput, "未撤销授权时说明逐字节一致");
  });

  it("clampRedactedBotIdentityText 纯函数：占位符不截半、代理对不拆、限内原样", () => {
    const hiddenAscii: HiddenBotIdentity[] = [{ botId: "b-x", name: "X", virtualUserId: null }];
    const hiddenWord: HiddenBotIdentity[] = [{ botId: "b-w", name: "ww", virtualUserId: null }];

    // 截断点落在占位符内部：整个占位符丢弃
    const redacted = redactBotIdentityText("aawwccwwdd", hiddenWord, { strict: true });
    const idx = redacted.indexOf("Orca Bot");
    assert.ok(idx > 0);
    const clamped = clampRedactedBotIdentityText(redacted, idx + 5, hiddenWord, { strict: true });
    assert.ok(clamped.length <= idx + 5);
    assert.equal(partialPlaceholderTail.test(clamped), false, "结尾不是半个占位符");
    assert.equal(redactBotIdentityText(clamped, hiddenWord, { strict: true }), clamped, "不动点");

    // 截断造出新的独立 ASCII 名称时持续回退到不动点
    const tricky = `${"a".repeat(97)}-Xyz`;
    assert.equal(redactBotIdentityText(tricky, hiddenAscii, { strict: true }), tricky, "词内 X 原本不命中");
    const trickyClamped = clampRedactedBotIdentityText(tricky, 99, hiddenAscii, { strict: true });
    assert.ok(trickyClamped.length <= 99);
    assert.equal(redactBotIdentityText(trickyClamped, hiddenAscii, { strict: true }), trickyClamped, "截断后仍为脱敏不动点");

    // 代理对不拆
    const emoji = `${"e".repeat(10)}😀${"e".repeat(10)}`;
    const emojiClamped = clampRedactedBotIdentityText(emoji, 12, hiddenWord, { strict: true });
    assert.ok(emojiClamped.length <= 12);
    assert.ok(emojiClamped.length === 0 || !/[\uD800-\uDBFF]/.test(emojiClamped[emojiClamped.length - 1]), "结尾不是孤立高代理");

    // 限内原样返回
    assert.equal(clampRedactedBotIdentityText("short text", 100, hiddenWord, { strict: true }), "short text");
  });
});
