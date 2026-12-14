// OA × Orca v5 Phase 1 QA round-22：统一会话 ACL 覆盖无 Bot 私有会话的全部任务 / 总览投影；来源会话、任务关联、绑定与检出、取消与清理、会话转任务均在写锁内复查并保持零副作用。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { getSessionDetail, setSessionSharedProject, unbindRepoFromProject } from "@/lib/orca/service";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import {
  cancelOrcaRun,
  cleanupOrcaRunWorktree,
  dispatchTaskToOrca,
  getTaskOrcaRun,
} from "@/lib/orca/task-loop";
import { claimOrcaCommands, encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { completeBridgeCommand, failBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { ORCA_BOT_ROLE_KEY } from "@/lib/orca/virtual-user";
import { loadHiddenSessionOrcaIds, loadVisibleSessionRowIds } from "@/lib/orca/v3/session-link";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import { loadLogicalProjectTasks } from "@/lib/orca/v3/project-tasks";
import { listOrcaLinksForTask, unlinkOrcaTaskLink } from "@/lib/orca/v3/task-links";
import { convertSessionToTask } from "@/lib/orca/session-chat";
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
let taskNo = 1;
let botNo = 1;
let suffix = "";
const wakeOk = async () => new Response(null);

function actorOf(key: string, permissions: readonly string[], scope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}
const ownerActor = () => actorOf("owner", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "ALL");
const nodeOwnerViewerActor = () => actorOf("owner", ["pms:view", "orca:view"], "SELF");
const memberActor = () => actorOf("member", ["pms:view", "orca:view", "orca:dispatch"], "ALL");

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
      name: "R22OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r22-alpha",
      orcaProjectId: "github:acme/r22-alpha",
      displayName: "r22-alpha",
      kind: "git",
      localPath: "/private/r22-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r22-alpha.git" }],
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
      orcaBotId: "bot-r22-alpha",
      name: "R22AlphaBot",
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
      orcaSessionId: "home-r22-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r22-alpha",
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
  return db.task.create({
    data: { projectId: ids.project, no: taskNo++, title: `R22 任务 ${taskNo}`, reporterId, status: "TODO" },
  });
}

async function dispatchFresh(taskId: string, workMode: "BOT_LED" | "WORKER_DIRECT", assignedBotId: string, executionMode?: "PLAN_FIRST" | "DIRECT_DEVELOP", startNow = false) {
  return dispatchTaskToOrca(db, ownerActor(), { taskId, workMode, assignedBotId, ...(executionMode ? { executionMode } : {}), startNow }, { wakeFetch: wakeOk });
}

/** 他人（userB）名下、已挂载到项目、尚无虚拟执行者的全新 Bot。 */
async function createForeignBot() {
  const n = botNo++;
  const bot = await db.orcaBot.create({
    data: {
      botKey: `r22-foreign-key-${suffix}-${n}`,
      hostId: ids.hostA,
      orcaBotId: `r22-foreign-orca-${n}`,
      name: `R22ForeignBot${n}`,
      agent: "codex",
      specialty: "另一所有者",
      instanceId: ids.instanceA,
      roleTag: "general",
      ownerUserId: ids.userB,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: bot.id, isPrimary: false, createdById: ids.owner } });
  return bot;
}

function roundTokenOf(run: { checkpointJson: string | null }): string {
  const cp = JSON.parse(run.checkpointJson ?? "{}") as { roundToken?: string };
  assert.ok(cp.roundToken, "run 应携带 roundToken");
  return cp.roundToken!;
}

async function insertCommand(input: { taskId: string; commandType: string; payload: Record<string, unknown>; status?: string }) {
  return db.orcaCommand.create({
    data: {
      nodeId: ids.nodeA,
      hostId: ids.hostA,
      targetInstanceId: ids.instanceA,
      projectId: ids.project,
      taskId: input.taskId,
      commandType: input.commandType,
      payloadJson: JSON.stringify(input.payload),
      status: input.status ?? "QUEUED",
      ...(input.status === "CLAIMED" || input.status === "RUNNING" ? { claimLeaseUntil: new Date(Date.now() + 60_000) } : {}),
    },
  });
}

/** WORKER_DIRECT 运行：已派单（带本轮 roundToken），再把状态与产物摆到指定阶段。 */
async function workerDirectRun(status: string, extra: Record<string, unknown> = {}, executionMode: "PLAN_FIRST" | "DIRECT_DEVELOP" = "DIRECT_DEVELOP") {
  const task = await createTask();
  const dispatched = await dispatchFresh(task.id, "WORKER_DIRECT", ids.botA, executionMode);
  await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data: { status, statusUpdatedAt: new Date(), ...extra } });
  const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: dispatched.runId } });
  return { task, run };
}

/** 已启动过开发指令的运行（供 QA 复核 / 单步恢复这类要核对当轮开发指令 token 的操作使用）。 */
async function startedRun(status: string, extra: Record<string, unknown> = {}) {
  const task = await createTask();
  const res = await dispatchFresh(task.id, "WORKER_DIRECT", ids.botA, "DIRECT_DEVELOP", true);
  const dispatched = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: res.runId } });
  const checkpoint = { ...(JSON.parse(dispatched.checkpointJson ?? "{}") as Record<string, unknown>), ...((extra.checkpoint as Record<string, unknown> | undefined) ?? {}) };
  const data = { ...extra };
  delete data.checkpoint;
  await db.orcaCommand.updateMany({ where: { taskId: task.id, status: "QUEUED" }, data: { status: "SUCCEEDED", completedAt: new Date() } });
  const run = await db.taskOrcaRun.update({ where: { id: res.runId }, data: { status, statusUpdatedAt: new Date(), checkpointJson: JSON.stringify(checkpoint), ...data } });
  return { task, run };
}

const commandStatus = async (id: string) => (await db.orcaCommand.findUniqueOrThrow({ where: { id } })).status;
const commandCount = (taskId: string, commandType?: string) => db.orcaCommand.count({ where: { taskId, ...(commandType ? { commandType } : {}) } });
const deniedAuditCount = (userKey = "owner") => db.auditLog.count({ where: { action: "denied", userId: ids[userKey] } });
const grantOwnerOn = (botId: string) => db.orcaBotGrant.create({ data: { botId, granteeUserId: ids.owner, grantedById: ids.userB } });
const virtualEmail = (botId: string) => `orca-bot-${botId}@orca.bot.invalid`;

/** 虚拟执行者相关表的全量快照：OrcaBotVirtualUser 行数、虚拟 User（isBot）行数、虚拟执行者专用 Role 行数，以及指定 Bot 的绑定 / 虚拟账号。 */
async function virtualUserSnapshot(botId: string) {
  const [bindings, botUsers, roles, botBinding, botAccount, bot] = await Promise.all([
    db.orcaBotVirtualUser.count(),
    db.user.count({ where: { isBot: true } }),
    db.role.count({ where: { key: ORCA_BOT_ROLE_KEY } }),
    db.orcaBotVirtualUser.count({ where: { botId } }),
    db.user.count({ where: { email: virtualEmail(botId) } }),
    db.orcaBot.findUniqueOrThrow({ where: { id: botId }, select: { virtualUserId: true } }),
  ]);
  return { bindings, botUsers, roles, botBinding, botAccount, botVirtualUserId: bot.virtualUserId };
}

async function flushAsyncSideEffects(rounds = 5) {
  for (let i = 0; i < rounds; i += 1) await new Promise((resolve) => setImmediate(resolve));
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r22-${suffix}`, name: "qa-r22", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "userB", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r22-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());
  await syncActorRole(db, memberActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R22OwnerNode", tokenHash: `qa-r22-a-${suffix}`, tokenPrefix: `oa_qa_r22_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = node.id;
  await db.orcaBridgeNode.update({ where: { id: node.id }, data: { wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/r22-wake") } });
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r22-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r22-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r22-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  // 他人（userB）接入的桥节点与主机：其上的无 Bot 会话对 owner 不可见
  const nodeB = await db.orcaBridgeNode.create({
    data: { name: "R22ForeignNode", tokenHash: `qa-r22-b-${suffix}`, tokenPrefix: `oa_qa_r22b_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.userB },
  });
  ids.nodeB = nodeB.id;
  ids.hostB = (await db.orcaHost.create({ data: { hostKey: `${nodeB.id}:local`, nodeId: nodeB.id, orcaHostId: "local", name: "R22ForeignHost" } })).id;
  ids.instanceB = (await db.orcaInstance.create({ data: { installationId: `inst-r22-b-${suffix}`, nodeId: nodeB.id, legacyHostId: ids.hostB, name: "R22ForeignInstance" } })).id;

  const project = await db.project.create({
    data: {
      code: `QAR22${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round22 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "member" }] },
    },
  });
  ids.project = project.id;
  // owner 不在其中、按其数据范围不可见的另一个项目
  ids.foreignProject = (await db.project.create({
    data: { code: `QAR22X${suffix}`.toUpperCase().slice(0, 20), name: "QA Round22 他人项目", ownerId: ids.userB, status: "ACTIVE", members: { create: [{ userId: ids.userB, role: "owner" }] } },
  })).id;
  await db.projectOrcaBinding.create({
    data: {
      projectId: project.id,
      repoId: ids.repoA,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: ids.logicalA,
      defaultHostSetupId: ids.setupA,
      hostPolicy: "PINNED",
      defaultWorkMode: "BOT_LED",
      leadBotId: ids.botA,
      createdById: ids.owner,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botA, isPrimary: true, createdById: ids.owner } });
});

after(async () => {
  await db.$disconnect();
});


/** userB 节点主机上的无 Bot 会话（worker_dispatch），默认未共享到任何项目。 */
const foreignBotlessSession = (orcaSessionId: string, sharedProjectId: string | null = null) => db.orcaSession.create({
  data: { sessionKey: `r22-foreign-${orcaSessionId}-${suffix}`, orcaSessionId, sessionKind: "worker_dispatch", hostId: ids.hostB, botId: null, title: "他人节点无 Bot 会话", state: "working", sharedProjectId },
});

const ownBotlessSession = (orcaSessionId: string) => db.orcaSession.create({
  data: { sessionKey: `r22-own-${orcaSessionId}-${suffix}`, orcaSessionId, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "自有节点无 Bot 会话", state: "working" },
});

describe("R22-1 私有无 Bot 会话在任务执行、总览与逻辑项目任务投影中零泄露", () => {
  it("a. getTaskOrcaRun：执行 Worker、plan/dev/qa/source 与事件 relatedSessionId 全部隐藏，项目共享后恢复", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const foreign = await foreignBotlessSession(`r22-proj-foreign-${sfx}`);
    const dispatchId = `r22-proj-dispatch-${sfx}`;
    const secretTitle = `R22 私有 Worker 标题 ${sfx}`;
    const secretSaid = `R22 私有 Worker 摘要 ${sfx}`;
    const { task, run } = await workerDirectRun("DEVELOPING", {
      remoteDispatchId: dispatchId,
      planSessionId: foreign.id,
      devSessionId: foreign.id,
      qaSessionId: foreign.id,
      sourceSessionId: foreign.id,
    });
    await db.orcaWorker.create({
      data: { dispatchId, orcaSessionId: foreign.orcaSessionId, executorInstanceId: ids.instanceA, originInstanceId: ids.instanceA, hostSetupId: ids.setupA, title: secretTitle, lastSaid: secretSaid, agent: "codex", state: "working", startedAt: new Date() },
    });
    await db.taskOrcaEvent.create({ data: { runId: run.id, kind: "status_note", title: "关联会话事件", relatedSessionId: foreign.id } });

    for (const actor of [ownerActor(), nodeOwnerViewerActor()]) {
      await expectPluginError(getSessionDetail(db, actor, foreign.id), 404, "not_found");
      const dto = await getTaskOrcaRun(db, actor, task.id);
      assert.ok(dto);
      assert.equal(dto.planSessionId, null);
      assert.equal(dto.devSessionId, null);
      assert.equal(dto.qaSessionId, null);
      assert.equal(dto.sourceSessionId, null);
      assert.equal(dto.sourceSessionTitle, null);
      assert.equal(dto.execution!.agent, null);
      assert.equal(dto.execution!.startedAt, null);
      assert.equal(dto.execution!.lastSaid, null);
      assert.equal(dto.events.every((e) => e.relatedSessionId === null), true);
      const json = JSON.stringify(dto);
      for (const secret of [foreign.id, foreign.orcaSessionId, secretTitle, secretSaid]) assert.equal(json.includes(secret), false, `不得泄露 ${secret}`);
    }

    await db.orcaSession.update({ where: { id: foreign.id }, data: { sharedProjectId: ids.project } });
    const sharedDto = await getTaskOrcaRun(db, ownerActor(), task.id);
    assert.equal(sharedDto?.devSessionId, foreign.id);
    assert.equal(sharedDto?.execution!.lastSaid, secretSaid);

    // 对照：owner 自己节点上的无 Bot 会话完全可见
    const own = await ownBotlessSession(`r22-proj-own-${sfx}`);
    const control = await workerDirectRun("DEVELOPING", { planSessionId: own.id, devSessionId: own.id, sourceSessionId: own.id });
    const controlDto = await getTaskOrcaRun(db, ownerActor(), control.task.id);
    assert.equal(controlDto?.devSessionId, own.id);
    assert.equal(controlDto?.sourceSessionId, own.id);
  });

  it("b. 总览与 filterVisibleWorkers：他人节点未共享无 Bot 会话上的活跃 Worker 整条隐藏，项目共享后恢复", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const foreign = await foreignBotlessSession(`r22-overview-foreign-${sfx}`);
    const dispatchId = `r22-overview-dispatch-${sfx}`;
    const secretTitle = `R22 总览私有标题 ${sfx}`;
    // R24 同源规则：Worker 会话只认其 origin / executor 实例所在节点的行，这里用跨机 Worker（executor 在节点 B）指向节点 B 上的会话
    const worker = await db.orcaWorker.create({
      data: { dispatchId, orcaSessionId: foreign.orcaSessionId, executorInstanceId: ids.instanceB, originInstanceId: ids.instanceA, hostSetupId: ids.setupA, title: secretTitle, lastSaid: "secret", agent: "codex", state: "working", startedAt: new Date() },
    });
    const access = await resolveV3Access(db, ownerActor());
    assert.deepEqual(await filterVisibleWorkers(db, access, [worker]), []);
    const overviewJson = JSON.stringify(await loadOrcaOverview(db, ownerActor()));
    assert.equal(overviewJson.includes(secretTitle), false);
    assert.equal(overviewJson.includes(dispatchId), false);

    await db.orcaSession.update({ where: { id: foreign.id }, data: { sharedProjectId: ids.project } });
    const accessAfter = await resolveV3Access(db, ownerActor());
    assert.equal((await filterVisibleWorkers(db, accessAfter, [worker])).length, 1);
    const sharedOverview = JSON.stringify(await loadOrcaOverview(db, ownerActor()));
    assert.equal(sharedOverview.includes(dispatchId), true);
  });

  it("c. 逻辑项目任务：run 与 OrcaTaskLink 路径的隐藏会话不输出 sessionId / sessionHref，共享后恢复", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const foreign = await foreignBotlessSession(`r22-logical-foreign-${sfx}`);
    const runPath = await workerDirectRun("DEVELOPING", { sourceSessionId: foreign.id, planSessionId: foreign.id, devSessionId: foreign.id });
    const linkTask = await createTask();
    const hiddenLink = await db.orcaTaskLink.create({ data: { taskId: linkTask.id, projectId: ids.project, botId: ids.botA, sessionId: foreign.id, source: "task_drawer", createdById: ids.owner } });

    const before = await loadLogicalProjectTasks(db, ownerActor(), ids.logicalA);
    const runRow = before.tasks.find((t) => t.id === runPath.task.id);
    assert.equal(runRow?.botLink?.sessionId, null);
    assert.equal(runRow?.botLink?.sessionHref, null);
    assert.equal(JSON.stringify(before).includes(foreign.id), false);
    assert.equal(before.tasks.find((t) => t.id === linkTask.id)?.botLink, null);

    await db.orcaSession.update({ where: { id: foreign.id }, data: { sharedProjectId: ids.project } });
    const after = await loadLogicalProjectTasks(db, ownerActor(), ids.logicalA);
    assert.equal(after.tasks.find((t) => t.id === runPath.task.id)?.botLink?.sessionId, foreign.id);
    assert.equal(after.tasks.find((t) => t.id === linkTask.id)?.botLink?.sessionId, foreign.id);
    assert.ok(await db.orcaTaskLink.findUnique({ where: { id: hiddenLink.id } }), "隐藏只影响投影，关联行本身仍在数据库中");
  });

  it("d. helper 层：loadHiddenSessionOrcaIds 覆盖无 Bot 会话，loadVisibleSessionRowIds 只在可见后返回行 id", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const foreign = await foreignBotlessSession(`r22-helper-foreign-${sfx}`);
    const own = await ownBotlessSession(`r22-helper-own-${sfx}`);
    const canSee = (row: { hostId: string | null; sharedProjectId: string | null }) => row.hostId === ids.hostA || row.sharedProjectId === ids.project;
    const hidden = await loadHiddenSessionOrcaIds(db, [foreign.orcaSessionId, own.orcaSessionId], canSee);
    assert.equal(hidden.has(foreign.orcaSessionId), true);
    assert.equal(hidden.has(own.orcaSessionId), false);
    const viewer = { userId: ids.owner, sharedProjectIds: new Set([ids.project]) };
    assert.equal((await loadVisibleSessionRowIds(db, [foreign.id, own.id], viewer)).has(foreign.id), false);
    assert.equal((await loadVisibleSessionRowIds(db, [foreign.id, own.id], viewer)).has(own.id), true);
    await db.orcaSession.update({ where: { id: foreign.id }, data: { sharedProjectId: ids.project } });
    assert.equal((await loadVisibleSessionRowIds(db, [foreign.id], viewer)).has(foreign.id), true);
  });
});

describe("R22-2 dispatch 来源会话：不存在与无权访问同形 404，写锁内复查共享状态", () => {
  const inputFor = (taskId: string, botId: string, sourceSessionId: string) => ({
    taskId,
    workMode: "WORKER_DIRECT" as const,
    assignedBotId: botId,
    executionMode: "PLAN_FIRST" as const,
    sourceSessionId,
    startNow: true,
  });
  const userBAdminActor = () => actorOf("userB", ["admin"], "ALL");
  const allowUserBManage = () => syncActorRole(db, userBAdminActor());

  it("a. 随机 id 与他人私有会话同形同文 404，运行 / 指令 / 虚拟用户 / 负责人均零副作用", async () => {
    const bot = await createForeignBot();
    await grantOwnerOn(bot.id);
    const snapBefore = await virtualUserSnapshot(bot.id);
    const foreign = await foreignBotlessSession(`r22-dispatch-private-${Math.random().toString(36).slice(2, 8)}`);
    const auditBefore = await deniedAuditCount();

    for (const sourceSessionId of [`r22-missing-${Math.random().toString(36).slice(2, 8)}`, foreign.id]) {
      const task = await createTask();
      const err = await expectPluginError(dispatchTaskToOrca(db, ownerActor(), inputFor(task.id, bot.id, sourceSessionId), { wakeFetch: wakeOk }), 404, "not_found");
      assert.equal(err.message, "指定的来源 Orca 会话不存在或无权访问");
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
      assert.equal(await commandCount(task.id), 0);
      assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, null);
    }
    assert.deepEqual(await virtualUserSnapshot(bot.id), snapBefore);
    assert.ok((await deniedAuditCount()) > auditBefore, "私有会话拒绝写 denied 审计");
  });

  it("b. 写锁前取消项目共享：新派单 404 零写入；已有 FAILED 运行的重派保持运行快照不变", async () => {
    await allowUserBManage();
    const bot = await createForeignBot();
    await grantOwnerOn(bot.id);
    const snapBefore = await virtualUserSnapshot(bot.id);
    const foreign = await foreignBotlessSession(`r22-dispatch-shared-${Math.random().toString(36).slice(2, 8)}`, ids.project);
    const auditBefore = await deniedAuditCount();

    const task = await createTask();
    await expectPluginError(
      dispatchTaskToOrca(db, ownerActor(), inputFor(task.id, bot.id, foreign.id), {
        wakeFetch: wakeOk,
        beforeCommit: async () => { await setSessionSharedProject(db, userBAdminActor(), foreign.id, null); },
      }),
      404,
      "not_found",
    );
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await commandCount(task.id), 0);
    assert.deepEqual(await virtualUserSnapshot(bot.id), snapBefore);
    assert.ok((await deniedAuditCount()) > auditBefore);

    // 变体：已存在 FAILED run 的重派在锁内被拒时，run 本身保持原快照
    await db.orcaSession.update({ where: { id: foreign.id }, data: { sharedProjectId: ids.project } });
    const existingTask = await createTask();
    const first = await dispatchTaskToOrca(db, ownerActor(), inputFor(existingTask.id, bot.id, foreign.id), { wakeFetch: wakeOk });
    await db.orcaCommand.deleteMany({ where: { taskId: existingTask.id } });
    const failed = await db.taskOrcaRun.update({ where: { id: first.runId }, data: { status: "FAILED", sourceSessionId: foreign.id } });
    const commandsBefore = await commandCount(existingTask.id);
    await expectPluginError(
      dispatchTaskToOrca(db, ownerActor(), inputFor(existingTask.id, bot.id, foreign.id), {
        wakeFetch: wakeOk,
        beforeCommit: async () => { await setSessionSharedProject(db, userBAdminActor(), foreign.id, null); },
      }),
      404,
      "not_found",
    );
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: first.runId } });
    assert.equal(after.sourceSessionId, foreign.id);
    assert.equal(after.status, failed.status);
    assert.equal(after.updatedAt.getTime(), failed.updatedAt.getTime());
    assert.equal(await commandCount(existingTask.id), commandsBefore);
  });

  it("c. 对照：仍共享到当前项目的会话可绑定并进入首轮指令 payload", async () => {
    const foreign = await foreignBotlessSession(`r22-dispatch-ok-${Math.random().toString(36).slice(2, 8)}`, ids.project);
    const task = await createTask();
    const res = await dispatchTaskToOrca(db, ownerActor(), inputFor(task.id, ids.botA, foreign.id), { wakeFetch: wakeOk });
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: res.runId } });
    assert.equal(run.sourceSessionId, foreign.id);
    const cmd = await db.orcaCommand.findFirstOrThrow({ where: { taskId: task.id, status: "QUEUED" } });
    assert.equal((JSON.parse(cmd.payloadJson) as { sourceSessionId?: string }).sourceSessionId, foreign.id);
  });
});

describe("R22-3 任务关联：隐藏会话的关联行整体省略，解除关联在写锁内复查", () => {
  it("a. 列表省略隐藏会话关联；无会话与自有节点会话关联照常可见且可解除", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const foreign = await foreignBotlessSession(`r22-link-hidden-${sfx}`);
    const own = await ownBotlessSession(`r22-link-own-${sfx}`);
    const task = await createTask();
    const hidden = await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, sessionId: foreign.id, source: "task_drawer", createdById: ids.owner } });
    const noSession = await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, source: "task_drawer", createdById: ids.owner } });
    const visible = await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, sessionId: own.id, source: "task_drawer", createdById: ids.owner } });
    const rows = await listOrcaLinksForTask(db, ownerActor(), task.id);
    const json = JSON.stringify(rows);
    assert.equal(json.includes(hidden.id), false);
    assert.equal(json.includes(foreign.id), false);
    assert.equal(rows.find((r) => r.id === noSession.id)?.canUnlink, true);
    assert.equal(rows.find((r) => r.id === visible.id)?.canUnlink, true);
  });

  it("b. 隐藏会话关联的 unlink 与随机 id 同形 404，行保留并写 denied 审计", async () => {
    const foreign = await foreignBotlessSession(`r22-unlink-hidden-${Math.random().toString(36).slice(2, 8)}`);
    const task = await createTask();
    const hidden = await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, sessionId: foreign.id, source: "task_drawer", createdById: ids.owner } });
    const auditBefore = await deniedAuditCount();
    const a = await expectPluginError(unlinkOrcaTaskLink(db, ownerActor(), hidden.id), 404, "not_found");
    const b = await expectPluginError(unlinkOrcaTaskLink(db, ownerActor(), `r22-no-such-link-${hidden.id}`), 404, "not_found");
    assert.equal(a.message, b.message);
    assert.ok(await db.orcaTaskLink.findUnique({ where: { id: hidden.id } }), "隐藏关联行仍在");
    assert.ok((await deniedAuditCount()) > auditBefore);
  });

  it("c. 写锁前取消共享：unlink 404 且行保留；对照可见关联可删除", async () => {
    await syncActorRole(db, actorOf("userB", ["admin"], "ALL"));
    const foreign = await foreignBotlessSession(`r22-unlink-shared-${Math.random().toString(36).slice(2, 8)}`, ids.project);
    const task = await createTask();
    const shared = await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, sessionId: foreign.id, source: "task_drawer", createdById: ids.owner } });
    const auditBefore = await deniedAuditCount();
    await expectPluginError(
      unlinkOrcaTaskLink(db, ownerActor(), shared.id, {
        beforeCommit: async () => { await setSessionSharedProject(db, actorOf("userB", ["admin"], "ALL"), foreign.id, null); },
      }),
      404,
      "not_found",
    );
    assert.ok(await db.orcaTaskLink.findUnique({ where: { id: shared.id } }));
    assert.ok((await deniedAuditCount()) > auditBefore);

    const own = await ownBotlessSession(`r22-unlink-own-${Math.random().toString(36).slice(2, 8)}`);
    const visible = await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, sessionId: own.id, source: "task_drawer", createdById: ids.owner } });
    await unlinkOrcaTaskLink(db, ownerActor(), visible.id);
    assert.equal(await db.orcaTaskLink.findUnique({ where: { id: visible.id } }), null);
  });
});

describe("R22-4 写锁内复查仓库绑定与目标检出", () => {
  const dispatchInput = (taskId: string, botId: string, targetRepoId?: string) => ({
    taskId,
    workMode: "WORKER_DIRECT" as const,
    assignedBotId: botId,
    executionMode: "PLAN_FIRST" as const,
    ...(targetRepoId ? { targetRepoId } : {}),
    startNow: true,
  });
  const restoreMainBinding = () => db.projectOrcaBinding.upsert({
    where: { projectId_repoId: { projectId: ids.project, repoId: ids.repoA } },
    create: {
      projectId: ids.project,
      repoId: ids.repoA,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: ids.logicalA,
      defaultHostSetupId: ids.setupA,
      hostPolicy: "PINNED",
      defaultWorkMode: "BOT_LED",
      leadBotId: ids.botA,
      createdById: ids.owner,
    },
    update: { isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalA, defaultHostSetupId: ids.setupA, hostPolicy: "PINNED", defaultWorkMode: "BOT_LED", leadBotId: ids.botA },
  });

  it("a. 唯一绑定在写锁前解除：403 project_not_bound，运行 / 指令 / 虚拟用户 / 负责人零写入", async () => {
    const bot = await createForeignBot();
    await grantOwnerOn(bot.id);
    const snapBefore = await virtualUserSnapshot(bot.id);
    const task = await createTask();
    const auditBefore = await deniedAuditCount();
    try {
      await expectPluginError(
        dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, bot.id), {
          wakeFetch: wakeOk,
          beforeCommit: async () => { await unbindRepoFromProject(db, ownerActor(), ids.project, ids.repoA); },
        }),
        403,
        "project_not_bound",
      );
    } finally {
      await restoreMainBinding();
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await commandCount(task.id), 0);
    assert.deepEqual(await virtualUserSnapshot(bot.id), snapBefore);
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, null);
    assert.ok((await deniedAuditCount()) > auditBefore);
  });

  it("b. 多绑定下目标仓库在写锁前解绑：403 repo_not_bound，零写入", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const repo2 = await db.orcaRepo.create({ data: { repoKey: `r22-repo2-${sfx}`, hostId: ids.hostA, orcaRepoId: `r22-orepo2-${sfx}`, displayName: "R22 Repo2", kind: "git" } });
    await db.projectOrcaBinding.create({ data: { projectId: ids.project, repoId: repo2.id, isPrimary: false, targetBranch: "main", orcaProjectRefId: ids.logicalA, defaultHostSetupId: ids.setupA, hostPolicy: "PINNED", createdById: ids.owner } });
    const task = await createTask();
    await expectPluginError(
      dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, ids.botA, repo2.id), {
        wakeFetch: wakeOk,
        beforeCommit: async () => { await unbindRepoFromProject(db, ownerActor(), ids.project, repo2.id); },
      }),
      403,
      "repo_not_bound",
    );
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await commandCount(task.id), 0);
  });

  it("c. 目标检出在写锁前失效：409 pinned_setup_not_ready（PINNED 绑定的精确错误码），零写入并写 denied 审计", async () => {
    const task = await createTask();
    const auditBefore = await deniedAuditCount();
    try {
      await expectPluginError(
        dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, ids.botA), {
          wakeFetch: wakeOk,
          beforeCommit: async () => { await db.orcaHostSetup.update({ where: { id: ids.setupA }, data: { removedAt: new Date() } }); },
        }),
        409,
        "pinned_setup_not_ready",
      );
    } finally {
      await db.orcaHostSetup.update({ where: { id: ids.setupA }, data: { removedAt: null } });
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await commandCount(task.id), 0);
    assert.ok((await deniedAuditCount()) > auditBefore);
  });

  it("d. 已有 FAILED run 的重派在写锁内因解绑被拒：run 快照不变、无新指令", async () => {
    const task = await createTask();
    const first = await dispatchTaskToOrca(db, ownerActor(), { ...dispatchInput(task.id, ids.botA), startNow: false }, { wakeFetch: wakeOk });
    const failed = await db.taskOrcaRun.update({ where: { id: first.runId }, data: { status: "FAILED" } });
    const commandsBefore = await commandCount(task.id);
    try {
      await expectPluginError(
        dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, ids.botA), {
          wakeFetch: wakeOk,
          beforeCommit: async () => { await unbindRepoFromProject(db, ownerActor(), ids.project, ids.repoA); },
        }),
        403,
        "project_not_bound",
      );
    } finally {
      await restoreMainBinding();
    }
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: first.runId } });
    assert.equal(after.status, failed.status);
    assert.equal(after.targetRepoId, failed.targetRepoId);
    assert.equal(after.updatedAt.getTime(), failed.updatedAt.getTime());
    assert.equal(after.checkpointJson, failed.checkpointJson);
    assert.equal(await commandCount(task.id), commandsBefore);
  });

  it("e. 对照：无并发变更时派单成功", async () => {
    const task = await createTask();
    const res = await dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, ids.botA), { wakeFetch: wakeOk });
    assert.equal(res.status, "QUEUED");
    assert.equal(await commandCount(task.id, "task.plan_requested"), 1);
  });
});

describe("R22-5 cancel 绑定目标轮次并复用同轮停止指令", () => {
  const directInput = (taskId: string, startNow = true) => ({ taskId, workMode: "WORKER_DIRECT" as const, assignedBotId: ids.botA, executionMode: "DIRECT_DEVELOP" as const, startNow });

  it("a. beforeCommit 已重派新轮：旧 cancel 409 run_changed，新轮 run 与指令零改动", async () => {
    const { task, run } = await workerDirectRun("FAILED", { remoteWorktreeRef: `r22-cancel-race-${Math.random().toString(36).slice(2, 8)}` });
    const oldToken = roundTokenOf(run);
    await expectPluginError(
      cancelOrcaRun(db, ownerActor(), task.id, {
        wakeFetch: wakeOk,
        beforeCommit: async () => { await dispatchTaskToOrca(db, ownerActor(), directInput(task.id, true), { wakeFetch: wakeOk }); },
      }),
      409,
      "run_changed",
    );
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    const newToken = roundTokenOf(after);
    assert.notEqual(newToken, oldToken);
    assert.equal(after.status, "QUEUED");
    const stops = await db.orcaCommand.findMany({ where: { taskId: task.id, commandType: "task.cancel_requested" } });
    assert.equal(stops.some((c) => (JSON.parse(c.payloadJson) as { roundToken?: string }).roundToken === newToken), false);
    assert.equal(await db.taskOrcaEvent.count({ where: { runId: run.id, kind: "canceled" } }), 0);
    const develop = await db.orcaCommand.findFirstOrThrow({ where: { taskId: task.id, commandType: "task.direct_develop" }, orderBy: { createdAt: "desc" } });
    assert.equal(develop.status, "QUEUED");
  });

  it("b. 重复 cancel 复用已认领 / 排队中的同轮停止指令，不产生第二条", async () => {
    const first = await startedRun("DEVELOPING", { remoteDispatchId: `r22-cancel-claimed-${Math.random().toString(36).slice(2, 8)}` });
    await cancelOrcaRun(db, ownerActor(), first.task.id, { wakeFetch: wakeOk });
    const stop = await db.orcaCommand.findFirstOrThrow({ where: { taskId: first.task.id, commandType: "task.cancel_requested" } });
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 100 });
    assert.equal(await commandStatus(stop.id), "CLAIMED");
    await cancelOrcaRun(db, ownerActor(), first.task.id, { wakeFetch: wakeOk });
    assert.equal(await commandStatus(stop.id), "CLAIMED");
    assert.equal(await commandCount(first.task.id, "task.cancel_requested"), 1);
    const done = await completeBridgeCommand(db, { id: ids.nodeA }, stop.id, { stopped: true }, { wakeFetch: wakeOk });
    assert.equal(done.status, "SUCCEEDED");

    const second = await startedRun("DEVELOPING", { remoteDispatchId: `r22-cancel-queued-${Math.random().toString(36).slice(2, 8)}` });
    await cancelOrcaRun(db, ownerActor(), second.task.id, { wakeFetch: wakeOk });
    const queuedStop = await db.orcaCommand.findFirstOrThrow({ where: { taskId: second.task.id, commandType: "task.cancel_requested" } });
    assert.equal(await commandStatus(queuedStop.id), "QUEUED");
    await cancelOrcaRun(db, ownerActor(), second.task.id, { wakeFetch: wakeOk });
    assert.equal(await commandCount(second.task.id, "task.cancel_requested"), 1);
    assert.equal(await commandStatus(queuedStop.id), "QUEUED");
  });

  it("c. 只取消当前轮普通指令：旧轮 CLAIMED 停止指令保持不动", async () => {
    const { task, run } = await startedRun("DEVELOPING", { remoteDispatchId: `r22-cancel-filter-${Math.random().toString(36).slice(2, 8)}` });
    const token = roundTokenOf(run);
    const olderStop = await insertCommand({ taskId: task.id, commandType: "task.cancel_requested", status: "CLAIMED", payload: { roundToken: `r22-old-${token}`, runId: run.id, taskId: task.id } });
    const develop = await insertCommand({ taskId: task.id, commandType: "task.direct_develop", status: "RUNNING", payload: { roundToken: token, runId: run.id, taskId: task.id } });
    await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    assert.equal(await commandStatus(develop.id), "CANCELED");
    assert.equal(await commandStatus(olderStop.id), "CLAIMED");
  });

  it("d. 同轮状态从 DEVELOPING 推进到 PR_READY：cancel 仍获胜", async () => {
    const { task, run } = await startedRun("DEVELOPING");
    const checkpoint = run.checkpointJson;
    await cancelOrcaRun(db, ownerActor(), task.id, {
      wakeFetch: wakeOk,
      beforeCommit: async () => { await db.taskOrcaRun.update({ where: { id: run.id }, data: { status: "PR_READY", checkpointJson: checkpoint } }); },
    });
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "CANCELED");
  });
});

describe("R22-6 cleanup 幂等复用并保护已清理运行", () => {
  const failedRunWithWorktree = () => workerDirectRun("FAILED", { workBranch: "feat/r22-cleanup", remoteWorktreeRef: `r22-wt-${Math.random().toString(36).slice(2, 8)}`, lastError: "push 失败" });
  const failedStepOf = (run: { checkpointJson: string | null }) => (JSON.parse(run.checkpointJson ?? "{}") as { failedStep?: string }).failedStep ?? null;
  const cleanupPayload = (run: { id: string; taskId: string; remoteWorktreeRef: string | null; checkpointJson: string | null }) => ({
    roundToken: roundTokenOf(run),
    runId: run.id,
    taskId: run.taskId,
    remoteWorktreeRef: run.remoteWorktreeRef,
  });

  it("a. 重复 cleanup 复用同轮同 worktree 的活跃指令：排队、认领、中止后均是同一 commandId", async () => {
    const { task } = await failedRunWithWorktree();
    const first = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    const second = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    assert.equal(second.commandId, first.commandId);
    assert.equal(await commandCount(task.id, "task.cleanup_worktree"), 1);
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 100 });
    assert.equal(await commandStatus(first.commandId), "CLAIMED");
    const third = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    assert.equal(third.commandId, first.commandId);
    await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    const fourth = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    assert.equal(fourth.commandId, first.commandId);
    assert.equal(await commandCount(task.id, "task.cleanup_worktree"), 1);
  });

  it("b. 清理完成后再次 cleanup 为 409 already_cleaned；beforeCommit 并发完成时同样 409 且不新增行", async () => {
    const firstRun = await failedRunWithWorktree();
    const first = await cleanupOrcaRunWorktree(db, ownerActor(), firstRun.task.id, { wakeFetch: wakeOk });
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 100 });
    await completeBridgeCommand(db, { id: ids.nodeA }, first.commandId, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    await expectPluginError(cleanupOrcaRunWorktree(db, ownerActor(), firstRun.task.id, { wakeFetch: wakeOk }), 409, "already_cleaned");
    assert.equal(await commandCount(firstRun.task.id, "task.cleanup_worktree"), 1);

    const race = await failedRunWithWorktree();
    const queued = await cleanupOrcaRunWorktree(db, ownerActor(), race.task.id, { wakeFetch: wakeOk });
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 100 });
    await expectPluginError(
      cleanupOrcaRunWorktree(db, ownerActor(), race.task.id, {
        wakeFetch: wakeOk,
        beforeCommit: async () => { await completeBridgeCommand(db, { id: ids.nodeA }, queued.commandId, { worktreeCleaned: true }, { wakeFetch: wakeOk }); },
      }),
      409,
      "run_changed",
    );
    assert.equal(await commandCount(race.task.id, "task.cleanup_worktree"), 1);
  });

  it("c. legacy 同轮重复清理回执：已清理 run 不再写 failedStep / 失败事件 / 进度 checkpoint", async () => {
    const { task, run } = await failedRunWithWorktree();
    const first = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 100 });
    const payload = cleanupPayload({ ...run, taskId: task.id });
    const duplicateTrue = await insertCommand({ taskId: task.id, commandType: "task.cleanup_worktree", status: "CLAIMED", payload });
    const duplicateFalse = await insertCommand({ taskId: task.id, commandType: "task.cleanup_worktree", status: "CLAIMED", payload });
    const duplicateFailure = await insertCommand({ taskId: task.id, commandType: "task.cleanup_worktree", status: "CLAIMED", payload });
    const duplicateProgress = await insertCommand({ taskId: task.id, commandType: "task.cleanup_worktree", status: "CLAIMED", payload });
    await completeBridgeCommand(db, { id: ids.nodeA }, first.commandId, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    const cleaned = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(cleaned.worktreeCleaned, true);
    const eventCountAfterClean = await db.taskOrcaEvent.count({ where: { runId: run.id } });

    await completeBridgeCommand(db, { id: ids.nodeA }, duplicateTrue.id, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    await completeBridgeCommand(db, { id: ids.nodeA }, duplicateFalse.id, { worktreeCleaned: false }, { wakeFetch: wakeOk });
    let after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.checkpointJson, cleaned.checkpointJson, "重复完成回执不得重写 checkpoint");
    assert.equal(after.updatedAt.getTime(), cleaned.updatedAt.getTime(), "重复完成回执不得触碰运行");
    assert.equal(await db.taskOrcaEvent.count({ where: { runId: run.id } }), eventCountAfterClean, "重复完成回执不得新增事件");

    const failed = await failBridgeCommand(db, { id: ids.nodeA }, duplicateFailure.id, { error: "重复清理失败", checkpoint: { failedStep: "cleanup" } });
    assert.equal(failed.status, "FAILED");
    after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.worktreeCleaned, true);
    assert.equal(failedStepOf(after), null);
    assert.equal(await db.taskOrcaEvent.count({ where: { runId: run.id, title: "残留 Worktree 清理失败" } }), 0);

    await reportBridgeCommandProgress(db, { id: ids.nodeA }, duplicateProgress.id, { checkpoint: { failedStep: "cleanup" }, statusText: "重复清理仍在进行" });
    after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(failedStepOf(after), null);
    assert.equal(after.checkpointJson, cleaned.checkpointJson);
  });

  it("d. 对照反向顺序：先失败写 failedStep，后成功清理一次事务内清除 failedStep 并置 worktreeCleaned", async () => {
    const { task, run } = await failedRunWithWorktree();
    const first = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 100 });
    await failBridgeCommand(db, { id: ids.nodeA }, first.commandId, { error: "第一次清理失败", checkpoint: { failedStep: "cleanup" } });
    let after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(failedStepOf(after), "cleanup");
    assert.equal(after.worktreeCleaned, false);

    const second = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    assert.notEqual(second.commandId, first.commandId);
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 100 });
    await completeBridgeCommand(db, { id: ids.nodeA }, second.commandId, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.worktreeCleaned, true);
    assert.equal(failedStepOf(after), null);
  });
});

describe("R22-7 convertSessionToTask 原子性", () => {
  const ownConvertibleSession = async () => {
    const suffixOne = Math.random().toString(36).slice(2, 8);
    return db.orcaSession.create({
      data: { sessionKey: `r22-convert-own-${suffixOne}-${suffix}`, orcaSessionId: `r22-convert-own-${suffixOne}`, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "可转换自有会话", state: "waiting" },
    });
  };
  const inputFor = (projectId: string, title: string, botId: string, targetRepoId?: string) => ({
    projectId,
    title,
    targetRepoId,
    assignedBotId: botId,
    executionMode: "PLAN_FIRST" as const,
    autoDispatch: true,
  });
  const restoreMainBinding = () => db.projectOrcaBinding.upsert({
    where: { projectId_repoId: { projectId: ids.project, repoId: ids.repoA } },
    create: { projectId: ids.project, repoId: ids.repoA, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalA, defaultHostSetupId: ids.setupA, hostPolicy: "PINNED", defaultWorkMode: "BOT_LED", leadBotId: ids.botA, createdById: ids.owner },
    update: { isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalA, defaultHostSetupId: ids.setupA, hostPolicy: "PINNED", defaultWorkMode: "BOT_LED", leadBotId: ids.botA },
  });

  it("a. dispatch repo_not_bound 时 PMS 任务、run、指令、虚拟用户全部回滚，denied 审计保留且 wake 不触发", async () => {
    const session = await ownConvertibleSession();
    const bot = await createForeignBot();
    await grantOwnerOn(bot.id);
    const snapBefore = await virtualUserSnapshot(bot.id);
    const title = `R22 转换回滚 ${Math.random().toString(36).slice(2, 8)}`;
    const auditBefore = await deniedAuditCount();
    let wakes = 0;
    const countingWake: typeof fetch = async () => { wakes += 1; return wakeOk(); };
    await expectPluginError(
      convertSessionToTask(db, ownerActor(), session.id, inputFor(ids.project, title, bot.id, "repo-not-bound"), { wakeFetch: countingWake }),
      403,
      "repo_not_bound",
    );
    assert.equal(await db.task.count({ where: { title } }), 0);
    assert.equal(await db.taskOrcaRun.count({ where: { sourceSessionId: session.id } }), 0);
    assert.equal(await db.orcaCommand.count({ where: { payloadJson: { contains: session.id } } }), 0);
    assert.deepEqual(await virtualUserSnapshot(bot.id), snapBefore);
    await flushAsyncSideEffects();
    assert.equal(wakes, 0);
    assert.ok((await deniedAuditCount()) > auditBefore, "回滚后 denied 审计仍保留");
  });

  it("b. beforeCommit 解绑仓库或撤销会话访问：均不产生 PMS 任务", async () => {
    const session = await ownConvertibleSession();
    const title = `R22 解绑回滚 ${Math.random().toString(36).slice(2, 8)}`;
    try {
      await expectPluginError(
        convertSessionToTask(db, ownerActor(), session.id, { projectId: ids.project, title, assignedBotId: ids.botA, autoDispatch: true }, {
          wakeFetch: wakeOk,
          beforeCommit: async () => { await unbindRepoFromProject(db, ownerActor(), ids.project, ids.repoA); },
        }),
        403,
        "project_not_bound",
      );
    } finally {
      await restoreMainBinding();
    }
    assert.equal(await db.task.count({ where: { title } }), 0);

    await syncActorRole(db, actorOf("userB", ["admin"], "ALL"));
    const foreign = await foreignBotlessSession(`r22-convert-shared-${Math.random().toString(36).slice(2, 8)}`, ids.project);
    const title2 = `R22 会话撤权回滚 ${Math.random().toString(36).slice(2, 8)}`;
    await expectPluginError(
      convertSessionToTask(db, ownerActor(), foreign.id, { projectId: ids.project, title: title2, assignedBotId: ids.botA, autoDispatch: true }, {
        wakeFetch: wakeOk,
        beforeCommit: async () => { await setSessionSharedProject(db, actorOf("userB", ["admin"], "ALL"), foreign.id, null); },
      }),
      404,
      "not_found",
    );
    assert.equal(await db.task.count({ where: { title: title2 } }), 0);
  });

  it("c. 对照：合法输入同一事务创建任务、run、首轮指令与虚拟用户，提交后才触发 wake", async () => {
    const session = await ownConvertibleSession();
    const bot = await createForeignBot();
    await grantOwnerOn(bot.id);
    const title = `R22 转换成功 ${Math.random().toString(36).slice(2, 8)}`;
    let wakes = 0;
    const countingWake: typeof fetch = async () => { wakes += 1; return wakeOk(); };
    const bindingKey = { projectId: ids.project, repoId: ids.repoA };
    await db.projectOrcaBinding.update({ where: { projectId_repoId: bindingKey }, data: { defaultWorkMode: "WORKER_DIRECT" } });
    let res;
    try {
      res = await convertSessionToTask(db, ownerActor(), session.id, inputFor(ids.project, title, bot.id, ids.repoA), { wakeFetch: countingWake });
    } finally {
      await db.projectOrcaBinding.update({ where: { projectId_repoId: bindingKey }, data: { defaultWorkMode: "BOT_LED" } });
    }
    assert.ok(await db.task.findUnique({ where: { id: res.taskId } }));
    assert.ok(res.runId);
    assert.ok(res.commandId);
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: res.runId! } });
    assert.equal(run.sourceSessionId, session.id);
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId! } });
    assert.equal((JSON.parse(cmd.payloadJson) as { sourceSessionId?: string }).sourceSessionId, session.id);
    assert.equal(run.assignedBotId, bot.id);
    const snap = await virtualUserSnapshot(bot.id);
    assert.equal(snap.botBinding, 1);
    assert.equal(snap.botAccount, 1);
    await flushAsyncSideEffects();
    assert.ok(wakes >= 1);
  });
});
