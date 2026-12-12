// OA × Orca v5 Phase 1 QA round-21：无 Bot 会话的 Worker 同样按主机节点所有权 / 项目共享校验；中止不作废同轮清理指令、清理回执照常结算 worktreeCleaned；派单 / 会诊写锁内复查全部入口权限，虚拟执行者只在鉴权全部通过后写入。
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { getSessionDetail } from "@/lib/orca/service";
import { submitBotItemDecision } from "@/lib/orca/session-chat";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { bindBotItemToTask } from "@/lib/orca/v3/bot-led";
import {
  approvePlanAndDevelop,
  cancelOrcaRun,
  cleanupOrcaRunWorktree,
  dispatchTaskToOrca,
  getTaskOrcaRun,
  requestBotConsult,
  requestChangesOnPr,
  requestMergePr,
  resumeOrcaRunStep,
  reviewQaNeedsReview,
  submitPlanFeedback,
} from "@/lib/orca/task-loop";
import { claimOrcaCommands } from "@/lib/orca/commands";
import { completeBridgeCommand, failBridgeCommand } from "@/lib/orca/bridge-commands";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import { ORCA_BOT_ROLE_KEY } from "@/lib/orca/virtual-user";
import { loadFailClosedHiddenWorkerDispatchIds } from "@/lib/orca/v3/session-link";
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
let botNo = 1;
let suffix = "";
const wakeOk = async () => new Response(null);

function actorOf(key: string, permissions: readonly string[], scope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}
const ownerActor = () => actorOf("owner", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "ALL");
/** 撤销 pms:view、保留全部 Orca 权限（含 orca:dispatch）之后的 owner。 */
const ownerWithoutPmsView = () => actorOf("owner", ["orca:view", "orca:admin", "orca:dispatch"], "ALL");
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
      name: "R21OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r21-alpha",
      orcaProjectId: "github:acme/r21-alpha",
      displayName: "r21-alpha",
      kind: "git",
      localPath: "/private/r21-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r21-alpha.git" }],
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
      orcaBotId: "bot-r21-alpha",
      name: "R21AlphaBot",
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
      orcaSessionId: "home-r21-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r21-alpha",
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
    data: { projectId: ids.project, no: taskNo++, title: `R21 任务 ${taskNo}`, reporterId, status: "TODO" },
  });
}

async function dispatchFresh(taskId: string, workMode: "BOT_LED" | "WORKER_DIRECT", assignedBotId: string, executionMode?: "PLAN_FIRST" | "DIRECT_DEVELOP", startNow = false) {
  return dispatchTaskToOrca(db, ownerActor(), { taskId, workMode, assignedBotId, ...(executionMode ? { executionMode } : {}), startNow }, { wakeFetch: wakeOk });
}

async function createBotItem(botId: string, input: { uid?: string; title?: string; status?: string } = {}) {
  const n = itemNo++;
  return db.orcaBotItem.create({
    data: { botId, uid: input.uid ?? `r21-item-${n}`, number: 2100 + n, title: input.title ?? `R21 工作项 ${n}`, status: input.status ?? "open" },
  });
}

/** 他人（userB）名下、已挂载到项目、尚无虚拟执行者的全新 Bot。 */
async function createForeignBot() {
  const n = botNo++;
  const bot = await db.orcaBot.create({
    data: {
      botKey: `r21-foreign-key-${suffix}-${n}`,
      hostId: ids.hostA,
      orcaBotId: `r21-foreign-orca-${n}`,
      name: `R21ForeignBot${n}`,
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

const prReady = () => workerDirectRun("PR_READY", { workBranch: "feat/r21", prNumber: 21, prUrl: "https://github.com/acme/r21-alpha/pull/21", prState: "OPEN" });
const commandStatus = async (id: string) => (await db.orcaCommand.findUniqueOrThrow({ where: { id } })).status;
const commandCount = (taskId: string, commandType?: string) => db.orcaCommand.count({ where: { taskId, ...(commandType ? { commandType } : {}) } });
const deniedAuditCount = (userKey = "owner") => db.auditLog.count({ where: { action: "denied", userId: ids[userKey] } });
const grantOwnerOn = (botId: string) => db.orcaBotGrant.create({ data: { botId, granteeUserId: ids.owner, grantedById: ids.userB } });
const revokeOwnerOn = (botId: string) => db.orcaBotGrant.deleteMany({ where: { botId, granteeUserId: ids.owner } });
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

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r21-${suffix}`, name: "qa-r21", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "userB", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r21-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());
  await syncActorRole(db, memberActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R21OwnerNode", tokenHash: `qa-r21-a-${suffix}`, tokenPrefix: `oa_qa_r21_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r21-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r21-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r21-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  // 他人（userB）接入的桥节点与主机：其上的无 Bot 会话对 owner 不可见
  const nodeB = await db.orcaBridgeNode.create({
    data: { name: "R21ForeignNode", tokenHash: `qa-r21-b-${suffix}`, tokenPrefix: `oa_qa_r21b_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.userB },
  });
  ids.nodeB = nodeB.id;
  ids.hostB = (await db.orcaHost.create({ data: { hostKey: `${nodeB.id}:local`, nodeId: nodeB.id, orcaHostId: "local", name: "R21ForeignHost" } })).id;
  ids.instanceB = (await db.orcaInstance.create({ data: { installationId: `inst-r21-b-${suffix}`, nodeId: nodeB.id, legacyHostId: ids.hostB, name: "R21ForeignInstance" } })).id;

  const project = await db.project.create({
    data: {
      code: `QAR21${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round21 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "member" }] },
    },
  });
  ids.project = project.id;
  // owner 不在其中、按其数据范围不可见的另一个项目
  ids.foreignProject = (await db.project.create({
    data: { code: `QAR21X${suffix}`.toUpperCase().slice(0, 20), name: "QA Round21 他人项目", ownerId: ids.userB, status: "ACTIVE", members: { create: [{ userId: ids.userB, role: "owner" }] } },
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

describe("R21-1 挂在他人节点未共享无 Bot 会话上的 Worker：会话详情 404，Bot 详情与任务页 botLed.workers 0 泄露", () => {
  async function workerOnItem(orcaSessionId: string) {
    const sfx = Math.random().toString(36).slice(2, 8);
    const secretTitle = `R21 Worker 私有标题 ${sfx}`;
    const dispatchId = `r21-dispatch-${sfx}`;
    const item = await createBotItem(ids.botA, { uid: `r21-links-item-${sfx}`, title: "R21 含 Worker 的事项", status: "in_progress" });
    await db.orcaBotItemLink.create({ data: { itemId: item.id, kind: "dispatch", ref: dispatchId, title: secretTitle, state: "working", position: 0 } });
    // R24 同源规则：Worker 会话只认其 origin / executor 实例所在节点的行，这里用跨机 Worker（executor 在节点 B）指向节点 B 上的会话
    const worker = await db.orcaWorker.create({
      data: { dispatchId, originInstanceId: ids.instanceA, executorInstanceId: ids.instanceB, hostSetupId: ids.setupA, title: secretTitle, agent: "codex", state: "working", orcaSessionId, startedAt: new Date() },
    });
    const task = await createTask();
    await dispatchFresh(task.id, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({ where: { taskId: task.id }, data: { status: "DEVELOPING", botItemUid: item.uid, botItemNumber: item.number } });
    const botJson = async (viewer: OrcaActor = nodeOwnerViewerActor()) => JSON.stringify(await getV3Bot(db, viewer, ids.botA));
    const runDto = async (viewer: OrcaActor = nodeOwnerViewerActor()) => getTaskOrcaRun(db, viewer, task.id);
    return { sfx, secretTitle, dispatchId, item, worker, task, botJson, runDto };
  }

  /** userB 节点主机上的无 Bot 会话（worker_dispatch），默认未共享到任何项目。 */
  const foreignBotlessSession = (orcaSessionId: string, sharedProjectId: string | null = null) => db.orcaSession.create({
    data: { sessionKey: `r21-foreign-${orcaSessionId}`, orcaSessionId, sessionKind: "worker_dispatch", hostId: ids.hostB, botId: null, title: "他人节点无 Bot 会话", state: "working", sharedProjectId },
  });

  async function assertHidden(w: Awaited<ReturnType<typeof workerOnItem>>, label: string, viewer: OrcaActor = nodeOwnerViewerActor()) {
    const bot = await w.botJson(viewer);
    assert.equal(bot.includes(w.secretTitle), false, `${label}：Bot 详情不得输出 Worker 标题`);
    assert.equal(bot.includes(w.dispatchId), false, `${label}：Bot 详情不得输出 dispatchId`);
    const run = await w.runDto(viewer);
    if (run) {
      assert.deepEqual(run.botLed?.workers ?? [], [], `${label}：任务页 botLed.workers 必须为空`);
      const runJson = JSON.stringify(run);
      assert.equal(runJson.includes(w.secretTitle), false, `${label}：任务页不得输出 Worker 标题`);
      assert.equal(runJson.includes(w.dispatchId), false, `${label}：任务页不得输出 dispatchId`);
    }
    return run;
  }

  it("a. 他人节点未共享的无 Bot 会话：会话详情 404；Bot 详情与任务页均不返回该 Worker 的标题与 dispatchId", async () => {
    const orcaSessionId = `r21-foreign-botless-${Math.random().toString(36).slice(2, 10)}`;
    const session = await foreignBotlessSession(orcaSessionId);
    const w = await workerOnItem(orcaSessionId);

    await expectPluginError(getSessionDetail(db, nodeOwnerViewerActor(), session.id), 404, "not_found");
    await expectPluginError(getSessionDetail(db, ownerActor(), session.id), 404, "not_found");

    const run = await assertHidden(w, "node owner viewer");
    assert.ok(run?.botLed, "任务页仍有 botLed 区块（事项本体属于自己的 Bot）");
    await assertHidden(w, "orca:admin 持有者", ownerActor());

    const hidden = await loadFailClosedHiddenWorkerDispatchIds(db, [w.worker], { userId: ids.owner, sharedProjectIds: new Set([ids.project]) });
    assert.equal(hidden.has(w.dispatchId), true, "判定函数：他人节点未共享无 Bot 会话 → 隐藏");
  });

  it("b. 与会话详情同一判定：共享到可见项目后恢复；共享到不可见项目、或查看者缺 pms:view 时仍隐藏", async () => {
    const orcaSessionId = `r21-foreign-shared-${Math.random().toString(36).slice(2, 10)}`;
    const session = await foreignBotlessSession(orcaSessionId, ids.foreignProject);
    const w = await workerOnItem(orcaSessionId);

    // 共享到查看者不可见的项目：会话详情 404，Worker 仍隐藏
    await expectPluginError(getSessionDetail(db, nodeOwnerViewerActor(), session.id), 404, "not_found");
    await assertHidden(w, "共享到不可见项目");

    // 共享到查看者可见（pms:view + 项目成员）的项目：会话详情可读，两处恢复展示
    await db.orcaSession.update({ where: { id: session.id }, data: { sharedProjectId: ids.project } });
    assert.equal((await getSessionDetail(db, nodeOwnerViewerActor(), session.id)).id, session.id);
    assert.equal((await w.botJson()).includes(w.dispatchId), true, "共享到可见项目后 Bot 详情恢复展示");
    assert.equal((await w.runDto())!.botLed!.workers.some((x) => x.dispatchId === w.dispatchId), true, "共享到可见项目后任务页恢复展示");

    // 同一共享会话，查看者没有 pms:view：项目共享不成立，会话详情 404、Bot 详情不输出
    const noPms = actorOf("owner", ["orca:view"], "SELF");
    await expectPluginError(getSessionDetail(db, noPms, session.id), 404, "not_found");
    await assertHidden(w, "缺 pms:view 的查看者", noPms);
  });

  it("c. 对照：自有节点上的无 Bot 会话照常展示；任一副本行落在他人节点且未共享则隐藏", async () => {
    const orcaSessionId = `r21-own-botless-${Math.random().toString(36).slice(2, 10)}`;
    await db.orcaSession.create({
      data: { sessionKey: `r21-own-${orcaSessionId}`, orcaSessionId, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "自有节点无 Bot 会话", state: "working" },
    });
    const w = await workerOnItem(orcaSessionId);
    assert.equal((await w.botJson()).includes(w.dispatchId), true, "自有节点无 Bot 会话的 Worker 在 Bot 详情展示");
    assert.equal((await w.runDto())!.botLed!.workers.some((x) => x.dispatchId === w.dispatchId), true, "自有节点无 Bot 会话的 Worker 在任务页展示");

    await foreignBotlessSession(orcaSessionId);
    await assertHidden(w, "同一 orcaSessionId 存在他人节点未共享副本");
  });

  it("d. 项目任务运行经 dev/qa/planSessionId 引用他人节点未共享无 Bot 会话的 Worker 同样隐藏", async () => {
    const sfx = Math.random().toString(36).slice(2, 10);
    const ownSessionId = `r21-run-own-${sfx}`;
    await db.orcaSession.create({
      data: { sessionKey: `r21-run-own-key-${sfx}`, orcaSessionId: ownSessionId, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "自有会话", state: "working" },
    });
    const foreign = await foreignBotlessSession(`r21-run-foreign-${sfx}`);
    const dispatchId = `r21-run-dispatch-${sfx}`;
    const { run } = await workerDirectRun("DEVELOPING", { remoteDispatchId: dispatchId });
    const viewer = { userId: ids.owner, sharedProjectIds: new Set([ids.project]) };
    // R24 同源规则：Worker 须带来源实例，才能与同节点会话行匹配
    const worker = { dispatchId, orcaSessionId: ownSessionId, originInstanceId: ids.instanceA, executorInstanceId: ids.instanceA };
    assert.equal((await loadFailClosedHiddenWorkerDispatchIds(db, [worker], viewer)).has(dispatchId), false, "对照：未引用无权会话时可见");
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { devSessionId: foreign.id } });
    assert.equal((await loadFailClosedHiddenWorkerDispatchIds(db, [worker], viewer)).has(dispatchId), true, "运行引用他人节点未共享无 Bot 会话 → 隐藏");
    await db.orcaSession.update({ where: { id: foreign.id }, data: { sharedProjectId: ids.project } });
    assert.equal((await loadFailClosedHiddenWorkerDispatchIds(db, [worker], viewer)).has(dispatchId), false, "该会话共享到可见项目后恢复");
  });
});

describe("R21-2 中止运行不作废同轮清理指令：清理回执照常结算 worktreeCleaned，运行保持 CANCELED", () => {
  const failedRun = () => workerDirectRun("FAILED", { workBranch: "feat/r21-cleanup", remoteWorktreeRef: "r21-worktree-ref", lastError: "push 失败" });
  const failedStepOf = (run: { checkpointJson: string | null }) => (JSON.parse(run.checkpointJson ?? "{}") as { failedStep?: string }).failedStep ?? null;

  it("a. 同轮已认领的清理指令：中止后上报成功回执 → 200，worktreeCleaned = true，run.status 仍为 CANCELED", async () => {
    const { task, run } = await failedRun();
    const token = roundTokenOf(run);
    const res = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    assert.equal(claimed.some((c) => c.id === res.commandId), true, "当轮清理指令已认领");
    // 对照：同轮已认领的研发指令仍随中止作废
    const develop = await insertCommand({ taskId: task.id, commandType: "task.direct_develop", status: "RUNNING", payload: { roundToken: token, runId: run.id, taskId: task.id } });

    await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    assert.equal(await commandStatus(res.commandId), "CLAIMED", "中止不得把同轮已认领的清理指令标为 CANCELED");
    assert.equal(await commandStatus(develop.id), "CANCELED", "同轮研发指令照常作废");
    const canceled = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(canceled.status, "CANCELED");
    assert.equal(canceled.worktreeCleaned, false);

    const done = await completeBridgeCommand(db, { id: ids.nodeA }, res.commandId, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    assert.equal(done.status, "SUCCEEDED", "清理成功回执正常结算（不报 409 command_already_settled）");
    assert.equal(await commandStatus(res.commandId), "SUCCEEDED");
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.worktreeCleaned, true, "worktreeCleaned 必须落为 true");
    assert.equal(after.status, "CANCELED", "清理回执不得把已中止运行改回活跃态");
    assert.equal(roundTokenOf(after), token, "轮次不变");
    await expectPluginError(completeBridgeCommand(db, { id: ids.nodeA }, develop.id, { ok: true }, { wakeFetch: wakeOk }), 409, "command_already_settled");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "CANCELED");
  });

  it("b. 同轮排队中的清理指令：中止后仍可认领并结算；清理失败回执只记 failedStep，运行保持 CANCELED", async () => {
    const queued = await failedRun();
    const res = await cleanupOrcaRunWorktree(db, ownerActor(), queued.task.id, { wakeFetch: wakeOk });
    await cancelOrcaRun(db, ownerActor(), queued.task.id, { wakeFetch: wakeOk });
    assert.equal(await commandStatus(res.commandId), "QUEUED", "中止不得作废排队中的同轮清理指令");
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    assert.equal(claimed.some((c) => c.id === res.commandId), true, "已中止运行上的同轮清理指令可认领");
    await completeBridgeCommand(db, { id: ids.nodeA }, res.commandId, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: queued.run.id } });
    assert.equal(after.worktreeCleaned, true);
    assert.equal(after.status, "CANCELED");

    const bad = await failedRun();
    const res2 = await cleanupOrcaRunWorktree(db, ownerActor(), bad.task.id, { wakeFetch: wakeOk });
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    await cancelOrcaRun(db, ownerActor(), bad.task.id, { wakeFetch: wakeOk });
    await failBridgeCommand(db, { id: ids.nodeA }, res2.commandId, { error: "中止后清理失败", checkpoint: { failedStep: "cleanup" } });
    const failed = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: bad.run.id } });
    assert.equal(failed.status, "CANCELED", "清理失败回执不得把已中止运行改成 FAILED");
    assert.equal(failed.worktreeCleaned, false);
    assert.equal(failedStepOf(failed), "cleanup");
  });

  it("c. 中止后重新派单：上一轮保留下来的清理回执不写进新一轮（roundToken 守卫）", async () => {
    const { task, run } = await failedRun();
    const oldToken = roundTokenOf(run);
    const res = await cleanupOrcaRunWorktree(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 50 });
    await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    await dispatchFresh(task.id, "WORKER_DIRECT", ids.botA, "DIRECT_DEVELOP");
    const fresh = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.notEqual(roundTokenOf(fresh), oldToken);
    assert.equal(await commandStatus(res.commandId), "CLAIMED");

    await completeBridgeCommand(db, { id: ids.nodeA }, res.commandId, { worktreeCleaned: true }, { wakeFetch: wakeOk });
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.worktreeCleaned, false, "旧轮次清理回执不得把新一轮写成已清理");
    assert.equal(after.status, fresh.status);
    assert.equal(after.checkpointJson, fresh.checkpointJson);
  });
});

describe("R21-3 写锁内复查全部入口权限；虚拟执行者只在鉴权全部通过后写入", () => {
  const planFirstInput = (taskId: string, botId = ids.botA) => ({ taskId, workMode: "WORKER_DIRECT" as const, assignedBotId: botId, executionMode: "PLAN_FIRST" as const, startNow: true });
  const revokePmsView = async () => { await syncActorRole(db, ownerWithoutPmsView()); };
  const restoreOwner = () => syncActorRole(db, ownerActor());
  const consultEventCount = (runId: string) => db.taskOrcaEvent.count({ where: { runId, title: { startsWith: "已发起专职 Bot 专项会诊" } } });
  const setPmsApp = (enabled: boolean) => db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled }, update: { enabled } });

  it("a. 写锁前撤销 pms:view（保留 orca:dispatch）：PLAN_FIRST 派单与会诊均 403，0 运行写入、0 指令入队，写拒绝审计", async () => {
    // 派单：校验通过后、进入写锁前被撤销 pms:view
    const task = await createTask();
    const auditBefore = await deniedAuditCount();
    try {
      await expectPluginError(dispatchTaskToOrca(db, ownerActor(), planFirstInput(task.id), { wakeFetch: wakeOk, beforeCommit: revokePmsView }), 403, "forbidden");
      // 仍持有过期会话权限的后续请求（数据库里已无 pms:view）同样在写锁内被拒
      await expectPluginError(dispatchTaskToOrca(db, ownerActor(), planFirstInput(task.id), { wakeFetch: wakeOk }), 403, "forbidden");
      // 会话权限已同步为无 pms:view：写锁前快速失败
      await expectPluginError(dispatchTaskToOrca(db, ownerWithoutPmsView(), planFirstInput(task.id), { wakeFetch: wakeOk }), 403, "forbidden");
    } finally {
      await restoreOwner();
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0, "派单：0 写入 TaskOrcaRun");
    assert.equal(await commandCount(task.id), 0, "派单：0 指令入队");
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, null, "任务负责人不得被改写");
    assert.ok((await deniedAuditCount()) >= auditBefore + 3, "每次拒绝都写 denied 审计");

    // 已有运行上的会诊
    const pr = await prReady();
    const before = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: pr.run.id } });
    try {
      await expectPluginError(requestBotConsult(db, ownerActor(), pr.task.id, { botId: ids.botA, prompt: "撤权后的会诊" }, { wakeFetch: wakeOk, beforeCommit: revokePmsView }), 403, "forbidden");
      await expectPluginError(requestBotConsult(db, ownerActor(), pr.task.id, { botId: ids.botA, prompt: "过期会话的会诊" }, { wakeFetch: wakeOk }), 403, "forbidden");
      await expectPluginError(requestBotConsult(db, ownerWithoutPmsView(), pr.task.id, { botId: ids.botA, prompt: "无 pms:view 的会诊" }, { wakeFetch: wakeOk }), 403, "forbidden");
    } finally {
      await restoreOwner();
    }
    assert.equal(await commandCount(pr.task.id, "task.bot_consult"), 0, "会诊：0 指令入队");
    assert.equal(await consultEventCount(pr.run.id), 0, "会诊：0 事件写入");
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: pr.run.id } });
    assert.equal(after.status, "PR_READY");
    assert.equal(after.updatedAt.getTime(), before.updatedAt.getTime(), "会诊被拒：运行 0 写入");

    // 首次会诊（尚无运行）：0 DRAFT 残留
    const first = await createTask();
    try {
      await expectPluginError(requestBotConsult(db, ownerActor(), first.id, { botId: ids.botA, prompt: "首次会诊" }, { wakeFetch: wakeOk, beforeCommit: revokePmsView }), 403, "forbidden");
    } finally {
      await restoreOwner();
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: first.id } }), 0, "首次会诊被拒：0 DRAFT 残留");
    assert.equal(await commandCount(first.id), 0);

    // 对照：权限恢复后同一入参派单 / 会诊成功，各入队一条指令
    const ok = await dispatchTaskToOrca(db, ownerActor(), planFirstInput(task.id), { wakeFetch: wakeOk });
    assert.equal(ok.status, "QUEUED");
    assert.equal(await commandCount(task.id, "task.plan_requested"), 1);
    await requestBotConsult(db, ownerActor(), pr.task.id, { botId: ids.botA, prompt: "恢复后的会诊" }, { wakeFetch: wakeOk });
    assert.equal(await commandCount(pr.task.id, "task.bot_consult"), 1);
  });

  it("b. 写锁前 PMS 应用被停用、或 Orca 权限被全部撤销：派单与会诊同样 403 且 0 入队", async () => {
    const task = await createTask();
    const pr = await prReady();
    const prBefore = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: pr.run.id } });
    try {
      await expectPluginError(dispatchTaskToOrca(db, ownerActor(), planFirstInput(task.id), { wakeFetch: wakeOk, beforeCommit: async () => { await setPmsApp(false); } }), 403, "forbidden");
    } finally {
      await setPmsApp(true);
    }
    try {
      await expectPluginError(requestBotConsult(db, ownerActor(), pr.task.id, { botId: ids.botA, prompt: "PMS 停用" }, { wakeFetch: wakeOk, beforeCommit: async () => { await setPmsApp(false); } }), 403, "forbidden");
    } finally {
      await setPmsApp(true);
    }
    const revokeOrca = async () => { await syncActorRole(db, actorOf("owner", ["pms:view"], "ALL")); };
    try {
      await expectPluginError(dispatchTaskToOrca(db, ownerActor(), planFirstInput(task.id), { wakeFetch: wakeOk, beforeCommit: revokeOrca }), 403, "forbidden");
    } finally {
      await restoreOwner();
    }
    try {
      await expectPluginError(requestBotConsult(db, ownerActor(), pr.task.id, { botId: ids.botA, prompt: "Orca 权限撤销" }, { wakeFetch: wakeOk, beforeCommit: revokeOrca }), 403, "forbidden");
    } finally {
      await restoreOwner();
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await commandCount(task.id), 0);
    assert.equal(await commandCount(pr.task.id, "task.bot_consult"), 0);
    assert.equal(await consultEventCount(pr.run.id), 0, "会诊：0 事件写入");
    const prAfter = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: pr.run.id } });
    assert.equal(prAfter.updatedAt.getTime(), prBefore.updatedAt.getTime(), "会诊被拒：运行 0 写入");
  });

  it("c. 写锁前撤销 Bot 授权：派单 403，运行、指令、OrcaBotVirtualUser 与虚拟 User 写入均为 0（仅写拒绝审计）", async () => {
    const bot = await createForeignBot();
    const task = await createTask();
    await grantOwnerOn(bot.id);
    const snapBefore = await virtualUserSnapshot(bot.id);
    assert.equal(snapBefore.botBinding, 0, "前置：该 Bot 尚无虚拟执行者");
    const auditBefore = await deniedAuditCount();
    try {
      await expectPluginError(
        dispatchTaskToOrca(db, ownerActor(), planFirstInput(task.id, bot.id), { wakeFetch: wakeOk, beforeCommit: async () => { await revokeOwnerOn(bot.id); } }),
        403,
        "bot_not_mounted",
      );
    } finally {
      await revokeOwnerOn(bot.id);
    }
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0, "0 写入 TaskOrcaRun");
    assert.equal(await commandCount(task.id), 0, "0 指令入队");
    assert.deepEqual(await virtualUserSnapshot(bot.id), snapBefore, "OrcaBotVirtualUser / 虚拟 User / Role / OrcaBot.virtualUserId 均 0 写入");
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, null, "任务负责人不得被改写");
    assert.ok((await deniedAuditCount()) > auditBefore, "写拒绝审计");
  });

  it("d. 写锁前的拒绝（非项目管理者改负责人）与写锁内的其余拒绝（撤销 pms:view / 账号停用）同样不写虚拟执行者", async () => {
    const bot = await createForeignBot();
    await db.orcaBotGrant.create({ data: { botId: bot.id, granteeUserId: ids.member, grantedById: ids.userB } });
    await grantOwnerOn(bot.id);
    const snapBefore = await virtualUserSnapshot(bot.id);
    try {
      // 项目普通成员无权安排负责人：写锁前即拒绝
      const memberTask = await createTask(ids.member);
      await expectPluginError(dispatchTaskToOrca(db, memberActor(), planFirstInput(memberTask.id, bot.id), { wakeFetch: wakeOk }), 403, "forbidden");
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: memberTask.id } }), 0);

      const task = await createTask();
      try {
        await expectPluginError(dispatchTaskToOrca(db, ownerActor(), planFirstInput(task.id, bot.id), { wakeFetch: wakeOk, beforeCommit: revokePmsView }), 403, "forbidden");
      } finally {
        await restoreOwner();
      }
      try {
        await expectPluginError(
          dispatchTaskToOrca(db, ownerActor(), planFirstInput(task.id, bot.id), { wakeFetch: wakeOk, beforeCommit: async () => { await db.user.update({ where: { id: ids.owner }, data: { active: false } }); } }),
          403,
          "forbidden",
        );
      } finally {
        await db.user.update({ where: { id: ids.owner }, data: { active: true } });
      }
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
      assert.equal(await commandCount(task.id), 0);
      assert.deepEqual(await virtualUserSnapshot(bot.id), snapBefore, "任何 403 都不得留下虚拟执行者写入");

      // 对照：鉴权全部通过时，虚拟执行者与运行、指令在同一事务内写入，任务负责人同步为该虚拟执行者
      const ok = await dispatchTaskToOrca(db, ownerActor(), planFirstInput(task.id, bot.id), { wakeFetch: wakeOk });
      const snapAfter = await virtualUserSnapshot(bot.id);
      assert.equal(snapAfter.botBinding, 1);
      assert.equal(snapAfter.botAccount, 1);
      assert.equal(snapAfter.botVirtualUserId, ok.virtualUserId);
      assert.equal((await db.orcaBotVirtualUser.findUniqueOrThrow({ where: { botId: bot.id } })).userId, ok.virtualUserId);
      assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, ok.virtualUserId);
      assert.equal(await commandCount(task.id, "task.plan_requested"), 1);
    } finally {
      await revokeOwnerOn(bot.id);
      await db.orcaBotGrant.deleteMany({ where: { botId: bot.id, granteeUserId: ids.member } });
    }
  });

  it("e. 其余写锁事务（方案反馈 / 拍板 / 合并 / 打回 / QA 复核 / 单步恢复 / 清理 / 中止 / 绑定事项 / 事项拍板）在锁内同样复查 pms:view：403、运行与指令 0 写入", async () => {
    const awaiting = () => workerDirectRun("AWAITING_APPROVAL", { currentPlanVersion: 1, planMarkdown: "方案 v1" }, "PLAN_FIRST");
    const botLedRun = async (itemStatus: string) => {
      const item = await createBotItem(ids.botA, { status: itemStatus });
      const task = await createTask();
      await dispatchFresh(task.id, "BOT_LED", ids.botA);
      const run = await db.taskOrcaRun.update({ where: { taskId: task.id }, data: { status: "DEVELOPING", statusUpdatedAt: new Date() } });
      return { task, run, item };
    };

    const feedback = await awaiting();
    const approve = await awaiting();
    const merge = await prReady();
    const changes = await prReady();
    const qa = await startedRun("QA_REVIEWING", { qaVerdict: "NEEDS_REVIEW" });
    const resume = await startedRun("FAILED", { workBranch: "feat/r21-resume", remoteWorktreeRef: "r21-resume-ref", checkpoint: { failedStep: "push", workBranch: "feat/r21-resume", remoteWorktreeRef: "r21-resume-ref" } });
    const cleanup = await workerDirectRun("FAILED", { remoteWorktreeRef: "r21-sweep-cleanup-ref" });
    const cancel = await prReady();
    const bind = await botLedRun("in_progress");
    const decide = await botLedRun("needs_you");
    await db.taskOrcaRun.update({ where: { id: decide.run.id }, data: { botItemUid: decide.item.uid, botItemNumber: decide.item.number } });
    decide.run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: decide.run.id } });

    // 持有过期会话权限（含 pms:view）的 owner；数据库里的角色已被撤销 pms:view，只有写锁内的复查能拦住
    const stale = ownerActor();
    const cases: { name: string; taskId: string; runId: string; call: () => Promise<unknown> }[] = [
      { name: "submitPlanFeedback", taskId: feedback.task.id, runId: feedback.run.id, call: () => submitPlanFeedback(db, stale, feedback.task.id, { extraFeedback: "请补充" }, { wakeFetch: wakeOk }) },
      { name: "approvePlanAndDevelop", taskId: approve.task.id, runId: approve.run.id, call: () => approvePlanAndDevelop(db, stale, approve.task.id, {}, { wakeFetch: wakeOk }) },
      { name: "requestMergePr", taskId: merge.task.id, runId: merge.run.id, call: () => requestMergePr(db, stale, merge.task.id, { strategy: "squash" }, { wakeFetch: wakeOk }) },
      { name: "requestChangesOnPr", taskId: changes.task.id, runId: changes.run.id, call: () => requestChangesOnPr(db, stale, changes.task.id, { feedback: "请修改" }, { wakeFetch: wakeOk }) },
      { name: "reviewQaNeedsReview", taskId: qa.task.id, runId: qa.run.id, call: () => reviewQaNeedsReview(db, stale, qa.task.id, { decision: "BLOCK", note: "不通过" }, { wakeFetch: wakeOk }) },
      { name: "resumeOrcaRunStep", taskId: resume.task.id, runId: resume.run.id, call: () => resumeOrcaRunStep(db, stale, resume.task.id, { wakeFetch: wakeOk }) },
      { name: "cleanupOrcaRunWorktree", taskId: cleanup.task.id, runId: cleanup.run.id, call: () => cleanupOrcaRunWorktree(db, stale, cleanup.task.id, { wakeFetch: wakeOk }) },
      { name: "cancelOrcaRun", taskId: cancel.task.id, runId: cancel.run.id, call: () => cancelOrcaRun(db, stale, cancel.task.id, { wakeFetch: wakeOk }) },
      { name: "bindBotItemToTask", taskId: bind.task.id, runId: bind.run.id, call: () => bindBotItemToTask(db, stale, bind.task.id, bind.item.uid) },
      {
        name: "submitBotItemDecision",
        taskId: decide.task.id,
        runId: decide.run.id,
        call: () => submitBotItemDecision(db, stale, { botId: ids.botA, itemUid: decide.item.uid, version: decide.item.version, picks: {}, note: "同意", via: { kind: "task", taskId: decide.task.id, runId: decide.run.id } }, { wakeFetch: wakeOk }),
      },
    ];

    const snapshot = async (c: { taskId: string; runId: string }) => {
      const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: c.runId } });
      return { status: run.status, updatedAt: run.updatedAt.getTime(), checkpointJson: run.checkpointJson, botItemUid: run.botItemUid, commands: await commandCount(c.taskId), events: await db.taskOrcaEvent.count({ where: { runId: c.runId } }) };
    };
    const before = new Map<string, Awaited<ReturnType<typeof snapshot>>>();
    for (const c of cases) before.set(c.name, await snapshot(c));

    await revokePmsView();
    try {
      for (const c of cases) {
        await expectPluginError(c.call(), 403, "forbidden").catch((err) => { throw new Error(`${c.name}: ${err instanceof Error ? err.message : String(err)}`); });
        assert.deepEqual(await snapshot(c), before.get(c.name), `${c.name}：被拒后运行 / 指令 / 事件 0 写入`);
      }
    } finally {
      await restoreOwner();
    }

    // 对照：权限恢复后同一批操作不再因入口权限被拒（抽查中止与清理入队）
    await cleanupOrcaRunWorktree(db, ownerActor(), cleanup.task.id, { wakeFetch: wakeOk });
    assert.equal(await commandCount(cleanup.task.id, "task.cleanup_worktree"), 1);
    assert.equal((await cancelOrcaRun(db, ownerActor(), cancel.task.id, { wakeFetch: wakeOk })).status, "CANCELED");
  });
});
