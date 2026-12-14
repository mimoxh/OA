// OA × Orca v5 Phase 1 QA round-20：Worker 会话存在性与 ACL 单次查询判定且空 orcaSessionId 默认隐藏；requestBotConsult 全链路进写锁事务并携带 roundToken；清理指令携带 roundToken、回执按轮次拦截；首次派单 / 重派在写锁内复查用户权限与 Bot 授权。
import "./setup-db";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import {
  cancelOrcaRun,
  cleanupOrcaRunWorktree,
  dispatchTaskToOrca,
  getTaskOrcaRun,
  requestBotConsult,
  resumeOrcaRunStep,
  retryOrcaRun,
  reviewQaNeedsReview,
} from "@/lib/orca/task-loop";
import { claimOrcaCommands } from "@/lib/orca/commands";
import { completeBridgeCommand, failBridgeCommand } from "@/lib/orca/bridge-commands";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import { loadFailClosedHiddenWorkerDispatchIds } from "@/lib/orca/v3/session-link";
import { cancelTargetsEngine } from "../../scripts/orca/oa-orca-bridge.mjs";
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
let itemNo = 1;
const wakeOk = async () => new Response(null);

function actorOf(key: string, permissions: readonly string[], scope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}
const ownerActor = () => actorOf("owner", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "ALL");
const nodeOwnerViewerActor = () => actorOf("owner", ["pms:view", "orca:view"], "SELF");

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
      name: "R20OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r20-alpha",
      orcaProjectId: "github:acme/r20-alpha",
      displayName: "r20-alpha",
      kind: "git",
      localPath: "/private/r20-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r20-alpha.git" }],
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
      orcaBotId: "bot-r20-alpha",
      name: "R20AlphaBot",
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
      orcaSessionId: "home-r20-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r20-alpha",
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
    data: { projectId: ids.project, no: taskNo++, title: `R20 任务 ${taskNo}`, reporterId, status: "TODO" },
  });
}

async function dispatchFresh(taskId: string, workMode: "BOT_LED" | "WORKER_DIRECT", assignedBotId: string, executionMode?: "PLAN_FIRST" | "DIRECT_DEVELOP", startNow = false) {
  return dispatchTaskToOrca(db, ownerActor(), { taskId, workMode, assignedBotId, ...(executionMode ? { executionMode } : {}), startNow }, { wakeFetch: wakeOk });
}

async function createBotItem(botId: string, input: { uid?: string; title?: string; description?: string | null; status?: string; createdAt?: Date } = {}) {
  const n = itemNo++;
  return db.orcaBotItem.create({
    data: {
      botId,
      uid: input.uid ?? `r20-item-${n}`,
      number: 1900 + n,
      title: input.title ?? `R20 工作项 ${n}`,
      description: input.description ?? null,
      status: input.status ?? "open",
      ...(input.createdAt ? { createdAt: input.createdAt, updatedAt: input.createdAt } : {}),
    },
  });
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

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r20-${suffix}`, name: "qa-r20", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "userB"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r20-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R20OwnerNode", tokenHash: `qa-r20-a-${suffix}`, tokenPrefix: `oa_qa_r20_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r20-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r20-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r20-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  const botB = await db.orcaBot.create({
    data: {
      botKey: `r20-beta-key-${suffix}`,
      hostId: ids.hostA,
      orcaBotId: "r20-beta-orca-id",
      name: "R20BetaBot",
      agent: "codex",
      specialty: "另一所有者",
      instanceId: botA.instanceId,
      roleTag: "coordinator",
      ownerUserId: ids.userB,
    },
  });
  ids.botB = botB.id;

  const project = await db.project.create({
    data: {
      code: `QAR20${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round20 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }] },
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
      defaultWorkMode: "BOT_LED",
      leadBotId: ids.botA,
      createdById: ids.owner,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botA, isPrimary: true, createdById: ids.owner } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botB, isPrimary: false, createdById: ids.owner } });
});

/** WORKER_DIRECT 运行：已派单（带本轮 roundToken），再把状态与产物摆到指定阶段。 */
async function workerDirectRun(status: string, extra: Record<string, unknown> = {}) {
  const task = await createTask();
  const dispatched = await dispatchFresh(task.id, "WORKER_DIRECT", ids.botA, "DIRECT_DEVELOP");
  await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data: { status, statusUpdatedAt: new Date(), ...extra } });
  const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: dispatched.runId } });
  return { task, run };
}

const prReady = () => workerDirectRun("PR_READY", { workBranch: "feat/r20", prNumber: 19, prUrl: "https://github.com/acme/r20-alpha/pull/19", prState: "OPEN" });

/** 模拟「已中止后重新派单」：上一轮 CLAIMED / RUNNING 的指令不会被重派作废，仍是活跃指令。 */
async function redispatch(taskId: string, runId: string) {
  await db.taskOrcaRun.update({ where: { id: runId }, data: { status: "CANCELED", statusUpdatedAt: new Date() } });
  await dispatchFresh(taskId, "WORKER_DIRECT", ids.botA, "DIRECT_DEVELOP");
  return db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } });
}

const commandStatus = async (id: string) => (await db.orcaCommand.findUniqueOrThrow({ where: { id } })).status;

const grantOwnerOnBotB = () => db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.owner, grantedById: ids.userB } });
const revokeOwnerOnBotB = () => db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.owner } });
const deniedAuditCount = () => db.auditLog.count({ where: { action: "denied", userId: ids.owner } });
const commandCount = (taskId: string, commandType?: string) => db.orcaCommand.count({ where: { taskId, ...(commandType ? { commandType } : {}) } });

/**
 * 模拟「私有会话恰好在第一次会话查询之后同步入库」：包住 db，在第一次命中指定 orcaSessionId 的
 * orcaSession.findMany 返回之后立刻执行 inject。旧实现的第二次（存在性）查询会看到这行并放行。
 */
function raceClient(orcaSessionId: string, inject: () => Promise<unknown>) {
  const state = { sessionQueries: 0 };
  const touches = (where: unknown) => {
    const filter = (where as { orcaSessionId?: { in?: unknown } } | undefined)?.orcaSessionId?.in;
    return Array.isArray(filter) && filter.includes(orcaSessionId);
  };
  const sessionDelegate = new Proxy(db.orcaSession, {
    get(target, prop) {
      if (prop !== "findMany") {
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      }
      return async (args: { where?: unknown }) => {
        const rows = await (target.findMany as (a: unknown) => Promise<unknown>)(args);
        if (touches(args?.where)) {
          state.sessionQueries += 1;
          if (state.sessionQueries === 1) await inject();
        }
        return rows;
      };
    },
  });
  const client = new Proxy(db, {
    get(target, prop) {
      if (prop === "orcaSession") return sessionDelegate;
      const value = Reflect.get(target, prop) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as typeof db;
  return { client, state };
}

describe("R20-1 Worker 会话存在性与 ACL 由单次查询判定；空 orcaSessionId 默认隐藏", () => {
  async function workerOnItem(orcaSessionId: string | null) {
    const sfx = Math.random().toString(36).slice(2, 8);
    const secretTitle = `R20 Worker 私有标题 ${sfx}`;
    const dispatchId = `r20-dispatch-${sfx}`;
    const item = await createBotItem(ids.botA, { uid: `r20-links-item-${sfx}`, title: "R20 含 Worker 的事项", status: "in_progress" });
    await db.orcaBotItemLink.create({ data: { itemId: item.id, kind: "dispatch", ref: dispatchId, title: secretTitle, state: "working", position: 0 } });
    const worker = await db.orcaWorker.create({
      data: { dispatchId, originInstanceId: ids.instanceA, executorInstanceId: ids.instanceA, hostSetupId: ids.setupA, title: secretTitle, agent: "codex", state: "working", orcaSessionId, startedAt: new Date() },
    });
    const task = await createTask();
    await dispatchFresh(task.id, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({ where: { taskId: task.id }, data: { status: "DEVELOPING", botItemUid: item.uid, botItemNumber: item.number } });
    const botJson = async (client: typeof db = db) => JSON.stringify(await getV3Bot(client, nodeOwnerViewerActor(), ids.botA));
    const runDto = async (client: typeof db = db) => getTaskOrcaRun(client, nodeOwnerViewerActor(), task.id);
    return { sfx, secretTitle, dispatchId, item, worker, task, botJson, runDto };
  }

  it("a. orcaSessionId 为空的 Worker 在 Bot 详情与任务页 botLed.workers 均隐藏；挂上可验证的自有会话后恢复", async () => {
    const w = await workerOnItem(null);
    const bot = await w.botJson();
    assert.equal(bot.includes(w.secretTitle), false, "Bot 详情不得输出空会话 Worker 的标题");
    assert.equal(bot.includes(w.dispatchId), false, "Bot 详情不得输出空会话 Worker 的 dispatchId");
    const run = await w.runDto();
    assert.ok(run?.botLed, "任务页仍有 botLed 区块");
    assert.deepEqual(run!.botLed!.workers, [], "任务页 botLed.workers 不得输出空会话 Worker");
    const runJson = JSON.stringify(run);
    assert.equal(runJson.includes(w.secretTitle), false);
    assert.equal(runJson.includes(w.dispatchId), false);

    const hidden = await loadFailClosedHiddenWorkerDispatchIds(db, [{ dispatchId: w.dispatchId, orcaSessionId: null }], { userId: ids.owner, sharedProjectIds: new Set([ids.project]) });
    assert.equal(hidden.has(w.dispatchId), true);

    // 对照：挂上已入库且归自己 Bot 的会话后，两处都恢复展示
    const orcaSessionId = `r20-own-session-${w.sfx}`;
    await db.orcaSession.create({
      data: { sessionKey: `r20-own-${w.sfx}`, orcaSessionId, sessionKind: "bot_chat", hostId: ids.hostA, instanceId: ids.instanceA, botId: ids.botA, title: "自有会话", state: "working" },
    });
    await db.orcaWorker.update({ where: { id: w.worker.id }, data: { orcaSessionId } });
    assert.equal((await w.botJson()).includes(w.dispatchId), true, "可验证后 Bot 详情恢复展示");
    assert.equal((await w.runDto())!.botLed!.workers.some((x) => x.dispatchId === w.dispatchId), true, "可验证后任务页恢复展示");
  });

  it("b. 私有会话在查询之后并发同步入库：单次查询判定，标题与 dispatchId 0 泄露", async () => {
    const privateSession = (orcaSessionId: string, sfx: string) => () => db.orcaSession.create({
      data: { sessionKey: `r20-race-${sfx}-${randomUUID()}`, orcaSessionId, sessionKind: "bot_chat", hostId: ids.hostA, instanceId: ids.instanceA, botId: ids.botB, title: "他人私有 Bot 会话", state: "working" },
    });

    // 1) 判定函数：只发起一次会话查询，查询后才入库的私有会话不会把 Worker 放行
    const direct = await workerOnItem(`r20-race-direct-${randomUUID()}`);
    const race = raceClient(direct.worker.orcaSessionId!, privateSession(direct.worker.orcaSessionId!, direct.sfx));
    const hidden = await loadFailClosedHiddenWorkerDispatchIds(race.client, [direct.worker], { userId: ids.owner, sharedProjectIds: new Set([ids.project]) });
    assert.equal(hidden.has(direct.dispatchId), true, "查询未命中会话 → fail-closed 隐藏");
    assert.equal(race.state.sessionQueries, 1, "Worker 会话的存在性与权限必须由同一次查询判定");
    assert.equal(await db.orcaSession.count({ where: { orcaSessionId: direct.worker.orcaSessionId! } }), 1, "私有会话确已在查询之后入库");

    // 2) Bot 详情：同一并发时序下不泄露
    const botCase = await workerOnItem(`r20-race-bot-${randomUUID()}`);
    const botRace = raceClient(botCase.worker.orcaSessionId!, privateSession(botCase.worker.orcaSessionId!, botCase.sfx));
    const botJson = await botCase.botJson(botRace.client);
    assert.ok(botRace.state.sessionQueries >= 1, "并发同步已被触发");
    assert.equal(botJson.includes(botCase.secretTitle), false, "Bot 详情不得泄露标题");
    assert.equal(botJson.includes(botCase.dispatchId), false, "Bot 详情不得泄露 dispatchId");

    // 3) 任务页 botLed.workers：同一并发时序下不泄露
    const runCase = await workerOnItem(`r20-race-run-${randomUUID()}`);
    const runRace = raceClient(runCase.worker.orcaSessionId!, privateSession(runCase.worker.orcaSessionId!, runCase.sfx));
    const run = await runCase.runDto(runRace.client);
    assert.ok(runRace.state.sessionQueries >= 1, "并发同步已被触发");
    assert.deepEqual(run!.botLed!.workers, []);
    const runJson = JSON.stringify(run);
    assert.equal(runJson.includes(runCase.secretTitle), false, "任务页不得泄露标题");
    assert.equal(runJson.includes(runCase.dispatchId), false, "任务页不得泄露 dispatchId");

    // 同步完成后（会话属于他人私有 Bot）依旧隐藏
    assert.equal((await botCase.botJson()).includes(botCase.dispatchId), false);
    assert.equal(JSON.stringify(await runCase.runDto()).includes(runCase.dispatchId), false);
  });
});

describe("R20-2 requestBotConsult 全链路在写锁事务内原子执行并携带 roundToken", () => {
  const consultEventCount = (runId: string) => db.taskOrcaEvent.count({ where: { runId, title: { startsWith: "已发起专职 Bot 专项会诊" } } });
  const reportEventCount = (runId: string) => db.taskOrcaEvent.count({ where: { runId, kind: "bot_consult" } });

  it("a. 校验后、提交前并发中止：409，0 会诊指令入队、0 会诊事件", async () => {
    const { task, run } = await prReady();
    await expectPluginError(
      requestBotConsult(db, ownerActor(), task.id, { botId: ids.botA, prompt: "请评估风险" }, {
        wakeFetch: wakeOk,
        beforeCommit: async () => {
          await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
        },
      }),
      409,
      "run_changed",
    );
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "CANCELED");
    assert.equal(await commandCount(task.id, "task.bot_consult"), 0, "0 会诊指令入队");
    assert.equal(await consultEventCount(run.id), 0);
    assert.equal((await getTaskOrcaRun(db, ownerActor(), task.id))?.canConsult, false);
  });

  it("b. 已有运行的会诊指令携带当轮 roundToken；本轮回执正常写入会诊报告", async () => {
    const { task, run } = await prReady();
    assert.equal((await getTaskOrcaRun(db, ownerActor(), task.id))?.canConsult, true);
    const res = await requestBotConsult(db, ownerActor(), task.id, { botId: ids.botA, prompt: "请评估风险" }, { wakeFetch: wakeOk });
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId } });
    assert.equal((JSON.parse(cmd.payloadJson) as { roundToken?: string }).roundToken, roundTokenOf(run));
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    assert.equal(claimed.some((c) => c.id === cmd.id), true, "本轮会诊指令可认领");
    await completeBridgeCommand(db, { id: ids.nodeA }, cmd.id, { reportMarkdown: "会诊结论" }, { wakeFetch: wakeOk });
    assert.equal(await reportEventCount(run.id), 1);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "PR_READY", "会诊不改主流程状态");
  });

  it("c. 首次会诊：同一事务内创建带 roundToken 的 DRAFT 运行并入队带同一 token 的指令", async () => {
    const task = await createTask();
    const res = await requestBotConsult(db, ownerActor(), task.id, { botId: ids.botA, prompt: "首次会诊" }, { wakeFetch: wakeOk });
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: task.id } });
    assert.equal(run.id, res.runId);
    assert.equal(run.status, "DRAFT");
    const token = roundTokenOf(run);
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId } });
    assert.equal((JSON.parse(cmd.payloadJson) as { roundToken?: string }).roundToken, token, "会诊指令必须携带初始 roundToken");
    assert.equal(await consultEventCount(run.id), 1);
  });

  it("d. 首次会诊提交前被撤销 Bot 授权：403，0 DRAFT 残留、0 指令入队，写拒绝审计", async () => {
    const task = await createTask();
    await grantOwnerOnBotB();
    const auditBefore = await deniedAuditCount();
    try {
      await expectPluginError(
        requestBotConsult(db, ownerActor(), task.id, { botId: ids.botB, prompt: "越权会诊" }, { wakeFetch: wakeOk, beforeCommit: async () => { await revokeOwnerOnBotB(); } }),
        403,
        "bot_not_mounted",
      );
    } finally {
      await revokeOwnerOnBotB();
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0, "0 DRAFT 残留");
    assert.equal(await commandCount(task.id), 0);
    assert.ok((await deniedAuditCount()) > auditBefore, "写拒绝审计");
  });

  it("e. 首次会诊入队失败（节点在提交前被停用）：0 DRAFT 残留；账号在提交前停用同样 403 且 0 写入", async () => {
    const task = await createTask();
    try {
      await expectPluginError(
        requestBotConsult(db, ownerActor(), task.id, { botId: ids.botA, prompt: "入队失败" }, {
          wakeFetch: wakeOk,
          beforeCommit: async () => { await db.orcaBridgeNode.update({ where: { id: ids.nodeA }, data: { enabled: false } }); },
        }),
        409,
        "bridge_node_unavailable",
      );
    } finally {
      await db.orcaBridgeNode.update({ where: { id: ids.nodeA }, data: { enabled: true } });
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0, "入队失败时首次创建的 DRAFT 必须回滚");
    assert.equal(await commandCount(task.id), 0);

    try {
      await expectPluginError(
        requestBotConsult(db, ownerActor(), task.id, { botId: ids.botA, prompt: "停用账号" }, {
          wakeFetch: wakeOk,
          beforeCommit: async () => { await db.user.update({ where: { id: ids.owner }, data: { active: false } }); },
        }),
        403,
        "forbidden",
      );
    } finally {
      await db.user.update({ where: { id: ids.owner }, data: { active: true } });
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await commandCount(task.id), 0);
  });

  it("f. 会诊指令的认领与完成 / 失败回执受 roundToken 与非 CANCELED 守卫保护", async () => {
    // 1) 已认领的会诊 → 任务重派新一轮 → 旧会诊完成 / 失败回执零写入
    const { task, run } = await prReady();
    const oldToken = roundTokenOf(run);
    const consultPayload = (roundToken?: string) => ({ ...(roundToken ? { roundToken } : {}), runId: run.id, taskId: task.id, consultBotId: ids.botA, botName: "R20AlphaBot", prompt: "旧轮次会诊" });
    const done = await insertCommand({ taskId: task.id, commandType: "task.bot_consult", status: "RUNNING", payload: consultPayload(oldToken) });
    const failed = await insertCommand({ taskId: task.id, commandType: "task.bot_consult", status: "RUNNING", payload: consultPayload(oldToken) });
    const noToken = await insertCommand({ taskId: task.id, commandType: "task.bot_consult", status: "RUNNING", payload: consultPayload() });
    const fresh = await redispatch(task.id, run.id);
    assert.notEqual(roundTokenOf(fresh), oldToken);
    const eventsBefore = await db.taskOrcaEvent.count({ where: { runId: run.id } });
    const commentsBefore = await db.comment.count({ where: { targetType: "task", targetId: task.id } });
    await completeBridgeCommand(db, { id: ids.nodeA }, done.id, { reportMarkdown: "旧轮次会诊报告" }, { wakeFetch: wakeOk });
    await completeBridgeCommand(db, { id: ids.nodeA }, noToken.id, { reportMarkdown: "无 token 会诊报告" }, { wakeFetch: wakeOk });
    await failBridgeCommand(db, { id: ids.nodeA }, failed.id, { error: "旧轮次会诊失败" });
    assert.equal(await db.taskOrcaEvent.count({ where: { runId: run.id } }), eventsBefore, "旧轮次会诊回执不得写事件");
    assert.equal(await db.comment.count({ where: { targetType: "task", targetId: task.id } }), commentsBefore, "旧轮次会诊报告不得写评论");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).checkpointJson, fresh.checkpointJson);

    // 2) 旧轮次 / 无 token 的排队会诊不可认领；当轮会诊可认领
    const staleQueued = await insertCommand({ taskId: task.id, commandType: "task.bot_consult", payload: consultPayload(oldToken) });
    const noTokenQueued = await insertCommand({ taskId: task.id, commandType: "task.bot_consult", payload: consultPayload() });
    const currentQueued = await insertCommand({ taskId: task.id, commandType: "task.bot_consult", payload: consultPayload(roundTokenOf(fresh)) });
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    assert.equal(claimed.some((c) => c.id === staleQueued.id || c.id === noTokenQueued.id), false);
    assert.equal(await commandStatus(staleQueued.id), "CANCELED");
    assert.equal(await commandStatus(noTokenQueued.id), "CANCELED");
    assert.equal(claimed.some((c) => c.id === currentQueued.id), true);

    // 3) 运行已中止（同 token）：排队会诊不可认领，活跃会诊的回执零写入
    const closed = await prReady();
    const sameRound = (status?: string) => insertCommand({ taskId: closed.task.id, commandType: "task.bot_consult", status, payload: { roundToken: roundTokenOf(closed.run), runId: closed.run.id, taskId: closed.task.id, consultBotId: ids.botA, botName: "R20AlphaBot" } });
    const queued = await sameRound();
    const running = await sameRound("RUNNING");
    const runningFail = await sameRound("RUNNING");
    await db.taskOrcaRun.update({ where: { id: closed.run.id }, data: { status: "CANCELED" } });
    const claimed2 = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    assert.equal(claimed2.some((c) => c.id === queued.id), false);
    assert.equal(await commandStatus(queued.id), "CANCELED");
    const closedEvents = await db.taskOrcaEvent.count({ where: { runId: closed.run.id } });
    await completeBridgeCommand(db, { id: ids.nodeA }, running.id, { reportMarkdown: "中止后的会诊报告" }, { wakeFetch: wakeOk });
    await failBridgeCommand(db, { id: ids.nodeA }, runningFail.id, { error: "中止后的会诊失败" });
    assert.equal(await db.taskOrcaEvent.count({ where: { runId: closed.run.id } }), closedEvents);
    assert.equal(await reportEventCount(closed.run.id), 0);
  });
});

describe("R20-3 清理指令携带 roundToken，成功 / 失败回执按轮次拦截", () => {
  const failedRun = () => workerDirectRun("FAILED", { workBranch: "feat/r20-cleanup", remoteWorktreeRef: "r20-worktree-ref", lastError: "push 失败" });
  const cleanupFailEvents = (runId: string) => db.taskOrcaEvent.count({ where: { runId, title: "残留 Worktree 清理失败" } });
  const failedStepOf = (run: { checkpointJson: string | null }) => (JSON.parse(run.checkpointJson ?? "{}") as { failedStep?: string }).failedStep ?? null;

  it("a. 旧轮次清理指令已被认领 → 任务重派 → 旧成功 / 失败回执到达：新轮次 worktreeCleaned 仍为 false、checkpoint 无 failedStep: cleanup", async () => {
    const { task, run } = await failedRun();
    const oldToken = roundTokenOf(run);
    const res = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId } });
    assert.equal((JSON.parse(cmd.payloadJson) as { roundToken?: string }).roundToken, oldToken, "清理指令必须携带入队时的 roundToken");
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    assert.equal(claimed.some((c) => c.id === cmd.id), true, "当轮清理指令可认领");
    const cleanupPayload = (roundToken?: string) => ({ ...(roundToken ? { roundToken } : {}), runId: run.id, taskId: task.id, remoteWorktreeRef: "r20-worktree-ref" });
    const oldFail = await insertCommand({ taskId: task.id, commandType: "task.cleanup_worktree", status: "RUNNING", payload: cleanupPayload(oldToken) });
    const noTokenDone = await insertCommand({ taskId: task.id, commandType: "task.cleanup_worktree", status: "RUNNING", payload: cleanupPayload() });
    const noTokenFail = await insertCommand({ taskId: task.id, commandType: "task.cleanup_worktree", status: "RUNNING", payload: cleanupPayload() });

    const fresh = await redispatch(task.id, run.id);
    assert.notEqual(roundTokenOf(fresh), oldToken);
    assert.equal(fresh.worktreeCleaned, false);
    assert.equal(await commandStatus(cmd.id), "CLAIMED", "已认领的旧清理指令不会被重派作废，回执仍会到达");
    const eventsBefore = await db.taskOrcaEvent.count({ where: { runId: run.id } });
    const assertUntouched = async (label: string) => {
      const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
      assert.equal(after.worktreeCleaned, false, `${label}：新轮次 worktreeCleaned 不得被写成 true`);
      assert.equal(after.checkpointJson, fresh.checkpointJson, `${label}：新轮次 checkpoint 不得被改写`);
      assert.equal(failedStepOf(after), null, `${label}：checkpoint 不得出现 failedStep: cleanup`);
      assert.equal(after.status, fresh.status);
      assert.equal(await db.taskOrcaEvent.count({ where: { runId: run.id } }), eventsBefore, `${label}：不得写事件`);
    };

    await completeBridgeCommand(db, { id: ids.nodeA }, cmd.id, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    await assertUntouched("旧轮次清理成功回执");
    await failBridgeCommand(db, { id: ids.nodeA }, oldFail.id, { error: "旧轮次清理失败", checkpoint: { failedStep: "cleanup" } });
    await assertUntouched("旧轮次清理失败回执");
    await completeBridgeCommand(db, { id: ids.nodeA }, noTokenDone.id, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    await assertUntouched("无 roundToken 清理成功回执");
    await failBridgeCommand(db, { id: ids.nodeA }, noTokenFail.id, { error: "无 token 清理失败", checkpoint: { failedStep: "cleanup" } });
    await assertUntouched("无 roundToken 清理失败回执");
    assert.equal(await cleanupFailEvents(run.id), 0);

    // 旧轮次 / 无 token 的排队清理指令不可认领
    const staleQueued = await insertCommand({ taskId: task.id, commandType: "task.cleanup_worktree", payload: cleanupPayload(oldToken) });
    const noTokenQueued = await insertCommand({ taskId: task.id, commandType: "task.cleanup_worktree", payload: cleanupPayload() });
    const claimed2 = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    assert.equal(claimed2.some((c) => c.id === staleQueued.id || c.id === noTokenQueued.id), false);
    assert.equal(await commandStatus(staleQueued.id), "CANCELED");
    assert.equal(await commandStatus(noTokenQueued.id), "CANCELED");
  });

  it("b. 对照：当轮清理（含已中止运行）可认领，成功回执落 worktreeCleaned，失败回执落 failedStep: cleanup", async () => {
    const ok = await workerDirectRun("CANCELED", { remoteWorktreeRef: "r20-worktree-ok" });
    const res = await cleanupOrcaRunWorktree(db, ownerActor(), ok.task.id, { wakeFetch: wakeOk });
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    assert.equal(claimed.some((c) => c.id === res.commandId), true, "已中止运行上的当轮清理指令可认领");
    await completeBridgeCommand(db, { id: ids.nodeA }, res.commandId, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: ok.run.id } })).worktreeCleaned, true);

    const bad = await failedRun();
    const res2 = await cleanupOrcaRunWorktree(db, ownerActor(), bad.task.id, { wakeFetch: wakeOk });
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    await failBridgeCommand(db, { id: ids.nodeA }, res2.commandId, { error: "当轮清理失败", checkpoint: { failedStep: "cleanup" } });
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: bad.run.id } });
    assert.equal(failedStepOf(after), "cleanup");
    assert.equal(roundTokenOf(after), roundTokenOf(bad.run));
    assert.equal(after.worktreeCleaned, false);
    assert.equal(after.status, "FAILED");
    assert.equal(await cleanupFailEvents(bad.run.id), 1);
  });

  it("c. 桥端：同轮次的取消不会停掉清理引擎，会诊与研发引擎照常停止", () => {
    const engine = (taskId: string, commandType: string, roundToken?: string) => ({ taskId, commandType, payload: roundToken ? { roundToken } : {} });
    assert.equal(cancelTargetsEngine(engine("t1", "task.cleanup_worktree", "R1"), "t1", "R1"), false);
    assert.equal(cancelTargetsEngine(engine("t1", "task.cleanup_worktree"), "t1", null), false);
    assert.equal(cancelTargetsEngine(engine("t1", "task.bot_consult", "R1"), "t1", "R1"), true);
    assert.equal(cancelTargetsEngine(engine("t1", "task.direct_develop", "R1"), "t1", "R1"), true);
    assert.equal(cancelTargetsEngine(engine("t1", "task.direct_develop", "R2"), "t1", "R1"), false);
  });
});

describe("R20-4 首次派单与重派在写锁事务内复查用户权限与 Bot（含 leadBot）授权", () => {
  const dispatchInput = (taskId: string, workMode: "BOT_LED" | "WORKER_DIRECT", botId: string) => ({ taskId, workMode, assignedBotId: botId, executionMode: "PLAN_FIRST" as const, startNow: true });
  const startedRun = async (botId: string, status: string, extra: Record<string, unknown> = {}) => {
    const task = await createTask();
    const res = await dispatchTaskToOrca(db, ownerActor(), { taskId: task.id, workMode: "WORKER_DIRECT", assignedBotId: botId, executionMode: "DIRECT_DEVELOP", startNow: true }, { wakeFetch: wakeOk });
    const dispatched = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: res.runId } });
    const checkpoint = { ...(JSON.parse(dispatched.checkpointJson ?? "{}") as Record<string, unknown>), ...((extra.checkpoint as Record<string, unknown> | undefined) ?? {}) };
    const data = { ...extra };
    delete data.checkpoint;
    await db.orcaCommand.updateMany({ where: { taskId: task.id, status: "QUEUED" }, data: { status: "SUCCEEDED", completedAt: new Date() } });
    const run = await db.taskOrcaRun.update({ where: { id: res.runId }, data: { status, statusUpdatedAt: new Date(), checkpointJson: JSON.stringify(checkpoint), ...data } });
    return { task, run };
  };

  it("a. 首次派单：进入写锁前 OrcaBotGrant 被撤销 → 403，0 写入 TaskOrcaRun、0 指令入队，写拒绝审计", async () => {
    const task = await createTask();
    await grantOwnerOnBotB();
    const auditBefore = await deniedAuditCount();
    try {
      await expectPluginError(
        dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, "WORKER_DIRECT", ids.botB), { wakeFetch: wakeOk, beforeCommit: async () => { await revokeOwnerOnBotB(); } }),
        403,
        "bot_not_mounted",
      );
    } finally {
      await revokeOwnerOnBotB();
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0, "0 写入 TaskOrcaRun");
    assert.equal(await commandCount(task.id), 0, "0 指令入队");
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, null, "任务负责人不得被改写");
    assert.ok((await deniedAuditCount()) > auditBefore, "写拒绝审计");
  });

  it("b. 重派：进入写锁前授权被撤销 → 403，原运行原样保留、0 新指令入队", async () => {
    const task = await createTask();
    await grantOwnerOnBotB();
    try {
      const first = await dispatchTaskToOrca(db, ownerActor(), { ...dispatchInput(task.id, "WORKER_DIRECT", ids.botB), startNow: false }, { wakeFetch: wakeOk });
      await db.taskOrcaRun.update({ where: { id: first.runId }, data: { status: "CANCELED", statusUpdatedAt: new Date() } });
      const before = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: first.runId } });
      const eventsBefore = await db.taskOrcaEvent.count({ where: { runId: first.runId } });
      await expectPluginError(
        dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, "WORKER_DIRECT", ids.botB), { wakeFetch: wakeOk, beforeCommit: async () => { await revokeOwnerOnBotB(); } }),
        403,
        "bot_not_mounted",
      );
      const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: first.runId } });
      assert.equal(after.status, "CANCELED");
      assert.equal(after.checkpointJson, before.checkpointJson, "不得开启新一轮");
      assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime(), "运行 0 写入");
      assert.equal(await db.taskOrcaEvent.count({ where: { runId: first.runId } }), eventsBefore);
      assert.equal(await commandCount(task.id), 0, "0 指令入队");
    } finally {
      await revokeOwnerOnBotB();
    }
  });

  it("c. BOT_LED：进入写锁前 lead Bot 授权被撤销 → 403，0 写入运行、0 交接指令", async () => {
    const task = await createTask();
    await grantOwnerOnBotB();
    await db.projectOrcaBinding.update({ where: { projectId_repoId: { projectId: ids.project, repoId: ids.repoA } }, data: { leadBotId: ids.botB } });
    try {
      await expectPluginError(
        dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, "BOT_LED", ids.botA), { wakeFetch: wakeOk, beforeCommit: async () => { await revokeOwnerOnBotB(); } }),
        403,
        "bot_not_mounted",
      );
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
      assert.equal(await commandCount(task.id), 0);

      // 对照：授权仍在时同一入参派单成功，交接指令发给 lead Bot
      await grantOwnerOnBotB();
      const ok = await dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, "BOT_LED", ids.botA), { wakeFetch: wakeOk });
      assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: ok.runId } })).assignedBotId, ids.botB);
      assert.equal(await commandCount(task.id, "task.bot_led_handoff"), 1);
    } finally {
      await db.projectOrcaBinding.update({ where: { projectId_repoId: { projectId: ids.project, repoId: ids.repoA } }, data: { leadBotId: ids.botA } });
      await revokeOwnerOnBotB();
    }
  });

  it("d. 进入写锁前账号停用 / 被降级（失去 orca:dispatch）→ 403，0 写入运行、0 指令入队", async () => {
    const task = await createTask();
    try {
      await expectPluginError(
        dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, "WORKER_DIRECT", ids.botA), { wakeFetch: wakeOk, beforeCommit: async () => { await db.user.update({ where: { id: ids.owner }, data: { active: false } }); } }),
        403,
        "forbidden",
      );
    } finally {
      await db.user.update({ where: { id: ids.owner }, data: { active: true } });
    }
    try {
      await expectPluginError(
        dispatchTaskToOrca(db, ownerActor(), dispatchInput(task.id, "WORKER_DIRECT", ids.botA), { wakeFetch: wakeOk, beforeCommit: async () => { await syncActorRole(db, actorOf("owner", ["pms:view", "orca:view"], "ALL")); } }),
        403,
        "forbidden",
      );
    } finally {
      await syncActorRole(db, ownerActor());
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await commandCount(task.id), 0);
  });

  it("e. QA 人工复核 / 单步恢复 / 清理的写锁事务同样复查实时权限与 Bot 授权", async () => {
    const deactivate = async () => { await db.user.update({ where: { id: ids.owner }, data: { active: false } }); };
    const reactivate = () => db.user.update({ where: { id: ids.owner }, data: { active: true } });
    // QA 人工复核：提交前停用账号
    const qa = await startedRun(ids.botA, "QA_REVIEWING", { qaVerdict: "NEEDS_REVIEW" });
    try {
      await expectPluginError(reviewQaNeedsReview(db, ownerActor(), qa.task.id, { decision: "BLOCK", note: "不通过" }, { wakeFetch: wakeOk, beforeCommit: deactivate }), 403, "forbidden");
    } finally {
      await reactivate();
    }
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: qa.run.id } })).status, "QA_REVIEWING");
    assert.equal(await commandCount(qa.task.id, "task.changes_requested"), 0);

    // 单步恢复：提交前负责 Bot 的授权被撤销
    await grantOwnerOnBotB();
    try {
      const resume = await startedRun(ids.botB, "FAILED", { workBranch: "feat/r20-resume", remoteWorktreeRef: "r20-resume-ref", checkpoint: { failedStep: "push", workBranch: "feat/r20-resume", remoteWorktreeRef: "r20-resume-ref" } });
      await expectPluginError(resumeOrcaRunStep(db, ownerActor(), resume.task.id, { wakeFetch: wakeOk, beforeCommit: async () => { await revokeOwnerOnBotB(); } }), 403, "forbidden");
      assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: resume.run.id } })).status, "FAILED");
      assert.equal(await commandCount(resume.task.id, "task.develop_approved"), 0);
    } finally {
      await revokeOwnerOnBotB();
    }

    // 清理：提交前停用账号
    const cleanup = await startedRun(ids.botA, "FAILED", { remoteWorktreeRef: "r20-cleanup-ref" });
    try {
      await expectPluginError(cleanupOrcaRunWorktree(db, ownerActor(), cleanup.task.id, { wakeFetch: wakeOk, beforeCommit: deactivate }), 403, "forbidden");
    } finally {
      await reactivate();
    }
    assert.equal(await commandCount(cleanup.task.id, "task.cleanup_worktree"), 0);
  });

  it("f. 重试（已拍板方案分支）：进入写锁前负责 Bot 授权被撤销 → 403，运行原样、0 开发指令", async () => {
    await grantOwnerOnBotB();
    try {
      const r = await startedRun(ids.botB, "FAILED", { approvedAt: new Date(), approvedById: ids.owner, currentPlanVersion: 1 });
      const before = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: r.run.id } });
      await expectPluginError(
        retryOrcaRun(db, ownerActor(), r.task.id, { wakeFetch: wakeOk, beforeCommit: async () => { await revokeOwnerOnBotB(); } }),
        403,
        "forbidden",
      );
      const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: r.run.id } });
      assert.equal(after.status, "FAILED");
      assert.equal(after.checkpointJson, before.checkpointJson);
      assert.equal(await commandCount(r.task.id, "task.develop_approved"), 0);
    } finally {
      await revokeOwnerOnBotB();
    }

    await grantOwnerOnBotB();
    try {
      const control = await startedRun(ids.botB, "FAILED", { approvedAt: new Date(), approvedById: ids.owner, currentPlanVersion: 1 });
      const res = await retryOrcaRun(db, ownerActor(), control.task.id, { wakeFetch: wakeOk });
      assert.equal(res.status, "QUEUED");
      assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: control.run.id } })).status, "QUEUED");
      assert.equal(await commandCount(control.task.id, "task.develop_approved"), 1);
    } finally {
      await revokeOwnerOnBotB();
    }
  });
});
