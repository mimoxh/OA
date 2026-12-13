import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import { computeOrcaCounts, loadOrcaOverview } from "@/lib/orca/v3/overview";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { buildV3Payloads, retargetV3Payloads } from "./v3-fixture";
import type { CurrentUser } from "@/lib/auth/dal";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";

function adminUser(id: string): CurrentUser {
  return { id, name: id, email: `${id}@x.test`, avatarColor: "#334155", title: null, roleKey: "admin", roleName: "r", roles: [], departmentId: null, departmentName: null, permissions: ["admin"], dataScopes: { ...ALL_DATA_SCOPES }, superAdmin: true, railPins: [], railOrder: [] } as CurrentUser;
}

describe("orca v3 runningWorkers 口径：跨机合并 worker 不丢不重", () => {
  it("coordinatedFrom 非空的跨机运行中 worker 计入 runningWorkers 且 activeWorkers 仅列一次", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    const role = await db.role.create({ data: { key: `v3rw-${suffix}`, name: "v3rw", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
    const u = await db.user.create({ data: { email: `v3rw-${suffix}@oa.test`, name: "a", passwordHash: "h", roleId: role.id } });
    const node = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `h-rw-${suffix}`, tokenPrefix: `oa_orca_rw_${suffix}`, platform: "win32", lastSyncedAt: new Date(), createdById: u.id } });
    const winInstall = `desktop-install-${suffix}`;
    const payloads = retargetV3Payloads(buildV3Payloads(), winInstall, `macbook-install-${suffix}`);
    await ingestBridgeSyncV3(db, node, payloads.windows, new Date());
    const inst = await db.orcaInstance.findFirstOrThrow({ where: { installationId: winInstall } });
    // 跨机合并 worker：origin 与 executor 不同实例，coordinatedFrom 非空，仍在运行。
    // 执行机是自己配对了 Bridge 的受管实例（与下一个用例同形）：authority=bridge 却既无 nodeId 也无 legacyHostId 的行是撤销节点移除留下的墓碑
    const macNode = await db.orcaBridgeNode.create({ data: { name: "MacBook", tokenHash: `h-rwm-${suffix}`, tokenPrefix: `oa_orca_rwm_${suffix}`, platform: "darwin", enabled: true, lastSyncedAt: new Date(), createdById: u.id } });
    const macInst = await db.orcaInstance.upsert({
      where: { installationId: "macbook-install" },
      create: { installationId: "macbook-install", name: "MacBook", platform: "darwin", authority: "bridge", protocolVersion: 3, nodeId: macNode.id, lastHeartbeatAt: new Date() },
      update: {},
    });
    const before = await computeOrcaCounts(db);
    await db.orcaWorker.create({
      data: {
        dispatchId: `rw-cross-${suffix}`, title: "跨机合成 Worker", state: "running",
        originInstanceId: inst.id, executorInstanceId: macInst.id, coordinatedFrom: "MimoDesktop",
      },
    });
    const after = await computeOrcaCounts(db);
    assert.equal(after.runningWorkers, before.runningWorkers + 1, "跨机运行中 worker 必须计入 runningWorkers");
    const overview = await loadOrcaOverview(db, adminUser(u.id));
    const listed = overview.activeWorkers.filter((w) => w.dispatchId === `rw-cross-${suffix}`);
    assert.equal(listed.length, 1, "activeWorkers 中同一 dispatch 仅出现一次");
  });
});

describe("orca v3 cockpit execution 回退：无 worker 行时显示 targetInstance", () => {
  it("execution.instanceName/online 回退到 run.targetInstanceId，branch 回退到 workBranch", async () => {
    const suffix = Math.random().toString(36).slice(2, 8);
    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    const role = await db.role.create({ data: { key: `v3ex-${suffix}`, name: "v3ex", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
    const u = await db.user.create({ data: { email: `v3ex-${suffix}@oa.test`, name: "a", passwordHash: "h", roleId: role.id } });
    const node = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `h-ex-${suffix}`, tokenPrefix: `oa_orca_ex_${suffix}`, platform: "win32", lastSyncedAt: new Date(), createdById: u.id } });
    const winInstall = `desktop-install-${suffix}`;
    const payloads = retargetV3Payloads(buildV3Payloads(), winInstall, `macbook-install-${suffix}`);
    await ingestBridgeSyncV3(db, node, payloads.windows, new Date());
    const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { legacyRepoId: { not: null } } });
    const repo = await db.orcaRepo.findUniqueOrThrow({ where: { id: setup.legacyRepoId! } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: { not: null } } });
    const macNode = await db.orcaBridgeNode.create({ data: { name: "MacBook", tokenHash: `h-exm-${suffix}`, tokenPrefix: `oa_orca_exm_${suffix}`, platform: "darwin", enabled: true, lastSyncedAt: new Date(), createdById: u.id } });
    const macInst = await db.orcaInstance.upsert({
      where: { installationId: "macbook-install" },
      create: { installationId: "macbook-install", name: "MacBook", platform: "darwin", authority: "bridge", protocolVersion: 3, nodeId: macNode.id, lastHeartbeatAt: new Date() },
      update: { nodeId: macNode.id, protocolVersion: 3, lastHeartbeatAt: new Date() },
    });
    const project = await db.project.create({ data: { code: `EX${suffix}`.slice(0, 20), name: "exec proj", ownerId: u.id } });
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: repo.id, isPrimary: true, defaultHostSetupId: setup.id } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: bot.id, isPrimary: true } });
    const task = await db.task.create({ data: { projectId: project.id, no: 1, title: "exec fallback task", reporterId: u.id } });
    // 无 worker 行（无 remoteDispatchId），仅 targetInstanceId + workBranch
    await db.taskOrcaRun.create({
      data: {
        taskId: task.id, projectId: project.id, targetRepoId: repo.id, assignedBotId: bot.id,
        targetInstanceId: macInst.id, baseBranch: "main", workBranch: "oa-exec-fallback",
        workMode: "WORKER_DIRECT", status: "DEVELOPING",
      },
    });
    const { getTaskOrcaRun } = await import("@/lib/orca/task-loop");
    const dto = await getTaskOrcaRun(db, adminUser(u.id) as never, task.id);
    assert.ok(dto?.execution, "execution block present");
    assert.equal(dto!.execution!.instanceName, "MacBook", "回退到 targetInstance 名称");
    assert.equal(dto!.execution!.instanceOnline, true, "回退到 targetInstance 在线状态");
    assert.equal(dto!.execution!.branch, "oa-exec-fallback", "branch 回退到 workBranch");
  });
});
