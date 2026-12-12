import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import { ingestBridgeSync } from "@/lib/orca/bridge";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { buildV2Payloads, buildV3Payloads } from "./v3-fixture";

async function resetDb() {
  await db.$executeRawUnsafe("PRAGMA foreign_keys=OFF");
  const tables = [
    "OrcaBotItemLink", "OrcaBotItem", "OrcaSessionEntry", "OrcaImThreadBinding", "OrcaCommand", "ProjectOrcaBot", "ProjectOrcaBinding",
    "OrcaWorker", "OrcaRun", "OrcaAutomation", "OrcaWorktree", "OrcaHostSetup", "OrcaProjectMergeSuggestion", "OrcaProjectMergeOverride",
    "OrcaPeerLink", "OrcaProject", "OrcaSession", "OrcaBot", "OrcaRepo", "OrcaHost", "OrcaInstance", "OrcaBridgeNode",
  ];
  for (const t of tables) await db.$executeRawUnsafe(`DELETE FROM "${t}"`);
  await db.$executeRawUnsafe("PRAGMA foreign_keys=ON");
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
}

async function makeNodes() {
  const windows = await db.orcaBridgeNode.create({
    data: { name: "MimoDesktop", tokenHash: "hash-win", tokenPrefix: "oa_orca_win", platform: "win32", enabled: true },
  });
  const mac = await db.orcaBridgeNode.create({
    data: { name: "MacBook", tokenHash: "hash-mac", tokenPrefix: "oa_orca_mac", platform: "darwin", enabled: true },
  });
  return { windows, mac };
}

async function assertConverged(label: string) {
  const instances = await db.orcaInstance.findMany({ orderBy: { installationId: "asc" } });
  assert.equal(instances.length, 2, `${label}: instances`);
  assert.ok(instances.every((x) => x.authority === "bridge"), `${label}: no peer_view`);

  const links = await db.orcaPeerLink.findMany({ orderBy: { name: "asc" } });
  assert.equal(links.length, 3, `${label}: peer links`);
  const dead = links.find((x) => x.name === "192.168.233.101");
  assert.ok(dead, `${label}: dead peer`);
  assert.equal(dead.reachable, false);
  assert.equal(dead.peerInstanceId, null);
  assert.equal(links.filter((x) => x.peerInstanceId).length, 2, `${label}: live reciprocal links`);

  assert.equal(await db.orcaBot.count(), 4, `${label}: bots`);
  assert.equal(await db.orcaHostSetup.count({ where: { removedAt: null } }), 24, `${label}: setups`);
  assert.equal(await db.orcaProject.count(), 19, `${label}: projects`);
  assert.equal((await db.orcaProject.findMany({ include: { hostSetups: { include: { instance: true } } } })).filter((p) => new Set(p.hostSetups.map((s) => s.instance.installationId)).size > 1 && p.kind === "git").length, 5, `${label}: cross-machine git`);
  assert.equal(await db.orcaProject.count({ where: { kind: "local_git" } }), 1, `${label}: local_git`);
  assert.equal(await db.orcaProject.count({ where: { kind: "folder" } }), 4, `${label}: folders`);
  assert.equal(await db.orcaSession.count(), 68, `${label}: sessions`);
  assert.equal(new Set((await db.orcaSession.findMany({ select: { orcaSessionId: true } })).map((s) => s.orcaSessionId)).size, 68, `${label}: unique sessions`);
  assert.equal(await db.orcaBotItem.count({ where: { status: "needs_you" } }), 1, `${label}: needs_you`);
  assert.equal(await db.orcaHost.count({ where: { kind: "environment" } }), 0, `${label}: environment hosts gone`);
  assert.equal(await db.orcaHost.count({ where: { name: "192.168.233.101" } }), 0, `${label}: no offline host`);
  assert.equal(await db.orcaRepo.count({ where: { displayName: "192.168.233.101" } }), 0);
  assert.equal(await db.orcaWorker.count(), 7, `${label}: workers`);
  assert.equal(await db.orcaWorker.count({ where: { executorHostLabel: "192.168.233.101" } }), 7, `${label}: worker labels`);
  assert.equal(await db.orcaBotItemLink.count(), 3, `${label}: item links`);
  assert.equal(await db.orcaBotItemLink.count({ where: { executorHostLabel: "192.168.233.101" } }), 3, `${label}: item link labels`);
}

async function syncV2(order: "mac-first" | "windows-first", repeat = 1) {
  await resetDb();
  const nodes = await makeNodes();
  const payloads = buildV2Payloads();
  for (let i = 0; i < repeat; i++) {
    const seq = order === "mac-first" ? (["mac", "windows"] as const) : (["windows", "mac"] as const);
    for (const which of seq) await ingestBridgeSync(db, nodes[which], payloads[which], new Date(Date.UTC(2026, 11, 8, 16, i)));
  }
  return nodes;
}

async function syncV3(order: "mac-first" | "windows-first", repeat = 1) {
  await resetDb();
  const nodes = await makeNodes();
  const payloads = buildV3Payloads();
  for (let i = 0; i < repeat; i++) {
    const seq = order === "mac-first" ? (["mac", "windows"] as const) : (["windows", "mac"] as const);
    for (const which of seq) await ingestBridgeSyncV3(db, nodes[which], payloads[which], new Date(Date.UTC(2026, 11, 8, 16, i)));
  }
  return nodes;
}

describe("Orca v3 sync convergence fixture", () => {
  it("v2-only Mac first converges and repeats idempotently", async () => {
    await syncV2("mac-first", 3);
    await assertConverged("v2 mac-first");
  });

  it("v2-only Windows first converges", async () => {
    await syncV2("windows-first", 3);
    await assertConverged("v2 windows-first");
  });

  it("v3-only both orders converge", async () => {
    await syncV3("mac-first", 3);
    await assertConverged("v3 mac-first");
    await syncV3("windows-first", 3);
    await assertConverged("v3 windows-first");
  });

  it("v2 both sides then both upgrade to v3 converges", async () => {
    const nodes = await syncV2("mac-first", 1);
    const payloads = buildV3Payloads();
    for (let i = 0; i < 3; i++) {
      await ingestBridgeSyncV3(db, nodes.windows, payloads.windows, new Date(Date.UTC(2026, 11, 8, 17, i)));
      await ingestBridgeSyncV3(db, nodes.mac, payloads.mac, new Date(Date.UTC(2026, 11, 8, 17, i)));
    }
    await assertConverged("v2 -> v3");
  });

  it("shadow environment bindings and references fold onto authoritative rows without loss", async () => {
    await resetDb();
    const nodes = await makeNodes();
    const payloads = buildV2Payloads();
    await ingestBridgeSync(db, nodes.mac, payloads.mac, new Date(Date.UTC(2026, 11, 8, 15)));

    const shadowHost = await db.orcaHost.findFirstOrThrow({ where: { nodeId: nodes.mac.id, kind: "environment" } });
    const shadowRepo = await db.orcaRepo.findFirstOrThrow({ where: { hostId: shadowHost.id, displayName: "OA" } });
    const shadowBot = await db.orcaBot.findFirstOrThrow({ where: { hostId: shadowHost.id, name: "Mimo" } });
    const shadowSession = await db.orcaSession.findFirstOrThrow({ where: { hostId: shadowHost.id, sessionKind: "bot_chat" } });

    const suffix = Date.now().toString(36);
    const role = await db.role.create({ data: { key: `fold-admin-${suffix}`, name: "折叠管理员", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
    const user = await db.user.create({ data: { email: `fold-${suffix}@oa.test`, name: "折叠管理员", passwordHash: "h", roleId: role.id } });
    const project = await db.project.create({ data: { code: `FOLD${suffix}`.slice(0, 20), name: "折叠绑定项目", ownerId: user.id } });
    const binding = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: shadowRepo.id, isPrimary: true, targetBranch: "main" } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: shadowBot.id, isPrimary: true } });
    const task = await db.task.create({ data: { projectId: project.id, no: 1, title: "折叠任务", reporterId: user.id } });
    const run = await db.taskOrcaRun.create({
      data: { taskId: task.id, projectId: project.id, targetRepoId: shadowRepo.id, assignedBotId: shadowBot.id, baseBranch: "main", sourceSessionId: shadowSession.id },
    });
    const shadowVirtual = await db.orcaBotVirtualUser.findUniqueOrThrow({ where: { botId: shadowBot.id } });
    const vuUser = await db.user.findUniqueOrThrow({ where: { id: shadowVirtual.userId } });
    await db.orcaSession.update({ where: { id: shadowSession.id }, data: { sharedProjectId: project.id, sharedAt: new Date(), sharedById: user.id } });

    await ingestBridgeSync(db, nodes.windows, payloads.windows, new Date(Date.UTC(2026, 11, 8, 15, 10)));

    const authorityHost = await db.orcaHost.findFirstOrThrow({ where: { nodeId: nodes.windows.id, kind: "local" } });
    const authRepo = await db.orcaRepo.findFirstOrThrow({ where: { hostId: authorityHost.id, orcaRepoId: shadowRepo.orcaRepoId } });
    const authBot = await db.orcaBot.findFirstOrThrow({ where: { hostId: authorityHost.id, orcaBotId: shadowBot.orcaBotId } });
    const authSession = await db.orcaSession.findFirstOrThrow({ where: { hostId: authorityHost.id, orcaSessionId: shadowSession.orcaSessionId } });

    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } })).repoId, authRepo.id);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).targetRepoId, authRepo.id);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).assignedBotId, authBot.id);
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).sourceSessionId, authSession.id);
    assert.equal(await db.projectOrcaBot.count({ where: { projectId: project.id, botId: authBot.id } }), 1);
    assert.equal(await db.orcaBotVirtualUser.count({ where: { userId: vuUser.id } }), 0, "权威 Bot 已有虚拟用户时，影子虚拟用户映射被合并清除");
    assert.ok((await db.orcaBotVirtualUser.findUniqueOrThrow({ where: { botId: authBot.id } })).userId, "权威 Bot 保留可用虚拟用户");
    assert.equal((await db.orcaSession.findUniqueOrThrow({ where: { id: authSession.id } })).sharedProjectId, project.id);
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: project.id } }), 1);

    // 折叠后再次 reconcile：绑定被上提到 OrcaProject，且同步重复不产生重复绑定。
    const lifted = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.ok(lifted.orcaProjectRefId, "binding lifted to OrcaProject");
    assert.ok(lifted.defaultHostSetupId, "binding default setup lifted");
    await ingestBridgeSync(db, nodes.windows, payloads.windows, new Date(Date.UTC(2026, 11, 8, 15, 20)));
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: project.id } }), 1);
  });

});
