// Orca v5 Phase 2 · R5 QA 修复回归（v5 #4 审计整条过滤之后保留的部分）：关键字搜索只在可见行上进行，SQL 候选对非 ASCII 大小写（ÜLNA / ülna）
// 始终是 JS 最终比对的超集；涉及隐藏 Bot 的行（含非 ASCII 名称、无留痕的旧指派动态）对无权查看者整条不返回；1,100 存活隐藏 Bot + 1,100 已删除 Bot 的
// 列表与搜索不触发 SQLite 绑定参数上限。逐字遮挡 / %XX 编码名字脱敏随 #4 删除（变形字符串不在防护范围内），对应的 R5-M1 / R5-M2 用例一并删除。
import "./setup-db";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import type { OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { ensureOrcaBotVirtualUser } from "@/lib/orca/virtual-user";
import { encryptWakeWebhookUrl } from "@/lib/orca/commands";
import { hashInboundToken } from "@/lib/im/webhook-crypto";
import { loadAuditListForViewer } from "@/lib/audit-view";
import { botRenameAuditDetail, ORCA_BOT_RENAME_AUDIT, orcaBotVirtualEmail } from "@/lib/orca/bot-identity";
import { syncActorRole } from "./actor-role";

const suffix = Math.random().toString(36).slice(2, 8);
const ids: Record<string, string> = {};

const PERMS = ["pms:view", "orca:view", "orca:dispatch"];
const ADMIN_PERMS = ["admin", "orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage", "settings:audit"];
function actorOf(key: string, permissions: readonly string[] = PERMS): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const u1 = () => actorOf("U1");
const u2 = () => actorOf("U2");
const u4 = () => actorOf("U4", ADMIN_PERMS);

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
      name: "QA R5 Node",
      platform: "darwin",
      agents: [{ id: "codex", name: "Codex", isDefault: true, models: [{ id: "gpt-6.2-sol", label: "GPT Sol", isDefault: true, efforts: ["low", "high"], defaultEffort: "low" }] }],
      capabilities: { botSetModel: { supported: true, options: ["bot", "agent", "model", "effort"] } },
    },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true, agents: true },
    peers: [],
    setups: [{
      orcaRepoId: `repo-r5-${suffix}`,
      orcaProjectId: `github:acme/r5-${suffix}`,
      displayName: "r5-alpha",
      kind: "git",
      localPath: "/private/r5-alpha",
      dirExists: true,
      remotes: [{ name: "origin", url: "https://github.com/acme/r5-alpha.git" }],
      currentBranch: "main",
      defaultBranch: "main",
      headSha: "5555555555555555555555555555555555555555",
      branches: [{ name: "main", head: "5555555555555555555555555555555555555555", upstream: null, ahead: 0, behind: 0 }],
      unpushedBranches: [],
      rootCommits: [],
      recentCommits: [],
      dirtyCount: 0,
    }],
    worktrees: [],
    bots: [
      { orcaBotId: "bot-r5-lead", name: "R5LeadBot", agent: "codex", specialty: "主责编排", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
      { orcaBotId: "bot-r5-dev", name: "R5DevBot", agent: "codex", specialty: "研发", paused: false, chatCount: 0, tools: [], itemCounts: {}, items: [] },
    ],
    automations: [],
    runs: [],
    workers: [],
    sessions: [],
    usage: [],
    ports: [],
  } as never;
}

let DEV: string;
const NODE_TOKEN = `obt_r5_${suffix}_token`;
let rtServer: Server;

before(async () => {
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
    const role = await db.role.create({ data: { key: `r5-${key}-${suffix}`, name: key, permissions: "[]", permVersion: 2 } });
    const row = await db.user.create({ data: { email: `r5-${key}-${suffix}@example.invalid`, name: key, passwordHash: "x", roleId: role.id } });
    ids[key] = row.id;
    await syncActorRole(db, actorOf(key, perms[key]));
  }
  const node = await db.orcaBridgeNode.create({
    data: {
      name: "R5Node",
      tokenHash: hashInboundToken(NODE_TOKEN),
      tokenPrefix: NODE_TOKEN.slice(0, 12),
      platform: "darwin",
      bridgeVersion: "3.6.0",
      enabled: true,
      lastSyncedAt: new Date(),
      createdById: ids.U1,
      wakeWebhookUrlEncrypted: encryptWakeWebhookUrl("http://1.1.1.1/r5-wake"),
    },
  });
  await ingestBridgeSyncV3(db, node, inventoryPayload(`inst-r5-${suffix}`), new Date());
  const lead = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r5-lead" } })).id;
  DEV = (await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: "bot-r5-dev" } })).id;
  await db.orcaBot.update({ where: { id: lead }, data: { roleTag: "coordinator", ownerUserId: ids.U1 } });
  await db.orcaBot.update({ where: { id: DEV }, data: { roleTag: "general", ownerUserId: ids.U1 } });
  const project = await db.project.create({
    data: {
      code: `RV${suffix}`.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 20),
      name: "R5 项目",
      ownerId: ids.U1,
      status: "ACTIVE",
      members: { create: ["U1", "U2"].map((key) => ({ userId: ids[key], role: key === "U1" ? "owner" : "member" })) },
    },
  });
  ids.project = project.id;
});

after(async () => {
  await new Promise<void>((resolve) => rtServer.close(() => resolve()));
});

async function mkBot(ownerKey: string, name: string) {
  const base = await db.orcaBot.findUniqueOrThrow({ where: { id: DEV } });
  const key = `r5-${Math.random().toString(36).slice(2, 10)}`;
  const bot = await db.orcaBot.create({ data: { botKey: key, hostId: base.hostId, instanceId: base.instanceId, orcaBotId: key, name, agent: "codex", roleTag: "general", ownerUserId: ids[ownerKey] } });
  const vu = await ensureOrcaBotVirtualUser(db, bot);
  return { id: bot.id, name, virtualUserId: vu.userId };
}
const mk = (entityType: string, entityId: string, detail: string, action = "updated", userId: string | null = ids.U1) => db.auditLog.create({ data: { entityType, entityId, action, detail, userId } });
/** 指定查看者的审计列表里这些行中可见的那部分（行 id → detail；整条不可见的行不在其中） */
async function listed(viewer: OrcaActor, rowIds: readonly string[]) {
  const list = await loadAuditListForViewer(db, viewer, { page: 1, pageSize: 500 });
  return new Map(list.rows.filter((r) => rowIds.includes(r.id)).map((r) => [r.id, r.detail]));
}
/** q 搜索命中的这些行（列表服务真实接线） */
async function searched(viewer: OrcaActor, q: string, rowIds: readonly string[]) {
  const hit = await loadAuditListForViewer(db, viewer, { q, page: 1, pageSize: 200 });
  return hit.rows.filter((r) => rowIds.includes(r.id)).map((r) => r.id).sort();
}
const sorted = (...rows: { id: string }[]) => rows.map((r) => r.id).sort();

describe("R5-M3 非 ASCII 大小写：SQL 候选严格是 JS Unicode 不分大小写比对的超集", () => {
  it("审计详情含 ÜLNA / ÄÖÜ：q=ÜLNA / ülna / Ülna 与 q=ÄÖÜ / äöü 都准确命中 1（无 LIKE 安全片段的纯非 ASCII 关键字逐批扫描）", async () => {
    const rows = {
      ulna: await mk("project", ids.project, `体检报告 ÜLNA-${suffix} 已归档`),
      umlaut: await mk("project", ids.project, `联调 ÄÖÜ-${suffix} 完成`),
      pure: await mk("project", ids.project, "代号 ÄÖÜ 全大写"),
      lower: await mk("project", ids.project, "代号 äöü 全小写"),
    };
    const rowIds = Object.values(rows).map((r) => r.id);
    for (const q of [`ÜLNA-${suffix}`, `ülna-${suffix}`, `Ülna-${suffix}`]) assert.deepEqual(await searched(u1(), q, rowIds), [rows.ulna.id], `q=${q}`);
    for (const q of [`ÄÖÜ-${suffix}`, `äöü-${suffix}`, `Äöü-${suffix}`]) assert.deepEqual(await searched(u1(), q, rowIds), [rows.umlaut.id], `q=${q}`);
    for (const q of ["ÄÖÜ", "äöü"]) assert.deepEqual(await searched(u1(), q, rowIds), sorted(rows.umlaut, rows.pure, rows.lower), `q=${q}：纯非 ASCII 关键字`);
    assert.deepEqual(await searched(u1(), "代号 äöü 全大写", rowIds), [rows.pure.id]);
  });

  it("非 ASCII 名称的隐藏 Bot：涉及它的行对无权查看者整条不返回，q=原名 / 小写 0 命中；所有者照常看到并按小写命中", async () => {
    const name = `ÜLNA${suffix.toUpperCase()}`;
    const bot = await mkBot("U2", name);
    const rows = {
      upper: await mk("project", ids.project, `${name} 已确认上线`),
      ascii: await mk("project", ids.project, `${name.replace("Ü", "ü")} 已确认上线`),
    };
    const rowIds = Object.values(rows).map((r) => r.id);
    assert.deepEqual([...(await listed(u1(), rowIds)).keys()], [], "无权查看者：整条不返回");
    for (const q of [name, name.toLowerCase()]) assert.deepEqual(await searched(u1(), q, rowIds), [], `q=${q}：0 命中`);
    assert.equal((await listed(u2(), rowIds)).get(rows.upper.id), rows.upper.detail, "所有者看到原文");
    assert.deepEqual(await searched(u2(), name.toLowerCase(), rowIds), sorted(rows.upper, rows.ascii), "所有者按小写命中原文");
    await db.orcaBot.delete({ where: { id: bot.id } });
  });

  it("纯非 ASCII 关键字的逐批扫描跨页：1,200 行（同一批写入、时间相同）按列表顺序完整命中，总数与分页一致", async () => {
    const N = 1200;
    await db.auditLog.createMany({ data: Array.from({ length: N }, (_, i) => ({ entityType: "project", entityId: ids.project, action: "updated", detail: `R5 分页 ŒÆØ ${i}`, userId: ids.U1 })) });
    try {
      const all = await db.auditLog.findMany({ where: { detail: { startsWith: "R5 分页 " } }, orderBy: [{ createdAt: "desc" }, { id: "desc" }], select: { id: true } });
      assert.equal(all.length, N);
      for (const q of ["œæø", "ŒÆØ"]) {
        const first = await loadAuditListForViewer(db, u1(), { q, page: 1, pageSize: 200 });
        assert.equal(first.total, N, `q=${q}：跨页扫描命中全部行`);
        const third = await loadAuditListForViewer(db, u1(), { q, page: 3, pageSize: 200 });
        assert.deepEqual(third.rows.map((r) => r.id), all.slice(400, 600).map((r) => r.id), `q=${q}：分页与列表同序`);
        const last = await loadAuditListForViewer(db, u1(), { q, page: 6, pageSize: 200 });
        assert.deepEqual(last.rows.map((r) => r.id), all.slice(1000).map((r) => r.id));
      }
    } finally {
      await db.auditLog.deleteMany({ where: { detail: { startsWith: "R5 分页 " } } });
    }
  });

  it("无留痕的旧指派动态「将任务指派给 ÖRSTED…」：对无权查看者整条不返回，对所有者原样保留", async () => {
    const name = `ÖRSTED${suffix.toUpperCase()}`;
    await mkBot("U2", name);
    const task = await db.task.create({ data: { projectId: ids.project, no: 7000 + Math.floor(Math.random() * 999), title: `R5 槽位-${suffix}`, reporterId: ids.U1, status: "TODO" } });
    const row = await mk("task", task.id, `将任务指派给 ${name}`);
    assert.equal((await listed(u1(), [row.id])).has(row.id), false, "无权查看者：整条不返回");
    assert.deepEqual(await searched(u1(), name.toLowerCase(), [row.id]), [], "q=小写名称 0 命中");
    assert.equal((await listed(u2(), [row.id])).get(row.id), row.detail, "所有者看到原文");
  });
});

describe("R5-Minor 1,100 存活隐藏 Bot + 1,100 已删除 Bot：审计列表与 q 搜索不触发 SQLite 999 绑定参数 / 1000 表达式深度上限", () => {
  it("涉及隐藏 / 已删除 Bot（含更名前旧名）的行整条不返回，其余行与 q 搜索结果正确", async () => {
    const N = 1100;
    const base = await db.orcaBot.findUniqueOrThrow({ where: { id: DEV } });
    const bot = (kind: string, i: number) => ({ botKey: `r5-${kind}-${suffix}-${i}`, hostId: base.hostId, instanceId: base.instanceId, orcaBotId: `r5-${kind}-${suffix}-${i}`, name: `R5${kind}${i}x${suffix}`, agent: "codex", roleTag: "general", ownerUserId: ids.U2 });
    await db.orcaBot.createMany({ data: Array.from({ length: N }, (_, i) => bot("Live", i)) });
    await db.orcaBot.createMany({ data: Array.from({ length: N }, (_, i) => bot("Gone", i)) });
    const gone = await db.orcaBot.findMany({ where: { botKey: { startsWith: `r5-Gone-${suffix}-` } }, select: { id: true, name: true } });
    assert.equal(gone.length, N);
    const role = await db.role.create({ data: { key: `r5-vu-${suffix}`, name: "vu", permissions: "[]", permVersion: 2 } });
    await db.user.createMany({ data: gone.map((b) => ({ email: orcaBotVirtualEmail(b.id), name: `Orca · ${b.name}`, passwordHash: "!", isBot: true, roleId: role.id })) });
    await db.auditLog.createMany({ data: gone.map((b) => ({ entityType: ORCA_BOT_RENAME_AUDIT, entityId: b.id, action: "rename", detail: botRenameAuditDetail(b.name.replace("Gone", "Old"), b.name) })) });
    await db.orcaBot.deleteMany({ where: { botKey: { startsWith: `r5-Gone-${suffix}-` } } });
    try {
      const live = `R5Live7x${suffix}`;
      const deleted = `R5Gone1033x${suffix}`;
      const old = `R5Old1099x${suffix}`;
      const rows = {
        live: await mk("project", ids.project, `${live} 已交付周报`),
        deleted: await mk("project", ids.project, `交给 Orca · ${deleted} 复核`),
        old: await mk("project", ids.project, `改名前 ${old} 的记录`),
        plain: await mk("project", ids.project, `R5 批量巡检 ${suffix} 完成`),
      };
      const rowIds = Object.values(rows).map((r) => r.id);
      for (const viewer of [u1(), u4()]) {
        const shown = await listed(viewer, rowIds);
        assert.deepEqual([...shown.keys()], [rows.plain.id], "只剩不涉及隐藏 Bot 的行");
        assert.equal(shown.get(rows.plain.id), rows.plain.detail);
        for (const q of [live, deleted, old]) assert.deepEqual(await searched(viewer, q, rowIds), [], `q=${q} 0 命中`);
        assert.deepEqual(await searched(viewer, `批量巡检 ${suffix}`, rowIds), [rows.plain.id]);
        assert.deepEqual(await searched(viewer, "ülna-无此行", rowIds), [], "非 ASCII 关键字走逐批扫描");
      }
      const owner = await listed(u2(), rowIds);
      assert.equal(owner.get(rows.live.id), rows.live.detail, "所有者看到自己存活 Bot 的记录");
    } finally {
      await db.orcaBot.deleteMany({ where: { botKey: { startsWith: `r5-Live-${suffix}-` } } });
    }
  });
});
