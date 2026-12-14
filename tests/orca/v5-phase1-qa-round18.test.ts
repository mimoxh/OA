// OA × Orca v5 Phase 1 QA round-18：中止单事务原子化与旧轮次指令防线、roundToken 严格归属（fallback / 回执 / checkpoint 覆写）、botLed.workers 私有 Bot 会话过滤。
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
import { approvePlanAndDevelop, cancelOrcaRun, dispatchTaskToOrca, getTaskOrcaRun } from "@/lib/orca/task-loop";
import { claimOrcaCommands } from "@/lib/orca/commands";
import { completeBridgeCommand, failBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { syncBotLedRuns } from "@/lib/orca/v3/bot-led";
import { botLedRoundMarker } from "@/lib/orca/v3/round";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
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
      name: "R18OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r18-alpha",
      orcaProjectId: "github:acme/r18-alpha",
      displayName: "r18-alpha",
      kind: "git",
      localPath: "/private/r18-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r18-alpha.git" }],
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
      orcaBotId: "bot-r18-alpha",
      name: "R18AlphaBot",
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
      orcaSessionId: "home-r18-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r18-alpha",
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
    data: { projectId: ids.project, no: taskNo++, title: `R18 任务 ${taskNo}`, reporterId, status: "TODO" },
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
      uid: input.uid ?? `r18-item-${n}`,
      number: 1800 + n,
      title: input.title ?? `R18 工作项 ${n}`,
      description: input.description ?? null,
      status: input.status ?? "open",
      ...(input.createdAt ? { createdAt: input.createdAt, updatedAt: input.createdAt } : {}),
    },
  });
}

async function awaitingWorkerDirectRun() {
  const task = await createTask();
  const dispatched = await dispatchFresh(task.id, "WORKER_DIRECT", ids.botA, "PLAN_FIRST");
  await db.taskOrcaRun.update({
    where: { id: dispatched.runId },
    data: {
      status: "AWAITING_APPROVAL",
      statusText: "等待拍板",
      statusUpdatedAt: new Date(),
      currentPlanVersion: 1,
      questionsJson: JSON.stringify([{ id: "q1", question: "继续吗", options: [{ label: "继续" }], multi: false }]),
    },
  });
  const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: dispatched.runId } });
  return { task, run };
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

async function redispatchedBotLedRun() {
  const task = await createTask();
  await dispatchFresh(task.id, "BOT_LED", ids.botA);
  const first = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: task.id } });
  await db.taskOrcaRun.update({ where: { id: first.id }, data: { status: "CANCELED", statusUpdatedAt: new Date() } });
  await dispatchFresh(task.id, "BOT_LED", ids.botA);
  await db.taskOrcaRun.update({ where: { id: first.id }, data: { status: "QUEUED", statusUpdatedAt: new Date(), botItemUid: null, botItemNumber: null } });
  const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: first.id } });
  return { task, run };
}

async function roundStartedAt(runId: string): Promise<Date> {
  const row = await db.taskOrcaEvent.findFirstOrThrow({
    where: { runId, kind: "status_note", payloadJson: { contains: '"roundStart":true' } },
    orderBy: { createdAt: "desc" },
  });
  return row.createdAt;
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r18-${suffix}`, name: "qa-r18", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "userB"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r18-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R18OwnerNode", tokenHash: `qa-r18-a-${suffix}`, tokenPrefix: `oa_qa_r18_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r18-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r18-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r18-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  const botB = await db.orcaBot.create({
    data: {
      botKey: `r18-beta-key-${suffix}`,
      hostId: ids.hostA,
      orcaBotId: "r18-beta-orca-id",
      name: "R18BetaBot",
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
      code: `QAR18${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round18 项目",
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

describe("R18-1 中止原子化 + 旧轮次指令防线", () => {
  it("a. 拍板 beforeCommit 内先中止：拍板 409 run_changed，run CANCELED，无活跃 develop 指令", async () => {
    const { task, run } = await awaitingWorkerDirectRun();
    await expectPluginError(
      approvePlanAndDevelop(db, ownerActor(), task.id, {}, {
        wakeFetch: wakeOk,
        beforeCommit: async () => {
          await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
        },
      }),
      409,
      "run_changed",
    );
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "CANCELED");
    const activeDevelop = await db.orcaCommand.count({
      where: { taskId: task.id, commandType: "task.develop_approved", status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } },
    });
    assert.equal(activeDevelop, 0);
  });

  it("b. 中止 beforeCommit 内先拍板：拍板先生效，随后中止获胜并作废 develop 指令", async () => {
    const { task, run } = await awaitingWorkerDirectRun();
    const res = await cancelOrcaRun(db, ownerActor(), task.id, {
      wakeFetch: wakeOk,
      beforeCommit: async () => {
        await approvePlanAndDevelop(db, ownerActor(), task.id, {}, { wakeFetch: wakeOk });
      },
    });
    assert.equal(res.status, "CANCELED");
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "CANCELED");
    const developCmd = await db.orcaCommand.findFirst({ where: { taskId: task.id, commandType: "task.develop_approved" } });
    assert.ok(developCmd, "拍板应已入队 develop 指令");
    assert.equal(developCmd.status, "CANCELED");
    const canceledEvent = await db.taskOrcaEvent.count({ where: { runId: run.id, kind: "canceled" } });
    assert.equal(canceledEvent, 1);
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    assert.equal(claimed.filter((c) => c.taskId === task.id && c.commandType === "task.develop_approved").length, 0);
  });

  it("c. 中止权限在写锁内重读：beforeCommit 停用账号 → 403、运行不变、0 指令被取消", async () => {
    const { task, run } = await awaitingWorkerDirectRun();
    await expectPluginError(
      cancelOrcaRun(db, ownerActor(), task.id, {
        wakeFetch: wakeOk,
        beforeCommit: async () => {
          await db.user.update({ where: { id: ids.owner }, data: { active: false } });
        },
      }),
      403,
      "forbidden",
    );
    await db.user.update({ where: { id: ids.owner }, data: { active: true } });
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "AWAITING_APPROVAL");
    const canceled = await db.orcaCommand.count({ where: { taskId: task.id, status: "CANCELED" } });
    assert.equal(canceled, 0);
  });

  it("d. 重派取消上一轮遗留指令；claim 拒绝旧轮次 / 已中止运行的 token 指令，放行本轮与 cancel_requested", async () => {
    const task = await createTask();
    const first = await dispatchFresh(task.id, "WORKER_DIRECT", ids.botA, "PLAN_FIRST");
    const firstRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: first.runId } });
    const oldToken = roundTokenOf(firstRun);
    await db.taskOrcaRun.update({ where: { id: firstRun.id }, data: { status: "CANCELED", statusUpdatedAt: new Date() } });

    // 重派前遗留的上一轮 QUEUED 指令：重派事务内直接作废
    const leftover = await insertCommand({ taskId: task.id, commandType: "task.direct_develop", payload: { roundToken: oldToken, runId: firstRun.id, taskId: task.id } });
    const second = await dispatchTaskToOrca(db, ownerActor(), { taskId: task.id, workMode: "WORKER_DIRECT", assignedBotId: ids.botA, executionMode: "PLAN_FIRST", startNow: true }, { wakeFetch: wakeOk });
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: leftover.id } })).status, "CANCELED");
    assert.equal(
      (await db.orcaCommand.findUniqueOrThrow({ where: { id: leftover.id } })).errorMessage,
      "任务已重新派单，上一轮遗留指令已取消",
    );
    const newRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: second.runId } });
    const newToken = roundTokenOf(newRun);
    assert.notEqual(newToken, oldToken);

    // 重派后竞态入队的旧轮次指令：claim 时就地作废且绝不下发
    const racing = await insertCommand({ taskId: task.id, commandType: "task.direct_develop", payload: { roundToken: oldToken, runId: firstRun.id, taskId: task.id } });
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    const claimedIds = claimed.map((c) => c.id);
    assert.equal(claimedIds.includes(racing.id), false, "旧轮次指令不得下发");
    const racingAfter = await db.orcaCommand.findUniqueOrThrow({ where: { id: racing.id } });
    assert.equal(racingAfter.status, "CANCELED");
    assert.equal(racingAfter.errorMessage, "研发轮次已中止或已重派，旧轮次指令已自动取消");
    const newRoundCmd = await db.orcaCommand.findFirstOrThrow({ where: { taskId: task.id, commandType: "task.plan_requested", status: { in: ["CLAIMED", "QUEUED"] } } });
    assert.equal(claimedIds.includes(newRoundCmd.id), true, "本轮指令应被正常认领");

    // 已中止运行的 token 指令在 claim 时被拒；cancel_requested 不携轮次状态仍可认领
    const task2 = await createTask();
    const d2 = await dispatchFresh(task2.id, "WORKER_DIRECT", ids.botA, "PLAN_FIRST");
    const run2 = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: d2.runId } });
    const token2 = roundTokenOf(run2);
    await db.taskOrcaRun.update({ where: { id: run2.id }, data: { status: "CANCELED", statusUpdatedAt: new Date() } });
    const staleCmd = await insertCommand({ taskId: task2.id, commandType: "task.direct_develop", payload: { roundToken: token2, runId: run2.id, taskId: task2.id } });
    const cancelCmd = await insertCommand({ taskId: task2.id, commandType: "task.cancel_requested", payload: { runId: run2.id, taskId: task2.id } });
    const claimed2 = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    const claimed2Ids = claimed2.map((c) => c.id);
    assert.equal(claimed2Ids.includes(staleCmd.id), false, "已中止运行的 token 指令不得下发");
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: staleCmd.id } })).status, "CANCELED");
    assert.equal(claimed2Ids.includes(cancelCmd.id), true, "cancel_requested 不携带轮次状态，应仍可认领");

    // 运行 checkpoint 无 roundToken（历史遗留 / token 丢失）时，携带 token 的指令仍可认领，由回执恢复 token
    const task3 = await createTask();
    const d3 = await dispatchFresh(task3.id, "WORKER_DIRECT", ids.botA, "PLAN_FIRST");
    const run3 = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: d3.runId } });
    const token3 = roundTokenOf(run3);
    await db.taskOrcaRun.update({ where: { id: run3.id }, data: { checkpointJson: JSON.stringify({ hostReason: "pin" }) } });
    const legacyCmd = await insertCommand({ taskId: task3.id, commandType: "task.direct_develop", payload: { roundToken: token3, runId: run3.id, taskId: task3.id } });
    const claimed3 = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    assert.equal(claimed3.map((c) => c.id).includes(legacyCmd.id), true, "无 roundToken 的运行不得误杀携带 token 的指令");
  });
});

describe("R18-2 BOT_LED roundToken 严格归属", () => {
  it("a. 无远端创建时间的旧事项不回链；远端创建时间严格晚于派单的无标记事项与本轮 marker 事项可链接", async () => {
    // 迟到旧事项：无 OA-ROUND 标记、orcaCreatedAt 为 null、重派后才首次入仓 → 绝不链接
    const late = await redispatchedBotLedRun();
    await createBotItem(ids.botA, {
      uid: `r18-late-old-${late.task.id.slice(-6)}`,
      title: `OA-TASK: T (${late.task.id})`,
    });
    await syncBotLedRuns(db);
    const lateAfter = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: late.run.id } });
    assert.equal(lateAfter.botItemUid, null);
    assert.equal(lateAfter.status, "QUEUED");

    // 正面对照 1：无标记但远端创建时间严格晚于本轮派单 → 链接
    const control = await redispatchedBotLedRun();
    const controlStart = await roundStartedAt(control.run.id);
    const controlItem = await createBotItem(ids.botA, {
      uid: `r18-ctrl-fallback-${control.task.id.slice(-6)}`,
      title: `OA-TASK: T (${control.task.id})`,
      createdAt: new Date(controlStart.getTime() + 5_000),
    });
    await db.orcaBotItem.update({
      where: { botId_uid: { botId: ids.botA, uid: controlItem.uid } },
      data: { orcaCreatedAt: new Date(controlStart.getTime() + 5_000) },
    });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: control.run.id } })).botItemUid, controlItem.uid);

    // 正面对照 2：携带本轮 marker 的事项 → 精确命中链接
    const exact = await redispatchedBotLedRun();
    const exactToken = roundTokenOf(exact.run);
    const exactItem = await createBotItem(ids.botA, {
      uid: `r18-exact-${exact.task.id.slice(-6)}`,
      title: `OA-TASK: T (${exact.task.id}) [${botLedRoundMarker(exactToken)}]`,
    });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: exact.run.id } })).botItemUid, exactItem.uid);
  });

  it("b. 旧轮次 handoff 回执零写入；本轮 handoff 正常交接", async () => {
    const { task, run } = await redispatchedBotLedRun();
    const token = roundTokenOf(run);
    const eventCount = () => db.taskOrcaEvent.count({ where: { runId: run.id } });

    // 无 roundToken 的旧 handoff 完成 → 零写入
    const noTokenCmd = await insertCommand({
      taskId: task.id,
      commandType: "task.bot_led_handoff",
      status: "CLAIMED",
      payload: { runId: run.id, taskId: task.id },
    });
    const beforeEvents = await eventCount();
    await completeBridgeCommand(db, { id: ids.nodeA }, noTokenCmd.id, { botItemUid: "r18staleuid1" }, { wakeFetch: wakeOk });
    let after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "QUEUED");
    assert.equal(after.botItemUid, null);
    assert.equal(await eventCount(), beforeEvents);

    // roundToken 不符的 handoff 完成 → 零写入
    const mismatchToken = randomUUID();
    const mismatchCmd = await insertCommand({
      taskId: task.id,
      commandType: "task.bot_led_handoff",
      status: "CLAIMED",
      payload: { roundToken: mismatchToken, runId: run.id, taskId: task.id },
    });
    await completeBridgeCommand(db, { id: ids.nodeA }, mismatchCmd.id, { botItemUid: "r18staleuid2" }, { wakeFetch: wakeOk });
    after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "QUEUED");
    assert.equal(after.botItemUid, null);
    assert.equal(await eventCount(), beforeEvents);

    // 旧轮次 handoff 的进度上报：run 状态与 checkpoint roundToken 均不变
    const progressCmd = await insertCommand({
      taskId: task.id,
      commandType: "task.bot_led_handoff",
      status: "CLAIMED",
      payload: { roundToken: mismatchToken, runId: run.id, taskId: task.id },
    });
    const checkpointBefore = (await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).checkpointJson;
    await reportBridgeCommandProgress(db, { id: ids.nodeA }, progressCmd.id, { statusText: "旧轮次进行中", checkpoint: { roundToken: mismatchToken } });
    after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "QUEUED");
    assert.equal(after.checkpointJson, checkpointBefore);
    assert.equal(roundTokenOf(after), token);
    assert.equal(await eventCount(), beforeEvents);

    // 旧轮次 handoff 的失败回执：run 状态不变、无事件
    await failBridgeCommand(db, { id: ids.nodeA }, progressCmd.id, { error: "旧轮次失败" });
    after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "QUEUED");
    assert.equal(roundTokenOf(after), token);
    assert.equal(await eventCount(), beforeEvents);

    // 正面对照：本轮 handoff 完成 → PLANNING 且绑定工作项
    const goodCmd = await insertCommand({
      taskId: task.id,
      commandType: "task.bot_led_handoff",
      status: "CLAIMED",
      payload: { roundToken: token, runId: run.id, taskId: task.id },
    });
    await completeBridgeCommand(db, { id: ids.nodeA }, goodCmd.id, { botItemUid: "r18gooduid1" }, { wakeFetch: wakeOk });
    after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "PLANNING");
    assert.equal(after.botItemUid, "r18gooduid1");
  });
});

describe("R18-3 botLed.workers 私有 Bot 会话过滤", () => {
  it("无授权的私有会话 Worker 整条隐藏，授权后恢复；bots-view 链接同样整条丢弃", async () => {
    const secretOrcaId = "r18-private-session-orca-id";
    const secretTitle = "R18 私有会话 Worker 标题";
    await db.orcaSession.create({
      data: {
        sessionKey: `r18-private-${Math.random().toString(36).slice(2)}`,
        orcaSessionId: secretOrcaId,
        sessionKind: "bot_chat",
        hostId: ids.hostA,
        instanceId: ids.instanceA,
        botId: ids.botB,
        title: secretTitle,
        state: "working",
      },
    });
    const mkWorker = async (n: number, orcaSessionId: string | null) => db.orcaWorker.create({
      data: {
        dispatchId: `r18-botled-worker-${n}`,
        originInstanceId: ids.instanceA,
        executorInstanceId: ids.instanceA,
        hostSetupId: ids.setupA,
        title: n === 1 ? secretTitle : `R18 公开 Worker ${n}`,
        agent: "codex",
        state: "working",
        orcaSessionId,
        startedAt: new Date(),
      },
    });
    const wPrivate = await mkWorker(1, secretOrcaId);
    // 普通 Worker 挂在已入库的无 Bot 会话上：orcaSessionId 为空的 Worker 自 R20 起默认隐藏（见 round20 R20-1）
    const publicOrcaId = "r18-public-session-orca-id";
    await db.orcaSession.create({
      data: {
        sessionKey: `r18-public-${Math.random().toString(36).slice(2)}`,
        orcaSessionId: publicOrcaId,
        sessionKind: "worker_dispatch",
        hostId: ids.hostA,
        instanceId: ids.instanceA,
        title: "R18 公开 Worker 会话",
        state: "working",
      },
    });
    const wPublic = await mkWorker(2, publicOrcaId);

    const task = await createTask();
    await dispatchFresh(task.id, "BOT_LED", ids.botA);
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: task.id } });
    const item = await createBotItem(ids.botA, { uid: `r18-workers-item-${task.id.slice(-6)}`, title: `OA-TASK: T (${task.id})`, status: "in_progress" });
    for (const [position, w] of [wPrivate, wPublic].entries()) {
      await db.orcaBotItemLink.create({
        data: { itemId: item.id, kind: "dispatch", ref: w.dispatchId, title: w.title, state: "working", position },
      });
    }
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { status: "DEVELOPING", botItemUid: item.uid, botItemNumber: item.number } });

    const dto = await getTaskOrcaRun(db, nodeOwnerViewerActor(), task.id);
    assert.ok(dto, "任务运行应对节点所有者可见");
    assert.ok(dto!.botLed?.item, "有权访问事项 Bot，事项本体应存在");
    const workerIds = (dto!.botLed?.workers ?? []).map((w) => w.dispatchId);
    assert.equal(workerIds.includes(wPrivate.dispatchId), false, "私有会话 Worker 不得出现");
    assert.equal(workerIds.includes(wPublic.dispatchId), true, "普通 Worker 应保留");
    const json = JSON.stringify(dto);
    assert.equal(json.includes(secretTitle), false, "DTO 不得泄漏私有 Worker 标题");
    assert.equal(json.includes(secretOrcaId), false, "DTO 不得泄漏私有会话标识");

    const botDto = await getV3Bot(db, nodeOwnerViewerActor(), ids.botA);
    const botJson = JSON.stringify(botDto);
    assert.equal(botJson.includes(secretTitle), false, "bots-view 不得泄漏私有 Worker 标题");
    assert.equal(botJson.includes(wPrivate.dispatchId), false, "bots-view 不得泄漏私有 Worker dispatchId");
    assert.equal(botJson.includes(wPublic.dispatchId), true, "bots-view 普通 Worker 链接应保留");

    await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.owner, grantedById: ids.userB } });
    try {
      const granted = await getTaskOrcaRun(db, nodeOwnerViewerActor(), task.id);
      const grantedIds = (granted!.botLed?.workers ?? []).map((w) => w.dispatchId);
      assert.equal(grantedIds.includes(wPrivate.dispatchId), true, "授权后 Worker 应恢复可见");
      assert.equal(JSON.stringify(granted).includes(secretTitle), true, "授权后 Worker 标题应恢复");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.owner } });
    }
  });
});
