// OA × Orca v5 Phase 1 QA round-24：同源会话快照 ACL、转任务写锁内重取脱敏、QA 会话关联与 side command 运行字段写白名单回归。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import { loadFailClosedHiddenWorkerDispatchIds } from "@/lib/orca/v3/session-link";
import { getTaskOrcaRun } from "@/lib/orca/task-loop";
import { convertSessionToTask } from "@/lib/orca/session-chat";
import { loadLogicalProjectTasks } from "@/lib/orca/v3/project-tasks";
import { failBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { taskRunProgressWrites } from "@/lib/orca/run-write-policy";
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
      name: "R24OwnerNode",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [{
      orcaRepoId: "repo-r24-alpha",
      orcaProjectId: "github:acme/r24-alpha",
      displayName: "r24-alpha",
      kind: "git",
      localPath: "/private/r24-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r24-alpha.git" }],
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
      orcaBotId: "bot-r24-alpha",
      name: "R24AlphaBot",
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
      orcaSessionId: "home-r24-alpha",
      sessionKind: "bot_chat",
      orcaBotId: "bot-r24-alpha",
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
    data: { projectId: ids.project, no, title: `R24 任务 ${no}`, reporterId, status: "TODO" },
  });
}

async function createRun(status = "DEVELOPING", extra: Record<string, unknown> = {}) {
  const task = await createTask();
  const roundToken = `r24-round-${task.id}`;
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

const jsonOf = (value: unknown) => JSON.stringify(value);
const assertNoSecrets = (value: unknown, secrets: readonly string[]) => {
  const json = jsonOf(value);
  for (const secret of secrets) assert.equal(json.includes(secret), false, `不得泄露 ${secret}`);
};
const occurrencesCaseInsensitive = (value: string, needle: string) => value.toLowerCase().split(needle.toLowerCase()).length - 1;

type LogicalDetailView = { setups: { worktrees: { workspaceKey: string; agents: { lastSaid: string | null; tool: string | null }[] }[] }[] };
const logicalAgents = (detail: unknown, workspaceKey: string) =>
  ((detail as LogicalDetailView).setups.flatMap((s) => s.worktrees).find((w) => w.workspaceKey === workspaceKey)?.agents ?? []);

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r24-${suffix}`, name: "qa-r24", permissions: "[]", permVersion: 1 } });
  for (const key of ["owner", "userB", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r24-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, ownerActor());
  await syncActorRole(db, memberActor());

  const nodeA = await db.orcaBridgeNode.create({
    data: { name: "R24OwnerNode", tokenHash: `qa-r24-a-${suffix}`, tokenPrefix: `oa_qa_r24_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.owner },
  });
  ids.nodeA = nodeA.id;
  await ingestBridgeSyncV3(db, nodeA, inventoryPayload(`inst-r24-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-r24-alpha" } });
  ids.setupA = setup.id;
  ids.instanceA = setup.instanceId;
  ids.logicalA = setup.projectId!;
  ids.repoA = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r24-alpha" } });
  ids.botA = botA.id;
  ids.hostA = botA.hostId;
  await db.orcaBot.update({ where: { id: ids.botA }, data: { roleTag: "coordinator", ownerUserId: ids.owner } });

  const nodeB = await db.orcaBridgeNode.create({
    data: { name: "R24ForeignNode", tokenHash: `qa-r24-b-${suffix}`, tokenPrefix: `oa_qa_r24b_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ids.userB },
  });
  ids.nodeB = nodeB.id;
  ids.hostB = (await db.orcaHost.create({ data: { hostKey: `${nodeB.id}:local`, nodeId: nodeB.id, orcaHostId: "local", name: "R24ForeignHost" } })).id;
  ids.instanceB = (await db.orcaInstance.create({ data: { installationId: `inst-r24-b-${suffix}`, nodeId: nodeB.id, legacyHostId: ids.hostB, name: "R24ForeignInstance" } })).id;

  const project = await db.project.create({
    data: {
      code: `QAR24${suffix}`.toUpperCase().slice(0, 20),
      name: "QA Round24 项目",
      ownerId: ids.owner,
      status: "ACTIVE",
      members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "member" }] },
    },
  });
  ids.project = project.id;
  ids.projectB = (await db.project.create({
    data: { code: `QAR24B${suffix}`.toUpperCase().slice(0, 20), name: "QA Round24 共享项目B", ownerId: ids.owner, status: "ACTIVE", members: { create: [{ userId: ids.owner, role: "owner" }, { userId: ids.member, role: "member" }] } },
  })).id;
  ids.projectInvisible = (await db.project.create({
    data: { code: `QAR24X${suffix}`.toUpperCase().slice(0, 20), name: "QA Round24 不可见项目", ownerId: ids.userB, status: "ACTIVE", members: { create: [{ userId: ids.userB, role: "owner" }] } },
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
      createdById: ids.owner,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botA, isPrimary: true, createdById: ids.owner } });
});

after(async () => {
  await db.$disconnect();
});

async function createWorktree(workspaceKey: string, agents: unknown[]) {
  return db.orcaWorktree.create({
    data: {
      instanceId: ids.instanceA,
      hostSetupId: ids.setupA,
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

describe("R24-B1 跨节点原始会话 id 碰撞不能为异源快照担保", () => {
  it("成员忽略节点 B 的同 raw id 行；节点 A 所有者回退可见；节点 A 同源行 / legacy 行恢复成员投影", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const rawSession = `r24-collision-${sfx}`;
    const dispatchId = `r24-collision-dispatch-${sfx}`;
    const workspaceKey = `r24-collision-wt-${sfx}`;
    const secretTool = `R24_SECRET_TOOL_${sfx}`;
    const secretSaid = `R24_SECRET_SAID_${sfx}`;
    const foreignRow = await db.orcaSession.create({
      data: { sessionKey: `r24-b-${rawSession}`, orcaSessionId: rawSession, sessionKind: "worker_dispatch", hostId: ids.hostB, instanceId: ids.instanceB, botId: null, title: "节点B同源会话", state: "working", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.userB },
    });
    await createWorktree(workspaceKey, [{ orcaSessionId: rawSession, agentType: "codex", state: "working", toolName: secretTool, lastAssistantMessage: secretSaid }]);
    const worker = await db.orcaWorker.create({
      data: { dispatchId, originInstanceId: ids.instanceA, executorInstanceId: ids.instanceA, hostSetupId: ids.setupA, workspaceKey, title: `worker-${sfx}`, agent: "codex", state: "working", orcaSessionId: rawSession, lastSaid: secretSaid, startedAt: new Date() },
    });
    const { task } = await createRun("DEVELOPING", { remoteDispatchId: dispatchId });

    const assertMemberHidden = async (label: string) => {
      const detail = await getLogicalProject(db, memberActor(), ids.logicalA);
      assert.equal(logicalAgents(detail, workspaceKey).length, 0, label);
      assertNoSecrets(detail, [secretTool, secretSaid]);
      assert.equal((await listLogicalProjects(db, memberActor())).find((p) => p.id === ids.logicalA)?.activeAgentCount, 0);
      const overview = await loadOrcaOverview(db, memberActor());
      assert.equal((overview.activeAgents as { workspaceKey?: string }[]).some((a) => a.workspaceKey === workspaceKey), false);
      assertNoSecrets(overview, [secretTool, secretSaid]);
      const run = await getTaskOrcaRun(db, memberActor(), task.id);
      assert.equal(run?.execution?.agent ?? null, null);
      assert.equal(run?.execution?.lastSaid ?? null, null);
      assert.equal(run?.execution?.currentTool ?? null, null);
      assertNoSecrets(run, [secretTool, secretSaid]);
      assert.deepEqual(await filterVisibleWorkers(db, await resolveV3Access(db, memberActor()), [worker]), []);
      assert.equal((await loadFailClosedHiddenWorkerDispatchIds(db, [worker], { userId: ids.member, sharedProjectIds: new Set([ids.project]) })).has(dispatchId), true);
    };
    await assertMemberHidden("instanceId 指向节点 B 的行不得担保节点 A 快照");

    await db.orcaSession.update({ where: { id: foreignRow.id }, data: { instanceId: null } });
    await assertMemberHidden("节点 B legacy 行同样不得担保节点 A 快照");

    const ownerDetail = await getLogicalProject(db, ownerActor(), ids.logicalA);
    assert.equal(logicalAgents(ownerDetail, workspaceKey)[0]?.lastSaid, secretSaid);
    assert.equal(logicalAgents(ownerDetail, workspaceKey)[0]?.tool, secretTool);
    assert.equal((await listLogicalProjects(db, ownerActor())).find((p) => p.id === ids.logicalA)?.activeAgentCount, 1);
    const ownerRun = await getTaskOrcaRun(db, ownerActor(), task.id);
    assert.equal(ownerRun?.execution?.agent, "codex");
    assert.equal(ownerRun?.execution?.lastSaid, secretSaid);

    await db.orcaSession.update({ where: { id: foreignRow.id }, data: { sharedProjectId: null } });
    await assertMemberHidden("节点 B 私有行既不得担保也不得否认节点 A 快照");
    const privateForeignOwnerDetail = await getLogicalProject(db, ownerActor(), ids.logicalA);
    assert.equal(logicalAgents(privateForeignOwnerDetail, workspaceKey)[0]?.lastSaid, secretSaid);
    assert.equal((await listLogicalProjects(db, ownerActor())).find((p) => p.id === ids.logicalA)?.activeAgentCount, 1);
    assert.equal((await getTaskOrcaRun(db, ownerActor(), task.id))?.execution?.lastSaid, secretSaid);
    assert.equal((await filterVisibleWorkers(db, await resolveV3Access(db, ownerActor()), [worker])).length, 1);
    await db.orcaSession.update({ where: { id: foreignRow.id }, data: { sharedProjectId: ids.project } });

    const ownRow = await db.orcaSession.create({
      data: { sessionKey: `r24-a-${rawSession}`, orcaSessionId: rawSession, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "节点A同源会话", state: "working", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner },
    });
    assert.equal(logicalAgents(await getLogicalProject(db, memberActor(), ids.logicalA), workspaceKey)[0]?.lastSaid, secretSaid);
    assert.equal((await filterVisibleWorkers(db, await resolveV3Access(db, memberActor()), [worker])).length, 1);
    assert.equal((await getTaskOrcaRun(db, memberActor(), task.id))?.execution?.lastSaid, secretSaid);

    await db.orcaSession.update({ where: { id: ownRow.id }, data: { instanceId: null } });
    assert.equal(logicalAgents(await getLogicalProject(db, memberActor(), ids.logicalA), workspaceKey)[0]?.lastSaid, secretSaid, "节点 A legacy 行也可担保同节点快照");
    assert.equal((await filterVisibleWorkers(db, await resolveV3Access(db, memberActor()), [worker])).length, 1);
  });
});

describe("R24-B1 currentTool 只取 Worker 自身会话的 agent", () => {
  it("无 id 与其它会话 id 的 agent 对成员和所有者都不可用；匹配会话的第一个 agent 兜底", async () => {
    const sfx = Math.random().toString(36).slice(2, 9);
    const rawSession = `r24-tool-${sfx}`;
    const otherSession = `r24-other-${sfx}`;
    const workspaceKey = `r24-tool-wt-${sfx}`;
    const dispatchId = `r24-tool-dispatch-${sfx}`;
    await db.orcaSession.create({
      data: { sessionKey: `r24-tool-row-${sfx}`, orcaSessionId: rawSession, sessionKind: "worker_dispatch", hostId: ids.hostA, instanceId: ids.instanceA, botId: null, title: "可共享会话", state: "working", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.owner },
    });
    const wt = await createWorktree(workspaceKey, [
      { state: "working", toolName: "IdlessPrivateTool" },
      { orcaSessionId: otherSession, state: "working", toolName: "OtherSessionTool" },
      { orcaSessionId: rawSession, state: "waiting", toolName: "VisibleTool" },
    ]);
    await db.orcaWorker.create({
      data: { dispatchId, originInstanceId: ids.instanceA, executorInstanceId: ids.instanceA, hostSetupId: ids.setupA, workspaceKey, title: `tool-worker-${sfx}`, agent: "codex", state: "working", orcaSessionId: rawSession, lastSaid: "neutral", startedAt: new Date() },
    });
    const { task } = await createRun("DEVELOPING", { remoteDispatchId: dispatchId });

    assert.equal((await getTaskOrcaRun(db, memberActor(), task.id))?.execution?.currentTool, "VisibleTool");
    assert.equal((await getTaskOrcaRun(db, ownerActor(), task.id))?.execution?.currentTool, "VisibleTool");

    await db.orcaWorktree.update({
      where: { id: wt.id },
      data: { agentsJson: JSON.stringify([
        { state: "working", toolName: "IdlessPrivateTool" },
        { orcaSessionId: otherSession, state: "working", toolName: "OtherSessionTool" },
      ]) },
    });
    const memberRun = await getTaskOrcaRun(db, memberActor(), task.id);
    const ownerRun = await getTaskOrcaRun(db, ownerActor(), task.id);
    assert.equal(memberRun?.execution?.currentTool ?? null, null);
    assert.equal(ownerRun?.execution?.currentTool ?? null, null);
    assertNoSecrets(memberRun, ["IdlessPrivateTool", "OtherSessionTool"]);
    assertNoSecrets(ownerRun, ["IdlessPrivateTool", "OtherSessionTool"]);
  });
});

describe("R24-B2 convertSessionToTask 只持久化写锁内重新脱敏的内容", () => {
  async function secretBotSession(name: string, mount: boolean, granteeKey = "member") {
    const bot = await db.orcaBot.create({
      data: { botKey: `r24-secret-key-${name}-${suffix}`, hostId: ids.hostB, orcaBotId: `r24-secret-orca-${name}`, name, agent: "codex", specialty: "秘密", instanceId: ids.instanceB, roleTag: "general", ownerUserId: ids.userB },
    });
    if (mount) await db.projectOrcaBot.create({ data: { projectId: ids.project, botId: bot.id, isPrimary: false, createdById: ids.userB } });
    const session = await db.orcaSession.create({
      data: { sessionKey: `r24-secret-session-${name}-${suffix}`, orcaSessionId: `r24-secret-orca-session-${name}`, sessionKind: "bot_chat", hostId: ids.hostB, instanceId: ids.instanceB, botId: bot.id, title: `请 ${name} 检查方案`, state: "working", sharedProjectId: ids.project, sharedAt: new Date(), sharedById: ids.userB },
    });
    await db.orcaSessionEntry.create({ data: { sessionId: session.id, seq: 1, fingerprint: `fp-${name}`, kind: "message", role: "assistant", content: `${name} 的私有结论` } });
    const grant = await db.orcaBotGrant.create({ data: { botId: bot.id, granteeUserId: ids[granteeKey], grantedById: ids.userB } });
    return { bot, session, grant };
  }

  it("beforeCommit 撤销授权后标题 / 描述 / 审计 0 次出现 Bot 名；未撤销对照仍包含", async () => {
    const botName = `R24SecretBot${suffix}`;
    const { session, grant } = await secretBotSession(botName, false);
    const inputTitle = `让 ${botName} 继续`;
    const converted = await convertSessionToTask(db, memberActor(), session.id, { projectId: ids.project, title: inputTitle, autoDispatch: true }, {
      wakeFetch: wakeOk,
      beforeCommit: async () => { await db.orcaBotGrant.delete({ where: { id: grant.id } }); },
    });
    const task = await db.task.findUniqueOrThrow({ where: { id: converted.taskId } });
    assert.equal(occurrencesCaseInsensitive(task.title, botName), 0);
    assert.equal(occurrencesCaseInsensitive(task.description ?? "", botName), 0);
    assert.ok(task.title.trim().length > 0);
    assert.ok((task.description ?? "").trim().length > 0);
    assert.ok((task.description ?? "").includes("来源 Orca 会话"));
    const audits = await db.auditLog.findMany({ where: { entityType: "orca_session", entityId: session.id, action: "convert_to_task" }, select: { detail: true } });
    assert.ok(audits.length > 0);
    assert.equal(occurrencesCaseInsensitive(audits.map((a) => a.detail ?? "").join("\n"), botName), 0);

    const controlName = `R24ControlBot${suffix}`;
    const control = await secretBotSession(controlName, false);
    const controlResult = await convertSessionToTask(db, memberActor(), control.session.id, { projectId: ids.project, title: `控制 ${controlName}`, autoDispatch: true }, { wakeFetch: wakeOk });
    const controlTask = await db.task.findUniqueOrThrow({ where: { id: controlResult.taskId } });
    assert.ok((controlTask.description ?? "").toLowerCase().includes(controlName.toLowerCase()));
  });

  it("指定已挂载 Bot 且 beforeCommit 撤销授权：403 bot_not_mounted、无任务且有 denied 审计", async () => {
    const botName = `R24DeniedBot${suffix}`;
    const { bot, session, grant } = await secretBotSession(botName, true, "owner");
    const beforeTasks = await db.task.count({ where: { projectId: ids.project } });
    const beforeDenied = await db.auditLog.count({ where: { action: "denied", userId: ids.owner, entityType: "orca_task_run", entityId: ids.project } });
    const err = await expectPluginError(convertSessionToTask(db, ownerActor(), session.id, { projectId: ids.project, title: "403 variant", assignedBotId: bot.id, autoDispatch: true }, {
      wakeFetch: wakeOk,
      beforeCommit: async () => { await db.orcaBotGrant.delete({ where: { id: grant.id } }); },
    }), 403, "bot_not_mounted");
    assert.match(err.message, /未挂载|无权/);
    assert.equal(await db.task.count({ where: { projectId: ids.project } }), beforeTasks);
    assert.ok((await db.auditLog.count({ where: { action: "denied", userId: ids.owner, entityType: "orca_task_run", entityId: ids.project } })) > beforeDenied);
  });
});

describe("R24-M1 plan / dev / qa 会话字段互不串用", () => {
  it("三个运行分别只透出对应阶段 id；逻辑项目任务取第一个可见阶段；不可见 QA 共享项目两侧均为 null", async () => {
    const sfx = Math.random().toString(36).slice(2, 8);
    const makeSession = async (key: string, projectId: string) => db.orcaSession.create({
      data: { sessionKey: `r24-stage-${key}-${sfx}`, orcaSessionId: `r24-stage-orca-${key}-${sfx}`, sessionKind: "worker_dispatch", hostId: ids.hostB, instanceId: ids.instanceB, botId: null, title: `stage ${key}`, state: "working", sharedProjectId: projectId, sharedAt: new Date(), sharedById: ids.userB },
    });
    const planSession = await makeSession("plan", ids.projectB);
    const devSession = await makeSession("dev", ids.projectB);
    const qaSession = await makeSession("qa", ids.projectB);
    const hiddenQa = await makeSession("qa-hidden", ids.projectInvisible);
    const planRun = await createRun("PLANNING", { planSessionId: planSession.id });
    const devRun = await createRun("DEVELOPING", { devSessionId: devSession.id });
    const qaRun = await createRun("QA_REVIEWING", { qaSessionId: qaSession.id });
    const hiddenRun = await createRun("QA_REVIEWING", { qaSessionId: hiddenQa.id });

    const expected = [
      { item: planRun, field: "planSessionId" as const, sessionId: planSession.id },
      { item: devRun, field: "devSessionId" as const, sessionId: devSession.id },
      { item: qaRun, field: "qaSessionId" as const, sessionId: qaSession.id },
    ];
    const logical = await loadLogicalProjectTasks(db, memberActor(), ids.logicalA);
    for (const row of expected) {
      const dto = await getTaskOrcaRun(db, memberActor(), row.item.task.id);
      for (const field of ["planSessionId", "devSessionId", "qaSessionId"] as const) {
        assert.equal(dto?.[field] ?? null, field === row.field ? row.sessionId : null);
      }
      assert.equal(logical.tasks.find((t) => t.id === row.item.task.id)?.botLink?.sessionId ?? null, row.sessionId);
    }

    const negativeDto = await getTaskOrcaRun(db, memberActor(), hiddenRun.task.id);
    assert.equal(negativeDto?.qaSessionId ?? null, null);
    assert.equal((await loadLogicalProjectTasks(db, memberActor(), ids.logicalA)).tasks.find((t) => t.id === hiddenRun.task.id)?.botLink?.sessionId ?? null, null);
  });
});

describe("R24-M2 side command 进度 / 失败回执不得写任务运行字段", () => {
  const snapshotRun = async (runId: string) => {
    const row = await db.taskOrcaRun.findUniqueOrThrow({
      where: { id: runId },
      select: { status: true, statusText: true, statusUpdatedAt: true, checkpointJson: true, workBranch: true, remoteDispatchId: true, remoteWorktreeRef: true, planSessionId: true, devSessionId: true, qaSessionId: true },
    });
    return { ...row, statusUpdatedAt: row.statusUpdatedAt?.toISOString() ?? null };
  };

  it("consult / cleanup / cancel 全字段保持不变且不落会话；命令自身续租与 checkpoint 照写；direct_develop 对照可写", async () => {
    assert.equal(taskRunProgressWrites("task.bot_consult").size, 0);
    assert.equal(taskRunProgressWrites("task.cleanup_worktree").size, 0);
    assert.equal(taskRunProgressWrites("task.cancel_requested").size, 0);
    assert.equal(taskRunProgressWrites("task.unknown").size, 0);
    assert.equal(taskRunProgressWrites("constructor").size, 0);
    assert.equal(taskRunProgressWrites("__proto__").size, 0);
    assert.equal(taskRunProgressWrites("toString").size, 0);

    const sfx = Math.random().toString(36).slice(2, 8);
    const initialStatusAt = new Date("2024-02-03T04:05:06Z");
    const seeded: {
      task: { id: string };
      run: { id: string };
      before: Awaited<ReturnType<typeof snapshotRun>>;
      payload: Record<string, unknown>;
      progressInput: {
        phaseStatus: string;
        statusText: string;
        checkpoint: { step: string; failedStep: string };
        workBranch: string;
        remoteDispatchId: string;
        qaDispatchId: string;
        remoteWorktreeRef: string;
        session: { orcaSessionId: string; title: string; state: string; entries: never[] };
      };
      evilSessionId: string;
      evilBranch: string;
      evilDispatchId: string;
    }[] = [];

    for (const status of ["QUEUED", "PR_READY"] as const) {
      const key = status.toLowerCase();
      const token = `known-token-${key}-${sfx}`;
      const { task, run } = await createRun(status, {
        statusText: `known-status-${key}-${sfx}`,
        statusUpdatedAt: initialStatusAt,
        checkpointJson: JSON.stringify({ roundToken: token, marker: `known-checkpoint-${key}-${sfx}` }),
        workBranch: `feat/known-${key}-${sfx}`,
        remoteDispatchId: `known-dispatch-${key}-${sfx}`,
        remoteWorktreeRef: `knownwt${key}${sfx}`,
        planSessionId: null,
        devSessionId: null,
        qaSessionId: null,
      });
      const before = await snapshotRun(run.id);
      const payload = { roundToken: token, runId: run.id, taskId: task.id };
      const evilSessionId = `evil-session-${key}-${sfx}`;
      const progressInput = {
        phaseStatus: "DEVELOPING",
        statusText: `evil-status-${key}-${sfx}`,
        checkpoint: { step: "evil", failedStep: "merge" },
        workBranch: `feat/evil-${key}-${sfx}`,
        remoteDispatchId: `evil-dispatch-${key}-${sfx}`,
        qaDispatchId: `evil-qa-${key}-${sfx}`,
        remoteWorktreeRef: `evilwt${key}${sfx}`,
        session: { orcaSessionId: evilSessionId, title: "evil session", state: "working", entries: [] },
      };
      for (const commandType of ["task.bot_consult", "task.cleanup_worktree", "task.cancel_requested"]) {
        const cmd = await insertCommand({ taskId: task.id, commandType, payload });
        await reportBridgeCommandProgress(db, { id: ids.nodeA }, cmd.id, progressInput);
        assert.deepEqual(await snapshotRun(run.id), before, `${status} ${commandType} 不得写运行字段`);
        assert.equal(await db.orcaSession.count({ where: { orcaSessionId: evilSessionId } }), 0);
        const commandRow = await db.orcaCommand.findUniqueOrThrow({ where: { id: cmd.id } });
        assert.ok(commandRow.lastProgressAt);
        assert.ok(commandRow.claimLeaseUntil && commandRow.claimLeaseUntil.getTime() > Date.now());
        assert.ok(commandRow.checkpointJson?.includes("evil"));
      }
      seeded.push({ task, run, before, payload, progressInput, evilSessionId, evilBranch: progressInput.workBranch, evilDispatchId: progressInput.remoteDispatchId });
    }

    const control = seeded[0];
    const consultFail = await insertCommand({ taskId: control.task.id, commandType: "task.bot_consult", payload: control.payload });
    await failBridgeCommand(db, { id: ids.nodeA }, consultFail.id, { error: "consult failed", checkpoint: { failedStep: "merge" } });
    assert.deepEqual(await snapshotRun(control.run.id), control.before, "会诊失败回执不得写 run checkpoint");

    const direct = await insertCommand({ taskId: control.task.id, commandType: "task.direct_develop", payload: control.payload });
    await reportBridgeCommandProgress(db, { id: ids.nodeA }, direct.id, control.progressInput);
    const afterControl = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: control.run.id } });
    assert.equal(afterControl.workBranch, control.evilBranch);
    assert.equal(afterControl.remoteDispatchId, control.evilDispatchId);
    assert.ok(afterControl.checkpointJson?.includes("evil"));
  });
});
