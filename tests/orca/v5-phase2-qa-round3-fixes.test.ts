// Orca v5 Phase 2 · R3 QA 修复回归：设置页目录 DTO 净化、Bridge 纯空白复读、已删除 Bot 通用审计脱敏、
// BOT_LED 实际交接目标名称、暂存媒体逐件上传、暂存令牌同形 404 / 本人过期 410、规划入队文案与按 scope 统一限额。
import "./setup-db";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import type { OrcaActor } from "@/lib/orca/guard";
import * as pms from "@/lib/pms/service";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { ensureOrcaBotVirtualUser } from "@/lib/orca/virtual-user";
import { encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { runTaskCreateWithOrcaTakeover, runTaskWriteWithOrcaTakeover } from "@/lib/orca/task-takeover";
import { describeTakeoverOutcome } from "@/lib/orca/task-takeover-shared";
import { hashInboundToken } from "@/lib/im/webhook-crypto";
import { getOrCreateDirect } from "@/lib/im/service";
import { getEnabledAppKeys } from "@/lib/apps-store";
import { TaskAttachmentError } from "@/lib/pms/task-attachments";
import { attachStagedTaskMedia, stageTaskUpload } from "@/lib/pms/task-staged-media";
import { MAX_STAGED_TASK_ATTACHMENTS, MAX_STAGED_TASK_INLINE_IMAGES, STAGED_TASK_UPLOAD_LIMITS } from "@/lib/pms/task-staged-media-shared";
import { stageTaskDraftMedia } from "@/lib/pms/task-staged-upload-client";
import { UPLOAD_MAX_BYTES } from "@/lib/docs/upload-formats";
import { customModelSchema, deleteSnapshotById, listCustomModels, loadOrcaCatalogSettings, upsertCustomModel } from "@/lib/im/orca-catalog-sync";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { botRenameAuditDetail, HIDDEN_ORCA_BOT_NAME, ORCA_BOT_RENAME_AUDIT, redactAuditDetailsForViewer } from "@/lib/orca/bot-identity";
import { executeBotSetModel, readBotModelEffort } from "../../scripts/orca/oa-orca-bridge.mjs";
import { syncActorRole } from "./actor-role";

const suffix = Math.random().toString(36).slice(2, 8);
const ids: Record<string, string> = {};
const wakeFetch = (async () => new Response(null)) as typeof fetch;

const PERMS = ["pms:view", "orca:view", "orca:dispatch"];
const ADMIN_PERMS = ["admin", "orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage", "settings:audit"];
function actorOf(key: string, permissions: readonly string[] = PERMS): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const u1 = () => actorOf("U1");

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
      name: "QA R3 Node",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true, models: [{ id: "gpt-6.2-sol", label: "GPT Sol", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }] }],
      capabilities: { botSetModel: { supported: true, options: ["bot", "agent", "model", "effort"] } },
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: true },
    peers: [],
    setups: [{
      orcaRepoId: `repo-r3-${suffix}`,
      orcaProjectId: `github:acme/r3-${suffix}`,
      displayName: "r3-alpha",
      kind: "git",
      localPath: "/private/r3-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r3-alpha.git" }],
      currentBranch: "main",
      defaultBranch: "main",
      headSha: "3333333333333333333333333333333333333333",
      branches: [{ name: "main", head: "3333333333333333333333333333333333333333", upstream: null, ahead: 0, behind: 0 }],
      unpushedBranches: [],
      rootCommits: [],
      recentCommits: [],
      dirtyCount: 0,
    }],
    worktrees: [],
    bots: [
      { orcaBotId: "bot-r3-lead", name: "R3LeadBot", agent: "codex", specialty: "主责编排", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
      { orcaBotId: "bot-r3-dev", name: "R3DevBot", agent: "codex", specialty: "研发", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
    ],
    automations: [],
    runs: [],
    workers: [],
    sessions: [],
    usage: [],
    ports: [],
  } as never;
}

let LEAD: string, DEV: string, VU_DEV: string;
const NODE_TOKEN = `obt_r3_${suffix}_token`;
let rtServer: Server;
let attachmentDir = "";

async function createProject(tag: string, memberKeys: string[] = ["U1", "U2", "U5"]) {
  return db.project.create({
    data: {
      code: `RT${tag}${suffix}`.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20),
      name: `R3 项目 ${tag}`,
      ownerId: ids.U1,
      status: "ACTIVE",
      members: { create: memberKeys.map((key) => ({ userId: ids[key], role: key === "U1" ? "owner" : "member" })) },
    },
  });
}

const createTaskW = (actor: OrcaActor, projectId: string, input: pms.TaskInput, dispatch?: Record<string, unknown>) =>
  runTaskCreateWithOrcaTakeover(db, actor, (tx) => pms.createTask(tx, actor as never, projectId, input), { wakeFetch, ...(dispatch ? { dispatch } : {}) });

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
const STAGED_GONE_TEXT = "暂存附件不存在或已失效，请重新上传";
const STAGED_EXPIRED_TEXT = "暂存附件已过期，请重新上传";

// Server Action / Route 真实接线：只替换会话（@/lib/auth/dal，固定为 U1）与 next/cache 的 revalidatePath（测试进程没有 Next 请求上下文）
function installRequestStubs() {
  const dalFile = require.resolve("@/lib/auth/dal");
  const cacheFile = require.resolve("next/cache");
  if ((require.cache[dalFile]?.exports as { __r3Stub?: boolean } | undefined)?.__r3Stub) return;
  require.cache[dalFile] = {
    id: dalFile,
    filename: dalFile,
    loaded: true,
    exports: {
      __r3Stub: true,
      getCurrentUser: async () => ({
        id: ids.U1, name: "U1", email: `r3-U1-${suffix}@example.invalid`, avatarColor: "#334155", title: null,
        roleKey: "member", roleName: "r", roles: [], departmentId: null, departmentName: null,
        permissions: [...PERMS], dataScopes: { ...ALL_DATA_SCOPES }, superAdmin: false, railPins: [], railOrder: [],
      }),
      getEnabledApps: async () => getEnabledAppKeys(db),
      isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
      can: (u: { permissions: string[] }, perm: string) => u.permissions.includes("admin") || u.permissions.includes(perm),
    },
  } as unknown as NodeJS.Module;
  require.cache[cacheFile] = { id: cacheFile, filename: cacheFile, loaded: true, exports: { revalidatePath: () => {} } } as unknown as NodeJS.Module;
}
async function loadActions() {
  installRequestStubs();
  const [pmsActions, imActions] = await Promise.all([import("@/app/(app)/pms/actions"), import("@/app/(app)/messages/task-actions")]);
  return { pmsCreate: pmsActions.createTask, imCreate: imActions.createTaskFromMessage };
}

before(async () => {
  attachmentDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-orca-r3-"));
  process.env.ATTACHMENT_DIR = attachmentDir;
  rtServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200).end("{}"));
  });
  await new Promise<void>((resolve) => rtServer.listen(0, "127.0.0.1", resolve));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rtServer.address() as AddressInfo).port}`;
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  const perms: Record<string, readonly string[]> = { U1: PERMS, U2: PERMS, U4: ADMIN_PERMS, U5: PERMS };
  for (const key of Object.keys(perms)) {
    const role = await db.role.create({ data: { key: `r3-${key}-${suffix}`, name: key, permissions: "[]", permVersion: 2 } });
    const row = await db.user.create({ data: { email: `r3-${key}-${suffix}@example.invalid`, name: key, passwordHash: "x", roleId: role.id } });
    ids[key] = row.id;
    await syncActorRole(db, actorOf(key, perms[key]));
  }

  const node = await db.orcaBridgeNode.create({
    data: {
      name: "R3Node",
      tokenHash: hashInboundToken(NODE_TOKEN),
      tokenPrefix: NODE_TOKEN.slice(0, 12),
      platform: "darwin",
      bridgeVersion: "3.6.0",
      enabled: true,
      lastSyncedAt: new Date(),
      createdById: ids.U1,
      wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/r3-wake"),
    },
  });
  ids.node = node.id;
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r3-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: `repo-r3-${suffix}` } });
  ids.setup = setup.id;
  ids.logical = setup.projectId!;
  ids.repo = setup.legacyRepoId!;
  LEAD = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r3-lead" } })).id;
  DEV = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r3-dev" } })).id;
  await db.orcaBot.update({ where: { id: LEAD }, data: { roleTag: "coordinator", ownerUserId: ids.U1 } });
  await db.orcaBot.update({ where: { id: DEV }, data: { roleTag: "general", ownerUserId: ids.U1 } });

  const project = await createProject("main");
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
      leadBotId: LEAD,
      createdById: ids.U1,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: LEAD, isPrimary: true, createdById: ids.U1 } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: DEV, isPrimary: false, createdById: ids.U1 } });
  await ensureOrcaBotVirtualUser(db, { id: LEAD, name: "R3LeadBot", roleTag: "coordinator" });
  VU_DEV = (await ensureOrcaBotVirtualUser(db, { id: DEV, name: "R3DevBot", roleTag: "general" })).userId;
});

after(async () => {
  await new Promise<void>((resolve) => rtServer.close(() => resolve()));
  if (attachmentDir) fs.rmSync(attachmentDir, { recursive: true, force: true });
});

describe("R3-2 Bridge 复读：纯空白 model / effort 不是显式空值", () => {
  const wanted = { agent: "codex", model: null, effort: null };

  async function runSwitch(afterSwitch: Record<string, unknown>, botJson?: Record<string, unknown>) {
    const botsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oa-orca-r3-bots-"));
    try {
      if (botJson) {
        fs.mkdirSync(path.join(botsRoot, "r3-bot"), { recursive: true });
        fs.writeFileSync(path.join(botsRoot, "r3-bot", "bot.json"), JSON.stringify({ id: "bot-1", ...botJson }));
      }
      let switched = false;
      const runOrca = async (args: string[]) => {
        if (args[0] === "agent-context") return { ok: true, result: { commands: [{ path: ["bot", "set"], flags: ["bot", "agent", "model", "effort", "json"] }] } };
        if (args[0] === "agent" && args[1] === "installed") return { ok: true, result: { agents: [{ id: "codex" }] } };
        if (args[0] === "bot" && args[1] === "set") {
          switched = true;
          return { ok: true, result: {} };
        }
        if (args[0] === "bot" && args[1] === "list") return { ok: true, result: { bots: [{ id: "bot-1", name: "r3-bot", ...(switched ? afterSwitch : { agent: "claude" }) }] } };
        return { ok: false, error: `unexpected ${args.join(" ")}` };
      };
      const cmd = { id: `cmd-r3-${Math.random().toString(36).slice(2)}`, commandType: "bot.set_model", hostKind: "local", payload: { orcaBotId: "bot-1", ...wanted } };
      return (await executeBotSetModel(cmd as never, { runOrca, reportProgress: async () => {}, botsRoot } as never)) as Record<string, unknown>;
    } finally {
      fs.rmSync(botsRoot, { recursive: true, force: true });
    }
  }

  it("bot list 复读到纯空白字符串（空格 / 制表符 / 换行）一律 unverified，绝不当成显式 null 上报 applied", async () => {
    for (const blank of [" ", "   ", "\t", "\n", " \t "]) {
      for (const afterSwitch of [{ agent: "codex", model: null, effort: blank }, { agent: "codex", model: blank, effort: null }]) {
        const res = await runSwitch(afterSwitch);
        assert.equal(res.status, "unverified", `复读 ${JSON.stringify(afterSwitch)} 必须 unverified`);
        assert.equal(res.verified, false);
        assert.equal(res.observed, null);
        assert.equal(res.applied, null);
      }
    }
  });

  it("bot list 缺键时 bot.json 里的纯空白同样不可读：readBotModelEffort 省略该键，切换回执 unverified", async () => {
    const botsRoot = fs.mkdtempSync(path.join(os.tmpdir(), "oa-orca-r3-home-"));
    try {
      fs.mkdirSync(path.join(botsRoot, "r3-bot"), { recursive: true });
      fs.writeFileSync(path.join(botsRoot, "r3-bot", "bot.json"), JSON.stringify({ model: "   ", effort: "\t", other: "x" }));
      assert.deepEqual(readBotModelEffort(botsRoot, ["r3-bot"]), {}, "纯空白值 = 不可读，键被省略");
      fs.writeFileSync(path.join(botsRoot, "r3-bot", "bot.json"), JSON.stringify({ model: null, effort: "" }));
      assert.deepEqual(readBotModelEffort(botsRoot, ["r3-bot"]), { model: null, effort: "" }, "显式 null / 长度为 0 的空串照常返回");
    } finally {
      fs.rmSync(botsRoot, { recursive: true, force: true });
    }
    assert.equal((await runSwitch({ agent: "codex" }, { model: null, effort: "  " })).status, "unverified");
    assert.equal((await runSwitch({ agent: "codex" }, { model: " ", effort: null })).status, "unverified");
  });

  it("只有显式 null 与原始长度为 0 的空串才算确认为空：applied 且 observed 为 null", async () => {
    const explicit = await runSwitch({ agent: "codex", model: null, effort: "" });
    assert.equal(explicit.status, "applied");
    assert.deepEqual(explicit.observed, { agent: "codex", model: null, effort: null });
    const fromBotJson = await runSwitch({ agent: "codex" }, { model: "", effort: null });
    assert.equal(fromBotJson.status, "applied");
    assert.deepEqual(fromBotJson.applied, { agent: "codex", model: null, effort: null });
  });
});

describe("R3-4 BOT_LED 新建提示按写锁复查后的实际交接目标命名", () => {
  it("表单选 Bot A、仓库策略主责为 Bot B：outcome 带回 B 的名称，提示文案绝不误称 A", async () => {
    const created = await createTaskW(u1(), ids.project, { title: `R3 主责交接-${suffix}`, assigneeId: VU_DEV }, { workMode: "BOT_LED" });
    const [o] = created.takeover;
    assert.equal(o?.status, "dispatched");
    assert.equal(o.mode, "BOT_LED");
    assert.equal(o.botId, DEV, "转移本身仍记录表单所选的 Bot A");
    assert.equal(o.targetBotName, "R3LeadBot", "服务端带回实际交接目标 Bot B 的名称");
    const run = await db.taskOrcaRun.findUniqueOrThrow({ where: { taskId: created.value.id } });
    assert.equal(run.assignedBotId, LEAD, "fixture：实际交接目标是主责 Bot B");
    assert.equal(await db.orcaCommand.count({ where: { taskId: created.value.id, commandType: "task.bot_led_handoff", status: "QUEUED" } }), 1);
    for (const opts of [{ botName: "R3DevBot", context: "create" as const }, { context: "create" as const }]) {
      const message = describeTakeoverOutcome(created.takeover, opts).message;
      assert.equal(message, "任务已创建，已交由 Orca · R3LeadBot 主责接手");
      assert.equal(message.includes("R3DevBot"), false, "客户端所选 Bot 名不得出现在交接提示里");
    }
  });

  it("WORKER_DIRECT 创建 / 编辑指派：交接目标就是所选 Bot，服务端名称优先于调用方传入的名称", async () => {
    const created = await createTaskW(u1(), ids.project, { title: `R3 直派-${suffix}`, assigneeId: VU_DEV });
    assert.equal(created.takeover[0]?.status, "dispatched");
    assert.equal(created.takeover[0].targetBotName, "R3DevBot");
    assert.equal(describeTakeoverOutcome(created.takeover, { botName: "别的名字", context: "create" }).message, "任务已创建，Orca · R3DevBot 已接手，已排入规划队列，等待 Bridge 认领");

    const task = await db.task.create({ data: { projectId: ids.project, no: 9000 + Math.floor(Math.random() * 999), title: `R3 编辑指派-${suffix}`, reporterId: ids.U1, status: "TODO" } });
    const updated = await runTaskWriteWithOrcaTakeover(db, u1(), () => db.$transaction((tx) => pms.updateTask(tx, u1() as never, task.id, { assigneeId: VU_DEV })), { wakeFetch });
    assert.equal(updated.orcaTakeover[0]?.targetBotName, "R3DevBot", "更新路径同样带回写锁复查后的交接目标");
    assert.equal(describeTakeoverOutcome(updated.orcaTakeover, { context: "update" }).message, "任务已更新，Orca · R3DevBot 已接手，已排入规划队列，等待 Bridge 认领");
  });

  it("服务端名称为 null（对操作人不可见）时显示中性占位，绝不回退调用方名称；旧 outcome 未带该字段时才用调用方名称", () => {
    const hidden = describeTakeoverOutcome([{ status: "dispatched", mode: "BOT_LED", queued: true, targetBotName: null }], { botName: "R3DevBot", context: "create" });
    assert.equal(hidden.message, "任务已创建，已交由 Orca Bot 主责接手");
    const legacy = describeTakeoverOutcome([{ status: "dispatched", mode: "BOT_LED", queued: true }], { botName: "小研", context: "create" });
    assert.equal(legacy.message, "任务已创建，已交由 Orca · 小研 主责接手");
  });

  it("三处新建弹窗不再用表单所选 Bot 名拼交接提示，统一取服务端返回的实际交接目标", () => {
    for (const file of ["src/components/pms/task-dialog.tsx", "src/components/pms/task-center.tsx", "src/components/im/quick-task-dialog.tsx"]) {
      const src = fs.readFileSync(file, "utf8");
      assert.match(src, /describeTakeoverOutcome\(d\.takeover \?\? \[\], \{ context: "create" \}\)/, `${file} 交接提示只认服务端 outcome`);
      assert.equal(/describeTakeoverOutcome\([^)]*snapOrcaBot/.test(src), false, `${file} 不得把表单所选 Bot 名传给提示`);
    }
  });
});

describe("R3-7a 在线 PLAN_FIRST 入队文案准确：已排入规划队列、等待 Bridge 认领", () => {
  it("在线入队不再声称已开始规划；离线排队、直接开发与主责交接文案不变", () => {
    const d = (o: Record<string, unknown>, context: "create" | "update", botName: string | null = "小研") =>
      describeTakeoverOutcome([{ status: "dispatched", queued: true, ...o }], { botName, context }).message;
    assert.equal(d({ mode: "PLAN_FIRST" }, "create"), "任务已创建，Orca · 小研 已接手，已排入规划队列，等待 Bridge 认领");
    assert.equal(d({ mode: "PLAN_FIRST" }, "update", null), "任务已更新，Orca Bot 已接手，已排入规划队列，等待 Bridge 认领");
    assert.equal(d({}, "create"), "任务已创建，Orca · 小研 已接手，已排入规划队列，等待 Bridge 认领", "缺省模式按 PLAN_FIRST");
    for (const ctx of ["create", "update"] as const) assert.equal(d({ mode: "PLAN_FIRST" }, ctx).includes("开始规划"), false);
    assert.equal(d({ mode: "PLAN_FIRST", hostOffline: true }, "create"), "任务已创建，Orca Bot 已排队，主机上线后开始规划");
    assert.equal(d({ mode: "DIRECT_DEVELOP" }, "create"), "任务已创建，Orca · 小研 已接手，已排队进入直接开发实施");
    assert.equal(d({ mode: "BOT_LED" }, "create"), "任务已创建，已交由 Orca · 小研 主责接手");
  });
});

describe("R3-6 两条创建入口统一校验全部暂存令牌：无效一律同形 404，仅本人未消费过期令牌 410", () => {
  const placeholder = (n: number) => `blob:http://127.0.0.1:3000/00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const forged = () => `tsu_${crypto.randomUUID()}`;
  let conversationId = "";
  let seq = 0;

  type Media = { attachmentTokens?: unknown[]; inlineImages?: { token: unknown; placeholder: unknown }[] };
  async function viaBothEntries(media: Media, description = "R3 暂存令牌校验") {
    const { pmsCreate, imCreate } = await loadActions();
    const out: { entry: string; title: string; res: Awaited<ReturnType<typeof pmsCreate>> | Awaited<ReturnType<typeof imCreate>> }[] = [];
    const pmsTitle = `R3 令牌-pms-${suffix}-${++seq}`;
    out.push({ entry: "pms/actions.createTask", title: pmsTitle, res: await pmsCreate(ids.project, { title: pmsTitle, description, assigneeId: VU_DEV }, { media: media as never }) });
    const imTitle = `R3 令牌-im-${suffix}-${++seq}`;
    out.push({
      entry: "messages/task-actions.createTaskFromMessage",
      title: imTitle,
      res: await imCreate({ conversationId, title: imTitle, description, projectId: ids.project, assigneeId: VU_DEV, sendCard: false, stagedMedia: media as never }),
    });
    return out;
  }
  async function assertNothingCreated(title: string, label: string) {
    assert.equal(await db.task.count({ where: { title } }), 0, `${label}：0 任务`);
    assert.equal(await db.orcaCommand.count({ where: { payloadJson: { contains: title } } }), 0, `${label}：0 派单`);
  }
  const stagedAgo = (key: string, ms: number, opts: { scope?: "INLINE" } = {}) =>
    stageTaskUpload(db, actorOf(key), opts.scope === "INLINE" ? { name: "旧图.png", bytes: PNG, width: 1, height: 1 } : { name: "旧附件.pdf", bytes: PDF }, { ...opts, now: new Date(Date.now() - ms) });

  before(async () => {
    conversationId = (await getOrCreateDirect(db, ids.U1, ids.U2)).id;
  });

  it("畸形 / 伪造 / 未被引用的无效内联 / 他人 / 他人且过期 / 已消费（含残留元数据且已过期）令牌：两条入口完全同形 404，0 任务 0 派单", async () => {
    const own = await stageTaskUpload(db, u1(), { name: "本人附件.pdf", bytes: PDF });
    const foreign = await stageTaskUpload(db, actorOf("U2"), { name: "他人附件.pdf", bytes: PDF });
    const foreignExpired = await stagedAgo("U2", 2 * 3600_000);
    // 已消费且残留元数据：在可消费时段内挂接到别的任务、提交后未清理元数据，之后又过了可消费时长
    const consumedExpired = await stagedAgo("U1", 2 * 3600_000);
    const consumedFresh = await stageTaskUpload(db, u1(), { name: "已消费.pdf", bytes: PDF });
    const holder = await db.task.create({ data: { projectId: ids.project, no: 8000 + Math.floor(Math.random() * 999), title: `R3 令牌占用-${suffix}`, reporterId: ids.U1, status: "TODO" } });
    await db.$transaction((tx) => attachStagedTaskMedia(tx, u1() as never, holder.id, { attachmentTokens: [consumedExpired.token, consumedFresh.token] }, { now: new Date(Date.now() - 2 * 3600_000 + 60_000) }));
    for (const t of [consumedExpired, consumedFresh]) assert.ok(fs.existsSync(path.join(attachmentDir, "task-staging", `${t.token.slice(4)}.json`)), "fixture：已消费令牌残留元数据");

    const cases: [string, Media][] = [
      ["畸形字符串", { attachmentTokens: ["garbage"] }],
      ["前缀正确但不是 uuid", { attachmentTokens: ["tsu_not-a-uuid"] }],
      ["空串", { attachmentTokens: [""] }],
      ["大写前缀", { attachmentTokens: [own.token.toUpperCase()] }],
      ["非字符串", { attachmentTokens: [12345] }],
      ["畸形内联令牌", { inlineImages: [{ token: "../../etc/passwd", placeholder: placeholder(1) }] }],
      ["伪造令牌", { attachmentTokens: [forged()] }],
      ["未被描述引用的伪造内联令牌", { inlineImages: [{ token: forged(), placeholder: placeholder(2) }] }],
      ["他人令牌", { attachmentTokens: [foreign.token] }],
      ["他人且已过期的令牌", { attachmentTokens: [foreignExpired.token] }],
      ["未被引用的他人内联令牌", { inlineImages: [{ token: foreign.token, placeholder: placeholder(3) }] }],
      ["已消费（残留元数据）", { attachmentTokens: [consumedFresh.token] }],
      ["已消费、残留元数据且已过期", { attachmentTokens: [consumedExpired.token] }],
      ["有效令牌混入伪造令牌", { attachmentTokens: [own.token, forged()] }],
      ["本人过期令牌混入他人令牌（404 优先于 410）", { attachmentTokens: [(await stagedAgo("U1", 2 * 3600_000)).token, foreign.token] }],
    ];
    const shapes = new Set<string>();
    for (const [label, media] of cases) {
      for (const { entry, title, res } of await viaBothEntries(media)) {
        assert.deepEqual(res, { ok: false, error: STAGED_GONE_TEXT }, `${label} · ${entry}：同形 404`);
        shapes.add(JSON.stringify(res));
        await assertNothingCreated(title, `${label} · ${entry}`);
      }
    }
    assert.equal(shapes.size, 1, "全部无效令牌对两条入口的回应完全同形");
    // 服务层：同一个 TaskAttachmentError(404)
    for (const [label, media] of cases) {
      await assert.rejects(
        db.$transaction((tx) => attachStagedTaskMedia(tx, u1() as never, holder.id, media as never)),
        (err: unknown) => err instanceof TaskAttachmentError && err.status === 404 && err.message === STAGED_GONE_TEXT,
        label,
      );
    }
    assert.equal(await db.taskAttachment.count({ where: { storagePath: `task-files/${own.token.slice(4)}` } }), 0, "混入的有效令牌未被消费");
    assert.equal(await db.taskAttachment.count({ where: { storagePath: `task-files/${foreign.token.slice(4)}` } }), 0, "他人令牌未被消费");
  });

  it("仅本人、未消费、文件完好但已过期的令牌返回 410（两条入口一致），同样 0 任务 0 派单", async () => {
    const expired = await stagedAgo("U1", 2 * 3600_000);
    const expiredInline = await stagedAgo("U1", 2 * 3600_000, { scope: "INLINE" });
    for (const media of [{ attachmentTokens: [expired.token] }, { inlineImages: [{ token: expiredInline.token, placeholder: placeholder(9) }] }] as Media[]) {
      for (const { entry, title, res } of await viaBothEntries(media)) {
        assert.deepEqual(res, { ok: false, error: STAGED_EXPIRED_TEXT }, `${entry}：本人过期令牌 410`);
        await assertNothingCreated(title, entry);
      }
    }
    await assert.rejects(
      db.$transaction(async (tx) => attachStagedTaskMedia(tx, u1() as never, (await tx.task.findFirstOrThrow({ where: { projectId: ids.project } })).id, { attachmentTokens: [expired.token] })),
      (err: unknown) => err instanceof TaskAttachmentError && err.status === 410,
    );
  });

  it("有效令牌两条入口都在创建事务内挂接；描述里已删掉的有效内联图片照常通过校验但不落库", async () => {
    for (const entry of ["pms", "im"] as const) {
      const att = await stageTaskUpload(db, u1(), { name: `需求-${entry}.pdf`, bytes: PDF });
      const kept = await stageTaskUpload(db, u1(), { name: `截图-${entry}.png`, bytes: PNG, width: 1, height: 1 }, { scope: "INLINE" });
      const dropped = await stageTaskUpload(db, u1(), { name: `删掉-${entry}.png`, bytes: PNG, width: 1, height: 1 }, { scope: "INLINE" });
      const description = `见截图 ![截图](${placeholder(entry === "pms" ? 21 : 22)})`;
      const media = { attachmentTokens: [att.token], inlineImages: [{ token: kept.token, placeholder: placeholder(entry === "pms" ? 21 : 22) }, { token: dropped.token, placeholder: placeholder(99) }] };
      const { pmsCreate, imCreate } = await loadActions();
      const title = `R3 有效令牌-${entry}-${suffix}`;
      const res = entry === "pms"
        ? await pmsCreate(ids.project, { title, description, assigneeId: VU_DEV }, { media })
        : await imCreate({ conversationId, title, description, projectId: ids.project, assigneeId: VU_DEV, sendCard: false, stagedMedia: media });
      assert.equal(res.ok, true, `${entry}：${res.ok ? "" : res.error}`);
      const task = await db.task.findFirstOrThrow({ where: { title } });
      const rows = await db.taskAttachment.findMany({ where: { taskId: task.id }, orderBy: { sortOrder: "asc" } });
      assert.deepEqual(rows.map((r) => [r.scope, r.fileName]), [["ATTACHMENT", `需求-${entry}.pdf`], ["INLINE", `截图-${entry}.png`]], `${entry}：只挂接附件与描述里仍引用的内联图片`);
      assert.equal(task.description?.includes("blob:"), false, `${entry}：内联占位已改写`);
      assert.equal(await db.orcaCommand.count({ where: { taskId: task.id, commandType: "task.plan_requested" } }), 1, `${entry}：附件落库后同事务派单`);
    }
  });
});

describe("R3-7b 暂存限额按 scope 统一：普通附件 20、内联图片 50（上传端与创建端同一组常量）", () => {
  it("共享常量", () => {
    assert.deepEqual(STAGED_TASK_UPLOAD_LIMITS, { ATTACHMENT: 20, INLINE: 50 });
    assert.equal(MAX_STAGED_TASK_ATTACHMENTS, 20);
    assert.equal(MAX_STAGED_TASK_INLINE_IMAGES, 50);
  });

  it("上传端：附件单次超过 20 个被拒，内联图片 21 张可上传、超过 50 张被拒", async () => {
    installRequestStubs();
    const { POST } = await import("@/app/api/pms/tasks/staged-uploads/route");
    const { NextRequest } = await import("next/server");
    const post = async (scope: "ATTACHMENT" | "INLINE", count: number) => {
      const fd = new FormData();
      fd.set("scope", scope);
      for (let i = 0; i < count; i++) fd.append("files", new File([scope === "INLINE" ? PNG : PDF], scope === "INLINE" ? `r3-${i}.png` : `r3-${i}.pdf`));
      return POST(new NextRequest("http://oa.test/api/pms/tasks/staged-uploads", { method: "POST", body: fd }));
    };
    const tooManyAttachments = await post("ATTACHMENT", 21);
    assert.equal(tooManyAttachments.status, 400);
    assert.match(((await tooManyAttachments.json()) as { error: string }).error, /20 个附件/);
    const inline21 = await post("INLINE", 21);
    assert.equal(inline21.status, 201);
    assert.equal(((await inline21.json()) as { uploads: unknown[] }).uploads.length, 21);
    const inline51 = await post("INLINE", 51);
    assert.equal(inline51.status, 400);
    assert.match(((await inline51.json()) as { error: string }).error, /50 张内联图片/);
    assert.equal((await post("ATTACHMENT", 20)).status, 201);
  });

  it("创建端：同一组限额，超出即 400 回滚", async () => {
    const task = await db.task.findFirstOrThrow({ where: { projectId: ids.project } });
    const tokens = (n: number) => Array.from({ length: n }, () => `tsu_${crypto.randomUUID()}`);
    await assert.rejects(
      db.$transaction((tx) => attachStagedTaskMedia(tx, u1() as never, task.id, { attachmentTokens: tokens(21) })),
      (err: unknown) => err instanceof TaskAttachmentError && err.status === 400 && /20 个附件/.test(err.message),
    );
    await assert.rejects(
      db.$transaction((tx) => attachStagedTaskMedia(tx, u1() as never, task.id, { inlineImages: tokens(51).map((token, i) => ({ token, placeholder: `blob:http://x/${i}` })) })),
      (err: unknown) => err instanceof TaskAttachmentError && err.status === 400 && /50 张内联图片/.test(err.message),
    );
  });
});

describe("R3-5 暂存媒体逐件上传：两份 32 MiB 不合批，单个请求体（含 multipart 封装）始终低于 proxy 上限", () => {
  const MiB = 1024 * 1024;
  /** next.config.ts 里 Next proxy 的请求体缓冲上限（proxyClientMaxBodySize），超过即被截断拒收 */
  const proxyLimit = (() => {
    const m = /proxyClientMaxBodySize:\s*"(\d+)mb"/.exec(fs.readFileSync("next.config.ts", "utf8"));
    assert.ok(m, "next.config.ts 声明了 proxyClientMaxBodySize");
    return Number(m[1]) * MiB;
  })();
  const bigPdf = (name: string, size: number) => {
    const bytes = Buffer.alloc(size, 0x20);
    bytes.write("%PDF-1.4\n", 0);
    return new File([bytes], name, { type: "application/pdf" });
  };
  const bigPng = (name: string, size: number) => {
    const bytes = Buffer.alloc(size);
    PNG.copy(bytes, 0);
    return new File([bytes], name, { type: "image/png" });
  };
  const blob = (n: number) => `blob:http://127.0.0.1:3000/11111111-2222-4333-8444-${String(n).padStart(12, "0")}`;

  /** 浏览器 fetch → 真实暂存路由：逐个记录请求方法、请求体字节数与文件数，并按 proxy 上限截断拒收 */
  async function routeFetch(opts: { failPostAt?: number } = {}) {
    installRequestStubs();
    const route = await import("@/app/api/pms/tasks/staged-uploads/route");
    const { NextRequest } = await import("next/server");
    const seen: { method: string; bytes: number; files: number; tokens: string[] }[] = [];
    let posts = 0;
    const fetchImpl = async (input: string, init: RequestInit) => {
      const req = new Request(new URL(input, "http://oa.test"), init);
      const body = new Uint8Array(await req.arrayBuffer());
      const files = init.body instanceof FormData ? init.body.getAll("files").length : 0;
      const entry = { method: req.method, bytes: body.byteLength, files, tokens: [] as string[] };
      seen.push(entry);
      if (body.byteLength >= proxyLimit) return Response.json({ error: "proxy 截断：请求体超过上限" }, { status: 413 });
      if (req.method === "POST" && ++posts === opts.failPostAt) return Response.json({ error: "模拟单件上传失败" }, { status: 500 });
      const res = await (req.method === "DELETE" ? route.DELETE : route.POST)(new NextRequest(req.url, { method: req.method, headers: req.headers, body }));
      if (req.method === "POST") entry.tokens = (((await res.clone().json()) as { uploads?: { token: string }[] }).uploads ?? []).map((u) => u.token);
      return res;
    };
    return { fetchImpl, seen };
  }
  const stagedFileExists = (token: string) => ({
    meta: fs.existsSync(path.join(attachmentDir, "task-staging", `${token.slice(4)}.json`)),
    file: fs.existsSync(path.join(attachmentDir, "task-files", token.slice(4))),
  });

  it("两份 32 MiB 附件 + 两张 32 MiB 内联图片逐件暂存成功（每个请求一个文件、低于上限），令牌一次性送入原子创建", async () => {
    assert.ok(2 * 32 * MiB > proxyLimit, "fixture：两份 32 MiB 合批必超 proxy 上限");
    assert.ok(UPLOAD_MAX_BYTES + MiB < proxyLimit, "单件上限加 multipart 封装仍低于 proxy 上限");
    const description = `设计稿 ![a](${blob(1)}) 与 ![b](${blob(2)})`;
    const { fetchImpl, seen } = await routeFetch();
    const staged = await stageTaskDraftMedia(
      {
        description,
        draft: { files: [bigPdf("需求A.pdf", 32 * MiB), bigPdf("需求B.pdf", 32 * MiB)], docs: [], imFiles: [] },
        inlineImages: [{ blobUrl: blob(1), file: bigPng("设计A.png", 32 * MiB) }, { blobUrl: blob(2), file: bigPng("设计B.png", 32 * MiB) }, { blobUrl: blob(3), file: bigPng("已删掉.png", 1024) }],
      },
      { fetch: fetchImpl },
    );
    assert.equal(staged.ok, true, staged.ok ? "" : staged.error);
    assert.ok(staged.ok && staged.media);
    assert.deepEqual(seen.map((r) => [r.method, r.files]), [["POST", 1], ["POST", 1], ["POST", 1], ["POST", 1]], "逐件上传，描述里已删掉的内联图片不上传");
    for (const r of seen) assert.ok(r.bytes > 32 * MiB && r.bytes < proxyLimit, `单个请求体 ${r.bytes} B 低于 proxy 上限 ${proxyLimit} B`);
    assert.equal(staged.media.attachmentTokens?.length, 2);
    assert.equal(staged.media.inlineImages?.length, 2);

    const consumed: string[] = [];
    const title = `R3 大附件-${suffix}`;
    const res = await runTaskCreateWithOrcaTakeover(
      db,
      u1(),
      async (tx) => {
        const t = await pms.createTask(tx, u1() as never, ids.project, { title, description, assigneeId: VU_DEV });
        consumed.push(...(await attachStagedTaskMedia(tx, u1() as never, t.id, staged.media)).consumed);
        return t;
      },
      { wakeFetch },
    );
    assert.equal(res.takeover[0]?.status, "dispatched");
    const rows = await db.taskAttachment.findMany({ where: { taskId: res.value.id }, orderBy: { sortOrder: "asc" } });
    assert.deepEqual(rows.map((r) => [r.scope, r.fileName, r.size]), [
      ["ATTACHMENT", "需求A.pdf", 32 * MiB],
      ["ATTACHMENT", "需求B.pdf", 32 * MiB],
      ["INLINE", "设计A.png", 32 * MiB],
      ["INLINE", "设计B.png", 32 * MiB],
    ]);
    assert.equal(consumed.length, 4);
  });

  it("任一单件上传失败立即中止：不再上传后续文件，已暂存的令牌全部撤回（文件与元数据都删除），调用方拿到错误不创建任务", async () => {
    const { fetchImpl, seen } = await routeFetch({ failPostAt: 3 });
    const staged = await stageTaskDraftMedia(
      {
        description: `![a](${blob(11)})`,
        draft: { files: [bigPdf("一.pdf", 2 * MiB), bigPdf("二.pdf", 2 * MiB), bigPdf("三.pdf", 2 * MiB)], docs: [], imFiles: [] },
        inlineImages: [{ blobUrl: blob(11), file: bigPng("图.png", 1024) }],
      },
      { fetch: fetchImpl },
    );
    assert.equal(staged.ok, false);
    assert.match(staged.ok ? "" : staged.error, /^附件上传失败，任务未创建：模拟单件上传失败$/);
    assert.deepEqual(seen.map((r) => r.method), ["POST", "POST", "POST", "DELETE", "DELETE"], "第三个文件失败后不再上传，随后撤回附件与内联图片令牌");
    const stagedTokens = seen.flatMap((r) => r.tokens);
    assert.equal(stagedTokens.length, 2, "失败前已暂存一张内联图片与一个附件");
    for (const token of stagedTokens) assert.deepEqual(stagedFileExists(token), { meta: false, file: false }, "已暂存的令牌被撤回");
  });

  it("撤回只作用于本人未消费的令牌：他人令牌原样保留", async () => {
    const foreign = await stageTaskUpload(db, actorOf("U2"), { name: "他人.pdf", bytes: PDF });
    const { fetchImpl } = await routeFetch();
    const res = await fetchImpl("/api/pms/tasks/staged-uploads", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tokens: [foreign.token, "garbage", 42] }) });
    assert.equal(res.status, 200);
    assert.deepEqual(stagedFileExists(foreign.token), { meta: true, file: true });
  });

  it("接线：新建弹窗的暂存工具改为逐件上传实现，不再把多个文件塞进同一个 multipart 请求", () => {
    const src = fs.readFileSync("src/components/pms/task-draft-attachments.tsx", "utf8");
    assert.match(src, /export \{ stageTaskDraftMedia \} from "@\/lib\/pms\/task-staged-upload-client";/);
    assert.equal(/fd\.append\("files"/.test(src), false);
    const client = fs.readFileSync("src/lib/pms/task-staged-upload-client.ts", "utf8");
    assert.equal((client.match(/fd\.append\("files"/g) ?? []).length, 1, "每个请求只 append 一个文件");
  });
});

describe("R3-1 设置页 Orca 模型目录 DTO：存量敏感自定义模型 / 档位 / 来源主机零外露，计数按净化后重算，删除改用不透明快照 id", () => {
  const poison = {
    userAt: "gpt-5@alice",
    tokenLabel: "token abc",
    secretEffort: "r3secretmode",
    tokenEffort: "r3tokenmode",
    keywordHost: `token-host-${suffix}`,
    longHost: "abcd1234efgh5678ijkl9012mnop",
  };
  const safeHost = `r3-office-${suffix}`;
  const assertClean = (value: unknown, label: string) => {
    const json = JSON.stringify(value);
    for (const p of Object.values(poison)) assert.equal(json.includes(p), false, `${label} 不得出现「${p}」`);
  };
  const payload = JSON.stringify({ defaultAgent: "codex", agents: [{ id: "codex", name: "Codex", installed: true, models: [{ id: "gpt-6.2-sol", label: "GPT Sol" }, { id: "gpt-r3-two" }] }] });

  before(async () => {
    await db.orcaCustomModel.deleteMany({});
    await db.orcaCatalogSnapshot.deleteMany({});
    // 旧版本写入、绕过保存校验的存量自定义模型
    await db.orcaCustomModel.createMany({
      data: [
        { agent: "codex", modelId: poison.userAt, label: "legacy", efforts: "[]", createdById: ids.U1 },
        { agent: "codex", modelId: "gpt-r3-label", label: poison.tokenLabel, efforts: "[]", createdById: ids.U1 },
        { agent: "token-agent", modelId: "gpt-r3-agent", label: null, efforts: "[]", createdById: ids.U1 },
        { agent: "codex", modelId: "gpt-r3-efforts", label: "R3 Efforts", efforts: JSON.stringify(["low", poison.secretEffort, poison.tokenEffort, "high"]), defaultEffort: poison.secretEffort, createdById: ids.U1 },
        { agent: "codex", modelId: "gpt-r3-safe", label: "R3 Safe", efforts: JSON.stringify(["low", "high"]), defaultEffort: "high", createdById: ids.U1 },
      ],
    });
    const at = Date.now();
    for (const [i, host] of [poison.keywordHost, poison.longHost, safeHost].entries()) {
      await db.orcaCatalogSnapshot.create({ data: { sourceHost: host, sourceLabel: i === 2 ? "办公室电脑" : null, payload, agentCount: 9, modelCount: 99, syncedVia: "token", syncedAt: new Date(at - i * 60_000) } });
    }
  });

  it("普通 webhook:use 成员：DTO 里没有任何存量敏感自定义模型、档位或原始敏感主机名，计数就是净化后的条数", async () => {
    const view = await loadOrcaCatalogSettings(db, { isAdmin: false });
    assertClean(view, "成员 DTO");
    assert.deepEqual(view.customModels.map((m) => m.modelId), ["gpt-r3-efforts", "gpt-r3-safe"], "id / 标签 / 基座敏感的存量模型整条丢弃");
    const efforts = view.customModels.find((m) => m.modelId === "gpt-r3-efforts")!;
    assert.deepEqual(efforts.efforts, ["low", "high"], "敏感档位逐个丢弃");
    assert.equal(efforts.defaultEffort, null, "敏感默认档位清空");
    assert.deepEqual(view.hiddenCustomModelIds, [], "普通成员拿不到任何被隐藏条目的信息");
    const rows = await db.orcaCatalogSnapshot.findMany({ orderBy: { syncedAt: "desc" } });
    assert.deepEqual(view.snapshots.map((s) => s.id), rows.map((r) => r.id), "每行带不透明快照 id（删除标识）");
    assert.deepEqual(view.snapshots.map((s) => s.host), [null, null, safeHost], "敏感主机名只给脱敏展示值（隐藏），安全主机照常展示");
    assert.deepEqual(view.snapshots.map((s) => [s.agentCount, s.modelCount]), [[1, 2], [1, 2], [1, 2]], "计数按净化后的快照目录重算");
    assert.equal((await listCustomModels(db)).length, view.customModels.length, "目录合并读取同一份净化结果");
  });

  it("管理员：同样不回显敏感原文，额外拿到被隐藏存量模型的不透明 id 以便清理；按快照 id 删除，主机名不再作为删除参数", async () => {
    const view = await loadOrcaCatalogSettings(db, { isAdmin: true });
    assertClean(view, "管理员 DTO");
    const hiddenRows = await db.orcaCustomModel.findMany({ where: { modelId: { in: [poison.userAt, "gpt-r3-label", "gpt-r3-agent"] } }, select: { id: true } });
    assert.deepEqual([...view.hiddenCustomModelIds].sort(), hiddenRows.map((r) => r.id).sort());
    const target = view.snapshots[0];
    assert.equal(target.host, null);
    const removed = await deleteSnapshotById(db, target.id);
    assert.ok(removed, "按不透明 id 删除");
    assert.equal(removed.host, null, "删除结果同样只给脱敏展示值");
    assert.equal(await db.orcaCatalogSnapshot.count({ where: { sourceHost: poison.keywordHost } }), 0);
    assert.equal(await deleteSnapshotById(db, target.id), null, "重复删除 / 不存在的 id 无副作用");
    assert.equal((await loadOrcaCatalogSettings(db, { isAdmin: true })).snapshots.length, 2);
  });

  it("手动保存拒绝命中敏感规则的档位值与默认档位（schema 与 service 同一规则）", async () => {
    const bad = [
      { agent: "codex", modelId: "gpt-r3-new", efforts: ["low", poison.tokenEffort] },
      { agent: "codex", modelId: "gpt-r3-new", efforts: [poison.secretEffort], defaultEffort: poison.secretEffort },
      { agent: "codex", modelId: "gpt-r3-new", efforts: [], defaultEffort: poison.secretEffort },
      { agent: "codex", modelId: "gpt-r3-new", efforts: ["low", "apikey"], defaultEffort: "low" },
      { agent: "codex", modelId: "gpt-r3-new", efforts: ["low", "password"] },
    ];
    for (const input of bad) {
      assert.equal(customModelSchema.safeParse(input).success, false, `schema 拒绝 ${JSON.stringify(input)}`);
      await assert.rejects(upsertCustomModel(db, input, ids.U1), /疑似包含凭据/, `service 拒绝 ${JSON.stringify(input)}`);
    }
    assert.equal(await db.orcaCustomModel.count({ where: { modelId: "gpt-r3-new" } }), 0, "0 写入");
    const ok = await upsertCustomModel(db, { agent: "codex", modelId: "gpt-r3-new", efforts: ["low", "high"], defaultEffort: "high" }, ids.U1);
    assert.deepEqual([ok.efforts, ok.defaultEffort], [["low", "high"], "high"]);
  });

  it("接线：设置页只下发净化后的 DTO；删除快照 Server Action 以不透明 id 为参数；面板计数来自同一份 DTO", () => {
    const page = fs.readFileSync("src/app/(app)/settings/webhooks/page.tsx", "utf8");
    assert.match(page, /loadOrcaCatalogSettings\(db, \{ isAdmin \}\)/);
    assert.equal(/listCustomModels\(db\)|listSnapshotSummaries\(db\)/.test(page), false, "页面不再直接读未净化的列表");
    const actions = fs.readFileSync("src/app/(app)/settings/webhooks/actions.ts", "utf8");
    assert.match(actions, /export async function deleteOrcaSnapshotAction\(snapshotId: string\)/);
    assert.match(actions, /deleteSnapshotById\(db, /);
    const panel = fs.readFileSync("src/components/settings/orca-catalog-panel.tsx", "utf8");
    assert.match(panel, /deleteOrcaSnapshotAction\(s\.id\)/);
    assert.equal(/deleteOrcaSnapshotAction\(s\.host\)/.test(panel), false);
    assert.match(panel, /已同步主机（\$\{snapshots\.length\}）/);
    assert.match(panel, /自定义常用模型（\$\{customModels\.length\}）/);
  });
});

describe("R3-3 私有 Bot 的历史名称在通用审计详情里：无权查看者（含 Bot 删除后的所有人）投影彻底脱敏、q 搜 0 命中，输出与搜索共用同一投影", () => {
  it("存活隐藏 Bot 与已删除 Bot 的当前名、虚拟用户名、更名前旧名都经同一文本通道替换为占位", async () => {
    const name = `R3Vanish${suffix}`;
    const oldName = `R3OldName${suffix}`;
    const base = await db.orcaBot.findUniqueOrThrow({ where: { id: DEV } });
    const bot = await db.orcaBot.create({
      data: { botKey: `r3-vanish-${suffix}`, hostId: base.hostId, instanceId: base.instanceId, orcaBotId: `bot-r3-vanish-${suffix}`, name, agent: "codex", roleTag: "general", ownerUserId: ids.U1 },
    });
    const vu = await ensureOrcaBotVirtualUser(db, bot);
    // Bridge 同步发现的更名留痕（内部实体，不进审计列表）：旧名只在这里与普通历史详情里出现
    await db.auditLog.create({ data: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: bot.id, action: "rename", detail: botRenameAuditDetail(oldName, name) } });
    const task = await db.task.create({ data: { projectId: ids.project, no: 7000 + Math.floor(Math.random() * 999), title: `R3 审计任务-${suffix}`, reporterId: ids.U1, status: "TODO" } });
    const mk = (entityType: string, entityId: string, detail: string) => db.auditLog.create({ data: { entityType, entityId, action: "updated", detail, userId: ids.U1 } });
    const generic = {
      project: await mk("project", ids.project, `例行巡检：${name} 与 ${oldName} 均已完成交接`),
      run: await mk("orca_task_run", task.id, `Bot ${name} 回报研发进度（${oldName.toLowerCase()} 旧会话已归档）`),
      title: await mk("task", task.id, `将标题改为「交给 ${oldName} 的需求」`),
      webhook: await mk("webhook_connector", "r3-wc", `转发到 Orca · ${name}`),
      glued: await mk("project", ids.project, `ab${bot.id}cd-${suffix}`),
    };
    const expected: Record<keyof typeof generic, string> = {
      project: `例行巡检：${HIDDEN_ORCA_BOT_NAME} 与 ${HIDDEN_ORCA_BOT_NAME} 均已完成交接`,
      run: `Bot ${HIDDEN_ORCA_BOT_NAME} 回报研发进度（${HIDDEN_ORCA_BOT_NAME} 旧会话已归档）`,
      title: `将标题改为「交给 ${HIDDEN_ORCA_BOT_NAME} 的需求」`,
      webhook: `转发到 ${HIDDEN_ORCA_BOT_NAME}`,
      glued: `abcd-${suffix}`,
    };
    const genericIds = new Set(Object.values(generic).map((r) => r.id));
    const u4 = () => actorOf("U4", ADMIN_PERMS);

    const assertRedacted = async (label: string, viewer: OrcaActor) => {
      const list = await loadAuditListForViewer(db, viewer, { page: 1, pageSize: 500 });
      const mine = list.rows.filter((r) => genericIds.has(r.id));
      assert.equal(mine.length, genericIds.size, `${label}：通用行照常可见`);
      for (const [key, row] of Object.entries(generic) as [keyof typeof generic, { id: string }][]) {
        assert.equal(mine.find((r) => r.id === row.id)?.detail, expected[key], `${label}：${key} 通用详情脱敏`);
      }
      const json = JSON.stringify(mine.map((r) => [r.detail, r.entityId]));
      for (const secret of [name, oldName, bot.id, vu.userId]) assert.equal(json.toLowerCase().includes(secret.toLowerCase()), false, `${label}：不得泄露 ${secret}`);
      for (const q of [name, oldName, oldName.toLowerCase(), `Orca · ${name}`, bot.id]) {
        const hit = await loadAuditListForViewer(db, viewer, { q, page: 1, pageSize: 50 });
        assert.equal(hit.rows.filter((r) => genericIds.has(r.id)).length, 0, `${label}：q=${q} 0 命中`);
      }
      // 搜索与输出同一投影：按占位文字、按抹除 id 后相邻拼出的文字都能命中对应行
      const byPlaceholder = await loadAuditListForViewer(db, viewer, { q: `巡检：${HIDDEN_ORCA_BOT_NAME} 与`, page: 1, pageSize: 50 });
      assert.deepEqual(byPlaceholder.rows.map((r) => r.id), [generic.project.id], `${label}：脱敏后的展示文字可被搜到`);
      const glued = await loadAuditListForViewer(db, viewer, { q: `abcd-${suffix}`, page: 1, pageSize: 50 });
      assert.deepEqual(glued.rows.map((r) => r.id), [generic.glued.id], `${label}：抹除裸 id 后的展示文字可被搜到`);
    };

    await assertRedacted("删除前 · 无授权超管", u4());
    const owner = await loadAuditListForViewer(db, u1(), { page: 1, pageSize: 500 });
    assert.equal(owner.rows.find((r) => r.id === generic.project.id)?.detail, generic.project.detail, "删除前所有者看到原文");
    assert.equal((await loadAuditListForViewer(db, u1(), { q: name, page: 1, pageSize: 50 })).rows.some((r) => r.id === generic.project.id), true, "删除前所有者按名称命中");

    await db.orcaBot.delete({ where: { id: bot.id } });
    assert.ok(await db.user.findUnique({ where: { id: vu.userId } }), "fixture：虚拟用户账号仍在，Bot 行已删除");
    await assertRedacted("删除后 · 无授权超管", u4());
    await assertRedacted("删除后 · 原所有者（已无人可证明有权）", u1());
  });

  it("通用通道不在已写入的占位文字内部二次替换：名为 Orca / Bot 的隐藏 Bot 也不会把「Orca Bot」改坏", async () => {
    const ctx = { hidden: [], names: ["Orca", "Bot"], visibleBots: [] };
    const [row] = await redactAuditDetailsForViewer(db, u1(), [{ id: "r3-x", entityType: "project", entityId: "p", detail: "交给 Orca Bot 处理；Bot 已回复，Orca 会话已归档" }], ctx);
    assert.equal(row.detail, "交给 Orca Bot 处理；Orca Bot 已回复，Orca 会话已归档");
  });
});
