// OA × Orca v5 Phase 1 QA round-15：历史 Bot 事件归属、同步写回竞态、拍板最终授权与 Bot 会话所有权回归。
import "./setup-db";
import assert from "node:assert/strict";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { before, describe, it } from "node:test";
import { db, sqliteFilePathFromUrl } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { syncActorRole } from "./actor-role";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import {
  BOT_LED_HANDOFF_EVENT_TITLE,
  BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX,
  syncBotLedRuns,
} from "@/lib/orca/v3/bot-led";
import { dispatchTaskToOrca, getTaskOrcaRun } from "@/lib/orca/task-loop";
import { submitBotItemDecision } from "@/lib/orca/session-chat";
import { getSessionDetail, listSessions, searchOrcaForUser } from "@/lib/orca/service";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { classifyRunItemEvents } from "@/lib/orca/run-event-privacy";
import { runSqliteImmediateTx } from "@/lib/orca/v3/tx";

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
const ITEM_UID = "item-r15-secret-uid";
const ITEM_TITLE = "R15 私有事项标题";
const SECRET = "R15拍板原文";
const SESSION_TITLE = "R15 私有 Bot 会话标题";
let taskNo = 1;

function actorOf(key: string, permissions: readonly string[], scope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}
const ownerActor = () => actorOf("owner", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "ALL");
const memberActor = () => actorOf("member", ["pms:view", "orca:view"], "SELF");
const userBActor = () => actorOf("userB", ["pms:view", "orca:view"], "SELF");
const granteeActor = () => actorOf("grantee", ["pms:view", "orca:view"], "SELF");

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
  const question = {
    eventId: "ev-r15-item",
    context: `${SECRET} 上下文`,
    decisions: [{ question: `${SECRET} 问题`, replies: [{ label: `${SECRET} 选项`, detail: `${SECRET} 选项说明`, recommended: true }] }],
  };
  return {
    protocolVersion: 3 as const,
    bridgeVersion: "3.5.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory" as const,
    instance: {
      installationId,
      runtimeId: `runtime-${installationId}`,
      name: "R15OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r15-alpha",
      orcaProjectId: "github:acme/r15-alpha",
      displayName: "r15-alpha",
      kind: "git",
      localPath: "/private/r15-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r15-alpha.git" }],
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
      orcaBotId: "bot-r15-alpha",
      name: "R15AlphaBot",
      agent: "codex",
      specialty: "全栈研发",
      paused: false,
      chatCount: 1,
      tools: [],
      itemCounts: { needs_you: 1 },
      items: [{
        uid: ITEM_UID,
        number: 15,
        title: ITEM_TITLE,
        status: "needs_you",
        question,
        version: 1,
        chat: { id: "home-r15-alpha", title: "主会话" },
        links: [],
      }],
    }],
    automations: [],
    runs: [],
    workers: [],
    sessions: [{
      orcaSessionId: "home-r15-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r15-alpha",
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

function questionJson(eventId = "ev-r15-item") {
  return JSON.stringify({
    eventId,
    context: `${SECRET} 上下文`,
    decisions: [{ question: `${SECRET} 问题`, replies: [{ label: `${SECRET} 选项`, detail: `${SECRET} 选项说明`, recommended: true }] }],
  });
}
function legacyQuestionsJson() {
  return JSON.stringify([{ id: "q-r15", question: `${SECRET} 问题`, options: [{ label: `${SECRET} 选项`, detail: `${SECRET} 选项说明`, recommended: true }], multi: false }]);
}

async function createTask(reporterId = ids.owner) {
  return db.task.create({
    data: { projectId: ids.project, no: taskNo++, title: `R15 任务 ${taskNo}`, reporterId, status: "TODO" },
  });
}

async function dispatchFresh(taskId: string, workMode: "BOT_LED" | "WORKER_DIRECT", assignedBotId?: string) {
  return dispatchTaskToOrca(db, ownerActor(), {
    taskId,
    workMode,
    ...(assignedBotId ? { assignedBotId } : {}),
    startNow: false,
  }, { wakeFetch: async () => new Response(null) });
}

async function createBotLedRunWithSecretEvents(opts: { marked?: boolean; eventStart?: number } = {}) {
  const marked = opts.marked !== false;
  const task = await createTask();
  const dispatched = await dispatchFresh(task.id, "BOT_LED", ids.botA);
  const run = await db.taskOrcaRun.update({
    where: { id: dispatched.runId },
    data: {
      status: "AWAITING_APPROVAL",
      statusText: "等待拍板",
      statusUpdatedAt: new Date(),
      currentPlanVersion: 1,
      questionsJson: legacyQuestionsJson(),
      botItemUid: ITEM_UID,
      botItemNumber: 15,
    },
  });
  const base = Date.now() + (opts.eventStart ?? 0);
  const privatePayload = marked ? { itemBotId: ids.botA, hasPrivateItemDetail: true } : {};
  await db.taskOrcaEvent.createMany({
    data: [
      {
        runId: run.id,
        kind: "status_note",
        title: BOT_LED_HANDOFF_EVENT_TITLE,
        bodyMarkdown: `Bot 工作项：${ITEM_UID}`,
        payloadJson: marked ? JSON.stringify(privatePayload) : null,
        actorBotId: ids.botA,
        actorBotName: "R15AlphaBot",
        createdAt: new Date(base + 10),
      },
      {
        runId: run.id,
        kind: "status_note",
        title: `${BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX}AWAITING_APPROVAL`,
        bodyMarkdown: ITEM_TITLE,
        payloadJson: marked ? JSON.stringify(privatePayload) : null,
        actorBotId: ids.botA,
        actorBotName: "R15AlphaBot",
        createdAt: new Date(base + 20),
      },
      {
        runId: run.id,
        kind: "plan_feedback",
        planVersion: 1,
        title: "负责人提交方案反馈（针对 v1）",
        bodyMarkdown: `${SECRET} 事件正文`,
        payloadJson: marked ? JSON.stringify({ answers: [], ...privatePayload }) : JSON.stringify({ answers: [] }),
        actorUserId: ids.owner,
        createdAt: new Date(base + 30),
      },
      {
        runId: run.id,
        kind: "plan_approved",
        planVersion: 1,
        title: "已拍板确认方案 v1，派发 Worker 开发",
        bodyMarkdown: `${SECRET} 批准正文`,
        payloadJson: marked ? JSON.stringify({ answers: [], ...privatePayload }) : JSON.stringify({ answers: [] }),
        actorUserId: ids.owner,
        createdAt: new Date(base + 40),
      },
    ],
  });
  return { task, run };
}

async function redispatchAfterFailure(taskId: string, workMode: "BOT_LED" | "WORKER_DIRECT", assignedBotId?: string) {
  await db.taskOrcaRun.update({ where: { taskId }, data: { status: "FAILED", statusUpdatedAt: new Date() } });
  return dispatchFresh(taskId, workMode, assignedBotId);
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r15-${suffix}`, name: "qa-r15", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "member", "userB", "grantee"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r15-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }

  await syncActorRole(db, ownerActor());
  await syncActorRole(db, memberActor());
  await syncActorRole(db, userBActor());
  await syncActorRole(db, granteeActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R15OwnerNode", tokenHash: `qa-r15-a-${suffix}`, tokenPrefix: `oa_qa_r15_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r15-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r15-alpha" } });
  ids.setupA = setup.id;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r15-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });
  await db.orcaBotItem.update({
    where: { botId_uid: { botId: ids.botA, uid: ITEM_UID } },
    data: { questionJson: questionJson(), version: 7, status: "needs_you", title: ITEM_TITLE, description: ITEM_TITLE },
  });

  const botB = await db.orcaBot.create({
    data: {
      botKey: "r15-beta-key",
      hostId: ids.hostA,
      orcaBotId: "r15-beta-orca-id",
      name: "R15BetaBot",
      agent: "codex",
      specialty: "另一所有者",
      instanceId: botA.instanceId,
      roleTag: "coordinator",
      ownerUserId: ids.userB,
    },
  });
  ids.botB = botB.id;
  await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.owner, grantedById: ids.userB } });
  await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.member, grantedById: ids.userB } });

  const project = await db.project.create({
    data: {
      code: `QAR15${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round15 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "owner" }, { userId: ids.grantee, role: "owner" }] },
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

describe("R15-0 SQLite 立即写事务锁", () => {
  it("回调期间第二个 busy_timeout=0 连接无法 BEGIN IMMEDIATE", async () => {
    const file = sqliteFilePathFromUrl(process.env.DATABASE_URL ?? "");
    assert.ok(file, "测试库必须是 SQLite 文件");
    let checked = false;
    await runSqliteImmediateTx(db, async () => {
      // POSIX 锁按进程隔离，同进程第二个连接不会与当前连接互斥；因此用独立子进程模拟真实的并发连接。
      const probe = `const Database=require('better-sqlite3');const d=new Database(${JSON.stringify(path.resolve(file))});d.pragma('busy_timeout=0');try{d.exec('BEGIN IMMEDIATE');d.exec('ROLLBACK')}catch(e){process.exit(2)}`;
      let probeStatus = 0;
      try {
        execFileSync(process.execPath, ["-e", probe], { cwd: process.cwd(), stdio: "pipe" });
      } catch (err) {
        probeStatus = typeof (err as { status?: unknown }).status === "number" ? (err as { status: number }).status : 0;
      }
      assert.equal(probeStatus, 2, "子进程必须因 SQLITE_BUSY 退出");
      checked = true;
    });
    assert.equal(checked, true);
  });
});

describe("R15-1 事件隐私按历史 Bot 归属", () => {
  it("classifier：新一轮 reset epoch；无标记 legacy 仅在当前仍 BOT_LED 时回退当前 Bot", () => {
    const rows = classifyRunItemEvents({ workMode: "WORKER_DIRECT", assignedBotId: "b2" }, [
      { kind: "status_note", title: "已派单给专职 Bot「A」（先规划待拍板）", payloadJson: null, actorBotId: "b1", actorUserId: "u" },
      { kind: "status_note", title: BOT_LED_HANDOFF_EVENT_TITLE, payloadJson: null, actorBotId: "b1", actorUserId: null },
      { kind: "plan_feedback", title: "反馈", payloadJson: null, actorBotId: null, actorUserId: "u" },
      { kind: "status_note", title: "已派单给专职 Bot「A」（先规划待拍板）", payloadJson: JSON.stringify({ roundStart: true, workMode: "WORKER_DIRECT" }), actorBotId: "b1", actorUserId: "u" },
      { kind: "plan_feedback", title: "新反馈", payloadJson: null, actorBotId: null, actorUserId: "u" },
    ]);
    assert.deepEqual(rows.map((r) => [r.itemEvent, r.botId]), [
      [false, null],
      [true, "b1"],
      [true, "b1"],
      [false, null],
      [false, null],
    ]);
  });

  it("改派 WORKER_DIRECT / 改派可访问 B2 后旧 Bot 私有事件仍隐藏，owner 可见，新 WORKER_DIRECT 事件可见", async () => {
    const { task } = await createBotLedRunWithSecretEvents({ eventStart: 1000 });
    await redispatchAfterFailure(task.id, "WORKER_DIRECT", ids.botA);
    const memberDto = await getTaskOrcaRun(db, memberActor(), task.id);
    assert.ok(memberDto);
    const memberJson = JSON.stringify(memberDto);
    for (const leaked of [ITEM_UID, ITEM_TITLE, SECRET]) assert.equal(memberJson.includes(leaked), false, `WORKER_DIRECT 后成员不可见 ${leaked}`);
    assert.deepEqual(memberDto.questions, []);

    const ownerDto = await getTaskOrcaRun(db, ownerActor(), task.id);
    assert.equal(JSON.stringify(ownerDto?.events).includes(ITEM_UID), true, "owner 仍见原 uid 事件");
    assert.equal(JSON.stringify(ownerDto?.events).includes(SECRET), true, "owner 仍见原拍板事件");

    const workerNote = "R15 worker direct 公开反馈";
    await db.taskOrcaEvent.create({
      data: { runId: memberDto.id, kind: "plan_feedback", planVersion: 1, title: "负责人提交方案反馈（针对 v1）", bodyMarkdown: workerNote, payloadJson: JSON.stringify({ answers: [] }), actorUserId: ids.owner },
    });
    const memberAfterWorkerEvent = await getTaskOrcaRun(db, memberActor(), task.id);
    assert.equal(JSON.stringify(memberAfterWorkerEvent?.events).includes(workerNote), true, "新 WORKER_DIRECT 反馈对项目成员可见");

    await redispatchAfterFailure(task.id, "BOT_LED", ids.botB);
    const jsonAfterB2 = JSON.stringify(await getTaskOrcaRun(db, memberActor(), task.id));
    for (const leaked of [ITEM_UID, ITEM_TITLE, SECRET]) assert.equal(jsonAfterB2.includes(leaked), false, `改派 B2 后成员仍不可见 ${leaked}`);
  });

  it("legacy 事件缺少 payload 标记时改派后仍隐藏", async () => {
    const { task } = await createBotLedRunWithSecretEvents({ marked: false, eventStart: 2000 });
    await redispatchAfterFailure(task.id, "BOT_LED", ids.botB);
    const dto = await getTaskOrcaRun(db, memberActor(), task.id);
    const json = JSON.stringify(dto);
    for (const leaked of [ITEM_UID, ITEM_TITLE, SECRET]) assert.equal(json.includes(leaked), false, `legacy ${leaked} 不外泄`);
    assert.deepEqual(dto?.questions, []);
  });
});

describe("R15-2 syncBotLedRuns 守卫写回", () => {
  it("写回前改派 WORKER_DIRECT：旧状态 / 问题 / 同步事件均不落库；无竞态正向同步到 AWAITING_APPROVAL", async () => {
    const task = await createTask();
    const dispatched = await dispatchFresh(task.id, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({
      where: { id: dispatched.runId },
      data: { status: "PLANNING", botItemUid: ITEM_UID, questionsJson: "[]", statusUpdatedAt: new Date() },
    });
    let hookRan = false;
    const result = await syncBotLedRuns(db, {
      beforeWriteBack: async (run) => {
        if (run.id !== dispatched.runId || hookRan) return;
        hookRan = true;
        await db.taskOrcaRun.update({ where: { id: run.id }, data: { status: "CANCELED", statusUpdatedAt: new Date() } });
        await dispatchFresh(run.taskId, "WORKER_DIRECT", ids.botA);
      },
    });
    assert.equal(hookRan, true);
    const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: dispatched.runId } });
    assert.equal(row.workMode, "WORKER_DIRECT");
    assert.equal(row.status, "DRAFT");
    assert.equal(row.questionsJson, "[]");
    assert.equal(await db.taskOrcaEvent.count({ where: { runId: row.id, title: { startsWith: BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX } } }), 0);
    assert.equal(result.updated, 0);
    const dto = await getTaskOrcaRun(db, memberActor(), task.id);
    assert.equal(JSON.stringify(dto).includes(SECRET), false);
    const overview = await loadOrcaOverview(db, memberActor());
    assert.equal(JSON.stringify(overview.attention).includes(SECRET), false);

    const positiveTask = await createTask();
    const positive = await dispatchFresh(positiveTask.id, "BOT_LED", ids.botA);
    await db.taskOrcaRun.update({
      where: { id: positive.runId },
      data: { status: "PLANNING", botItemUid: ITEM_UID, questionsJson: "[]", statusUpdatedAt: new Date() },
    });
    const positiveResult = await syncBotLedRuns(db);
    assert.ok(positiveResult.updated >= 1);
    const positiveRow = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: positive.runId } });
    assert.equal(positiveRow.status, "AWAITING_APPROVAL");
    assert.equal(positiveRow.questionsJson.includes(SECRET), true);
    assert.equal(await db.taskOrcaEvent.count({ where: { runId: positive.runId, title: { startsWith: BOT_LED_ITEM_SYNC_EVENT_TITLE_PREFIX } } }), 1);
  });
});

describe("R15-3 submitBotItemDecision 最终授权原子化", () => {
  async function setupDecisionItem(botId: string) {
    const item = await db.orcaBotItem.create({
      data: {
        botId,
        uid: `decision-${Math.random().toString(36).slice(2)}`,
        number: Math.floor(Math.random() * 100000) + 100,
        title: "R15 拍板事项",
        status: "needs_you",
        questionJson: questionJson(`ev-${Math.random().toString(36).slice(2)}`),
        version: 1,
      },
    });
    return item;
  }

  it("admin / task 路径在提交前撤权均 403、零指令、只有 denial 审计；撤权前调用同样拒绝；授权完整正向入队", async () => {
    for (const viaKind of ["admin", "task"] as const) {
      const item = await setupDecisionItem(ids.botB);
      await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.grantee, grantedById: ids.userB } });
      let taskId: string | null = null;
      if (viaKind === "task") {
        const task = await createTask(ids.grantee);
        taskId = task.id;
        await db.taskOrcaRun.create({
          data: { taskId: task.id, projectId: ids.project, targetRepoId: ids.repoA, assignedBotId: ids.botB, baseBranch: "main", workMode: "BOT_LED", status: "AWAITING_APPROVAL", botItemUid: item.uid },
        });
      }
      const input = {
        botId: ids.botB,
        itemUid: item.uid,
        version: 1,
        picks: {},
        note: "提交拍板",
        via: viaKind === "admin" ? { kind: "admin" as const } : { kind: "task" as const, taskId: taskId! },
      };
      const beforeCommands = await db.orcaCommand.count({ where: { commandType: "bot_item.reply" } });
      await expectPluginError(
        submitBotItemDecision(db, granteeActor(), input, {
          wakeFetch: async () => new Response(null),
          beforeCommit: async () => {
            await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.grantee } });
          },
        }),
        403,
        "forbidden",
      );
      assert.equal(await db.orcaCommand.count({ where: { commandType: "bot_item.reply" } }), beforeCommands, `${viaKind} 撤权竞态零指令`);
      assert.ok(await db.auditLog.findFirst({ where: { entityType: "orca_bot", entityId: ids.botB, action: "denied", userId: ids.grantee } }), `${viaKind} 有 denial 审计`);
      assert.equal(await db.auditLog.count({ where: { entityId: viaKind === "task" ? taskId! : ids.botB, action: "reply_item", userId: ids.grantee } }), 0, `${viaKind} 无成功审计`);

      await expectPluginError(submitBotItemDecision(db, granteeActor(), input, { wakeFetch: async () => new Response(null) }), viaKind === "admin" ? 404 : 403, viaKind === "admin" ? "not_found" : "forbidden");
      assert.equal(await db.orcaCommand.count({ where: { commandType: "bot_item.reply" } }), beforeCommands, `${viaKind} 预先撤权零指令`);

      await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.grantee, grantedById: ids.userB } });
      const positive = await submitBotItemDecision(db, granteeActor(), input, { wakeFetch: async () => new Response(null) });
      assert.ok(positive.commandId);
      assert.equal(await db.orcaCommand.count({ where: { commandType: "bot_item.reply" } }), beforeCommands + 1, `${viaKind} 正向恰好一条指令`);
      await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.grantee } });
    }
  });
});

describe("R15-4 Bot 绑定会话不跟随节点所有权", () => {
  it("节点所有者看不到他人私有 Bot 会话；无 Bot 主机会话仍可见；授权后恢复可见", async () => {
    await db.orcaBotGrant.deleteMany({ where: { botId: ids.botB, granteeUserId: ids.owner } });
    const beforeOwnerList = await listSessions(db, ownerActor(), {});
    const beforeOwnerV3 = await listV3Sessions(db, ownerActor(), {});
    const beforeOwnerOverview = await loadOrcaOverview(db, ownerActor());
    const botSession = await db.orcaSession.create({
      data: {
        sessionKey: `r15-private-${Math.random().toString(36).slice(2)}`,
        orcaSessionId: `r15-private-orca-${Math.random().toString(36).slice(2)}`,
        sessionKind: "bot_chat",
        hostId: ids.hostA,
        botId: ids.botB,
        title: SESSION_TITLE,
        state: "working",
        lastSaid: "R15 私有会话摘要",
        entries: { create: [{ seq: 1, fingerprint: "r15-entry", kind: "message", role: "assistant", content: "R15 私有会话正文" }] },
      },
    });
    const hostSession = await db.orcaSession.create({
      data: {
        sessionKey: `r15-host-${Math.random().toString(36).slice(2)}`,
        orcaSessionId: `r15-host-orca-${Math.random().toString(36).slice(2)}`,
        sessionKind: "workspace_agent",
        hostId: ids.hostA,
        botId: null,
        title: "R15 主机普通会话",
        state: "working",
      },
    });

    assert.equal((await searchOrcaForUser(db, ownerActor(), SESSION_TITLE)).length, 0, "节点所有者搜索不到私有 Bot 会话");
    await expectPluginError(getSessionDetail(db, ownerActor(), botSession.id), 404, "not_found");
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "orca_session", entityId: botSession.id, action: "denied", userId: ids.owner } }), "读取拒绝写入 denial 审计");
    const ownerList = await listSessions(db, ownerActor(), {});
    assert.equal(ownerList.items.some((s) => s.id === botSession.id), false, "listSessions 不含私有 Bot 会话");
    assert.equal(ownerList.total, beforeOwnerList.total + 1, "listSessions 只增加无 Bot 主机会话");
    assert.equal(ownerList.items.some((s) => s.id === hostSession.id), true, "无 Bot 主机会话仍可见");
    const ownerV3 = await listV3Sessions(db, ownerActor(), {});
    assert.equal(ownerV3.items.some((s) => s.id === botSession.id), false, "v3 sessions 不含私有 Bot 会话");
    assert.equal(ownerV3.total, beforeOwnerV3.total + 1, "v3 sessions 只增加无 Bot 主机会话");
    const ownerOverview = await loadOrcaOverview(db, ownerActor());
    assert.equal(ownerOverview.counts.sessions, beforeOwnerOverview.counts.sessions + 1, "overview 会话计数不计算私有 Bot 会话");
    assert.equal(ownerOverview.activeBotChats.some((s) => s.sessionId === botSession.id), false, "activeBotChats 不含私有 Bot 会话");

    assert.ok((await searchOrcaForUser(db, userBActor(), SESSION_TITLE)).some((h) => h.id === botSession.id), "Bot 所有者搜索可见");
    await getSessionDetail(db, userBActor(), botSession.id);
    assert.equal((await listSessions(db, userBActor(), {})).items.some((s) => s.id === botSession.id), true, "Bot 所有者列表可见");

    await db.orcaBotGrant.create({ data: { botId: ids.botB, granteeUserId: ids.owner, grantedById: ids.userB } }).catch(async () => {
      await db.orcaBotGrant.update({ where: { botId_granteeUserId: { botId: ids.botB, granteeUserId: ids.owner } }, data: { grantedById: ids.userB } });
    });
    assert.ok((await searchOrcaForUser(db, ownerActor(), SESSION_TITLE)).some((h) => h.id === botSession.id), "授权后搜索可见");
    await getSessionDetail(db, ownerActor(), botSession.id);
    const grantedList = await listSessions(db, ownerActor(), {});
    assert.equal(grantedList.items.some((s) => s.id === botSession.id), true, "授权后列表可见");
    assert.equal(grantedList.total, ownerList.total + 1, "授权后计数 +1");
  });
});
