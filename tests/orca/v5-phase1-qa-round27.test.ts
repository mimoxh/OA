// OA × Orca v5 Phase 1 QA round-27：陈旧节点实例不凭 legacyHost 窃取所有权，未解析实例快照处处 fail-closed 回归。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { getLogicalProject } from "@/lib/orca/v3/projects-view";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import {
  buildSessionRowResolver,
  canProjectSessionSnapshot,
  loadFailClosedHiddenWorkerDispatchIds,
  loadHiddenSessionWorkerDispatchIds,
  loadInstanceNodeIds,
  loadInstanceNodeResolution,
  loadSessionOrcaIdVisibility,
} from "@/lib/orca/v3/session-link";
import { assertOwnsInstance, canSeeSessionProjection, resolveOrcaScope } from "@/lib/orca/ownership";
import { getSessionDetail } from "@/lib/orca/service";
import { getTaskOrcaRun } from "@/lib/orca/task-loop";
import { deleteBridgeNode } from "@/lib/orca/bridge";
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
const secrets: Record<string, string> = {};
let suffix = "";

function actorOf(key: string, permissions: readonly string[], scope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "ALL");
const foreignActor = () => actorOf("foreign", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "SELF");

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
      name: "R27ViewerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r27-alpha",
      orcaProjectId: "github:acme/r27-alpha",
      displayName: "r27-alpha",
      kind: "git",
      localPath: "/private/r27-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r27-alpha.git" }],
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
      orcaBotId: "bot-r27-alpha",
      name: "R27AlphaBot",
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
      orcaSessionId: "home-r27-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r27-alpha",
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

async function createTask(reporterId = ids.viewer) {
  const max = await db.task.aggregate({ where: { projectId: ids.project }, _max: { no: true } });
  const no = (max._max.no ?? 0) + 1;
  return db.task.create({
    data: { projectId: ids.project, no, title: `R27 任务 ${no}`, reporterId, status: "TODO" },
  });
}

async function createRun(remoteDispatchId: string) {
  const task = await createTask();
  const run = await db.taskOrcaRun.create({
    data: {
      taskId: task.id,
      projectId: ids.project,
      targetRepoId: ids.repoV,
      assignedBotId: ids.botV,
      baseBranch: "main",
      status: "DEVELOPING",
      statusText: `status-${task.id}`,
      statusUpdatedAt: new Date("2024-01-01T00:00:00Z"),
      triggeredById: ids.viewer,
      remoteDispatchId,
    } as never,
  });
  return { task, run };
}

async function createHostSetup(instanceId: string, tag: string) {
  return db.orcaHostSetup.create({
    data: {
      instanceId,
      projectId: ids.logicalV,
      orcaRepoId: `repo-r27-${tag}-${suffix}`,
      orcaProjectId: "github:acme/r27-alpha",
      displayName: "r27-alpha",
      kind: "git",
      localPath: `/private/r27-${tag}`,
      dirExists: true,
      remotesJson: JSON.stringify([{ name: "origin", url: "https://github.com/acme/r27-alpha.git" }]),
      remoteKeysJson: JSON.stringify(["github:acme/r27-alpha"]),
      currentBranch: "main",
      defaultBranch: "main",
      headSha: "1111111111111111111111111111111111111111",
      branchesJson: JSON.stringify([{ name: "main", head: "1111111111111111111111111111111111111111", upstream: null, ahead: 0, behind: 0 }]),
      lastActivityAt: new Date(),
      lastInventoryAt: new Date(),
    },
  });
}

async function createWorktree(instanceId: string, hostSetupId: string, workspaceKey: string, agents: unknown[]) {
  return db.orcaWorktree.create({
    data: {
      instanceId,
      hostSetupId,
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

function assertNoSecrets(value: unknown, needles: readonly string[]) {
  const json = JSON.stringify(value);
  for (const needle of needles) assert.equal(json.includes(needle), false, `泄露片段 ${needle}`);
}

const secretList = () => [
  secrets.w1Title,
  secrets.w1Said,
  secrets.w2Title,
  secrets.w2Said,
  secrets.agentSaid,
  secrets.agentTool,
  secrets.sessionTitle,
];

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r27-${suffix}`, name: "qa-r27", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "foreign"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r27-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, foreignActor());

  const nodeV = await db.orcaBridgeNode.create({
    data: { name: "R27ViewerNode", tokenHash: `qa-r27-v-${suffix}`, tokenPrefix: `oa_qa_r27v_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.viewer },
  });
  ids.nodeV = nodeV.id;
  await ingestBridgeSyncV3(db, nodeV, inventoryPayload(`inst-r27-v-${suffix}`), new Date());
  const setupV = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r27-alpha" } });
  ids.setupV = setupV.id;
  ids.instanceV = setupV.instanceId;
  ids.logicalV = setupV.projectId!;
  ids.repoV = setupV.legacyRepoId!;
  const botV = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r27-alpha" } });
  ids.botV = botV.id;
  ids.hostV = botV.hostId;
  await db.orcaBot.update({ where: { id: ids.botV }, data: { roleTag: "coordinator", ownerUserId: ids.viewer } });

  const nodeF = await db.orcaBridgeNode.create({
    data: { name: "R27ForeignDeletedNode", tokenHash: `qa-r27-f-${suffix}`, tokenPrefix: `oa_qa_r27f_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.foreign },
  });
  ids.nodeF = nodeF.id;
  ids.hostF = (await db.orcaHost.create({ data: { hostKey: `${nodeF.id}:local`, nodeId: nodeF.id, orcaHostId: "local", name: "R27ForeignDeletedHost" } })).id;
  const nodeK = await db.orcaBridgeNode.create({
    data: { name: "R27ForeignLiveNode", tokenHash: `qa-r27-k-${suffix}`, tokenPrefix: `oa_qa_r27k_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.foreign },
  });
  ids.nodeK = nodeK.id;
  ids.hostK = (await db.orcaHost.create({ data: { hostKey: `${nodeK.id}:local`, nodeId: nodeK.id, orcaHostId: "local", name: "R27ForeignLiveHost" } })).id;

  ids.hostV2 = (await db.orcaHost.create({ data: { hostKey: `${nodeV.id}:r27-x2`, nodeId: nodeV.id, orcaHostId: "r27-x2", name: "R27ViewerHost2" } })).id;
  ids.hostV3 = (await db.orcaHost.create({ data: { hostKey: `${nodeV.id}:r27-x3`, nodeId: nodeV.id, orcaHostId: "r27-x3", name: "R27ViewerHost3" } })).id;

  const instanceX = await db.orcaInstance.create({
    data: { installationId: `inst-r27-x-${suffix}`, nodeId: nodeF.id, legacyHostId: ids.hostV2, name: "R27MixedStaleInstance", authority: "bridge" },
  });
  ids.instanceX = instanceX.id;
  const setupX = await createHostSetup(ids.instanceX, "x");
  ids.setupX = setupX.id;

  secrets.rawSession = `r27s${suffix}`;
  secrets.w1Title = `R27_W1_TITLE_${suffix}`;
  secrets.w1Said = `R27_W1_SAID_${suffix}`;
  secrets.w2Title = `R27_W2_TITLE_${suffix}`;
  secrets.w2Said = `R27_W2_SAID_${suffix}`;
  secrets.agentSaid = `R27_AGENT_SAID_${suffix}`;
  secrets.agentTool = `R27_AGENT_TOOL_${suffix}`;
  secrets.sessionTitle = `R27_SESSION_TITLE_${suffix}`;
  ids.workspaceX = `r27-x-wt-${suffix}`;
  await createWorktree(ids.instanceX, ids.setupX, ids.workspaceX, [{
    orcaSessionId: secrets.rawSession,
    agentType: "codex",
    state: "working",
    toolName: secrets.agentTool,
    lastAssistantMessage: secrets.agentSaid,
  }]);

  const privateSession = await db.orcaSession.create({
    data: {
      sessionKey: `r27-private-row-${suffix}`,
      orcaSessionId: secrets.rawSession,
      sessionKind: "worker_dispatch",
      hostId: ids.hostK,
      instanceId: ids.instanceX,
      botId: null,
      title: secrets.sessionTitle,
      state: "working",
    },
  });
  ids.privateSession = privateSession.id;

  ids.w1Dispatch = `r27-w1-${suffix}`;
  ids.w2Dispatch = `r27-w2-${suffix}`;
  await db.orcaWorker.create({
    data: { dispatchId: ids.w1Dispatch, executorInstanceId: ids.instanceX, hostSetupId: ids.setupX, workspaceKey: ids.workspaceX, title: secrets.w1Title, agent: "codex", state: "running", orcaSessionId: secrets.rawSession, lastSaid: secrets.w1Said, startedAt: new Date() },
  });
  await db.orcaWorker.create({
    data: { dispatchId: ids.w2Dispatch, originInstanceId: ids.instanceV, executorInstanceId: ids.instanceX, hostSetupId: ids.setupX, workspaceKey: ids.workspaceX, title: secrets.w2Title, agent: "codex", state: "running", orcaSessionId: secrets.rawSession, lastSaid: secrets.w2Said, startedAt: new Date() },
  });

  const project = await db.project.create({
    data: {
      code: `QAR27${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round27 项目",
      ownerId: ids.viewer,
      status: "ACTIVE",
      members: { create: [{ userId: ids.viewer, role: "owner" }] },
    },
  });
  ids.project = project.id;
  await db.projectOrcaBinding.create({
    data: {
      projectId: project.id,
      repoId: ids.repoV,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: ids.logicalV,
      defaultHostSetupId: ids.setupV,
      hostPolicy: "PINNED",
      createdById: ids.viewer,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botV, isPrimary: true, createdById: ids.viewer } });
  const { task } = await createRun(ids.w1Dispatch);
  ids.task = task.id;
});

after(async () => {
  await db.$disconnect();
});

async function workerRows() {
  return db.orcaWorker.findMany({ where: { dispatchId: { in: [ids.w1Dispatch, ids.w2Dispatch] } } });
}

async function assertNoLeak(phase: string): Promise<string[]> {
  const failures: string[] = [];
  const check = async (label: string, fn: () => unknown | Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      failures.push(`${phase}/${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const viewerScope = await resolveOrcaScope(db, { id: ids.viewer });
  const sharedProjectIds = new Set([ids.project]);
  const canSee = (row: { hostId: string | null; botId: string | null; sharedProjectId?: string | null }) => canSeeSessionProjection(viewerScope, sharedProjectIds, row);

  await check("scope-denies-instance", () => {
    assert.equal(viewerScope.ownedInstanceIds.has(ids.instanceX), false);
  });
  await check("assertOwnsInstance-404", async () => {
    await expectPluginError(assertOwnsInstance(db, viewerActor(), ids.instanceX, "r27"), 404, "not_found");
  });
  await check("overview-no-leak", async () => {
    const overview = await loadOrcaOverview(db, viewerActor());
    assertNoSecrets(overview, [...secretList(), secrets.rawSession, ids.w1Dispatch, ids.w2Dispatch]);
    assert.equal((overview.activeAgents as { instanceId?: string }[]).some((a) => a.instanceId === ids.instanceX), false, "activeAgents 含实例 X");
    for (const row of [...overview.activeWorkers, ...overview.recentDone] as { dispatchId?: string }[]) {
      assert.equal(row.dispatchId === ids.w1Dispatch || row.dispatchId === ids.w2Dispatch, false, "Worker 行仍可见");
    }
  });
  await check("filterVisibleWorkers-empty", async () => {
    assert.deepEqual(await filterVisibleWorkers(db, await resolveV3Access(db, viewerActor()), await workerRows()), []);
  });
  await check("worker-primitives-hide-both", async () => {
    const rows = await workerRows();
    const ownsWorkerNode = (w: { executorInstanceId?: string | null; originInstanceId?: string | null }) =>
      [w.executorInstanceId, w.originInstanceId].some((id) => !!id && viewerScope.ownedInstanceIds.has(id));
    const hidden = await loadHiddenSessionWorkerDispatchIds(db, rows, canSee, ownsWorkerNode);
    assert.ok(hidden.has(ids.w1Dispatch), "W1 未进隐藏集合");
    assert.ok(hidden.has(ids.w2Dispatch), "W2 未进隐藏集合");
    const failClosed = await loadFailClosedHiddenWorkerDispatchIds(db, rows, { userId: ids.viewer, sharedProjectIds });
    assert.ok(failClosed.has(ids.w1Dispatch), "W1 未进 fail-closed 集合");
    assert.ok(failClosed.has(ids.w2Dispatch), "W2 未进 fail-closed 集合");
    const vis = await loadSessionOrcaIdVisibility(db, [{ instanceId: ids.instanceX, orcaSessionId: secrets.rawSession }], canSee);
    assert.equal(canProjectSessionSnapshot(vis, { instanceId: ids.instanceX, orcaSessionId: secrets.rawSession }, viewerScope.ownedInstanceIds.has(ids.instanceX)), false);
  });
  await check("project-detail-no-leak", async () => {
    const detail = await getLogicalProject(db, viewerActor(), ids.logicalV);
    assertNoSecrets(detail, [...secretList(), secrets.rawSession, ids.instanceX]);
  });
  await check("deep-link-and-session-detail-denied", async () => {
    const resolver = await buildSessionRowResolver(db, [{ instanceId: ids.instanceX, orcaSessionId: secrets.rawSession }], canSee);
    assert.equal(resolver(ids.instanceX, secrets.rawSession), null);
    await expectPluginError(getSessionDetail(db, viewerActor(), ids.privateSession), 404, "not_found");
  });
  await check("task-run-no-leak", async () => {
    const dto = await getTaskOrcaRun(db, viewerActor(), ids.task);
    assert.ok(dto, "任务运行 DTO 不存在");
    assert.equal(dto.execution?.currentTool ?? null, null);
    assertNoSecrets(dto, secretList());
  });
  return failures;
}

describe("R27-M1 陈旧节点实例既不授予所有权也不投影快照", () => {
  it("stale-node instance never grants ownership or projects snapshots", async () => {
    const failures = await assertNoLeak("before-delete");

    await deleteBridgeNode(db, foreignActor(), ids.nodeF);
    failures.push(...await assertNoLeak("after-delete"));

    const check = async (label: string, fn: () => unknown | Promise<unknown>) => {
      try {
        await fn();
      } catch (err) {
        failures.push(`after-delete/${label}: ${err instanceof Error ? err.message : String(err)}`);
      }
    };
    await check("preconditions", async () => {
      assert.equal(await db.orcaBridgeNode.count({ where: { id: ids.nodeF } }), 0, "节点 F 行仍存在");
      const stale = await db.orcaInstance.findUniqueOrThrow({ where: { id: ids.instanceX } });
      assert.equal(stale.nodeId, ids.nodeF, "实例 X 未保留陈旧 nodeId");
      assert.ok(await db.orcaSession.findUnique({ where: { id: ids.privateSession } }), "私有会话行不存在");
      assert.equal((await loadInstanceNodeIds(db, [ids.instanceX])).get(ids.instanceX), null);
    });
    await check("resolution-marks-stale", async () => {
      assert.ok((await loadInstanceNodeResolution(db, [ids.instanceX])).staleInstanceIds.has(ids.instanceX), "实例 X 未标记 stale");
    });
    await check("direct-fail-closed-proofs", async () => {
      const vis = await loadSessionOrcaIdVisibility(db, [
        { instanceId: ids.instanceX, orcaSessionId: secrets.rawSession },
        { instanceId: ids.instanceX, orcaSessionId: null },
      ], () => true);
      assert.equal(vis.resolvedInstanceIds.has(ids.instanceX), false, "实例 X 误入 resolvedInstanceIds");
      assert.equal(canProjectSessionSnapshot(vis, { instanceId: ids.instanceX, orcaSessionId: secrets.rawSession }, true), false, "仅凭所有权仍投影有 id 快照");
      assert.equal(canProjectSessionSnapshot(vis, { instanceId: ids.instanceX, orcaSessionId: null }, true), false, "仅凭所有权仍投影无 id 快照");
      const hidden = await loadHiddenSessionWorkerDispatchIds(db, await workerRows(), () => true, () => true);
      assert.ok(hidden.has(ids.w1Dispatch), "全开回调下 W1 未隐藏");
      assert.ok(hidden.has(ids.w2Dispatch), "全开回调下 W2 未隐藏");
    });

    assert.deepEqual(failures, []);
  });
});

describe("R27-M2 正向控制继续可用", () => {
  it("positive controls keep working", async () => {
    const legacy = await db.orcaInstance.create({
      data: { installationId: `inst-r27-legacy-${suffix}`, nodeId: null, legacyHostId: ids.hostV3, name: "R27PureLegacy", authority: "bridge" },
    });
    const setupL = await createHostSetup(legacy.id, "legacy");
    const rawL = `r27l${suffix}`;
    const agentLMarker = `R27_LEGACY_AGENT_${suffix}`;
    const workerLMarker = `R27_LEGACY_WORKER_${suffix}`;
    const workspaceL = `r27-legacy-wt-${suffix}`;
    await createWorktree(legacy.id, setupL.id, workspaceL, [{ orcaSessionId: rawL, agentType: "codex", state: "working", lastAssistantMessage: agentLMarker }]);
    const workerL = await db.orcaWorker.create({
      data: { dispatchId: `r27-legacy-worker-${suffix}`, executorInstanceId: legacy.id, hostSetupId: setupL.id, workspaceKey: workspaceL, title: workerLMarker, agent: "codex", state: "running", orcaSessionId: rawL, startedAt: new Date() },
    });

    assert.equal((await resolveOrcaScope(db, { id: ids.viewer })).ownedInstanceIds.has(legacy.id), true, "纯 legacy 实例未授予所有者");
    await assertOwnsInstance(db, viewerActor(), legacy.id, "r27-positive");
    assert.equal((await loadInstanceNodeIds(db, [legacy.id])).get(legacy.id), ids.nodeV);
    assert.equal((await loadInstanceNodeResolution(db, [legacy.id])).staleInstanceIds.has(legacy.id), false, "纯 legacy 实例被误标 stale");
    const legacyViewerScope = await resolveOrcaScope(db, { id: ids.viewer });
    const visL = await loadSessionOrcaIdVisibility(db, [{ instanceId: legacy.id, orcaSessionId: rawL }], () => false);
    assert.equal(canProjectSessionSnapshot(visL, { instanceId: legacy.id, orcaSessionId: rawL }, legacyViewerScope.ownedInstanceIds.has(legacy.id)), true, "纯 legacy 所有者未投影未同步快照");
    const hiddenL = await loadHiddenSessionWorkerDispatchIds(
      db,
      [workerL],
      () => false,
      (w) => [w.executorInstanceId, w.originInstanceId].some((id) => !!id && legacyViewerScope.ownedInstanceIds.has(id)),
    );
    assert.equal(hiddenL.has(workerL.dispatchId), false, "纯 legacy 自有 Worker 被误隐藏");

    const rawV = `r27v${suffix}`;
    const agentVMarker = `R27_OWNER_AGENT_${suffix}`;
    const workerVMarker = `R27_OWNER_WORKER_${suffix}`;
    const workspaceV = `r27-owner-wt-${suffix}`;
    await createWorktree(ids.instanceV, ids.setupV, workspaceV, [{ orcaSessionId: rawV, agentType: "codex", state: "working", lastAssistantMessage: agentVMarker }]);
    await db.orcaWorker.create({
      data: { dispatchId: `r27-owner-worker-${suffix}`, executorInstanceId: ids.instanceV, hostSetupId: ids.setupV, workspaceKey: workspaceV, title: workerVMarker, agent: "codex", state: "running", orcaSessionId: rawV, startedAt: new Date() },
    });

    const peer = await db.orcaInstance.create({
      data: { installationId: `inst-r27-peer-${suffix}`, nodeId: null, legacyHostId: null, name: "R27PeerView", authority: "peer_view" },
    });
    const peerWorkerMarker = `R27_PEER_WORKER_${suffix}`;
    await db.orcaWorker.create({
      data: { dispatchId: `r27-peer-worker-${suffix}`, originInstanceId: ids.instanceV, executorInstanceId: peer.id, title: peerWorkerMarker, agent: "codex", state: "running", orcaSessionId: `r27p${suffix}`, startedAt: new Date() },
    });

    const overview = await loadOrcaOverview(db, viewerActor());
    const agents = overview.activeAgents as { instanceId?: string; lastSaid?: string | null }[];
    assert.ok(agents.some((a) => a.instanceId === legacy.id && a.lastSaid === agentLMarker), "总览缺少纯 legacy agent");
    assert.ok(agents.some((a) => a.instanceId === ids.instanceV && a.lastSaid === agentVMarker), "总览缺少真实节点 agent");
    const workers = overview.activeWorkers as { dispatchId?: string; title?: string | null }[];
    assert.ok(workers.some((w) => w.dispatchId === workerL.dispatchId && w.title === workerLMarker), "总览缺少纯 legacy Worker");
    assert.ok(workers.some((w) => w.dispatchId === `r27-owner-worker-${suffix}` && w.title === workerVMarker), "总览缺少真实节点 Worker");
    assert.ok(workers.some((w) => w.dispatchId === `r27-peer-worker-${suffix}` && w.title === peerWorkerMarker), "总览缺少 node-less executor Worker");
    assert.equal((await loadInstanceNodeResolution(db, [peer.id])).staleInstanceIds.has(peer.id), false, "node-less peer 实例被误标 stale");

    const foreignScope = await resolveOrcaScope(db, { id: ids.foreign });
    assert.equal(foreignScope.ownedInstanceIds.has(legacy.id), false, "foreign 误拥有纯 legacy 实例");
    const foreignJson = JSON.stringify(await loadOrcaOverview(db, foreignActor()));
    for (const marker of [agentLMarker, workerLMarker, agentVMarker, workerVMarker, peerWorkerMarker]) {
      assert.equal(foreignJson.includes(marker), false, `foreign 总览泄露 ${marker}`);
    }
  });
});
