// Wave 5 收口回归：成员内网 URL 投影、任务权限硬门、研发轮次 checkpoint、dispatch link kind 与 v3 细节修复。
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import type { CurrentUser } from "@/lib/auth/dal";
import { generateNodeToken, ingestLegacyHost } from "@/lib/orca/bridge";
import { enqueueOrcaCommand } from "@/lib/orca/commands";
import {
  assertCanApproveOrMergeOrcaTask,
  assertOrcaTaskAccess,
  assertOrcaTaskMember,
  OrcaPluginError,
} from "@/lib/orca/guard";
import {
  cancelOrcaRun,
  cleanupOrcaRunWorktree,
  getTaskOrcaRun,
  handleTaskCommandComplete,
  requestChangesOnPr,
  resumeOrcaRunStep,
  retryOrcaRun,
  reviewQaNeedsReview,
} from "@/lib/orca/task-loop";
import { resolveDispatchHostSetup } from "@/lib/orca/v3/dispatch-host";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { computeOrcaCounts, loadOrcaOverview } from "@/lib/orca/v3/overview";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import { listV3Workers } from "@/lib/orca/v3/workers-view";
import { isWorkerItemLinkKind } from "@/lib/orca/v3/ui-shared";
import { buildV3Payloads } from "./v3-fixture";

let seq = 0;
const uniq = (p: string) => `${p}-${Date.now().toString(36)}-${++seq}`;

async function resetOrca() {
  await db.$executeRawUnsafe("PRAGMA foreign_keys = OFF");
  for (const table of [
    "Notification", "AuditLog", "OrcaProjectMergeSuggestion", "OrcaProjectMergeOverride",
    "TaskOrcaEvent", "TaskOrcaRun", "OrcaImThreadBinding", "OrcaCommand",
    "OrcaSessionEntry", "OrcaSession", "OrcaBotItemLink", "OrcaBotItem", "OrcaBot",
    "OrcaWorktree", "OrcaAutomation", "OrcaRun", "OrcaWorker", "OrcaPeerLink",
    "OrcaHostSetup", "OrcaProject", "OrcaInstance", "OrcaRepo", "OrcaHost", "OrcaBridgeNode",
    "ProjectOrcaBot", "ProjectOrcaBinding", "ProjectMember", "Comment", "Task", "Project",
  ]) {
    await db.$executeRawUnsafe(`DELETE FROM "${table}"`);
  }
  await db.$executeRawUnsafe("PRAGMA foreign_keys = ON");
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
}

async function createNode(name = uniq("node")) {
  const token = generateNodeToken();
  const node = await db.orcaBridgeNode.create({ data: { name, tokenHash: token.hash, tokenPrefix: token.prefix, platform: "darwin", lastSyncedAt: new Date() } });
  return { node, token: token.token };
}

async function createUser(name = uniq("user")) {
  const role = await db.role.create({ data: { key: uniq("role"), name, permissions: JSON.stringify(["admin"]), permVersion: 2, system: false } });
  return db.user.create({ data: { email: `${uniq("u")}@oa.test`, name, passwordHash: "x", roleId: role.id } });
}

function actorOf(id: string, permissions: string[], scope: "ALL" | "SELF" = "SELF"): CurrentUser {
  const superAdmin = permissions.includes("admin");
  return {
    id, name: `actor-${id.slice(-4)}`, email: `${id}@x.test`, avatarColor: "#334155", title: null,
    roleKey: superAdmin ? "admin" : "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
    permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: superAdmin ? "ALL" : scope }, superAdmin, railPins: [], railOrder: [],
  } as CurrentUser;
}
const superAdmin = (id: string) => actorOf(id, ["admin"], "ALL");
const plainMember = (id: string) => actorOf(id, ["orca:view", "pms:view"]);

async function expectPluginError(promise: Promise<unknown>, status: number, code: string) {
  try {
    await promise;
    assert.fail(`expected ${status} ${code}`);
  } catch (err) {
    assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError(${code}), got ${String(err)}`);
    assert.equal(err.code, code, err.message);
    assert.equal(err.status, status);
  }
}

async function bootTwoHosts() {
  const win = await createNode("MimoDesktop");
  const mac = await createNode("MacBook");
  const payloads = buildV3Payloads();
  await ingestBridgeSyncV3(db, win.node, payloads.windows as never, new Date());
  await ingestBridgeSyncV3(db, mac.node, payloads.mac as never, new Date());
  const setups = await db.orcaHostSetup.findMany({ where: { displayName: "OA", legacyRepoId: { not: null } }, include: { instance: true } });
  const winSetup = setups.find((s) => s.instance.name === "MimoDesktop")!;
  const macSetup = setups.find((s) => s.instance.name !== "MimoDesktop")!;
  const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: winSetup.instanceId, name: "Mimo" } });
  const owner = await createUser("owner");
  return { win, mac, payloads, winSetup, macSetup, bot, owner, admin: superAdmin(owner.id) };
}
type TwoHosts = Awaited<ReturnType<typeof bootTwoHosts>>;

async function createBoundProject(ctx: TwoHosts, opts: { ownerId: string; memberIds?: string[]; code?: string }) {
  const project = await db.project.create({ data: { code: (opts.code ?? uniq("P")).slice(0, 20).toUpperCase(), name: uniq("project"), ownerId: opts.ownerId } });
  for (const userId of opts.memberIds ?? []) await db.projectMember.create({ data: { projectId: project.id, userId, role: "member" } });
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ctx.winSetup.legacyRepoId!, isPrimary: true, orcaProjectRefId: ctx.winSetup.projectId, defaultHostSetupId: ctx.winSetup.id, hostPolicy: "AUTO" } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ctx.bot.id, isPrimary: true } });
  return project;
}

async function createRun(ctx: TwoHosts, project: { id: string }, opts: { reporterId: string; data?: Record<string, unknown> }) {
  const no = (await db.task.count({ where: { projectId: project.id } })) + 1;
  const task = await db.task.create({ data: { projectId: project.id, no, title: "wave5 task", reporterId: opts.reporterId } });
  const run = await db.taskOrcaRun.create({
    data: {
      taskId: task.id, projectId: project.id, targetRepoId: ctx.winSetup.legacyRepoId!, assignedBotId: ctx.bot.id,
      targetInstanceId: ctx.winSetup.instanceId, targetHostSetupId: ctx.winSetup.id, orcaProjectRefId: ctx.winSetup.projectId,
      baseBranch: "main", workBranch: "oa-wave5", status: "AWAITING_APPROVAL", workMode: "WORKER_DIRECT", currentPlanVersion: 1,
      ...(opts.data ?? {}),
    } as never,
  });
  return { task, run };
}

async function enqueueDevelopCommand(taskId: string, roundToken: string | null) {
  const node = await db.orcaBridgeNode.findFirstOrThrow({ where: { name: "MimoDesktop" } });
  return enqueueOrcaCommand(db, {
    nodeId: node.id,
    commandType: "task.develop_approved",
    taskId,
    payload: roundToken === null ? { taskId } : { taskId, roundToken },
  });
}

beforeEach(resetOrca);

describe("wave5 Major 1 · overview 成员投影剥离内网 URL", () => {
  it("成员看不到 PR 内网地址，orca:admin 仍能看到", async () => {
    const ctx = await bootTwoHosts();
    const memberUser = await createUser("member");
    const member = plainMember(memberUser.id);
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id, memberIds: [memberUser.id] });
    const prUrl = "http://192.168.124.220:3000/mimox/OA/pulls/77";
    const { run } = await createRun(ctx, project, { reporterId: memberUser.id, data: { remoteDispatchId: "dispatch-1", prUrl } });
    assert.ok(run.id);
    const link = await db.orcaBotItemLink.findFirstOrThrow({ where: { ref: "dispatch-1" } });
    await db.orcaBotItemLink.update({ where: { id: link.id }, data: { prJson: JSON.stringify({ number: 77, url: prUrl, state: "OPEN" }) } });
    await db.orcaWorker.update({ where: { dispatchId: "dispatch-1" }, data: { state: "succeeded", settledAt: new Date(), hostSetupId: ctx.winSetup.id } });

    const memberText = JSON.stringify(await loadOrcaOverview(db, member));
    assert.doesNotMatch(memberText, /192\.168\.|localhost|\.local\b|\b10\.\d+\.\d+\.\d+/);
    const adminText = JSON.stringify(await loadOrcaOverview(db, ctx.admin));
    assert.ok(adminText.includes(prUrl));
  });
});

describe("wave5 Major 2 · pms:view 与 Orca 权限硬门", () => {
  it("拍板 / 任务访问 / member 路由均拒绝缺少 pms:view 或 Orca 任务权限的人", async () => {
    const ctx = await bootTwoHosts();
    const reporterUser = await createUser("reporter");
    const memberUser = await createUser("project-member");
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id, memberIds: [memberUser.id] });
    const { task } = await createRun(ctx, project, { reporterId: reporterUser.id });
    const taskShape = { id: task.id, projectId: project.id, reporterId: reporterUser.id };

    const reporterNoPms = actorOf(reporterUser.id, ["orca:view"]);
    await expectPluginError(assertCanApproveOrMergeOrcaTask(db, reporterNoPms, taskShape, "approve"), 403, "forbidden");
    assert.ok(await db.auditLog.count({ where: { action: "denied", entityId: task.id, userId: reporterUser.id } }) > 0);

    const reporterNoOrca = actorOf(reporterUser.id, ["pms:view"]);
    await expectPluginError(assertCanApproveOrMergeOrcaTask(db, reporterNoOrca, taskShape, "approve"), 403, "forbidden");

    const memberNoPms = actorOf(memberUser.id, ["orca:view"]);
    await expectPluginError(assertOrcaTaskAccess(db, memberNoPms, task.id, "read_run"), 403, "forbidden");
    assert.equal(await getTaskOrcaRun(db, memberNoPms, task.id), null);

    await expectPluginError(assertOrcaTaskMember(db, actorOf(memberUser.id, ["pms:view"]), task.id, "member_route"), 403, "forbidden");
    await expectPluginError(assertOrcaTaskMember(db, actorOf(memberUser.id, ["orca:view"]), task.id, "member_route"), 403, "forbidden");
    await assertOrcaTaskMember(db, plainMember(memberUser.id), task.id, "member_route");
    await assertOrcaTaskMember(db, ctx.admin, task.id, "member_route");
  });
});

describe("wave5 Major 3 · 审批后重试开启全新开发轮次", () => {
  for (const status of ["FAILED", "CANCELED"] as const) {
    it(`${status} run retry 清空上一轮产物并签发新 roundToken`, async () => {
      const ctx = await bootTwoHosts();
      const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
      const approvedAt = new Date("2026-01-02T03:04:05Z");
      const { task, run } = await createRun(ctx, project, {
        reporterId: ctx.owner.id,
        data: {
          status,
          approvedAt,
          approvedById: ctx.owner.id,
          currentPlanVersion: 1,
          prNumber: 77,
          prUrl: "https://github.com/mimox/OA/pull/77",
          prState: "OPEN",
          testSummary: "old tests",
          qaVerdict: "NEEDS_REVIEW",
          qaSummary: "old qa",
          qaRound: 2,
          commitShasJson: JSON.stringify([{ sha: "abcdef", shortSha: "abcdef", message: "old" }]),
          checkpointJson: JSON.stringify({ workBranch: "oa-old", remoteWorktreeRef: "wt-old", roundToken: "old", hostReason: "pin" }),
          remoteDispatchId: "dispatch-old",
          remoteWorktreeRef: "wt-old",
          workBranch: "oa-old",
          devSessionId: "dev-old",
          qaSessionId: "qa-old",
        },
      });
      const res = await retryOrcaRun(db, ctx.admin, task.id, { wakeFetch: async () => new Response(null, { status: 200 }) });
      assert.equal(res.status, "QUEUED");
      const after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
      assert.equal(after.prNumber, null);
      assert.equal(after.prUrl, null);
      assert.equal(after.prState, null);
      assert.equal(after.testSummary, null);
      assert.equal(after.qaVerdict, null);
      assert.equal(after.qaSummary, null);
      assert.equal(after.qaRound, 0);
      assert.equal(after.commitShasJson, "[]");
      assert.equal(after.remoteDispatchId, null);
      assert.equal(after.remoteWorktreeRef, null);
      assert.equal(after.workBranch, null);
      assert.equal(after.devSessionId, null);
      assert.equal(after.qaSessionId, null);
      assert.equal(after.approvedAt?.toISOString(), approvedAt.toISOString());
      assert.equal(after.approvedById, ctx.owner.id);
      assert.equal(after.currentPlanVersion, 1);
      const checkpoint = JSON.parse(after.checkpointJson!);
      assert.ok(Object.keys(checkpoint).every((k) => ["roundToken", "hostReason"].includes(k)));
      assert.notEqual(checkpoint.roundToken, "old");
      assert.equal(checkpoint.hostReason, "pin");
      const command = await db.orcaCommand.findFirstOrThrow({ where: { taskId: task.id }, orderBy: { createdAt: "desc" } });
      const payload = JSON.parse(command.payloadJson);
      assert.equal(payload.roundToken, checkpoint.roundToken);
      assert.equal(payload.workBranch, null);
    });
  }

  it("stale/matching/legacy roundToken 的 QA 复核与 push 单步恢复规则", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const mkQaRun = async (checkpoint: Record<string, unknown>) => {
      const row = await createRun(ctx, project, {
        reporterId: ctx.owner.id,
        data: {
          status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW", workBranch: "oa-w5", remoteWorktreeRef: "wt-w5",
          checkpointJson: JSON.stringify({ workBranch: "oa-w5", remoteWorktreeRef: "wt-w5", ...checkpoint }),
        },
      });
      return row;
    };

    const stale = await mkQaRun({ roundToken: "old" });
    await enqueueDevelopCommand(stale.task.id, "new");
    const beforeCommands = await db.orcaCommand.count({ where: { taskId: stale.task.id } });
    await expectPluginError(reviewQaNeedsReview(db, ctx.admin, stale.task.id, { decision: "PASS" }, { wakeFetch: async () => new Response(null, { status: 200 }) }), 409, "stale_checkpoint");
    await expectPluginError(reviewQaNeedsReview(db, ctx.admin, stale.task.id, { decision: "BLOCK", note: "不行" }, { wakeFetch: async () => new Response(null, { status: 200 }) }), 409, "stale_checkpoint");
    assert.equal(await db.orcaCommand.count({ where: { taskId: stale.task.id } }), beforeCommands);

    const matching = await mkQaRun({ roundToken: "new" });
    await enqueueDevelopCommand(matching.task.id, "new");
    const pass = await reviewQaNeedsReview(db, ctx.admin, matching.task.id, { decision: "PASS" }, { wakeFetch: async () => new Response(null, { status: 200 }) });
    assert.equal(pass.status, "QUEUED");
    const passPayload = JSON.parse((await db.orcaCommand.findFirstOrThrow({ where: { taskId: matching.task.id }, orderBy: { createdAt: "desc" } })).payloadJson);
    assert.equal(passPayload.roundToken, "new");

    const failed = await createRun(ctx, project, {
      reporterId: ctx.owner.id,
      data: { status: "FAILED", checkpointJson: JSON.stringify({ failedStep: "push", roundToken: "old", workBranch: "oa-w5", remoteWorktreeRef: "wt-w5" }) },
    });
    await enqueueDevelopCommand(failed.task.id, "new");
    await expectPluginError(resumeOrcaRunStep(db, ctx.admin, failed.task.id, { wakeFetch: async () => new Response(null, { status: 200 }) }), 409, "stale_checkpoint");

    const legacy = await mkQaRun({});
    await enqueueDevelopCommand(legacy.task.id, null);
    const legacyPass = await reviewQaNeedsReview(db, ctx.admin, legacy.task.id, { decision: "PASS" }, { wakeFetch: async () => new Response(null, { status: 200 }) });
    assert.equal(legacyPass.status, "QUEUED");
  });

  it("QA NEEDS_REVIEW checkpoint 的 roundToken 不能被 Bridge 结果伪造", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const { task, run } = await createRun(ctx, project, {
      reporterId: ctx.owner.id,
      data: { status: "DEVELOPING", checkpointJson: JSON.stringify({ roundToken: "server-round", hostReason: "pin" }) },
    });
    await handleTaskCommandComplete(db, {
      id: "cmd-spoof", taskId: task.id, projectId: project.id, commandType: "task.direct_develop",
      payloadJson: JSON.stringify({ taskId: task.id, roundToken: "command-round" }), requestedById: ctx.owner.id, targetInstanceId: ctx.winSetup.instanceId, host: null,
    }, {
      workBranch: "oa-wave5",
      remoteWorktreeRef: "wt-wave5",
      qaVerdict: "NEEDS_REVIEW",
      checkpoint: { roundToken: "bridge-spoof", workBranch: "oa-wave5", remoteWorktreeRef: "wt-wave5" },
    });
    const checkpoint = JSON.parse((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).checkpointJson!);
    assert.equal(checkpoint.roundToken, "command-round");

    const legacyRows = await createRun(ctx, project, {
      reporterId: ctx.owner.id,
      data: { status: "DEVELOPING", checkpointJson: JSON.stringify({ hostReason: "pin" }) },
    });
    await handleTaskCommandComplete(db, {
      id: "cmd-legacy-spoof", taskId: legacyRows.task.id, projectId: project.id, commandType: "task.direct_develop",
      payloadJson: JSON.stringify({ taskId: legacyRows.task.id }), requestedById: ctx.owner.id, targetInstanceId: ctx.winSetup.instanceId, host: null,
    }, {
      workBranch: "oa-wave5",
      remoteWorktreeRef: "wt-wave5",
      qaVerdict: "NEEDS_REVIEW",
      checkpoint: { roundToken: "bridge-spoof", workBranch: "oa-wave5", remoteWorktreeRef: "wt-wave5" },
    });
    const legacyCheckpoint = JSON.parse((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: legacyRows.run.id } })).checkpointJson!);
    assert.equal(legacyCheckpoint.roundToken, undefined);
  });
});

describe("wave5 Major 4 · dispatch 与 legacy worker item link 都解析为 Worker", () => {
  it("Bot detail / workers filter / BOT_LED task run 均识别 dispatch，旧 worker kind 保持兼容", async () => {
    const ctx = await bootTwoHosts();
    const detail = await getV3Bot(db, ctx.admin, ctx.bot.id);
    const needs = (detail.itemsByStatus.needs_you ?? []) as { links?: { kind: string; dispatchId: string | null; href: string | null }[] }[];
    const dispatchLink = needs[0]?.links?.find((l) => l.kind === "dispatch");
    assert.ok(dispatchLink?.dispatchId);
    assert.ok(dispatchLink.href?.includes("worker="));

    const byBot = await listV3Workers(db, ctx.admin, { botId: ctx.bot.id });
    assert.ok(byBot.some((w) => w.dispatchId === "dispatch-1"));
    assert.ok(byBot.some((w) => w.dispatchId === "dispatch-2"));
    const byItem = await listV3Workers(db, ctx.admin, { itemUid: "item-needs-you" });
    assert.ok(byItem.some((w) => w.dispatchId === "dispatch-1"));

    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const { task } = await createRun(ctx, project, { reporterId: ctx.owner.id, data: { workMode: "BOT_LED", botItemUid: "item-needs-you" } });
    const dto = await getTaskOrcaRun(db, ctx.admin, task.id);
    assert.ok(dto?.botLed?.workers.some((w) => w.dispatchId === "dispatch-1"));

    assert.equal(isWorkerItemLinkKind("dispatch"), true);
    assert.equal(isWorkerItemLinkKind("worker"), true);
    assert.equal(isWorkerItemLinkKind("session"), false);
    assert.equal(isWorkerItemLinkKind(null), false);
  });
});

describe("wave5 minors · settled 口径 / session 身份 / removed setup / route 顺序", () => {
  it("stopped（settledAt null）不计入 runningWorkers 与宿主机运行负载", async () => {
    const ctx = await bootTwoHosts();
    const beforeCounts = await computeOrcaCounts(db);
    const input = {
      binding: { orcaProjectRefId: ctx.winSetup.projectId, defaultHostSetupId: ctx.winSetup.id, hostPolicy: "AUTO", pushRemoteName: null },
      legacyRepoId: ctx.winSetup.legacyRepoId!,
      botInstanceId: ctx.bot.instanceId,
      baseBranch: "main",
    };
    const beforeHost = await resolveDispatchHostSetup(db, input);
    const beforeWorkerCount = beforeHost.options.find((o) => o.setupId === ctx.winSetup.id)?.runningWorkerCount ?? 0;
    await db.orcaWorker.create({ data: { dispatchId: uniq("stopped"), title: "stopped", state: "stopped", settledAt: null, executorInstanceId: ctx.winSetup.instanceId } });
    const afterCounts = await computeOrcaCounts(db);
    const afterHost = await resolveDispatchHostSetup(db, input);
    assert.equal(afterCounts.runningWorkers, beforeCounts.runningWorkers);
    assert.equal(afterHost.options.find((o) => o.setupId === ctx.winSetup.id)?.runningWorkerCount ?? 0, beforeWorkerCount);
  });

  it("bot/home 会话不会被带 entries 的 workspace_agent 改写身份，entries 正常合并（legacy 与 v3）", async () => {
    const node = await createNode("SessionHost");
    const counters = { hostsUpserted: 0, reposUpserted: 0, botsUpserted: 0, sessionsUpserted: 0, entriesUpserted: 0, catalogSnapshotsUpdated: 0 };
    const hostBase = { orcaHostId: "local", name: "SessionHost", kind: "local" as const, platform: "darwin", online: true, agents: [], repos: [], bots: [], workers: [] };
    await ingestLegacyHost(db, node.node, {
      ...hostBase,
      sessions: [{ orcaSessionId: "same-session", sessionKind: "bot_chat", title: "主页会话", isHomeChat: true, state: "waiting", lastActivityAt: "2026-01-01T00:00:00.000Z", messageCount: 0, isPartialTail: false }],
    }, new Date("2026-01-01T00:00:00.000Z"), counters);
    await ingestLegacyHost(db, node.node, {
      ...hostBase,
      sessions: [{ orcaSessionId: "same-session", sessionKind: "workspace_agent", title: "workspace 标题", state: "working", isHomeChat: false, isPartialTail: false, worktreeName: "wt", branch: "refs/heads/main", agent: "codex", lastSaid: "新回复", lastActivityAt: "2026-01-02T00:00:00.000Z", entries: [{ seq: 8, kind: "message", role: "assistant", content: "合并正文" }] }],
    }, new Date("2026-01-02T00:00:00.000Z"), counters);
    const legacyRow = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "same-session" }, include: { entries: true } });
    assert.equal(legacyRow.sessionKind, "bot_chat");
    assert.equal(legacyRow.isHomeChat, true);
    assert.equal(legacyRow.title, "主页会话");
    assert.equal(legacyRow.entries.length, 1);
    assert.equal(legacyRow.messageCount, 1);
    assert.equal(legacyRow.lastActivityAt.toISOString(), "2026-01-02T00:00:00.000Z");

    const install = uniq("install");
    const payload = (session: Record<string, unknown>) => ({
      protocolVersion: 3,
      bridgeVersion: "3.2.0",
      platform: "darwin",
      syncedAt: new Date().toISOString(),
      layer: "inventory",
      instance: { installationId: install, runtimeId: `runtime-${install}`, name: "V3SessionHost", agents: [] },
      complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
      peers: [], setups: [], worktrees: [], bots: [], automations: [], runs: [], workers: [], usage: [], ports: [],
      sessions: [session],
    });
    const v3node = await createNode("V3SessionNode");
    await ingestBridgeSyncV3(db, v3node.node, payload({ orcaSessionId: "v3-same", sessionKind: "bot_chat", title: "V3 主页", isHomeChat: true, state: "waiting", lastActivityAt: "2026-01-01T00:00:00.000Z", messageCount: 0 }) as never, new Date());
    await ingestBridgeSyncV3(db, v3node.node, payload({ orcaSessionId: "v3-same", sessionKind: "workspace_agent", title: "覆盖标题", state: "working", workspaceKey: "ws", lastActivityAt: "2026-01-02T00:00:00.000Z", entries: [{ seq: 3, kind: "message", role: "assistant", content: "v3 合并正文" }] }) as never, new Date());
    const v3row = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "v3-same" }, include: { entries: true } });
    assert.equal(v3row.sessionKind, "bot_chat");
    assert.equal(v3row.isHomeChat, true);
    assert.equal(v3row.title, "V3 主页");
    assert.equal(v3row.entries.length, 1);

    await ingestBridgeSyncV3(db, v3node.node, payload({ orcaSessionId: "v3-plain", sessionKind: "workspace_agent", title: "原 workspace", state: "working", lastActivityAt: "2026-01-01T00:00:00.000Z", entries: [
      { seq: 1, kind: "message", role: "user", content: "一" },
      { seq: 2, kind: "message", role: "assistant", content: "二" },
    ] }) as never, new Date());
    await ingestBridgeSyncV3(db, v3node.node, payload({ orcaSessionId: "v3-plain", sessionKind: "workspace_agent", title: "空报改写", state: "waiting", lastActivityAt: "2026-01-02T00:00:00.000Z" }) as never, new Date());
    const plainRow = await db.orcaSession.findFirstOrThrow({ where: { orcaSessionId: "v3-plain" } });
    assert.equal(plainRow.title, "原 workspace");
  });

  it("setup soft-deleted 后 cancel/cleanup 按 targetInstance 路由，其它后续指令仍 409", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const cancelRows = await createRun(ctx, project, { reporterId: ctx.owner.id, data: { status: "DEVELOPING", remoteDispatchId: "dispatch-cancel", remoteWorktreeRef: "wt-cancel" } });
    const cleanupRows = await createRun(ctx, project, { reporterId: ctx.owner.id, data: { status: "FAILED", remoteWorktreeRef: "wt-cleanup", worktreeCleaned: false } });
    const changesRows = await createRun(ctx, project, { reporterId: ctx.owner.id, data: { status: "PR_READY", workBranch: "oa-pr", prNumber: 7, prUrl: "https://github.com/o/r/pull/7" } });
    await db.orcaHostSetup.update({ where: { id: ctx.winSetup.id }, data: { removedAt: new Date() } });

    await cancelOrcaRun(db, ctx.admin, cancelRows.task.id, { wakeFetch: async () => new Response(null, { status: 200 }) });
    const cancelCommand = await db.orcaCommand.findFirstOrThrow({ where: { taskId: cancelRows.task.id, commandType: "task.cancel_requested" } });
    assert.equal(cancelCommand.targetInstanceId, cancelRows.run.targetInstanceId);

    await cleanupOrcaRunWorktree(db, ctx.admin, cleanupRows.task.id, { wakeFetch: async () => new Response(null, { status: 200 }) });
    const cleanupCommand = await db.orcaCommand.findFirstOrThrow({ where: { taskId: cleanupRows.task.id, commandType: "task.cleanup_worktree" } });
    assert.equal(cleanupCommand.targetInstanceId, cleanupRows.run.targetInstanceId);

    await expectPluginError(requestChangesOnPr(db, ctx.admin, changesRows.task.id, { feedback: "继续修改" }, { wakeFetch: async () => new Response(null, { status: 200 }) }), 409, "host_setup_removed");
  });

  it("session create-task/export-doc 先做会话可见性检查再解析 JSON", () => {
    for (const rel of ["src/app/api/orca/sessions/[id]/create-task/route.ts", "src/app/api/orca/sessions/[id]/export-doc/route.ts"]) {
      const text = fs.readFileSync(path.join(process.cwd(), rel), "utf8");
      assert.ok(text.indexOf("getSessionDetail(db, user, id") > -1, rel);
      assert.ok(text.indexOf("getSessionDetail(db, user, id") < text.indexOf("readOrcaJsonBody(req)"), rel);
    }
  });
});
