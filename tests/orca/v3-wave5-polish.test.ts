import type { OrcaWriteTx } from "@/lib/orca/v3/tx";
// Wave 5 收口回归：成员内网 URL 投影、任务权限硬门、研发轮次 checkpoint、dispatch link kind 与 v3 细节修复。
import "./setup-db";
import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import type { CurrentUser } from "@/lib/auth/dal";
import { generateNodeToken, ingestLegacyHost } from "@/lib/orca/bridge";
import { claimOrcaCommands, enqueueOrcaCommand } from "@/lib/orca/commands";
import {
  assertCanApproveOrMergeOrcaTask,
  assertOrcaTaskAccess,
  assertOrcaTaskMember,
  OrcaPluginError,
} from "@/lib/orca/guard";
import {
  approvePlanAndDevelop,
  cancelOrcaRun,
  cleanupOrcaRunWorktree,
  dispatchTaskToOrca,
  getTaskOrcaRun,
  handleTaskCommandComplete,
  requestChangesOnPr,
  resumeOrcaRunStep,
  retryOrcaRun,
  reviewQaNeedsReview,
} from "@/lib/orca/task-loop";
import { completeBridgeCommand, failBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { exportSessionToDoc } from "@/lib/orca/service";
import { convertSessionToTask } from "@/lib/orca/session-chat";
import { resolveDispatchHostSetup } from "@/lib/orca/v3/dispatch-host";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { computeOrcaCounts, loadOrcaOverview } from "@/lib/orca/v3/overview";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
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
    // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
    await db.orcaBridgeNode.updateMany({ data: { createdById: owner.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: owner.id } });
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
  return enqueueOrcaCommand(db as OrcaWriteTx, {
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
      data: { status: "DEVELOPING", checkpointJson: JSON.stringify({ hostReason: "pin" }) },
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

    // 跨轮次（指令 token 与运行 checkpoint token 不一致）的完成回执整条忽略：状态与 roundToken 均不变
    const crossRound = await createRun(ctx, project, {
      reporterId: ctx.owner.id,
      data: { status: "DEVELOPING", checkpointJson: JSON.stringify({ roundToken: "server-round", hostReason: "pin" }) },
    });
    await handleTaskCommandComplete(db, {
      id: "cmd-cross-round", taskId: crossRound.task.id, projectId: project.id, commandType: "task.direct_develop",
      payloadJson: JSON.stringify({ taskId: crossRound.task.id, roundToken: "command-round" }), requestedById: ctx.owner.id, targetInstanceId: ctx.winSetup.instanceId, host: null,
    }, {
      workBranch: "oa-wave5",
      remoteWorktreeRef: "wt-wave5",
      qaVerdict: "NEEDS_REVIEW",
      checkpoint: { roundToken: "bridge-spoof", workBranch: "oa-wave5", remoteWorktreeRef: "wt-wave5" },
    });
    const crossRoundRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: crossRound.run.id } });
    assert.equal(crossRoundRun.status, "DEVELOPING");
    assert.equal(JSON.parse(crossRoundRun.checkpointJson!).roundToken, "server-round");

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
    assert.equal(dispatchLink.href, null, "v4 下线 runs/worker 运维抽屉后 dispatch link 不再拼旧 tab=runs 深链");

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

  it("会话转任务 / 导出文档：看不到会话的人先被按不存在拒绝，不会先看到参数错误", async () => {
    await bootTwoHosts();
    const session = await db.orcaSession.findFirstOrThrow();
    const stranger = actorOf((await createUser("stranger")).id, ["orca:view", "pms:view", "docs:view", "docs:edit"]);
    await expectPluginError(convertSessionToTask(db, stranger, session.id, {} as never), 404, "not_found");
    await expectPluginError(exportSessionToDoc(db, stranger, { sessionId: session.id, spaceId: "" }), 404, "not_found");
  });
});

describe("wave5 R4 · roundToken 服务端独占 / PLAN_FIRST 重派清空拍板", () => {
  const wakeOk = async () => new Response(null, { status: 200 });
  const bridgeCheckpoint = () => ({ step: "develop", workBranch: "oa-wave5", remoteWorktreeRef: "wt-wave5" });

  async function claimAsWindows(ctx: TwoHosts, commandId: string) {
    const claims = await claimOrcaCommands(db, ctx.win.node, { limit: 10 });
    const claimed = claims.find((c) => c.id === commandId);
    assert.ok(claimed, `Windows 节点应认领指令 ${commandId}`);
    return claimed;
  }

  async function progressWithoutRoundToken(ctx: TwoHosts, commandId: string, phaseStatus = "DEVELOPING") {
    await reportBridgeCommandProgress(db, ctx.win.node, commandId, {
      phase: "DEVELOP",
      phaseStatus,
      statusText: "Bridge 3.2.0 正在开发",
      checkpoint: bridgeCheckpoint(),
    });
  }

  function checkpointOf(raw: string | null) {
    return JSON.parse(raw ?? "null") as Record<string, unknown> | null;
  }

  async function claimProgressFailResume(ctx: TwoHosts, input: { commandId: string; taskId: string; runId: string; commandType: string }) {
    const claimed = await claimAsWindows(ctx, input.commandId);
    assert.equal(claimed.commandType, input.commandType);
    const token = claimed.payload.roundToken;
    assert.equal(typeof token, "string");

    await progressWithoutRoundToken(ctx, input.commandId);
    const commandAfterProgress = await db.orcaCommand.findUniqueOrThrow({ where: { id: input.commandId } });
    assert.equal(checkpointOf(commandAfterProgress.checkpointJson)?.roundToken, token);
    const runAfterProgress = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: input.runId } });
    assert.equal(checkpointOf(runAfterProgress.checkpointJson)?.roundToken, token);
    assert.equal(checkpointOf(runAfterProgress.checkpointJson)?.workBranch, "oa-wave5");

    await failBridgeCommand(db, ctx.win.node, input.commandId, { error: "push failed", checkpoint: { failedStep: "push" } });
    const failedRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: input.runId } });
    assert.equal(failedRun.status, "FAILED");
    const failedCheckpoint = checkpointOf(failedRun.checkpointJson);
    assert.equal(failedCheckpoint?.failedStep, "push");
    assert.equal(failedCheckpoint?.roundToken, token);
    assert.equal(failedCheckpoint?.remoteWorktreeRef, "wt-wave5");

    const resumed = await resumeOrcaRunStep(db, ctx.admin, input.taskId, { wakeFetch: wakeOk });
    assert.equal(resumed.resumedFrom, "push");
    assert.equal(resumed.status, "QUEUED");
    assert.ok(resumed.commandId);
    const resumePayload = JSON.parse((await db.orcaCommand.findUniqueOrThrow({ where: { id: resumed.commandId! } })).payloadJson) as Record<string, unknown>;
    assert.equal(resumePayload.roundToken, token);
    assert.equal(resumePayload.resumeFinalize, true);
    return { token };
  }

  async function createBareTask(project: { id: string }, reporterId: string) {
    const no = (await db.task.count({ where: { projectId: project.id } })) + 1;
    return db.task.create({ data: { projectId: project.id, no, title: "wave5 R4 task", reporterId } });
  }

  it("拍板开发 / 已拍板重试 / 直接开发三种入口的 progress 与 fail 都不会丢 roundToken", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });

    const approvedRows = await createRun(ctx, project, {
      reporterId: ctx.owner.id,
      data: { status: "AWAITING_APPROVAL", checkpointJson: JSON.stringify({ hostReason: "pin" }) },
    });
    const approved = await approvePlanAndDevelop(db, ctx.admin, approvedRows.task.id, {}, { wakeFetch: wakeOk });
    assert.ok(approved.commandId);
    await claimProgressFailResume(ctx, { commandId: approved.commandId!, taskId: approvedRows.task.id, runId: approvedRows.run.id, commandType: "task.develop_approved" });

    const approvedAt = new Date("2026-01-02T03:04:05Z");
    const retryRows = await createRun(ctx, project, {
      reporterId: ctx.owner.id,
      data: {
        status: "FAILED",
        approvedAt,
        approvedById: ctx.owner.id,
        currentPlanVersion: 1,
        checkpointJson: JSON.stringify({ roundToken: "old-round", hostReason: "pin" }),
      },
    });
    const retried = await retryOrcaRun(db, ctx.admin, retryRows.task.id, { wakeFetch: wakeOk });
    assert.ok(retried.commandId);
    const retryResult = await claimProgressFailResume(ctx, { commandId: retried.commandId!, taskId: retryRows.task.id, runId: retryRows.run.id, commandType: "task.develop_approved" });
    assert.notEqual(retryResult.token, "old-round");

    const directTask = await createBareTask(project, ctx.owner.id);
    const direct = await dispatchTaskToOrca(db, ctx.admin, { taskId: directTask.id, executionMode: "DIRECT_DEVELOP", startNow: true }, { wakeFetch: wakeOk });
    assert.ok(direct.commandId);
    await claimProgressFailResume(ctx, { commandId: direct.commandId!, taskId: directTask.id, runId: direct.runId, commandType: "task.direct_develop" });
  });

  it("QA BLOCK/PASS 与 PR 打回指令携带服务端 token，checkpoint 被改写后仍可续跑", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });

    const qaTask = await createBareTask(project, ctx.owner.id);
    const qaDispatch = await dispatchTaskToOrca(db, ctx.admin, { taskId: qaTask.id, executionMode: "DIRECT_DEVELOP", startNow: true }, { wakeFetch: wakeOk });
    assert.ok(qaDispatch.commandId);
    const qaClaim = await claimAsWindows(ctx, qaDispatch.commandId!);
    const qaToken = qaClaim.payload.roundToken;
    assert.equal(typeof qaToken, "string");
    await progressWithoutRoundToken(ctx, qaDispatch.commandId!);
    await completeBridgeCommand(db, ctx.win.node, qaDispatch.commandId!, {
      workBranch: "oa-wave5",
      remoteWorktreeRef: "wt-wave5",
      qaVerdict: "NEEDS_REVIEW",
      checkpoint: { workBranch: "oa-wave5", remoteWorktreeRef: "wt-wave5" },
    }, { wakeFetch: wakeOk });
    const qaReviewing = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: qaDispatch.runId } });
    assert.equal(qaReviewing.status, "QA_REVIEWING");
    assert.equal(checkpointOf(qaReviewing.checkpointJson)?.roundToken, qaToken);

    const blocked = await reviewQaNeedsReview(db, ctx.admin, qaTask.id, { decision: "BLOCK", note: "继续修复" }, { wakeFetch: wakeOk });
    assert.ok(blocked.commandId);
    const changePayload = JSON.parse((await db.orcaCommand.findUniqueOrThrow({ where: { id: blocked.commandId! } })).payloadJson) as Record<string, unknown>;
    assert.equal(changePayload.roundToken, qaToken);
    await claimAsWindows(ctx, blocked.commandId!);
    await progressWithoutRoundToken(ctx, blocked.commandId!);
    await completeBridgeCommand(db, ctx.win.node, blocked.commandId!, {
      workBranch: "oa-wave5",
      remoteWorktreeRef: "wt-wave5",
      qaVerdict: "NEEDS_REVIEW",
      checkpoint: { workBranch: "oa-wave5", remoteWorktreeRef: "wt-wave5" },
    }, { wakeFetch: wakeOk });
    const passed = await reviewQaNeedsReview(db, ctx.admin, qaTask.id, { decision: "PASS" }, { wakeFetch: wakeOk });
    assert.equal(passed.status, "QUEUED");
    assert.ok(passed.commandId);
    const passPayload = JSON.parse((await db.orcaCommand.findUniqueOrThrow({ where: { id: passed.commandId! } })).payloadJson) as Record<string, unknown>;
    assert.equal(passPayload.roundToken, qaToken);
    assert.equal(passPayload.resumeFinalize, true);

    const prTask = await createBareTask(project, ctx.owner.id);
    const prDispatch = await dispatchTaskToOrca(db, ctx.admin, { taskId: prTask.id, executionMode: "DIRECT_DEVELOP", startNow: true }, { wakeFetch: wakeOk });
    assert.ok(prDispatch.commandId);
    const prClaim = await claimAsWindows(ctx, prDispatch.commandId!);
    const prToken = prClaim.payload.roundToken;
    assert.equal(typeof prToken, "string");
    await progressWithoutRoundToken(ctx, prDispatch.commandId!);
    await completeBridgeCommand(db, ctx.win.node, prDispatch.commandId!, {
      workBranch: "oa-wave5",
      remoteWorktreeRef: "wt-wave5",
      qaVerdict: "PASS",
      prNumber: 88,
      prUrl: "https://github.com/mimox/OA/pull/88",
    }, { wakeFetch: wakeOk });
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: prDispatch.runId } })).status, "PR_READY");

    const changes = await requestChangesOnPr(db, ctx.admin, prTask.id, { feedback: "继续修改 PR" }, { wakeFetch: wakeOk });
    const prChangePayload = JSON.parse((await db.orcaCommand.findUniqueOrThrow({ where: { id: changes.commandId } })).payloadJson) as Record<string, unknown>;
    assert.equal(prChangePayload.roundToken, prToken);
    await claimAsWindows(ctx, changes.commandId);
    await progressWithoutRoundToken(ctx, changes.commandId);
    await failBridgeCommand(db, ctx.win.node, changes.commandId, { error: "push failed", checkpoint: { failedStep: "push" } });
    const resumed = await resumeOrcaRunStep(db, ctx.admin, prTask.id, { wakeFetch: wakeOk });
    assert.equal(resumed.resumedFrom, "push");
    assert.equal(resumed.status, "QUEUED");
    const resumePayload = JSON.parse((await db.orcaCommand.findUniqueOrThrow({ where: { id: resumed.commandId! } })).payloadJson) as Record<string, unknown>;
    assert.equal(resumePayload.roundToken, prToken);
  });

  it("PLAN_FIRST 重派清空拍板字段，重试回到规划；已拍板重试与 stale 拦截保持原语义", async () => {
    const ctx = await bootTwoHosts();
    const project = await createBoundProject(ctx, { ownerId: ctx.owner.id });
    const approvedAt = new Date("2026-01-04T05:06:07Z");
    const answersJson = JSON.stringify({ answers: [{ questionId: "q1", selected: ["A"] }] });

    const planRows = await createRun(ctx, project, {
      reporterId: ctx.owner.id,
      data: {
        status: "FAILED",
        executionMode: "PLAN_FIRST",
        currentPlanVersion: 1,
        approvedAt,
        approvedById: ctx.owner.id,
        answersJson,
      },
    });
    const redispatched = await dispatchTaskToOrca(db, ctx.admin, { taskId: planRows.task.id, executionMode: "PLAN_FIRST", startNow: true }, { wakeFetch: wakeOk });
    assert.ok(redispatched.commandId);
    const resetRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: planRows.run.id } });
    assert.equal(resetRun.approvedAt, null);
    assert.equal(resetRun.approvedById, null);
    assert.equal(resetRun.answersJson, null);

    const planClaim = await claimAsWindows(ctx, redispatched.commandId!);
    assert.equal(planClaim.commandType, "task.plan_requested");
    const planToken = planClaim.payload.roundToken;
    assert.equal(typeof planToken, "string");
    await progressWithoutRoundToken(ctx, redispatched.commandId!, "PLANNING");
    await failBridgeCommand(db, ctx.win.node, redispatched.commandId!, { error: "planning failed" });
    assert.equal(checkpointOf((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: planRows.run.id } })).checkpointJson)?.roundToken, planToken);

    const retriedPlan = await retryOrcaRun(db, ctx.admin, planRows.task.id, { wakeFetch: wakeOk });
    assert.ok(retriedPlan.commandId);
    const newestPlanCommand = await db.orcaCommand.findFirstOrThrow({ where: { taskId: planRows.task.id }, orderBy: { createdAt: "desc" } });
    assert.equal(newestPlanCommand.id, retriedPlan.commandId);
    assert.equal(newestPlanCommand.commandType, "task.plan_requested");

    const devApprovedAt = new Date("2026-01-05T06:07:08Z");
    const devRows = await createRun(ctx, project, {
      reporterId: ctx.owner.id,
      data: {
        status: "FAILED",
        executionMode: "PLAN_FIRST",
        currentPlanVersion: 1,
        approvedAt: devApprovedAt,
        approvedById: ctx.owner.id,
        answersJson,
      },
    });
    const retriedDev = await retryOrcaRun(db, ctx.admin, devRows.task.id, { wakeFetch: wakeOk });
    assert.ok(retriedDev.commandId);
    const retryDevRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: devRows.run.id } });
    assert.equal(retryDevRun.approvedAt?.toISOString(), devApprovedAt.toISOString());
    assert.equal(retryDevRun.approvedById, ctx.owner.id);
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: retriedDev.commandId! } })).commandType, "task.develop_approved");

    const staleRows = await createRun(ctx, project, {
      reporterId: ctx.owner.id,
      data: {
        status: "FAILED",
        executionMode: "PLAN_FIRST",
        currentPlanVersion: 1,
        approvedAt: devApprovedAt,
        approvedById: ctx.owner.id,
        checkpointJson: JSON.stringify({ failedStep: "push", roundToken: "old-round", workBranch: "oa-wave5", remoteWorktreeRef: "wt-wave5" }),
      },
    });
    const staleRetry = await retryOrcaRun(db, ctx.admin, staleRows.task.id, { wakeFetch: wakeOk });
    assert.ok(staleRetry.commandId);
    const newRoundPayload = JSON.parse((await db.orcaCommand.findUniqueOrThrow({ where: { id: staleRetry.commandId! } })).payloadJson) as Record<string, unknown>;
    const newRoundToken = newRoundPayload.roundToken;
    assert.equal(typeof newRoundToken, "string");
    await db.taskOrcaRun.update({
      where: { id: staleRows.run.id },
      data: { status: "FAILED", checkpointJson: JSON.stringify({ failedStep: "push", roundToken: "old-round", workBranch: "oa-wave5", remoteWorktreeRef: "wt-wave5" }) },
    });
    await expectPluginError(resumeOrcaRunStep(db, ctx.admin, staleRows.task.id, { wakeFetch: wakeOk }), 409, "stale_checkpoint");
    // token 丢失（无 roundToken）的运行：指令仍可认领，失败回执负责把 token 恢复进 checkpoint
    await db.taskOrcaRun.update({
      where: { id: staleRows.run.id },
      data: { status: "FAILED", checkpointJson: JSON.stringify({ failedStep: "push", workBranch: "oa-wave5", remoteWorktreeRef: "wt-wave5" }) },
    });
    await claimAsWindows(ctx, staleRetry.commandId!);
    await progressWithoutRoundToken(ctx, staleRetry.commandId!);
    await failBridgeCommand(db, ctx.win.node, staleRetry.commandId!, { error: "push failed", checkpoint: { failedStep: "push" } });
    const staleRoundCheckpoint = checkpointOf((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: staleRows.run.id } })).checkpointJson);
    assert.equal(staleRoundCheckpoint?.roundToken, newRoundToken);
    assert.notEqual(staleRoundCheckpoint?.roundToken, "old-round");
  });
});
