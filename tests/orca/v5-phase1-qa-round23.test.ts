// OA × Orca v5 Phase 1 QA round-23：快照投影 fail-closed、任务关联统一 404、会话可见性与 Bot 身份脱敏解耦、停止回执轮次隔离、写锁内入口复查、denied 审计串行落库与并发冲突回归。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, recordOrcaDeniedAudit, withDeferredDeniedAudits, type OrcaActor } from "@/lib/orca/guard";
import { getSessionDetail } from "@/lib/orca/service";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import {
  cancelOrcaRun,
  dispatchTaskToOrca,
  getTaskOrcaRun,
} from "@/lib/orca/task-loop";
import { encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { completeBridgeCommand, failBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { ORCA_BOT_ROLE_KEY } from "@/lib/orca/virtual-user";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import { loadLogicalProjectTasks } from "@/lib/orca/v3/project-tasks";
import { listOrcaLinksForTask, unlinkOrcaTaskLink } from "@/lib/orca/v3/task-links";
import { convertSessionToTask } from "@/lib/orca/session-chat";
import { syncActorRole } from "./actor-role";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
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
let taskNo = 1;
let botNo = 1;
let suffix = "";
const wakeOk = async () => new Response(null);

function actorOf(key: string, permissions: readonly string[], scope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope } };
}
const ownerActor = () => actorOf("owner", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"], "ALL");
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
      name: "R23OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r23-alpha",
      orcaProjectId: "github:acme/r23-alpha",
      displayName: "r23-alpha",
      kind: "git",
      localPath: "/private/r23-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r23-alpha.git" }],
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
      orcaBotId: "bot-r23-alpha",
      name: "R23AlphaBot",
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
      orcaSessionId: "home-r23-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r23-alpha",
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
    data: { projectId: ids.project, no: taskNo++, title: `R23 任务 ${taskNo}`, reporterId, status: "TODO" },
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
      botKey: `r23-foreign-key-${suffix}-${n}`,
      hostId: ids.hostA,
      orcaBotId: `r23-foreign-orca-${n}`,
      name: `R23ForeignBot${n}`,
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

const commandCount = (taskId: string, commandType?: string) => db.orcaCommand.count({ where: { taskId, ...(commandType ? { commandType } : {}) } });
const deniedAuditCount = (userKey = "owner") => db.auditLog.count({ where: { action: "denied", userId: ids[userKey] } });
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
  const role = await db.role.create({ data: { key: `qa-r23-${suffix}`, name: "qa-r23", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "userB", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r23-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());
  await syncActorRole(db, memberActor());

  const node = await db.orcaBridgeNode.create({
    data: { name: "R23OwnerNode", tokenHash: `qa-r23-a-${suffix}`, tokenPrefix: `oa_qa_r23_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = node.id;
  await db.orcaBridgeNode.update({ where: { id: node.id }, data: { wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/r23-wake") } });
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r23-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r23-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r23-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  // 他人（userB）接入的桥节点与主机：其上的无 Bot 会话对 owner 不可见
  const nodeB = await db.orcaBridgeNode.create({
    data: { name: "R23ForeignNode", tokenHash: `qa-r23-b-${suffix}`, tokenPrefix: `oa_qa_r23b_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.userB },
  });
  ids.nodeB = nodeB.id;
  ids.hostB = (await db.orcaHost.create({ data: { hostKey: `${nodeB.id}:local`, nodeId: nodeB.id, orcaHostId: "local", name: "R23ForeignHost" } })).id;

  const project = await db.project.create({
    data: {
      code: `QAR23${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round23 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "member" }] },
    },
  });
  ids.project = project.id;
  // owner 不在其中、按其数据范围不可见的另一个项目
  ids.foreignProject = (await db.project.create({
    data: { code: `QAR23X${suffix}`.toUpperCase().slice(0, 20), name: "QA Round23 他人项目", ownerId: ids.userB, status: "ACTIVE", members: { create: [{ userId: ids.userB, role: "owner" }] } },
  })).id;
  ids.projectB = (await db.project.create({
    data: { code: `QAR23B${suffix}`.toUpperCase().slice(0, 20), name: "QA Round23 共享项目B", ownerId: ids.owner, status: "ACTIVE", members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "member" }] } },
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


const ownBotlessSession = (orcaSessionId: string, sharedProjectId: string | null = null) => db.orcaSession.create({
  data: { sessionKey: `r23-own-${orcaSessionId}-${suffix}`, orcaSessionId, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "自有节点无 Bot 会话", state: "working", sharedProjectId },
});


type LogicalAgentView = { lastSaid: string | null; orcaSessionId: string | null; sessionId: string | null };
type LogicalDetailView = { setups: { worktrees: { workspaceKey: string; agents: LogicalAgentView[] }[] }[] };
const logicalAgents = (detail: unknown, workspaceKey: string): LogicalAgentView[] =>
  (detail as LogicalDetailView).setups.flatMap((s) => s.worktrees).find((w) => w.workspaceKey === workspaceKey)?.agents ?? [];
const assertNoSecrets = (value: unknown, secrets: readonly string[]) => {
  const json = JSON.stringify(value);
  for (const secret of secrets) assert.equal(json.includes(secret), false, `不得泄露 ${secret}`);
};

describe("R23-B1 未入库 / 无标识快照 fail-closed：仅节点所有者可见", () => {
  it("activity 摄取的 worktree agent 与 Worker 在会话行落地前对项目成员整条隐藏，共享后按会话 ACL 恢复", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const orcaSessionId = `r23-unsynced-session-${sfx}`;
    const dispatchId = `r23-unsynced-dispatch-${sfx}`;
    const secretTitle = `R23_SECRET_TITLE_${sfx}`;
    const secretSaid = `R23_SECRET_SAID_${sfx}`;
    const wtKey = `r23-wt-unsynced-${sfx}`;
    const noIdWtKey = `r23-wt-noid-${sfx}`;
    const installationId = `inst-r23-${suffix}`;
    await ingestBridgeSyncV3(db, await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: ids.nodeA } }), {
      protocolVersion: 3,
      bridgeVersion: "3.5.0",
      platform: "darwin",
      syncedAt: new Date().toISOString(),
      layer: "activity",
      instance: { installationId, runtimeId: `runtime-${installationId}`, name: "R23OwnerNode", platform: "darwin", agents: [] },
      complete: { worktrees: false, workers: false },
      peers: [],
      worktrees: [
        {
          workspaceKey: wtKey,
          orcaRepoId: "repo-r23-alpha",
          kind: "repo",
          name: `r23-unsynced-${sfx}`,
          branch: "main",
          isMain: false,
          isArchived: false,
          agents: [{ orcaSessionId, agentType: "codex", state: "working", taskTitle: secretTitle, lastAssistantMessage: secretSaid }],
          lastActivityAt: new Date().toISOString(),
        },
        {
          workspaceKey: noIdWtKey,
          orcaRepoId: "repo-r23-alpha",
          kind: "repo",
          name: `r23-noid-${sfx}`,
          branch: "main",
          isMain: false,
          isArchived: false,
          agents: [{ orcaSessionId: null, agentType: "codex", state: "working", taskTitle: `${secretTitle}-noid`, lastAssistantMessage: `${secretSaid}-noid` }],
          lastActivityAt: new Date().toISOString(),
        },
      ],
      workers: [{
        dispatchId,
        workerState: "working",
        executorHostLabel: "local",
        workspaceKey: wtKey,
        orcaRepoId: "repo-r23-alpha",
        title: secretTitle,
        agent: "codex",
        orcaSessionId,
        lastSaid: secretSaid,
        startedAt: new Date().toISOString(),
      }],
    } as never, new Date());
    assert.equal(await db.orcaSession.count({ where: { orcaSessionId } }), 0, "前置条件：快照会话尚未入库");
    const workerRow = await db.orcaWorker.findUniqueOrThrow({ where: { dispatchId } });
    const { task } = await workerDirectRun("DEVELOPING", { remoteDispatchId: dispatchId });

    const memberDetail = await getLogicalProject(db, memberActor(), ids.logicalA);
    assert.equal(logicalAgents(memberDetail, wtKey).length, 0, "成员看不到未入库会话的 agent 快照");
    assert.equal(logicalAgents(memberDetail, noIdWtKey).length, 0, "成员看不到无会话标识的 agent 快照");
    assertNoSecrets(memberDetail, [secretTitle, secretSaid, orcaSessionId]);
    const memberList = await listLogicalProjects(db, memberActor());
    assert.equal(memberList.find((p) => p.id === ids.logicalA)?.activeAgentCount, 0);
    assertNoSecrets(await loadOrcaOverview(db, memberActor()), [secretTitle, secretSaid, orcaSessionId, dispatchId]);
    const memberAccess = await resolveV3Access(db, memberActor());
    assert.deepEqual(await filterVisibleWorkers(db, memberAccess, [workerRow]), []);
    const memberRun = await getTaskOrcaRun(db, memberActor(), task.id);
    assert.ok(memberRun);
    assert.equal(memberRun.execution?.lastSaid ?? null, null);
    assert.equal(memberRun.execution?.agent ?? null, null);
    assertNoSecrets(memberRun, [secretTitle, secretSaid, orcaSessionId]);

    const ownerDetailBefore = await getLogicalProject(db, ownerActor(), ids.logicalA);
    assert.equal(logicalAgents(ownerDetailBefore, wtKey)[0]?.lastSaid, secretSaid);
    assert.equal(logicalAgents(ownerDetailBefore, noIdWtKey)[0]?.lastSaid, `${secretSaid}-noid`);
    const ownerAccess = await resolveV3Access(db, ownerActor());
    assert.equal((await filterVisibleWorkers(db, ownerAccess, [workerRow])).length, 1);
    const ownerRunBefore = await getTaskOrcaRun(db, ownerActor(), task.id);
    assert.equal(ownerRunBefore?.execution?.lastSaid, secretSaid);

    const landed = await ownBotlessSession(orcaSessionId);
    const memberDetailPrivate = await getLogicalProject(db, memberActor(), ids.logicalA);
    assert.equal(logicalAgents(memberDetailPrivate, wtKey).length, 0, "私有会话落地后成员仍不可见");
    assert.deepEqual(await filterVisibleWorkers(db, await resolveV3Access(db, memberActor()), [workerRow]), []);
    assert.equal((await getTaskOrcaRun(db, memberActor(), task.id))?.execution?.lastSaid ?? null, null);

    await db.orcaSession.update({ where: { id: landed.id }, data: { sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner } });
    const memberDetailShared = await getLogicalProject(db, memberActor(), ids.logicalA);
    assert.equal(logicalAgents(memberDetailShared, wtKey)[0]?.lastSaid, secretSaid);
    assert.equal(logicalAgents(memberDetailShared, noIdWtKey).length, 0, "无标识快照仍只对节点所有者可见");
    assert.equal((await filterVisibleWorkers(db, await resolveV3Access(db, memberActor()), [workerRow])).length, 1);
    assert.equal((await getTaskOrcaRun(db, memberActor(), task.id))?.execution?.lastSaid, secretSaid);
  });
});

describe("R23-M1 unlink 先统一 404，再做拍板权限 403", () => {
  it("成员解除不可见会话关联与不存在关联同形 404；可见会话关联才进入 403", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const privateSession = await ownBotlessSession(`r23-unlink-private-${sfx}`);
    const sharedSession = await ownBotlessSession(`r23-unlink-shared-${sfx}`, ids.project);
    const task = await createTask();
    const hiddenLink = await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, sessionId: privateSession.id, source: "task_drawer", createdById: ids.owner } });
    const visibleLink = await db.orcaTaskLink.create({ data: { taskId: task.id, projectId: ids.project, botId: ids.botA, sessionId: sharedSession.id, source: "task_drawer", createdById: ids.owner } });
    const missingId = `r23-missing-link-${sfx}`;
    const auditCount = (entityId: string) => db.auditLog.count({ where: { action: "denied", userId: ids.member, entityType: "orca_task_link", entityId: entityId.slice(0, 64) } });

    const errHidden = await expectPluginError(unlinkOrcaTaskLink(db, memberActor(), hiddenLink.id), 404, "not_found");
    const errMissing = await expectPluginError(unlinkOrcaTaskLink(db, memberActor(), missingId), 404, "not_found");
    assert.equal(errHidden.message, "任务关联不存在");
    assert.equal(errMissing.message, errHidden.message);
    assert.equal(await auditCount(hiddenLink.id), 1);
    assert.equal(await auditCount(missingId), 1);
    assert.ok(await db.orcaTaskLink.findUnique({ where: { id: hiddenLink.id } }), "拒绝解除不删除关联行");

    const errVisible = await expectPluginError(unlinkOrcaTaskLink(db, memberActor(), visibleLink.id), 403, "forbidden");
    assert.match(errVisible.message, /仅项目管理员/);
    assert.equal(await auditCount(visibleLink.id), 1);
    assert.ok(await db.orcaTaskLink.findUnique({ where: { id: visibleLink.id } }));
  });
});

describe("R23-M2 私有来源会话不产生空的 source=run 虚拟关联", () => {
  it("成员即使持有负责 Bot 授权也看不到空关联；所有者与共享后的成员看到会话", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const session = await ownBotlessSession(`r23-run-source-${sfx}`);
    const { task } = await workerDirectRun("DEVELOPING", { sourceSessionId: session.id });
    assert.deepEqual(await listOrcaLinksForTask(db, memberActor(), task.id), []);
    await db.orcaBotGrant.create({ data: { botId: ids.botA, granteeUserId: ids.member, grantedById: ids.owner } });
    assert.deepEqual(await listOrcaLinksForTask(db, memberActor(), task.id), [], "Bot 授权不能打开独立私有来源会话");

    const ownerLinks = await listOrcaLinksForTask(db, ownerActor(), task.id);
    assert.equal(ownerLinks.length, 1);
    assert.equal(ownerLinks[0].source, "run");
    assert.equal(ownerLinks[0].sessionId, session.id);

    await db.orcaSession.update({ where: { id: session.id }, data: { sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner } });
    const memberLinks = await listOrcaLinksForTask(db, memberActor(), task.id);
    assert.equal(memberLinks.length, 1);
    assert.equal(memberLinks[0].sessionId, session.id);
  });
});

describe("R23-M3 会话可见性与 Bot 身份脱敏解耦", () => {
  it("共享到成员另一可见项目的无 Bot 会话 id 可透出，隐藏 Bot 身份仍脱敏", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const session = await ownBotlessSession(`r23-decoupled-${sfx}`, ids.projectB);
    await db.orcaSession.update({ where: { id: session.id }, data: { sharedAt: new Date(), sharedById: ids.owner } });
    const hiddenBot = await createForeignBot();
    const hiddenBotName = hiddenBot.name;
    const { task, run } = await workerDirectRun("DEVELOPING", {
      planSessionId: session.id,
      devSessionId: session.id,
      qaSessionId: session.id,
      sourceSessionId: session.id,
    });
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { assignedBotId: hiddenBot.id } });
    await db.taskOrcaEvent.create({ data: { runId: run.id, kind: "status_note", title: "R23 隐藏 Bot 事件", relatedSessionId: session.id, actorBotId: hiddenBot.id, actorBotName: hiddenBotName } });
    const linkTask = await createTask();
    await db.orcaTaskLink.create({ data: { taskId: linkTask.id, projectId: ids.project, botId: hiddenBot.id, sessionId: session.id, source: "task_drawer", createdById: ids.owner } });

    assert.ok((await resolveV3Access(db, memberActor())).projectIds.has(ids.projectB), "projectB 经共享会话计入成员可见项目");
    assert.ok(await getSessionDetail(db, memberActor(), session.id), "成员可经 projectB 共享打开无 Bot 会话详情");
    const dto = await getTaskOrcaRun(db, memberActor(), task.id);
    assert.ok(dto);
    assert.equal(dto.planSessionId, session.id);
    assert.equal(dto.devSessionId, session.id);
    assert.equal(dto.qaSessionId, session.id);
    assert.equal(dto.sourceSessionId, session.id);
    assert.equal(dto.events.find((e) => e.title === "R23 隐藏 Bot 事件")?.relatedSessionId, session.id);
    assert.equal(dto.assignedBotId, "");
    assert.equal(dto.assignedBot?.name, "Orca Bot");
    assertNoSecrets(dto, [hiddenBotName, hiddenBot.id]);

    const logical = await loadLogicalProjectTasks(db, memberActor(), ids.logicalA);
    for (const taskId of [task.id, linkTask.id]) {
      const row = logical.tasks.find((t) => t.id === taskId);
      assert.equal(row?.botLink?.sessionId, session.id);
      assert.equal(row?.botLink?.botId, null);
      assert.equal(row?.botLink?.botName, null);
      assert.equal(row?.botLink?.sessionHref, `/orca?tab=overview&session=${session.id}`);
    }

    const privateSession = await ownBotlessSession(`r23-decoupled-private-${sfx}`);
    const negative = await workerDirectRun("DEVELOPING", { planSessionId: privateSession.id, devSessionId: privateSession.id, qaSessionId: privateSession.id, sourceSessionId: privateSession.id });
    await db.taskOrcaRun.update({ where: { id: negative.run.id }, data: { assignedBotId: hiddenBot.id } });
    await db.taskOrcaEvent.create({ data: { runId: negative.run.id, kind: "status_note", title: "R23 私有会话事件", relatedSessionId: privateSession.id, actorBotId: hiddenBot.id, actorBotName: hiddenBotName } });
    const negativeLinkTask = await createTask();
    await db.orcaTaskLink.create({ data: { taskId: negativeLinkTask.id, projectId: ids.project, botId: hiddenBot.id, sessionId: privateSession.id, source: "task_drawer", createdById: ids.owner } });
    const negativeDto = await getTaskOrcaRun(db, memberActor(), negative.task.id);
    assert.equal(negativeDto?.planSessionId ?? null, null);
    assert.equal(negativeDto?.devSessionId ?? null, null);
    assert.equal(negativeDto?.qaSessionId ?? null, null);
    assert.equal(negativeDto?.sourceSessionId ?? null, null);
    assert.equal(negativeDto?.events.find((e) => e.title === "R23 私有会话事件")?.relatedSessionId ?? null, null);
    const negativeLogical = await loadLogicalProjectTasks(db, memberActor(), ids.logicalA);
    for (const taskId of [negative.task.id, negativeLinkTask.id]) {
      const row = negativeLogical.tasks.find((t) => t.id === taskId);
      assert.equal(row?.botLink?.sessionId ?? null, null);
    }
  });
});

describe("R23-M4 停止指令回执不跨轮次触碰运行，也不推进阶段", () => {
  type RunReceiptSnapshot = { status: string; statusText: string | null; checkpointJson: string | null; remoteDispatchId: string | null };
  const runReceiptSnapshot = async (runId: string): Promise<RunReceiptSnapshot> => {
    const row = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: runId }, select: { status: true, statusText: true, checkpointJson: true, remoteDispatchId: true } });
    return row;
  };
  const eventCount = (runId: string) => db.taskOrcaEvent.count({ where: { runId } });

  it("legacy 无 token 停止指令在新轮次只更新自身 lease / checkpoint，run 与事件零变化", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const dispatchId = `r23-stop-legacy-dispatch-${sfx}`;
    const { task, run } = await workerDirectRun("FAILED", { remoteDispatchId: dispatchId, statusText: `round-a-${sfx}` });
    const legacy = await insertCommand({
      taskId: task.id,
      commandType: "task.cancel_requested",
      payload: { runId: run.id, taskId: task.id, remoteDispatchId: dispatchId },
      status: "CLAIMED",
    });
    await dispatchFresh(task.id, "WORKER_DIRECT", ids.botA, "DIRECT_DEVELOP", true);
    const newRound = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: task.id } });
    assert.equal(newRound.status, "QUEUED");
    const newToken = roundTokenOf(newRound);
    const before = await runReceiptSnapshot(newRound.id);
    const eventsBefore = await eventCount(newRound.id);

    await reportBridgeCommandProgress(db, { id: ids.nodeA }, legacy.id, { leaseMs: 60_000 });
    let after = await runReceiptSnapshot(newRound.id);
    assert.deepEqual(after, before);
    assert.equal(await eventCount(newRound.id), eventsBefore);
    let cmdRow = await db.orcaCommand.findUniqueOrThrow({ where: { id: legacy.id } });
    assert.equal(cmdRow.status, "RUNNING");
    assert.ok(cmdRow.claimLeaseUntil);
    assert.ok(cmdRow.lastProgressAt);

    await reportBridgeCommandProgress(db, { id: ids.nodeA }, legacy.id, {
      phaseStatus: "DEVELOPING",
      statusText: `legacy-progress-${sfx}`,
      checkpoint: { note: `legacy-checkpoint-${sfx}` },
      remoteDispatchId: `forged-dispatch-${sfx}`,
    });
    after = await runReceiptSnapshot(newRound.id);
    assert.deepEqual(after, before, "旧轮次停止进度不得改 run 状态 / checkpoint / remoteDispatchId");
    assert.equal(await eventCount(newRound.id), eventsBefore);
    cmdRow = await db.orcaCommand.findUniqueOrThrow({ where: { id: legacy.id } });
    assert.ok(cmdRow.checkpointJson?.includes(`legacy-checkpoint-${sfx}`));
    assert.equal(cmdRow.checkpointJson?.includes(newToken) ?? false, false, "指令 checkpoint 不得注入新轮次 roundToken");

    await completeBridgeCommand(db, { id: ids.nodeA }, legacy.id, { stopped: true, worktreeRemains: false });
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: legacy.id } })).status, "SUCCEEDED");
    assert.deepEqual(await runReceiptSnapshot(newRound.id), before);
    assert.equal(await eventCount(newRound.id), eventsBefore);

    const legacyFail = await insertCommand({
      taskId: task.id,
      commandType: "task.cancel_requested",
      payload: { runId: newRound.id, taskId: task.id, remoteDispatchId: dispatchId },
      status: "CLAIMED",
    });
    await failBridgeCommand(db, { id: ids.nodeA }, legacyFail.id, { error: "legacy stop failed" });
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: legacyFail.id } })).status, "FAILED");
    assert.deepEqual(await runReceiptSnapshot(newRound.id), before);
    assert.equal(await eventCount(newRound.id), eventsBefore);
  });

  it("对照：同轮真实停止指令完成后仍写「远端 Worker 已停止」事件", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const dispatchId = `r23-stop-control-dispatch-${sfx}`;
    const { task, run } = await workerDirectRun("DEVELOPING", { remoteDispatchId: dispatchId });
    await cancelOrcaRun(db, ownerActor(), task.id, { wakeFetch: wakeOk });
    const canceled = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(canceled.status, "CANCELED");
    const stop = await db.orcaCommand.findFirstOrThrow({ where: { taskId: task.id, commandType: "task.cancel_requested" } });
    await db.orcaCommand.update({ where: { id: stop.id }, data: { status: "CLAIMED", claimLeaseUntil: new Date(Date.now() + 60_000) } });
    const before = await runReceiptSnapshot(run.id);
    const eventsBefore = await eventCount(run.id);
    await reportBridgeCommandProgress(db, { id: ids.nodeA }, stop.id, { phaseStatus: "DEVELOPING", statusText: "stop progress" });
    assert.deepEqual(await runReceiptSnapshot(run.id), before, "停止进度即使同轮也不推进已中止运行");
    await completeBridgeCommand(db, { id: ids.nodeA }, stop.id, { stopped: true, worktreeRemains: false });
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: stop.id } })).status, "SUCCEEDED");
    assert.deepEqual(await runReceiptSnapshot(run.id), before);
    const events = await db.taskOrcaEvent.findMany({ where: { runId: run.id }, select: { title: true } });
    assert.equal(events.length, eventsBefore + 1);
    assert.ok(events.some((e) => e.title === "远端 Worker 已停止"));
  });
});

describe("R23-M5 convertSessionToTask 在写锁内复查完整入口", () => {
  const convertInput = () => ({ projectId: ids.project, title: `R23 转任务 ${Math.random().toString(36).slice(2, 8)}`, autoDispatch: true });
  const writeCounts = async () => ({
    tasks: await db.task.count({ where: { projectId: ids.project } }),
    runs: await db.taskOrcaRun.count(),
    commands: await db.orcaCommand.count(),
  });
  const restoreOwner = () => syncActorRole(db, ownerActor());

  it("beforeCommit 撤销全部 Orca 权限：403 forbidden 且任务 / 运行 / 指令 / 虚拟用户零副作用", async () => {
    const session = await ownBotlessSession(`r23-convert-revoke-${Math.random().toString(36).slice(2, 8)}`);
    const beforeCounts = await writeCounts();
    const beforeVirtual = await virtualUserSnapshot(ids.botA);
    const auditsBefore = await deniedAuditCount();
    await expectPluginError(convertSessionToTask(db, ownerActor(), session.id, convertInput(), {
      wakeFetch: wakeOk,
      beforeCommit: async () => { await syncActorRole(db, actorOf("owner", ["pms:view"], "ALL")); },
    }), 403, "forbidden");
    assert.deepEqual(await writeCounts(), beforeCounts);
    assert.deepEqual(await virtualUserSnapshot(ids.botA), beforeVirtual);
    assert.ok((await deniedAuditCount()) > auditsBefore);
    await restoreOwner();
  });

  it("beforeCommit 只撤销 orca:dispatch：派单意图被拒绝，整事务回滚并写审计", async () => {
    await restoreOwner();
    const session = await ownBotlessSession(`r23-convert-nodispatch-${Math.random().toString(36).slice(2, 8)}`);
    const beforeCounts = await writeCounts();
    const beforeVirtual = await virtualUserSnapshot(ids.botA);
    const auditsBefore = await deniedAuditCount();
    await expectPluginError(convertSessionToTask(db, ownerActor(), session.id, convertInput(), {
      wakeFetch: wakeOk,
      beforeCommit: async () => { await syncActorRole(db, actorOf("owner", ["pms:view", "orca:view"], "ALL")); },
    }), 403, "forbidden");
    assert.deepEqual(await writeCounts(), beforeCounts);
    assert.deepEqual(await virtualUserSnapshot(ids.botA), beforeVirtual);
    assert.ok((await deniedAuditCount()) > auditsBefore);
    await restoreOwner();
  });

  it("beforeCommit 停用 Orca 插件：403 plugin_disabled，整事务回滚并写审计", async () => {
    await restoreOwner();
    const session = await ownBotlessSession(`r23-convert-plugin-${Math.random().toString(36).slice(2, 8)}`);
    const beforeCounts = await writeCounts();
    const beforeVirtual = await virtualUserSnapshot(ids.botA);
    const auditsBefore = await deniedAuditCount();
    try {
      await expectPluginError(convertSessionToTask(db, ownerActor(), session.id, convertInput(), {
        wakeFetch: wakeOk,
        beforeCommit: async () => { await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } }); },
      }), 403, "plugin_disabled");
    } finally {
      await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
    }
    assert.deepEqual(await writeCounts(), beforeCounts);
    assert.deepEqual(await virtualUserSnapshot(ids.botA), beforeVirtual);
    assert.ok((await deniedAuditCount()) > auditsBefore);
    await restoreOwner();
  });
});

describe("R23-M6 denied 审计经串行写事务落库，绝不落入他人未提交事务", () => {
  function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
  }

  /** 事务保持打开的时间按数据库往返计，不按毫秒：审计若绕过串行事务直写同一连接，这些往返之内必已落进本事务，随后被一并回滚。 */
  async function roundTrips(tx: Pick<typeof db, "auditLog">) {
    for (let i = 0; i < 20; i += 1) await tx.auditLog.count();
  }

  it("deferral flush 排队等待并发事务回滚后独立提交；probe 随回滚消失", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const markerA = `r23-m6-a-${sfx}`;
    const markerB = `r23-m6-b-${sfx}`;
    const aRolledBack = deferred();
    const bInTx = deferred();
    const aPromise = withDeferredDeniedAudits(db, async () => {
      try {
        await runSqliteImmediateTx(db, async (tx) => {
          await recordOrcaDeniedAudit(tx, memberActor(), "orca_task_run", markerA, "R23 M6 deferred probe");
          throw new OrcaPluginError(403, "forbidden", "x");
        });
      } finally {
        aRolledBack.resolve();
        await bInTx.promise;
      }
    });
    await aRolledBack.promise;
    const bPromise = runSqliteImmediateTx(db, async (tx) => {
      await tx.auditLog.create({ data: { entityType: "r23_probe", entityId: markerB, action: "probe" } });
      bInTx.resolve();
      await roundTrips(tx);
      throw new Error("B rollback");
    });
    const [aResult, bResult] = await Promise.allSettled([aPromise, bPromise]);
    assert.equal(aResult.status, "rejected");
    assert.equal(bResult.status, "rejected");
    assert.equal(await db.auditLog.count({ where: { action: "denied", entityType: "orca_task_run", entityId: markerA } }), 1);
    assert.equal(await db.auditLog.count({ where: { entityType: "r23_probe", entityId: markerB, action: "probe" } }), 0);
  });

  it("根客户端 recordOrcaDeniedAudit 在他人事务打开时也等待自己的串行事务提交", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const markerA = `r23-m6-root-a-${sfx}`;
    const markerB = `r23-m6-root-b-${sfx}`;
    const bInTx = deferred();
    const bPromise = runSqliteImmediateTx(db, async (tx) => {
      await tx.auditLog.create({ data: { entityType: "r23_probe", entityId: markerB, action: "probe" } });
      bInTx.resolve();
      await roundTrips(tx);
      throw new Error("B rollback");
    });
    await bInTx.promise;
    await recordOrcaDeniedAudit(db, memberActor(), "orca_task_run", markerA, "R23 M6 root probe");
    await assert.rejects(bPromise);
    assert.equal(await db.auditLog.count({ where: { action: "denied", entityType: "orca_task_run", entityId: markerA } }), 1);
    assert.equal(await db.auditLog.count({ where: { entityType: "r23_probe", entityId: markerB, action: "probe" } }), 0);
  });
});

describe("R23-M7 写锁前删除重建绑定：409 run_changed + denied 审计", () => {
  it("重创建同 repoId 绑定仍视为运行变更，派单零副作用", async () => {
    const task = await createTask();
    const binding = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: ids.project, repoId: ids.repoA } });
    const beforeVirtual = await virtualUserSnapshot(ids.botA);
    const auditsBefore = await deniedAuditCount();
    await expectPluginError(dispatchTaskToOrca(db, ownerActor(), {
      taskId: task.id,
      workMode: "WORKER_DIRECT",
      assignedBotId: ids.botA,
      executionMode: "PLAN_FIRST",
      startNow: true,
    }, {
      wakeFetch: wakeOk,
      beforeCommit: async () => {
        await db.projectOrcaBinding.delete({ where: { id: binding.id } });
        await db.projectOrcaBinding.create({
          data: {
            projectId: binding.projectId,
            repoId: binding.repoId,
            isPrimary: binding.isPrimary,
            targetBranch: binding.targetBranch,
            enableQaReview: binding.enableQaReview,
            triggerStatus: binding.triggerStatus,
            defaultExecutionMode: binding.defaultExecutionMode,
            autoPostMergeBotId: binding.autoPostMergeBotId,
            syncDualRemotes: binding.syncDualRemotes,
            wakeWebhookUrlEncrypted: binding.wakeWebhookUrlEncrypted,
            orcaProjectRefId: binding.orcaProjectRefId,
            defaultHostSetupId: binding.defaultHostSetupId,
            hostPolicy: binding.hostPolicy,
            defaultWorkMode: binding.defaultWorkMode,
            leadBotId: binding.leadBotId,
            pushRemoteName: binding.pushRemoteName,
            qaAgent: binding.qaAgent,
            qaModel: binding.qaModel,
            createdById: binding.createdById,
          },
        });
      },
    }), 409, "run_changed");
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await commandCount(task.id), 0);
    assert.deepEqual(await virtualUserSnapshot(ids.botA), beforeVirtual);
    assert.equal((await db.task.findUniqueOrThrow({ where: { id: task.id } })).assigneeId, null);
    assert.equal(await deniedAuditCount(), auditsBefore + 1);
  });
});

describe("R23-m1 cancel 先比较轮次，再判断已合并", () => {
  it("写锁前重派并置 MERGED：旧轮次中止返回 run_changed 且不触碰新轮次指令", async () => {
    const { task, run } = await workerDirectRun("FAILED", { remoteDispatchId: `r23-cancel-order-${Math.random().toString(36).slice(2, 8)}` });
    const oldToken = roundTokenOf(run);
    let postRaceCommands: { id: string; status: string }[] = [];
    await expectPluginError(cancelOrcaRun(db, ownerActor(), task.id, {
      wakeFetch: wakeOk,
      beforeCommit: async () => {
        await dispatchFresh(task.id, "WORKER_DIRECT", ids.botA, "DIRECT_DEVELOP", true);
        const raced = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: task.id } });
        assert.notEqual(roundTokenOf(raced), oldToken);
        await db.taskOrcaRun.update({ where: { id: raced.id }, data: { status: "MERGED", statusUpdatedAt: new Date() } });
        postRaceCommands = await db.orcaCommand.findMany({ where: { taskId: task.id }, select: { id: true, status: true } });
      },
    }), 409, "run_changed");
    const finalRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: task.id } });
    assert.equal(finalRun.status, "MERGED");
    assert.equal(await commandCount(task.id, "task.cancel_requested"), 0);
    const finalCommands = await db.orcaCommand.findMany({ where: { taskId: task.id }, select: { id: true, status: true } });
    assert.deepEqual(finalCommands, postRaceCommands, "旧轮次中止不得取消或改派新轮次指令");
  });
});
