import type { OrcaWriteTx } from "@/lib/orca/v3/tx";
import "./setup-db";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { db } from "@/lib/db";
import { claimOrcaCommands, enqueueOrcaCommand, resolveCommandTarget } from "@/lib/orca/commands";
import { completeBridgeCommand, failBridgeCommand, reportBridgeCommandProgress } from "@/lib/orca/bridge-commands";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { generateNodeToken } from "@/lib/orca/bridge";
import { NextRequest } from "next/server";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";

async function boot() {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const nodeA = await db.orcaBridgeNode.create({ data: { name: "Node A", tokenHash: `route-hash-a-${suffix}`, tokenPrefix: `oa_orca_ra_${suffix}`, lastHeartbeatAt: new Date() } });
  const nodeB = await db.orcaBridgeNode.create({ data: { name: "Node B", tokenHash: `route-hash-b-${suffix}`, tokenPrefix: `oa_orca_rb_${suffix}`, lastHeartbeatAt: new Date() } });
  const hostA = await db.orcaHost.create({ data: { hostKey: `${nodeA.id}:local`, nodeId: nodeA.id, orcaHostId: "local", name: "A", kind: "local" } });
  const hostB = await db.orcaHost.create({ data: { hostKey: `${nodeB.id}:local`, nodeId: nodeB.id, orcaHostId: "local", name: "B", kind: "local" } });
  const instA = await db.orcaInstance.create({ data: { installationId: `inst-a-${suffix}`, nodeId: nodeA.id, legacyHostId: hostA.id, name: "A", protocolVersion: 3, authority: "bridge", lastHeartbeatAt: new Date() } });
  const instB = await db.orcaInstance.create({ data: { installationId: `inst-b-${suffix}`, nodeId: nodeB.id, legacyHostId: hostB.id, name: "B", protocolVersion: 3, authority: "bridge", lastHeartbeatAt: new Date() } });
  return { nodeA, nodeB, hostA, hostB, instA, instB };
}

function forbiddenKeysInJson(value: unknown, path = ""): string[] {
  const banned = new Set(["prompt", "precheck", "webhookUrl", "email", "command", "pid", "processName", "path", "checkoutPath", "localPath", "repoPath"]);
  const out: string[] = [];
  if (typeof value === "string") {
    const t = value.trim();
    if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
      try {
        out.push(...forbiddenKeysInJson(JSON.parse(t), path));
      } catch {}
    }
    return out;
  }
  if (Array.isArray(value)) value.forEach((v, i) => out.push(...forbiddenKeysInJson(v, `${path}[${i}]`)));
  else if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      if (banned.has(k)) out.push(`${path}.${k}`);
      out.push(...forbiddenKeysInJson(v, `${path}.${k}`));
    }
  }
  return out;
}

describe("Orca v3 command routing", () => {
  it("isInstanceOnline derives bridge authority and protocol-specific heartbeat windows", () => {
    const now = new Date(Date.UTC(2026, 0, 1, 12));
    assert.equal(isInstanceOnline(
      { protocolVersion: 3, authority: "bridge", lastHeartbeatAt: new Date(now.getTime() - 2 * 60_000) },
      { enabled: true },
      now,
    ), true);
    assert.equal(isInstanceOnline(
      { protocolVersion: 3, authority: "bridge", lastHeartbeatAt: new Date(now.getTime() - 3 * 60_000 - 1) },
      { enabled: true },
      now,
    ), false);
    assert.equal(isInstanceOnline(
      { protocolVersion: 2, authority: "bridge", lastHeartbeatAt: now },
      { enabled: true, lastHeartbeatAt: now, lastSyncedAt: new Date(now.getTime() - 6 * 60_000) },
      now,
    ), false, "v2 uses node.lastSyncedAt rather than a v3 heartbeat column");
    assert.equal(isInstanceOnline(
      { protocolVersion: 2, authority: "bridge", lastHeartbeatAt: now },
      { enabled: true, lastSyncedAt: new Date(now.getTime() - 4 * 60_000) },
      now,
    ), true);
    assert.equal(isInstanceOnline(
      { protocolVersion: 3, authority: "peer_view", lastHeartbeatAt: now },
      { enabled: true },
      now,
    ), false);
    assert.equal(isInstanceOnline(
      { protocolVersion: 3, authority: "bridge", lastHeartbeatAt: now },
      { enabled: false },
      now,
    ), false);
  });

  it("instance ownership beats stale nodeId for claim/progress/complete/fail", async () => {
    const { nodeA, nodeB, instA } = await boot();
    const cmd = await db.orcaCommand.create({
      data: { nodeId: nodeB.id, targetInstanceId: instA.id, commandType: "worker.send", payloadJson: "{}", status: "QUEUED" },
    });
    assert.equal((await claimOrcaCommands(db, nodeB, { limit: 10 })).length, 0, "stale nodeId cannot claim another instance");
    const claims = await claimOrcaCommands(db, nodeA, { limit: 10, now: new Date() });
    assert.equal(claims.length, 1);
    assert.equal(claims[0].id, cmd.id);
    assert.equal(claims[0].targetInstanceId, instA.id);
    assert.equal(claims[0].phase, "INITIATE");

    await assert.rejects(() => reportBridgeCommandProgress(db, nodeB, cmd.id, { statusText: "bad" }), (e: unknown) => (e as { status?: number }).status === 404);
    await assert.rejects(() => completeBridgeCommand(db, nodeB, cmd.id, {}), (e: unknown) => (e as { status?: number }).status === 404);
    await assert.rejects(() => failBridgeCommand(db, nodeB, cmd.id, { error: "bad" }), (e: unknown) => (e as { status?: number }).status === 404);
    await reportBridgeCommandProgress(db, nodeA, cmd.id, { statusText: "ok" });
    const done = await completeBridgeCommand(db, nodeA, cmd.id, { ok: true });
    assert.equal(done.status, "SUCCEEDED");
  });

  it("bot/setup targets resolve instances; offline queues and peer_view is unmanaged", async () => {
    const { nodeA, hostA, instA } = await boot();
    const repo = await db.orcaRepo.create({ data: { repoKey: `${hostA.hostKey}:repo`, hostId: hostA.id, orcaRepoId: "repo", displayName: "Repo", kind: "git" } });
    const setup = await db.orcaHostSetup.create({ data: { instanceId: instA.id, legacyRepoId: repo.id, orcaRepoId: "repo", displayName: "Repo", kind: "git" } });
    const bot = await db.orcaBot.create({ data: { botKey: `${hostA.hostKey}:bot`, hostId: hostA.id, orcaBotId: "bot", name: "Bot", instanceId: instA.id } });

    const byBot = await resolveCommandTarget(db, { botId: bot.id });
    assert.equal(byBot.instanceId, instA.id);
    const bySetup = await resolveCommandTarget(db, { hostSetupId: setup.id });
    assert.equal(bySetup.instanceId, instA.id);
    const byRepo = await resolveCommandTarget(db, { repoId: repo.id });
    assert.equal(byRepo.instanceId, instA.id);

    await db.orcaHostSetup.update({
      where: { id: setup.id },
      data: { localPath: "/tmp/controlled-repo", remotesJson: JSON.stringify([{ name: "fork", url: "https://github.com/me/repo.git" }]), pushRemoteName: "fork", forkOfKey: "github:org/repo" },
    });
    const enriched = await enqueueOrcaCommand(db as OrcaWriteTx, { nodeId: nodeA.id, targetInstanceId: instA.id, commandType: "task.direct_develop", payload: { orcaRepoId: "repo", targetRepoId: repo.id } });
    const enrichedPayload = JSON.parse((await db.orcaCommand.findUniqueOrThrow({ where: { id: enriched.id } })).payloadJson);
    assert.equal(enrichedPayload.checkoutPath, undefined);
    assert.equal(enrichedPayload.pushRemoteName, "fork");
    assert.equal(enrichedPayload.forkOfKey, "github:org/repo");
    assert.equal(enrichedPayload.remotes[0].name, "fork");
    await db.orcaCommand.update({ where: { id: enriched.id }, data: { status: "SUCCEEDED" } });

    await db.orcaInstance.update({ where: { id: instA.id }, data: { lastHeartbeatAt: new Date(Date.now() - 60 * 60_000) } });
    const queued = await enqueueOrcaCommand(db as OrcaWriteTx, { nodeId: nodeA.id, targetInstanceId: instA.id, commandType: "worker.send", payload: { x: 1 } });
    assert.equal((queued as { hostOffline?: boolean }).hostOffline, true);
    assert.equal((queued as { queued?: boolean }).queued, true);
    assert.ok((await db.orcaCommand.findUniqueOrThrow({ where: { id: queued.id } })).errorMessage?.includes("离线，指令已排队"));
    const claimed = await claimOrcaCommands(db, nodeA, { limit: 1 });
    assert.equal(claimed[0]?.id, queued.id);
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: queued.id } })).errorMessage, null, "claim 后离线排队提示应清除");

    const peer = await db.orcaInstance.create({ data: { installationId: "peer-view-x", name: "Peer", authority: "peer_view", nodeId: null } });
    await assert.rejects(
      () => enqueueOrcaCommand(db as OrcaWriteTx, { nodeId: nodeA.id, targetInstanceId: peer.id, commandType: "worker.send", payload: {} }),
      (e: unknown) => (e as { status?: number; code?: string }).status === 409 && (e as { code?: string }).code === "host_unmanaged",
    );
  });

  it("checkpoint round trips through hours of progress and lease-expiry resume", async () => {
    const { nodeA, hostA, instA } = await boot();
    const suffix = Math.random().toString(36).slice(2, 8);
    const role = await db.role.create({ data: { key: `ck-role-${suffix}`, name: "checkpoint", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
    const user = await db.user.create({ data: { email: `ck-${suffix}@oa.test`, name: "checkpoint", passwordHash: "h", roleId: role.id } });
    const repo = await db.orcaRepo.create({ data: { repoKey: `${hostA.hostKey}:ckrepo-${suffix}`, hostId: hostA.id, orcaRepoId: `ckrepo-${suffix}`, displayName: "Checkpoint Repo", kind: "git" } });
    const bot = await db.orcaBot.create({ data: { botKey: `${hostA.hostKey}:ckbot-${suffix}`, hostId: hostA.id, orcaBotId: `ckbot-${suffix}`, name: "Checkpoint Bot", instanceId: instA.id } });
    const project = await db.project.create({ data: { code: `CK${suffix}`.slice(0, 20), name: "checkpoint", ownerId: user.id } });
    const task = await db.task.create({ data: { projectId: project.id, no: 1, title: "checkpoint", reporterId: user.id } });
    const run = await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: project.id, targetRepoId: repo.id, assignedBotId: bot.id, baseBranch: "main" } });
    const cmd = await enqueueOrcaCommand(db as OrcaWriteTx, { nodeId: nodeA.id, targetInstanceId: instA.id, projectId: project.id, taskId: task.id, commandType: "task.direct_develop", payload: { x: 1, runId: run.id } });
    let now = new Date(Date.UTC(2026, 0, 1, 0));
    const first = await claimOrcaCommands(db, nodeA, { now, leaseMs: 15_000 });
    assert.equal(first.length, 1);
    for (let i = 0; i < 6; i++) {
      now = new Date(now.getTime() + 30 * 60_000);
      await reportBridgeCommandProgress(db, nodeA, cmd.id, { phase: "TRACKING", checkpoint: { step: i, token: "safe", prompt: " forbidden" }, leaseMs: 30 * 60_000 }, { now });
    }
    let row = await db.orcaCommand.findUniqueOrThrow({ where: { id: cmd.id } });
    assert.equal(row.phase, "TRACKING");
    assert.deepEqual(JSON.parse(row.checkpointJson!), { step: 5, token: "safe" });
    assert.equal(row.status, "RUNNING");
    assert.deepEqual(JSON.parse((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).checkpointJson!), { step: 5, token: "safe" }, "checkpoint mirrored into the owning TaskOrcaRun");

    // 桥死亡导致租约过期：重新 claim 是恢复执行，而不是失败/重试；checkpoint 原样返回。
    now = new Date(now.getTime() + 31 * 60_000);
    const resumed = await claimOrcaCommands(db, nodeA, { now, leaseMs: 15_000 });
    assert.equal(resumed.length, 1);
    assert.equal(resumed[0].phase, "TRACKING");
    assert.deepEqual(resumed[0].checkpoint, { step: 5, token: "safe" });
    row = await db.orcaCommand.findUniqueOrThrow({ where: { id: cmd.id } });
    assert.notEqual(row.status, "FAILED");
  });


  it("claim heartbeat updates v3 instance and reports needsInventory", async () => {
    await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
    const suffix = Math.random().toString(36).slice(2, 8);
    const generated = generateNodeToken();
    const node = await db.orcaBridgeNode.create({ data: { name: `claim-hb-${suffix}`, tokenHash: generated.hash, tokenPrefix: generated.prefix } });
    const { POST } = await import("@/app/api/orca/bridge/commands/claim/route");
    const call = (runtimeId: string) => POST(new NextRequest("http://localhost/api/orca/bridge/commands/claim", {
      method: "POST",
      headers: { Authorization: `Bearer ${generated.token}` },
      body: JSON.stringify({ installationId: `claim-inst-${suffix}`, runtimeId, bridgeVersion: "3.0.0", protocolVersion: 3 }),
    }));

    const first = await call("runtime-1");
    assert.equal(first.status, 200);
    assert.equal((await first.json()).needsInventory, true);
    const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: `claim-inst-${suffix}` } });
    assert.equal(inst.nodeId, node.id);
    assert.ok(inst.lastHeartbeatAt);

    const inventoryTime = new Date();
    await db.orcaInstance.update({ where: { id: inst.id }, data: { lastInventoryAt: inventoryTime } });
    const second = await call("runtime-1");
    assert.equal((await second.json()).needsInventory, false);

    const third = await call("runtime-2");
    assert.equal((await third.json()).needsInventory, true, "runtimeId 变化后需要重新 inventory");
    const changed = await db.orcaInstance.findUniqueOrThrow({ where: { id: inst.id } });
    assert.equal(changed.runtimeId, "runtime-2");
    assert.ok(changed.runtimeChangedAt);
  });

  it("forbidden bridge payload keys never reach persisted columns", async () => {
    const { nodeA, instA } = await boot();
    await ingestBridgeSyncV3(db, nodeA, {
      protocolVersion: 3,
      layer: "inventory",
      prompt: "bad",
      instance: { installationId: instA.installationId, runtimeId: "runtime-a", name: "A", agents: [], precheck: "bad" },
      setups: [{ orcaRepoId: "repo-x", displayName: "Repo X", kind: "git", remotes: [], path: "/tmp/x", command: "rm -rf", rootCommits: [], recentCommits: [], branches: [], unpushedBranches: [] }],
      bots: [],
      sessions: [],
      workers: [{ dispatchId: "evil-worker", workerState: "running", webhookUrl: "https://evil", email: "x@y.z", pid: 1 }],
      complete: {},
    }, new Date());

    const tables = [
      await db.orcaCommand.findMany(),
      await db.orcaInstance.findMany(),
      await db.orcaHostSetup.findMany(),
      await db.orcaWorker.findMany(),
      await db.orcaBotItem.findMany(),
      await db.orcaSession.findMany(),
    ];
    const offenders = tables.flatMap((rows, ti) => rows.flatMap((row, ri) => forbiddenKeysInJson(row, `t${ti}r${ri}`)));
    assert.deepEqual(offenders.filter((x) => !/^t2r\d+\.localPath$/.test(x)), []);
  });
});
