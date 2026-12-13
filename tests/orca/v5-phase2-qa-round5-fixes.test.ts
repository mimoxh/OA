// Orca v5 Phase 2 · R5 QA 修复回归：审计通用文本通道在百分号解码后的同一份文本上先算可见 Bot 保护区间、再算隐藏 / 已删除 / 行归属 Bot
// 脱敏区间，最后映射回原串整段替换（逐字节 %XX 编码的 ASCII 名称、混合编码、多重编码、query 里的 +，可见 Bot 编码名不被更短的已删除旧名拆坏，
// 编码形态的 Bot id 同样抹除并计入行归属）；关键字搜索的 SQL 候选对非 ASCII 大小写（ÜLNA / ülna）与编码形态始终是 JS 最终比对的超集；
// 任务动态槽位按非 ASCII 大小写找回隐藏 Bot；1,100 存活隐藏 Bot + 1,100 已删除 Bot 的列表与搜索分批查询常设回归。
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
import {
  botRenameAuditDetail,
  HIDDEN_ORCA_BOT_NAME,
  ORCA_BOT_RENAME_AUDIT,
  orcaBotVirtualEmail,
  redactAuditDetailsForViewer,
  type AuditRedactionContext,
  type HiddenBotIdentity,
} from "@/lib/orca/bot-identity";
import { syncActorRole } from "./actor-role";

const suffix = Math.random().toString(36).slice(2, 8);
const ids: Record<string, string> = {};
const H = HIDDEN_ORCA_BOT_NAME;

const PERMS = ["pms:view", "orca:view", "orca:dispatch"];
const ADMIN_PERMS = ["admin", "orca:admin", "orca:view", "orca:dispatch", "pms:view", "pms:manage", "settings:audit"];
function actorOf(key: string, permissions: readonly string[] = PERMS): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES } };
}
const u1 = () => actorOf("U1");
const u2 = () => actorOf("U2");
const u4 = () => actorOf("U4", ADMIN_PERMS);

/** 逐字节 %XX（大写十六进制）编码：ASCII 字母数字也编码，encodeURIComponent 不会这样做 */
const pct = (s: string) => [...new TextEncoder().encode(s)].map((b) => `%${b.toString(16).toUpperCase().padStart(2, "0")}`).join("");
/** 混合编码：偶数位字符按小写十六进制 %xx 编码，其余保留原文 */
const mixLower = (s: string) => [...s].map((c, i) => (i % 2 ? c : `%${c.charCodeAt(0).toString(16)}`)).join("");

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
const sorted = (...rows: { id: string }[]) => rows.map((r) => r.id).sort();

describe("R5-M1 逐字节 %XX 编码（含混合编码 / 小写十六进制 / 多重编码 / query 里的 +）的隐藏 Bot 名称：解码后命中，映射回原串整段替换，与行归属强制脱敏一致", () => {
  const ENC = "%4E%6F%72%74%68%53%74%61%72";

  it("同名隐藏 Bot 归属行（对象 id / 操作人 / 编码形态的 Bot id）的编码名彻底脱敏、q 搜编码串 0 命中；同名可见 Bot 的明文与编码对照行原样保留且 q 命中 1", async () => {
    assert.equal(pct("NorthStar"), ENC, "fixture：逐字节编码");
    const hidden = await mkBot("U2", "NorthStar");
    const visible = await mkBot("U1", "NorthStar");
    const rows = {
      hiddenByEntity: await mk("webhook_connector", hidden.id, `回调 https://hooks.example.test/search?q=${ENC}&x=1 已登记`),
      hiddenMixedByOperator: await mk("project", ids.project, "检索 https://hooks.example.test/search?q=N%6frth%53tar&x=1", "updated", hidden.virtualUserId),
      hiddenByEncodedId: await mk("project", ids.project, `转发 https://hooks.example.test/hook?bot=${pct(hidden.id)}&q=${ENC}`),
      visibleEncoded: await mk("webhook_connector", visible.id, `回调 https://hooks.example.test/search?q=${ENC}&x=1 已登记`),
      visiblePlain: await mk("webhook_connector", visible.id, "回调 https://hooks.example.test/search?q=NorthStar&x=1 已登记"),
    };
    const rowIds = Object.values(rows).map((r) => r.id);
    const redacted = {
      byEntity: `回调 https://hooks.example.test/search?q=${H}&x=1 已登记`,
      mixed: `检索 https://hooks.example.test/search?q=${H}&x=1`,
      byEncodedId: `转发 https://hooks.example.test/hook?bot=&q=${H}`,
    };

    const { details: shown, entityIds } = await listedRows(u1(), rowIds);
    assert.equal(shown.get(rows.hiddenByEntity.id), redacted.byEntity, "对象 id 归属隐藏 Bot：逐字节编码名整段脱敏");
    assert.equal(shown.get(rows.hiddenMixedByOperator.id), redacted.mixed, "操作人归属隐藏 Bot：混合编码（小写十六进制）名整段脱敏");
    assert.equal(shown.get(rows.hiddenByEncodedId.id), redacted.byEncodedId, "详情里编码形态的 Bot id：整段抹除且计入行归属");
    assert.equal(shown.get(rows.visibleEncoded.id), rows.visibleEncoded.detail, "可见同名 Bot 的编码对照行原样保留");
    assert.equal(shown.get(rows.visiblePlain.id), rows.visiblePlain.detail, "可见同名 Bot 的明文对照行原样保留");
    assert.equal(entityIds.get(rows.hiddenByEntity.id), "", "对象 id 是隐藏 Bot：裸 id 抹除");
    const exposed = JSON.stringify([...shown.values(), ...entityIds.values()]);
    for (const secret of [hidden.id, hidden.virtualUserId, pct(hidden.id)]) assert.equal(exposed.includes(secret), false, `不得出现 ${secret}`);
    for (const r of [rows.hiddenByEntity, rows.hiddenMixedByOperator, rows.hiddenByEncodedId]) assert.equal(/%[0-9A-F]/i.test(shown.get(r.id) ?? ""), false, "整段替换：不残留半截 %XX 字节");

    assert.deepEqual(await searched(u1(), ENC, rowIds), [rows.visibleEncoded.id], "q=编码串：只命中可见同名 Bot 的编码对照行");
    assert.deepEqual(await searched(u1(), ENC.toLowerCase(), rowIds), [rows.visibleEncoded.id], "不分大小写");
    assert.deepEqual(await searched(u1(), "N%6frth%53tar", rowIds), [], "q=混合编码串：隐藏行 0 命中");
    assert.deepEqual(await searched(u1(), "NorthStar", rowIds), [rows.visiblePlain.id], "q=明文：只命中可见同名 Bot 的明文对照行");
    for (const q of [hidden.id, pct(hidden.id)]) assert.deepEqual(await searched(u1(), q, rowIds), [], `q=${q}：0 命中`);
    // 列表与搜索同一投影：编码名换成占位后，按展示出来的占位文字能搜到（候选覆盖编码形态）
    assert.deepEqual(await searched(u1(), `search?q=${H}&x=1`, rowIds), sorted(rows.hiddenByEntity, rows.hiddenMixedByOperator));
    assert.deepEqual(await searched(u1(), `hook?bot=&q=${H}`, rowIds), [rows.hiddenByEncodedId.id], "抹除编码 id 后相邻拼出的展示文字可被搜到");

    // 无授权超管：两只同名 Bot 对他都是无权 Bot，明文 / 编码 / 混合编码一律脱敏
    const admin = await listed(u4(), rowIds);
    for (const r of [rows.hiddenByEntity, rows.visibleEncoded, rows.visiblePlain]) assert.equal(admin.get(r.id), redacted.byEntity);
    assert.equal(admin.get(rows.hiddenMixedByOperator.id), redacted.mixed);
    assert.equal(admin.get(rows.hiddenByEncodedId.id), redacted.byEncodedId);
    for (const q of [ENC, "NorthStar", "N%6frth%53tar"]) assert.deepEqual(await searched(u4(), q, rowIds), [], `超管 q=${q} 0 命中`);
  });

  it("未归属行里的隐藏 / 已删除 Bot 编码名（逐字节、混合小写、嵌套 URL 的二重编码、query 里的 + 与 %20）全部脱敏；非法 / 不完整的 % 序列原样保留", async () => {
    const polaris = await mkBot("U2", `Polaris${suffix}`);
    const vega = await mkBot("U2", `Vega Prime${suffix}`);
    const inner = `https://hooks.example.test/bots/${pct(polaris.name)}`;
    const rows = {
      full: await mk("project", ids.project, `下载 https://hooks.example.test/bots/${pct(polaris.name)}/notify 完成`),
      mixed: await mk("project", ids.project, `检索 https://hooks.example.test/search?q=${mixLower(polaris.name)}&page=2`),
      nested: await mk("project", ids.project, `跳转 https://sso.example.test/login?next=${encodeURIComponent(inner)}`),
      plus: await mk("project", ids.project, `检索 https://hooks.example.test/search?who=${vega.name.replace(/ /g, "+")}&x=1`),
      pct20: await mk("project", ids.project, `检索 https://hooks.example.test/search?who=${encodeURIComponent(vega.name)}&x=1`),
      broken: await mk("project", ids.project, "进度 100% 完成，残缺编码 %E5%B2、%ZZ、%F0%9F 与 %C3%28 原样保留"),
    };
    const rowIds = Object.values(rows).map((r) => r.id);
    const expected: Record<keyof typeof rows, string> = {
      full: `下载 https://hooks.example.test/bots/${H}/notify 完成`,
      mixed: `检索 https://hooks.example.test/search?q=${H}&page=2`,
      nested: `跳转 https://sso.example.test/login?next=${encodeURIComponent("https://hooks.example.test/bots/")}${H}`,
      plus: `检索 https://hooks.example.test/search?who=${H}&x=1`,
      pct20: `检索 https://hooks.example.test/search?who=${H}&x=1`,
      broken: rows.broken.detail!,
    };
    const secrets = [polaris.name, vega.name, pct(polaris.name), mixLower(polaris.name), encodeURIComponent(inner), encodeURIComponent(vega.name), vega.name.replace(/ /g, "+")];

    const assertRedacted = async (label: string, viewer: OrcaActor) => {
      const shown = await listed(viewer, rowIds);
      for (const key of Object.keys(rows) as (keyof typeof rows)[]) assert.equal(shown.get(rows[key].id), expected[key], `${label}：${key}`);
      for (const q of secrets) assert.deepEqual(await searched(viewer, q, rowIds), [], `${label}：q=${q} 0 命中`);
      assert.deepEqual(await searched(viewer, `/bots/${H}/notify`, rowIds), [rows.full.id], `${label}：按展示文字命中`);
      assert.deepEqual(await searched(viewer, `who=${H}&x=1`, rowIds), sorted(rows.plus, rows.pct20), `${label}：按展示文字命中 + / %20 两种形态`);
      assert.deepEqual(await searched(viewer, "%E5%B2、%ZZ", rowIds), [rows.broken.id], `${label}：非法序列原样可搜`);
    };

    await assertRedacted("存活隐藏 Bot · U1", u1());
    const owner = await listed(u2(), rowIds);
    for (const r of Object.values(rows)) assert.equal(owner.get(r.id), r.detail, "所有者看到原文");
    assert.deepEqual(await searched(u2(), pct(polaris.name), rowIds), [rows.full.id], "所有者按编码串命中");

    await db.orcaBot.delete({ where: { id: polaris.id } });
    await db.orcaBot.delete({ where: { id: vega.id } });
    for (const [label, viewer] of [["已删除 · U1", u1()], ["已删除 · 原所有者 U2", u2()], ["已删除 · 无授权超管 U4", u4()]] as const) await assertRedacted(label, viewer);
  });
});

describe("R5-M1 解码器边界（纯上下文）", () => {
  it("非法 / 超长 / 代理区 / 越界的 % 序列原样保留且绝不抛错；四层编码、表情符号、C++ 名称照常命中；单个 ASCII 名称在原串或解码后出现的 URL 里不替换；编码形态的 Bot id 整段抹除", async () => {
    const botId = "bot_r5_probe_00000001";
    const hidden: HiddenBotIdentity[] = [
      { botId, name: "NorthStar", virtualUserId: null },
      { botId: "bot_r5_probe_00000002", name: "C++Bot", virtualUserId: null },
      { botId: "bot_r5_probe_00000003", name: "x", virtualUserId: null },
      { botId: "bot_r5_probe_00000004", name: "😀Bot", virtualUserId: null },
      { botId: "bot_r5_probe_00000005", name: "岚", virtualUserId: null },
    ];
    const ctx: AuditRedactionContext = {
      hidden,
      names: ["NorthStar", "C++Bot", "😀Bot", "岚", "x"],
      visibleBots: [{ id: "v1", name: "小岚" }, { id: "v2", name: "North Star Pro" }],
      deletedNames: ["岚"],
      visibleNames: ["North Star Pro", "小岚"],
    };
    const cases: [string, string][] = [
      ["残缺 %E5%B2、%ZZ、超长 %C0%80、代理区 %ED%A0%80、越界 %F4%90%80%80 与 100% 原样保留", ""],
      ["q=%C3%28NorthStar", `q=%C3%28${H}`],
      ["q=old%FFNorthStar", `q=old%FF${H}`],
      ["q=old%41NorthStar", ""],
      ["%2525254E%25256F%252572%252574%252568%252553%252574%252561%252572 已归档", `${H} 已归档`],
      ["表情 %F0%9F%98%80Bot 上线", `表情 ${H} 上线`],
      ["q=C%2B%2BBot&page=1 与 C++Bot", `q=${H}&page=1 与 ${H}`],
      ["https://e.test/x/%78?x=1 与 x 同步", `https://e.test/x/%78?x=1 与 ${H} 同步`],
      ["next=https%3A%2F%2Fe.test%2Fx", ""],
      ["?who=North+Star+Pro&q=%E5%B0%8F%E5%B2%9A 与 %E5%B2%9A", `?who=North+Star+Pro&q=%E5%B0%8F%E5%B2%9A 与 ${H}`],
      [`id ${pct(botId)} 已同步`, "id  已同步"],
    ];
    const rows = cases.map(([detail], i) => ({ id: `r5-probe-${i}`, entityType: "project", entityId: "p", detail, userId: null }));
    const out = await redactAuditDetailsForViewer(db, u1(), rows, ctx);
    cases.forEach(([detail, expected], i) => assert.equal(out[i].detail, expected || detail, detail));
  });
});

describe("R5-M2 可见 Bot 名称的 URL 编码形态在同一份解码文本上先算保护区间：不被已删除 Bot 的更短旧名拆坏", () => {
  it("可见「小岚」的 %XX / 小写 / 混合 / 二重编码原样保留且 q 命中 1；单独出现的已删除旧名「岚」的编码形态整段脱敏且 q 0 命中", async () => {
    const lan = await mkBot("U1", "小岚");
    const odd = await mkBot("U2", `R5Odd${suffix}`);
    await db.auditLog.create({ data: { entityType: ORCA_BOT_RENAME_AUDIT, entityId: odd.id, action: "rename", detail: botRenameAuditDetail("岚", odd.name) } });
    await db.orcaBot.delete({ where: { id: odd.id } });
    const rows = {
      visibleEnc: await mk("project", ids.project, "下载 https://hooks.example.test/bots/%E5%B0%8F%E5%B2%9A/notify?who=%e5%b0%8f%e5%b2%9a 完成"),
      visibleMixed: await mk("project", ids.project, "转交 https://hooks.example.test/bots/%E5%B0%8F岚/inbox"),
      visibleDouble: await mk("project", ids.project, "回跳 https://sso.example.test/login?next=%2Fbots%2F%25E5%25B0%258F%25E5%25B2%259A"),
      standaloneEnc: await mk("project", ids.project, "下载 https://hooks.example.test/bots/%E5%B2%9A/notify 完成"),
      standaloneDouble: await mk("project", ids.project, "回跳 https://sso.example.test/login?next=%2Fbots%2F%25E5%25B2%259A"),
      both: await mk("project", ids.project, "小岚与 https://hooks.example.test/a/%E5%B0%8F%E5%B2%9A/b/%E5%B2%9A 交接，岚已确认"),
    };
    const rowIds = Object.values(rows).map((r) => r.id);
    const shown = await listed(u1(), rowIds);
    for (const r of [rows.visibleEnc, rows.visibleMixed, rows.visibleDouble]) assert.equal(shown.get(r.id), r.detail, "可见 Bot 的编码名完整保留");
    assert.equal(shown.get(rows.standaloneEnc.id), `下载 https://hooks.example.test/bots/${H}/notify 完成`, "单独出现的已删除旧名编码形态整段脱敏");
    assert.equal(shown.get(rows.standaloneDouble.id), `回跳 https://sso.example.test/login?next=%2Fbots%2F${H}`, "二重编码同样整段脱敏，不残留半截 %25XX");
    assert.equal(shown.get(rows.both.id), `小岚与 https://hooks.example.test/a/%E5%B0%8F%E5%B2%9A/b/${H} 交接，${H}已确认`);

    assert.deepEqual(await searched(u1(), "%E5%B0%8F%E5%B2%9A", rowIds), sorted(rows.visibleEnc, rows.both), "q=可见 Bot 编码名：命中 1（含小写编码的同一行）");
    assert.deepEqual(await searched(u1(), "%E5%B0%8F%E5%B2%9A", [rows.visibleEnc.id]), [rows.visibleEnc.id]);
    assert.deepEqual(await searched(u1(), "%E5%B0%8F岚", rowIds), [rows.visibleMixed.id]);
    assert.deepEqual(await searched(u1(), "%25E5%25B0%258F%25E5%25B2%259A", rowIds), [rows.visibleDouble.id]);
    for (const q of ["%E5%B2%9A", "%e5%b2%9a", "%25E5%25B2%259A"]) {
      assert.deepEqual(await searched(u1(), q, [rows.standaloneEnc.id, rows.standaloneDouble.id]), [], `q=${q}：单独出现的已删除旧名 0 命中`);
    }
    assert.deepEqual(await searched(u1(), `/bots/${H}/notify`, rowIds), [rows.standaloneEnc.id], "按展示文字命中");

    // 无授权超管：「小岚」对他也是无权 Bot，编码名整段换成占位（不是只换掉其中的「岚」）
    const admin = await listed(u4(), rowIds);
    assert.equal(admin.get(rows.visibleEnc.id), `下载 https://hooks.example.test/bots/${H}/notify?who=${H} 完成`);
    assert.equal(admin.get(rows.visibleMixed.id), `转交 https://hooks.example.test/bots/${H}/inbox`);
    assert.deepEqual(await searched(u4(), "%E5%B0%8F%E5%B2%9A", rowIds), [], "超管 q=编码名 0 命中");
    await db.orcaBot.delete({ where: { id: lan.id } });
  });
});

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

  it("非 ASCII 隐藏 Bot 名在隐藏行中脱敏后 q=ülna / ÜLNA 均 0 命中，按占位展示文字可搜到（大小写不同的行同样进候选）；所有者照常命中", async () => {
    const name = `ÜLNA${suffix.toUpperCase()}`;
    const bot = await mkBot("U2", name);
    const rows = {
      upper: await mk("project", ids.project, `${name} 已确认上线`),
      lower: await mk("project", ids.project, `${name.toLowerCase()} 已确认上线`),
      url: await mk("project", ids.project, `回调 https://hooks.example.test/bots/${encodeURIComponent(name.toLowerCase())}/notify`),
    };
    const rowIds = Object.values(rows).map((r) => r.id);
    const shown = await listed(u1(), rowIds);
    for (const r of [rows.upper, rows.lower]) assert.equal(shown.get(r.id), `${H} 已确认上线`);
    assert.equal(shown.get(rows.url.id), `回调 https://hooks.example.test/bots/${H}/notify`);
    for (const q of [name, name.toLowerCase(), `Ülna${suffix}`, encodeURIComponent(name.toLowerCase())]) assert.deepEqual(await searched(u1(), q, rowIds), [], `q=${q}：0 命中`);
    assert.deepEqual(await searched(u1(), `${H} 已确认上线`, rowIds), sorted(rows.upper, rows.lower), "按占位展示文字命中：小写变体的行同样进候选");
    assert.deepEqual(await searched(u2(), name.toLowerCase(), rowIds), sorted(rows.upper, rows.lower), "所有者按小写命中原文");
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

  it("任务动态槽位（无留痕的旧动态）按非 ASCII 大小写找回隐藏 Bot：「将任务指派给 ÖRSTED…」对无权查看者替换为占位，对所有者原样保留", async () => {
    const name = `ÖRSTED${suffix.toUpperCase()}`;
    await mkBot("U2", name);
    const task = await db.task.create({ data: { projectId: ids.project, no: 7000 + Math.floor(Math.random() * 999), title: `R5 槽位-${suffix}`, reporterId: ids.U1, status: "TODO" } });
    const row = await mk("task", task.id, `将任务指派给 ${name}`);
    assert.equal((await listed(u1(), [row.id])).get(row.id), `将任务指派给 ${H}`, "无权查看者：槽位整体换成占位");
    assert.deepEqual(await searched(u1(), name.toLowerCase(), [row.id]), [], "q=小写名称 0 命中");
    assert.equal((await listed(u2(), [row.id])).get(row.id), row.detail, "所有者看到原文");
  });
});

describe("R5-Minor 1,100 存活隐藏 Bot + 1,100 已删除 Bot：审计列表与 q 搜索分批查询（不触发 SQLite 999 绑定参数 / 1000 表达式深度上限）", () => {
  it("列表脱敏与 q 搜索结果正确", async () => {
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
        oldEncoded: await mk("project", ids.project, `回调 https://hooks.example.test/bots/${pct(old)}/notify`),
        plain: await mk("project", ids.project, `R5 批量巡检 ${suffix} 完成`),
      };
      const rowIds = Object.values(rows).map((r) => r.id);
      for (const viewer of [u1(), u4()]) {
        const shown = await listed(viewer, rowIds);
        assert.equal(shown.get(rows.live.id), `${H} 已交付周报`);
        assert.equal(shown.get(rows.deleted.id), `交给 ${H} 复核`);
        assert.equal(shown.get(rows.oldEncoded.id), `回调 https://hooks.example.test/bots/${H}/notify`);
        assert.equal(shown.get(rows.plain.id), rows.plain.detail);
        for (const q of [live, deleted, old, pct(old)]) assert.deepEqual(await searched(viewer, q, rowIds), [], `q=${q} 0 命中`);
        assert.deepEqual(await searched(viewer, `${H} 已交付周报`, rowIds), [rows.live.id], "关键字与占位文字重叠：几千个候选条件分批查询");
        assert.deepEqual(await searched(viewer, `/bots/${H}/notify`, rowIds), [rows.oldEncoded.id]);
        assert.deepEqual(await searched(viewer, `批量巡检 ${suffix}`, rowIds), [rows.plain.id]);
        assert.deepEqual(await searched(viewer, "ülna-无此行", rowIds), [], "非 ASCII 关键字走逐批扫描");
      }
    } finally {
      await db.orcaBot.deleteMany({ where: { botKey: { startsWith: `r5-Live-${suffix}-` } } });
    }
  });
});
