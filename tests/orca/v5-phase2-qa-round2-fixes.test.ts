// Orca v5 Phase 2 · R2 QA 修复回归：升级遗留 bridge 墓碑、历史目录快照净化、set_model observed 严格契约、
// 审计旧格式行 / 操作人分面 / 已删除 Bot 脱敏、离线 BOT_LED 主责主机、接手文案、暂存附件原子挂接。
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import type { OrcaActor } from "@/lib/orca/guard";
import * as pms from "@/lib/pms/service";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { isInstanceTombstone, loadStaleInstanceIds } from "@/lib/orca/v3/session-link";
import { ensureOrcaBotVirtualUser, getProjectOrcaDispatchOptions } from "@/lib/orca/virtual-user";
import { listAccessibleBoundProjects } from "@/lib/orca/service";
import { handleCatalogSync, listSnapshotSummaries, loadSnapshots, resolveOrcaCatalog, upsertCustomModel } from "@/lib/im/orca-catalog-sync";
import { requestOrcaBotModelSwitch } from "@/lib/orca/bot-model";
import { parseBotSetModelReceipt } from "@/lib/orca/bot-model-shared";
import { claimOrcaCommands, encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { runTaskCreateWithOrcaTakeover, runTaskWriteWithOrcaTakeover } from "@/lib/orca/task-takeover";
import { describeTakeoverOutcome } from "@/lib/orca/task-takeover-shared";
import { buildBridgeTaskContext, streamBridgeTaskAttachment } from "@/lib/orca/task-loop";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { HIDDEN_ORCA_ASSIGNEE_ID, HIDDEN_ORCA_BOT_NAME, TASK_ASSIGNEE_AUDIT, taskAssigneeAuditDetail } from "@/lib/orca/bot-identity";
import { hashInboundToken } from "@/lib/im/webhook-crypto";
import { TaskAttachmentError } from "@/lib/pms/task-attachments";
import { attachStagedTaskMedia, finalizeStagedTaskMedia, stageTaskUpload } from "@/lib/pms/task-staged-media";
import { executeBotSetModel } from "../../scripts/orca/oa-orca-bridge.mjs";
import { syncActorRole } from "./actor-role";

const suffix = Math.random().toString(36).slice(2, 8);
const ids: Record<string, string> = {};
let taskNo = 1;
const wakeFetch = (async () => new Response(null)) as typeof fetch;

const PERMS = ["pms:view", "orca:view", "orca:dispatch"];
const ADMIN_PERMS = ["admin", "orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage", "settings:audit"];
function actorOf(key: string, permissions: readonly string[] = PERMS): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const u1 = () => actorOf("U1");
const u2 = () => actorOf("U2");
const u4 = () => actorOf("U4", ADMIN_PERMS);
const u5 = () => actorOf("U5");

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");

function inventoryPayload(installationId: string) {
  return {
    protocolVersion: 3 as const,
    bridgeVersion: "3.6.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory" as const,
    instance: {
      installationId,
      runtimeId: `runtime-${installationId}`,
      name: "QA R2 Node",
      platform: "darwin",
      agents: [
        { id: "codex", name: "Codex", isDefault: true, models: [{ id: "gpt-6.2-sol", label: "GPT Sol", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }] },
        { id: "claude", name: "Claude", models: [] },
      ],
      capabilities: { botSetModel: { supported: true, options: ["bot", "agent", "model", "effort"] } },
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: true },
    peers: [],
    setups: [{
      orcaRepoId: `repo-r2-${suffix}`,
      orcaProjectId: `github:acme/r2-${suffix}`,
      displayName: "r2-alpha",
      kind: "git",
      localPath: "/private/r2-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r2-alpha.git" }],
      currentBranch: "main",
      defaultBranch: "main",
      headSha: "2222222222222222222222222222222222222222",
      branches: [{ name: "main", head: "2222222222222222222222222222222222222222", upstream: null, ahead: 0, behind: 0 }],
      unpushedBranches: [],
      rootCommits: [],
      recentCommits: [],
      dirtyCount: 0,
    }],
    worktrees: [],
    bots: [
      { orcaBotId: "bot-r2-alpha", name: "R2AlphaBot", agent: "codex", specialty: "全栈研发", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
      { orcaBotId: "bot-r2-gamma", name: "R2GammaBot", agent: "codex", specialty: "隐秘研发", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
    ],
    automations: [],
    runs: [],
    workers: [],
    sessions: [],
    usage: [],
    ports: [],
  } as never;
}

let B1: string, B3: string, VU1: string;
const NODE_TOKEN = `obt_r2_${suffix}_token`;
let rtServer: Server;
let attachmentDir = "";

async function createProject(tag: string, memberKeys: string[] = ["U1", "U2", "U5"]) {
  return db.project.create({
    data: {
      code: `RT${tag}${suffix}`.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20),
      name: `R2 项目 ${tag}`,
      ownerId: ids.U1,
      status: "ACTIVE",
      members: { create: memberKeys.map((key) => ({ userId: ids[key], role: key === "U1" || key === "U2" ? "owner" : "member" })) },
    },
  });
}

async function createTaskIn(projectId: string, reporterId = ids.U1) {
  const last = await db.task.aggregate({ where: { projectId }, _max: { no: true } });
  return db.task.create({ data: { projectId, no: (last._max.no ?? 0) + 1, title: `R2 任务 ${taskNo++}`, reporterId, status: "TODO" } });
}

const createTaskW = (actor: OrcaActor, projectId: string, input: pms.TaskInput, dispatch?: Record<string, unknown>) =>
  runTaskCreateWithOrcaTakeover(db, actor, (tx) => pms.createTask(tx, actor as never, projectId, input), { wakeFetch, ...(dispatch ? { dispatch } : {}) });

before(async () => {
  attachmentDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-orca-r2-"));
  process.env.ATTACHMENT_DIR = attachmentDir;
  rtServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200).end("{}"));
  });
  await new Promise<void>((resolve) => rtServer.listen(0, "127.0.0.1", resolve));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rtServer.address() as AddressInfo).port}`;
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  const perms: Record<string, string[]> = { U1: PERMS, U2: PERMS, U3: PERMS, U4: ADMIN_PERMS, U5: PERMS, U7: PERMS };
  for (const key of Object.keys(perms)) {
    const role = await db.role.create({ data: { key: `r2-${key}-${suffix}`, name: key, permissions: "[]", permVersion: 2 } });
    const row = await db.user.create({ data: { email: `r2-${key}-${suffix}@example.invalid`, name: key === "U7" ? `R2PrivateOp${suffix}` : key, passwordHash: "x", roleId: role.id } });
    ids[key] = row.id;
    await syncActorRole(db, actorOf(key, perms[key]));
  }

  const node = await db.orcaBridgeNode.create({
    data: {
      name: "R2Node",
      tokenHash: hashInboundToken(NODE_TOKEN),
      tokenPrefix: NODE_TOKEN.slice(0, 12),
      platform: "darwin",
      bridgeVersion: "3.6.0",
      enabled: true,
      lastSyncedAt: new Date(),
      createdById: ids.U1,
      wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/r2-wake"),
    },
  });
  ids.node = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r2-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: `repo-r2-${suffix}` } });
  ids.setup = setup.id;
  ids.instance = setup.instanceId;
  ids.logical = setup.projectId!;
  ids.repo = setup.legacyRepoId!;
  B1 = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r2-alpha" } })).id;
  B3 = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r2-gamma" } })).id;
  await db.orcaBot.update({ where: { id: B1 }, data: { roleTag: "coordinator", ownerUserId: ids.U1, agent: "claude" } });
  await db.orcaBot.update({ where: { id: B3 }, data: { roleTag: "general", ownerUserId: ids.U1 } });

  const project = await createProject("main", ["U1", "U2", "U3", "U5"]);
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
  await db.orcaBotGrant.create({ data: { botId: B1, granteeUserId: ids.U2, grantedById: ids.U1 } });
  VU1 = (await ensureOrcaBotVirtualUser(db, { id: B1, name: "R2AlphaBot", roleTag: "coordinator" })).userId;
  await ensureOrcaBotVirtualUser(db, { id: B3, name: "R2GammaBot", roleTag: "general" });
});

after(async () => {
  await new Promise<void>((resolve) => rtServer.close(() => resolve()));
  if (attachmentDir) fs.rmSync(attachmentDir, { recursive: true, force: true });
});

describe("R2-1 升级遗留的 bridge 墓碑（authority=bridge、nodeId / legacyHostId 皆空）", () => {
  it("成员总览 / 计数 / 逻辑项目 / 项目卡片 / 派单检出全部排除；同一 installationId 重新配对同步后恢复", async () => {
    const node = await db.orcaBridgeNode.create({
      data: { name: `Legacy-${suffix}`, tokenHash: `lg-hash-${suffix}`, tokenPrefix: `lg-${suffix}`, platform: "darwin", enabled: true, createdById: ids.U1 },
    });
    const host = await db.orcaHost.create({ data: { hostKey: `${node.id}:local`, nodeId: node.id, orcaHostId: "local", name: "LegacyTombHost", kind: "local", platform: "darwin", online: true } });
    const installationId = `inst-legacy-tomb-${suffix}`;
    const instance = await db.orcaInstance.create({
      data: { installationId, name: "LegacyTombInstance", authority: "bridge", protocolVersion: 3, nodeId: node.id, legacyHostId: host.id, lastHeartbeatAt: new Date() },
    });
    const setup = await db.orcaHostSetup.create({
      data: {
        instanceId: instance.id,
        projectId: ids.logical,
        orcaRepoId: `lg-setup-${suffix}`,
        displayName: "LegacyTombSetup",
        kind: "git",
        dirExists: true,
        currentBranch: "feature/lg",
        defaultBranch: "main",
        remotesJson: JSON.stringify([{ name: "origin", url: "https://github.com/acme/r2-alpha.git" }]),
      },
    });
    const project = await createProject("lg", ["U1", "U5"]);
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ids.repo, isPrimary: true, orcaProjectRefId: ids.logical, createdById: ids.U1 } });

    const snapshot = async () => {
      const overview = await loadOrcaOverview(db, u5());
      const logical = (await listLogicalProjects(db, u5())).find((p) => p.id === ids.logical);
      const card = (await listAccessibleBoundProjects(db, u5())).find((c) => c.projectId === project.id);
      const options = await getProjectOrcaDispatchOptions(db, u5(), project.id);
      return {
        overviewHas: overview.instances.some((i) => i.id === instance.id),
        overviewJson: JSON.stringify(overview),
        instancesTotal: overview.counts.instancesTotal,
        logicalHas: logical?.instances.some((i) => i.id === instance.id) ?? false,
        cardHas: JSON.stringify(card ?? null).includes("LegacyTombInstance"),
        optionHas: (options.hostOptions ?? []).some((h) => h.instanceId === instance.id),
      };
    };
    const beforeRemoval = await snapshot();
    assert.equal(beforeRemoval.overviewHas, true, "fixture：移除前成员经有效检出看见实例");
    assert.equal(beforeRemoval.logicalHas, true);
    assert.equal(beforeRemoval.cardHas, true);
    assert.equal(beforeRemoval.optionHas, true);

    // 升级前的撤销移除：只清空 nodeId / legacyHostId，authority 仍是 bridge，节点与主机行被删除
    await db.orcaInstance.update({ where: { id: instance.id }, data: { nodeId: null, legacyHostId: null } });
    await db.orcaHost.delete({ where: { id: host.id } });
    await db.orcaBridgeNode.delete({ where: { id: node.id } });
    const tomb = await db.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } });
    assert.equal(tomb.authority, "bridge");
    assert.equal(isInstanceTombstone(tomb), true);
    assert.equal((await loadStaleInstanceIds(db, [instance.id])).has(instance.id), true, "共享解析把历史墓碑判为 stale");

    const afterRemoval = await snapshot();
    assert.equal(afterRemoval.overviewHas, false, "成员总览不得列出墓碑实例");
    assert.equal(afterRemoval.overviewJson.includes(instance.id), false);
    assert.equal(afterRemoval.overviewJson.includes("LegacyTombInstance"), false);
    assert.equal(afterRemoval.instancesTotal, beforeRemoval.instancesTotal - 1, "成员计数不再计入墓碑实例");
    assert.equal(afterRemoval.logicalHas, false, "逻辑项目不再含墓碑实例的检出");
    assert.equal(afterRemoval.cardHas, false, "项目卡片摘要不再列出墓碑主机");
    assert.equal(afterRemoval.optionHas, false, "派单检出不再提供墓碑实例");

    // 同一 installationId 在新节点上配对同步：nodeId 写回，墓碑解除
    const newNode = await db.orcaBridgeNode.create({
      data: { name: `Repair-${suffix}`, tokenHash: `lg-repair-${suffix}`, tokenPrefix: `lgr-${suffix}`, platform: "darwin", bridgeVersion: "3.6.0", enabled: true, createdById: ids.U1 },
    });
    const repair = inventoryPayload(installationId) as unknown as { instance: { name: string }; setups: unknown[]; bots: unknown[]; complete: Record<string, boolean> };
    repair.instance.name = "LegacyTombInstance";
    repair.setups = [];
    repair.bots = [];
    repair.complete.setups = false;
    repair.complete.bots = false;
    await ingestBridgeSyncV3(db, newNode, repair as never, new Date());
    const restored = await db.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } });
    assert.equal(restored.nodeId, newNode.id);
    assert.equal(isInstanceTombstone(restored), false);
    const afterRepair = await snapshot();
    assert.equal(afterRepair.overviewHas, true, "重新配对后同一实例恢复");
    assert.equal(afterRepair.logicalHas, true);
    assert.equal(afterRepair.cardHas, true);
    await db.orcaHostSetup.update({ where: { id: setup.id }, data: { removedAt: new Date() } });
  });

  it("真正的 peer_view 实例（authority ≠ bridge）与受管实例不受影响", async () => {
    const peer = await db.orcaInstance.create({ data: { installationId: `peer-view:${ids.node}:env-r2-${suffix}`, name: "R2PeerView", authority: "peer_view" } });
    const tomb = await db.orcaInstance.create({ data: { installationId: `inst-r2-bare-${suffix}`, name: "R2BareTomb", authority: "bridge" } });
    const stale = await loadStaleInstanceIds(db, [peer.id, tomb.id, ids.instance]);
    assert.equal(stale.has(peer.id), false, "peer_view 不是墓碑");
    assert.equal(stale.has(ids.instance), false, "受管实例不是墓碑");
    assert.equal(stale.has(tomb.id), true);
    assert.equal(isInstanceTombstone({ authority: "removed", nodeId: null, legacyHostId: null }), true);
    assert.equal(isInstanceTombstone({ authority: "bridge", nodeId: null, legacyHostId: "h" }), false, "仅剩 legacyHostId 的 legacy 实例另行解析");
  });
});

describe("R2-2 历史目录快照净化（读取 / 写入 / webhook 入口同一 isSensitive 规则）", () => {
  const poison = {
    sk: `sk-test-${"0".repeat(24)}`,
    email: "alice@example.invalid",
    userAt: "gpt-5@alice",
    userPw: "user:pw@host",
    path: "Users/someone/.ssh/id",
    tokenLabel: "token abc",
    secretName: "secret agent",
  };
  const poisonStrings = Object.values(poison).concat(["someone", "token-agent"]);
  const dirtyAgents = [
    {
      id: "codex",
      name: "Codex",
      installed: true,
      isDefault: false,
      modelSource: "live",
      models: [
        {
          id: "gpt-6.2-sol",
          label: "GPT Sol",
          description: "/Users/someone/notes 本地说明",
          efforts: [{ value: "low", label: "Low" }, { value: "token", label: "Token" }, { value: "high", label: poison.email }],
          defaultEffort: "token",
        },
        { id: poison.sk, label: "leaked" },
        { id: poison.email, label: "mail" },
        { id: poison.userAt, label: "at" },
        { id: poison.userPw, label: "pw" },
        { id: poison.path, label: "path" },
        { id: "safe-but-bad-label", label: poison.tokenLabel },
      ],
      configured: { model: poison.userPw, effort: "high" },
    },
    { id: "claude", name: poison.secretName, installed: true, models: [{ id: "claude-opus-5-5", label: "Opus" }] },
    { id: "token-agent", name: "Tok", installed: true, models: [{ id: "tok-1", label: "Tok 1" }] },
  ];
  const assertClean = (value: unknown, label: string) => {
    const json = JSON.stringify(value);
    for (const p of poisonStrings) assert.equal(json.includes(p), false, `${label} 不得泄露「${p}」`);
  };

  it("旧版 Bridge 入库的脏快照：loadSnapshots / 设置页摘要 / resolveOrcaCatalog 0 敏感 id / 标签，计数按净化后重算", async () => {
    const host = `dirty-${suffix}`;
    await db.orcaCatalogSnapshot.create({
      data: {
        sourceHost: host,
        sourceLabel: `${poison.email} 的电脑`,
        payload: JSON.stringify({ defaultAgent: "claude", agents: dirtyAgents }),
        agentCount: 3,
        modelCount: 9,
        syncedVia: "token",
        syncedAt: new Date(),
      },
    });
    const snap = (await loadSnapshots(db)).find((s) => s.host === host);
    assert.ok(snap, "合 schema 的旧快照仍可读");
    assertClean(snap, "loadSnapshots");
    assert.deepEqual(snap.agents.map((a) => a.id), ["codex"], "id / 显式名称敏感的基座整座丢弃");
    assert.deepEqual(snap.agents[0].models.map((m) => m.id), ["gpt-6.2-sol"]);
    assert.deepEqual(snap.agents[0].models[0].efforts.map((e) => e.value), ["low"]);
    assert.equal(snap.agents[0].models[0].defaultEffort, null);
    assert.equal(snap.agents[0].models[0].description, null);
    assert.deepEqual(snap.agents[0].configured, { model: null, effort: "high" });
    assert.equal(snap.defaultAgent, null, "默认基座被丢弃时不再指向它");
    assert.equal(snap.label, null);
    assert.equal(snap.agentCount, 1, "计数按净化后的目录重算");
    assert.equal(snap.modelCount, 1);

    const summary = (await listSnapshotSummaries(db)).find((s) => s.host === host);
    assert.ok(summary);
    assert.deepEqual([summary.agentCount, summary.modelCount, summary.label], [1, 1, null], "设置页摘要同样不用库内脏计数");
    const catalog = resolveOrcaCatalog({ cli: { status: "disabled" }, local: { status: "missing", agents: new Map() }, snapshots: [snap], customs: [] });
    assertClean(catalog, "resolveOrcaCatalog");
    assert.deepEqual(catalog.agents.find((a) => a.id === "codex")?.models.map((m) => m.id), ["gpt-6.2-sol"]);
    await db.orcaCatalogSnapshot.deleteMany({ where: { sourceHost: host } });
  });

  it("sync webhook 写入与 GET 目录入口：入库与出口都整条过滤并净化计数", async () => {
    const host = `sync-${suffix}`;
    const body = { version: 1, source: { host, label: poison.email, platform: "darwin", generator: "legacy-bridge" }, defaultAgent: "claude", agents: dirtyAgents };
    const res = await handleCatalogSync(
      new Request("http://oa.test/api/im/webhooks/orca-catalog/sync", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
      { client: db, session: async () => ({ id: ids.U4, isAdmin: true }) },
    );
    assert.equal(res.status, 200);
    const saved = (await res.json()) as Record<string, unknown>;
    assertClean(saved, "sync 响应");
    assert.deepEqual([saved.agentCount, saved.modelCount, saved.label], [1, 1, null]);
    const row = await db.orcaCatalogSnapshot.findUniqueOrThrow({ where: { sourceHost: host } });
    assertClean(row, "入库快照");
    assert.deepEqual([row.agentCount, row.modelCount], [1, 1]);

    await db.orcaCustomModel.create({ data: { agent: "codex", modelId: poison.userAt, label: "legacy custom", efforts: "[]", createdById: ids.U1 } });
    await db.orcaCustomModel.create({ data: { agent: "codex", modelId: "gpt-r2-custom", label: "R2 Custom", efforts: "[]", createdById: ids.U1 } });
    await assert.rejects(upsertCustomModel(db, { agent: "codex", modelId: poison.userAt }, ids.U1), /疑似包含凭据/);

    // GET /api/im/webhooks/orca-catalog（关闭本机探测，目录来自同步快照 + 自定义模型）
    const prevLocal = process.env.ORCA_CATALOG_LOCAL;
    process.env.ORCA_CATALOG_LOCAL = "off";
    const dalFile = require.resolve("@/lib/auth/dal");
    const prevDal = require.cache[dalFile];
    require.cache[dalFile] = { id: dalFile, filename: dalFile, loaded: true, exports: { getCurrentUser: async () => ({ id: ids.U5 }) } } as NodeJS.Module;
    try {
      const { GET } = await import("@/app/api/im/webhooks/orca-catalog/route");
      const http = await GET(new NextRequest("http://oa.test/api/im/webhooks/orca-catalog?refresh=1"));
      assert.equal(http.status, 200);
      const out = (await http.json()) as { agents: { id: string; models: { id: string; custom?: boolean }[] }[]; customModelCount: number };
      assertClean(out, "GET 目录");
      assert.equal(out.customModelCount, 1, "敏感自定义模型不计入");
      assert.ok(out.agents.find((a) => a.id === "codex")?.models.some((m) => m.id === "gpt-r2-custom" && m.custom));
    } finally {
      if (prevDal) require.cache[dalFile] = prevDal;
      else delete require.cache[dalFile];
      if (prevLocal === undefined) delete process.env.ORCA_CATALOG_LOCAL;
      else process.env.ORCA_CATALOG_LOCAL = prevLocal;
      await db.orcaCustomModel.deleteMany({ where: { agent: "codex", modelId: { in: [poison.userAt, "gpt-r2-custom"] } } });
      await db.orcaCatalogSnapshot.deleteMany({ where: { sourceHost: host } });
    }
  });
});

describe("R2-3 bot.set_model 成功回执必须带完整且显式的 observed", () => {
  const wanted = { agent: "codex", model: "gpt-6.2-sol", effort: null };
  const receipt = (overrides: Record<string, unknown> = {}) => ({ status: "applied", verified: true, orcaBotId: "bot-r2-alpha", requested: wanted, observed: wanted, applied: wanted, ...overrides });

  it("parseBotSetModelReceipt：observed 为 null / 缺字段 / 任一字段不一致或 requested 缺键都不是 applied", () => {
    assert.ok(parseBotSetModelReceipt(receipt()), "完整显式且三者一致才通过");
    const bad: [string, Record<string, unknown>][] = [
      ["observed=null", { observed: null }],
      ["observed 缺 effort", { observed: { agent: "codex", model: "gpt-6.2-sol" } }],
      ["observed 缺 model", { observed: { agent: "codex", effort: null } }],
      ["observed.model 不一致", { observed: { agent: "codex", model: "gpt-old", effort: null } }],
      ["observed.effort 不一致", { observed: { agent: "codex", model: "gpt-6.2-sol", effort: "high" } }],
      ["observed.agent 不一致", { observed: { agent: "claude", model: "gpt-6.2-sol", effort: null } }],
      ["requested 缺 effort", { requested: { agent: "codex", model: "gpt-6.2-sol" } }],
      ["applied 缺 effort", { applied: { agent: "codex", model: "gpt-6.2-sol" } }],
    ];
    for (const [label, overrides] of bad) assert.equal(parseBotSetModelReceipt(receipt(overrides)), null, label);
  });

  async function postComplete(commandId: string, body: unknown) {
    const { POST } = await import("@/app/api/orca/bridge/commands/[id]/complete/route");
    const req = new NextRequest("http://oa.test/api/orca/bridge/commands/x/complete", {
      method: "POST",
      headers: { authorization: `Bearer ${NODE_TOKEN}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return POST(req, { params: Promise.resolve({ id: commandId }) });
  }

  it("OA 落库：observed 不完整 / 不一致一律失败收尾且原配置不变；完整显式 observed === requested === applied 才写入", async () => {
    const original = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    const cases: [string, Record<string, unknown>][] = [
      ["observed=null", { observed: null }],
      ["observed 缺 effort", { observed: { agent: "codex", model: "gpt-6.2-sol" } }],
      ["observed.model 不一致", { observed: { agent: "codex", model: "gpt-old", effort: null } }],
      ["observed.effort 不一致", { observed: { agent: "codex", model: "gpt-6.2-sol", effort: "low" } }],
    ];
    for (const [label, overrides] of cases) {
      const res = await requestOrcaBotModelSwitch(db, u1(), B1, wanted);
      assert.equal(res.status, "queued", label);
      await claimOrcaCommands(db, { id: ids.node }, { limit: 10 });
      assert.equal((await postComplete(res.commandId!, receipt(overrides))).status, 200, label);
      const bot = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
      assert.deepEqual([bot.agent, bot.model, bot.effort], [original.agent, original.model, original.effort], `${label}：原配置不变`);
      assert.equal(bot.modelSwitchCommandId, null, `${label}：挂起收尾`);
      const record = JSON.parse(bot.modelSwitchJson!) as { state: string; error?: string };
      assert.equal(record.state, "failed", label);
      assert.match(record.error ?? "", /回执格式不合法|不一致|复读/, label);
    }
    const res = await requestOrcaBotModelSwitch(db, u1(), B1, wanted);
    await claimOrcaCommands(db, { id: ids.node }, { limit: 10 });
    assert.equal((await postComplete(res.commandId!, receipt())).status, 200);
    const applied = await db.orcaBot.findUniqueOrThrow({ where: { id: B1 } });
    assert.deepEqual([applied.agent, applied.model, applied.effort], ["codex", "gpt-6.2-sol", null]);
    assert.equal((JSON.parse(applied.modelSwitchJson!) as { state: string }).state, "applied");
    await db.orcaBot.update({ where: { id: B1 }, data: { agent: "claude", model: null, effort: null } });
  });

  it("Bridge 复读：只有明确给出（字符串或显式 null / 空串）的字段才算已验证，缺键或不可读一律 unverified", async () => {
    const botsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oa-orca-r2-bots-"));
    try {
      const run = async (afterSwitch: Record<string, unknown>, opts: { botJson?: Record<string, unknown>; requested?: { model: string | null; effort: string | null } } = {}) => {
        if (opts.botJson) {
          fs.mkdirSync(path.join(botsRoot, "r2-bot"), { recursive: true });
          fs.writeFileSync(path.join(botsRoot, "r2-bot", "bot.json"), JSON.stringify({ id: "bot-1", ...opts.botJson }));
        } else {
          fs.rmSync(path.join(botsRoot, "r2-bot"), { recursive: true, force: true });
        }
        let switched = false;
        const runOrca = async (args: string[]) => {
          if (args[0] === "agent-context") return { ok: true, result: { commands: [{ path: ["bot", "set"], flags: ["bot", "agent", "model", "effort", "json"] }] } };
          if (args[0] === "agent" && args[1] === "installed") return { ok: true, result: { agents: [{ id: "claude" }, { id: "codex" }] } };
          if (args[0] === "agent" && args[1] === "models") return { ok: true, result: { models: [{ id: "gpt-6.2-sol", efforts: ["low", "high"] }] } };
          if (args[0] === "bot" && args[1] === "set") {
            switched = true;
            return { ok: true, result: {} };
          }
          if (args[0] === "bot" && args[1] === "list") return { ok: true, result: { bots: [{ id: "bot-1", name: "R2 助手", ...(switched ? afterSwitch : { agent: "claude" }) }] } };
          return { ok: false, error: `unexpected ${args.join(" ")}` };
        };
        const requested = { agent: "codex", model: null, effort: null, ...(opts.requested ?? {}) };
        const cmd = { id: `cmd-r2-${Math.random().toString(36).slice(2)}`, commandType: "bot.set_model", hostKind: "local", payload: { orcaBotId: "bot-1", ...requested } };
        return (await executeBotSetModel(cmd as never, { runOrca, reportProgress: async () => {}, botsRoot } as never)) as Record<string, unknown>;
      };
      const silent = await run({ agent: "codex" });
      assert.equal(silent.status, "unverified", "复读缺 model / effort 键：绝不伪造已验证的 null");
      assert.equal(silent.observed, null);
      assert.equal(silent.applied, null);
      assert.equal((await run({ agent: "codex", model: 5, effort: null })).status, "unverified", "不可读类型 = 未验证");
      assert.equal((await run({ agent: "codex", model: null })).status, "unverified", "只确认 model、effort 仍缺键 = 未验证");
      const explicit = await run({ agent: "codex", model: null, effort: "" });
      assert.equal(explicit.status, "applied", "显式 null / 空串 = 复读确认为空");
      assert.deepEqual(explicit.observed, { agent: "codex", model: null, effort: null });
      assert.deepEqual(explicit.applied, { agent: "codex", model: null, effort: null });
      const fromBotJson = await run({ agent: "codex" }, { botJson: { model: null, effort: null } });
      assert.equal(fromBotJson.status, "applied", "bot list 缺键时 bot.json 的显式 null 同样是明确确认");
      assert.equal((await run({ agent: "codex" }, { botJson: { name: "R2 助手" } })).status, "unverified", "bot.json 也缺键 = 未验证");
      const wrong = await run({ agent: "codex", model: "gpt-6.2-sol", effort: "low" }, { requested: { model: "gpt-6.2-sol", effort: "high" } });
      assert.equal(wrong.status, "mismatch");
      assert.equal(wrong.applied, null);
      const ok = await run({ agent: "codex", model: "gpt-6.2-sol", effort: "high" }, { requested: { model: "gpt-6.2-sol", effort: "high" } });
      assert.equal(ok.status, "applied");
      assert.ok(parseBotSetModelReceipt(ok), "Bridge 的 applied 回执满足 OA 严格契约");
    } finally {
      fs.rmSync(botsRoot, { recursive: true, force: true });
    }
  });
});

describe("R2-4 审计：旧格式私有 Bot 行、操作人分面与已删除 Bot 身份", () => {
  it("旧格式 orca_project_bot / member_bot_added / member_bot_removed 行对所有人默认拒绝：不展示、不计总数、不进分面", async () => {
    const before = await loadAuditListForViewer(db, u4(), { page: 1, pageSize: 200 });
    const beforeOwner = await loadAuditListForViewer(db, u1(), { page: 1, pageSize: 200 });
    const legacy = await Promise.all([
      db.auditLog.create({ data: { entityType: "orca_project_bot", entityId: ids.project, action: "member_bot_added", detail: "将 Bot「R2GammaBot」加入项目「R2 项目 main」成员", userId: ids.U1 } }),
      db.auditLog.create({ data: { entityType: "orca_project_bot", entityId: ids.project, action: "member_bot_removed", detail: "将 Bot「R2GammaBot」移出项目「R2 项目 main」成员", userId: ids.U1 } }),
      db.auditLog.create({ data: { entityType: "orca_project_bot", entityId: ids.project, action: "member_bot_primary", detail: "旧版未知 Bot 专属动作", userId: ids.U1 } }),
      db.auditLog.create({ data: { entityType: "orca_project_bot_member", entityId: ids.project, action: "member_bot_added", detail: "将 Bot「R2GammaBot」加入项目「R2 项目 main」成员", userId: ids.U1 } }),
    ]);
    const legacyIds = new Set(legacy.map((r) => r.id));
    for (const [label, actor, prev] of [["无授权超管", u4(), before], ["Bot 所有者（无可验证的 Bot 引用）", u1(), beforeOwner]] as const) {
      const now = await loadAuditListForViewer(db, actor, { page: 1, pageSize: 200 });
      assert.equal(now.rows.some((r) => legacyIds.has(r.id)), false, `${label}：旧格式行不展示`);
      assert.equal(now.total, prev.total, `${label}：不计总数`);
      const count = (list: typeof now.types, type: string) => list.find((t) => t.entityType === type)?._count._all ?? 0;
      assert.equal(count(now.types, "orca_project_bot"), count(prev.types, "orca_project_bot"), `${label}：类型分面不计`);
      const actionCount = (list: typeof now.actions, action: string) => list.find((a) => a.action === action)?._count._all ?? 0;
      for (const action of ["member_bot_added", "member_bot_removed", "member_bot_primary"]) {
        assert.equal(actionCount(now.actions, action), actionCount(prev.actions, action), `${label}：动作分面不计 ${action}`);
      }
      const q = await loadAuditListForViewer(db, actor, { q: "R2GammaBot", page: 1, pageSize: 50 });
      assert.equal(q.rows.some((r) => legacyIds.has(r.id)), false, `${label}：搜索不命中旧格式行`);
    }
    // 项目级 Bot 团队配置与越权拦截仍可见
    const shared = await db.auditLog.create({ data: { entityType: "orca_project_bot", entityId: ids.project, action: "update_bots", detail: "更新项目「R2 项目 main」（RT）专职 Bot 团队：R2AlphaBot(主责)", userId: ids.U1 } });
    assert.ok((await loadAuditListForViewer(db, u4(), { page: 1, pageSize: 200 })).rows.some((r) => r.id === shared.id), "update_bots 不是单个私有 Bot 的专属动作");
  });

  it("操作人分面只认查看者可见的审计行：只在私有 Bot 专属行出现的操作人不进超管的候选", async () => {
    const opName = `R2PrivateOp${suffix}`;
    assert.equal((await loadAuditListForViewer(db, u4(), { page: 1, pageSize: 1 })).operators.some((o) => o.id === ids.U7), false);
    await db.auditLog.create({ data: { entityType: "orca_bot", entityId: B3, action: "update_role_tag", detail: "设置 Bot「R2GammaBot」角色分类为 general", userId: ids.U7 } });
    await db.auditLog.create({ data: { entityType: "orca_project_bot", entityId: ids.project, action: "member_bot_added", detail: "将 Bot「R2GammaBot」加入项目成员", userId: ids.U7 } });
    const admin = await loadAuditListForViewer(db, u4(), { page: 1, pageSize: 1 });
    assert.equal(admin.operators.some((o) => o.id === ids.U7 || o.name === opName), false, "超管的操作人分面不得出现私有操作人");
    const owner = await loadAuditListForViewer(db, u1(), { page: 1, pageSize: 1 });
    assert.equal(owner.operators.some((o) => o.id === ids.U7), true, "Bot 所有者能看到对应行，操作人照常出现");
  });

  it("私有 Bot 删除后：通用详情里的 Bot id / 虚拟用户 id / 名称与指派动态、操作人仍对无权超管彻底脱敏，q 搜 0 命中", async () => {
    const name = `R2Vanish${suffix}`;
    const base = await db.orcaBot.findUniqueOrThrow({ where: { id: B3 } });
    const bot = await db.orcaBot.create({
      data: { botKey: `r2-vanish-${suffix}`, hostId: base.hostId, instanceId: base.instanceId, orcaBotId: `bot-r2-vanish-${suffix}`, name, agent: "codex", roleTag: "general", ownerUserId: ids.U1 },
    });
    const vu = await ensureOrcaBotVirtualUser(db, bot);
    await db.auditLog.create({ data: { entityType: "orca_bot", entityId: bot.id, action: "update_role_tag", detail: `设置 Bot「${name}」角色分类为 general`, userId: ids.U1 } });
    const task = await createTaskIn(ids.project);
    const generic = await db.auditLog.create({
      data: { entityType: "orca_task_run", entityId: ids.project, action: "denied", detail: `通用拒绝 audit-${bot.id}-${vu.userId} Bot「${name}」`, userId: ids.U1 },
    });
    const assign = await db.auditLog.create({ data: { entityType: "task", entityId: task.id, action: "updated", detail: `将任务指派给 ${vu.name}`, userId: ids.U1 } });
    await db.auditLog.create({ data: { entityType: TASK_ASSIGNEE_AUDIT, entityId: task.id, action: "changed", detail: taskAssigneeAuditDetail(null, { id: vu.userId, name: vu.name }), userId: ids.U1 } });
    const byBot = await db.auditLog.create({ data: { entityType: "orca_task_run", entityId: task.id, action: "progress", detail: "Bot 回报研发进度", userId: vu.userId } });

    const check = async (label: string) => {
      const list = await loadAuditListForViewer(db, u4(), { page: 1, pageSize: 500 });
      const json = JSON.stringify(list.rows.map((r) => ({ detail: r.detail, entityId: r.entityId, userId: r.userId, user: r.user })));
      for (const secret of [bot.id, vu.userId, name]) assert.equal(json.includes(secret), false, `${label}：不得泄露 ${secret === name ? "Bot 名" : "id"}`);
      assert.equal(list.rows.find((r) => r.id === assign.id)?.detail, `将任务指派给 ${HIDDEN_ORCA_BOT_NAME}`, `${label}：指派动态脱敏`);
      assert.match(list.rows.find((r) => r.id === generic.id)?.detail ?? "", new RegExp(`^通用拒绝 audit-- Bot「${HIDDEN_ORCA_BOT_NAME}」$`), `${label}：通用行抹除裸 id 与名称槽位`);
      const op = list.rows.find((r) => r.id === byBot.id);
      assert.equal(op?.user?.name, HIDDEN_ORCA_BOT_NAME, `${label}：操作人显示通用占位`);
      assert.equal(op?.userId, HIDDEN_ORCA_ASSIGNEE_ID, `${label}：操作人 id 换成占位`);
      for (const q of [bot.id, vu.userId, name]) {
        const hit = await loadAuditListForViewer(db, u4(), { q, page: 1, pageSize: 20 });
        assert.equal(hit.total, 0, `${label}：q=${q === name ? "Bot 名" : "id"} 0 命中`);
      }
    };
    await check("删除前");
    const ownerBefore = await loadAuditListForViewer(db, u1(), { page: 1, pageSize: 500 });
    assert.equal(ownerBefore.rows.find((r) => r.id === assign.id)?.detail, `将任务指派给 ${vu.name}`, "删除前所有者看到原文");

    await db.orcaBot.delete({ where: { id: bot.id } });
    assert.equal(await db.orcaBotVirtualUser.count({ where: { botId: bot.id } }), 0, "fixture：映射随 Bot 删除");
    assert.ok(await db.user.findUnique({ where: { id: vu.userId } }), "fixture：虚拟用户账号仍在");
    await check("删除后");
    const ownerAfter = await loadAuditListForViewer(db, u1(), { page: 1, pageSize: 500 });
    assert.equal(ownerAfter.rows.find((r) => r.id === assign.id)?.detail, `将任务指派给 ${HIDDEN_ORCA_BOT_NAME}`, "删除后已无人可证明有权：一律脱敏");
  });
});

describe("R2-5 离线 BOT_LED 主责主机 + 在线检出", () => {
  it("创建即接手返回 skipped / no_ready_host：0 run、0 交接指令、记 takeover_skipped；主机上线后同样创建交由主责 Bot 接手", async () => {
    const node2 = await db.orcaBridgeNode.create({
      data: { name: `Lead-${suffix}`, tokenHash: `lead-hash-${suffix}`, tokenPrefix: `lead-${suffix}`, platform: "darwin", bridgeVersion: "3.6.0", enabled: true, lastSyncedAt: new Date(), createdById: ids.U1 },
    });
    const host2 = await db.orcaHost.create({ data: { hostKey: `${node2.id}:local`, nodeId: node2.id, orcaHostId: "local", name: "LeadHost", kind: "local", platform: "darwin", online: false } });
    const inst2 = await db.orcaInstance.create({
      data: { installationId: `inst-r2-lead-${suffix}`, name: "LeadInstance", authority: "bridge", protocolVersion: 3, nodeId: node2.id, legacyHostId: host2.id, lastHeartbeatAt: new Date(Date.now() - 3600_000) },
    });
    const lead = await db.orcaBot.create({
      data: { botKey: `r2-lead-${suffix}`, hostId: host2.id, instanceId: inst2.id, orcaBotId: `bot-r2-lead-${suffix}`, name: "R2LeadBot", agent: "codex", roleTag: "coordinator", ownerUserId: ids.U1 },
    });
    const leadVu = (await ensureOrcaBotVirtualUser(db, lead)).userId;
    const project = await createProject("bl", ["U1", "U2"]);
    await db.projectOrcaBinding.create({
      data: {
        projectId: project.id,
        repoId: ids.repo,
        isPrimary: true,
        targetBranch: "main",
        orcaProjectRefId: ids.logical,
        defaultHostSetupId: ids.setup,
        hostPolicy: "PINNED",
        defaultWorkMode: "BOT_LED",
        leadBotId: lead.id,
        createdById: ids.U1,
      },
    });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: lead.id, isPrimary: true, createdById: ids.U1 } });

    const offline = await createTaskW(u1(), project.id, { title: "离线主责创建", assigneeId: leadVu }, { workMode: "BOT_LED" });
    assert.equal(offline.takeover.length, 1);
    assert.equal(offline.takeover[0].status, "skipped");
    assert.equal(offline.takeover[0].reason, "no_ready_host");
    assert.ok(await db.task.findUnique({ where: { id: offline.value.id } }), "环境性跳过仍提交任务");
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: offline.value.id } }), 0, "0 run");
    assert.equal(await db.orcaCommand.count({ where: { taskId: offline.value.id } }), 0, "0 交接指令");
    const skippedAudit = await db.auditLog.findFirst({ where: { entityType: "orca_task_run", entityId: offline.value.id, action: "takeover_skipped" } });
    assert.ok(skippedAudit, "记 takeover_skipped 审计");
    assert.match(skippedAudit.detail ?? "", /无就绪主机/);
    const offlineCopy = describeTakeoverOutcome(offline.takeover, { botName: "R2LeadBot" });
    assert.equal(offlineCopy.tone, "warning");
    assert.match(offlineCopy.message, /^任务已创建，主责 Bot 所在主机当前离线/, "提示按实际原因说明主责 Bot 主机离线");

    await db.orcaInstance.update({ where: { id: inst2.id }, data: { lastHeartbeatAt: new Date() } });
    const online = await createTaskW(u1(), project.id, { title: "在线主责创建", assigneeId: leadVu }, { workMode: "BOT_LED" });
    assert.equal(online.takeover[0].status, "dispatched");
    assert.equal(online.takeover[0].mode, "BOT_LED");
    assert.equal(online.takeover[0].hostOffline, false);
    assert.equal(await db.orcaCommand.count({ where: { taskId: online.value.id, commandType: "task.bot_led_handoff", status: "QUEUED" } }), 1);
    assert.equal(describeTakeoverOutcome(online.takeover, { botName: "R2LeadBot", context: "create" }).message, "任务已创建，已交由 Orca · R2LeadBot 主责接手");
  });
});

describe("R2-6 接手文案按实际模式 / 排队状态 / 操作上下文生成", () => {
  it("describeTakeoverOutcome：PLAN_FIRST / DIRECT_DEVELOP / BOT_LED × create / update", () => {
    const d = (o: Record<string, unknown>, context: "create" | "update", botName: string | null = "小研") => describeTakeoverOutcome([{ status: "dispatched", queued: true, ...o }], { botName, context }).message;
    assert.equal(d({ mode: "PLAN_FIRST" }, "create"), "任务已创建，Orca · 小研 已接手，已排入规划队列，等待 Bridge 认领");
    assert.equal(d({ mode: "PLAN_FIRST", hostOffline: true }, "create"), "任务已创建，Orca Bot 已排队，主机上线后开始规划");
    assert.equal(d({ mode: "DIRECT_DEVELOP" }, "create"), "任务已创建，Orca · 小研 已接手，已排队进入直接开发实施");
    assert.equal(d({ mode: "DIRECT_DEVELOP", hostOffline: true }, "create"), "任务已创建，Orca Bot 已排队，主机上线后直接进入开发实施");
    assert.equal(d({ mode: "BOT_LED" }, "create"), "任务已创建，已交由 Orca · 小研 主责接手");
    assert.equal(d({ mode: "PLAN_FIRST" }, "update", null), "任务已更新，Orca Bot 已接手，已排入规划队列，等待 Bridge 认领");
    assert.equal(d({ mode: "DIRECT_DEVELOP" }, "update", null), "任务已更新，Orca Bot 已接手，已排队进入直接开发实施");
    assert.equal(d({ mode: "BOT_LED" }, "update", null), "任务已更新，已交由 Orca Bot 主责接手");
    assert.equal(d({ mode: "PLAN_FIRST", queued: false }, "update", null), "任务已更新，Orca Bot 已接手，研发参数已保存，等待手动触发");
    for (const status of ["already_active", "skipped", "denied"]) {
      const message = describeTakeoverOutcome([{ status, reason: status === "skipped" ? "no_ready_host" : undefined, hint: "提示" }], { context: "update" }).message;
      assert.match(message, /^任务已更新，/, `update 上下文的 ${status} 文案`);
      assert.equal(message.includes("任务已创建"), false);
    }
    assert.deepEqual(describeTakeoverOutcome([], { context: "update" }), { tone: "success", message: "任务已更新" });
    assert.equal(describeTakeoverOutcome([{ status: "dispatched" }], "小研").message, "任务已创建，Orca · 小研 已接手，已排入规划队列，等待 Bridge 认领", "字符串参数兼容 create 上下文");
  });

  it("真实 outcome 带实际首轮模式：编辑指派 = PLAN_FIRST；创建即 DIRECT_DEVELOP 入队 task.direct_develop", async () => {
    const task = await createTaskIn(ids.project);
    const updated = await runTaskWriteWithOrcaTakeover(db, u1(), () => db.$transaction((tx) => pms.updateTask(tx, u1() as never, task.id, { assigneeId: VU1 })), { wakeFetch });
    assert.equal(updated.orcaTakeover[0]?.status, "dispatched");
    assert.equal(updated.orcaTakeover[0]?.mode, "PLAN_FIRST");
    assert.equal(updated.orcaTakeover[0]?.queued, true);
    assert.equal(describeTakeoverOutcome(updated.orcaTakeover, { context: "update" }).message, "任务已更新，Orca · R2AlphaBot 已接手，已排入规划队列，等待 Bridge 认领", "Bot 名取自服务端带回的实际交接目标");

    const created = await createTaskW(u1(), ids.project, { title: "直接开发创建", assigneeId: VU1 }, { executionMode: "DIRECT_DEVELOP" });
    assert.equal(created.takeover[0]?.status, "dispatched");
    assert.equal(created.takeover[0]?.mode, "DIRECT_DEVELOP");
    assert.equal(await db.orcaCommand.count({ where: { taskId: created.value.id, commandType: "task.direct_develop", status: "QUEUED" } }), 1);
    assert.equal(describeTakeoverOutcome(created.takeover, { botName: "R2AlphaBot", context: "create" }).message, "任务已创建，Orca · R2AlphaBot 已接手，已排队进入直接开发实施");
  });

  it("task-drawer 编辑已有任务按 update 上下文提示，绝不再说「任务已创建」", () => {
    const src = fs.readFileSync("src/components/pms/task-drawer.tsx", "utf8");
    assert.match(src, /describeTakeoverOutcome\(\[o\], \{ context: "update" \}\)/);
    assert.equal(/describeTakeoverOutcome\(\[o\]\)/.test(src), false);
  });
});

describe("R2-7 暂存附件 / 内联图片在 createTask 同一事务原子挂接", () => {
  const placeholder = "blob:http://127.0.0.1:3000/1b4e28ba-2fa1-4d3b-a3f5-ef19b5a7633b";

  it("挂接先于首轮指令入队：Bridge 立刻认领首条指令即可读到全部附件与改写后的内联图片", async () => {
    const att = await stageTaskUpload(db, u1(), { name: "需求说明.pdf", bytes: PDF });
    const img = await stageTaskUpload(db, u1(), { name: "截图.png", bytes: PNG, width: 1, height: 1 }, { scope: "INLINE" });
    assert.match(att.token, /^tsu_/);
    assert.equal(img.isImage, true);
    const description = `请按截图实现：\n![截图](${placeholder})\n其余见附件`;
    let createdId = "";
    const seenAtTakeover: { attachments: number; commands: number }[] = [];
    const consumed: string[] = [];
    const res = await runTaskCreateWithOrcaTakeover(
      db,
      u1(),
      async (tx) => {
        const t = await pms.createTask(tx, u1() as never, ids.project, { title: "暂存媒体原子创建", description, assigneeId: VU1 });
        createdId = t.id;
        consumed.push(...(await attachStagedTaskMedia(tx, u1() as never, t.id, { attachmentTokens: [att.token], inlineImages: [{ token: img.token, placeholder }] })).consumed);
        return t;
      },
      {
        wakeFetch,
        beforeTakeover: async () => {
          seenAtTakeover.push({
            attachments: await db.taskAttachment.count({ where: { taskId: createdId } }),
            commands: await db.orcaCommand.count({ where: { taskId: createdId } }),
          });
        },
      },
    );
    await finalizeStagedTaskMedia(consumed);
    assert.equal(res.takeover[0]?.status, "dispatched");
    assert.deepEqual(seenAtTakeover, [{ attachments: 2, commands: 0 }], "入队首轮指令时附件与内联图片已在同一事务落库");
    assert.equal(consumed.length, 2);
    for (const id of consumed) assert.equal(fs.existsSync(path.join(attachmentDir, "task-staging", `${id}.json`)), false, "提交后删除暂存元数据");

    const claimed = await claimOrcaCommands(db, { id: ids.node }, { limit: 20 });
    const first = claimed.find((c) => c.taskId === createdId);
    assert.ok(first, "首轮指令可被 Bridge 立即认领");
    assert.equal(first.commandType, "task.plan_requested");
    const ctx = await buildBridgeTaskContext(db, { id: ids.node }, createdId, first.id);
    assert.equal(ctx.attachments.length, 2, "首轮上下文含附件与内联图片");
    const rows = await db.taskAttachment.findMany({ where: { taskId: createdId }, orderBy: { sortOrder: "asc" } });
    const inline = rows.find((r) => r.scope === "INLINE")!;
    assert.deepEqual(rows.map((r) => [r.scope, r.fileName]), [["ATTACHMENT", "需求说明.pdf"], ["INLINE", "截图.png"]]);
    assert.ok(ctx.description?.includes(`/api/pms/tasks/${createdId}/attachments/${inline.id}/file`), "描述里的内联图片已改写为正式地址");
    assert.equal(ctx.description?.includes("blob:"), false);
    const file = await streamBridgeTaskAttachment(db, { id: ids.node }, createdId, inline.id, first.id);
    assert.equal(file.status, 200);
    assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG, "Bridge 读到的是暂存时上传的原文件");

    // 已消费令牌不可再次挂接
    const again = await createTaskIn(ids.project);
    await assert.rejects(
      db.$transaction((tx) => attachStagedTaskMedia(tx, u1() as never, again.id, { attachmentTokens: [att.token] })),
      (err: unknown) => err instanceof TaskAttachmentError && err.status === 404,
    );
  });

  it("他人无法盗用暂存令牌（404 同形）：整个创建回滚，0 任务 0 挂接 0 指令，令牌仍归上传人可用；任一令牌无效同样中止", async () => {
    const att = await stageTaskUpload(db, u1(), { name: "私有附件.pdf", bytes: PDF });
    const title = `盗用令牌-${suffix}`;
    const stolen = runTaskCreateWithOrcaTakeover(
      db,
      u2(),
      async (tx) => {
        const t = await pms.createTask(tx, u2() as never, ids.project, { title, assigneeId: VU1 });
        await attachStagedTaskMedia(tx, u2() as never, t.id, { attachmentTokens: [att.token] });
        return t;
      },
      { wakeFetch },
    );
    await assert.rejects(stolen, (err: unknown) => err instanceof TaskAttachmentError && (err.status === 403 || err.status === 404));
    assert.equal(await db.task.count({ where: { title } }), 0, "0 孤儿任务");
    assert.equal(await db.taskAttachment.count({ where: { storagePath: `task-files/${att.token.slice(4)}` } }), 0, "0 挂接");
    assert.equal(await db.orcaCommand.count({ where: { payloadJson: { contains: title } } }), 0, "0 派单");

    const bogus = `tsu_${"0".repeat(8)}-0000-4000-8000-${"0".repeat(12)}`;
    const mixedTitle = `混合令牌-${suffix}`;
    await assert.rejects(
      runTaskCreateWithOrcaTakeover(db, u1(), async (tx) => {
        const t = await pms.createTask(tx, u1() as never, ids.project, { title: mixedTitle, assigneeId: VU1 });
        await attachStagedTaskMedia(tx, u1() as never, t.id, { attachmentTokens: [att.token, bogus] });
        return t;
      }, { wakeFetch }),
      (err: unknown) => err instanceof TaskAttachmentError && err.status === 404,
    );
    assert.equal(await db.task.count({ where: { title: mixedTitle } }), 0);
    assert.equal(await db.taskAttachment.count({ where: { storagePath: `task-files/${att.token.slice(4)}` } }), 0);

    const own = await createTaskIn(ids.project);
    const consumed = await db.$transaction((tx) => attachStagedTaskMedia(tx, u1() as never, own.id, { attachmentTokens: [att.token] }));
    assert.equal(consumed.consumed.length, 1, "上传人本人仍可使用");
    await finalizeStagedTaskMedia(consumed.consumed);

    const expired = await stageTaskUpload(db, u1(), { name: "过期.pdf", bytes: PDF }, { now: new Date(Date.now() - 2 * 3600_000) });
    const target = await createTaskIn(ids.project);
    await assert.rejects(
      db.$transaction((tx) => attachStagedTaskMedia(tx, u1() as never, target.id, { attachmentTokens: [expired.token] })),
      (err: unknown) => err instanceof TaskAttachmentError && err.status === 410,
    );
    await assert.rejects(stageTaskUpload(db, u1(), { name: "伪装.png", bytes: PDF }, { scope: "INLINE" }), (err: unknown) => err instanceof TaskAttachmentError);
  });

  it("接线：两个创建 Server Action 在创建回调内挂接暂存媒体；三个弹窗先暂存、任一失败即中止再创建", () => {
    const pmsActions = fs.readFileSync("src/app/(app)/pms/actions.ts", "utf8");
    const imActions = fs.readFileSync("src/app/(app)/messages/task-actions.ts", "utf8");
    assert.match(pmsActions, /pmsService\.createTask\(tx, user, projectId, input\);\s+consumed\.push\(\.\.\.\(await attachStagedTaskMedia\(tx, user, created\.id, opts\.media\)\)\.consumed\)/);
    assert.match(imActions, /createTaskFromMessageCore\(tx, user, v\);\s+consumed\.push\(\.\.\.\(await attachStagedTaskMedia\(tx, user, created\.taskId, stagedMedia\)\)\.consumed\)/);
    for (const file of ["src/components/pms/task-dialog.tsx", "src/components/pms/task-center.tsx", "src/components/im/quick-task-dialog.tsx"]) {
      const src = fs.readFileSync(file, "utf8");
      assert.match(src, /const staged = await stageTaskDraftMedia\(/, `${file} 提交前先暂存`);
      assert.match(src, /if \(!staged\.ok\) return \{ ok: false as const, error: staged\.error \};/, `${file} 暂存失败即中止`);
      assert.equal(/commitTaskDraftMedia/.test(src), false, `${file} 不再在创建后补传附件`);
    }
  });
});
