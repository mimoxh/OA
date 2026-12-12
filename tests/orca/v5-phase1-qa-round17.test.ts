// OA × Orca v5 Phase 1 QA round-17：拍板写路径事务内重载权限与轮次锁、BOT_LED 事项轮次归属、停用账号即时失效、私有 Bot 会话关联赛 worker 零泄漏。
import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { approvePlanAndDevelop, dispatchTaskToOrca, getTaskOrcaRun, submitPlanFeedback } from "@/lib/orca/task-loop";
import { submitBotItemDecision } from "@/lib/orca/session-chat";
import { bindBotItemToTask, syncBotLedRuns, BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX } from "@/lib/orca/v3/bot-led";
import { botItemHistoryKey, botLedRoundMarker } from "@/lib/orca/v3/round";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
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
const memberActor = () => actorOf("member", ["pms:view", "orca:view"], "SELF");
const nodeOwnerViewerActor = () => actorOf("owner", ["pms:view", "orca:view"], "SELF");
const granteeActor = () => actorOf("grantee", ["pms:view", "orca:view"], "SELF");
const adminActor = () => actorOf("admin", ["admin"], "ALL");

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
      name: "R17OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r17-alpha",
      orcaProjectId: "github:acme/r17-alpha",
      displayName: "r17-alpha",
      kind: "git",
      localPath: "/private/r17-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r17-alpha.git" }],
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
      orcaBotId: "bot-r17-alpha",
      name: "R17AlphaBot",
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
      orcaSessionId: "home-r17-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r17-alpha",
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
    data: { projectId: ids.project, no: taskNo++, title: `R17 任务 ${taskNo}`, reporterId, status: "TODO" },
  });
}

async function dispatchFresh(taskId: string, workMode: "BOT_LED" | "WORKER_DIRECT", assignedBotId: string, executionMode?: "PLAN_FIRST" | "DIRECT_DEVELOP") {
  return dispatchTaskToOrca(db, ownerActor(), { taskId, workMode, assignedBotId, ...(executionMode ? { executionMode } : {}), startNow: false }, { wakeFetch: wakeOk });
}

async function createBotItem(botId: string, input: { uid?: string; title?: string; description?: string | null; status?: string; createdAt?: Date; questionJson?: string | null } = {}) {
  const n = itemNo++;
  return db.orcaBotItem.create({
    data: {
      botId,
      uid: input.uid ?? `r17-item-${n}`,
      number: 1700 + n,
      title: input.title ?? `R17 工作项 ${n}`,
      description: input.description ?? null,
      status: input.status ?? "open",
      ...(input.createdAt ? { createdAt: input.createdAt, updatedAt: input.createdAt } : {}),
      ...(input.questionJson !== undefined ? { questionJson: input.questionJson } : {}),
    },
  });
}

async function awaitingRun(workMode: "BOT_LED" | "WORKER_DIRECT") {
  const task = await createTask();
  const dispatched = await dispatchFresh(task.id, workMode, ids.botA);
  const data: Record<string, unknown> = {
    status: "AWAITING_APPROVAL",
    statusText: "等待拍板",
    statusUpdatedAt: new Date(),
    currentPlanVersion: 1,
    questionsJson: JSON.stringify([{ id: "q1", question: "继续吗", options: [{ label: "继续" }], multi: false }]),
  };
  if (workMode === "BOT_LED") {
    const item = await createBotItem(ids.botA, { title: `OA-TASK: T (${task.id})`, status: "needs_you" });
    data.botItemUid = item.uid;
    data.botItemNumber = item.number;
  }
  await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data });
  const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: dispatched.runId } });
  return { task, run };
}

function feedbackInput() {
  return { answers: [{ questionId: "q1", selected: ["继续"], note: "按此修改" }], extraFeedback: "请继续完善" };
}

async function commandCount(types: readonly string[]) {
  return db.orcaCommand.count({ where: { commandType: { in: [...types] } } });
}
async function approvalEventCount(runId: string) {
  return db.taskOrcaEvent.count({ where: { runId, kind: { in: ["plan_feedback", "plan_approved"] } } });
}
async function syncEventCount(runId: string) {
  return db.taskOrcaEvent.count({ where: { runId, title: { startsWith: BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX } } });
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r17-${suffix}`, name: "qa-r17", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "member", "userB", "grantee", "admin"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r17-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());
  await syncActorRole(db, memberActor());
  await syncActorRole(db, granteeActor());
  await syncActorRole(db, adminActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R17OwnerNode", tokenHash: `qa-r17-a-${suffix}`, tokenPrefix: `oa_qa_r17_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r17-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r17-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r17-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  const botB = await db.orcaBot.create({
    data: {
      botKey: `r17-beta-key-${suffix}`,
      hostId: ids.hostA,
      orcaBotId: "r17-beta-orca-id",
      name: "R17BetaBot",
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
      code: `QAR17${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round17 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "member" }, { userId: ids.grantee, role: "owner" }, { userId: ids.admin, role: "member" }] },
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

describe("R17-1 方案反馈 / 拍板开发：写锁内复查权限与轮次，冲突零写入", () => {
  const cases = [
    ["submitPlanFeedback", "WORKER_DIRECT", "task.plan_feedback"] as const,
    ["submitPlanFeedback", "BOT_LED", "bot_item.reply"] as const,
    ["approvePlanAndDevelop", "WORKER_DIRECT", "task.develop_approved"] as const,
    ["approvePlanAndDevelop", "BOT_LED", "bot_item.reply"] as const,
  ];

  for (const [fnName, mode, commandType] of cases) {
    it(`${fnName}/${mode}：beforeCommit 中止并重派新轮次 → 409 run_changed 且运行保持重派状态`, async () => {
      const { task, run } = await awaitingRun(mode);
      const invoke = () => fnName === "submitPlanFeedback"
        ? submitPlanFeedback(db, ownerActor(), task.id, feedbackInput(), {
            wakeFetch: wakeOk,
            beforeCommit: async () => {
              await db.taskOrcaRun.update({ where: { id: run.id }, data: { status: "CANCELED", statusText: "已中止", statusUpdatedAt: new Date() } });
              await dispatchFresh(task.id, mode, ids.botA);
            },
          })
        : approvePlanAndDevelop(db, ownerActor(), task.id, feedbackInput(), {
            wakeFetch: wakeOk,
            beforeCommit: async () => {
              await db.taskOrcaRun.update({ where: { id: run.id }, data: { status: "CANCELED", statusText: "已中止", statusUpdatedAt: new Date() } });
              await dispatchFresh(task.id, mode, ids.botA);
            },
          });
      const beforeCommands = await commandCount([commandType]);
      const beforeTaskStatus = (await db.task.findUniqueOrThrow({ where: { id: task.id } })).status;
      await expectPluginError(invoke(), 409, "run_changed");
      const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
      assert.equal(row.status, "DRAFT");
      assert.equal(row.answersJson, null);
      assert.equal(row.approvedAt, null);
      assert.equal(row.statusText, "已配置 Orca 研发参数，等待手动触发");
      assert.notEqual(row.checkpointJson, run.checkpointJson);
      assert.equal(await commandCount([commandType]), beforeCommands, "0 新指令");
      assert.equal(await approvalEventCount(run.id), 0, "0 拍板事件");
      assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).status, beforeTaskStatus, "任务状态不变");
    });

    it(`${fnName}/${mode}：无竞态时正向提交并入队`, async () => {
      const { task, run } = await awaitingRun(mode);
      const beforeCommands = await commandCount([commandType]);
      const res = fnName === "submitPlanFeedback"
        ? await submitPlanFeedback(db, ownerActor(), task.id, feedbackInput(), { wakeFetch: wakeOk })
        : await approvePlanAndDevelop(db, ownerActor(), task.id, feedbackInput(), { wakeFetch: wakeOk });
      assert.ok(res.commandId);
      assert.equal(res.status, "QUEUED");
      assert.equal(await commandCount([commandType]), beforeCommands + 1);
      assert.equal(await approvalEventCount(run.id), 1);
      assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "QUEUED");
    });
  }

  it("写锁内负责 Bot / 工作模式变化：409 stale_bot_assignment", async () => {
    const { task, run } = await awaitingRun("BOT_LED");
    const beforeCommands = await commandCount(["bot_item.reply"]);
    await expectPluginError(
      submitPlanFeedback(db, ownerActor(), task.id, feedbackInput(), {
        wakeFetch: wakeOk,
        beforeCommit: async () => {
          await db.taskOrcaRun.update({ where: { id: run.id }, data: { assignedBotId: ids.botB } });
        },
      }),
      409,
      "stale_bot_assignment",
    );
    assert.equal(await commandCount(["bot_item.reply"]), beforeCommands);
    assert.equal(await approvalEventCount(run.id), 0);
  });
});

describe("R17-2 BOT_LED 同 Bot 新轮次绝不回链旧工作项", () => {
  async function redispatchedQueuedRun(taskId: string) {
    const dispatched = await dispatchFresh(taskId, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({ where: { id: dispatched.runId }, data: { status: "QUEUED", statusUpdatedAt: new Date(), botItemUid: null, botItemNumber: null } });
    return db.taskOrcaRun.findUniqueOrThrow({ where: { id: dispatched.runId } });
  }
  async function cancelAndRedispatch(taskId: string) {
    const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId } });
    await db.taskOrcaRun.update({ where: { id: row.id }, data: { status: "CANCELED", statusUpdatedAt: new Date() } });
    await dispatchFresh(taskId, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({ where: { id: row.id }, data: { status: "QUEUED", statusUpdatedAt: new Date() } });
    return db.taskOrcaRun.findUniqueOrThrow({ where: { id: row.id } });
  }

  it("上一轮已交接的旧事项（含 prevItemKey / legacy handoff 历史键）不会被新一轮吸收", async () => {
    const task = await createTask();
    const first = await dispatchFresh(task.id, "BOT_LED", ids.botA);
    const oldItem = await createBotItem(ids.botA, { uid: "r17-old-linked-item", title: `OA-TASK: T (${task.id})` });
    await db.taskOrcaRun.update({ where: { id: first.runId }, data: { botItemUid: oldItem.uid, botItemNumber: oldItem.number } });
    await db.taskOrcaEvent.create({
      data: { runId: first.runId, kind: "status_note", title: "BOT_LED 任务已交接专职 Bot", bodyMarkdown: `Bot 工作项：${oldItem.uid}`, payloadJson: JSON.stringify({ itemBotId: ids.botA, itemKey: botItemHistoryKey(ids.botA, oldItem.uid) }), actorBotId: ids.botA },
    });
    const run = await cancelAndRedispatch(task.id);
    assert.equal(run.botItemUid, null);
    await syncBotLedRuns(db);
    await syncBotLedRuns(db);
    const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(after.status, "QUEUED");
    assert.equal(after.botItemUid, null);
    assert.equal(await syncEventCount(run.id), 0);
  });

  it("旧创建时间或无标记 / 其他 OA-ROUND 标记的候选不链接；本轮 marker 精确命中与本轮无标记 fallback 可链接", async () => {
    const taskOldTime = await createTask();
    const runOldTime = await redispatchedQueuedRun(taskOldTime.id);
    const roundStart = (await db.taskOrcaEvent.findFirstOrThrow({ where: { runId: runOldTime.id, kind: "status_note" }, orderBy: { createdAt: "desc" } })).createdAt;
    await createBotItem(ids.botA, {
      uid: "r17-before-round-item",
      title: `OA-TASK: T (${taskOldTime.id})`,
      createdAt: new Date(roundStart.getTime() - 60_000),
    });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runOldTime.id } })).botItemUid, null);

    const taskOtherRound = await createTask();
    const runOtherRound = await redispatchedQueuedRun(taskOtherRound.id);
    await createBotItem(ids.botA, {
      uid: "r17-other-round-item",
      title: `OA-TASK: T (${taskOtherRound.id}) [OA-ROUND:000000000000]`,
    });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runOtherRound.id } })).botItemUid, null);

    const taskExact = await createTask();
    const runExact = await redispatchedQueuedRun(taskExact.id);
    const checkpoint = JSON.parse(runExact.checkpointJson ?? "{}") as { roundToken?: string };
    const exact = await createBotItem(ids.botA, {
      uid: "r17-exact-round-item",
      title: `OA-TASK: T (${taskExact.id}) [${botLedRoundMarker(checkpoint.roundToken!)}]`,
    });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runExact.id } })).botItemUid, exact.uid);

    const taskFallback = await createTask();
    const runFallback = await redispatchedQueuedRun(taskFallback.id);
    const fallback = await createBotItem(ids.botA, {
      uid: "r17-fallback-round-item",
      title: `OA-TASK: T (${taskFallback.id})`,
      description: "本轮新创建但未写 marker",
    });
    // 无标记 fallback 仅认「本轮远端新建」：远端创建时间必须严格晚于本轮派单
    const fallbackRoundStart = (await db.taskOrcaEvent.findFirstOrThrow({ where: { runId: runFallback.id, kind: "status_note" }, orderBy: { createdAt: "desc" } })).createdAt;
    await db.orcaBotItem.update({
      where: { botId_uid: { botId: ids.botA, uid: fallback.uid } },
      data: { orcaCreatedAt: new Date(fallbackRoundStart.getTime() + 5_000) },
    });
    await syncBotLedRuns(db);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runFallback.id } })).botItemUid, fallback.uid);
  });
});

describe("R17-3 写锁内重载数据库角色：降级 / 停用即时失效，恢复后可成功", () => {
  function decisionJson(eventId: string) {
    return JSON.stringify({ eventId, context: "拍板", decisions: [{ question: "继续吗", replies: [{ label: "继续" }] }] });
  }
  async function downgradeAdmin() {
    const admin = await db.user.findUniqueOrThrow({ where: { id: ids.admin } });
    await db.role.update({ where: { id: admin.roleId! }, data: { permissions: JSON.stringify(["pms:view", "orca:view"]), permVersion: 2, dataScopes: JSON.stringify({ ...ALL_DATA_SCOPES, pms: "SELF" }) } });
  }
  async function restoreAdmin() {
    await syncActorRole(db, adminActor());
  }

  it("submitBotItemDecision task 入口：请求开始是超管，提交前降级 → 403、0 指令、拒绝审计", async () => {
    await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.admin, grantedById: ids.userB } });
    const item = await createBotItem(ids.botB, { uid: "r17-admin-decision-item", status: "needs_you", questionJson: decisionJson("ev-r17-admin"), title: "R17 管理拍板事项" });
    await db.orcaBotItem.update({ where: { botId_uid: { botId: ids.botB, uid: item.uid } }, data: { version: 1 } });
    const task = await createTask(ids.owner);
    await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: ids.project, targetRepoId: ids.repoA, assignedBotId: ids.botB, baseBranch: "main", workMode: "BOT_LED", status: "AWAITING_APPROVAL", botItemUid: item.uid } });
    const beforeCommands = await commandCount(["bot_item.reply"]);
    const beforeAudit = await db.auditLog.count({ where: { action: "denied", userId: ids.admin } });
    await expectPluginError(
      submitBotItemDecision(db, adminActor(), { botId: ids.botB, itemUid: item.uid, version: 1, picks: {}, note: "继续", via: { kind: "task", taskId: task.id } }, { wakeFetch: wakeOk, beforeCommit: downgradeAdmin }),
      403,
      "forbidden",
    );
    assert.equal(await commandCount(["bot_item.reply"]), beforeCommands);
    assert.ok((await db.auditLog.count({ where: { action: "denied", userId: ids.admin } })) > beforeAudit);
    await restoreAdmin();
  });

  it("submitBotItemDecision admin 入口：Bot owner 在提交前被停用 → 403、0 指令；恢复 active 后成功", async () => {
    const item = await createBotItem(ids.botA, { uid: "r17-owner-admin-path-item", status: "needs_you", questionJson: decisionJson("ev-r17-owner"), title: "R17 owner 拍板事项" });
    await db.orcaBotItem.update({ where: { botId_uid: { botId: ids.botA, uid: item.uid } }, data: { version: 1 } });
    const input = { botId: ids.botA, itemUid: item.uid, version: 1, picks: {}, note: "继续", via: { kind: "admin" as const } };
    const beforeCommands = await commandCount(["bot_item.reply"]);
    await expectPluginError(
      submitBotItemDecision(db, ownerActor(), input, {
        wakeFetch: wakeOk,
        beforeCommit: async () => {
          await db.user.update({ where: { id: ids.owner }, data: { active: false } });
        },
      }),
      403,
      "forbidden",
    );
    assert.equal(await commandCount(["bot_item.reply"]), beforeCommands);
    await db.user.update({ where: { id: ids.owner }, data: { active: true } });
    const ok = await submitBotItemDecision(db, ownerActor(), input, { wakeFetch: wakeOk });
    assert.ok(ok.commandId);
    assert.equal(await commandCount(["bot_item.reply"]), beforeCommands + 1);
  });

  it("submitPlanFeedback / approvePlanAndDevelop / bindBotItemToTask：提交前降级均 403 零写入，恢复后成功", async () => {
    await db.orcaBotGrant.create({ data: { botId: ids.botA, granteeUserId: ids.admin, grantedById: ids.owner } });
    for (const action of ["feedback", "approve", "bind"] as const) {
      const { task, run } = await awaitingRun("BOT_LED");
      const beforeCommands = await commandCount(["bot_item.reply"]);
      const beforeEvents = await approvalEventCount(run.id);
      const call = () => action === "feedback"
        ? submitPlanFeedback(db, adminActor(), task.id, feedbackInput(), { wakeFetch: wakeOk, beforeCommit: downgradeAdmin })
        : action === "approve"
          ? approvePlanAndDevelop(db, adminActor(), task.id, feedbackInput(), { wakeFetch: wakeOk, beforeCommit: downgradeAdmin })
          : bindBotItemToTask(db, adminActor(), task.id, "r17-manual-bind-item");
      if (action === "bind") {
        await createBotItem(ids.botA, { uid: "r17-manual-bind-item", title: `OA-TASK: T (${task.id})` });
        await db.taskOrcaRun.update({ where: { id: run.id }, data: { botItemUid: null } });
      }
      if (action === "bind") await downgradeAdmin();
      await expectPluginError(call(), 403, "forbidden");
      assert.equal(await commandCount(["bot_item.reply"]), beforeCommands, `${action} 0 指令`);
      assert.equal(await approvalEventCount(run.id), beforeEvents, `${action} 0 事件`);
      assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "AWAITING_APPROVAL", `${action} 运行不变`);
      await restoreAdmin();
      if (action === "feedback") {
        const ok = await submitPlanFeedback(db, adminActor(), task.id, feedbackInput(), { wakeFetch: wakeOk });
        assert.ok(ok.commandId);
      } else if (action === "approve") {
        const ok = await approvePlanAndDevelop(db, adminActor(), task.id, feedbackInput(), { wakeFetch: wakeOk });
        assert.ok(ok.commandId);
      } else {
        const ok = await bindBotItemToTask(db, adminActor(), task.id, "r17-manual-bind-item");
        assert.equal(ok.botItemUid, "r17-manual-bind-item");
      }
    }
  });
});

describe("R17-4 私有 Bot 会话经项目任务 run 关联的 Worker 整条隐藏", () => {
  it("owner A 与普通项目成员在总览 / 项目视图 / 任务运行里零泄漏；授权后恢复", async () => {
    const secretOrcaId = "r17-private-session-orca-id";
    const secretTitle = "R17 私有 Bot Worker 标题";
    const secretActivity = "R17 私有 Worker activity";
    const secretSaid = "R17 私有 Worker lastSaid";
    const session = await db.orcaSession.create({
      data: {
        sessionKey: `r17-private-${Math.random().toString(36).slice(2)}`,
        orcaSessionId: secretOrcaId,
        sessionKind: "bot_chat",
        hostId: ids.hostA,
        instanceId: ids.instanceA,
        botId: ids.botB,
        title: secretTitle,
        state: "working",
        lastSaid: secretSaid,
      },
    });
    const mkWorker = async (n: number, orcaSessionId: string | null) => db.orcaWorker.create({
      data: {
        dispatchId: `r17-hidden-worker-${n}`,
        originInstanceId: ids.instanceA,
        executorInstanceId: ids.instanceA,
        hostSetupId: ids.setupA,
        title: `${secretTitle}-${n}`,
        agent: "codex",
        state: "working",
        activity: `${secretActivity}-${n}`,
        orcaSessionId,
        lastSaid: `${secretSaid}-${n}`,
        startedAt: new Date(),
      },
    });
    const w1 = await mkWorker(1, secretOrcaId);
    const w2 = await mkWorker(2, null);
    const t1 = await createTask();
    const t2 = await createTask();
    await db.taskOrcaRun.create({ data: { taskId: t1.id, projectId: ids.project, targetRepoId: ids.repoA, assignedBotId: ids.botA, baseBranch: "main", status: "DEVELOPING", remoteDispatchId: w1.dispatchId, devSessionId: session.id } });
    await db.taskOrcaRun.create({ data: { taskId: t2.id, projectId: ids.project, targetRepoId: ids.repoA, assignedBotId: ids.botA, baseBranch: "main", status: "DEVELOPING", remoteDispatchId: w2.dispatchId, devSessionId: session.id } });

    const secrets = [secretOrcaId, secretTitle, secretActivity, secretSaid];
    const assertNoLeak = (label: string, value: unknown) => {
      const json = JSON.stringify(value);
      for (const secret of secrets) assert.equal(json.includes(secret), false, `${label} 不得泄漏 ${secret}`);
    };
    for (const [label, actor] of [["ownerA", nodeOwnerViewerActor()], ["member", memberActor()]] as const) {
      assertNoLeak(`${label} overview`, await loadOrcaOverview(db, actor));
      assertNoLeak(`${label} listLogicalProjects`, await listLogicalProjects(db, actor));
      assertNoLeak(`${label} getLogicalProject`, await getLogicalProject(db, actor, ids.logicalA));
      assertNoLeak(`${label} getTaskOrcaRun direct-link`, await getTaskOrcaRun(db, actor, t1.id));
      assertNoLeak(`${label} getTaskOrcaRun run-session-link`, await getTaskOrcaRun(db, actor, t2.id));
    }
    for (const actor of [nodeOwnerViewerActor(), memberActor()]) {
      const access = await resolveV3Access(db, actor);
      assert.deepEqual(await filterVisibleWorkers(db, access, [w1, w2]), []);
    }

    await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.owner, grantedById: ids.userB } });
    try {
      const grantedAccess = await resolveV3Access(db, nodeOwnerViewerActor());
      assert.equal((await filterVisibleWorkers(db, grantedAccess, [w1, w2])).length, 2);
      const json = JSON.stringify(await loadOrcaOverview(db, nodeOwnerViewerActor()));
      assert.equal(json.includes(`${secretTitle}-1`), true, "授权后总览恢复 worker 标题");
    } finally {
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.owner } });
    }
  });
});
