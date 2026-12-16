// OA × Orca v5 Phase 1 QA round-19：进度 / 完成 / 失败回执在写锁事务内校验轮次与终态；task.cancel_requested 携带被取消轮次 roundToken、Bridge 只停同轮引擎；合并 / 打回等写入口原子化并携带 roundToken；bots-view 对未同步 Worker 链接 fail-closed。
import "./setup-db";
import { waitUntil } from "../wait";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import {
  cancelOrcaRun,
  dispatchTaskToOrca,
  getTaskOrcaRun,
  handleTaskCommandProgress,
  requestChangesOnPr,
  requestMergePr,
} from "@/lib/orca/task-loop";
import { claimOrcaCommands } from "@/lib/orca/commands";
import { completeBridgeCommand, failBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import { syncActorRole } from "./actor-role";
import {
  cancelTargetsEngine,
  commandRoundToken,
  drainBackgroundCommands,
  runCommandsOnce,
} from "../../scripts/orca/oa-orca-bridge.mjs";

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
      name: "R19OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r19-alpha",
      orcaProjectId: "github:acme/r19-alpha",
      displayName: "r19-alpha",
      kind: "git",
      localPath: "/private/r19-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r19-alpha.git" }],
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
      orcaBotId: "bot-r19-alpha",
      name: "R19AlphaBot",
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
      orcaSessionId: "home-r19-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r19-alpha",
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
    data: { projectId: ids.project, no: taskNo++, title: `R19 任务 ${taskNo}`, reporterId, status: "TODO" },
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
      uid: input.uid ?? `r19-item-${n}`,
      number: 1900 + n,
      title: input.title ?? `R19 工作项 ${n}`,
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
  const role = await db.role.create({ data: { key: `qa-r19-${suffix}`, name: "qa-r19", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "userB"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r19-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R19OwnerNode", tokenHash: `qa-r19-a-${suffix}`, tokenPrefix: `oa_qa_r19_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r19-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r19-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r19-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  const botB = await db.orcaBot.create({
    data: {
      botKey: `r19-beta-key-${suffix}`,
      hostId: ids.hostA,
      orcaBotId: "r19-beta-orca-id",
      name: "R19BetaBot",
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
      code: `QAR19${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round19 项目",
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

const prReady = () => workerDirectRun("PR_READY", { workBranch: "feat/r19", prNumber: 19, prUrl: "https://github.com/acme/r19-alpha/pull/19", prState: "OPEN" });

/** 模拟「已中止后重新派单」：上一轮 CLAIMED / RUNNING 的指令不会被重派作废，仍是活跃指令。 */
async function redispatch(taskId: string, runId: string) {
  await db.taskOrcaRun.update({ where: { id: runId }, data: { status: "CANCELED", statusUpdatedAt: new Date() } });
  await dispatchFresh(taskId, "WORKER_DIRECT", ids.botA, "DIRECT_DEVELOP");
  return db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId } });
}

const commandStatus = async (id: string) => (await db.orcaCommand.findUniqueOrThrow({ where: { id } })).status;
const activeCommandCount = (taskId: string, commandType: string) =>
  db.orcaCommand.count({ where: { taskId, commandType, status: { in: ["QUEUED", "CLAIMED", "RUNNING"] } } });

describe("R19-1 进度 / 完成 / 失败回执的轮次与终态校验在写锁事务内原子执行", () => {
  it("a. 进度回执校验后、写回前并发中止：409，run 保持 CANCELED，checkpoint 0 覆写", async () => {
    const { task, run } = await workerDirectRun("DEVELOPING");
    const token = roundTokenOf(run);
    const cmd = await insertCommand({ taskId: task.id, commandType: "task.direct_develop", status: "RUNNING", payload: { roundToken: token, runId: run.id, taskId: task.id } });
    await expectPluginError(
      reportBridgeCommandProgress(db, { id: ids.nodeA }, cmd.id, { phaseStatus: "DEVELOPING", statusText: "旧回执", checkpoint: { step: "develop", dispatchId: "r19-old-dispatch" } }, {
        beforeCommit: async () => {
          await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
        },
      }),
      409,
      "command_already_settled",
    );
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "CANCELED", "已中止的运行不得被旧进度回执写回 DEVELOPING");
    assert.equal(after.checkpointJson, run.checkpointJson, "checkpoint 不得被旧回执覆写");
    assert.equal(after.statusText, "研发流程已中止");
  });

  it("b. 进度回执校验后、写回前并发重派：旧轮次回执 0 覆写新轮次 checkpoint、0 改状态；失败 / 完成回执同样零写入", async () => {
    const { task, run } = await workerDirectRun("DEVELOPING");
    const oldToken = roundTokenOf(run);
    const cmd = await insertCommand({ taskId: task.id, commandType: "task.direct_develop", status: "RUNNING", payload: { roundToken: oldToken, runId: run.id, taskId: task.id } });
    let fresh = run;
    await reportBridgeCommandProgress(db, { id: ids.nodeA }, cmd.id, { phaseStatus: "DEVELOPING", statusText: "旧轮次进行中", checkpoint: { step: "develop", dispatchId: "r19-old-dispatch" }, workBranch: "feat/old-round", remoteDispatchId: "r19-old-dispatch" }, {
      beforeCommit: async () => {
        fresh = await redispatch(task.id, run.id);
      },
    });
    const newToken = roundTokenOf(fresh);
    assert.notEqual(newToken, oldToken);
    const assertUntouched = async (label: string) => {
      const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
      assert.equal(after.status, fresh.status, `${label}：新轮次状态不得被旧回执改写`);
      assert.equal(after.checkpointJson, fresh.checkpointJson, `${label}：新轮次 checkpoint 不得被旧回执覆写`);
      assert.equal(after.workBranch, null, `${label}：旧轮次分支不得写入新轮次`);
      assert.equal(after.remoteDispatchId, null, `${label}：旧轮次 dispatchId 不得写入新轮次`);
      assert.equal(after.lastError, null);
    };
    await assertUntouched("进度回执");

    // 直接调用处理函数（非 Bridge 路由）同样在事务内拒绝
    await handleTaskCommandProgress(db, { ...cmd, host: null }, { phaseStatus: "DEVELOPING", statusText: "旧轮次直调" });
    await assertUntouched("直调进度处理");

    await failBridgeCommand(db, { id: ids.nodeA }, cmd.id, { error: "旧轮次失败", checkpoint: { failedStep: "push" } });
    await assertUntouched("失败回执");

    const done = await insertCommand({ taskId: task.id, commandType: "task.direct_develop", status: "RUNNING", payload: { roundToken: oldToken, runId: run.id, taskId: task.id } });
    await completeBridgeCommand(db, { id: ids.nodeA }, done.id, { workBranch: "feat/old-round", prUrl: "https://github.com/acme/r19-alpha/pull/1", prNumber: 1 }, { wakeFetch: wakeOk });
    await assertUntouched("完成回执");
    assert.notEqual((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status, "REVIEW");
  });

  it("c. 运行已中止而本轮指令仍活跃：进度 / 失败 / 完成回执都不能复活运行", async () => {
    const { task, run } = await workerDirectRun("DEVELOPING");
    const token = roundTokenOf(run);
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { status: "CANCELED", statusText: "研发流程已中止" } });
    const canceled = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    const mk = () => insertCommand({ taskId: task.id, commandType: "task.direct_develop", status: "RUNNING", payload: { roundToken: token, runId: run.id, taskId: task.id } });
    const assertCanceled = async (label: string) => {
      const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
      assert.equal(after.status, "CANCELED", `${label}：已中止的运行不得被复活`);
      assert.equal(after.checkpointJson, canceled.checkpointJson, `${label}：checkpoint 不得被写入`);
      assert.equal(after.prUrl, null);
      assert.equal(after.lastError, null);
    };

    const c1 = await mk();
    await reportBridgeCommandProgress(db, { id: ids.nodeA }, c1.id, { phaseStatus: "DEVELOPING", checkpoint: { step: "develop" } });
    await assertCanceled("进度回执");
    await failBridgeCommand(db, { id: ids.nodeA }, c1.id, { error: "中止后失败", checkpoint: { failedStep: "pr" } });
    await assertCanceled("失败回执");
    const c2 = await mk();
    await completeBridgeCommand(db, { id: ids.nodeA }, c2.id, { workBranch: "feat/after-cancel", prUrl: "https://github.com/acme/r19-alpha/pull/2", prNumber: 2 }, { wakeFetch: wakeOk });
    await assertCanceled("完成回执");
    assert.equal(await commandStatus(c2.id), "SUCCEEDED", "指令自身照常落定，只是不写回运行");
  });

  it("d. 远端停止指令失败不把已中止的运行翻成 FAILED", async () => {
    const { task, run } = await workerDirectRun("DEVELOPING", { remoteDispatchId: "r19-cancel-fail-dispatch" });
    await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    const cancelCmd = await db.orcaCommand.findFirstOrThrow({ where: { taskId: task.id, commandType: "task.cancel_requested" } });
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    assert.equal(claimed.some((c) => c.id === cancelCmd.id), true);
    await failBridgeCommand(db, { id: ids.nodeA }, cancelCmd.id, { error: "worker-stop 超时" });
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "CANCELED");
    await expectPluginError(requestMergePr(db, ownerActor(), task.id, {}, { wakeFetch: wakeOk }), 409, "invalid_state");
  });
});

describe("R19-2 task.cancel_requested 携带被取消轮次 roundToken，Bridge 只停同轮引擎", () => {
  it("a. 服务端：中止入队的停止指令带被取消轮次 token；中止后与重派后都仍可认领", async () => {
    const { task, run } = await workerDirectRun("DEVELOPING", { remoteDispatchId: "r19-cancel-dispatch", remoteWorktreeRef: "repo-r19-alpha::wt-old" });
    const oldToken = roundTokenOf(run);
    await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    const cancelCmd = await db.orcaCommand.findFirstOrThrow({ where: { taskId: task.id, commandType: "task.cancel_requested" } });
    const payload = JSON.parse(cancelCmd.payloadJson) as { roundToken?: string; remoteDispatchId?: string };
    assert.equal(payload.roundToken, oldToken, "停止指令必须携带被取消轮次的 roundToken");
    assert.equal(payload.remoteDispatchId, "r19-cancel-dispatch");

    const fresh = await redispatch(task.id, run.id);
    assert.notEqual(roundTokenOf(fresh), oldToken);
    assert.equal(await commandStatus(cancelCmd.id), "QUEUED", "重派保留上一轮的停止指令");
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    const got = claimed.find((c) => c.id === cancelCmd.id);
    assert.ok(got, "带旧轮次 token 的停止指令仍须下发给 Bridge");
    assert.equal(got.payload.roundToken, oldToken);

    // 停止指令的完成 / 进度回执不动新一轮的运行
    await reportBridgeCommandProgress(db, { id: ids.nodeA }, cancelCmd.id, { statusText: "正在停止", checkpoint: { step: "stop" } });
    await completeBridgeCommand(db, { id: ids.nodeA }, cancelCmd.id, { canceled: true, stopped: true }, { wakeFetch: wakeOk });
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, fresh.status);
    assert.equal(after.checkpointJson, fresh.checkpointJson);
  });

  it("b. Bridge 判定：只匹配同任务同轮次；无 token 的旧版取消不匹配已带 token 的引擎", () => {
    const engine = (taskId: string, roundToken?: string) => ({ id: "x", taskId, payload: roundToken ? { roundToken } : {} });
    assert.equal(commandRoundToken(engine("t1", "R1")), "R1");
    assert.equal(commandRoundToken(engine("t1")), null);
    assert.equal(cancelTargetsEngine(engine("t1", "R1"), "t1", "R1"), true);
    assert.equal(cancelTargetsEngine(engine("t1", "R2"), "t1", "R1"), false, "新一轮引擎不受旧轮次取消影响");
    assert.equal(cancelTargetsEngine(engine("t1", "R2"), "t1", null), false, "旧版无 token 取消不得误杀已带 token 的引擎");
    assert.equal(cancelTargetsEngine(engine("t1"), "t1", null), true, "旧版取消仍能停掉同样无 token 的旧引擎");
    assert.equal(cancelTargetsEngine(engine("t1"), "t1", "R1"), false);
    assert.equal(cancelTargetsEngine(engine("t2", "R1"), "t1", "R1"), false, "其它任务不受影响");
  });

  it("c. Bridge 指令循环：R2 引擎运行期间到达 cancel(roundToken=R1)，R1 被停、R2 照常完成", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-r19-loop-"));
    try {
      const sfx = Math.random().toString(36).slice(2, 8);
      const taskId = `r19-bridge-task-${sfx}`;
      const r1 = { id: `r19-eng-r1-${sfx}`, taskId, commandType: "worker.stop", hostKind: "local", payload: { dispatchId: `r19-d1-${sfx}`, roundToken: "R1" } };
      const r2 = { id: `r19-eng-r2-${sfx}`, taskId, commandType: "worker.stop", hostKind: "local", payload: { dispatchId: `r19-d2-${sfx}`, roundToken: "R2" } };
      const cancelR1 = { id: `r19-cancel-r1-${sfx}`, taskId, commandType: "task.cancel_requested", hostKind: "local", payload: { runId: "run", taskId, roundToken: "R1" } };
      const cancelLegacy = { id: `r19-cancel-legacy-${sfx}`, taskId, commandType: "task.cancel_requested", hostKind: "local", payload: { runId: "run", taskId } };
      const batches: unknown[][] = [[r1, r2], [cancelR1], [cancelLegacy]];
      const posts: { action: string; id: string }[] = [];
      const fetchImpl = (async (url: string) => {
        const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
        if (url.endsWith("/commands/claim")) return json({ ok: true, commands: batches.shift() ?? [] });
        const m = /\/commands\/([^/]+)\/(progress|complete|fail)$/.exec(url)!;
        posts.push({ action: m[2], id: decodeURIComponent(m[1]) });
        return json({ ok: true });
      }) as unknown as typeof fetch;
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const started: string[] = [];
      const logs: string[] = [];
      const io = {
        config: { url: "http://oa.test", token: "tok", installationId: "persisted-install" },
        stdout: (line: string) => { logs.push(line); },
        stderr: () => {},
        timers: { sleep: async () => {} },
        fetchImpl,
        background: true,
        keepAliveMs: 0,
        runOrca: async (args: string[]) => {
          started.push(args[args.indexOf("--dispatch") + 1]);
          await gate;
          return { ok: true, result: {} };
        },
      };
      const configPath = path.join(dir, "bridge.json");
      const settled = async (id: string) => {
        // 这行日志在回写确认之后打印，其后到释放后台并发名额只剩微任务：再让出一轮事件循环即可进入下一轮
        await waitUntil(() => logs.some((line) => line.includes(id) && line.includes("执行完成")), `指令 ${id} 完成回写`);
        await new Promise((r) => setImmediate(r));
        return posts.find((p) => p.id === id && p.action !== "progress")?.action ?? null;
      };

      assert.equal(await runCommandsOnce({ configPath }, io), 0);
      assert.deepEqual(started.sort(), [r1.payload.dispatchId, r2.payload.dispatchId].sort(), "两轮引擎都已在本机运行");

      // 旧轮次的取消到达：只标记 R1
      await runCommandsOnce({ configPath }, io);
      assert.equal(await settled(cancelR1.id), "complete");
      // 旧版无 token 的取消到达：两台带 token 的引擎都不受影响
      await runCommandsOnce({ configPath }, io);
      assert.equal(await settled(cancelLegacy.id), "complete");

      release();
      await drainBackgroundCommands();
      assert.equal(await settled(r2.id), "complete", "新一轮（R2）引擎不受旧轮次取消影响，照常完成");
      assert.equal(posts.some((p) => p.id === r1.id && (p.action === "complete" || p.action === "fail")), false, "被取消的 R1 引擎不回写结果");

      // R1 引擎已被丢弃、R2 已落定：下一轮循环不再推进任何一条
      const before = posts.length;
      await runCommandsOnce({ configPath }, io);
      await drainBackgroundCommands();
      assert.equal(posts.length, before);
      assert.equal(started.length, 2, "被取消的 R1 不会被重新启动");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("R19-3 合并 / 打回写入口原子化并携带 roundToken", () => {
  it("a. requestMergePr 校验后、提交前并发中止：409 run_changed，0 合并指令入队，run 保持 CANCELED", async () => {
    const { task, run } = await prReady();
    await expectPluginError(
      requestMergePr(db, ownerActor(), task.id, {}, {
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
    assert.equal(after.mergeStrategy, run.mergeStrategy);
    assert.equal(await db.orcaCommand.count({ where: { taskId: task.id, commandType: "task.merge_requested" } }), 0, "0 合并指令入队");
    assert.equal(await db.taskOrcaEvent.count({ where: { runId: run.id, kind: "merge_requested" } }), 0);
  });

  it("b. requestChangesOnPr 校验后、提交前并发中止：409，0 返工指令、0 评论、任务状态不变", async () => {
    const { task, run } = await prReady();
    await db.task.update({ where: { id: task.id }, data: { status: "REVIEW" } });
    await expectPluginError(
      requestChangesOnPr(db, ownerActor(), task.id, { feedback: "请补测试" }, {
        wakeFetch: wakeOk,
        beforeCommit: async () => {
          await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
        },
      }),
      409,
      "run_changed",
    );
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "CANCELED");
    assert.equal(await db.orcaCommand.count({ where: { taskId: task.id, commandType: "task.changes_requested" } }), 0);
    assert.equal(await db.comment.count({ where: { targetType: "task", targetId: task.id } }), 0);
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status, "REVIEW");
  });

  it("c. 权限在写锁内重读：提交前停用账号 → 403，运行不变、0 合并指令", async () => {
    const { task, run } = await prReady();
    await expectPluginError(
      requestMergePr(db, ownerActor(), task.id, {}, {
        wakeFetch: wakeOk,
        beforeCommit: async () => {
          await db.user.update({ where: { id: ids.owner }, data: { active: false } });
        },
      }),
      403,
      "forbidden",
    );
    await db.user.update({ where: { id: ids.owner }, data: { active: true } });
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "PR_READY");
    assert.equal(await db.orcaCommand.count({ where: { taskId: task.id, commandType: "task.merge_requested" } }), 0);
  });

  it("d. 合并 / 返工指令携带当轮 roundToken；本轮合并完成回执正常落 MERGED / DONE", async () => {
    const changes = await prReady();
    const changesRes = await requestChangesOnPr(db, ownerActor(), changes.task.id, { feedback: "请补测试" }, { wakeFetch: wakeOk });
    const changesCmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: changesRes.commandId } });
    assert.equal((JSON.parse(changesCmd.payloadJson) as { roundToken?: string }).roundToken, roundTokenOf(changes.run));

    const { task, run } = await prReady();
    const res = await requestMergePr(db, ownerActor(), task.id, {}, { wakeFetch: wakeOk });
    assert.equal(res.status, "MERGING");
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId } });
    assert.equal((JSON.parse(cmd.payloadJson) as { roundToken?: string }).roundToken, roundTokenOf(run), "合并指令必须携带当轮 roundToken");
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    assert.equal(claimed.some((c) => c.id === cmd.id), true, "本轮合并指令可认领");
    await completeBridgeCommand(db, { id: ids.nodeA }, cmd.id, { mergeCommitSha: "abcdef1234567890", worktreeCleaned: true }, { wakeFetch: wakeOk });
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "MERGED");
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status, "DONE");
  });

  it("e. 旧轮次 / 无 roundToken 的合并指令不可认领；已中止运行上的合并指令不可认领", async () => {
    const { task, run } = await prReady();
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { status: "MERGING" } });
    const noToken = await insertCommand({ taskId: task.id, commandType: "task.merge_requested", payload: { runId: run.id, taskId: task.id } });
    const staleToken = await insertCommand({ taskId: task.id, commandType: "task.merge_requested", payload: { roundToken: randomUUID(), runId: run.id, taskId: task.id } });
    const claimed = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    assert.equal(claimed.some((c) => c.id === noToken.id || c.id === staleToken.id), false);
    assert.equal(await commandStatus(noToken.id), "CANCELED", "无 roundToken 的合并指令就地作废");
    assert.equal(await commandStatus(staleToken.id), "CANCELED", "旧轮次合并指令就地作废");

    const canceled = await prReady();
    const current = await insertCommand({ taskId: canceled.task.id, commandType: "task.merge_requested", payload: { roundToken: roundTokenOf(canceled.run), runId: canceled.run.id, taskId: canceled.task.id } });
    await db.taskOrcaRun.update({ where: { id: canceled.run.id }, data: { status: "CANCELED" } });
    const claimed2 = await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    assert.equal(claimed2.some((c) => c.id === current.id), false);
    assert.equal(await commandStatus(current.id), "CANCELED");
  });

  it("f. 旧合并完成回执绝不把已中止 / 新轮次的运行写成 MERGED，任务不置 DONE", async () => {
    // 1) 真实时序：合并已被 Bridge 认领，随后中止 → 指令被作废，完成回执 409
    const real = await prReady();
    const res = await requestMergePr(db, ownerActor(), real.task.id, {}, { wakeFetch: wakeOk });
    await claimOrcaCommands(db, { id: ids.nodeA }, { limit: 20 });
    await cancelOrcaRun(db, ownerActor(), real.task.id, { wakeFetch: wakeOk });
    await expectPluginError(
      completeBridgeCommand(db, { id: ids.nodeA }, res.commandId, { mergeCommitSha: "1111111aaaaaaa" }, { wakeFetch: wakeOk }),
      409,
      "command_already_settled",
    );
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: real.run.id } })).status, "CANCELED");
    assert.notEqual((await db.task.findUniqueOrThrow({ where: { id: real.task.id } })).status, "DONE");
    assert.equal(await activeCommandCount(real.task.id, "task.merge_requested"), 0);

    // 2) 指令仍活跃但运行已中止（同 token）→ 完成 / 失败回执零写入
    const closed = await prReady();
    const sameRound = () => insertCommand({ taskId: closed.task.id, commandType: "task.merge_requested", status: "RUNNING", payload: { roundToken: roundTokenOf(closed.run), runId: closed.run.id, taskId: closed.task.id } });
    const m1 = await sameRound();
    const m2 = await sameRound();
    await db.taskOrcaRun.update({ where: { id: closed.run.id }, data: { status: "CANCELED" } });
    await completeBridgeCommand(db, { id: ids.nodeA }, m1.id, { mergeCommitSha: "2222222bbbbbbb" }, { wakeFetch: wakeOk });
    await failBridgeCommand(db, { id: ids.nodeA }, m2.id, { error: "合并失败", checkpoint: { failedStep: "merge" } });
    const closedAfter = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: closed.run.id } });
    assert.equal(closedAfter.status, "CANCELED");
    assert.equal(closedAfter.mergeCommitSha, null);
    assert.equal(closedAfter.mergedAt, null);
    assert.equal(closedAfter.checkpointJson, closed.run.checkpointJson, "failedStep 不得写进已中止运行");
    assert.notEqual((await db.task.findUniqueOrThrow({ where: { id: closed.task.id } })).status, "DONE");

    // 3) 已重派的新轮次：旧 token 与无 token 的合并完成回执都零写入
    const next = await prReady();
    const oldToken = roundTokenOf(next.run);
    const oldTokenCmd = await insertCommand({ taskId: next.task.id, commandType: "task.merge_requested", status: "RUNNING", payload: { roundToken: oldToken, runId: next.run.id, taskId: next.task.id } });
    const noTokenCmd = await insertCommand({ taskId: next.task.id, commandType: "task.merge_requested", status: "RUNNING", payload: { runId: next.run.id, taskId: next.task.id } });
    const fresh = await redispatch(next.task.id, next.run.id);
    for (const c of [oldTokenCmd, noTokenCmd]) {
      await completeBridgeCommand(db, { id: ids.nodeA }, c.id, { mergeCommitSha: "3333333ccccccc", worktreeCleaned: true }, { wakeFetch: wakeOk });
      const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: next.run.id } });
      assert.equal(after.status, fresh.status, "新轮次不得被旧合并回执写成 MERGED");
      assert.equal(after.mergeCommitSha, null);
      assert.equal(after.checkpointJson, fresh.checkpointJson);
      assert.notEqual((await db.task.findUniqueOrThrow({ where: { id: next.task.id } })).status, "DONE");
    }
  });
});

describe("R19-4 bots-view 对未同步 / 无法验证归属的 Worker 链接 fail-closed", () => {
  it("Worker 行或其会话未入库时链接整条隐藏（标题与 dispatchId 0 泄漏）；同步入库且有权后展示", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const secretTitle = `R19 未同步 Worker 私有标题 ${sfx}`;
    const dispatchId = `r19-unsynced-dispatch-${sfx}`;
    const orcaSessionId = `r19-unsynced-session-${sfx}`;
    const prTitle = `R19 PR 链接 ${sfx}`;
    const item = await createBotItem(ids.botA, { uid: `r19-links-item-${sfx}`, title: "R19 含未同步 Worker 的事项", status: "in_progress" });
    await db.orcaBotItemLink.create({ data: { itemId: item.id, kind: "dispatch", ref: dispatchId, title: secretTitle, state: "working", position: 0 } });
    await db.orcaBotItemLink.create({ data: { itemId: item.id, kind: "pr", ref: `r19-pr-${sfx}`, title: prTitle, state: "open", position: 1 } });

    const view = async () => {
      const dto = await getV3Bot(db, nodeOwnerViewerActor(), ids.botA);
      const items = Object.values(dto.itemsByStatus).flat() as { uid: string; links: { kind: string; dispatchId: string | null }[] }[];
      return { json: JSON.stringify(dto), item: items.find((it) => it.uid === item.uid) };
    };

    // 1) Worker 行尚未同步：无法验证归属 → 隐藏
    let v = await view();
    assert.ok(v.item, "事项本体仍可见");
    assert.equal(v.json.includes(secretTitle), false, "未同步 Worker 链接的私有标题不得出现在响应里");
    assert.equal(v.json.includes(dispatchId), false, "未同步 Worker 链接的 dispatchId 不得出现在响应里");
    assert.equal(v.json.includes(prTitle), true, "非 Worker 链接不受影响");

    // 2) Worker 行已同步，但它挂的会话还没入库：仍无法验证 → 隐藏；任务页 botLed.workers 同样不输出
    await db.orcaWorker.create({
      data: { dispatchId, originInstanceId: ids.instanceA, executorInstanceId: ids.instanceA, hostSetupId: ids.setupA, title: secretTitle, agent: "codex", state: "working", orcaSessionId, startedAt: new Date() },
    });
    v = await view();
    assert.equal(v.json.includes(secretTitle), false);
    assert.equal(v.json.includes(dispatchId), false);
    const task = await createTask();
    await dispatchFresh(task.id, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({ where: { taskId: task.id }, data: { status: "DEVELOPING", botItemUid: item.uid, botItemNumber: item.number } });
    let runJson = JSON.stringify(await getTaskOrcaRun(db, nodeOwnerViewerActor(), task.id));
    assert.equal(runJson.includes(secretTitle), false, "任务页不得输出会话未同步的 Worker 标题");
    assert.equal(runJson.includes(dispatchId), false);

    // 3) 会话同步入库但属于他人的私有 Bot：已可验证 → 明确无权，仍隐藏
    const session = await db.orcaSession.create({
      data: { sessionKey: `r19-session-${sfx}`, orcaSessionId, sessionKind: "bot_chat", hostId: ids.hostA, instanceId: ids.instanceA, botId: ids.botB, title: secretTitle, state: "working" },
    });
    v = await view();
    assert.equal(v.json.includes(secretTitle), false);
    assert.equal(v.json.includes(dispatchId), false);

    // 4) 获得该 Bot 授权后：链接正常展示
    await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.owner, grantedById: ids.userB } });
    try {
      v = await view();
      assert.equal(v.json.includes(secretTitle), true, "同步入库且有权后应展示链接标题");
      assert.equal(v.item?.links.some((l) => l.kind === "dispatch" && l.dispatchId === dispatchId), true);
      runJson = JSON.stringify(await getTaskOrcaRun(db, nodeOwnerViewerActor(), task.id));
      assert.equal(runJson.includes(dispatchId), true, "任务页同步恢复");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.owner } });
    }

    // 5) 会话归自己的 Bot：无需额外授权即可展示
    await db.orcaSession.update({ where: { id: session.id }, data: { botId: ids.botA } });
    v = await view();
    assert.equal(v.item?.links.some((l) => l.kind === "dispatch" && l.dispatchId === dispatchId), true);
  });
});
