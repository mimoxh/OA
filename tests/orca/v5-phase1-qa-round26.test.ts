// OA × Orca v5 Phase 1 QA round-26：已删除桥节点实例 fail-closed、清理 / 停止完成回执零会话写入与占位符内子串截断回归。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import {
  buildSessionRowResolver,
  canProjectSessionSnapshot,
  isSameSourceSessionRow,
  loadFailClosedHiddenWorkerDispatchIds,
  loadFoldedSessionSnapshotKeys,
  loadInstanceNodeIds,
  loadSessionOrcaIdVisibility,
  sessionSnapshotKey,
} from "@/lib/orca/v3/session-link";
import { convertSessionToTask, ORCA_TASK_FALLBACK_TITLE } from "@/lib/orca/session-chat";
import { taskCompleteReceiptWritesSession } from "@/lib/orca/run-write-policy";
import { completeBridgeCommand } from "@/lib/orca/bridge-commands";
import { deleteBridgeNode } from "@/lib/orca/bridge";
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
      name: "R26OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r26-alpha",
      orcaProjectId: "github:acme/r26-alpha",
      displayName: "r26-alpha",
      kind: "git",
      localPath: "/private/r26-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r26-alpha.git" }],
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
      orcaBotId: "bot-r26-alpha",
      name: "R26AlphaBot",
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
      orcaSessionId: "home-r26-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r26-alpha",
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
    data: { projectId: ids.project, no, title: `R26 任务 ${no}`, reporterId, status: "TODO" },
  });
}

async function createRun(status = "DEVELOPING", extra: Record<string, unknown> = {}) {
  const task = await createTask();
  const roundToken = `r26-round-${task.id}`;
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

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r26-${suffix}`, name: "qa-r26", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "userB", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r26-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());
  await syncActorRole(db, memberActor());

  const nodeA = await db.orcaBridgeNode.create({
    data: { name: "R26OwnerNode", tokenHash: `qa-r26-a-${suffix}`, tokenPrefix: `oa_qa_r26_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = nodeA.id;
  await ingestBridgeSyncV3(db, nodeA, inventoryPayload(`inst-r26-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r26-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r26-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  const nodeB = await db.orcaBridgeNode.create({
    data: { name: "R26ForeignNode", tokenHash: `qa-r26-b-${suffix}`, tokenPrefix: `oa_qa_r26b_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.userB },
  });
  ids.nodeB = nodeB.id;
  ids.hostB = (await db.orcaHost.create({ data: { hostKey: `${nodeB.id}:local`, nodeId: nodeB.id, orcaHostId: "local", name: "R26ForeignHost" } })).id;
  ids.instanceB = (await db.orcaInstance.create({ data: { installationId: `inst-r26-b-${suffix}`, nodeId: nodeB.id, legacyHostId: ids.hostB, name: "R26ForeignInstance" } })).id;

  const project = await db.project.create({
    data: {
      code: `QAR26${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round26 项目",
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

describe("R26-M1 已删除桥节点的实例处处不同源", () => {
  it("删除节点后陈旧 instance.nodeId 不再解析；幽灵 nodeId 不回退 legacyHost", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const nodeC = await db.orcaBridgeNode.create({
      data: { name: "R26DeletedNode", tokenHash: `qa-r26-c-${sfx}`, tokenPrefix: `oa_qa_r26c_${sfx}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
    });
    const hostC = await db.orcaHost.create({ data: { hostKey: `${nodeC.id}:local`, nodeId: nodeC.id, orcaHostId: "local", name: "R26DeletedHost" } });
    const instanceC = await db.orcaInstance.create({ data: { installationId: `inst-r26-c-${sfx}`, nodeId: nodeC.id, legacyHostId: hostC.id, name: "R26DeletedInstance" } });
    const raw = `r26-deleted-session-${sfx}`;
    const historical = await db.orcaSession.create({
      data: { sessionKey: `r26-deleted-row-${sfx}`, orcaSessionId: raw, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: instanceC.id, botId: null, title: "r26 历史会话", state: "closed" },
    });
    const controlRaw = `r26-control-session-${sfx}`;
    const controlRow = await db.orcaSession.create({
      data: { sessionKey: `r26-control-row-${sfx}`, orcaSessionId: controlRaw, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "r26 控制会话", state: "working" },
    });
    const snap = { instanceId: instanceC.id, orcaSessionId: raw };
    const key = sessionSnapshotKey(instanceC.id, raw);
    const controlSnap = { instanceId: ids.instanceA, orcaSessionId: controlRaw };
    const controlKey = sessionSnapshotKey(ids.instanceA, controlRaw);
    const assertLegacyOnlyControl = async () => {
      const instanceBLegacyHostId = (await db.orcaInstance.findUniqueOrThrow({ where: { id: ids.instanceB } })).legacyHostId;
      await db.orcaInstance.update({ where: { id: ids.instanceB }, data: { legacyHostId: null } });
      const legacyOnly = await db.orcaInstance.create({ data: { installationId: `inst-r26-legacy-only-${sfx}`, nodeId: null, legacyHostId: ids.hostB, name: "R26LegacyOnly" } });
      assert.equal((await loadInstanceNodeIds(db, [legacyOnly.id])).get(legacyOnly.id), ids.nodeB, "控制：纯 legacy 实例仍解析到存活节点 B");
      await db.orcaInstance.delete({ where: { id: legacyOnly.id } });
      await db.orcaInstance.update({ where: { id: ids.instanceB }, data: { legacyHostId: instanceBLegacyHostId } });
    };

    assert.equal((await loadInstanceNodeIds(db, [instanceC.id])).get(instanceC.id), nodeC.id, "删除前实例解析到节点 C");
    assert.equal((await loadInstanceNodeIds(db, [ids.instanceA])).get(ids.instanceA), ids.nodeA, "删除前控制：实例 A 解析到节点 A");
    assert.ok((await loadSessionOrcaIdVisibility(db, [controlSnap], () => true)).visible.has(controlKey), "删除前控制：实例 A visible");
    assert.ok((await loadSessionOrcaIdVisibility(db, [controlSnap], () => false)).hidden.has(controlKey), "删除前控制：实例 A hidden");
    assert.equal((await buildSessionRowResolver(db, [controlSnap]))(ids.instanceA, controlRaw), controlRow.id, "删除前控制：实例 A 深链正常");
    await assertLegacyOnlyControl();
    const beforeVisible = await loadSessionOrcaIdVisibility(db, [snap], () => true);
    assert.ok(beforeVisible.visible.has(key), "删除前同源行可见");
    const beforeHidden = await loadSessionOrcaIdVisibility(db, [snap], () => false);
    assert.ok(beforeHidden.hidden.has(key), "删除前同源行可形成 hidden 否认");
    assert.equal((await buildSessionRowResolver(db, [snap]))(instanceC.id, raw), historical.id, "删除前深链可解析");
    assert.ok((await loadFoldedSessionSnapshotKeys(db, [snap])).has(key), "删除前关闭同源行参与折叠");

    await deleteBridgeNode(db, ownerActor(), nodeC.id);
    assert.equal(await db.orcaBridgeNode.count({ where: { id: nodeC.id } }), 0, "前置：节点 C 行已删除");
    const staleInstance = await db.orcaInstance.findUniqueOrThrow({ where: { id: instanceC.id } });
    assert.equal(staleInstance.nodeId, nodeC.id, "前置：实例保留陈旧 nodeId 标量");
    assert.ok(await db.orcaSession.findUnique({ where: { id: historical.id } }), "前置：幸存主机上的历史会话仍在");

    const nodeByInstance = await loadInstanceNodeIds(db, [instanceC.id, ids.instanceA]);
    assert.equal(nodeByInstance.get(instanceC.id), null, "删除后实例节点不可解析");
    assert.equal(isSameSourceSessionRow({ instanceId: instanceC.id, host: { nodeId: ids.nodeA } }, instanceC.id, nodeByInstance), false);
    for (const canSee of [() => true, () => false]) {
      const vis = await loadSessionOrcaIdVisibility(db, [snap], canSee);
      assert.equal(vis.visible.has(key), false, "删除后不进 visible");
      assert.equal(vis.hidden.has(key), false, "删除后也不进 hidden");
      assert.equal(canProjectSessionSnapshot(vis, snap, false), false);
    }
    assert.equal((await buildSessionRowResolver(db, [snap]))(instanceC.id, raw), null, "删除后无深链");
    assert.equal((await buildSessionRowResolver(db, [snap], () => true))(instanceC.id, raw), null, "删除后有权限回调也无深链");
    assert.equal((await loadFoldedSessionSnapshotKeys(db, [snap])).size, 0, "删除后不参与折叠");
    const worker = { dispatchId: `r26-w-${sfx}`, orcaSessionId: raw, executorInstanceId: instanceC.id };
    assert.ok((await loadFailClosedHiddenWorkerDispatchIds(db, [worker], { userId: ids.owner, sharedProjectIds: new Set([ids.project]) })).has(worker.dispatchId), "失效实例 Worker 整条隐藏");

    const ghostNode = `ghost-node-${sfx}`;
    const ghost = await db.orcaInstance.create({ data: { installationId: `inst-r26-ghost-${sfx}`, nodeId: ghostNode, legacyHostId: null, name: "R26Ghost" } });
    const ghostRaw = `r26-ghost-session-${sfx}`;
    await db.orcaSession.create({
      data: { sessionKey: `r26-ghost-row-${sfx}`, orcaSessionId: ghostRaw, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ghost.id, botId: null, title: "r26 幽灵会话", state: "working" },
    });
    const ghostMap = await loadInstanceNodeIds(db, [ghost.id]);
    assert.equal(ghostMap.get(ghost.id), null, "从不存在的 nodeId 不可解析");
    assert.equal(isSameSourceSessionRow({ instanceId: ghost.id, host: { nodeId: ids.nodeA } }, ghost.id, ghostMap), false);
    assert.equal((await buildSessionRowResolver(db, [{ instanceId: ghost.id, orcaSessionId: ghostRaw }]))(ghost.id, ghostRaw), null);

    const instanceALegacyHostId = (await db.orcaInstance.findUniqueOrThrow({ where: { id: ids.instanceA } })).legacyHostId;
    await db.orcaInstance.update({ where: { id: ids.instanceA }, data: { legacyHostId: null } });
    const staleLegacy = await db.orcaInstance.create({ data: { installationId: `inst-r26-stale-leg-${sfx}`, nodeId: `ghost-node-leg-${sfx}`, legacyHostId: ids.hostA, name: "R26StaleLegacy" } });
    assert.equal((await loadInstanceNodeIds(db, [staleLegacy.id])).get(staleLegacy.id), null, "陈旧 nodeId 绝不回退存活 legacyHost");
    await db.orcaInstance.delete({ where: { id: staleLegacy.id } });
    await db.orcaInstance.update({ where: { id: ids.instanceA }, data: { legacyHostId: instanceALegacyHostId } });

    assert.equal((await loadInstanceNodeIds(db, [ids.instanceA])).get(ids.instanceA), ids.nodeA, "控制：实例 A 仍解析到节点 A");
    const controlVisible = await loadSessionOrcaIdVisibility(db, [controlSnap], () => true);
    assert.ok(controlVisible.visible.has(controlKey), "控制：实例 A visible");
    const controlHidden = await loadSessionOrcaIdVisibility(db, [controlSnap], () => false);
    assert.ok(controlHidden.hidden.has(controlKey), "控制：实例 A hidden");
    assert.equal((await buildSessionRowResolver(db, [controlSnap]))(ids.instanceA, controlRaw), controlRow.id, "控制：实例 A 深链正常");
    await assertLegacyOnlyControl();
  });
});

describe("R26-M2 清理 / 停止完成回执 0 会话写入", () => {
  const evilSession = (tag: string) => ({
    orcaSessionId: `r26-evil-${tag}-${suffix}`,
    title: "r26 evil session",
    state: "working",
    sessionKind: "worker_dispatch",
    entries: [{ seq: 0, kind: "message", role: "assistant", content: "r26 evil entry" }],
  });
  const evilQaSession = (tag: string) => ({
    orcaSessionId: `r26-evil-qa-${tag}-${suffix}`,
    title: "r26 evil qa",
    state: "working",
    entries: [],
  });
  const sessionSnapshot = async () => ({
    count: await db.orcaSession.count(),
    rows: (await db.orcaSession.findMany({ select: { id: true, updatedAt: true }, orderBy: { id: "asc" } })),
  });
  const eventSessionRefs = async (runId: string) =>
    (await db.taskOrcaEvent.findMany({ where: { runId }, select: { id: true, relatedSessionId: true }, orderBy: { id: "asc" } }));

  it("taskCompleteReceiptWritesSession 单测：白名单显式且未知键 fail-closed", () => {
    for (const type of ["task.plan_requested", "task.plan_feedback", "task.develop_approved", "task.direct_develop", "task.changes_requested", "task.merge_requested", "task.bot_led_handoff", "task.bot_consult"]) {
      assert.equal(taskCompleteReceiptWritesSession(type), true, type);
    }
    for (const type of ["task.cleanup_worktree", "task.cancel_requested", "task.unknown_probe", "constructor", "__proto__", "toString"]) {
      assert.equal(taskCompleteReceiptWritesSession(type), false, type);
    }
  });

  it("cleanup / cancel 完成回执既不创建也不更新会话，运行行保持不变", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    for (const commandType of ["task.cleanup_worktree", "task.cancel_requested"] as const) {
      const tag = `${commandType.split(".")[1]}-${sfx}`;
      const token = `r26-token-${tag}`;
      const { task, run } = await createRun("MERGED", {
        worktreeCleaned: true,
        mergedAt: new Date("2024-02-03T04:05:06Z"),
        statusUpdatedAt: new Date("2024-02-03T04:05:06Z"),
        checkpointJson: JSON.stringify({ roundToken: token }),
      });
      const beforeRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
      const beforeSessions = await sessionSnapshot();
      const beforeEvents = await eventSessionRefs(run.id);
      const cmd = await insertCommand({ taskId: task.id, commandType, payload: { roundToken: token, runId: run.id, taskId: task.id } });
      await completeBridgeCommand(db, { id: ids.nodeA }, cmd.id, {
        worktreeCleaned: true,
        stopped: true,
        orcaSessionId: `r26-evil-${tag}-${suffix}`,
        session: evilSession(tag),
        qaSession: evilQaSession(tag),
      });
      assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: cmd.id } })).status, "SUCCEEDED");
      assert.deepEqual(await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } }), beforeRun, `${commandType}：运行整行 0 写入`);
      assert.deepEqual(await sessionSnapshot(), beforeSessions, `${commandType}：会话数量与全部 updatedAt 不变`);
      assert.equal(await db.orcaSession.count({ where: { orcaSessionId: { in: [`r26-evil-${tag}-${suffix}`, `r26-evil-qa-${tag}-${suffix}`] } } }), 0);
      const afterEvents = await eventSessionRefs(run.id);
      if (commandType === "task.cleanup_worktree") {
        assert.deepEqual(afterEvents, beforeEvents, "已清理运行的 cleanup 回执不新增事件或会话引用");
      } else {
        assert.equal(afterEvents.some((e) => e.relatedSessionId), false, "cancel 回执绝不引用会话");
      }
    }
  });

  it("同名既有私有会话行不被 cleanup / cancel 回执修改", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const hostA = await db.orcaHost.findUniqueOrThrow({ where: { id: ids.hostA } });
    for (const commandType of ["task.cleanup_worktree", "task.cancel_requested"] as const) {
      const tag = `existing-${commandType.split(".")[1]}-${sfx}`;
      const raw = `r26-existing-${tag}`;
      const existing = await db.orcaSession.create({
        data: {
          sessionKey: `${hostA.hostKey}:${raw}`,
          orcaSessionId: raw,
          hostId: ids.hostA,
          instanceId: ids.instanceA,
          sharedProjectId: null,
          state: "closed",
          title: "r26 私有历史会话",
          sessionKind: "bot_chat",
          botId: ids.botA,
        },
      });
      const beforeRow = await db.orcaSession.findUniqueOrThrow({ where: { id: existing.id } });
      const beforeSessions = await sessionSnapshot();
      const token = `r26-token-${tag}`;
      const { task, run } = await createRun("MERGED", {
        worktreeCleaned: commandType === "task.cleanup_worktree",
        statusUpdatedAt: new Date("2024-02-04T04:05:06Z"),
        checkpointJson: JSON.stringify({ roundToken: token }),
      });
      const cmd = await insertCommand({ taskId: task.id, commandType, payload: { roundToken: token, runId: run.id, taskId: task.id } });
      await completeBridgeCommand(db, { id: ids.nodeA }, cmd.id, {
        worktreeCleaned: true,
        stopped: true,
        session: { ...evilSession(tag), orcaSessionId: raw, title: "r26 被篡改标题", state: "working", sessionKind: "worker_dispatch" },
      });
      assert.deepEqual(await db.orcaSession.findUniqueOrThrow({ where: { id: existing.id } }), beforeRow, `${commandType}：既有私有会话整行不变`);
      assert.deepEqual(await sessionSnapshot(), beforeSessions, `${commandType}：全局会话仍 0 写入`);
    }
  });

  it("窄写控制：活动状态清理仍只写 worktreeCleaned；停止仍只写 status_note；均 0 会话写入", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);

    const cleanupToken = `r26-active-cleanup-${sfx}`;
    const cleanup = await createRun("CANCELED", {
      worktreeCleaned: false,
      statusUpdatedAt: new Date("2024-02-05T04:05:06Z"),
      checkpointJson: JSON.stringify({ roundToken: cleanupToken }),
    });
    const cleanupBeforeSessions = await sessionSnapshot();
    const cleanupCmd = await insertCommand({ taskId: cleanup.task.id, commandType: "task.cleanup_worktree", payload: { roundToken: cleanupToken, runId: cleanup.run.id, taskId: cleanup.task.id } });
    await completeBridgeCommand(db, { id: ids.nodeA }, cleanupCmd.id, { worktreeCleaned: true, session: evilSession(`active-cleanup-${sfx}`) });
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: cleanup.run.id } })).worktreeCleaned, true, "登记的清理窄写仍生效");
    assert.deepEqual(await sessionSnapshot(), cleanupBeforeSessions, "活动清理 0 会话写入");
    assert.equal(await db.orcaSession.count({ where: { orcaSessionId: `r26-evil-active-cleanup-${sfx}-${suffix}` } }), 0);

    const cancelToken = `r26-active-cancel-${sfx}`;
    const cancel = await createRun("DEVELOPING", {
      statusUpdatedAt: new Date("2024-02-06T04:05:06Z"),
      checkpointJson: JSON.stringify({ roundToken: cancelToken }),
    });
    const cancelBeforeSessions = await sessionSnapshot();
    const cancelEventsBefore = await db.taskOrcaEvent.count({ where: { runId: cancel.run.id, kind: "status_note" } });
    const cancelCmd = await insertCommand({ taskId: cancel.task.id, commandType: "task.cancel_requested", payload: { roundToken: cancelToken, runId: cancel.run.id, taskId: cancel.task.id } });
    await completeBridgeCommand(db, { id: ids.nodeA }, cancelCmd.id, { stopped: true, session: evilSession(`active-cancel-${sfx}`) });
    const cancelRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: cancel.run.id } });
    assert.equal(cancelRun.status, "DEVELOPING", "停止回执不改运行状态");
    assert.ok((await db.taskOrcaEvent.count({ where: { runId: cancel.run.id, kind: "status_note" } })) > cancelEventsBefore, "停止回执仍写 status_note");
    assert.deepEqual(await sessionSnapshot(), cancelBeforeSessions, "停止回执 0 会话写入");
    assert.equal(await db.orcaSession.count({ where: { orcaSessionId: `r26-evil-active-cancel-${sfx}-${suffix}` } }), 0);
  });

  it("未知 task.* 完成回执即使携带会话也 0 会话行（回归守卫）", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const token = `r26-unknown-${sfx}`;
    const { task, run } = await createRun("MERGED", { checkpointJson: JSON.stringify({ roundToken: token }) });
    const beforeSessions = await sessionSnapshot();
    const cmd = await insertCommand({ taskId: task.id, commandType: "task.unknown_probe", payload: { roundToken: token, runId: run.id, taskId: task.id } });
    await completeBridgeCommand(db, { id: ids.nodeA }, cmd.id, { session: evilSession(`unknown-${sfx}`) });
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: cmd.id } })).status, "SUCCEEDED");
    assert.deepEqual(await sessionSnapshot(), beforeSessions);
    assert.equal(await db.orcaSession.count({ where: { orcaSessionId: `r26-evil-unknown-${sfx}-${suffix}` } }), 0);
  });

  it("控制组：plan_requested 与 bot_consult 完成回执仍持久化项目共享会话", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const planToken = `r26-plan-${sfx}`;
    const plan = await createRun("PLANNING", { checkpointJson: JSON.stringify({ roundToken: planToken }) });
    const planRaw = `r26-plan-session-${sfx}`;
    const planCmd = await insertCommand({ taskId: plan.task.id, commandType: "task.plan_requested", payload: { roundToken: planToken, runId: plan.run.id, taskId: plan.task.id } });
    const beforePlanCount = await db.orcaSession.count();
    await completeBridgeCommand(db, { id: ids.nodeA }, planCmd.id, {
      planMarkdown: "r26 plan",
      session: { orcaSessionId: planRaw, title: "r26 plan session", state: "waiting", entries: [] },
    });
    assert.equal(await db.orcaSession.count(), beforePlanCount + 1, "plan 完成新增一个会话");
    const planSession = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: planRaw } });
    assert.equal(planSession.sharedProjectId, ids.project);
    assert.equal(planSession.instanceId, ids.instanceA);
    const planRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: plan.run.id } });
    assert.equal(planRun.planSessionId, planSession.id);
    assert.equal(planRun.status, "AWAITING_APPROVAL");

    const consultToken = `r26-consult-${sfx}`;
    const consult = await createRun("MERGED", { checkpointJson: JSON.stringify({ roundToken: consultToken }) });
    const consultRaw = `r26-consult-session-${sfx}`;
    const consultCmd = await insertCommand({
      taskId: consult.task.id,
      commandType: "task.bot_consult",
      payload: { roundToken: consultToken, runId: consult.run.id, taskId: consult.task.id, consultBotId: ids.botA, botName: "R26AlphaBot", triggerKind: "manual_consult" },
    });
    await completeBridgeCommand(db, { id: ids.nodeA }, consultCmd.id, {
      reportMarkdown: "r26 consult",
      session: { orcaSessionId: consultRaw, title: "r26 consult session", state: "waiting", entries: [] },
    });
    const consultSession = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: consultRaw } });
    const consultEvent = await db.taskOrcaEvent.findFirstOrThrow({ where: { runId: consult.run.id, kind: "bot_consult" }, orderBy: { createdAt: "desc" } });
    assert.equal(consultEvent.relatedSessionId, consultSession.id, "会诊事件关联新会话");
  });
});

describe("R26-m1 占位符内子串不触发二次脱敏", () => {
  const partialPlaceholderTail = /(O|Or|Orc|Orca|Orca |Orca B|Orca Bo)$/;

  async function namedBotSecretSession(tag: string, botId?: string) {
    const bot = await db.orcaBot.create({
      data: { ...(botId ? { id: botId } : {}), botKey: `r26-bot-key-${tag}-${suffix}`, hostId: ids.hostB, orcaBotId: `r26-bot-orca-${tag}-${suffix}`, name: "Bot", agent: "codex", specialty: "秘密", instanceId: ids.instanceB, roleTag: "general", ownerUserId: ids.userB },
    });
    const session = await db.orcaSession.create({
      data: { sessionKey: `r26-bot-session-${tag}-${suffix}`, orcaSessionId: `r26-bot-orca-session-${tag}-${suffix}`, sessionKind: "bot_chat", hostId: ids.hostB, instanceId: ids.instanceB, botId: bot.id, title: `Bot 私有会话 ${tag}`, state: "working", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.userB },
    });
    await db.orcaSessionEntry.create({ data: { sessionId: session.id, seq: 1, fingerprint: `fp-r26-${tag}-${suffix}`, kind: "message", role: "assistant", content: "Bot 的私有结论" } });
    const grant = await db.orcaBotGrant.create({ data: { botId: bot.id, granteeUserId: ids.owner, grantedById: ids.userB } });
    return { bot, session, grant };
  }

  async function convertWithRevokedGrant(tag: string, title: string, botId?: string) {
    const { bot, session, grant } = await namedBotSecretSession(tag, botId);
    const converted = await convertSessionToTask(db, ownerActor(), session.id, {
      projectId: ids.project,
      title,
      autoDispatch: true,
    }, {
      wakeFetch: wakeOk,
      beforeCommit: async () => { await db.orcaBotGrant.delete({ where: { id: grant.id } }); },
    });
    assert.ok(converted.taskId);
    const task = await db.task.findUniqueOrThrow({ where: { id: converted.taskId } });
    return { bot, task, converted };
  }

  it("A：标题以占位符前缀的子串名开头时按上限完整保留占位符", async () => {
    const input = "Bot" + "任".repeat(197);
    assert.equal(input.length, 200);
    const { task } = await convertWithRevokedGrant("a", input);
    assert.equal(task.title, "Orca Bot " + "任".repeat(191));
    assert.equal(task.title.length, 200);
    assert.equal(/bot/i.test(task.title.split("Orca Bot").join("")), false, "占位符之外无 Bot 名");
  });

  it("B：重复子串名展开后 clamp 到上限且不留半个占位符", async () => {
    const input = ("Bot" + "z".repeat(7)).repeat(20);
    assert.equal(input.length, 200);
    const { task } = await convertWithRevokedGrant("b", input);
    assert.ok(task.title.length > 0);
    assert.ok(task.title.length <= 200, `实际 ${task.title.length}`);
    assert.ok(task.title.length >= 190, `尽量贴满上限，实际 ${task.title.length}`);
    assert.ok(task.title.startsWith("Orca Bot"));
    const stripped = task.title.split("Orca Bot").join("");
    assert.equal(/bot/i.test(stripped), false, "占位符之外无 Bot 名");
    assert.equal(partialPlaceholderTail.test(stripped), false, "结尾不是半个占位符");
  });

  it("C：201 字输入仍 400 且不创建任务", async () => {
    const { session, grant } = await namedBotSecretSession("c");
    const before = await db.task.count({ where: { projectId: ids.project } });
    await expectPluginError(convertSessionToTask(db, ownerActor(), session.id, {
      projectId: ids.project,
      title: "Bot" + "任".repeat(198),
      autoDispatch: true,
    }, {
      wakeFetch: wakeOk,
      beforeCommit: async () => { await db.orcaBotGrant.delete({ where: { id: grant.id } }).catch(() => undefined) },
    }), 400, "invalid_payload");
    assert.equal(await db.task.count({ where: { projectId: ids.project } }), before);
    await db.orcaBotGrant.delete({ where: { id: grant.id } }).catch(() => undefined);
  });

  it("D：脱敏后标题为空时使用固定非空 fallback", async () => {
    const input = `r26-hidden-bot-id-d-${suffix}`;
    const { task } = await convertWithRevokedGrant("d", input, input);
    assert.equal(task.title, ORCA_TASK_FALLBACK_TITLE);
    assert.equal(task.title, "Orca 任务");
  });

  it("clampRedactedBotIdentityText 纯函数：占位符内部子串不算残留，真实残留仍 fail-closed 回退", () => {
    const userNames = ["Bot", "Orca", "rca", "a B", "Orca · Bot"];
    for (const [index, userName] of userNames.entries()) {
      const hidden: HiddenBotIdentity[] = [{ botId: `r26-pure-bot-${index}`, name: "Bot", virtualUserId: null, userName }];
      for (const input of [userName + "任".repeat(197), ("x" + userName + "y").repeat(40)]) {
        const redacted = redactBotIdentityText(input, hidden, { strict: true });
        const clamped = clampRedactedBotIdentityText(redacted, 200, hidden, { strict: true });
        assert.ok(clamped.length <= 200, `${userName} 长度 ${clamped.length}`);
        assert.ok(clamped.length >= 185, `${userName} 尽量贴满上限，实际 ${clamped.length}`);
        assert.ok(redacted.startsWith(clamped.trimEnd()) || clamped === redacted.slice(0, clamped.length).trimEnd(), `${userName} 是脱敏文本的修剪前缀`);
        const stripped = clamped.split("Orca Bot").join("");
        assert.equal(partialPlaceholderTail.test(stripped), false, `${userName} 结尾不是半个占位符`);
        assert.equal(stripped.toLowerCase().includes(userName.toLowerCase()), false, `${userName} 占位符之外无残留`);
      }
    }

    const hiddenAscii: HiddenBotIdentity[] = [{ botId: "r26-b-x", name: "X", virtualUserId: null }];
    const tricky = `${"a".repeat(97)}-Xyz`;
    assert.equal(redactBotIdentityText(tricky, hiddenAscii, { strict: true }), tricky, "词内 X 原本不命中");
    const trickyClamped = clampRedactedBotIdentityText(tricky, 99, hiddenAscii, { strict: true });
    assert.ok(trickyClamped.length <= 99);
    assert.equal(redactBotIdentityText(trickyClamped, hiddenAscii, { strict: true }), trickyClamped, "截断重新暴露 ASCII 名时仍回退到不动点");
  });
});
