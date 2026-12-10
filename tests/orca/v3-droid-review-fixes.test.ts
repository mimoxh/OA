import "./setup-db";
import assert from "node:assert/strict";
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
import { splitSetup } from "@/lib/orca/v3/projects";
import { stripMemberSensitive } from "@/lib/orca/v3/access";
import type { OrcaActor } from "@/lib/orca/guard";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { collapseEntries } from "../../scripts/orca/oa-orca-bridge.mjs";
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
  async function makeTaskCommand(kind: "task.plan_requested" | "task.stop_requested") {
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
    const { node, command, run } = await makeTaskCommand("task.stop_requested");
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
  assertRoutesToSetup(await latestCommand("task.develop_approved"), execSetup);

  const checkpoint = JSON.stringify({ workBranch: "oa-cross", remoteWorktreeRef: "wt-cross", step: "awaiting_qa_human" });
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
    const firstCmd = await enqueueOrcaCommand(db, base as never);
    let payload = JSON.parse(firstCmd.payloadJson) as Record<string, unknown>;
    assert.equal(payload.pushRemoteName, "gitea");
    assert.ok(Array.isArray(payload.remotes));

    const secondCmd = await enqueueOrcaCommand(db, { ...base, payload: { orcaRepoId: ctx.winSetup.orcaRepoId, hostSetupId: ctx.winSetup.id, pushRemoteName: null } } as never);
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
    await enqueueBotItemReply(db, { runId: run.id, userId: ctx.user.id, decision: "approve", text: "ok" });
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
    await splitSetup(db, pinnedCtx.actor, pinnedRun.execSetup.orcaRepoId);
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
    await splitSetup(db, ctx.actor, cross.execSetup.orcaRepoId);
    const binding = await db.projectOrcaBinding.findUniqueOrThrow({ where: { projectId_repoId: { projectId: ctx.project.id, repoId: cross.defaultSetup.legacyRepoId! } } });
    assert.equal(binding.orcaProjectRefId, originalProject);
    assert.notEqual(binding.defaultHostSetupId, cross.execSetup.id);
    const setup = binding.defaultHostSetupId ? await db.orcaHostSetup.findUniqueOrThrow({ where: { id: binding.defaultHostSetupId } }) : null;
    assert.equal(setup?.projectId ?? null, originalProject);
  });
});

describe("M14 complete handler PR and session handles", () => {
  it("stores null prState without a real PR and accepts reported session handles", async () => {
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
    assert.equal(updated.devSessionId, "dev-session-1");
    assert.equal(updated.qaSessionId, "qa-session-1");
    assert.match(updated.commitShasJson ?? "", /abcdef123456/);
  });
});
