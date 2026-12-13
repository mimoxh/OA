// Orca v5 Phase 2 · R1 QA 修复回归：撤销节点墓碑、目录零容忍、set_model 回执契约、审计可见性、
// 查看者级 isPrimary、任务成员同形 403、takeover_stale、原子创建接管、成员徽章计数。
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { PmsForbiddenError } from "@/lib/pms/access";
import * as pms from "@/lib/pms/service";
import { removeRevokedBridgeNode } from "@/lib/orca/bridge";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { getProjectOrcaDispatchOptions, ensureOrcaBotVirtualUser } from "@/lib/orca/virtual-user";
import { addProjectBotMember, listProjectBotMembers, removeProjectBotMember } from "@/lib/orca/project-bot-members";
import { loadProjectMemberSummaries } from "@/lib/pms/project-members-view";
import { listAccessibleBoundProjects } from "@/lib/orca/service";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { getOrcaBotModelState, requestOrcaBotModelSwitch } from "@/lib/orca/bot-model";
import { parseBotModelCatalog } from "@/lib/orca/bot-model-shared";
import { claimOrcaCommands, encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { runTaskCreateWithOrcaTakeover, runTaskWriteWithOrcaTakeover } from "@/lib/orca/task-takeover";
import { describeTakeoverOutcome } from "@/lib/orca/task-takeover-shared";
import { hashInboundToken } from "@/lib/im/webhook-crypto";
import { buildV3Payload, executeBotSetModel, sanitizeAgentCatalogEntry } from "../../scripts/orca/oa-orca-bridge.mjs";
import { syncActorRole } from "./actor-role";

const suffix = Math.random().toString(36).slice(2, 8);
const ids: Record<string, string> = {};
let taskNo = 1;
const wakeFetch = (async () => new Response(null)) as typeof fetch;

const PERMS = ["pms:view", "orca:view", "orca:dispatch"];
function actorOf(key: string, permissions: readonly string[] = PERMS): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const u1 = () => actorOf("U1");
const u2 = () => actorOf("U2");
const u3 = () => actorOf("U3");
const u4 = () => actorOf("U4", ["admin", "orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage", "settings:audit"]);
const u5 = () => actorOf("U5");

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

function inventoryPayload(installationId: string, agents: unknown[] = [
  {
    id: "codex",
    name: "Codex",
    isDefault: true,
    models: [{ id: "gpt-6.2-sol", label: "GPT Sol", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }],
  },
]) {
  return {
    protocolVersion: 3 as const,
    bridgeVersion: "3.6.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory" as const,
    instance: {
      installationId,
      runtimeId: `runtime-${installationId}`,
      name: "QA Node",
      platform: "darwin",
      agents,
      capabilities: { botSetModel: { supported: true, options: ["bot", "agent", "model", "effort"] } },
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: true },
    peers: [],
    setups: [{
      orcaRepoId: `repo-qa-${suffix}`,
      orcaProjectId: `github:acme/qa-${suffix}`,
      displayName: "qa-alpha",
      kind: "git",
      localPath: "/private/qa-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/qa-alpha.git" }],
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
    bots: [
      { orcaBotId: "bot-qa-alpha", name: "QaAlphaBot", agent: "codex", specialty: "全栈研发", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
      { orcaBotId: "bot-qa-beta", name: "QaBetaBot", agent: "codex", specialty: "后端研发", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
      { orcaBotId: "bot-qa-gamma", name: "QaGammaBot", agent: "codex", specialty: "隐秘研发", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
    ],
    automations: [],
    runs: [],
    workers: [],
    sessions: [],
    usage: [],
    ports: [],
  } as never;
}

let B1: string, B2: string, B3: string, VU1: string, VU2: string, VU3: string;
const NODE_TOKEN = `obt_qa_${suffix}_token`;
let rtServer: Server;

async function createProject(tag: string, memberKeys: string[] = ["U1", "U2", "U5"]) {
  const project = await db.project.create({
    data: {
      code: `QA${tag}${suffix}`.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20),
      name: `QA 项目 ${tag}`,
      ownerId: ids.U1,
      status: "ACTIVE",
      members: { create: memberKeys.map((userId) => ({ userId: ids[userId], role: userId === "U1" || userId === "U2" ? "owner" : "member" })) },
    },
  });
  return project;
}

async function createTaskIn(projectId: string, reporterId = ids.U1, extra: Record<string, unknown> = {}) {
  return db.task.create({ data: { projectId, no: taskNo++, title: `QA 任务 ${taskNo}`, reporterId, status: "TODO", ...extra } });
}

async function writeTask<T>(actor: OrcaActor, fn: (tx: never) => Promise<T>, opts: { beforeCommit?: () => Promise<void>; beforeTakeover?: () => Promise<void> } = {}) {
  return runTaskWriteWithOrcaTakeover(db, actor, () => db.$transaction((tx) => fn(tx as never)), { wakeFetch, ...opts });
}
const updateTaskW = (actor: OrcaActor, taskId: string, input: pms.TaskInput, opts: { beforeCommit?: () => Promise<void>; beforeTakeover?: () => Promise<void> } = {}) =>
  writeTask(actor, (tx) => pms.updateTask(tx, actor as never, taskId, input), opts);
const createTaskW = (actor: OrcaActor, projectId: string, input: pms.TaskInput) =>
  runTaskCreateWithOrcaTakeover(db, actor, (tx) => pms.createTask(tx, actor as never, projectId, input), { wakeFetch });

before(async () => {
  rtServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200).end("{}"));
  });
  await new Promise<void>((resolve) => rtServer.listen(0, "127.0.0.1", resolve));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rtServer.address() as AddressInfo).port}`;
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  const perms: Record<string, string[]> = {
    U1: PERMS,
    U2: PERMS,
    U3: PERMS,
    U4: ["admin", "orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage", "settings:audit"],
    U5: PERMS,
    U6: PERMS,
  };
  for (const key of Object.keys(perms)) {
    const role = await db.role.create({ data: { key: `r1-${key}-${suffix}`, name: key, permissions: "[]", permVersion: 2 } });
    const row = await db.user.create({ data: { email: `r1-${key}-${suffix}@example.invalid`, name: key, passwordHash: "x", roleId: role.id } });
    ids[key] = row.id;
    await syncActorRole(db, actorOf(key, perms[key]));
  }

  const node = await db.orcaBridgeNode.create({
    data: {
      name: "QaNode",
      tokenHash: hashInboundToken(NODE_TOKEN),
      tokenPrefix: NODE_TOKEN.slice(0, 12),
      platform: "darwin",
      bridgeVersion: "3.6.0",
      enabled: true,
      lastSyncedAt: new Date(),
      createdById: ids.U1,
      wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/qa-wake"),
    },
  });
  ids.node = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-qa-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: `repo-qa-${suffix}` } });
  ids.setup = setup.id;
  ids.instance = setup.instanceId;
  ids.logical = setup.projectId!;
  ids.repo = setup.legacyRepoId!;
  const botA = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-qa-alpha" } });
  const botB = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-qa-beta" } });
  const botC = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-qa-gamma" } });
  B1 = botA.id;
  B2 = botB.id;
  B3 = botC.id;
  await db.orcaBot.update({ where: { id: B1 }, data: { roleTag: "coordinator", ownerUserId: ids.U1, agent: "claude" } });
  await db.orcaBot.update({ where: { id: B2 }, data: { roleTag: "general", ownerUserId: ids.U1 } });
  await db.orcaBot.update({ where: { id: B3 }, data: { roleTag: "general", ownerUserId: ids.U1 } });

  const project = await createProject("main", ["U1", "U2", "U3", "U5", "U6"]);
  ids.project = project.id;
  await db.projectOrcaBinding.create({
    data: {
      projectId: project.id,
      repoId: ids.repo,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: ids.logical,
      defaultHostSetupId: ids.setup,
      hostPolicy: "PINNED",
      defaultWorkMode: "WORKER_DIRECT",
      leadBotId: B1,
      createdById: ids.U1,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: B1, isPrimary: true, createdById: ids.U1 } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: B2, isPrimary: false, createdById: ids.U1 } });
  await db.orcaBotGrant.create({ data: { botId: B1, granteeUserId: ids.U2, grantedById: ids.U1 } });

  VU1 = (await ensureOrcaBotVirtualUser(db, { id: B1, name: "QaAlphaBot", roleTag: "coordinator" })).userId;
  VU2 = (await ensureOrcaBotVirtualUser(db, { id: B2, name: "QaBetaBot", roleTag: "general" })).userId;
  VU3 = (await ensureOrcaBotVirtualUser(db, { id: B3, name: "QaGammaBot", roleTag: "general" })).userId;
});

after(async () => {
  await new Promise<void>((resolve) => rtServer.close(() => resolve()));
});

describe("R1-1 撤销节点墓碑与重新配对恢复", () => {
  it("成员总览 / 项目视图 / 派单检出排除 removed 实例；同 installationId 新节点心跳恢复", async () => {
    const node = await db.orcaBridgeNode.create({
      data: { name: `Removal-${suffix}`, tokenHash: `rm-hash-${suffix}`, tokenPrefix: `rm-${suffix}`, platform: "darwin", enabled: false, createdById: ids.U1 },
    });
    await db.orcaHost.create({ data: { hostKey: `${node.id}:local`, nodeId: node.id, orcaHostId: "local", name: "RemovalHost", kind: "local", platform: "darwin", online: true } });
    const installationId = `inst-remove-${suffix}`;
    const instance = await db.orcaInstance.create({
      data: { installationId, name: "RemovalInstance", authority: "bridge", protocolVersion: 3, nodeId: node.id, lastHeartbeatAt: new Date() },
    });
    await db.orcaHostSetup.create({
      data: {
        instanceId: instance.id,
        projectId: ids.logical,
        orcaRepoId: `rm-setup-${suffix}`,
        displayName: "RemovalSetup",
        kind: "git",
        dirExists: true,
        currentBranch: "main",
        defaultBranch: "main",
        remotesJson: JSON.stringify([{ name: "origin", url: "https://github.com/acme/qa-alpha.git" }]),
      },
    });
    const project = await createProject("rm", ["U1", "U5"]);
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ids.repo, isPrimary: true, orcaProjectRefId: ids.logical, createdById: ids.U1 } });

    const beforeOverview = await loadOrcaOverview(db, u5());
    assert.ok(beforeOverview.instances.some((i) => i.id === instance.id), "移除前成员经有效检出看见实例");
    const beforeProjects = await listLogicalProjects(db, u5());
    assert.ok(beforeProjects.find((p) => p.id === ids.logical)?.instances.some((i) => i.id === instance.id));
    const beforeOptions = await getProjectOrcaDispatchOptions(db, u5(), project.id);
    assert.ok((beforeOptions.hostOptions ?? []).some((h) => h.instanceId === instance.id));

    await removeRevokedBridgeNode(db, u1(), node.id);
    const tombstone = await db.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } });
    assert.equal(tombstone.authority, "removed");
    assert.equal(tombstone.nodeId, null);
    const afterOverview = await loadOrcaOverview(db, u5());
    assert.equal(JSON.stringify(afterOverview).includes(instance.id), false, "总览不得含 removed 实例 id");
    assert.equal(JSON.stringify(afterOverview).includes("RemovalInstance"), false, "总览不得含 removed 实例名");
    const afterProjects = await listLogicalProjects(db, u5());
    assert.equal(afterProjects.find((p) => p.id === ids.logical)?.instances.some((i) => i.id === instance.id) ?? false, false);
    const afterOptions = await getProjectOrcaDispatchOptions(db, u5(), project.id);
    assert.equal((afterOptions.hostOptions ?? []).some((h) => h.instanceId === instance.id), false);

    const newNode = await db.orcaBridgeNode.create({
      data: { name: `Repair-${suffix}`, tokenHash: `repair-hash-${suffix}`, tokenPrefix: `repair-${suffix}`, platform: "darwin", bridgeVersion: "3.6.0", enabled: true, createdById: ids.U1 },
    });
    const repairPayload = inventoryPayload(installationId);
    (repairPayload as { setups: unknown[] }).setups = [];
    (repairPayload as { complete: Record<string, boolean> }).complete.setups = false;
    await ingestBridgeSyncV3(db, newNode, repairPayload, new Date());
    const restored = await db.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } });
    assert.equal(restored.authority, "bridge");
    assert.equal(restored.nodeId, newNode.id);
    const restoredOverview = await loadOrcaOverview(db, u5());
    assert.ok(restoredOverview.instances.some((i) => i.id === instance.id), "重新配对后同一实例恢复可见");
  });
});

describe("R1-2 目录敏感文本零容忍", () => {
  const poisonIds = [
    `sk-test-${"0".repeat(24)}`,
    "alice@example.invalid",
    "gpt-5@alice",
    "user:pw@host",
    "Users/someone/.ssh/id",
    "~/x",
    "C:/x",
  ];
  const validIds = ["gpt-6.2-sol", "mimo-v2.5-pro[1M]", "claude-3-5-sonnet@20240620", "qwen2.5:7b", "provider/id"];

  it("Bridge sanitize / buildV3Payload 与 OA ingest / 读取侧只保留安全控制项", async () => {
    const agent = {
      id: "codex",
      name: "Codex",
      models: [
        ...poisonIds.map((id) => ({ id, label: id })),
        { id: "safe-but-bad-label", label: "token abc" },
        ...validIds.map((id) => ({ id, label: id, efforts: ["low"] })),
      ],
    };
    const sanitized = sanitizeAgentCatalogEntry(agent, agent.models)!;
    assert.deepEqual(sanitized.models.map((m: { id: string }) => m.id).sort(), validIds.filter((id) => id !== "safe-but-bad-label").sort());
    for (const badId of ["bad agent", "alice@example.invalid"]) assert.equal(sanitizeAgentCatalogEntry({ id: badId, name: "bad", models: [] }, []), null);
    assert.equal(sanitizeAgentCatalogEntry({ id: "codex", name: "token abc", models: [] }, []), null, "显式不安全基座名整座丢弃");

    const payload = buildV3Payload("inventory", { instance: { installationId: `cat-${suffix}`, name: "CatNode", agents: [agent] } });
    const uploaded = (payload.instance.agents as Array<{ id: string; models: Array<{ id: string; label: string }> }>)[0];
    assert.deepEqual(uploaded.models.map((m) => m.id).sort(), validIds.sort());
    const serialized = JSON.stringify(payload);
    for (const poison of [...poisonIds, "token abc", "someone"]) assert.equal(serialized.includes(poison), false, `payload 不得泄露 ${poison}`);

    const node = await db.orcaBridgeNode.create({
      data: { name: `Cat-${suffix}`, tokenHash: `cat-hash-${suffix}`, tokenPrefix: `cat-${suffix}`, createdById: ids.U1, enabled: true },
    });
    const poisonedPayload = inventoryPayload(`inst-cat-${suffix}`, [agent]);
    await ingestBridgeSyncV3(db, node, poisonedPayload, new Date());
    const inst = await db.orcaInstance.findUniqueOrThrow({ where: { installationId: `inst-cat-${suffix}` } });
    const stored = JSON.parse(inst.agentsJson) as Array<{ models: Array<{ id: string }> }>;
    assert.deepEqual(stored[0]?.models.map((m) => m.id).sort(), validIds.sort());
    assert.equal(inst.agentsJson.includes("alice@example.invalid"), false);

    await db.orcaInstance.update({ where: { id: inst.id }, data: { agentsJson: JSON.stringify([agent]) } });
    const readBack = parseBotModelCatalog(inst.agentsJson);
    assert.deepEqual(readBack[0]?.models.map((m) => m.id).sort(), validIds.sort());
    const state = await getOrcaBotModelState(db, u1(), B1);
    for (const a of state.agents) for (const m of a.models) {
      assert.equal(poisonIds.includes(m.id), false);
      assert.equal(m.label.includes("token abc"), false);
    }
  });
});

describe("R1-3 bot.set_model 回执契约", () => {
  it("Bridge 复读校验：旧配置 mismatch / 无法复读 unverified / 一致 applied", async () => {
    const requested = { agent: "codex", model: "gpt-6.2-sol", effort: "high" };
    const makeDeps = (mode: "applied" | "mismatch" | "unverified") => {
      let switched = false;
      const runOrca = async (args: string[]) => {
        if (args[0] === "agent-context") return { ok: true, result: { commands: [{ path: ["bot", "set"], flags: ["bot", "agent", "model", "effort", "json"] }] } };
        if (args[0] === "agent" && args[1] === "installed") return { ok: true, result: { agents: [{ id: "claude" }, { id: "codex" }] } };
        if (args[0] === "agent" && args[1] === "models") return { ok: true, result: { models: [{ id: "gpt-6.2-sol", efforts: ["low", "high"] }] } };
        if (args[0] === "bot" && args[1] === "set") {
          switched = true;
          return { ok: true, result: {} };
        }
        if (args[0] === "bot" && args[1] === "list") {
          if (switched && mode === "unverified") return { ok: false, error: "verify boom" };
          const after = mode === "mismatch"
            ? { agent: "claude", model: "gpt-old", effort: "low" }
            : { agent: "codex", model: "gpt-6.2-sol", effort: "high" };
          return { ok: true, result: { bots: [{ id: "bot-1", name: "研发 助手", ...(switched ? after : { agent: "claude" }) }] } };
        }
        return { ok: false, error: `unexpected ${args.join(" ")}` };
      };
      return { runOrca, reportProgress: async () => {} };
    };
    const cmd = { id: `cmd-bridge-${suffix}`, commandType: "bot.set_model", hostKind: "local", payload: { orcaBotId: "bot-1", ...requested } };
    const mismatch = await executeBotSetModel(cmd as never, makeDeps("mismatch") as never) as Record<string, unknown>;
    assert.equal(mismatch.status, "mismatch");
    assert.equal(mismatch.verified, true);
    assert.equal(mismatch.applied, null);
    const unverified = await executeBotSetModel(cmd as never, makeDeps("unverified") as never) as Record<string, unknown>;
    assert.equal(unverified.status, "unverified");
    assert.equal(unverified.verified, false);
    assert.equal(unverified.applied, null);
    const applied = await executeBotSetModel(cmd as never, makeDeps("applied") as never) as Record<string, unknown>;
    assert.equal(applied.status, "applied");
    assert.deepEqual(applied.applied, requested);
    assert.deepEqual(applied.observed, requested);
  });

  function receipt(bot: { orcaBotId: string }, requested: { agent: string; model: string | null; effort: string | null }, overrides: Record<string, unknown> = {}) {
    return { status: "applied", verified: true, orcaBotId: bot.orcaBotId, requested, observed: requested, applied: requested, ...overrides };
  }
  async function postComplete(commandId: string, body: unknown) {
    const { POST } = await import("@/app/api/orca/bridge/commands/[id]/complete/route");
    const req = new NextRequest("http://oa.test/api/orca/bridge/commands/x/complete", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return POST(req, { params: Promise.resolve({ id: commandId }) });
  }
  async function switchOnce(body: unknown, tag: string) {
    const wanted = { agent: "codex", model: "gpt-6.2-sol", effort: null };
    const beforeBot = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    const res = await requestOrcaBotModelSwitch(db, u1(), B1, wanted);
    assert.equal(res.status, "queued", tag);
    await claimOrcaCommands(db, { id: ids.node }, { limit: 10 });
    const http = await postComplete(res.commandId!, body);
    assert.equal(http.status, 200, tag);
    const afterBot = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    const record = JSON.parse(afterBot.modelSwitchJson!) as { state: string; error?: string };
    return { wanted, beforeBot, afterBot, record };
  }

  it("旧格式 / unverified / mismatch / applied 不一致全部失败收尾；严格一致 applied 才原子写入", async () => {
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    const oldFlat = await switchOnce({ applied: true, agent: "codex", model: "gpt-6.2-sol", effort: null }, "old");
    assert.equal(oldFlat.afterBot.agent, "claude");
    assert.equal(oldFlat.record.state, "failed");
    assert.match(oldFlat.record.error ?? "", /回执格式不合法/);

    const wanted = { agent: "codex", model: "gpt-6.2-sol", effort: null };
    const unverified = await switchOnce(receipt(botRow, wanted, { status: "unverified", verified: false, observed: null, applied: null }), "unverified");
    assert.equal(unverified.afterBot.agent, "claude");
    assert.equal(unverified.record.state, "failed");
    assert.match(unverified.record.error ?? "", /无法验证/);

    const mismatch = await switchOnce(receipt(botRow, wanted, { status: "mismatch", observed: { agent: "claude", model: null, effort: null }, applied: null }), "mismatch");
    assert.equal(mismatch.afterBot.agent, "claude");
    assert.equal(mismatch.record.state, "failed");
    assert.match(mismatch.record.error ?? "", /与目标不一致/);

    const wrongApplied = receipt(botRow, wanted, { applied: { agent: "claude", model: null, effort: null }, observed: { agent: "claude", model: null, effort: null } });
    const inconsistent = await switchOnce(wrongApplied, "inconsistent");
    assert.equal(inconsistent.afterBot.agent, "claude");
    assert.equal(inconsistent.record.state, "failed");
    assert.match(inconsistent.record.error ?? "", /与请求不一致|回执格式不合法/);

    const applied = await switchOnce(receipt(botRow, wanted), "applied");
    assert.equal(applied.afterBot.agent, "codex");
    assert.equal(applied.afterBot.model, "gpt-6.2-sol");
    assert.equal(applied.afterBot.effort, null);
    assert.equal(applied.afterBot.modelSwitchCommandId, null);
    assert.equal(applied.record.state, "applied");
    assert.ok(await db.auditLog.findFirst({ where: { entityType: "orca_bot", entityId: B1, action: "set_model_failed" } }), "失败案例均留 set_model_failed 审计");
    // 还原，避免影响后续用例的目录当前值
    await db.orcaBot.update({ where: { id: B1 }, data: { agent: "claude", model: null, effort: null } });
  });
});

describe("R1-4 审计可见性与裸 id 脱敏", () => {
  it("无授权超管看不到私有 Bot 行 / 计数 / q 命中；通用行裸 botId 被抹除，所有者与授权人可见", async () => {
    const project = await createProject("audit", ["U1", "U2", "U3"]);
    await addProjectBotMember(db, u1(), { projectId: project.id, botId: B3 });
    const res = await requestOrcaBotModelSwitch(db, u1(), B3, { agent: "codex", model: "gpt-6.2-sol", effort: null });
    assert.equal(res.status, "queued");
    const botRow = await db.orcaBot.findUniqueOrThrow({ where: { id: B3 } });
    const vu = botRow.virtualUserId!;
    await db.auditLog.create({
      data: { entityType: "orca_task_run", entityId: project.id, action: "denied", detail: `通用拒绝 audit-${B3}-${vu}`, userId: ids.U1 },
    });

    const hidden = await loadAuditListForViewer(db, u4(), { page: 1, pageSize: 100 });
    assert.equal(hidden.rows.some((r) => r.entityId === B3), false, "行不得携带私有 botId");
    assert.equal(hidden.rows.some((r) => (r.detail ?? "").includes(B3) || (r.detail ?? "").includes(vu)), false, "详情不得泄露 botId / 虚拟用户 id");
    const generic = hidden.rows.find((r) => r.entityType === "orca_task_run" && r.entityId === project.id);
    assert.ok(generic, "通用 orca_task_run 行仍可见");
    assert.equal((generic.detail ?? "").includes(B3), false);
    assert.equal((generic.detail ?? "").includes(vu), false);
    const memberType = hidden.types.find((t) => t.entityType === "orca_project_bot_member");
    assert.equal(memberType, undefined, "类型计数不得暴露私有 Bot 成员行");
    const q = await loadAuditListForViewer(db, u4(), { q: B3, page: 1, pageSize: 20 });
    assert.equal(q.total, 0, "裸 botId 搜索对无权者零命中");
    assert.equal(q.rows.length, 0);
    const qv = await loadAuditListForViewer(db, u4(), { q: vu, page: 1, pageSize: 20 });
    assert.equal(qv.total, 0, "裸虚拟用户 id 搜索对无权者零命中");

    const owner = await loadAuditListForViewer(db, u1(), { entityType: "orca_project_bot_member", page: 1, pageSize: 100 });
    assert.ok(owner.rows.some((r) => r.entityId === B3));
    await db.orcaBotGrant.create({ data: { botId: B3, granteeUserId: ids.U3, grantedById: ids.U1 } });
    const grantee = await loadAuditListForViewer(db, u3(), { entityType: "orca_project_bot_member", page: 1, pageSize: 100 });
    assert.ok(grantee.rows.some((r) => r.entityId === B3), "授权人可见历史成员行");
  });
});

describe("R1-5 查看者级 isPrimary", () => {
  it("隐藏主责 Bot 移除前后，授权查看者的成员 / 摘要 / 项目卡片完全一致且 B1 恒为主责", async () => {
    const project = await createProject("primary", ["U1", "U2"]);
    const older = new Date(Date.now() - 60_000);
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: B3, isPrimary: true, createdById: ids.U1, createdAt: older } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: B1, isPrimary: false, createdById: ids.U1 } });
    const projectWithMembers = await db.project.findUniqueOrThrow({
      where: { id: project.id },
      include: { members: { include: { user: { select: { id: true, name: true, avatarColor: true } } } } },
    });

    const snapshot = async () => {
      const members = await listProjectBotMembers(db, u2(), project.id);
      const summaries = await loadProjectMemberSummaries(db, u2(), [projectWithMembers]);
      const cards = await listAccessibleBoundProjects(db, u2());
      // 该项目未绑定仓库不进卡片；给主项目的卡片做同一查看者投影对照即可
      return { members, summaries: [...summaries.entries()], cards };
    };
    const beforeRemove = await snapshot();
    assert.deepEqual(beforeRemove.members.map((m) => m.botId), [B1]);
    assert.equal(beforeRemove.members[0]?.isPrimary, true);
    await removeProjectBotMember(db, u1(), { projectId: project.id, botId: B3 });
    const afterRemove = await snapshot();
    assert.deepEqual(afterRemove, beforeRemove, "隐藏主责移除不得改变查看者可见投影");
    assert.equal(afterRemove.members[0]?.isPrimary, true);

    const addProject = await createProject("primary-add", ["U1", "U2"]);
    await db.projectOrcaBot.create({ data: { projectId: addProject.id, botId: B3, isPrimary: true, createdById: ids.U1 } });
    const added = await addProjectBotMember(db, u2(), { projectId: addProject.id, botId: B1 });
    assert.equal(added.status, "added");
    assert.equal(added.member.isPrimary, true, "写入响应同样按查看者可见挂载重算主责");
  });
});

describe("R1-6 任务成员同形 403", () => {
  it("已挂载隐藏 Bot / 另一隐藏 Bot / 不存在 id 完全相同；仅提交可见 id 时隐藏协作人保留", async () => {
    const project = ids.project;
    const task = await createTaskIn(project, ids.U1, { assigneeId: ids.U5 });
    await db.taskCollaborator.create({ data: { taskId: task.id, userId: VU3 } });
    const otherHiddenVu = VU2; // U5 对 B2 也无授权
    const cases = [VU3, otherHiddenVu, `missing-${suffix}`];
    const messages: string[] = [];
    const details: string[] = [];
    for (const target of cases) {
      const beforeAudits = await db.auditLog.count({ where: { entityType: "task", entityId: task.id, action: "denied" } });
      const beforeCollabs = await db.taskCollaborator.findMany({ where: { taskId: task.id }, orderBy: { userId: "asc" } });
      try {
        await updateTaskW(u5(), task.id, { collaboratorIds: [target] });
        assert.fail("应当 403");
      } catch (err) {
        assert.ok(err instanceof PmsForbiddenError, `expected PmsForbiddenError, got ${String(err)}`);
        messages.push(err.message);
      }
      const audits = await db.auditLog.findMany({ where: { entityType: "task", entityId: task.id, action: "denied" }, orderBy: { createdAt: "asc" } });
      assert.equal(audits.length, beforeAudits + 1, "每次恰好一条 task/denied");
      details.push(audits.at(-1)!.detail ?? "");
      assert.deepEqual(await db.taskCollaborator.findMany({ where: { taskId: task.id }, orderBy: { userId: "asc" } }), beforeCollabs, "失败零写入");
    }
    assert.equal(new Set(messages).size, 1, "三种 offending id 文案完全相同");
    assert.equal(messages[0], "有协作人不存在或已停用");
    assert.equal(new Set(details).size, 1, "三条 denied detail 完全相同");
    assert.equal(details[0], "越权拦截：提交了不存在、已停用或无权使用的任务成员");
    assert.equal(details[0].includes(VU3) || details[0].includes(otherHiddenVu) || details[0].includes("missing"), false);

    const beforeHidden = await db.taskCollaborator.count({ where: { taskId: task.id, userId: VU3 } });
    const ok = await pms.updateTask(db, u5() as never, task.id, { collaboratorIds: [ids.U6] });
    assert.ok(ok.after.id);
    assert.equal(await db.taskCollaborator.count({ where: { taskId: task.id, userId: ids.U6 } }), 1);
    assert.equal(await db.taskCollaborator.count({ where: { taskId: task.id, userId: VU3 } }), beforeHidden, "隐藏 Bot 协作人静默保留");
  });
});

describe("R1-7 takeover_stale", () => {
  it("beforeTakeover 把任务改派人类 → 过期自动接手 skipped/stale，零 run 零指令零 skipped 审计", async () => {
    const task = await createTaskIn(ids.project);
    const skippedBefore = await db.auditLog.count({ where: { action: "takeover_skipped", entityId: task.id } });
    const res = await updateTaskW(u1(), task.id, { assigneeId: VU1 }, {
      beforeTakeover: async () => {
        await db.$transaction((tx) => pms.updateTask(tx, u1() as never, task.id, { assigneeId: ids.U2 }));
      },
    });
    assert.equal(res.orcaTakeover.length, 1);
    assert.equal(res.orcaTakeover[0].status, "skipped");
    assert.equal(res.orcaTakeover[0].reason, "stale");
    const after = await db.task.findUniqueOrThrow({ where: { id: task.id } });
    assert.equal(after.assigneeId, ids.U2, "人类改派结果优先");
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0);
    assert.equal(await db.orcaCommand.count({ where: { taskId: task.id, commandType: "task.plan_requested" } }), 0);
    assert.equal(await db.auditLog.count({ where: { action: "takeover_skipped", entityId: task.id } }), skippedBefore, "stale 不写 takeover_skipped 审计");
  });
});

describe("R1-8 原子创建 + 接管", () => {
  it("就绪主机：任务 / run / plan 指令同一提交，outcome dispatched", async () => {
    const res = await createTaskW(u1(), ids.project, { title: "原子创建就绪", assigneeId: VU1 });
    assert.equal(res.takeover.length, 1);
    assert.equal(res.takeover[0].status, "dispatched");
    assert.ok(res.takeover[0].runId);
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: res.value.id } });
    assert.equal(run.id, res.takeover[0].runId);
    assert.equal(await db.orcaCommand.count({ where: { taskId: res.value.id, commandType: "task.plan_requested", status: "QUEUED" } }), 1);
  });

  it("未绑定项目：403 project_not_bound，整创建回滚且 denied 审计保留", async () => {
    const unbound = await createProject("unbound", ["U1"]);
    const beforeTasks = await db.task.count({ where: { projectId: unbound.id } });
    const beforeDenied = await db.auditLog.count({ where: { action: "denied", entityId: unbound.id } });
    const err = await expectPluginError(createTaskW(u1(), unbound.id, { title: "不得创建", assigneeId: VU1 }), 403, "project_not_bound");
    assert.match(err.message, /尚未绑定/);
    assert.equal(await db.task.count({ where: { projectId: unbound.id } }), beforeTasks);
    assert.equal(await db.taskOrcaRun.count({ where: { projectId: unbound.id } }), 0);
    assert.equal(await db.orcaCommand.count({ where: { commandType: "task.plan_requested", payloadJson: { contains: unbound.id } } }), 0);
    assert.equal(await db.auditLog.count({ where: { action: "denied", entityId: unbound.id } }), beforeDenied + 1, "denied 审计不随回滚丢失");
  });

  it("无就绪主机：任务照常提交，outcome skipped/no_ready_host 且审计同事务保留；describeTakeoverOutcome 文案", async () => {
    await db.orcaHostSetup.update({ where: { id: ids.setup }, data: { dirExists: false } });
    try {
      const res = await createTaskW(u1(), ids.project, { title: "原子创建无主机", assigneeId: VU1 });
      assert.equal(res.takeover[0]?.status, "skipped");
      assert.equal(res.takeover[0]?.reason, "no_ready_host");
      assert.ok(await db.task.findUnique({ where: { id: res.value.id } }), "环境性跳过仍提交任务");
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: res.value.id } }), 0);
      assert.equal(await db.orcaCommand.count({ where: { taskId: res.value.id } }), 0);
      assert.ok(await db.auditLog.findFirst({ where: { action: "takeover_skipped", entityId: res.value.id } }));
    } finally {
      await db.orcaHostSetup.update({ where: { id: ids.setup }, data: { dirExists: true } });
    }
    assert.deepEqual(describeTakeoverOutcome([], "X"), { tone: "success", message: "任务已创建" });
    assert.equal(describeTakeoverOutcome([{ status: "dispatched" }], "小研").message, "任务已创建，Orca · 小研 已接手，已排入规划队列，等待 Bridge 认领");
    assert.equal(describeTakeoverOutcome([{ status: "dispatched" }]).message, "任务已创建，Orca Bot 已接手，已排入规划队列，等待 Bridge 认领");
    assert.equal(describeTakeoverOutcome([{ status: "dispatched", hostOffline: true }], "小研").message, "任务已创建，Orca Bot 已排队，主机上线后开始规划");
    assert.equal(describeTakeoverOutcome([{ status: "already_active" }]).tone, "info");
    assert.equal(describeTakeoverOutcome([{ status: "skipped", reason: "no_ready_host" }]).tone, "warning");
    assert.match(describeTakeoverOutcome([{ status: "skipped", reason: "stale", hint: "已过期" }]).message, /^任务已创建，已过期$/);
  });
});

describe("R1-9 成员徽章与计数", () => {
  it("页面徽章等于人类成员 + 查看者可见 Bot；无权者与超管只计人类", async () => {
    const source = fs.readFileSync("src/app/(app)/pms/projects/[id]/page.tsx", "utf8");
    assert.match(source, /project\.members\.length\s*\+\s*projectBotMembers\.length/, "成员徽章必须使用人类 + 可见 Bot 计数");

    const project = await createProject("badge", ["U1", "U2", "U5"]);
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: B3, isPrimary: true, createdById: ids.U1 } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: B1, isPrimary: false, createdById: ids.U1 } });
    const withMembers = await db.project.findUniqueOrThrow({
      where: { id: project.id },
      include: { members: { include: { user: { select: { id: true, name: true, avatarColor: true } } } } },
    });
    const ownerSummary = (await loadProjectMemberSummaries(db, u1(), [withMembers])).get(project.id)!;
    const memberSummary = (await loadProjectMemberSummaries(db, u2(), [withMembers])).get(project.id)!;
    const adminSummary = (await loadProjectMemberSummaries(db, u4(), [withMembers])).get(project.id)!;
    assert.equal(withMembers.members.length, 3);
    assert.equal(ownerSummary.memberCount, 5, "所有者：3 人类 + B1/B3 两个可见 Bot");
    assert.equal(memberSummary.memberCount, 4, "被授权成员：3 人类 + 可见 B1");
    assert.equal(adminSummary.memberCount, 3, "无授权超管：仅人类");
    assert.equal((await listProjectBotMembers(db, u1(), project.id)).length, 2);
    assert.equal((await listProjectBotMembers(db, u2(), project.id)).length, 1);
    assert.equal((await listProjectBotMembers(db, u4(), project.id)).length, 0);
  });
});
