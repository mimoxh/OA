import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { handleTaskCommandComplete } from "@/lib/orca/task-loop";
import { buildV3Payloads } from "./v3-fixture";

let currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = { id: dalPath, filename: dalPath, loaded: true, exports: {
  getCurrentUser: async () => currentUser,
  getEnabledApps: async () => getEnabledAppKeys(db),
  isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
  can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
} } as unknown as NodeJS.Module;

let postRecover: typeof import("@/app/api/orca/tasks/[taskId]/recover/route").POST;

function makeUser(id: string, permissions: string[], superAdmin = false): CurrentUser {
  return { id, name: id, email: `${id}@x.test`, avatarColor: "#334155", title: null, roleKey: superAdmin ? "admin" : "member", roleName: "r", roles: [], departmentId: null, departmentName: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: "SELF" }, superAdmin, railPins: [], railOrder: [] } as CurrentUser;
}

function mkpost(url: string, body: unknown) {
  return new NextRequest(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

type Boot = Awaited<ReturnType<typeof bootFresh>>;
let bootPromise: Promise<Boot> | null = null;
function boot() {
  bootPromise ??= bootFresh();
  return bootPromise;
}

async function bootFresh() {
  ({ POST: postRecover } = await import("@/app/api/orca/tasks/[taskId]/recover/route"));
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v3rec-${suffix}`, name: "v3rec", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const adminDb = await db.user.create({ data: { email: `v3rec-admin-${suffix}@oa.test`, name: "admin", passwordHash: "h", roleId: role.id } });
  const memberDb = await db.user.create({ data: { email: `v3rec-member-${suffix}@oa.test`, name: "member", passwordHash: "h", roleId: role.id } });
  const node = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `hash-win-rec-${suffix}`, tokenPrefix: `oa_orca_winrec_${suffix}`, platform: "win32", lastSyncedAt: new Date(), createdById: adminDb.id } });
  const payloads = buildV3Payloads();
  await ingestBridgeSyncV3(db, node, payloads.windows, new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { legacyRepoId: { not: null } } });
  const repo = await db.orcaRepo.findUniqueOrThrow({ where: { id: setup.legacyRepoId! } });
  const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: { not: null } } });
  const instance = await db.orcaInstance.findFirstOrThrow();
  void instance;
  return {
    admin: makeUser(adminDb.id, ["admin"], true),
    member: makeUser(memberDb.id, ["orca:view", "pms:view"]),
    memberDb, adminDb, repo, bot, instance, setup, suffix,
  };
}

let seq = 0;
async function makeFailedRun(ctx: Boot, checkpoint: Record<string, unknown> | null, opts: { worktreeRef?: string | null; cleaned?: boolean; status?: "FAILED" | "CANCELED" | "MERGED" } = {}) {
  seq += 1;
  const project = await db.project.create({ data: { code: `RC${seq}${Date.now().toString(36)}`.slice(0, 20), name: `recover${seq}`, ownerId: ctx.adminDb.id } });
  await db.projectMember.create({ data: { projectId: project.id, userId: ctx.memberDb.id, role: "member" } });
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ctx.repo.id, isPrimary: true, defaultHostSetupId: ctx.setup.id } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ctx.bot.id, isPrimary: true } });
  const task = await db.task.create({ data: { projectId: project.id, no: 900 + seq, title: `recover ${seq}`, reporterId: ctx.adminDb.id } });
  const run = await db.taskOrcaRun.create({
    data: {
      taskId: task.id, projectId: project.id, targetRepoId: ctx.repo.id, assignedBotId: ctx.bot.id,
      targetInstanceId: ctx.setup.instanceId, baseBranch: "main", workBranch: `oa-rc-${seq}`,
      workMode: "WORKER_DIRECT", status: opts.status ?? "FAILED",
      remoteWorktreeRef: opts.worktreeRef === undefined ? `${ctx.repo.orcaRepoId}::wt-${seq}` : opts.worktreeRef,
      worktreeCleaned: opts.cleaned ?? false,
      checkpointJson: checkpoint ? JSON.stringify(checkpoint) : null,
    },
  });
  return { project, task, run };
}

before(async () => { await boot(); });

describe("orca v3 recover route（单步续跑 / 残留清理）", () => {
  it("非创建人非项目管理员 403 且不产生任何指令", async () => {
    const ctx = await boot();
    const { task } = await makeFailedRun(ctx, { failedStep: "push" });
    currentUser = ctx.member;
    const before1 = await db.orcaCommand.count();
    const res = await postRecover(mkpost(`http://oa.test/api/orca/tasks/${task.id}/recover`, { action: "retry_step" }), { params: Promise.resolve({ taskId: task.id }) });
    assert.equal(res.status, 403);
    const body = await res.json();
    assert.equal(body.code, "forbidden");
    assert.equal(await db.orcaCommand.count(), before1);
  });

  it("retry_step 带 push checkpoint → 重新入队 task.develop_approved 且 phase FINALIZE、checkpoint 剔除 failedStep", async () => {
    const ctx = await boot();
    const { task, run } = await makeFailedRun(ctx, { failedStep: "push", step: "push", workBranch: "oa-rc-x", pushRemoteName: "origin", worktreeHandle: "h-1" });
    currentUser = ctx.admin;
    const res = await postRecover(mkpost(`http://oa.test/api/orca/tasks/${task.id}/recover`, { action: "retry_step" }), { params: Promise.resolve({ taskId: task.id }) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.resumedFrom, "push");
    const cmd = await db.orcaCommand.findFirstOrThrow({ where: { taskId: task.id, commandType: "task.develop_approved" }, orderBy: { createdAt: "desc" } });
    assert.equal(cmd.phase, "FINALIZE");
    const cp = JSON.parse(cmd.checkpointJson!);
    assert.equal(cp.failedStep, undefined);
    assert.equal(cp.step, "push");
    const payload = JSON.parse(cmd.payloadJson);
    assert.equal(payload.resumeFinalize, true);
    assert.ok(payload.checkpoint, "payload 携带原 checkpoint");
    assert.equal(payload.checkpoint.failedStep, undefined);
    const fresh = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(fresh.status, "QUEUED");
  });

  it("retry_step 无 checkpoint → 回退整单重试（resumedFrom 为 null）", async () => {
    const ctx = await boot();
    const { task } = await makeFailedRun(ctx, null);
    currentUser = ctx.admin;
    const res = await postRecover(mkpost(`http://oa.test/api/orca/tasks/${task.id}/recover`, { action: "retry_step" }), { params: Promise.resolve({ taskId: task.id }) });
    if (res.status !== 200) console.log("retry fallback body", await res.clone().json().catch(() => null));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.resumedFrom, null);
  });

  it("cleanup_worktree 入队 task.cleanup_worktree 到目标实例，完成后 worktreeCleaned 翻转并写事件", async () => {
    const ctx = await boot();
    const { task, run } = await makeFailedRun(ctx, null, { status: "MERGED" });
    currentUser = ctx.admin;
    const res = await postRecover(mkpost(`http://oa.test/api/orca/tasks/${task.id}/recover`, { action: "cleanup_worktree" }), { params: Promise.resolve({ taskId: task.id }) });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.queued, true);
    const cmd = await db.orcaCommand.findFirstOrThrow({ where: { id: body.commandId } });
    assert.equal(cmd.commandType, "task.cleanup_worktree");
    assert.equal(cmd.targetInstanceId, ctx.setup.instanceId);
    const payload = JSON.parse(cmd.payloadJson);
    assert.equal(payload.remoteWorktreeRef, run.remoteWorktreeRef);
    assert.equal(JSON.stringify(payload).includes("/Users/"), false, "payload 不得携带宿主机路径");

    // 桥端完成上报 → worktreeCleaned 翻转 + status_note 事件
    await handleTaskCommandComplete(db, {
      id: cmd.id, taskId: task.id, projectId: cmd.projectId, commandType: cmd.commandType,
      payloadJson: cmd.payloadJson, requestedById: cmd.requestedById, host: null,
    }, { worktreeCleaned: true });
    const fresh = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(fresh.worktreeCleaned, true);
    const evt = await db.taskOrcaEvent.findFirstOrThrow({ where: { runId: run.id, kind: "status_note" }, orderBy: { createdAt: "desc" } });
    assert.match(evt.title, /已清理/);
  });

  it("cleanup 无句柄 409 nothing_to_clean；已清理 409；DEVELOPING 状态 409", async () => {
    const ctx = await boot();
    currentUser = ctx.admin;
    const noRef = await makeFailedRun(ctx, null, { worktreeRef: null });
    const r1 = await postRecover(mkpost(`http://oa.test/api/orca/tasks/${noRef.task.id}/recover`, { action: "cleanup_worktree" }), { params: Promise.resolve({ taskId: noRef.task.id }) });
    assert.equal(r1.status, 409);
    assert.equal((await r1.json()).code, "nothing_to_clean");

    const cleaned = await makeFailedRun(ctx, null, { cleaned: true });
    const r2 = await postRecover(mkpost(`http://oa.test/api/orca/tasks/${cleaned.task.id}/recover`, { action: "cleanup_worktree" }), { params: Promise.resolve({ taskId: cleaned.task.id }) });
    assert.equal(r2.status, 409);

    const dev = await makeFailedRun(ctx, null);
    await db.taskOrcaRun.update({ where: { id: dev.run.id }, data: { status: "DEVELOPING" } });
    const r3 = await postRecover(mkpost(`http://oa.test/api/orca/tasks/${dev.task.id}/recover`, { action: "cleanup_worktree" }), { params: Promise.resolve({ taskId: dev.task.id }) });
    assert.equal(r3.status, 409);
  });
});
