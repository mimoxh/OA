// OA × Orca v5 Phase 1 QA round-28：已删除节点遗留的 stale 实例及其检出不进总览实例列表 / 计数、逻辑项目列表 / 详情（仅成员分支与自有分支）、成员卡片、会话列表与可选派单主机；纯 legacy、现存节点与 node-less 实例保持可见。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import type { OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import { filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import { loadFailClosedHiddenWorkerDispatchIds, loadInstanceNodeResolution } from "@/lib/orca/v3/session-link";
import { resolveOrcaScope } from "@/lib/orca/ownership";
import { getProjectOrcaSummary, listAccessibleBoundProjects } from "@/lib/orca/service";
import { getProjectOrcaDispatchOptions } from "@/lib/orca/virtual-user";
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

function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: "ALL" } };
}
/** 节点 V 的接入人：logicalOwn 走自有分支，logicalMember 走仅项目成员分支。 */
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const foreignActor = () => actorOf("foreign", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
/** 没有任何节点的纯项目成员：两个逻辑项目都只走成员分支。 */
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);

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
      name: "R28ViewerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r28-alpha",
      orcaProjectId: "github:acme/r28-alpha",
      displayName: "r28-alpha",
      kind: "git",
      localPath: "/private/r28-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r28-alpha.git" }],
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
      orcaBotId: "bot-r28-alpha",
      name: "R28AlphaBot",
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
      orcaSessionId: "home-r28-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r28-alpha",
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

async function createHostSetup(instanceId: string, projectId: string, tag: string, removedAt: Date | null = null) {
  return db.orcaHostSetup.create({
    data: {
      instanceId,
      projectId,
      orcaRepoId: `repo-r28-${tag}-${suffix}`,
      orcaProjectId: "github:acme/r28-alpha",
      displayName: `r28-${tag}`,
      kind: "git",
      localPath: `/private/r28-${tag}`,
      dirExists: true,
      remotesJson: JSON.stringify([{ name: "origin", url: "https://github.com/acme/r28-alpha.git" }]),
      remoteKeysJson: JSON.stringify(["github:acme/r28-alpha"]),
      currentBranch: "main",
      defaultBranch: "main",
      headSha: "1111111111111111111111111111111111111111",
      branchesJson: JSON.stringify([{ name: "main", head: "1111111111111111111111111111111111111111", upstream: null, ahead: 0, behind: 0 }]),
      lastActivityAt: new Date(),
      lastInventoryAt: new Date(),
      removedAt,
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

/** stale 实例 X 的全部可识别片段：实例 id / 名称、三条检出 id、工作区键与 agent 摘要。 */
const staleNeedles = () => [
  ids.instanceX,
  secrets.staleName,
  ids.setupXOwn,
  ids.setupXMember,
  ids.setupXRemoved,
  ids.wsXOwn,
  ids.wsXMember,
  secrets.agentSaid,
];

function assertNoNeedles(value: unknown, needles: readonly string[], label: string) {
  const json = JSON.stringify(value);
  for (const needle of needles) assert.equal(json.includes(needle), false, `${label} 泄露片段 ${needle}`);
}

type ProjectRow = { id: string; setupCount: number; worktreeCount: number; readiness: string; crossMachine: boolean; instances: { id: string; name: string }[] };
type ProjectDetail = { readiness: string; setups: { id: string; instanceId: string; instanceName: string }[]; removedSetups: { id: string }[]; branchMatrix: { rows: Record<string, unknown> }[] };
type OverviewShape = {
  counts: { instancesTotal: number; projects: number; crossMachineProjects: number };
  instances: { id: string; name: string }[];
  activeWorkers: { dispatchId?: string; title?: string | null }[];
};

const listRow = async (actor: OrcaActor, logicalId: string) => {
  const row = ((await listLogicalProjects(db, actor)) as ProjectRow[]).find((p) => p.id === logicalId);
  assert.ok(row, `逻辑项目 ${logicalId} 不在列表中`);
  return row;
};
const detailOf = async (actor: OrcaActor, logicalId: string) => (await getLogicalProject(db, actor, logicalId)) as unknown as ProjectDetail;
const overviewOf = async (actor: OrcaActor) => (await loadOrcaOverview(db, actor)) as unknown as OverviewShape;
const sortedIds = (rows: readonly { id: string }[]) => rows.map((r) => r.id).sort();
const itemWorkerRows = () => db.orcaWorker.findMany({ where: { dispatchId: { in: [ids.wStaleDispatch, ids.wLiveDispatch] } } });

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r28-${suffix}`, name: "qa-r28", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "foreign", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r28-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, foreignActor());
  await syncActorRole(db, memberActor());

  const nodeV = await db.orcaBridgeNode.create({
    data: { name: "R28ViewerNode", tokenHash: `qa-r28-v-${suffix}`, tokenPrefix: `oa_qa_r28v_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.viewer },
  });
  ids.nodeV = nodeV.id;
  await ingestBridgeSyncV3(db, nodeV, inventoryPayload(`inst-r28-v-${suffix}`), new Date());
  const setupV = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r28-alpha" } });
  ids.setupV = setupV.id;
  ids.instanceV = setupV.instanceId;
  ids.logicalOwn = setupV.projectId!;
  ids.repoV = setupV.legacyRepoId!;
  const botV = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r28-alpha" } });
  ids.botV = botV.id;
  ids.hostV = botV.hostId;
  await db.orcaBot.update({ where: { id: ids.botV }, data: { roleTag: "coordinator", ownerUserId: ids.viewer } });
  ids.hostV2 = (await db.orcaHost.create({ data: { hostKey: `${nodeV.id}:r28-x2`, nodeId: nodeV.id, orcaHostId: "r28-x2", name: "R28ViewerHost2" } })).id;
  ids.hostV3 = (await db.orcaHost.create({ data: { hostKey: `${nodeV.id}:r28-x3`, nodeId: nodeV.id, orcaHostId: "r28-x3", name: "R28ViewerHost3" } })).id;

  // foreign 接入的两个外部节点：F 稍后经真实 deleteBridgeNode 删除，K 始终存活
  const nodeF = await db.orcaBridgeNode.create({
    data: { name: "R28ForeignDeletedNode", tokenHash: `qa-r28-f-${suffix}`, tokenPrefix: `oa_qa_r28f_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.foreign },
  });
  ids.nodeF = nodeF.id;
  const nodeK = await db.orcaBridgeNode.create({
    data: { name: "R28ForeignLiveNode", tokenHash: `qa-r28-k-${suffix}`, tokenPrefix: `oa_qa_r28k_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.foreign },
  });
  ids.nodeK = nodeK.id;
  ids.hostK = (await db.orcaHost.create({ data: { hostKey: `${nodeK.id}:local`, nodeId: nodeK.id, orcaHostId: "local", name: "R28ForeignLiveHost" } })).id;

  // 实例 X：绑定外部节点 F，同时保留指向查看者主机的 legacyHostId
  secrets.staleName = `R28StaleInst_${suffix}`;
  ids.instanceX = (await db.orcaInstance.create({
    data: { installationId: `inst-r28-x-${suffix}`, nodeId: nodeF.id, legacyHostId: ids.hostV2, name: secrets.staleName, authority: "bridge" },
  })).id;

  // 逻辑项目 logicalMember：查看者在其上没有任何自有检出，只经 OA 项目绑定走成员分支
  ids.logicalMember = (await db.orcaProject.create({
    data: { projectKey: `github:acme/r28-member-${suffix}`, kind: "git", displayName: `r28-member-${suffix}`, remoteKeysJson: JSON.stringify([`github:acme/r28-member-${suffix}`]), lastActivityAt: new Date() },
  })).id;
  ids.setupXOwn = (await createHostSetup(ids.instanceX, ids.logicalOwn, "x-own")).id;
  ids.setupXRemoved = (await createHostSetup(ids.instanceX, ids.logicalOwn, "x-removed", new Date())).id;
  ids.setupXMember = (await createHostSetup(ids.instanceX, ids.logicalMember, "x-member")).id;
  secrets.agentSaid = `R28_AGENT_SAID_${suffix}`;
  ids.wsXOwn = `r28-x-own-wt-${suffix}`;
  ids.wsXMember = `r28-x-member-wt-${suffix}`;
  await createWorktree(ids.instanceX, ids.setupXOwn, ids.wsXOwn, [{ orcaSessionId: `r28a-own-${suffix}`, agentType: "codex", state: "working", lastAssistantMessage: secrets.agentSaid }]);
  await createWorktree(ids.instanceX, ids.setupXMember, ids.wsXMember, [{ orcaSessionId: `r28a-member-${suffix}`, agentType: "codex", state: "working", lastAssistantMessage: secrets.agentSaid }]);

  const project = await db.project.create({
    data: {
      code: `QAR28${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round28 项目",
      ownerId: ids.viewer,
      status: "ACTIVE",
      members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }] },
    },
  });
  ids.project = project.id;
  await db.projectOrcaBinding.create({
    data: { projectId: project.id, repoId: ids.repoV, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalOwn, defaultHostSetupId: ids.setupV, hostPolicy: "PINNED", createdById: ids.viewer },
  });
  const repoM = await db.orcaRepo.create({
    data: { repoKey: `r28-member-repo-${suffix}`, hostId: ids.hostV, orcaRepoId: `repo-r28-member-legacy-${suffix}`, displayName: "r28-member", currentBranch: "main", defaultBranch: "main" },
  });
  await db.projectOrcaBinding.create({
    data: { projectId: project.id, repoId: repoM.id, isPrimary: false, targetBranch: "main", orcaProjectRefId: ids.logicalMember, hostPolicy: "AUTO", createdById: ids.viewer },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botV, isPrimary: true, createdById: ids.viewer } });

  // 查看者主机上的无 Bot 会话，实例字段指向 X：会话本身始终可见，但实例 id / 名称随 X 失效而消失
  ids.sessionOnX = (await db.orcaSession.create({
    data: { sessionKey: `r28-on-x-${suffix}`, orcaSessionId: `r28-on-x-${suffix}`, sessionKind: "workspace_agent", hostId: ids.hostV2, instanceId: ids.instanceX, hostSetupId: ids.setupXOwn, botId: null, title: `R28 实例 X 会话 ${suffix}`, state: "working" },
  })).id;

  // 事项 Worker 场景：同一事项、同一原始会话（查看者节点上的同源会话行）下挂两条 Worker
  // wStale 的 executor 是实例 X（节点删除后失效）；wLive 是同源的有效 Worker（executor 为查看者自有实例）
  secrets.rawSession = `r28s${suffix}`;
  await db.orcaSession.create({
    data: { sessionKey: `r28-own-row-${suffix}`, orcaSessionId: secrets.rawSession, sessionKind: "worker_dispatch", hostId: ids.hostV, instanceId: ids.instanceV, botId: null, title: "R28 同源会话", state: "working" },
  });
  secrets.wStaleTitle = `R28_WSTALE_TITLE_${suffix}`;
  secrets.wStaleSaid = `R28_WSTALE_SAID_${suffix}`;
  secrets.wLiveTitle = `R28_WLIVE_TITLE_${suffix}`;
  ids.wStaleDispatch = `r28-wstale-${suffix}`;
  ids.wLiveDispatch = `r28-wlive-${suffix}`;
  await db.orcaWorker.create({
    data: { dispatchId: ids.wStaleDispatch, originInstanceId: ids.instanceV, executorInstanceId: ids.instanceX, hostSetupId: ids.setupXOwn, workspaceKey: ids.wsXOwn, title: secrets.wStaleTitle, agent: "codex", state: "running", orcaSessionId: secrets.rawSession, lastSaid: secrets.wStaleSaid, startedAt: new Date() },
  });
  await db.orcaWorker.create({
    data: { dispatchId: ids.wLiveDispatch, executorInstanceId: ids.instanceV, hostSetupId: ids.setupV, title: secrets.wLiveTitle, agent: "codex", state: "running", orcaSessionId: secrets.rawSession, startedAt: new Date() },
  });
  const item = await db.orcaBotItem.create({ data: { botId: ids.botV, uid: `r28-item-${suffix}`, number: 2801, title: "R28 含 Worker 的事项", status: "in_progress" } });
  await db.orcaBotItemLink.create({ data: { itemId: item.id, kind: "dispatch", ref: ids.wStaleDispatch, title: secrets.wStaleTitle, state: "working", position: 0 } });
  await db.orcaBotItemLink.create({ data: { itemId: item.id, kind: "dispatch", ref: ids.wLiveDispatch, title: secrets.wLiveTitle, state: "working", position: 1 } });
  const task = await db.task.create({ data: { projectId: ids.project, no: 1, title: "R28 任务", reporterId: ids.viewer, status: "TODO" } });
  ids.task = task.id;
  await db.taskOrcaRun.create({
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
      workMode: "BOT_LED",
      botItemUid: item.uid,
      botItemNumber: item.number,
      targetInstanceId: ids.instanceX,
      targetHostSetupId: ids.setupXOwn,
    } as never,
  });
});

after(async () => {
  await db.$disconnect();
});

/** 把一组断言逐条执行并收集失败，便于一次看到全部泄露面。 */
function collector(phase: string) {
  const failures: string[] = [];
  const check = async (label: string, fn: () => unknown | Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      failures.push(`${phase}/${label}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  return { failures, check };
}

/** 节点 F 删除后，实例 X 及其检出在全部实例 / 检出 / 计数投影中都不存在；liveSetups 为各投影中应当保留的有效检出。 */
async function assertStaleGone(phase: string, expect: {
  viewerInstances: string[];
  memberInstances: string[];
  ownSetupsForViewer: string[];
  ownSetupsForMember: string[];
  memberSetups: string[];
  hostOptionSetups: string[];
}): Promise<string[]> {
  const { failures, check } = collector(phase);
  const needles = staleNeedles();

  await check("resolution", async () => {
    assert.ok((await loadInstanceNodeResolution(db, [ids.instanceX])).staleInstanceIds.has(ids.instanceX), "实例 X 未标记 stale");
    assert.equal((await resolveOrcaScope(db, { id: ids.viewer })).ownedInstanceIds.has(ids.instanceX), false, "查看者仍拥有实例 X");
  });

  await check("overview-viewer", async () => {
    const overview = await overviewOf(viewerActor());
    assert.deepEqual(sortedIds(overview.instances), [...expect.viewerInstances].sort(), "查看者总览实例列表");
    assert.equal(overview.counts.instancesTotal, expect.viewerInstances.length, "查看者总览实例总数");
    assertNoNeedles(overview, [...needles, ids.wStaleDispatch, secrets.wStaleTitle, secrets.wStaleSaid], "查看者总览");
  });
  await check("overview-member", async () => {
    const overview = await overviewOf(memberActor());
    assert.deepEqual(sortedIds(overview.instances), [...expect.memberInstances].sort(), "成员总览实例列表");
    assert.equal(overview.counts.instancesTotal, expect.memberInstances.length, "成员总览实例总数");
    assertNoNeedles(overview, [...needles, ids.wStaleDispatch, secrets.wStaleTitle, secrets.wStaleSaid], "成员总览");
  });

  await check("list-own-branch", async () => {
    const row = await listRow(viewerActor(), ids.logicalOwn);
    assert.equal(row.setupCount, expect.ownSetupsForViewer.length, "自有分支列表检出数");
    assertNoNeedles(row, needles, "自有分支列表");
  });
  await check("list-member-branch-viewer", async () => {
    const row = await listRow(viewerActor(), ids.logicalMember);
    assert.equal(row.setupCount, expect.memberSetups.length, "仅成员分支列表检出数");
    assert.equal(row.readiness, expect.memberSetups.length ? "ready" : "no_ready_setup");
    assertNoNeedles(row, needles, "仅成员分支列表");
  });
  await check("list-member-branch-pure-member", async () => {
    const own = await listRow(memberActor(), ids.logicalOwn);
    assert.equal(own.setupCount, expect.ownSetupsForMember.length, "纯成员列表 logicalOwn 检出数");
    const member = await listRow(memberActor(), ids.logicalMember);
    assert.equal(member.setupCount, expect.memberSetups.length, "纯成员列表 logicalMember 检出数");
    assertNoNeedles([own, member], needles, "纯成员列表");
  });

  await check("detail-own-branch", async () => {
    const detail = await detailOf(viewerActor(), ids.logicalOwn);
    assert.deepEqual(sortedIds(detail.setups), [...expect.ownSetupsForViewer].sort(), "自有分支详情检出");
    assert.deepEqual(detail.removedSetups, [], "自有分支详情移除列表");
    assertNoNeedles(detail, needles, "自有分支详情");
  });
  await check("detail-member-branch-viewer", async () => {
    const detail = await detailOf(viewerActor(), ids.logicalMember);
    assert.deepEqual(sortedIds(detail.setups), [...expect.memberSetups].sort(), "仅成员分支详情检出");
    assert.equal(detail.readiness, expect.memberSetups.length ? "ready" : "no_ready_setup");
    assertNoNeedles(detail, needles, "仅成员分支详情");
  });
  await check("detail-member-branch-pure-member", async () => {
    const own = await detailOf(memberActor(), ids.logicalOwn);
    assert.deepEqual(sortedIds(own.setups), [...expect.ownSetupsForMember].sort(), "纯成员详情 logicalOwn 检出");
    assert.deepEqual(own.removedSetups, [], "纯成员详情移除列表");
    const member = await detailOf(memberActor(), ids.logicalMember);
    assert.deepEqual(sortedIds(member.setups), [...expect.memberSetups].sort(), "纯成员详情 logicalMember 检出");
    assertNoNeedles([own, member], needles, "纯成员详情");
  });

  await check("project-summary-and-cards", async () => {
    for (const actor of [viewerActor(), memberActor()]) {
      assertNoNeedles(await getProjectOrcaSummary(db, actor, ids.project), needles, `项目 Orca 摘要(${actor.name})`);
      assertNoNeedles(await listAccessibleBoundProjects(db, actor), needles, `成员绑定项目卡片(${actor.name})`);
    }
  });
  await check("dispatch-host-options", async () => {
    const options = await getProjectOrcaDispatchOptions(db, viewerActor(), ids.project);
    assert.deepEqual((options.hostOptions ?? []).map((o) => o.setupId).sort(), [...expect.hostOptionSetups].sort(), "可选派单主机列表");
    assertNoNeedles(options, needles, "派单选项");
  });
  await check("session-list", async () => {
    const list = await listV3Sessions(db, viewerActor(), {});
    const row = (list.items as unknown as { id: string; instanceId: string | null; instanceName: string | null }[]).find((s) => s.id === ids.sessionOnX);
    assert.ok(row, "查看者主机上的会话应仍可见");
    assert.equal(row.instanceId, null, "会话列表仍带出 stale 实例 id");
    assert.equal(row.instanceName, null, "会话列表仍带出 stale 实例名称");
    assertNoNeedles(list, [ids.instanceX, secrets.staleName], "会话列表");
  });

  await check("item-workers-stale-hidden-live-visible", async () => {
    const run = await getTaskOrcaRun(db, viewerActor(), ids.task);
    assert.ok(run?.botLed, "任务页应有 botLed 区块");
    assert.deepEqual(run.botLed.workers.map((w) => w.dispatchId), [ids.wLiveDispatch], "任务页事项 Worker：仅保留有效同源 Worker");
    assert.equal(run.botLed.workers[0].title, secrets.wLiveTitle);
    assert.equal(run.execution?.instanceName ?? null, null, "任务页执行现场仍带出 stale 实例名称");
    assertNoNeedles(run, [...needles, ids.wStaleDispatch, secrets.wStaleTitle, secrets.wStaleSaid], "任务页");

    const botJson = JSON.stringify(await getV3Bot(db, viewerActor(), ids.botV));
    assert.equal(botJson.includes(ids.wLiveDispatch), true, "Bot 详情缺少有效同源 Worker");
    assertNoNeedles(botJson, [ids.wStaleDispatch, secrets.wStaleTitle, secrets.wStaleSaid, secrets.staleName], "Bot 详情");

    const rows = await itemWorkerRows();
    const hidden = await loadFailClosedHiddenWorkerDispatchIds(db, rows, { userId: ids.viewer, sharedProjectIds: new Set([ids.project]) });
    assert.deepEqual([...hidden], [ids.wStaleDispatch], "fail-closed 集合只含 stale Worker");
    const visible = await filterVisibleWorkers(db, await resolveV3Access(db, viewerActor()), rows);
    assert.deepEqual(visible.map((w) => w.dispatchId), [ids.wLiveDispatch], "filterVisibleWorkers 只保留有效同源 Worker");
    const overview = await overviewOf(viewerActor());
    assert.equal(overview.activeWorkers.some((w) => w.dispatchId === ids.wLiveDispatch && w.title === secrets.wLiveTitle), true, "总览缺少有效同源 Worker");
    assert.equal(overview.activeWorkers.some((w) => w.dispatchId === ids.wStaleDispatch), false, "总览仍含 stale Worker");
  });
  return failures;
}

describe("R28-M1 已删除节点的失效实例及其检出不进实例列表 / 计数与逻辑项目（成员 / 自有分支）", () => {
  it("stale instance and its checkouts vanish from every instance / checkout / count projection after deleteBridgeNode", async () => {
    // 删除前基线：实例 X 绑定在现存外部节点上，按成员规则可见 —— 证明后面的消失确由节点删除导致
    const baseline = collector("before-delete");
    await baseline.check("resolution", async () => {
      const resolution = await loadInstanceNodeResolution(db, [ids.instanceX]);
      assert.equal(resolution.staleInstanceIds.has(ids.instanceX), false);
      assert.equal(resolution.nodeByInstance.get(ids.instanceX), ids.nodeF);
      assert.equal((await resolveOrcaScope(db, { id: ids.viewer })).ownedInstanceIds.has(ids.instanceX), false, "legacyHostId 不得授予实例 X 所有权");
    });
    await baseline.check("overview", async () => {
      for (const actor of [viewerActor(), memberActor()]) {
        const overview = await overviewOf(actor);
        assert.deepEqual(sortedIds(overview.instances), [ids.instanceV, ids.instanceX].sort(), `${actor.name} 总览实例列表`);
        assert.equal(overview.counts.instancesTotal, 2, `${actor.name} 总览实例总数`);
        assert.equal(overview.instances.find((i) => i.id === ids.instanceX)?.name, secrets.staleName);
      }
      assert.equal((await overviewOf(viewerActor())).counts.projects, 2);
      assert.equal((await overviewOf(memberActor())).counts.crossMachineProjects, 1);
    });
    await baseline.check("member-branch-list-and-detail", async () => {
      const viewerRow = await listRow(viewerActor(), ids.logicalMember);
      assert.equal(viewerRow.setupCount, 1);
      assert.deepEqual(viewerRow.instances.map((i) => i.id), [ids.instanceX]);
      assert.deepEqual(sortedIds((await detailOf(viewerActor(), ids.logicalMember)).setups), [ids.setupXMember]);
      const memberRow = await listRow(memberActor(), ids.logicalOwn);
      assert.equal(memberRow.setupCount, 2);
      assert.equal(memberRow.crossMachine, true);
      const memberDetail = await detailOf(memberActor(), ids.logicalOwn);
      assert.deepEqual(sortedIds(memberDetail.setups), [ids.setupV, ids.setupXOwn].sort());
      assert.deepEqual(sortedIds(memberDetail.removedSetups), [ids.setupXRemoved]);
    });
    await baseline.check("own-branch-never-lists-foreign-checkout", async () => {
      assert.equal((await listRow(viewerActor(), ids.logicalOwn)).setupCount, 1);
      assert.deepEqual(sortedIds((await detailOf(viewerActor(), ids.logicalOwn)).setups), [ids.setupV]);
    });
    await baseline.check("host-options-and-session", async () => {
      const options = await getProjectOrcaDispatchOptions(db, viewerActor(), ids.project);
      assert.deepEqual((options.hostOptions ?? []).map((o) => o.setupId).sort(), [ids.setupV, ids.setupXOwn].sort());
      const list = await listV3Sessions(db, viewerActor(), {});
      const row = (list.items as unknown as { id: string; instanceName: string | null }[]).find((s) => s.id === ids.sessionOnX);
      assert.equal(row?.instanceName, secrets.staleName);
    });
    await baseline.check("item-workers-both-visible", async () => {
      const run = await getTaskOrcaRun(db, viewerActor(), ids.task);
      assert.deepEqual(run?.botLed?.workers.map((w) => w.dispatchId).sort(), [ids.wLiveDispatch, ids.wStaleDispatch].sort());
      assert.equal(run?.execution?.instanceName, secrets.staleName);
    });
    assert.deepEqual(baseline.failures, []);

    await deleteBridgeNode(db, foreignActor(), ids.nodeF);
    assert.equal(await db.orcaBridgeNode.count({ where: { id: ids.nodeF } }), 0, "节点 F 行仍存在");
    const stale = await db.orcaInstance.findUniqueOrThrow({ where: { id: ids.instanceX } });
    assert.equal(stale.nodeId, ids.nodeF, "实例 X 未保留陈旧 nodeId");
    assert.equal(stale.legacyHostId, ids.hostV2, "实例 X 未保留指向查看者主机的 legacyHostId");
    assert.equal(await db.orcaHostSetup.count({ where: { instanceId: ids.instanceX } }), 3, "实例 X 的检出行应仍在库中");

    const failures = await assertStaleGone("after-delete", {
      viewerInstances: [ids.instanceV],
      memberInstances: [ids.instanceV],
      ownSetupsForViewer: [ids.setupV],
      ownSetupsForMember: [ids.setupV],
      memberSetups: [],
      hostOptionSetups: [ids.setupV],
    });
    const counts = collector("after-delete");
    await counts.check("counts-drop", async () => {
      assert.equal((await overviewOf(viewerActor())).counts.projects, 1, "只剩 stale 检出的逻辑项目不再计数");
      assert.equal((await overviewOf(memberActor())).counts.crossMachineProjects, 0, "stale 检出不再构成跨机项目");
      assert.equal((await listRow(memberActor(), ids.logicalOwn)).crossMachine, false);
    });
    assert.deepEqual([...failures, ...counts.failures], []);
  });
});

describe("R28-M2 正向对照：纯 legacy 实例、现存节点实例与 node-less peer 不受影响", () => {
  it("pure legacy, live-node and node-less peer instances keep their checkouts and rows", async () => {
    // 纯 legacy：nodeId 为空，legacyHostId 指向查看者现存主机 → 查看者自有
    const legacy = await db.orcaInstance.create({
      data: { installationId: `inst-r28-legacy-${suffix}`, nodeId: null, legacyHostId: ids.hostV3, name: `R28PureLegacy_${suffix}`, authority: "bridge" },
    });
    const setupL = await createHostSetup(legacy.id, ids.logicalOwn, "legacy");
    // 现存外部节点 K 上的正常实例：对查看者按成员规则可见
    const live = await db.orcaInstance.create({
      data: { installationId: `inst-r28-live-${suffix}`, nodeId: ids.nodeK, legacyHostId: ids.hostK, name: `R28LiveForeign_${suffix}`, authority: "bridge" },
    });
    const setupK = await createHostSetup(live.id, ids.logicalMember, "live");
    // node-less peer executor：nodeId 与 legacyHostId 均为空
    const peer = await db.orcaInstance.create({
      data: { installationId: `inst-r28-peer-${suffix}`, nodeId: null, legacyHostId: null, name: `R28PeerView_${suffix}`, authority: "peer_view" },
    });
    const setupP = await createHostSetup(peer.id, ids.logicalMember, "peer");
    const peerDispatch = `r28-peer-worker-${suffix}`;
    await db.orcaWorker.create({
      data: { dispatchId: peerDispatch, originInstanceId: ids.instanceV, executorInstanceId: peer.id, title: `R28_PEER_WORKER_${suffix}`, agent: "codex", state: "running", orcaSessionId: `r28p${suffix}`, startedAt: new Date() },
    });

    const resolution = await loadInstanceNodeResolution(db, [legacy.id, live.id, peer.id, ids.instanceX]);
    assert.deepEqual([...resolution.staleInstanceIds], [ids.instanceX], "只有实例 X 是 stale");
    assert.equal(resolution.nodeByInstance.get(legacy.id), ids.nodeV);
    assert.equal(resolution.nodeByInstance.get(live.id), ids.nodeK);
    assert.equal(resolution.nodeByInstance.get(peer.id), null);
    assert.equal((await resolveOrcaScope(db, { id: ids.viewer })).ownedInstanceIds.has(legacy.id), true, "纯 legacy 实例未授予所有者");

    // 实例 X 仍然处处不可见，对照实例各自出现在应有的投影里
    const failures = await assertStaleGone("with-controls", {
      viewerInstances: [ids.instanceV, legacy.id, live.id],
      memberInstances: [ids.instanceV, legacy.id, live.id],
      ownSetupsForViewer: [ids.setupV, setupL.id],
      ownSetupsForMember: [ids.setupV, setupL.id],
      memberSetups: [setupK.id, setupP.id],
      hostOptionSetups: [ids.setupV, setupL.id],
    });
    assert.deepEqual(failures, []);

    const overview = await overviewOf(viewerActor());
    assert.equal(overview.instances.find((i) => i.id === legacy.id)?.name, `R28PureLegacy_${suffix}`, "总览缺少纯 legacy 实例");
    assert.equal(overview.instances.find((i) => i.id === live.id)?.name, `R28LiveForeign_${suffix}`, "总览缺少现存外部节点实例");
    assert.equal(overview.activeWorkers.some((w) => w.dispatchId === peerDispatch && w.title === `R28_PEER_WORKER_${suffix}`), true, "总览缺少 node-less executor Worker");
    assert.equal(overview.counts.projects, 2, "logicalMember 重新有有效检出后恢复计数");

    const ownRow = await listRow(viewerActor(), ids.logicalOwn);
    assert.deepEqual(sortedIds(ownRow.instances), [ids.instanceV, legacy.id].sort(), "自有分支列表实例");
    const memberRow = await listRow(viewerActor(), ids.logicalMember);
    assert.deepEqual(sortedIds(memberRow.instances), [live.id, peer.id].sort(), "仅成员分支列表实例");
    const memberDetail = await detailOf(viewerActor(), ids.logicalMember);
    assert.equal(memberDetail.setups.find((s) => s.id === setupK.id)?.instanceName, `R28LiveForeign_${suffix}`);
    assert.equal(memberDetail.setups.find((s) => s.id === setupP.id)?.instanceName, `R28PeerView_${suffix}`);
    const pureMemberOwn = await detailOf(memberActor(), ids.logicalOwn);
    assert.equal(pureMemberOwn.setups.find((s) => s.id === setupL.id)?.instanceName, `R28PureLegacy_${suffix}`);
  });
});
