// Orca v5 Phase 2 · R4 QA 修复回归：审计自由文本脱敏（URL 路径里的旧名、紧贴中文的单字旧名、携带已删除 Bot id 的同名详情，
// 可见同名 Bot 的对照行原样保留，列表与 q 搜索同一投影）、暂存文件完整性（普通文件 + 大小 + 实时 SHA-256，先于过期判定）、
// 撤回已消费的暂存令牌不做任何删除。
import "./setup-db";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import type { OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { ensureOrcaBotVirtualUser } from "@/lib/orca/virtual-user";
import { encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { hashInboundToken } from "@/lib/im/webhook-crypto";
import { getOrCreateDirect } from "@/lib/im/service";
import { getEnabledAppKeys } from "@/lib/apps-store";
import { TaskAttachmentError } from "@/lib/pms/task-attachments";
import { attachStagedTaskMedia, stageTaskUpload } from "@/lib/pms/task-staged-media";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { botRenameAuditDetail, HIDDEN_ORCA_BOT_NAME, ORCA_BOT_RENAME_AUDIT } from "@/lib/orca/bot-identity";
import { syncActorRole } from "./actor-role";

const suffix = Math.random().toString(36).slice(2, 8);
const ids: Record<string, string> = {};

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
      name: "QA R4 Node",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true, models: [{ id: "gpt-6.2-sol", label: "GPT Sol", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }] }],
      capabilities: { botSetModel: { supported: true, options: ["bot", "agent", "model", "effort"] } },
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: true },
    peers: [],
    setups: [{
      orcaRepoId: `repo-r4-${suffix}`,
      orcaProjectId: `github:acme/r4-${suffix}`,
      displayName: "r4-alpha",
      kind: "git",
      localPath: "/private/r4-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r4-alpha.git" }],
      currentBranch: "main",
      defaultBranch: "main",
      headSha: "4444444444444444444444444444444444444444",
      branches: [{ name: "main", head: "4444444444444444444444444444444444444444", upstream: null, ahead: 0, behind: 0 }],
      unpushedBranches: [],
      rootCommits: [],
      recentCommits: [],
      dirtyCount: 0,
    }],
    worktrees: [],
    bots: [
      { orcaBotId: "bot-r4-lead", name: "R4LeadBot", agent: "codex", specialty: "主责编排", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
      { orcaBotId: "bot-r4-dev", name: "R4DevBot", agent: "codex", specialty: "研发", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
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
const NODE_TOKEN = `obt_r4_${suffix}_token`;
let rtServer: Server;
let attachmentDir = "";

// Server Action / Route 真实接线：只替换会话（@/lib/auth/dal，固定为 U1）与 next/cache 的 revalidatePath（测试进程没有 Next 请求上下文）
function installRequestStubs() {
  const dalFile = require.resolve("@/lib/auth/dal");
  const cacheFile = require.resolve("next/cache");
  if ((require.cache[dalFile]?.exports as { __r4Stub?: boolean } | undefined)?.__r4Stub) return;
  require.cache[dalFile] = {
    id: dalFile,
    filename: dalFile,
    loaded: true,
    exports: {
      __r4Stub: true,
      getCurrentUser: async () => ({
        id: ids.U1, name: "U1", email: `r4-U1-${suffix}@example.invalid`, avatarColor: "#334155", title: null,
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
  attachmentDir = fs.mkdtempSync(path.join(os.tmpdir(), "oa-orca-r4-"));
  process.env.ATTACHMENT_DIR = attachmentDir;
  rtServer = createServer((req, res) => {
    req.resume();
    req.on("end", () => res.writeHead(200).end("{}"));
  });
  await new Promise<void>((resolve) => rtServer.listen(0, "127.0.0.1", resolve));
  process.env.REALTIME_INTERNAL_URL = `http://127.0.0.1:${(rtServer.address() as AddressInfo).port}`;
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  const perms: Record<string, readonly string[]> = { U1: PERMS, U2: PERMS, U4: ADMIN_PERMS };
  for (const key of Object.keys(perms)) {
    const role = await db.role.create({ data: { key: `r4-${key}-${suffix}`, name: key, permissions: "[]", permVersion: 2 } });
    const row = await db.user.create({ data: { email: `r4-${key}-${suffix}@example.invalid`, name: key, passwordHash: "x", roleId: role.id } });
    ids[key] = row.id;
    await syncActorRole(db, actorOf(key, perms[key]));
  }

  const node = await db.orcaBridgeNode.create({
    data: {
      name: "R4Node",
      tokenHash: hashInboundToken(NODE_TOKEN),
      tokenPrefix: NODE_TOKEN.slice(0, 12),
      platform: "darwin",
      bridgeVersion: "3.6.0",
      enabled: true,
      lastSyncedAt: new Date(),
      createdById: ids.U1,
      wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/r4-wake"),
    },
  });
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r4-${suffix}`), new Date());
  const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: `repo-r4-${suffix}` } });
  LEAD = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r4-lead" } })).id;
  DEV = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r4-dev" } })).id;
  await db.orcaBot.update({ where: { id: LEAD }, data: { roleTag: "coordinator", ownerUserId: ids.U1 } });
  await db.orcaBot.update({ where: { id: DEV }, data: { roleTag: "general", ownerUserId: ids.U1 } });

  const project = await db.project.create({
    data: {
      code: `RF${suffix}`.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20),
      name: "R4 项目",
      ownerId: ids.U1,
      status: "ACTIVE",
      members: { create: ["U1", "U2"].map((key) => ({ userId: ids[key], role: key === "U1" ? "owner" : "member" })) },
    },
  });
  ids.project = project.id;
  await db.projectOrcaBinding.create({
    data: {
      projectId: project.id,
      repoId: setup.legacyRepoId!,
      isPrimary: true,
      targetBranch: "main",
      orcaProjectRefId: setup.projectId!,
      defaultHostSetupId: setup.id,
      hostPolicy: "PINNED",
      defaultWorkMode: "WORKER_DIRECT",
      leadBotId: LEAD,
      createdById: ids.U1,
    },
  });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: LEAD, isPrimary: true, createdById: ids.U1 } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: DEV, isPrimary: false, createdById: ids.U1 } });
  await ensureOrcaBotVirtualUser(db, { id: LEAD, name: "R4LeadBot", roleTag: "coordinator" });
  VU_DEV = (await ensureOrcaBotVirtualUser(db, { id: DEV, name: "R4DevBot", roleTag: "general" })).userId;
});

after(async () => {
  await new Promise<void>((resolve) => rtServer.close(() => resolve()));
  if (attachmentDir) fs.rmSync(attachmentDir, { recursive: true, force: true });
});

describe("R4-M3 审计自由文本：URL 路径里的旧名、紧贴中文的单字旧名、携带已删除 Bot id 的同名详情对所有查看者 0 泄露，可见同名 Bot 的对照行原样保留", () => {
  const pathOld = `R4PathOld${suffix}`;
  const twin = `R4Twin${suffix}`;
  const u2 = () => actorOf("U2");
  const u4 = () => actorOf("U4", ADMIN_PERMS);

  async function mkBot(ownerKey: string, name: string) {
    const base = await db.orcaBot.findUniqueOrThrow({ where: { id: DEV } });
    const key = `r4-${Math.random().toString(36).slice(2, 10)}`;
    const bot = await db.orcaBot.create({ data: { botKey: key, hostId: base.hostId, instanceId: base.instanceId, orcaBotId: key, name, agent: "codex", roleTag: "general", ownerUserId: ids[ownerKey] } });
    const vu = await ensureOrcaBotVirtualUser(db, bot);
    return { id: bot.id, name, virtualUserId: vu.userId };
  }
  const mk = (entityType: string, entityId: string, detail: string, action = "updated", userId = ids.U1) => db.auditLog.create({ data: { entityType, entityId, action, detail, userId } });
  /** 指定查看者的审计列表里这些行的展示详情（行 id → detail）与对象 id（行 id → entityId） */
  async function listedRows(viewer: OrcaActor, rowIds: readonly string[]) {
    const list = await loadAuditListForViewer(db, viewer, { page: 1, pageSize: 500 });
    const mine = list.rows.filter((r) => rowIds.includes(r.id));
    assert.equal(mine.length, rowIds.length, "通用行照常可见");
    return { details: new Map(mine.map((r) => [r.id, r.detail])), entityIds: new Map(mine.map((r) => [r.id, r.entityId])) };
  }
  const listed = async (viewer: OrcaActor, rowIds: readonly string[]) => (await listedRows(viewer, rowIds)).details;
  /** q 搜索命中的这些行（列表服务真实接线，按脱敏后的详情匹配） */
  async function searched(viewer: OrcaActor, q: string, rowIds: readonly string[]) {
    const hit = await loadAuditListForViewer(db, viewer, { q, page: 1, pageSize: 200 });
    return hit.rows.filter((r) => rowIds.includes(r.id)).map((r) => r.id).sort();
  }

  it("已删除隐藏 Bot：URL 路径 / query / fragment / 主机里的历史名与紧贴中文的单字旧名对查看者（含原所有者、无授权超管）全部脱敏，q 搜 0 命中且按展示文字可搜到", async () => {
    const ghost = await mkBot("U2", `R4Ghost${suffix}`);
    const mist = await mkBot("U2", `R4Mist${suffix}`);
    // Bridge 同步发现的更名留痕：URL 里出现的是 ghost 的旧名，「岚」是 mist 的单字旧名
    await db.auditLog.create({ data: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: ghost.id, action: "rename", detail: botRenameAuditDetail(pathOld, ghost.name) } });
    await db.auditLog.create({ data: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: mist.id, action: "rename", detail: botRenameAuditDetail("岚", mist.name) } });
    const rows = {
      urlPath: await mk("webhook_connector", "r4-wc", `回调地址 https://hooks.example.test/orca/${pathOld}/notify?bot=${pathOld.toLowerCase()}#${pathOld} 已更新`),
      urlHost: await mk("project", ids.project, `镜像 http://${pathOld.toLowerCase()}.example.test/x 已下线`),
      urlEncoded: await mk("project", ids.project, "下载 https://hooks.example.test/bots/%E5%B2%9A/notify?who=%e5%b2%9a&x=1 完成"),
      urlEscaped: await mk("project", ids.project, `检索 https://hooks.example.test/search?q=old%20${pathOld}%2Fnotify 无结果`),
      cjk: await mk("project", ids.project, "由岚完成部署，岚已确认；交给岚复核"),
      cjkOrca: await mk("orca_task_run", ids.project, "Orca · 岚回报进度"),
    };
    const expected: Record<keyof typeof rows, string> = {
      urlPath: `回调地址 https://hooks.example.test/orca/${HIDDEN_ORCA_BOT_NAME}/notify?bot=${HIDDEN_ORCA_BOT_NAME}#${HIDDEN_ORCA_BOT_NAME} 已更新`,
      urlHost: `镜像 http://${HIDDEN_ORCA_BOT_NAME}.example.test/x 已下线`,
      urlEncoded: `下载 https://hooks.example.test/bots/${HIDDEN_ORCA_BOT_NAME}/notify?who=${HIDDEN_ORCA_BOT_NAME}&x=1 完成`,
      urlEscaped: `检索 https://hooks.example.test/search?q=old%20${HIDDEN_ORCA_BOT_NAME}%2Fnotify 无结果`,
      cjk: `由${HIDDEN_ORCA_BOT_NAME}完成部署，${HIDDEN_ORCA_BOT_NAME}已确认；交给${HIDDEN_ORCA_BOT_NAME}复核`,
      cjkOrca: `${HIDDEN_ORCA_BOT_NAME}回报进度`,
    };
    const rowIds = Object.values(rows).map((r) => r.id);

    // 存活隐藏 Bot：URL 路径里的旧名（含 %XX 编码形态）同样不外露（URL 不再整体跳过）
    const live = await listed(u1(), rowIds);
    assert.equal(live.get(rows.urlPath.id), expected.urlPath, "存活隐藏 Bot 的 URL 旧名脱敏");
    assert.equal(live.get(rows.urlEncoded.id), expected.urlEncoded, "存活隐藏 Bot 的 URL 编码旧名脱敏");

    await db.orcaBot.delete({ where: { id: ghost.id } });
    await db.orcaBot.delete({ where: { id: mist.id } });
    assert.ok(await db.user.findUnique({ where: { id: mist.virtualUserId } }), "fixture：虚拟用户账号仍在，Bot 行已删除");

    for (const [label, viewer] of [["查看者 U1", u1()], ["原所有者 U2（删除后已无人可证明有权）", u2()], ["无授权超管 U4", u4()]] as const) {
      const shown = await listed(viewer, rowIds);
      for (const key of Object.keys(rows) as (keyof typeof rows)[]) assert.equal(shown.get(rows[key].id), expected[key], `${label}：${key} 列表脱敏`);
      const json = JSON.stringify([...shown.values()]).toLowerCase();
      for (const secret of [pathOld, "岚", ghost.name, mist.name]) assert.equal(json.includes(secret.toLowerCase()), false, `${label}：列表不得出现「${secret}」`);
      for (const q of [pathOld, pathOld.toLowerCase(), `/orca/${pathOld}/notify`, `${pathOld.toLowerCase()}.example.test`, "%E5%B2%9A", "%e5%b2%9a", "岚", "由岚完成", "岚已确认", "Orca · 岚"]) {
        assert.deepEqual(await searched(viewer, q, rowIds), [], `${label}：q=${q} 0 命中`);
      }
      // 列表与搜索同一投影：按展示出来的占位文字可以搜到对应行
      assert.deepEqual(await searched(viewer, `/orca/${HIDDEN_ORCA_BOT_NAME}/notify`, rowIds), [rows.urlPath.id], `${label}：按 URL 展示文字命中`);
      assert.deepEqual(await searched(viewer, `/bots/${HIDDEN_ORCA_BOT_NAME}/notify`, rowIds), [rows.urlEncoded.id], `${label}：按编码 URL 的展示文字命中`);
      assert.deepEqual(await searched(viewer, `由${HIDDEN_ORCA_BOT_NAME}完成部署`, rowIds), [rows.cjk.id], `${label}：按中文邻接展示文字命中`);
    }
  });

  it("归属已删除隐藏 Bot（详情里的 Bot id / 虚拟用户 id、对象 id 或操作人是其虚拟用户）的同名详情：即便查看者另有一只同名可见 Bot 也强制脱敏、q 搜 0 命中；归属可见同名 Bot 的对照行原样保留且 q 正常命中", async () => {
    const hidden = await mkBot("U2", twin);
    const visible = await mkBot("U1", twin);
    const rows = {
      hiddenById: await mk("project", ids.project, `Bot ${hidden.id}（${twin}）完成交接，Orca · ${twin} 已归档`),
      hiddenByVu: await mk("orca_task_run", ids.project, `运行 audit-${hidden.virtualUserId} 由 ${twin} 接手`),
      hiddenByEntityOrca: await mk("orca_command", hidden.id, `切换 ${twin} 的模型为 gpt-6.2-sol`, "bot_set_model"),
      hiddenByEntity: await mk("webhook_connector", hidden.id, `转发到 ${twin}`),
      hiddenByOperator: await mk("project", ids.project, `${twin} 已提交周报`, "updated", hidden.virtualUserId),
      visibleById: await mk("project", ids.project, `Bot ${visible.id}（${twin}）完成交接，Orca · ${twin} 已归档`),
      visibleByEntityOrca: await mk("orca_command", visible.id, `切换 ${twin} 的模型为 gpt-6.2-sol`, "bot_set_model"),
      visibleByEntity: await mk("webhook_connector", visible.id, `转发到 ${twin}`),
      visibleByOperator: await mk("project", ids.project, `${twin} 已提交周报`, "updated", visible.virtualUserId),
      plain: await mk("project", ids.project, `周报提到 ${twin}`),
    };
    const rowIds = Object.values(rows).map((r) => r.id);
    const hiddenRows = [rows.hiddenById, rows.hiddenByVu, rows.hiddenByEntityOrca, rows.hiddenByEntity, rows.hiddenByOperator];
    const controlRows = [rows.visibleById, rows.visibleByEntityOrca, rows.visibleByEntity, rows.visibleByOperator, rows.plain];
    const redacted = {
      byId: `Bot （${HIDDEN_ORCA_BOT_NAME}）完成交接，${HIDDEN_ORCA_BOT_NAME} 已归档`,
      byVu: `运行 audit- 由 ${HIDDEN_ORCA_BOT_NAME} 接手`,
      model: `切换 ${HIDDEN_ORCA_BOT_NAME} 的模型为 gpt-6.2-sol`,
      forward: `转发到 ${HIDDEN_ORCA_BOT_NAME}`,
      report: `${HIDDEN_ORCA_BOT_NAME} 已提交周报`,
    };

    await db.orcaBot.delete({ where: { id: hidden.id } });
    const { details: shown, entityIds } = await listedRows(u1(), rowIds);
    assert.equal(shown.get(rows.hiddenById.id), redacted.byId, "详情里带已删除 Bot id：裸 id 抹除且同名强制脱敏");
    assert.equal(shown.get(rows.hiddenByVu.id), redacted.byVu, "详情里带已删除 Bot 的虚拟用户 id：同样强制脱敏");
    assert.equal(shown.get(rows.hiddenByEntityOrca.id), redacted.model, "对象 id 是已删除 Bot（orca_* 行）：强制脱敏");
    assert.equal(shown.get(rows.hiddenByEntity.id), redacted.forward, "对象 id 是已删除 Bot（通用行）：强制脱敏");
    assert.equal(shown.get(rows.hiddenByOperator.id), redacted.report, "操作人是已删除 Bot 的虚拟用户：强制脱敏");
    for (const r of controlRows) assert.equal(shown.get(r.id), r.detail, "归属可见同名 Bot（及不带任何 Bot id）的对照行原样保留");
    const exposed = JSON.stringify([...shown.values(), ...entityIds.values()]);
    assert.equal(exposed.includes(hidden.id) || exposed.includes(hidden.virtualUserId), false, "详情与对象 id 都不外露已删除 Bot 的 id");
    for (const r of [rows.hiddenByEntityOrca, rows.hiddenByEntity]) assert.equal(entityIds.get(r.id), "", "对象 id 是已删除 Bot：裸 id 抹除");
    for (const r of [rows.visibleByEntityOrca, rows.visibleByEntity]) assert.equal(entityIds.get(r.id), visible.id, "可见 Bot 的对象 id 照常");

    assert.deepEqual(await searched(u1(), twin, rowIds), controlRows.map((r) => r.id).sort(), "q=同名：只命中可见同名 Bot 的对照行，隐藏行 0 命中");
    assert.deepEqual(await searched(u1(), twin.toLowerCase(), rowIds), controlRows.map((r) => r.id).sort(), "不分大小写");
    for (const q of [hidden.id, hidden.virtualUserId, `Orca · ${twin} 已归档`]) {
      assert.deepEqual((await searched(u1(), q, rowIds)).filter((id) => hiddenRows.some((r) => r.id === id)), [], `q=${q}：隐藏行 0 命中`);
    }
    // 搜索候选覆盖「只靠对象 id 归属」的行：按展示出来的占位文字能搜到，与列表同一投影
    assert.deepEqual(await searched(u1(), redacted.forward, rowIds), [rows.hiddenByEntity.id], "q=占位展示文字：命中对象 id 归属已删除 Bot 的通用行");
    assert.deepEqual(await searched(u1(), redacted.model, rowIds), [rows.hiddenByEntityOrca.id]);
    assert.deepEqual(await searched(u1(), redacted.report, rowIds), [rows.hiddenByOperator.id], "q=占位展示文字：命中操作人归属已删除 Bot 的通用行");
    assert.deepEqual(await searched(u1(), `${twin}）完成交接`, rowIds), [rows.visibleById.id]);

    // 无授权超管：可见同名 Bot 对他同样是无权 Bot，两组行全部脱敏，两只 Bot 的 id 都不外露
    const { details: admin, entityIds: adminEntityIds } = await listedRows(u4(), rowIds);
    for (const r of [rows.hiddenById, rows.visibleById]) assert.equal(admin.get(r.id), redacted.byId);
    for (const r of [rows.hiddenByEntity, rows.visibleByEntity]) assert.equal(admin.get(r.id), redacted.forward);
    for (const r of [rows.hiddenByOperator, rows.visibleByOperator]) assert.equal(admin.get(r.id), redacted.report);
    assert.equal(admin.get(rows.plain.id), `周报提到 ${HIDDEN_ORCA_BOT_NAME}`);
    assert.equal(/R4Twin/i.test(JSON.stringify([...admin.values()])), false);
    assert.equal(JSON.stringify([...admin.values(), ...adminEntityIds.values()]).includes(visible.id), false);
    for (const q of [twin, visible.id, hidden.id]) assert.deepEqual(await searched(u4(), q, rowIds), [], `超管 q=${q} 0 命中`);
  });

  it("可见 Bot 的名称不被更短的已删除 Bot 单字旧名拆坏；已写入的占位文字不被二次替换（已删除 Bot 名为 Bot / 单字旧名「会」）", async () => {
    const lan = await mkBot("U1", "小岚");
    const odd = await mkBot("U2", "Bot");
    await db.auditLog.create({ data: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: odd.id, action: "rename", detail: botRenameAuditDetail("会", "Bot") } });
    await db.orcaBot.delete({ where: { id: odd.id } });
    const rows = {
      visibleName: await mk("project", ids.project, "交给小岚处理，岚已确认"),
      placeholder: await mk("project", ids.project, `交给 ${HIDDEN_ORCA_BOT_NAME} 处理；Bot 已回复，Orca 会话已归档，会后跟进`),
    };
    const rowIds = Object.values(rows).map((r) => r.id);
    const placeholderExpected = `交给 ${HIDDEN_ORCA_BOT_NAME} 处理；${HIDDEN_ORCA_BOT_NAME} 已回复，Orca 会话已归档，${HIDDEN_ORCA_BOT_NAME}后跟进`;
    const shown = await listed(u1(), rowIds);
    assert.equal(shown.get(rows.visibleName.id), `交给小岚处理，${HIDDEN_ORCA_BOT_NAME}已确认`, "可见 Bot「小岚」完整保留，单独出现的已删除旧名「岚」照常脱敏");
    assert.equal(shown.get(rows.placeholder.id), placeholderExpected, "占位文字「Orca Bot」「Orca 会话」内部不二次替换");
    assert.deepEqual(await searched(u1(), "小岚", rowIds), [rows.visibleName.id]);
    assert.deepEqual(await searched(u1(), "会后", rowIds), []);
    assert.deepEqual(await searched(u1(), "Orca 会话已归档", rowIds), [rows.placeholder.id]);
    const admin = await listed(u4(), rowIds);
    assert.equal(admin.get(rows.visibleName.id), `交给${HIDDEN_ORCA_BOT_NAME}处理，${HIDDEN_ORCA_BOT_NAME}已确认`, "对无权超管该 Bot 名照常脱敏");
    assert.equal(admin.get(rows.placeholder.id), placeholderExpected);
    await db.orcaBot.delete({ where: { id: lan.id } });
  });

  it("隐藏 Bot 很多时关键字搜索照常可用：候选条件分批查询，单条查询不超出 SQLite 表达式树深度上限，命中与列表同一投影", async () => {
    const base = await db.orcaBot.findUniqueOrThrow({ where: { id: DEV } });
    const key = (i: number) => `r4-bulk-${suffix}-${i}`;
    await db.orcaBot.createMany({
      data: Array.from({ length: 300 }, (_, i) => ({ botKey: key(i), hostId: base.hostId, instanceId: base.instanceId, orcaBotId: key(i), name: `R4Bulk${i}x${suffix}`, agent: "codex", roleTag: "general", ownerUserId: ids.U2 })),
    });
    try {
      const row = await mk("project", ids.project, `R4Bulk7x${suffix} 已交付周报`);
      assert.equal((await listed(u1(), [row.id])).get(row.id), `${HIDDEN_ORCA_BOT_NAME} 已交付周报`);
      assert.deepEqual(await searched(u1(), `${HIDDEN_ORCA_BOT_NAME} 已交付周报`, [row.id]), [row.id], "关键字与占位文字重叠：候选条件远超 1000 个仍能查询");
      assert.deepEqual(await searched(u1(), "已交付周报", [row.id]), [row.id]);
      assert.deepEqual(await searched(u1(), `R4Bulk7x${suffix}`, [row.id]), [], "隐藏 Bot 名 0 命中");
    } finally {
      await db.orcaBot.deleteMany({ where: { botKey: { startsWith: `r4-bulk-${suffix}-` } } });
    }
  });
});

describe("R4-M6 暂存文件完整性先于过期判定：等长篡改 / 缺失 / 非常规文件 / 符号链接一律同形 404（含已过期），只有完好的本人过期令牌是 410", () => {
  const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
  const STAGED_GONE_TEXT = "暂存附件不存在或已失效，请重新上传";
  const STAGED_EXPIRED_TEXT = "暂存附件已过期，请重新上传";
  const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
  const filePath = (token: string) => path.join(attachmentDir, "task-files", token.slice(4));
  const storagePath = (token: string) => `task-files/${token.slice(4)}`;
  let conversationId = "";
  let seq = 0;

  type Media = { attachmentTokens?: unknown[] };
  async function viaBothEntries(media: Media) {
    const { pmsCreate, imCreate } = await loadActions();
    const description = "R4 暂存文件完整性";
    const pmsTitle = `R4 完整性-pms-${suffix}-${++seq}`;
    const imTitle = `R4 完整性-im-${suffix}-${++seq}`;
    return [
      { entry: "pms/actions.createTask", title: pmsTitle, res: await pmsCreate(ids.project, { title: pmsTitle, description, assigneeId: VU_DEV }, { media: media as never }) },
      { entry: "messages/task-actions.createTaskFromMessage", title: imTitle, res: await imCreate({ conversationId, title: imTitle, description, projectId: ids.project, assigneeId: VU_DEV, sendCard: false, stagedMedia: media as never }) },
    ];
  }
  async function assertNothingCreated(title: string, label: string) {
    assert.equal(await db.task.count({ where: { title } }), 0, `${label}：0 任务`);
    assert.equal(await db.orcaCommand.count({ where: { payloadJson: { contains: title } } }), 0, `${label}：0 派单`);
  }
  async function assertGoneEverywhere(token: string, label: string) {
    for (const { entry, title, res } of await viaBothEntries({ attachmentTokens: [token] })) {
      assert.deepEqual(res, { ok: false, error: STAGED_GONE_TEXT }, `${label} · ${entry}：同形 404`);
      await assertNothingCreated(title, `${label} · ${entry}`);
    }
    await assert.rejects(
      db.$transaction(async (tx) => attachStagedTaskMedia(tx, u1() as never, ids.holder, { attachmentTokens: [token] })),
      (err: unknown) => err instanceof TaskAttachmentError && err.status === 404 && err.message === STAGED_GONE_TEXT,
      `${label} · 服务层同一个 404`,
    );
    assert.equal(await db.taskAttachment.count({ where: { storagePath: storagePath(token) } }), 0, `${label}：0 附件`);
  }
  const stage = (ms = 0) => stageTaskUpload(db, u1(), { name: "需求.pdf", bytes: PDF }, ms ? { now: new Date(Date.now() - ms) } : {});
  /** 等长不同字节：改写磁盘文件内容但保持大小不变 */
  function tamperSameLength(token: string) {
    const bytes = fs.readFileSync(filePath(token));
    bytes[bytes.length - 2] ^= 0xff;
    fs.writeFileSync(filePath(token), bytes);
    assert.equal(fs.statSync(filePath(token)).size, PDF.byteLength, "fixture：等长");
  }
  /** 换成指向同字节副本的符号链接（Windows 非特权时退化为目录 junction，同样不是普通文件） */
  function replaceWithSymlink(token: string) {
    const copy = path.join(attachmentDir, `r4-copy-${token.slice(4)}`);
    fs.copyFileSync(filePath(token), copy);
    fs.rmSync(filePath(token));
    try {
      fs.symlinkSync(copy, filePath(token), "file");
    } catch (e) {
      if (process.platform !== "win32") throw e;
      fs.symlinkSync(attachmentDir, filePath(token), "junction");
    }
    assert.equal(fs.lstatSync(filePath(token)).isSymbolicLink(), true, "fixture：路径是符号链接");
  }

  before(async () => {
    conversationId = (await getOrCreateDirect(db, ids.U1, ids.U2)).id;
    ids.holder = (await db.task.create({ data: { projectId: ids.project, no: 6000 + Math.floor(Math.random() * 999), title: `R4 令牌占用-${suffix}`, reporterId: ids.U1, status: "TODO" } })).id;
  });

  it("等长不同字节：两条入口都同形 404，0 任务 0 附件 0 派单（附件绝不登记原 SHA-256）", async () => {
    const token = (await stage()).token;
    tamperSameLength(token);
    await assertGoneEverywhere(token, "等长篡改");
  });

  it("文件被篡改 / 缺失 / 换成目录且令牌同时已过期：一律 404，绝不落到 410", async () => {
    const tampered = (await stage(2 * 3600_000)).token;
    tamperSameLength(tampered);
    await assertGoneEverywhere(tampered, "等长篡改 + 已过期");
    const missing = (await stage(2 * 3600_000)).token;
    fs.rmSync(filePath(missing));
    await assertGoneEverywhere(missing, "文件缺失 + 已过期");
    const dir = (await stage(2 * 3600_000)).token;
    fs.rmSync(filePath(dir));
    fs.mkdirSync(filePath(dir));
    await assertGoneEverywhere(dir, "换成目录 + 已过期");
  });

  it("文件换成指向同字节副本的符号链接：未过期与已过期都同形 404", async () => {
    const fresh = (await stage()).token;
    replaceWithSymlink(fresh);
    await assertGoneEverywhere(fresh, "符号链接");
    const expired = (await stage(2 * 3600_000)).token;
    replaceWithSymlink(expired);
    await assertGoneEverywhere(expired, "符号链接 + 已过期");
  });

  it("正向对照：完好未过期文件两条入口都创建成功并登记真实 SHA-256；完好的本人未消费过期令牌仍是 410", async () => {
    const { pmsCreate, imCreate } = await loadActions();
    for (const entry of ["pms", "im"] as const) {
      const token = (await stage()).token;
      const title = `R4 完好-${entry}-${suffix}`;
      const media = { attachmentTokens: [token] };
      const res = entry === "pms"
        ? await pmsCreate(ids.project, { title, description: "完好", assigneeId: VU_DEV }, { media })
        : await imCreate({ conversationId, title, description: "完好", projectId: ids.project, assigneeId: VU_DEV, sendCard: false, stagedMedia: media });
      assert.equal(res.ok, true, `${entry}：${res.ok ? "" : res.error}`);
      const task = await db.task.findFirstOrThrow({ where: { title } });
      const [row] = await db.taskAttachment.findMany({ where: { taskId: task.id } });
      assert.equal(row?.storagePath, storagePath(token));
      assert.equal(row.sha256, sha256(fs.readFileSync(filePath(token))), `${entry}：登记的是磁盘文件的真实摘要`);
      assert.equal(row.sha256, sha256(PDF));
      assert.equal(await db.orcaCommand.count({ where: { taskId: task.id, commandType: "task.plan_requested" } }), 1, `${entry}：附件落库后同事务派单`);
    }
    const expired = (await stage(2 * 3600_000)).token;
    for (const { entry, title, res } of await viaBothEntries({ attachmentTokens: [expired] })) {
      assert.deepEqual(res, { ok: false, error: STAGED_EXPIRED_TEXT }, `${entry}：完好的本人过期令牌 410`);
      await assertNothingCreated(title, entry);
    }
    await assert.rejects(
      db.$transaction(async (tx) => attachStagedTaskMedia(tx, u1() as never, ids.holder, { attachmentTokens: [expired] })),
      (err: unknown) => err instanceof TaskAttachmentError && err.status === 410 && err.message === STAGED_EXPIRED_TEXT,
    );
  });
});

describe("R4-M5 DELETE /api/pms/tasks/staged-uploads 撤回已消费的令牌：不做任何删除", () => {
  const PDF = Buffer.from("%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n", "utf8");
  const files = (token: string) => ({
    meta: fs.existsSync(path.join(attachmentDir, "task-staging", `${token.slice(4)}.json`)),
    file: fs.existsSync(path.join(attachmentDir, "task-files", token.slice(4))),
  });

  it("已消费令牌保留任务附件文件、附件行与残留元数据（交给 finalize / sweep 收尾）；未消费令牌照常撤回；重复撤回幂等", async () => {
    const consumed = await stageTaskUpload(db, u1(), { name: "已消费.pdf", bytes: PDF });
    const pending = await stageTaskUpload(db, u1(), { name: "待撤回.pdf", bytes: PDF });
    const task = await db.task.create({ data: { projectId: ids.project, no: 5000 + Math.floor(Math.random() * 999), title: `R4 撤回-${suffix}`, reporterId: ids.U1, status: "TODO" } });
    // 已消费且提交后未清理元数据（finalize 之前 / 失败）
    await db.$transaction((tx) => attachStagedTaskMedia(tx, u1() as never, task.id, { attachmentTokens: [consumed.token] }));
    assert.deepEqual(files(consumed.token), { meta: true, file: true }, "fixture：已消费令牌残留元数据");

    installRequestStubs();
    const { DELETE } = await import("@/app/api/pms/tasks/staged-uploads/route");
    const { NextRequest } = await import("next/server");
    const discard = () =>
      DELETE(new NextRequest("http://oa.test/api/pms/tasks/staged-uploads", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tokens: [consumed.token, pending.token] }) }));
    for (const round of [1, 2]) {
      const res = await discard();
      assert.equal(res.status, 200, `第 ${round} 次撤回`);
      assert.deepEqual(files(consumed.token), { meta: true, file: true }, `第 ${round} 次：已消费令牌的附件文件与残留元数据都保留`);
      assert.equal(await db.taskAttachment.count({ where: { taskId: task.id, storagePath: `task-files/${consumed.token.slice(4)}` } }), 1, `第 ${round} 次：附件行保留`);
      assert.deepEqual(files(pending.token), { meta: false, file: false }, `第 ${round} 次：未消费令牌连同文件撤回`);
    }
  });
});
