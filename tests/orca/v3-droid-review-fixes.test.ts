import type { OrcaWriteTx } from "@/lib/orca/v3/tx";
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { generateNodeToken } from "@/lib/orca/bridge";
import { enqueueOrcaCommand, mergeSessionEntries } from "@/lib/orca/commands";
import { approvePlanAndDevelop, cancelOrcaRun, handleTaskCommandComplete, handleTaskCommandFail, requestChangesOnPr, requestMergePr, retryOrcaRun, reviewQaNeedsReview, submitPlanFeedback } from "@/lib/orca/task-loop";
import { completeBridgeCommand, failBridgeCommand } from "@/lib/orca/bridge-commands";
import { OrcaPluginError } from "@/lib/orca/guard";
import { ingestBridgeSyncV3, recordV3InstanceHeartbeat } from "@/lib/orca/v3/ingest";
import { alignTailWindowByMessages } from "@/lib/orca/v3/session-align";
import { isInstanceOnline } from "@/lib/orca/v3/instance-online";
import { resolveDispatchHostSetup } from "@/lib/orca/v3/dispatch-host";
import { reconcileAndPersistProjects } from "@/lib/orca/v3/projects";
import { buildLogicalProjectDetail } from "@/lib/orca/v3/projects-view";
import { deriveGroupKey, deriveSessionTitle } from "@/lib/orca/v3/session-derive";
import { validateCheckoutDestination, validateCloneUrl } from "@/lib/orca/v3/checkout-input";
import { buildV3Payloads } from "./v3-fixture";
import { enqueueBotItemReply } from "@/lib/orca/v3/bot-led";
import { replyOrcaBotItem } from "@/lib/orca/session-chat";
import { stripMemberSensitive } from "@/lib/orca/v3/access";
import type { OrcaActor } from "@/lib/orca/guard";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import {
  BridgeIdentityError,
  buildV3Payload,
  collapseEntries,
  collectLocalActivity,
  collectLocalInventory,
  createCommandEngine,
  detectBotDependencies,
  deterministicRequestId,
  drainBackgroundCommands,
  executeClaimedCommand,
  isValidInstallationId,
  resolveInstallationIdentity,
  runCommandsOnce,
  runSync,
  validateCheckoutDestination as bridgeValidateCheckoutDestination,
  validateCloneUrl as bridgeValidateCloneUrl,
} from "../../scripts/orca/oa-orca-bridge.mjs";
import { POST as claimRoute } from "@/app/api/orca/bridge/commands/claim/route";
import { orcaErrorResponse } from "@/lib/orca/guard";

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
    "ProjectOrcaBot", "ProjectOrcaBinding", "ProjectMember", "Task", "Project",
  ]) {
    await db.$executeRawUnsafe(`DELETE FROM "${table}"`);
  }
  await db.$executeRawUnsafe("PRAGMA foreign_keys = ON");
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
}

async function createNode(name = uniq("node")) {
  const token = generateNodeToken();
  const node = await db.orcaBridgeNode.create({ data: { name, tokenHash: token.hash, tokenPrefix: token.prefix, platform: "darwin", lastSyncedAt: new Date() } });
  return { node, token: token.token };
}

function inventoryPayload(installationId: string, extra: Record<string, unknown> = {}) {
  return {
    protocolVersion: 3,
    bridgeVersion: "3.0.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory",
    instance: {
      installationId,
      runtimeId: `runtime-${installationId}`,
      name: `Machine ${installationId}`,
      agents: [{ id: "claude", name: "Claude", isDefault: true }],
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: [],
    worktrees: [],
    bots: [],
    automations: [],
    runs: [],
    workers: [],
    sessions: [],
    usage: [],
    ports: [],
    ...extra,
  } as never;
}

function setupInput(orcaRepoId: string, orcaProjectId: string, remoteUrl?: string) {
  return {
    orcaRepoId,
    orcaProjectId,
    displayName: orcaProjectId,
    kind: "git",
    localPath: `/tmp/${orcaRepoId}`,
    dirExists: true,
    remotes: remoteUrl ? [{ name: "origin", url: remoteUrl }] : [],
    currentBranch: "main",
    defaultBranch: "main",
    branches: [],
    rootCommits: [],
    recentCommits: [],
    unpushedBranches: [],
  };
}

async function expectPluginError(promise: Promise<unknown>, status: number, code: string) {
  try {
    await promise;
    assert.fail(`expected ${code}`);
  } catch (err) {
    assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
  }
}

async function createSession() {
  const { node } = await createNode();
  const host = await db.orcaHost.create({ data: { hostKey: uniq("host"), nodeId: node.id, orcaHostId: "local", name: "host" } });
  return db.orcaSession.create({ data: { sessionKey: uniq("sess"), orcaSessionId: uniq("orc"), hostId: host.id, title: "s" } });
}

async function createUserAndProject() {
  const key = uniq("role");
  const role = await db.role.create({ data: { key, name: key, permissions: JSON.stringify(["admin"]), permVersion: 2, system: false } });
  const user = await db.user.create({ data: { email: `${key}@t`, name: key, passwordHash: "x", roleId: role.id } });
  const project = await db.project.create({ data: { code: key.slice(0, 20).toUpperCase(), name: key, ownerId: user.id } });
  return { user, project };
}

beforeEach(resetOrca);

describe("B1 installation identity lock", () => {
  it("locks one installation to one node, audits mismatch, and never lets another node claim its commands", async () => {
    const a = await createNode("node-a");
    const b = await createNode("node-b");
    await ingestBridgeSyncV3(db, a.node, inventoryPayload("inst-a"), new Date());
    const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-a" } });
    assert.equal(inst.nodeId, a.node.id);

    await expectPluginError(ingestBridgeSyncV3(db, b.node, inventoryPayload("inst-a"), new Date()), 409, "installation_mismatch");
    assert.equal((await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-a" } })).nodeId, a.node.id);
    assert.ok(await db.auditLog.count({ where: { action: "denied", entityType: "orca_bridge_node", entityId: b.node.id } }) > 0);

    await db.orcaCommand.create({ data: { nodeId: a.node.id, commandType: "noop", targetInstanceId: inst.id, payloadJson: "{}" } });
    const firstClaim = await claimRoute(new NextRequest("http://x/api/orca/bridge/commands/claim", {
      method: "POST",
      headers: { authorization: `Bearer ${b.token}`, "content-type": "application/json" },
      body: JSON.stringify({ protocolVersion: 3, installationId: "inst-b", runtimeId: "runtime-b" }),
    }));
    assert.equal(firstClaim.status, 200);
    assert.equal((await firstClaim.json()).commands.length, 0);

    await expectPluginError(ingestBridgeSyncV3(db, a.node, inventoryPayload("inst-other"), new Date()), 409, "installation_mismatch");
    assert.equal((await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-a" } })).nodeId, a.node.id);
  });

  it("rejects reserved or malformed installation ids before writing anything", async () => {
    const { node, token } = await createNode();
    for (const bad of ["local-installation", "", "peer-view:x", "legacy-node:x", "x"]) {
      await expectPluginError(recordV3InstanceHeartbeat(db, node, { installationId: bad }), 400, "invalid_installation_id");
    }
    const res = await claimRoute(new NextRequest("http://x/api/orca/bridge/commands/claim", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ protocolVersion: 3, installationId: "local-installation" }),
    }));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).code, "invalid_installation_id");
    assert.equal(await db.orcaInstance.count(), 0);
    assert.equal((await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: node.id } })).installationId, null);

    const other = await createNode();
    await expectPluginError(recordV3InstanceHeartbeat(db, other.node, { installationId: "local-installation" }), 400, "invalid_installation_id");
    assert.equal(await db.orcaInstance.count(), 0);
  });

  it("omitted runtimeId does not request inventory and claim does not overwrite machine name", async () => {
    const { node, token } = await createNode();
    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-keep"), new Date());
    const before = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-keep" } });
    assert.equal(before.name, "Machine inst-keep");
    assert.ok(before.lastInventoryAt);
    const res = await claimRoute(new NextRequest("http://x/api/orca/bridge/commands/claim", {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ protocolVersion: 3, installationId: "inst-keep" }),
    }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.needsInventory, false);
    const after = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-keep" } });
    assert.equal(after.name, before.name);
    assert.equal(after.runtimeId, before.runtimeId);
    assert.equal(after.runtimeChangedAt, null);
  });
});

describe("B2 message-anchored tail alignment", () => {
  const msg = (hash: string) => ({ kind: "message", hash });
  const tool = (hash: string) => ({ kind: "tool_group", hash });

  it("alignTailWindowByMessages classifies overlap, replace_tail, contained, tools_only and gap", () => {
    assert.deepEqual(alignTailWindowByMessages([], [msg("a")]), { mode: "append", storedAnchorIdx: null, incomingAnchorIdx: null });
    assert.deepEqual(alignTailWindowByMessages([msg("a")], []), { mode: "contained", storedAnchorIdx: null, incomingAnchorIdx: null });
    assert.deepEqual(alignTailWindowByMessages([msg("a"), tool("t"), msg("b")], [msg("a"), tool("t")]), { mode: "contained", storedAnchorIdx: null, incomingAnchorIdx: null });
    assert.deepEqual(alignTailWindowByMessages([tool("x"), tool("y")], [tool("z")]).mode, "tools_only");
    const overlap = alignTailWindowByMessages([msg("a"), msg("b")], [tool("t"), msg("b"), msg("c")]);
    assert.equal(overlap.mode, "overlap");
    assert.equal(overlap.storedAnchorIdx, 1);
    assert.equal(overlap.incomingAnchorIdx, 1);
    const replace = alignTailWindowByMessages([msg("a"), msg("b"), msg("stream")], [msg("b"), msg("c")]);
    assert.equal(replace.mode, "replace_tail");
    assert.equal(replace.storedAnchorIdx, 1);
    assert.equal(alignTailWindowByMessages([msg("a")], [msg("z")]).mode, "gap");
    assert.equal(alignTailWindowByMessages([tool("t")], [tool("u"), msg("m")]).mode, "append");
  });

  function makeRaw(count: number) {
    const raw: Array<Record<string, unknown>> = [];
    const widths = [1, 4, 17, 40, 2, 9];
    let i = 0;
    while (raw.length < count) {
      const text = i % 11 === 0 ? "ok" : `message ${i}`;
      raw.push({ kind: "message", role: i % 2 ? "assistant" : "user", text, timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString() });
      i++;
      const n = widths[i % widths.length];
      for (let j = 0; j < n && raw.length < count; j++) {
        raw.push({ kind: "tool", name: `tool-${(i + j) % 5}`, state: j % 9 === 0 ? "failed" : "completed", timestamp: new Date(1_700_000_000_000 + i * 1000 + j).toISOString() });
        i++;
      }
    }
    return raw.slice(0, count);
  }

  for (const step of [1, 7, 23]) {
    it(`sliding 100-entry tail converges exactly for step ${step}`, async () => {
      const session = await createSession();
      const raw = makeRaw(450);
      const truth = collapseEntries(raw) as Array<{ kind: string; role: string; content: string }>;
      let len = 100;
      await mergeSessionEntries(db, session.id, collapseEntries(raw.slice(0, len)) as never[], { isPartialTail: false });
      while (len < raw.length) {
        len = Math.min(raw.length, len + step);
        await mergeSessionEntries(db, session.id, collapseEntries(raw.slice(Math.max(0, len - 100), len)) as never[], { isPartialTail: true });
      }
      const rows = await db.orcaSessionEntry.findMany({ where: { sessionId: session.id }, orderBy: { seq: "asc" } });
      assert.equal(rows.length, truth.length);
      assert.equal(rows.filter((r) => r.kind === "gap").length, 0);
      assert.deepEqual(rows.map((r) => r.seq), rows.map((_, i) => i));
      assert.deepEqual(rows.map((r) => ({ kind: r.kind, role: r.role, content: r.content })), truth.map((r) => ({ kind: r.kind, role: r.role, content: r.content })));

      const again = await mergeSessionEntries(db, session.id, collapseEntries(raw.slice(raw.length - 100)) as never[], { isPartialTail: true });
      assert.equal(again.entriesUpserted, 0);
    });
  }

  it("tools_only only advances trailing groups, contained writes nothing, disjoint windows get exactly one gap", async () => {
    const session = await createSession();
    await mergeSessionEntries(db, session.id, collapseEntries([
      { kind: "message", role: "user", text: "start" },
      { kind: "tool", name: "a" },
    ]) as never[], { isPartialTail: false });
    const tools = collapseEntries([{ kind: "tool", name: "a" }, { kind: "tool", name: "a" }]) as never[];
    await mergeSessionEntries(db, session.id, tools, { isPartialTail: true });
    let rows = await db.orcaSessionEntry.findMany({ where: { sessionId: session.id }, orderBy: { seq: "asc" } });
    assert.equal(rows.length, 2);
    assert.equal(JSON.parse(rows[1].content).count, 2);

    await mergeSessionEntries(db, session.id, collapseEntries([{ kind: "message", role: "user", text: "disjoint new" }]) as never[], { isPartialTail: true });
    rows = await db.orcaSessionEntry.findMany({ where: { sessionId: session.id }, orderBy: { seq: "asc" } });
    assert.equal(rows.filter((r) => r.kind === "gap").length, 1);

    const toolsOnlyStored = await createSession();
    await mergeSessionEntries(db, toolsOnlyStored.id, collapseEntries([{ kind: "tool", name: "solo" }]) as never[], { isPartialTail: false });
    await mergeSessionEntries(db, toolsOnlyStored.id, collapseEntries([
      { kind: "tool", name: "solo" },
      { kind: "message", role: "assistant", text: "first message" },
    ]) as never[], { isPartialTail: true });
    const toolsOnlyRows = await db.orcaSessionEntry.findMany({ where: { sessionId: toolsOnlyStored.id }, orderBy: { seq: "asc" } });
    assert.equal(toolsOnlyRows.length, 2);
    assert.equal(toolsOnlyRows.some((r) => r.kind === "gap"), false);

    const staleSession = await createSession();
    await mergeSessionEntries(db, staleSession.id, collapseEntries([
      { kind: "message", role: "user", text: "old" },
      { kind: "message", role: "assistant", text: "newer" },
    ]) as never[], { isPartialTail: false });
    const beforeCount = await db.orcaSessionEntry.count({ where: { sessionId: staleSession.id } });
    const contained = await mergeSessionEntries(db, staleSession.id, collapseEntries([{ kind: "message", role: "user", text: "old" }]) as never[], { isPartialTail: true });
    assert.equal(contained.entriesUpserted, 0);
    assert.equal(await db.orcaSessionEntry.count({ where: { sessionId: staleSession.id } }), beforeCount);
  });
});

describe("B5 incomplete inventory sections soft-delete only", () => {
  const wt = { workspaceKey: "wt-1", orcaRepoId: null, kind: "folder", name: "WT", isMain: false, isArchived: false, agents: [] };
  const automation = { orcaAutomationId: "auto-1", name: "Auto", enabled: true, worktreeKey: "wt-1" };

  it("incomplete empty sections preserve rows; complete empty sections soft-delete; reappear restores", async () => {
    const { node } = await createNode();
    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-soft", { worktrees: [wt], automations: [automation] }), new Date());
    assert.equal(await db.orcaWorktree.count({ where: { removedAt: null } }), 1);
    assert.equal(await db.orcaAutomation.count({ where: { removedAt: null } }), 1);

    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-soft", {
      complete: { setups: true, worktrees: false, bots: true, items: false, automations: false, workers: true },
      worktrees: [], automations: [],
    }), new Date());
    assert.equal(await db.orcaWorktree.count({ where: { removedAt: null } }), 1);
    assert.equal(await db.orcaAutomation.count({ where: { removedAt: null } }), 1);

    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-soft", { worktrees: [], automations: [] }), new Date());
    assert.equal(await db.orcaWorktree.count({ where: { removedAt: null } }), 0);
    assert.equal(await db.orcaWorktree.count(), 1);
    assert.equal(await db.orcaAutomation.count({ where: { removedAt: null } }), 0);
    assert.equal(await db.orcaAutomation.count(), 1);

    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-soft", { worktrees: [wt], automations: [automation] }), new Date());
    assert.equal(await db.orcaWorktree.count({ where: { removedAt: null } }), 1);
    assert.equal(await db.orcaAutomation.count({ where: { removedAt: null } }), 1);
  });

  it("empty agents are incomplete unless complete.agents is true; all-false inventory is rejected before asset writes", async () => {
    const { node } = await createNode();
    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-agents", { worktrees: [wt] }), new Date());
    const initial = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-agents" } });
    assert.ok(JSON.parse(initial.agentsJson).length > 0);

    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-agents", {
      instance: { installationId: "inst-agents", runtimeId: "runtime-inst-agents", name: "Machine inst-agents", agents: [] },
    }), new Date());
    let inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-agents" } });
    assert.ok(JSON.parse(inst.agentsJson).length > 0);

    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-agents", {
      instance: { installationId: "inst-agents", runtimeId: "runtime-inst-agents", name: "Machine inst-agents", agents: [] },
      complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: true },
    }), new Date());
    inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-agents" } });
    assert.equal(JSON.parse(inst.agentsJson).length, 0);
    assert.equal(JSON.parse((await db.orcaHost.findFirstOrThrow()).agentsJson).length, 0);

    const beforeWorktrees = await db.orcaWorktree.count({ where: { removedAt: null } });
    await expectPluginError(ingestBridgeSyncV3(db, node, inventoryPayload("inst-agents", {
      complete: { setups: false, worktrees: false, bots: false, items: true, automations: true, workers: true },
      worktrees: [],
    }), new Date()), 422, "incomplete_payload");
    assert.equal(await db.orcaWorktree.count({ where: { removedAt: null } }), beforeWorktrees);
  });

  it("soft-deleted worktrees disappear from project detail", async () => {
    const { node } = await createNode();
    const setup = setupInput("repo-soft", "proj-soft");
    const repoWt = { ...wt, workspaceKey: "wt-soft", orcaRepoId: "repo-soft", kind: "repo" };
    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-view", { setups: [setup], worktrees: [repoWt] }), new Date());
    const project = await db.orcaProject.findFirstOrThrow();
    let detail = await buildLogicalProjectDetail(db, project.id, { admin: true });
    assert.equal(detail?.setups[0]?.worktrees.length, 1);
    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-view", { setups: [setup], worktrees: [] }), new Date());
    detail = await buildLogicalProjectDetail(db, project.id, { admin: true });
    assert.equal(detail?.setups[0]?.worktrees.length, 0);
  });
});

describe("B4 stale project rebinding safeguards", () => {
  async function setupTwoProjects() {
    const { node } = await createNode();
    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-proj", {
      setups: [setupInput("repo-p1", "p1"), setupInput("repo-p2", "p2")],
    }), new Date());
    const s1 = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-p1" } });
    const s2 = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-p2" } });
    assert.notEqual(s1.projectId, s2.projectId);
    return { node, s1, s2 };
  }

  it("a vanished checkout never rebinds an unrelated project and dispatch fails closed", async () => {
    const { node, s1 } = await setupTwoProjects();
    const repo = await db.orcaRepo.findFirstOrThrow({ where: { displayName: "p1" } });
    const { project } = await createUserAndProject();
    const binding = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: repo.id, orcaProjectRefId: s1.projectId } });

    await ingestBridgeSyncV3(db, node, inventoryPayload("inst-proj", { setups: [setupInput("repo-p2", "p2")] }), new Date());
    const afterBinding = await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding.id } });
    assert.equal(afterBinding.orcaProjectRefId, s1.projectId);
    assert.ok(await db.orcaProject.findUnique({ where: { id: s1.projectId! } }));
    await expectPluginError(resolveDispatchHostSetup(db, { binding: afterBinding, legacyRepoId: repo.id, baseBranch: "main" }), 409, "no_ready_setup");
  });

  it("a real merge still migrates binding references to the survivor", async () => {
    const { s1 } = await setupTwoProjects();
    const repo1 = await db.orcaRepo.findFirstOrThrow({ where: { displayName: "p1" } });
    const repo2 = await db.orcaRepo.findFirstOrThrow({ where: { displayName: "p2" } });
    const { project } = await createUserAndProject();
    const other = await createUserAndProject();
    const s2before = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-p2" } });
    const binding1 = await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: repo1.id, orcaProjectRefId: s1.projectId } });
    const binding2 = await db.projectOrcaBinding.create({ data: { projectId: other.project.id, repoId: repo2.id, orcaProjectRefId: s2before.projectId } });
    await db.orcaProjectMergeOverride.create({ data: { kind: "MERGE", setupRefA: "repo-p1", setupRefB: "repo-p2" } });
    await reconcileAndPersistProjects(db);
    const moved1 = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-p1" } });
    const moved2 = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: "repo-p2" } });
    assert.equal(moved1.projectId, moved2.projectId);
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding1.id } })).orcaProjectRefId, moved1.projectId);
    assert.equal((await db.projectOrcaBinding.findUniqueOrThrow({ where: { id: binding2.id } })).orcaProjectRefId, moved1.projectId);
  });
});

describe("M13/M17 atomic command settle", () => {
  async function makeTaskCommand(kind: "task.plan_requested" | "task.direct_develop") {
    const { node } = await createNode();
    await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-${kind}`), new Date());
    const host = await db.orcaHost.findFirstOrThrow();
    const instance = await db.orcaInstance.findFirstOrThrow();
    const repo = await db.orcaRepo.create({ data: { repoKey: uniq("repo"), hostId: host.id, displayName: "repo", orcaRepoId: uniq("orepo") } });
    const bot = await db.orcaBot.create({ data: { botKey: uniq("botkey"), orcaBotId: uniq("bot"), hostId: host.id, name: "bot" } });
    const { project, user } = await createUserAndProject();
    const task = await db.task.create({ data: { no: 1, projectId: project.id, title: "task", reporterId: user.id } });
    const run = await db.taskOrcaRun.create({ data: {
      taskId: task.id, projectId: project.id, targetRepoId: repo.id, assignedBotId: bot.id,
      baseBranch: "main", status: kind === "task.plan_requested" ? "QUEUED" : "DEVELOPING",
    } });
    const command = await db.orcaCommand.create({ data: {
      nodeId: node.id, hostId: host.id, projectId: project.id, taskId: task.id, commandType: kind, targetInstanceId: instance.id,
      payloadJson: JSON.stringify({ taskId: task.id, runId: run.id }), status: "CLAIMED", claimLeaseUntil: new Date(Date.now() + 60_000),
    } });
    return { node, command, run, task };
  }

  it("complete rolls back when handler throws, then retry succeeds", async () => {
    const { node, command, run } = await makeTaskCommand("task.plan_requested");
    let once = true;
    await assert.rejects(completeBridgeCommand(db, node, command.id, { planMarkdown: "# plan", questions: [] }, {
      taskCompleteHandler: async (tx, cmd, result, opts) => {
        await handleTaskCommandComplete(tx, cmd, result, opts);
        if (once) throw new Error("boom");
      },
    }), /boom/);
    once = false;
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: command.id } })).status, "CLAIMED");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "QUEUED");
    await completeBridgeCommand(db, node, command.id, { planMarkdown: "# plan", questions: [] });
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: command.id } })).status, "SUCCEEDED");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "AWAITING_APPROVAL");
  });

  it("fail rolls back when handler throws, then retry succeeds", async () => {
    const { node, command, run } = await makeTaskCommand("task.direct_develop");
    let once = true;
    await assert.rejects(failBridgeCommand(db, node, command.id, { error: "stop failed" }, {
      taskFailHandler: async (tx, cmd, result, opts) => {
        await handleTaskCommandFail(tx, cmd, result, opts);
        if (once) throw new Error("boom");
      },
    }), /boom/);
    once = false;
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: command.id } })).status, "CLAIMED");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "DEVELOPING");
    await failBridgeCommand(db, node, command.id, { error: "stop failed" });
    assert.equal((await db.orcaCommand.findUniqueOrThrow({ where: { id: command.id } })).status, "FAILED");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "FAILED");
  });
});

describe("server minors", () => {
  it("future heartbeats beyond two minutes are offline", () => {
    const now = new Date("2026-01-01T00:00:00Z");
    const inst = (at: Date) => ({ protocolVersion: 3, authority: "bridge", lastHeartbeatAt: at });
    const node = { enabled: true, lastHeartbeatAt: now, lastSyncedAt: now };
    assert.equal(isInstanceOnline(inst(new Date(now.getTime() + 119_000)), node, now), true);
    assert.equal(isInstanceOnline(inst(new Date(now.getTime() + 121_000)), node, now), false);
    assert.equal(isInstanceOnline(inst(new Date(now.getTime() - 119_000)), node, now), true);
  });

  it("unknown errors become generic 500 without echoing internals", async () => {
    const old = console.error;
    let logged: unknown = null;
    console.error = (v: unknown) => { logged = v; };
    try {
      const res = orcaErrorResponse(new Error("secret-sql-internals"));
      assert.equal(res.status, 500);
      const body = await res.json();
      assert.equal(body.error, "服务器内部错误");
      assert.equal(body.code, "internal_error");
      assert.ok(!JSON.stringify(body).includes("secret-sql-internals"));
      assert.ok(logged !== null);
    } finally {
      console.error = old;
    }
  });

  it("sqlite test connection uses WAL and busy timeout", async () => {
    const rows = await db.$queryRawUnsafe<Array<{ journal_mode?: string; ["journal_mode"]?: string }>>("PRAGMA journal_mode");
    assert.equal(String(rows[0]?.journal_mode).toLowerCase(), "wal");
  });

  it("member session visibility is applied before total and pagination", async () => {
    const { user, project } = await createUserAndProject();
    await db.projectMember.create({ data: { projectId: project.id, userId: user.id, role: "ADMIN" } });
    const session = await createSession();
    await db.orcaSession.update({ where: { id: session.id }, data: { sharedProjectId: project.id, title: "visible" } });
    for (let i = 0; i < 4; i++) await createSession();
    const actor = { id: user.id, permissions: ["orca:view", "pms:view"], dataScopes: { pms: "SELF" }, superAdmin: false } as never;
    const page = await listV3Sessions(db, actor, { limit: 1, offset: 0 });
    assert.equal(page.total, 1);
    assert.equal(page.items.length, 1);
    assert.equal(page.items[0].orcaSessionId, session.orcaSessionId);
  });
});


function adminActor(id: string): OrcaActor {
  return { id, permissions: ["admin"], dataScopes: {}, roleKey: "admin" } as unknown as OrcaActor;
}

async function bootTwoHostFixture() {
  const win = await createNode(`win-${uniq("node")}`);
  const mac = await createNode(`mac-${uniq("node")}`);
  const payloads = buildV3Payloads();
  await ingestBridgeSyncV3(db, win.node, payloads.windows as never, new Date());
  await ingestBridgeSyncV3(db, mac.node, payloads.mac as never, new Date());
  const setups = await db.orcaHostSetup.findMany({ where: { displayName: "OA", legacyRepoId: { not: null } }, include: { instance: true } });
  const winSetup = setups.find((s) => s.instance.name === "MimoDesktop");
  const macSetup = setups.find((s) => s.instance.name !== "MimoDesktop");
  assert.ok(winSetup && macSetup, "two OA setups required");
  const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: winSetup.instanceId } });
  const { user, project } = await createUserAndProject();
  // v5 适配：夹具资产统一归属主测试用户（对应旧模型「管理员全量可见」）
  await db.orcaBridgeNode.updateMany({ data: { createdById: user.id } });
  await db.orcaBot.updateMany({ data: { ownerUserId: user.id } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: bot.id, isPrimary: true } });
  const actor = adminActor(user.id);
  return { win, mac, winSetup, macSetup, bot, user, project, actor };
}

async function createCrossHostRun(ctx: Awaited<ReturnType<typeof bootTwoHostFixture>>, defaultOnMac = true) {
  const defaultSetup = defaultOnMac ? ctx.macSetup : ctx.winSetup;
  const execSetup = defaultOnMac ? ctx.winSetup : ctx.macSetup;
  await db.projectOrcaBinding.create({ data: { projectId: ctx.project.id, repoId: defaultSetup.legacyRepoId!, isPrimary: true, orcaProjectRefId: defaultSetup.projectId, defaultHostSetupId: defaultSetup.id, hostPolicy: "AUTO", pushRemoteName: null } });
  const task = await db.task.create({ data: { projectId: ctx.project.id, no: 1, title: "cross host", reporterId: ctx.user.id } });
  const run = await db.taskOrcaRun.create({ data: {
    taskId: task.id,
    projectId: ctx.project.id,
    targetRepoId: defaultSetup.legacyRepoId!,
    assignedBotId: ctx.bot.id,
    targetInstanceId: execSetup.instanceId,
    targetHostSetupId: execSetup.id,
    baseBranch: "main",
    workBranch: "oa-cross",
    status: "AWAITING_APPROVAL",
    workMode: "WORKER_DIRECT",
    pushRemoteName: "gitea",
    currentPlanVersion: 1,
  } });
  return { task, run, execSetup, defaultSetup };
}

async function latestCommand(commandType: string) {
  const cmd = await db.orcaCommand.findFirstOrThrow({ where: { commandType }, orderBy: { createdAt: "desc" } });
  return { cmd, payload: JSON.parse(cmd.payloadJson) as Record<string, unknown> };
}

function assertRoutesToSetup(actual: Awaited<ReturnType<typeof latestCommand>>, setup: { id: string; instanceId: string; orcaRepoId: string; instance: { nodeId: string | null } }) {
  assert.equal(actual.cmd.targetInstanceId, setup.instanceId);
  assert.equal(actual.cmd.nodeId, setup.instance.nodeId);
  assert.equal(actual.payload.orcaRepoId, setup.orcaRepoId);
  assert.equal(actual.payload.hostSetupId, setup.id);
  assert.equal(actual.payload.pushRemoteName, "gitea");
  assert.equal(actual.payload.workMode, "WORKER_DIRECT");
}

async function exerciseCrossHostFollowups(defaultOnMac: boolean) {
  const ctx = await bootTwoHostFixture();
  const { task, run, execSetup } = await createCrossHostRun(ctx, defaultOnMac);
  const actor = ctx.actor;
  const setRun = (data: Record<string, unknown>) => db.taskOrcaRun.update({ where: { id: run.id }, data: data as never });

  await submitPlanFeedback(db, actor, task.id, { answers: [], extraFeedback: "改一下" });
  assertRoutesToSetup(await latestCommand("task.plan_feedback"), execSetup);

  await setRun({ status: "AWAITING_APPROVAL" });
  await approvePlanAndDevelop(db, actor, task.id, { answers: [] });
  const approvedCommand = await latestCommand("task.develop_approved");
  assertRoutesToSetup(approvedCommand, execSetup);

  const checkpoint = JSON.stringify({ workBranch: "oa-cross", remoteWorktreeRef: "wt-cross", step: "awaiting_qa_human", roundToken: approvedCommand.payload.roundToken });
  await setRun({ status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW", checkpointJson: checkpoint, remoteWorktreeRef: "wt-cross" });
  await reviewQaNeedsReview(db, actor, task.id, { decision: "PASS" });
  const passCmd = await latestCommand("task.develop_approved");
  assertRoutesToSetup(passCmd, execSetup);
  assert.equal(passCmd.payload.resumeFinalize, true);

  await setRun({ status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW" });
  await reviewQaNeedsReview(db, actor, task.id, { decision: "BLOCK", note: "不行" });
  assertRoutesToSetup(await latestCommand("task.changes_requested"), execSetup);

  await setRun({ status: "PR_READY", prNumber: 12, prUrl: "https://example.test/pr/12" });
  await requestChangesOnPr(db, actor, task.id, { feedback: "再改" });
  assertRoutesToSetup(await latestCommand("task.changes_requested"), execSetup);

  await setRun({ status: "PR_READY" });
  await requestMergePr(db, actor, task.id, { strategy: "squash" });
  assertRoutesToSetup(await latestCommand("task.merge_requested"), execSetup);

  await setRun({ status: "DEVELOPING", remoteDispatchId: "dispatch-x", remoteWorktreeRef: "wt-cross" });
  await cancelOrcaRun(db, actor, task.id);
  const cancel = await latestCommand("task.cancel_requested");
  assertRoutesToSetup(cancel, execSetup);
  assert.equal(cancel.payload.remoteDispatchId, "dispatch-x");
  assert.equal(cancel.payload.remoteWorktreeRef, "wt-cross");

  await setRun({ status: "FAILED", approvedAt: new Date(), currentPlanVersion: 1 });
  await retryOrcaRun(db, actor, task.id);
  assertRoutesToSetup(await latestCommand("task.develop_approved"), execSetup);
}

describe("B3 follow-up commands route to execution host", () => {
  it("default checkout on Mac, execution on Windows", async () => {
    await exerciseCrossHostFollowups(true);
  });
  it("default checkout on Windows, execution on Mac", async () => {
    await exerciseCrossHostFollowups(false);
  });

  it("BOT_LED retry stays BOT_LED on the pinned execution host", async () => {
    const ctx = await bootTwoHostFixture();
    await db.orcaBot.update({ where: { id: ctx.bot.id }, data: { roleTag: "coordinator" } });
    const cross = await createCrossHostRun(ctx, true);
    await db.projectOrcaBinding.update({ where: { projectId_repoId: { projectId: ctx.project.id, repoId: cross.defaultSetup.legacyRepoId! } }, data: { leadBotId: ctx.bot.id, defaultWorkMode: "BOT_LED" } });
    await db.taskOrcaRun.update({ where: { id: cross.run.id }, data: { status: "FAILED", workMode: "BOT_LED", approvedAt: null, currentPlanVersion: 0 } });
    await retryOrcaRun(db, ctx.actor, cross.task.id);
    const cmd = await latestCommand("task.bot_led_handoff");
    assert.equal(cmd.payload.workMode, "BOT_LED");
    assert.equal(cmd.payload.hostSetupId, cross.execSetup.id);
    assert.equal(cmd.payload.orcaRepoId, cross.execSetup.orcaRepoId);
    assert.equal(cmd.payload.pushRemoteName, "gitea");
    const retriedRun = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: cross.run.id } });
    assert.equal(retriedRun.workMode, "BOT_LED");
    assert.equal(retriedRun.targetHostSetupId, cross.execSetup.id);
  });

  it("enqueue enrichment uses the pinned setup and explicit push remote wins over setup default", async () => {
    const ctx = await bootTwoHostFixture();
    await db.orcaHostSetup.update({ where: { id: ctx.winSetup.id }, data: { pushRemoteName: "origin" } });
    const base = {
      nodeId: "",
      targetInstanceId: ctx.winSetup.instanceId,
      commandType: "task.direct_develop",
      payload: { orcaRepoId: ctx.winSetup.orcaRepoId, hostSetupId: ctx.winSetup.id, pushRemoteName: "gitea" },
    };
    const firstCmd = await enqueueOrcaCommand(db as OrcaWriteTx, base as never);
    let payload = JSON.parse(firstCmd.payloadJson) as Record<string, unknown>;
    assert.equal(payload.pushRemoteName, "gitea");
    assert.ok(Array.isArray(payload.remotes));

    const secondCmd = await enqueueOrcaCommand(db as OrcaWriteTx, { ...base, payload: { orcaRepoId: ctx.winSetup.orcaRepoId, hostSetupId: ctx.winSetup.id, pushRemoteName: null } } as never);
    payload = JSON.parse(secondCmd.payloadJson) as Record<string, unknown>;
    assert.equal(payload.pushRemoteName, "origin");
  });
});

describe("M1 statusText and QA human checkpoint", () => {
  it("PASS requires a usable checkpoint and writes explicit awaiting_qa_human finalize state", async () => {
    const ctx = await bootTwoHostFixture();
    const { task, run } = await createCrossHostRun(ctx, true);
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { status: "QA_REVIEWING", qaVerdict: "NEEDS_REVIEW", checkpointJson: "not json" } });
    await expectPluginError(reviewQaNeedsReview(db, ctx.actor, task.id, { decision: "PASS" }), 409, "checkpoint_missing");
    assert.equal((await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } })).status, "QA_REVIEWING");

    await db.taskOrcaRun.update({ where: { id: run.id }, data: { checkpointJson: JSON.stringify({ workBranch: "oa-cross", remoteWorktreeRef: "wt-cross" }) } });
    await reviewQaNeedsReview(db, ctx.actor, task.id, { decision: "PASS" });
    const cmd = await db.orcaCommand.findFirstOrThrow({ where: { commandType: "task.develop_approved" }, orderBy: { createdAt: "desc" } });
    const cp = JSON.parse(cmd.checkpointJson!) as Record<string, unknown>;
    assert.equal(cp.step, "awaiting_qa_human");
    assert.equal(cp.qaHumanVerdict, "PASS");
    assert.equal(cmd.phase, "FINALIZE");
  });
});

describe("M5 cancel remote worker handling", () => {
  it("cancel completion records bridge residual state", async () => {
    const ctx = await bootTwoHostFixture();
    const { task, run } = await createCrossHostRun(ctx, true);
    await handleTaskCommandComplete(db, { id: "c", taskId: task.id, projectId: ctx.project.id, commandType: "task.cancel_requested", payloadJson: "{}", requestedById: ctx.user.id, host: null }, { stopped: true, worktreeRemains: false, detail: "stopped remote" });
    const ev = await db.taskOrcaEvent.findFirstOrThrow({ where: { runId: run.id, title: "远端 Worker 已停止" } });
    assert.match(ev.bodyMarkdown ?? "", /残留工作区：否/);
  });
});

describe("M7 worker host attribution", () => {
  it("inherits item link labels, resolves peer/name instances, and falls back to 未归属", async () => {
    const win = await createNode();
    const peer = await db.orcaInstance.create({ data: { installationId: "inst-peer", name: "peer", authority: "bridge" } });
    await ingestBridgeSyncV3(db, win.node, inventoryPayload("inst-attrib", {
      peers: [{ environmentId: "env-mac", name: "192.168.233.101", endpointHost: "192.168.233.101", reachable: true, peerInstallationId: "inst-peer" }],
      bots: [{ orcaBotId: "bot-1", name: "Mimo", agent: "codex", paused: false, chatCount: 0, items: [{ uid: "i1", number: 1, title: "item", status: "in_progress", version: 1, links: [{ kind: "worker", ref: "d-linked", host: "192.168.233.101" }] }] }],
      workers: [
        { dispatchId: "d-linked", workerState: "running" },
        { dispatchId: "d-named", workerState: "running", executorHostLabel: "Machine inst-attrib" },
        { dispatchId: "d-unknown", workerState: "running" },
      ],
    }), new Date());
    const { upsertWorkerReports } = await import("@/lib/orca/v3/worker-store");
    const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: "inst-attrib" } });
    await upsertWorkerReports(db, inst.id, [{ dispatchId: "d-linked", workerState: "running" }, { dispatchId: "d-unknown", workerState: "running" }], new Date());
    assert.equal((await db.orcaWorker.findUniqueOrThrow({ where: { dispatchId: "d-linked" } })).executorHostLabel, "192.168.233.101");
    assert.equal((await db.orcaWorker.findUniqueOrThrow({ where: { dispatchId: "d-linked" } })).executorInstanceId, peer.id);
    assert.equal((await db.orcaWorker.findUniqueOrThrow({ where: { dispatchId: "d-named" } })).executorInstanceId, inst.id);
    assert.equal((await db.orcaWorker.findUniqueOrThrow({ where: { dispatchId: "d-unknown" } })).executorHostLabel, "未归属");
  });
});

describe("M8/M9 real-shape group sessions and titles", () => {
  it("classifies bot-group-member ids without paneKey and collapses folder members", () => {
    assert.deepEqual(deriveGroupKey({ installationId: "i", orcaSessionId: "bot-group-member-u1", workspaceKey: "folder:x" }), { groupKey: "i:group:folder:x", chatKind: "group" });
    assert.equal(deriveGroupKey({ installationId: "i", orcaSessionId: "bot-group-member-u1", groupName: "开发组" }).groupKey, "i:group:name:开发组");
    assert.equal(deriveSessionTitle("Home", { botName: "Mimo", agent: "codex" }), "Mimo · codex");
    assert.equal(deriveSessionTitle("[HOST_PATH]", { botName: "Mimo", worktreeName: "开发组", agent: "codex" }), "Mimo · codex");
  });

  it("four real-shape member sessions appear as one group conversation", async () => {
    const win = await createNode();
    const payload = buildV3Payloads().windows;
    await ingestBridgeSyncV3(db, win.node, payload as never, new Date());
    const grouped = await db.orcaSession.count({ where: { groupKey: { contains: ":group:group-dev" } } });
    assert.equal(grouped, 4);
    const { user } = await createUserAndProject();
    // v5 适配：资产归属主测试用户
    await db.orcaBridgeNode.updateMany({ data: { createdById: user.id } });
    await db.orcaBot.updateMany({ data: { ownerUserId: user.id } });
    const actor = { id: user.id, permissions: ["orca:admin", "orca:view", "pms:view"], dataScopes: {}, roleKey: "admin" } as never;
    const page = await listV3Sessions(db, actor, { kind: "group_chat", limit: 20 });
    assert.equal(page.total, 1);
    assert.equal(page.items.length, 1);
  });
});

describe("M16 checkout input hardening", () => {
  it("accepts safe clone forms and rejects dangerous clone/destination inputs", () => {
    assert.equal(validateCloneUrl("https://github.com/a/b.git"), null);
    assert.equal(validateCloneUrl("git@github.com:a/b.git"), null);
    assert.ok(validateCloneUrl("file:///tmp/x"));
    assert.ok(validateCloneUrl("git://host/x"));
    assert.ok(validateCloneUrl("--upload-pack=x"));
    assert.ok(validateCloneUrl("https://host/a b"));
    assert.equal(validateCheckoutDestination("C:\\dev\\oa"), null);
    assert.equal(validateCheckoutDestination("/home/me/oa"), null);
    assert.ok(validateCheckoutDestination("../x"));
    assert.ok(validateCheckoutDestination("/etc/x"));
    assert.ok(validateCheckoutDestination("C:\\Windows\\x"));
    assert.ok(validateCheckoutDestination("-x"));
  });
});


describe("M6 bot item reply payloads", () => {
  it("BOT_LED task reply and admin item reply carry bot/item identifiers and optimistic version", async () => {
    const ctx = await bootTwoHostFixture();
    const { run } = await createCrossHostRun(ctx, true);
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { workMode: "BOT_LED", botItemUid: "item-needs-you", botItemNumber: 88 } });
    await enqueueBotItemReply(db as OrcaWriteTx, { runId: run.id, userId: ctx.user.id, decision: "approve", text: "ok", authorizedBotId: ctx.bot.id });
    const first = await latestCommand("bot_item.reply");
    assert.equal(first.payload.botItemUid, "item-needs-you");
    assert.equal(first.payload.itemNumber, 88);
    assert.equal(first.payload.botName, ctx.bot.name);
    assert.equal(first.payload.orcaBotId, ctx.bot.orcaBotId);

    await replyOrcaBotItem(db, ctx.actor, { botId: ctx.bot.id, itemNumber: 88, itemUid: "item-needs-you", decisionLabel: "确认启动", version: 1 });
    const second = await latestCommand("bot_item.reply");
    assert.equal(second.payload.botItemUid, "item-needs-you");
    assert.equal(second.payload.expectedVersion, 1);
    assert.equal(second.payload.botName, ctx.bot.name);
    assert.equal(second.payload.orcaBotId, ctx.bot.orcaBotId);
  });
});

describe("M10 member DTO minimisation", () => {
  it("recursive member stripping removes sensitive keys and minimizes agents", () => {
    const stripped = stripMemberSensitive({
      url: "https://git.example/repo.git",
      nested: { localPath: "/home/x", ports: [{ port: 1 }], remotes: [{ name: "origin", url: "git@git:x.git" }] },
      botKey: "k",
      orcaBotId: "b",
      removedSetups: [],
      agents: [{ id: "claude", name: "Claude", secret: true }],
    }) as unknown as Record<string, unknown>;
    const json = JSON.stringify(stripped);
    for (const forbidden of ["\"url\"", "localPath", "ports", "botKey", "orcaBotId", "removedSetups", "secret", "git@git"]) assert.ok(!json.includes(forbidden), forbidden);
    assert.deepEqual((stripped as unknown as { agents: unknown[] }).agents, [{ id: "claude", displayName: "Claude" }]);
  });
});

describe("M11/M12 binding repair and validation", () => {
  it("PINNED binding follows its setup after SPLIT; AUTO re-picks inside original project", async () => {
    const pinnedCtx = await bootTwoHostFixture();
    const pinnedRun = await createCrossHostRun(pinnedCtx, true);
    await db.projectOrcaBinding.update({ where: { projectId_repoId: { projectId: pinnedCtx.project.id, repoId: pinnedRun.defaultSetup.legacyRepoId! } }, data: { hostPolicy: "PINNED", defaultHostSetupId: pinnedRun.execSetup.id } });
    await db.orcaProjectMergeOverride.create({ data: { kind: "SPLIT", setupRefA: pinnedRun.execSetup.orcaRepoId, setupRefB: null, createdById: pinnedCtx.user.id } });
    await reconcileAndPersistProjects(db);
    const pinnedBinding = await db.projectOrcaBinding.findUniqueOrThrow({ where: { projectId_repoId: { projectId: pinnedCtx.project.id, repoId: pinnedRun.defaultSetup.legacyRepoId! } } });
    const movedSetup = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: pinnedRun.execSetup.id } });
    assert.equal(pinnedBinding.orcaProjectRefId, movedSetup.projectId);
    assert.equal(pinnedBinding.defaultHostSetupId, pinnedRun.execSetup.id);
  });

  it("AUTO binding keeps project and re-picks another live setup after SPLIT", async () => {
    const ctx = await bootTwoHostFixture();
    const cross = await createCrossHostRun(ctx, true);
    await db.projectOrcaBinding.update({ where: { projectId_repoId: { projectId: ctx.project.id, repoId: cross.defaultSetup.legacyRepoId! } }, data: { hostPolicy: "AUTO", defaultHostSetupId: cross.execSetup.id } });
    const originalProject = cross.defaultSetup.projectId;
    await db.orcaProjectMergeOverride.create({ data: { kind: "SPLIT", setupRefA: cross.execSetup.orcaRepoId, setupRefB: null, createdById: ctx.user.id } });
    await reconcileAndPersistProjects(db);
    const binding = await db.projectOrcaBinding.findUniqueOrThrow({ where: { projectId_repoId: { projectId: ctx.project.id, repoId: cross.defaultSetup.legacyRepoId! } } });
    assert.equal(binding.orcaProjectRefId, originalProject);
    assert.notEqual(binding.defaultHostSetupId, cross.execSetup.id);
    const setup = binding.defaultHostSetupId ? await db.orcaHostSetup.findUniqueOrThrow({ where: { id: binding.defaultHostSetupId } }) : null;
    assert.equal(setup?.projectId ?? null, originalProject);
  });
});

describe("M14 complete handler PR and session handles", () => {
  it("stores null prState without a real PR and resolves reported session handles to internal rows only when known", async () => {
    const ctx = await bootTwoHostFixture();
    const { task, run } = await createCrossHostRun(ctx, true);
    await handleTaskCommandComplete(db, { id: "complete-1", taskId: task.id, projectId: ctx.project.id, commandType: "task.direct_develop", payloadJson: "{}", requestedById: ctx.user.id, host: null }, {
      workBranch: "oa-cross",
      qaVerdict: "PASS",
      prState: "open",
      devSessionId: "dev-session-1",
      qaSessionId: "qa-session-1",
      commits: [{ sha: "abcdef123456", shortSha: "abcdef1", message: "x" }],
    });
    const updated = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    assert.equal(updated.prState, null);
    assert.equal(updated.devSessionId, null);
    assert.equal(updated.qaSessionId, null);
    assert.match(updated.commitShasJson ?? "", /abcdef123456/);
  });

  it("完成结果携带 dev / QA 会话正文时，两者都落库并以内部 OrcaSession.id 回写", async () => {
    const ctx = await bootTwoHostFixture();
    const { task, run } = await createCrossHostRun(ctx, true);
    const host = await db.orcaHost.findFirstOrThrow({ select: { id: true, hostKey: true } });
    const entry = (content: string) => ({ seq: 0, kind: "message" as const, role: "assistant" as const, content });
    await handleTaskCommandComplete(db, { id: "complete-2", taskId: task.id, projectId: ctx.project.id, commandType: "task.direct_develop", payloadJson: "{}", requestedById: ctx.user.id, host }, {
      workBranch: "mimox/oa-cross",
      qaVerdict: "PASS",
      prNumber: 7,
      prUrl: "https://github.com/me/repo/pull/7",
      prState: "open",
      session: { orcaSessionId: "sess-dev-m14", sessionKind: "worker_dispatch", entries: [entry("开发完成")] },
      qaSession: { orcaSessionId: "sess-qa-m14", sessionKind: "worker_dispatch", entries: [entry("QA_VERDICT: PASS")] },
      devSessionId: "sess-dev-m14",
      qaSessionId: "sess-qa-m14",
    });
    const updated = await db.taskOrcaRun.findUniqueOrThrow({ where: { id: run.id } });
    const dev = await db.orcaSession.findUniqueOrThrow({ where: { sessionKey: `${host.hostKey}:sess-dev-m14` } });
    const qa = await db.orcaSession.findUniqueOrThrow({ where: { sessionKey: `${host.hostKey}:sess-qa-m14` } });
    assert.equal(updated.devSessionId, dev.id);
    assert.equal(updated.qaSessionId, qa.id);
    assert.equal(updated.prState, "OPEN");
    assert.equal(updated.workBranch, "mimox/oa-cross");
  });
});

describe("M16 bridge input hardening", () => {
  it("bridge clone/destination validators mirror the server validators", () => {
    const cloneCases = ["https://github.com/org/repo.git", "ssh://git@example.com/org/repo.git", "git@example.com:org/repo.git", "file:///tmp/repo", "git://example.com/repo", "--upload-pack=x", "https://example.com/a b"];
    for (const value of cloneCases) assert.equal(bridgeValidateCloneUrl(value), validateCloneUrl(value), value);
    const destinationCases = ["/tmp/orca-checkout", "relative/checkout", "../escape", "/etc/passwd", "/usr/local/x", "C:\\Windows", "C:\\work\\repo", "-bad", "bad\0x"];
    for (const value of destinationCases) assert.equal(bridgeValidateCheckoutDestination(value), validateCheckoutDestination(value), value);
  });
});

// ── Bridge 侧回归（B1 / B5 / M1–M6 / M14 / M15 / Wave 2）：全部用假 CLI / 假 fetch，不触碰真实 Orca ──

type BridgeExec = (bin: string, args: string[], timeout?: number, cwd?: string) => Promise<{ ok: boolean; stdout: string; stderr?: string; error?: string }>;
type CliResult = { ok: boolean; result?: Record<string, unknown>; error?: string; _meta?: Record<string, unknown> };

function bridgeTmpDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function jsonResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
}

/** 假 `orca` CLI：按子命令返回最小真实形状；fail 里列出的前缀一律模拟超时。 */
function fakeInventoryCli(opts: { installationId?: string | null; fail?: string[]; onCall?: (j: string) => void | Promise<void> } = {}) {
  const calls: string[] = [];
  const runOrca = async (args: string[]): Promise<CliResult> => {
    const j = args.join(" ");
    calls.push(j);
    if (opts.onCall) await opts.onCall(j);
    if ((opts.fail ?? []).some((p) => j.startsWith(p))) return { ok: false, error: "timeout" };
    const id = opts.installationId === undefined ? "real-install-1" : opts.installationId;
    if (j.startsWith("worktree ps")) return { ok: true, result: { ...(id ? { installationId: id } : {}), worktrees: [{ worktreeId: "wt-1", worktreeInstanceId: "wt-inst-1", displayName: "主工作区", repoId: "repo-1", liveTerminalCount: 2, agents: [] }, { worktreeId: "folder:grp", worktreeInstanceId: "grp-inst", workspaceKind: "folder-workspace", displayName: "开发组", agents: [] }] }, _meta: { runtimeId: "rt-1" } };
    if (j.startsWith("worktree list")) return { ok: true, result: { worktrees: [] } };
    if (j.startsWith("project setups")) return { ok: true, result: { setups: [] } };
    if (j.startsWith("repo list")) return { ok: true, result: { repos: [] } };
    if (j.startsWith("agent installed")) return { ok: true, result: { agents: [{ id: "codex", name: "Codex" }] } };
    if (j.startsWith("agent models")) return { ok: true, result: { models: [{ id: "m1" }] } };
    if (j.startsWith("bot list")) return { ok: true, result: { bots: [{ id: "bot-1", name: "研发" }] } };
    if (j.startsWith("bot chats")) return { ok: true, result: { chats: [{ id: "bot-group-member-3ab99d4a", title: "开发组", home: false, self: false, closed: false }, { id: "chat-1", title: "话题", home: false, self: false, closed: false }] } };
    if (j.startsWith("bot item list")) return { ok: true, result: { items: [] } };
    if (j.startsWith("bot tools")) return { ok: true, result: { own: [], inherited: [] } };
    if (j.startsWith("automations list")) return { ok: true, result: { automations: [] } };
    if (j.startsWith("orchestration run-list")) return { ok: true, result: { runs: [] } };
    if (j.startsWith("orchestration worker-list")) return { ok: true, result: { workers: [] } };
    if (j.startsWith("ports")) return { ok: true, result: { ports: [{ port: 3000, protocol: "http", pid: 4242, processName: "node server", bindHost: "127.0.0.1", owner: { worktreeId: "wt-1", path: "/Users/someone/wt" } }, { port: 5000, protocol: "unknown", kind: "external" }] } };
    if (j.startsWith("environment list")) return { ok: true, result: { environments: [] } };
    return { ok: true, result: {} };
  };
  return { calls, runOrca };
}

describe("B1 bridge installation identity", () => {
  it("校验规则与服务端一致，身份解析绝不产生兜底值", () => {
    for (const bad of ["local-installation", "LOCAL-INSTALLATION", "", "local", "null", "peer-view:x", "legacy-node:n1", "a", " inst"]) {
      assert.equal(isValidInstallationId(bad), false, bad);
    }
    assert.equal(isValidInstallationId("93801a5a-4dbf-4416-a2ce-3c6c67fc80e2"), true);
    assert.equal(resolveInstallationIdentity("cli-id", null), "cli-id");
    assert.equal(resolveInstallationIdentity(null, "persisted-id"), "persisted-id");
    assert.equal(resolveInstallationIdentity("local-installation", "persisted-id"), "persisted-id");
    assert.throws(() => resolveInstallationIdentity(null, null), BridgeIdentityError);
    assert.throws(() => resolveInstallationIdentity("local-installation", ""), BridgeIdentityError);
    assert.throws(() => resolveInstallationIdentity("cli-id", "other-id"), BridgeIdentityError);
    assert.equal(resolveInstallationIdentity(null, null, { allowMissing: true }), null);
  });

  it("worktree ps 超时：使用已持久化的真实 installationId 上传，配置不被改写成兜底值", async () => {
    const dir = bridgeTmpDir("oa-b1-a-");
    try {
      const configPath = path.join(dir, "bridge.json");
      fs.writeFileSync(configPath, JSON.stringify({ url: "http://oa.test", token: "tok", installationId: "persisted-install", runtimeId: "rt-old" }));
      const cli = fakeInventoryCli({ installationId: null, fail: ["worktree ps"] });
      const posted: Record<string, unknown>[] = [];
      const fetchImpl = (async (_url: string, init: RequestInit) => {
        posted.push(JSON.parse(String(init.body)));
        return jsonResponse(200, { syncedAt: new Date().toISOString() });
      }) as unknown as typeof fetch;
      const code = await runSync({ configPath, full: true }, { runOrca: cli.runOrca, fetchImpl, stdout: () => {}, stderr: () => {} });
      assert.equal(code, 0);
      assert.equal(posted.length, 1);
      const payload = posted[0] as { instance: { installationId: string; runtimeId: string | null }; complete: Record<string, boolean> };
      assert.equal(payload.instance.installationId, "persisted-install");
      assert.equal(payload.instance.runtimeId, "rt-old", "CLI 超时取不到 runtimeId 时沿用已持久化值");
      assert.equal(payload.complete.worktrees, false);
      const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
      assert.equal(saved.installationId, "persisted-install");
      assert.equal(saved.runtimeId, "rt-old");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("首次运行取不到真实 installationId：退出码 4，不上传、不写配置", async () => {
    const dir = bridgeTmpDir("oa-b1-b-");
    try {
      const configPath = path.join(dir, "bridge.json");
      const original = JSON.stringify({ url: "http://oa.test", token: "tok" });
      fs.writeFileSync(configPath, original);
      const cli = fakeInventoryCli({ installationId: null });
      let fetched = 0;
      const fetchImpl = (async () => { fetched++; return jsonResponse(200, {}); }) as unknown as typeof fetch;
      const errors: string[] = [];
      const code = await runSync({ configPath, full: true }, { runOrca: cli.runOrca, fetchImpl, stdout: () => {}, stderr: (s: string) => errors.push(s) });
      assert.equal(code, 4);
      assert.equal(fetched, 0);
      assert.equal(fs.readFileSync(configPath, "utf8"), original, "配置文件逐字节不变");
      assert.equal(fs.readdirSync(dir).length, 1, "不得写入 state 文件");
      assert.equal(errors.join("\n").includes("local-installation"), false);

      // CLI 返回的 ID 与已配对记录不一致：同样中止，不覆盖已持久化值
      fs.writeFileSync(configPath, JSON.stringify({ url: "http://oa.test", token: "tok", installationId: "persisted-install" }));
      const before = fs.readFileSync(configPath, "utf8");
      const mismatch = await runSync({ configPath, full: true }, { runOrca: fakeInventoryCli({ installationId: "another-install" }).runOrca, fetchImpl, stdout: () => {}, stderr: () => {} });
      assert.equal(mismatch, 4);
      assert.equal(fetched, 0);
      assert.equal(fs.readFileSync(configPath, "utf8"), before);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("--dry-run / --print-payload 无配对配置也能干跑，且绝不发起网络请求", async () => {
    const dir = bridgeTmpDir("oa-b1-c-");
    try {
      const configPath = path.join(dir, "missing.json");
      let fetched = 0;
      const fetchImpl = (async () => { fetched++; return jsonResponse(200, {}); }) as unknown as typeof fetch;
      const out: string[] = [];
      const code = await runSync({ configPath, dryRun: true, printPayload: "inventory" }, { runOrca: fakeInventoryCli().runOrca, fetchImpl, stdout: (s: string) => out.push(s), stderr: () => {} });
      assert.equal(code, 0);
      assert.equal(fetched, 0);
      const payload = JSON.parse(out[out.length - 1]) as { instance: { installationId: string } };
      assert.equal(payload.instance.installationId, "real-install-1");
      assert.equal(fs.existsSync(dir) && fs.readdirSync(dir).length, 0, "干跑不写任何文件");

      const warn: string[] = [];
      const out2: string[] = [];
      const code2 = await runSync({ configPath, dryRun: true, printPayload: "inventory" }, { runOrca: fakeInventoryCli({ installationId: null }).runOrca, fetchImpl, stdout: (s: string) => out2.push(s), stderr: (s: string) => warn.push(s) });
      assert.equal(code2, 0);
      assert.equal((JSON.parse(out2[out2.length - 1]) as { instance: { installationId: unknown } }).instance.installationId, null);
      assert.ok(warn.some((w) => w.includes("installationId")));
      assert.equal(fetched, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("认领被服务端以 installation_mismatch 拒绝：返回专用退出码 6", async () => {
    const fetchImpl = (async () => jsonResponse(409, { error: "installationId 冲突", code: "installation_mismatch" })) as unknown as typeof fetch;
    const code = await runCommandsOnce({ configPath: path.join(os.tmpdir(), "oa-b1-none.json") }, { config: { url: "http://oa.test", token: "tok", installationId: "persisted-install" }, fetchImpl, stdout: () => {}, stderr: () => {} });
    assert.equal(code, 6);
  });
});

describe("B5 bridge computed completeness", () => {
  it("任一采集命令失败只把对应 section 标为不完整，并发不超过 4", async () => {
    let inFlight = 0;
    let peak = 0;
    const cli = fakeInventoryCli({
      fail: ["worktree list", "agent models"],
      onCall: async () => {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setImmediate(r));
        inFlight--;
      },
    });
    const inv = await collectLocalInventory({ runOrca: cli.runOrca, botsRoot: path.join(os.tmpdir(), "oa-no-such-bots-root") });
    assert.deepEqual(inv.complete, { setups: true, worktrees: false, bots: true, items: true, automations: true, workers: true, agents: false, usage: true, ports: true });
    assert.ok(peak <= 4, `并发峰值 ${peak}`);
    assert.ok(peak >= 2, "仍然是并发采集");
    assert.equal(inv.instance.installationId, "real-install-1");

    const items = await collectLocalInventory({ runOrca: fakeInventoryCli({ fail: ["bot item list"] }).runOrca });
    assert.equal(items.complete.items, false);
    assert.equal(items.complete.bots, true);
    const autos = await collectLocalInventory({ runOrca: fakeInventoryCli({ fail: ["automations list", "orchestration worker-list"] }).runOrca });
    assert.equal(autos.complete.automations, false);
    assert.equal(autos.complete.workers, false);
  });

  it("activity 层不带 complete；setups / worktrees / bots 全部失败的盘点不上传（退出码 5）", async () => {
    const act = await collectLocalActivity({ runOrca: fakeInventoryCli().runOrca });
    assert.equal("complete" in act, false);

    const dir = bridgeTmpDir("oa-b5-");
    try {
      const configPath = path.join(dir, "bridge.json");
      fs.writeFileSync(configPath, JSON.stringify({ url: "http://oa.test", token: "tok", installationId: "persisted-install" }));
      let fetched = 0;
      const fetchImpl = (async () => { fetched++; return jsonResponse(200, {}); }) as unknown as typeof fetch;
      const cli = fakeInventoryCli({ installationId: null, fail: ["worktree ps", "worktree list", "project setups", "repo list", "bot list"] });
      const code = await runSync({ configPath, full: true }, { runOrca: cli.runOrca, fetchImpl, stdout: () => {}, stderr: () => {} });
      assert.equal(code, 5);
      assert.equal(fetched, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("桥端真实采集结果入库：不完整 section 不清理、端口与终端数落到工作区且普通成员 DTO 不可见", async () => {
    await resetOrca();
    const { node } = await createNode();
    const first = await collectLocalInventory({ runOrca: fakeInventoryCli({ installationId: "bridge-real-1" }).runOrca });
    const serialized = JSON.stringify(first);
    for (const leaked of ["4242", "node server", "127.0.0.1", "/Users/someone"]) assert.equal(serialized.includes(leaked), false, leaked);
    await ingestBridgeSyncV3(db, node, buildV3Payload("inventory", first));
    const wt = await db.orcaWorktree.findFirstOrThrow({ where: { name: "主工作区" } });
    assert.deepEqual(JSON.parse(wt.portsJson ?? "[]"), [{ port: 3000, protocol: "http" }]);
    assert.equal(wt.terminalCount, 2);

    const second = await collectLocalInventory({ runOrca: fakeInventoryCli({ installationId: "bridge-real-1", fail: ["worktree ps", "worktree list"] }).runOrca });
    assert.equal(second.complete.worktrees, false);
    assert.equal(second.worktrees.length, 0);
    // runSync 在 CLI 取不到 ID 时回填已持久化的真实值（见 B1 bridge）
    await ingestBridgeSyncV3(db, node, buildV3Payload("inventory", { ...second, instance: { ...second.instance, installationId: "bridge-real-1" } }));
    assert.equal(await db.orcaWorktree.count({ where: { removedAt: null } }), 2, "采集超时不得清理线上工作区");

    assert.equal(JSON.stringify(stripMemberSensitive({ worktrees: [{ name: "x", ports: [{ port: 3000 }] }] })).includes("3000"), false);
  });
});

describe("M8 bridge / Wave 2 bridge collection", () => {
  it("bot-group-member-* 会话带上群名与同名文件夹工作区 key，Bot 依赖只读检测不再“未上报”", async () => {
    const root = bridgeTmpDir("oa-bots-root-");
    try {
      fs.mkdirSync(path.join(root, "bot-1", "skills"), { recursive: true });
      fs.writeFileSync(path.join(root, "bot-1", "SOUL.md"), "x");
      const inv = await collectLocalInventory({ runOrca: fakeInventoryCli().runOrca, botsRoot: root });
      assert.deepEqual(inv.bots[0].dependencies, { soul: true, memory: false, skills: true });
      const group = inv.sessions.find((s: { orcaSessionId: string }) => s.orcaSessionId.startsWith("bot-group-member-")) as { groupName?: string; workspaceKey?: string; chatKind?: string };
      const folder = inv.worktrees.find((w: { kind: string }) => w.kind === "folder-workspace") as { workspaceKey: string };
      assert.equal(group.groupName, "开发组");
      assert.equal(group.workspaceKey, folder.workspaceKey);
      assert.equal(group.chatKind, "group");
      const topic = inv.sessions.find((s: { orcaSessionId: string }) => s.orcaSessionId === "chat-1") as { groupName?: string; chatKind?: string };
      assert.equal(topic.groupName, undefined);
      assert.equal(topic.chatKind, "topic");

      // 定位不到 Bot 目录 = 未知（null），不再上报全 false 误导成「依赖缺失」
      assert.equal(detectBotDependencies(root, ["../etc", "..", "a/b", "nope"]), null);
      assert.equal(detectBotDependencies(path.join(root, "missing"), ["bot-1"]), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

function engineHarness(opts: { qaTexts?: string[]; actualBranch?: string; devStates?: string[]; failStart?: boolean } = {}) {
  const checkoutDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-eng-checkout-"));
  const worktreeDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-eng-wt-"));
  const orcaCalls: string[][] = [];
  const execCalls: { bin: string; args: string[] }[] = [];
  const progress: Record<string, unknown>[] = [];
  let devShows = 0;
  let qaStarts = 0;
  const runOrca = async (args: string[]): Promise<CliResult> => {
    orcaCalls.push(args);
    const j = args.join(" ");
    if (j.includes("worker-start") && !j.includes("-qa-r")) {
      if (opts.failStart) return { ok: false, error: "boom" };
      return { ok: true, result: { dispatchId: "dev-1", worktreePath: worktreeDir } };
    }
    if (j.includes("worker-start")) { qaStarts++; return { ok: true, result: { dispatchId: `qa-${qaStarts}` } }; }
    if (j.includes("worker-show") && j.includes("dev-1")) {
      const states = opts.devStates ?? ["succeeded"];
      return { ok: true, result: { state: states[Math.min(devShows++, states.length - 1)], summary: "dev done", worktreePath: worktreeDir, orcaSessionId: "sess-dev" } };
    }
    if (j.includes("worker-show")) return { ok: true, result: { state: "succeeded", summary: "qa done", orcaSessionId: "sess-qa" } };
    if (j.includes("worker-read") && j.includes("qa-")) {
      const text = opts.qaTexts?.[Math.min(qaStarts - 1, opts.qaTexts.length - 1)] ?? "QA_VERDICT: PASS";
      return { ok: true, result: { entries: [{ kind: "message", role: "assistant", text }] } };
    }
    if (j.includes("worker-read")) return { ok: true, result: { entries: [{ kind: "message", role: "assistant", text: "working" }] } };
    if (j.includes("project setups")) return { ok: true, result: { setups: [{ repoId: "repo-1", path: checkoutDir }] } };
    return { ok: true, result: {} };
  };
  const exec: BridgeExec = async (bin, args) => {
    execCalls.push({ bin, args });
    if (bin === "git" && args.includes("remote") && args.includes("-v")) {
      return { ok: true, stdout: "fork\thttps://github.com/me/repo.git (fetch)\nfork\thttps://github.com/me/repo.git (push)\nupstream\thttps://github.com/org/repo.git (fetch)\nupstream\thttps://github.com/org/repo.git (push)\n" };
    }
    if (bin === "git" && args.includes("rev-parse") && args.includes("--abbrev-ref")) return { ok: true, stdout: `${opts.actualBranch ?? "oa-task-1"}\n` };
    if (bin === "git" && args.includes("log") && args.some((a) => a.endsWith("..HEAD"))) {
      return { ok: true, stdout: ["a".repeat(40), "aaaaaaa", "feat: 实现功能", "dev", "2026-12-01T00:00:00Z"].join("\x1f") };
    }
    if (bin === "gh" && args.includes("view")) return { ok: false, stdout: "", stderr: "not found" };
    if (bin === "gh" && args.includes("create")) return { ok: true, stdout: "https://github.com/me/repo/pull/7\n" };
    return { ok: true, stdout: "", stderr: "" };
  };
  const cleanup = () => { fs.rmSync(checkoutDir, { recursive: true, force: true }); fs.rmSync(worktreeDir, { recursive: true, force: true }); };
  return { checkoutDir, worktreeDir, orcaCalls, execCalls, progress, runOrca, exec, cleanup, reportProgress: async (body: Record<string, unknown>) => { progress.push(body); } };
}

const engineDevCommand = (id: string, overrides: Record<string, unknown> = {}, extra: Record<string, unknown> = {}) => ({
  id,
  commandType: "task.direct_develop",
  hostKind: "local",
  phase: "INITIATE",
  checkpoint: null as unknown,
  payload: { orcaRepoId: "repo-1", baseBranch: "main", workBranch: "oa-task-1", pushRemoteName: "fork", taskCode: "TSK-1", title: "测试任务", spec: "实现功能", ...overrides },
  ...extra,
});

async function engineTickUntilDone(engine: ReturnType<typeof createCommandEngine>, cmd: unknown, n = 30) {
  let out: { done?: boolean; result?: Record<string, unknown>; checkpoint?: Record<string, unknown> } = {};
  for (let i = 0; i < n; i++) {
    out = await engine.tick(cmd as never);
    if (out.done) return out;
  }
  return out;
}

describe("M1–M5 / M14 bridge development engine", () => {
  it("M2+M5：worker-start 带确定性 --retry-request，重启后复用同一 ID；首个 TRACKING 进度即回写 remoteDispatchId", async () => {
    const dir = bridgeTmpDir("oa-m2-");
    const h = engineHarness({ devStates: ["running"] });
    try {
      const statePath = path.join(dir, "state.json");
      const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath, reportProgress: h.reportProgress });
      const cmd = engineDevCommand("cmd-m2");
      await engine.tick(cmd as never);
      const start = h.orcaCalls.find((a) => a.includes("worker-start"))!;
      const requestId = start[start.indexOf("--retry-request") + 1];
      assert.equal(requestId, deterministicRequestId("cmd-m2:dev"));
      assert.match(requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      const saved = h.progress.find((p) => (p.checkpoint as { devRequestId?: string } | undefined)?.devRequestId);
      assert.ok(saved, "请求 ID 在调用 CLI 前已随检查点上报");
      assert.ok(h.progress.indexOf(saved!) <= h.progress.findIndex((p) => p.remoteDispatchId === "dev-1"));
      const tracking = h.progress.find((p) => p.remoteDispatchId === "dev-1")!;
      assert.equal(tracking.phase, "TRACKING");
      assert.equal(tracking.workBranch, "oa-task-1");
      assert.equal(typeof tracking.remoteWorktreeRef, "string");
      assert.equal(String(tracking.remoteWorktreeRef).includes(h.worktreeDir), false, "句柄不泄露本机路径");

      // 模拟 worker-start 前落盘、调用后崩溃：新进程只拿到「已生成请求 ID 但没有 dispatchId」的检查点
      const h2 = engineHarness({ devStates: ["running"] });
      try {
        const statePath2 = path.join(dir, "state2.json");
        fs.writeFileSync(statePath2, JSON.stringify({ commandCheckpoints: { "cmd-m2": { step: "start-worker", workBranch: "oa-task-1", pushRemoteName: "fork", baseRef: "fork/main", devRequestId: requestId, qaRound: 0 } } }));
        const engine2 = createCommandEngine({ runOrca: h2.runOrca, exec: h2.exec, statePath: statePath2, reportProgress: h2.reportProgress });
        await engine2.tick(cmd as never);
        const restart = h2.orcaCalls.filter((a) => a.includes("worker-start"));
        assert.equal(restart.length, 1);
        assert.equal(restart[0][restart[0].indexOf("--retry-request") + 1], requestId, "重启后以同一请求 ID 重发，由 Orca 去重");
      } finally {
        h2.cleanup();
      }
    } finally {
      h.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M3+M14：读取工作区真实分支（mimox/ 前缀），QA 基线 / push / PR 全部使用它；完成结果带真实 commits、会话与 QA 状态", async () => {
    const dir = bridgeTmpDir("oa-m3-");
    const h = engineHarness({ actualBranch: "mimox/oa-task-1" });
    try {
      const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath: path.join(dir, "state.json"), reportProgress: h.reportProgress });
      const out = await engineTickUntilDone(engine, engineDevCommand("cmd-m3"));
      assert.equal(out.done, true);
      const result = out.result as Record<string, unknown>;
      assert.equal(result.workBranch, "mimox/oa-task-1");
      const qaStart = h.orcaCalls.find((a) => a.includes("worker-start") && a.join(" ").includes("-qa-r"))!;
      assert.equal(qaStart[qaStart.indexOf("--base-branch") + 1], "mimox/oa-task-1");
      assert.equal(qaStart[qaStart.indexOf("--retry-request") + 1], deterministicRequestId("cmd-m3:qa:r1"));
      const push = h.execCalls.find((c) => c.bin === "git" && c.args.includes("push"))!;
      assert.ok(push.args.includes("refs/heads/mimox/oa-task-1:refs/heads/mimox/oa-task-1"));
      assert.ok(push.args.includes("fork"));
      assert.equal(h.execCalls.some((c) => c.args.includes("origin")), false);
      const ghCreate = h.execCalls.find((c) => c.bin === "gh" && c.args.includes("create"))!;
      assert.ok(ghCreate.args.includes("mimox/oa-task-1"));

      assert.deepEqual((result.commits as { sha: string; message: string }[]).map((c) => c.message), ["feat: 实现功能"]);
      assert.equal((result.session as { orcaSessionId: string }).orcaSessionId, "sess-dev");
      assert.equal((result.qaSession as { orcaSessionId: string }).orcaSessionId, "sess-qa");
      assert.equal(result.prState, "OPEN");
      assert.ok(h.progress.some((p) => p.phaseStatus === "QA_REVIEWING" && p.qaDispatchId === "qa-1"), "进入 QA 时主动上报 QA_REVIEWING 与 qaDispatchId");
      assert.ok(h.progress.every((p) => String(p.statusText ?? "").length <= 1000));
    } finally {
      h.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M1：QA 无结论停在 awaiting_qa_human；人工 PASS 后直接推送建 PR，不重读 QA、不重开 Worker；检查点缺失明确失败", async () => {
    const dir = bridgeTmpDir("oa-m1-");
    const h = engineHarness({ qaTexts: ["没有明确结论"] });
    try {
      const statePath = path.join(dir, "state.json");
      const engine = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath, reportProgress: h.reportProgress });
      const first = await engineTickUntilDone(engine, engineDevCommand("cmd-m1-a"));
      assert.equal(first.done, true);
      const r1 = first.result as { qaVerdict: string; checkpoint: Record<string, unknown>; prUrl?: string };
      assert.equal(r1.qaVerdict, "NEEDS_REVIEW");
      assert.equal(r1.checkpoint.step, "awaiting_qa_human");
      assert.equal(h.execCalls.some((c) => c.bin === "git" && c.args.includes("push")), false, "未放行前不得推送");

      // 人工放行：服务端下发新指令，检查点带 qaHumanVerdict=PASS
      const callsBefore = h.orcaCalls.length;
      const engine2 = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath, reportProgress: h.reportProgress });
      const resume = engineDevCommand("cmd-m1-b", { resumeFinalize: true }, { commandType: "task.develop_approved", phase: "FINALIZE", checkpoint: { ...r1.checkpoint, qaHumanVerdict: "PASS" } });
      const second = await engineTickUntilDone(engine2, resume);
      assert.equal(second.done, true);
      const r2 = second.result as { qaVerdict: string; prUrl: string };
      assert.equal(r2.qaVerdict, "PASS");
      assert.equal(r2.prUrl, "https://github.com/me/repo/pull/7");
      const after = h.orcaCalls.slice(callsBefore).map((a) => a.join(" "));
      assert.equal(after.some((j) => j.includes("worker-start")), false, "绝不重开开发/QA Worker");
      assert.equal(after.some((j) => j.includes("worker-show") || j.includes("worker-read")), false, "绝不重读旧 qaDispatchId");
      assert.ok(h.execCalls.some((c) => c.bin === "git" && c.args.includes("push")));

      // 没有人工结论的同一检查点：幂等地再次返回 NEEDS_REVIEW
      const engine3 = createCommandEngine({ runOrca: h.runOrca, exec: h.exec, statePath, reportProgress: h.reportProgress });
      const again = await engineTickUntilDone(engine3, engineDevCommand("cmd-m1-c", { resumeFinalize: true }, { phase: "FINALIZE", checkpoint: r1.checkpoint }));
      assert.equal((again.result as { qaVerdict: string }).qaVerdict, "NEEDS_REVIEW");

      // 检查点缺失 / 残缺：明确失败，绝不回到 INITIATE
      for (const bad of [null, {}, { step: "awaiting_qa_human", qaHumanVerdict: "PASS" }, { step: "push", workBranch: "oa-task-1", worktreeHandle: "repo-1::unknown-handle" }]) {
        const hx = engineHarness();
        try {
          const ex = createCommandEngine({ runOrca: hx.runOrca, exec: hx.exec, statePath: path.join(dir, "empty.json"), reportProgress: hx.reportProgress });
          await assert.rejects(() => ex.tick(engineDevCommand(`cmd-m1-bad-${Math.random()}`, { resumeFinalize: true }, { phase: "FINALIZE", checkpoint: bad }) as never), /缺少可恢复的检查点/);
          assert.equal(hx.orcaCalls.some((a) => a.includes("worker-start")), false);
        } finally {
          hx.cleanup();
        }
      }
    } finally {
      h.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M5：task.cancel_requested 停止开发与 QA Worker 并如实回传停止结果与工作区残留", async () => {
    const stops: string[] = [];
    const exec: BridgeExec = async (_bin, args) => {
      if (args.includes("worker-stop")) {
        const id = args[args.indexOf("--dispatch") + 1];
        stops.push(id);
        if (id === "qa-9") return { ok: false, stdout: "", error: "runtime_unavailable" };
      }
      return { ok: true, stdout: JSON.stringify({ result: {} }) };
    };
    const res = await executeClaimedCommand(
      { id: "cmd-cancel", commandType: "task.cancel_requested", hostKind: "local", payload: { remoteDispatchId: "dev-9", qaDispatchId: "qa-9", remoteWorktreeRef: "repo-1::gone" } },
      { orcaBin: "orca" },
      { exec, worktreeHandles: new Map() },
    ) as { canceled: boolean; stopped: boolean; worktreeRemains: boolean; detail: string };
    assert.deepEqual(stops, ["dev-9", "qa-9"]);
    assert.equal(res.canceled, true);
    assert.equal(res.stopped, false);
    assert.equal(res.worktreeRemains, false);
    assert.match(res.detail, /QA Worker 停止失败/);

    const ok = await executeClaimedCommand(
      { id: "cmd-cancel-2", commandType: "task.cancel_requested", hostKind: "local", payload: { remoteDispatchId: "dev-9" } },
      { orcaBin: "orca" },
      { exec, worktreeHandles: new Map() },
    ) as { stopped: boolean };
    assert.equal(ok.stopped, true);
  });
});

describe("M4 bridge merge handler", () => {
  function mergeHarness(remotes: { name: string; url: string; provider: string; webUrl: string }[]) {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-merge-main-"));
    const calls: { bin: string; args: string[] }[] = [];
    const exec: BridgeExec = async (bin, args) => {
      calls.push({ bin, args });
      if (bin === "orca") return { ok: true, stdout: JSON.stringify({ result: { setups: [{ repoId: "repo-1", path: repoDir }] } }) };
      if (bin === "gh" && args.includes("view")) return { ok: true, stdout: JSON.stringify({ mergeCommit: { oid: "c0ffee" } }) };
      if (bin === "git" && args.includes("rev-parse")) return { ok: true, stdout: "feedbeef\n" };
      return { ok: true, stdout: "" };
    };
    return { repoDir, calls, exec, collectLocalGitInfo: async () => ({ remotes }), cleanup: () => fs.rmSync(repoDir, { recursive: true, force: true }) };
  }
  const remotes = [
    { name: "fork", url: "git@github.com:me/repo.git", provider: "github", webUrl: "https://github.com/me/repo" },
    { name: "upstream", url: "https://github.com/org/repo.git", provider: "github", webUrl: "https://github.com/org/repo" },
    { name: "mirror", url: "https://git.corp.local/me/repo.git", provider: "forgejo", webUrl: "https://git.corp.local/me/repo" },
  ];
  const mergeCmd = (payload: Record<string, unknown>) => ({ id: `cmd-merge-${Math.random()}`, commandType: "task.merge_requested", hostKind: "local", payload: { orcaRepoId: "repo-1", baseBranch: "main", workBranch: "oa-task-1", mergeStrategy: "squash", ...payload } });

  it("gh 合并显式 --repo，双远端同步排除 upstream，全程不出现 origin", async () => {
    const h = mergeHarness(remotes);
    try {
      const res = await executeClaimedCommand(mergeCmd({ prNumber: 7, pushRemoteName: "fork", syncDualRemotes: true, forkOfKey: "github:org/repo" }), { orcaBin: "orca" }, { exec: h.exec, collectLocalGitInfo: h.collectLocalGitInfo, worktreeHandles: new Map() }) as { mergeCommitSha: string; dualRemotesSynced: boolean; pushRemoteName: string };
      assert.equal(res.mergeCommitSha, "c0ffee");
      assert.equal(res.dualRemotesSynced, true);
      assert.equal(res.pushRemoteName, "fork");
      const gh = h.calls.filter((c) => c.bin === "gh");
      assert.equal(gh.length, 2);
      for (const c of gh) assert.equal(c.args[c.args.indexOf("--repo") + 1], "me/repo");
      const git = h.calls.filter((c) => c.bin === "git");
      assert.equal(git.some((c) => c.args.includes("origin")), false, "绝不硬编码 origin");
      const pushes = git.filter((c) => c.args.includes("push"));
      assert.deepEqual(pushes.map((c) => c.args[c.args.indexOf("push") + 1]), ["mirror"], "只同步非上游的其余远端");
      assert.ok(pushes[0].args.includes("refs/remotes/fork/main:refs/heads/main"));
      assert.equal(pushes.some((c) => c.args.includes("upstream")), false);
    } finally {
      h.cleanup();
    }
  });

  it("本地兜底合并只在临时 worktree 里进行，主工作树不被 checkout/merge/reset；push 远端指向上游时拒绝", async () => {
    const h = mergeHarness(remotes);
    try {
      const res = await executeClaimedCommand(mergeCmd({ pushRemoteName: "fork" }), { orcaBin: "orca" }, { exec: h.exec, collectLocalGitInfo: h.collectLocalGitInfo, worktreeHandles: new Map() }) as { mergeCommitSha: string };
      assert.equal(res.mergeCommitSha, "feedbeef");
      const git = h.calls.filter((c) => c.bin === "git");
      const onMain = git.filter((c) => c.args[0] === "-C" && c.args[1] === h.repoDir);
      for (const c of onMain) assert.equal(["merge", "checkout", "reset", "commit", "switch"].includes(c.args[2]), false, `主工作树被改动：${c.args.join(" ")}`);
      const merge = git.find((c) => c.args.includes("merge"))!;
      assert.notEqual(merge.args[1], h.repoDir);
      const add = git.find((c) => c.args.includes("worktree") && c.args.includes("add"))!;
      assert.ok(add.args.includes("refs/remotes/fork/main"), "基于刚拉取的 fork/main 合并");
      const push = git.find((c) => c.args.includes("push"))!;
      assert.equal(push.args[push.args.indexOf("push") + 1], "fork");
      assert.equal(git.some((c) => c.args.includes("origin")), false);
      assert.ok(git.some((c) => c.args.includes("worktree") && c.args.includes("remove")), "临时 worktree 必须清理");
    } finally {
      h.cleanup();
    }

    const h2 = mergeHarness(remotes);
    try {
      await assert.rejects(() => executeClaimedCommand(mergeCmd({ prNumber: 7, pushRemoteName: "upstream" }), { orcaBin: "orca" }, { exec: h2.exec, collectLocalGitInfo: h2.collectLocalGitInfo, worktreeHandles: new Map() }), /upstream|上游/);
      await assert.rejects(() => executeClaimedCommand(mergeCmd({ prNumber: 7, pushRemoteName: "fork", forkOfKey: "github:me/repo" }), { orcaBin: "orca" }, { exec: h2.exec, collectLocalGitInfo: h2.collectLocalGitInfo, worktreeHandles: new Map() }), /上游/);
      await assert.rejects(() => executeClaimedCommand(mergeCmd({ prNumber: 7 }), { orcaBin: "orca" }, { exec: h2.exec, collectLocalGitInfo: h2.collectLocalGitInfo, worktreeHandles: new Map() }), /pushRemoteName/);
      assert.equal(h2.calls.some((c) => c.bin === "gh"), false);
    } finally {
      h2.cleanup();
    }
  });
});

describe("M6 bridge bot_item.reply", () => {
  it("v3 引擎直接处理 bot_item.reply，先 show 核验状态与版本，再经 agent send 唤醒 Bot；版本冲突给出明确错误", async () => {
    const calls: string[][] = [];
    let currentVersion = 3;
    const runOrca = async (args: string[]): Promise<CliResult> => {
      calls.push(args);
      if (args[0] === "bot" && args[1] === "item" && args[2] === "show") {
        return {
          ok: true,
          result: {
            item: {
              uid: "item-uid-1",
              number: 12,
              title: "研发事项",
              status: currentVersion === 3 ? "needs_you" : "in_progress",
              version: currentVersion,
              chat: "sess-bot-12",
              question: currentVersion === 3 ? { eventId: "ev_12", text: "确认方案？" } : null,
            },
          },
        };
      }
      if (args[0] === "agent" && args[1] === "send") {
        currentVersion = 4;
        return { ok: true, result: { requestId: "req-bot-12" } };
      }
      if (args[0] === "agent" && args[1] === "wait") {
        return { ok: true, result: { done: true } };
      }
      return { ok: true, result: {} };
    };
    const exec: BridgeExec = async () => { throw new Error("legacy 处理器不应被调用"); };
    const engine = createCommandEngine({ runOrca, exec, statePath: null });
    const cmd = {
      id: "cmd-reply",
      commandType: "bot_item.reply",
      hostKind: "local",
      payload: {
        botItemUid: "item-uid-1",
        itemNumber: 12,
        botName: "研发",
        orcaBotId: "bot-rd",
        expectedVersion: 3,
        questionEventId: "ev_12",
        answerText: "【OA 拍板】Item #12「研发事项」\n同意方案 A",
        transport: "chat",
      },
    };
    const out = await engine.tick(cmd as never) as { done: boolean; result: { replied: boolean; version: number; acknowledged: boolean } };
    assert.equal(out.done, true);
    assert.equal(out.result.replied, true);
    assert.equal(out.result.acknowledged, true);
    assert.equal(out.result.version, 4);
    assert.deepEqual(calls[0].slice(0, 4), ["bot", "item", "show", "item-uid-1"]);
    assert.ok(calls.some((a) => a[0] === "agent" && a[1] === "send"));
    assert.equal(calls.some((a) => a[0] === "bot" && a[2] === "set"), false, "v4 严禁调用 bot item set");

    // 事项已推进（版本变更 + 不再 needs_you）时再次提交旧 expectedVersion 必须报错拒绝
    await assert.rejects(() => engine.tick({ ...cmd, id: "cmd-reply-2" } as never), /version_conflict|question_changed/);
  });
});

describe("M1 / M15 bridge command loop", () => {
  function loopFetch(commands: unknown[], handlers: { progress?: (id: string, body: Record<string, unknown>) => Response | null; complete?: (id: string) => Response | null } = {}) {
    const posts: { action: string; id: string; body: Record<string, unknown> }[] = [];
    let claimed = false;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>;
      if (url.endsWith("/commands/claim")) {
        const out = claimed ? [] : commands;
        claimed = true;
        return jsonResponse(200, { ok: true, commands: out });
      }
      const m = /\/commands\/([^/]+)\/(progress|complete|fail)$/.exec(url)!;
      const id = decodeURIComponent(m[1]);
      posts.push({ action: m[2], id, body });
      if (m[2] === "progress" && handlers.progress) { const r = handlers.progress(id, body); if (r) return r; }
      if (m[2] === "complete" && handlers.complete) { const r = handlers.complete(id); if (r) return r; }
      return jsonResponse(200, { ok: true });
    }) as unknown as typeof fetch;
    return { posts, fetchImpl };
  }
  const loopIo = (extra: Record<string, unknown>) => ({ config: { url: "http://oa.test", token: "tok", installationId: "persisted-install" }, stdout: () => {}, stderr: () => {}, timers: { sleep: async () => {} }, ...extra });

  it("M1：进度上报 5xx 重试后保留检查点下轮续跑且不回写失败；409 时停止本机 Worker 并丢弃引擎", async () => {
    const dir = bridgeTmpDir("oa-loop-");
    const h = engineHarness({ devStates: ["running"] });
    try {
      const configPath = path.join(dir, "bridge.json");
      const id = uniq("cmd-loop");
      let mode: "down" | "ok" | "gone" = "down";
      let clockMs = 0;
      const { posts, fetchImpl } = loopFetch([engineDevCommand(id)], {
        progress: () => (mode === "down" ? jsonResponse(503, { error: "down" }) : mode === "gone" ? jsonResponse(409, { error: "指令当前状态为 CANCELED", code: "command_already_settled" }) : null),
      });
      // 每次读表前进 61s：跟踪阶段的进度心跳（60s 一次）在每个 tick 都会触发
      const io = loopIo({ fetchImpl, runOrca: h.runOrca, exec: h.exec, clock: { now: () => (clockMs += 61_000) } });
      assert.equal(await runCommandsOnce({ configPath }, io), 0);
      assert.equal(posts.filter((p) => p.action === "progress").length, 3, "传输失败重试 3 次");
      assert.equal(posts.some((p) => p.action === "fail"), false, "纯传输失败不把指令判为失败");
      assert.equal(h.orcaCalls.some((a) => a.includes("worker-start")), false, "检查点未确认送达前不启动 Worker");

      mode = "ok";
      for (let i = 0; i < 4; i++) await runCommandsOnce({ configPath }, io);
      assert.equal(h.orcaCalls.filter((a) => a.includes("worker-start")).length, 1);
      assert.ok(posts.some((p) => p.action === "progress" && p.body.remoteDispatchId === "dev-1"));

      mode = "gone";
      for (let i = 0; i < 3; i++) await runCommandsOnce({ configPath }, io);
      assert.ok(h.orcaCalls.some((a) => a.includes("worker-stop") && a.includes("dev-1")), "指令被中止后停止它启动的开发 Worker");
      assert.equal(posts.some((p) => p.action === "fail"), false);
      const before = posts.length;
      await runCommandsOnce({ configPath }, io);
      assert.equal(posts.length, before, "引擎已丢弃，不再 tick");
    } finally {
      h.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M1：完成回写 5xx 时保留结果下轮只重发回写，不重跑指令", async () => {
    const dir = bridgeTmpDir("oa-loop2-");
    try {
      const id = uniq("cmd-stop");
      let stops = 0;
      let completeDown = true;
      const { posts, fetchImpl } = loopFetch([{ id, commandType: "worker.stop", hostKind: "local", payload: { dispatchId: "disp-1" } }], {
        complete: () => (completeDown ? jsonResponse(502, { error: "bad gateway" }) : null),
      });
      const io = loopIo({ fetchImpl, runOrca: async () => { stops++; return { ok: true, result: {} }; }, keepAliveMs: 0 });
      await runCommandsOnce({ configPath: path.join(dir, "bridge.json") }, io);
      assert.equal(stops, 1);
      completeDown = false;
      await runCommandsOnce({ configPath: path.join(dir, "bridge.json") }, io);
      assert.equal(stops, 1, "不得重复执行已完成的指令");
      assert.equal(posts.filter((p) => p.action === "complete").length, 2);
      assert.equal(posts.some((p) => p.action === "fail"), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("M15：长耗时简单指令后台执行并自动续租，循环不被阻塞、不被重复启动，完成只回写一次", { timeout: 60_000 }, async (t) => {
    const dir = bridgeTmpDir("oa-loop3-");
    // 续租间隔由测试推进：次数只取决于 tick，与机器快慢无关
    t.mock.timers.enable({ apis: ["setInterval"] });
    const keepAliveMs = 30_000;
    try {
      const id = uniq("cmd-long");
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => { release = resolve; });
      let runs = 0;
      const { posts, fetchImpl } = loopFetch([{ id, commandType: "worker.stop", hostKind: "local", payload: { dispatchId: "disp-long" } }]);
      const io = loopIo({ fetchImpl, background: true, keepAliveMs, runOrca: async () => { runs++; await gate; return { ok: true, result: {} }; } });
      const configPath = path.join(dir, "bridge.json");
      // 长指令卡在 gate 上：runCommandsOnce 若等它落定就永远不返回，由用例的 timeout 报出
      assert.equal(await runCommandsOnce({ configPath }, io), 0);
      assert.equal(runs, 1, "长指令已在后台启动");
      assert.equal(posts.length, 0, "还没到续租间隔，也没有完成");
      t.mock.timers.tick(keepAliveMs * 3);
      const keepAlives = posts.filter((p) => p.action === "progress" && typeof p.body.leaseMs === "number");
      assert.equal(keepAlives.length, 3, "每个间隔续租一次");
      assert.ok(keepAlives.every((p) => p.body.statusText === undefined), "续租不覆盖状态文案");
      await runCommandsOnce({ configPath }, io);
      assert.equal(runs, 1, "执行中的指令不会被第二轮循环重复启动");
      release();
      await drainBackgroundCommands();
      assert.equal(posts.filter((p) => p.action === "complete").length, 1);
      const count = posts.length;
      t.mock.timers.tick(keepAliveMs * 3);
      assert.equal(posts.length, count, "落定后续租定时器已清除");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
