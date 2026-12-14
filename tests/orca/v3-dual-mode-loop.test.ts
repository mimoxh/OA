import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import type { OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { dispatchTaskToOrca, reviewQaNeedsReview, requestChangesOnPr } from "@/lib/orca/task-loop";
import { buildV3Payloads, retargetV3Payloads } from "./v3-fixture";

function actor(id: string): OrcaActor { return { id, permissions: ["admin"], dataScopes: {}, roleKey: "admin" } as unknown as OrcaActor; }

async function boot() {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v3-dual-${suffix}`, name: "admin", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const user = await db.user.create({ data: { email: `v3-dual-${suffix}@oa.test`, name: "admin", passwordHash: "h", roleId: role.id } });
  const windows = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `hash-win-d-${suffix}`, tokenPrefix: `oa_orca_wind_${suffix}`, platform: "win32", createdById: user.id } });
  const payloads = retargetV3Payloads(buildV3Payloads(), `desktop-install-${suffix}`, `macbook-install-${suffix}`);
  await ingestBridgeSyncV3(db, windows, payloads.windows, new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { legacyRepoId: { not: null }, instance: { installationId: `desktop-install-${suffix}` } }, include: { instance: true } });
  await db.orcaHostSetup.update({ where: { id: setup.id }, data: { remotesJson: JSON.stringify([{ name: "fork", url: "https://github.com/me/repo.git" }, { name: "upstream", url: "https://github.com/org/repo.git" }]), forkOfKey: "github:org/repo", pushRemoteName: "fork", dirExists: true } });
  await db.orcaInstance.update({ where: { id: setup.instanceId }, data: { lastHeartbeatAt: new Date() } });
  const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo", instanceId: setup.instanceId } });
  await db.orcaBot.update({ where: { id: bot.id }, data: { roleTag: "coordinator" } });
  const project = await db.project.create({ data: { code: `DM${suffix}`.slice(0,20), name: "dual", ownerId: user.id, members: { create: [{ userId: user.id, role: "ADMIN" }] } } });
  const binding = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: setup.legacyRepoId!, isPrimary: true, orcaProjectRefId: setup.projectId, defaultHostSetupId: setup.id, hostPolicy: "AUTO", defaultWorkMode: "WORKER_DIRECT", leadBotId: bot.id } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: bot.id, isPrimary: true } });
  return { user, me: actor(user.id), setup, bot, project, binding };
}

async function makeTask(projectId: string, reporterId: string, no: number) {
  return db.task.create({ data: { projectId, no, title: `dual ${no}`, reporterId } });
}

describe("orca v3 dual-mode task loop", () => {
  it("rejects dispatch to a dir-missing or offline requested host with a clear code", async () => {
    const ctx = await boot();
    // 目录缺失：指定的宿主检出 dirExists=false → 409 + not_ready 类错误码
    await db.orcaHostSetup.update({ where: { id: ctx.setup.id }, data: { dirExists: false } });
    const t1 = await makeTask(ctx.project.id, ctx.user.id, 91);
    await assert.rejects(
      () => dispatchTaskToOrca(db, ctx.me, { taskId: t1.id, hostSetupId: ctx.setup.id, executionMode: "DIRECT_DEVELOP" }),
      (e: unknown) => (e as { status?: number }).status === 409 && /not_ready|unavailable|host/i.test(String((e as { code?: string }).code ?? "")),
    );
    await db.orcaHostSetup.update({ where: { id: ctx.setup.id }, data: { dirExists: true } });
    // 主机离线：心跳过期 → 同样拒绝静默改派
    await db.orcaInstance.update({ where: { id: ctx.setup.instanceId }, data: { lastHeartbeatAt: null } });
    const t2 = await makeTask(ctx.project.id, ctx.user.id, 92);
    await assert.rejects(
      () => dispatchTaskToOrca(db, ctx.me, { taskId: t2.id, hostSetupId: ctx.setup.id, executionMode: "DIRECT_DEVELOP" }),
      (e: unknown) => (e as { status?: number }).status === 409 && /not_ready|offline|host/i.test(String((e as { code?: string }).code ?? "")),
    );
    await db.orcaInstance.update({ where: { id: ctx.setup.instanceId }, data: { lastHeartbeatAt: new Date() } });
  });

  it("dispatches with chosen setup/push remote/work mode and rejects fork-upstream push remotes", async () => {
    const ctx = await boot();
    const task = await makeTask(ctx.project.id, ctx.user.id, 1);
    const res = await dispatchTaskToOrca(db, ctx.me, { taskId: task.id, hostSetupId: ctx.setup.id, pushRemoteName: "fork", workMode: "WORKER_DIRECT", executionMode: "DIRECT_DEVELOP" });
    assert.ok(res.commandId);
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: task.id } });
    assert.equal(run.targetHostSetupId, ctx.setup.id);
    assert.equal(run.targetInstanceId, ctx.setup.instanceId);
    assert.equal(run.pushRemoteName, "fork");
    assert.equal(run.workMode, "WORKER_DIRECT");
    const cmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId! } });
    assert.equal(cmd.targetInstanceId, ctx.setup.instanceId);

    const badTask = await makeTask(ctx.project.id, ctx.user.id, 2);
    await assert.rejects(() => dispatchTaskToOrca(db, ctx.me, { taskId: badTask.id, hostSetupId: ctx.setup.id, pushRemoteName: "upstream", executionMode: "DIRECT_DEVELOP" }), (e: unknown) => (e as { status?: number; code?: string }).status === 400 && (e as { code?: string }).code === "push_remote_forbidden");

    const botTask = await makeTask(ctx.project.id, ctx.user.id, 3);
    const botRes = await dispatchTaskToOrca(db, ctx.me, { taskId: botTask.id, workMode: "BOT_LED", executionMode: "PLAN_FIRST" });
    const botCmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: botRes.commandId! } });
    assert.equal(botCmd.commandType, "task.bot_led_handoff");
    assert.equal(botCmd.targetInstanceId, ctx.bot.instanceId);
    assert.match(String((JSON.parse(botCmd.payloadJson) as { body?: string }).body ?? ""), new RegExp(`OA-TASK: .*\\(${botTask.id}\\)`));
  });

  it("qa-review PASS resumes finalize and BLOCK enters a fresh-QA changes round", async () => {
    const ctx = await boot();
    const task = await makeTask(ctx.project.id, ctx.user.id, 4);
    const run = await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: ctx.project.id, targetRepoId: ctx.setup.legacyRepoId!, assignedBotId: ctx.bot.id, baseBranch: "main", status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW", checkpointJson: JSON.stringify({ step: "push", qaRound: 1, workBranch: "oa-test", remoteWorktreeRef: "wt-test" }), targetInstanceId: ctx.setup.instanceId } });
    const pass = await reviewQaNeedsReview(db, ctx.me, task.id, { decision: "PASS", note: "人工确认通过" });
    assert.equal(pass.status, "QUEUED");
    const passCmd = await db.orcaCommand.findUniqueOrThrow({ where: { id: pass.commandId! } });
    assert.equal(passCmd.commandType, "task.develop_approved");
    assert.equal((JSON.parse(passCmd.payloadJson) as { checkpoint?: { step?: string } }).checkpoint?.step, "awaiting_qa_human");
    assert.equal((JSON.parse(passCmd.checkpointJson!) as { step?: string }).step, "awaiting_qa_human");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).qaVerdict, "PASS");

    const task2 = await makeTask(ctx.project.id, ctx.user.id, 5);
    const run2 = await db.taskOrcaRun.create({ data: { taskId: task2.id, projectId: ctx.project.id, targetRepoId: ctx.setup.legacyRepoId!, assignedBotId: ctx.bot.id, baseBranch: "main", status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW", targetInstanceId: ctx.setup.instanceId } });
    const block = await reviewQaNeedsReview(db, ctx.me, task2.id, { decision: "BLOCK", note: "仍有阻断" });
    assert.equal(block.status, "CHANGES_REQUESTED");
    const run2after = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run2.id } });
    assert.equal(run2after.qaVerdict, null, "BLOCK starts a round that must pass QA again");

    const task3 = await makeTask(ctx.project.id, ctx.user.id, 6);
    const run3 = await db.taskOrcaRun.create({ data: { taskId: task3.id, projectId: ctx.project.id, targetRepoId: ctx.setup.legacyRepoId!, assignedBotId: ctx.bot.id, baseBranch: "main", status: "PR_READY", qaVerdict: "PASS", prUrl: "https://github.com/me/repo/pull/1", prNumber: 1, targetInstanceId: ctx.setup.instanceId } });
    await requestChangesOnPr(db, ctx.me, task3.id, { feedback: "请修改" });
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run3.id } })).qaVerdict, null, "ordinary changes_requested also resets QA verdict");
  });


  it("persists PINNED/AUTO selection, audits qa-review, and legacy repoId bindings lift to logical projects", async () => {
    const ctx = await boot();
    await db.projectOrcaBinding.update({ where: { id: ctx.binding.id }, data: { hostPolicy: "PINNED", defaultHostSetupId: ctx.setup.id } });
    const task = await makeTask(ctx.project.id, ctx.user.id, 7);
    const res = await dispatchTaskToOrca(db, ctx.me, { taskId: task.id, executionMode: "DIRECT_DEVELOP" });
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: task.id } });
    assert.equal(run.targetHostSetupId, ctx.setup.id);
    assert.equal(run.orcaProjectRefId, ctx.setup.projectId);
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: res.commandId! } })).targetInstanceId, ctx.setup.instanceId);

    const beforeAudit = await db.auditLog.count({ where: { action: "qa_review_pass" } });
    const qaTask = await makeTask(ctx.project.id, ctx.user.id, 8);
    await db.taskOrcaRun.create({ data: { taskId: qaTask.id, projectId: ctx.project.id, targetRepoId: ctx.setup.legacyRepoId!, assignedBotId: ctx.bot.id, baseBranch: "main", status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW", checkpointJson: JSON.stringify({ workBranch: "oa-test", remoteWorktreeRef: "wt-test" }), targetInstanceId: ctx.setup.instanceId } });
    await reviewQaNeedsReview(db, ctx.me, qaTask.id, { decision: "PASS" });
    assert.ok((await db.auditLog.count({ where: { action: "qa_review_pass" } })) > beforeAudit);
  });

});
