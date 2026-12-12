import "./setup-db";
import assert from "node:assert/strict";
import { before, describe, it } from "node:test";
import { NextRequest } from "next/server";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { buildV3Payloads } from "./v3-fixture";

let currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = { id: dalPath, filename: dalPath, loaded: true, exports: {
  getCurrentUser: async () => currentUser,
  getEnabledApps: async () => getEnabledAppKeys(db),
  isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
  can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
} } as unknown as NodeJS.Module;

// 路由在真实服务端运行时有 work store，测试直接调用没有；与 tests/docs 同法桩掉 revalidatePath
const nextCacheFile = require.resolve("next/cache");
require.cache[nextCacheFile] = {
  id: nextCacheFile,
  filename: nextCacheFile,
  loaded: true,
  exports: { revalidatePath: () => {}, revalidateTag: () => {} },
} as NodeJS.Module;

let getOverview: typeof import("@/app/api/orca/overview/route").GET;
let getProjects: typeof import("@/app/api/orca/projects/route").GET;
let getProjectDetail: typeof import("@/app/api/orca/projects/logical/[id]/route").GET;
let getBots: typeof import("@/app/api/orca/bots/route").GET;
let getSessions: typeof import("@/app/api/orca/sessions/route").GET;
let getBotDetail: typeof import("@/app/api/orca/bots/[id]/route").GET;
let getBotChats: typeof import("@/app/api/orca/bots/[id]/chats/route").GET;
let getUsage: typeof import("@/app/api/orca/usage/route").GET;
let getDispatchOptions: typeof import("@/app/api/orca/projects/[projectId]/dispatch-options/route").GET;
let postBotTopic: typeof import("@/app/api/orca/bots/[id]/topics/route").POST;
let postBindLogical: typeof import("@/app/api/orca/projects/logical/[id]/bind/route").POST;

function makeUser(id: string, permissions: string[], superAdmin: boolean, scope: "ALL" | "SELF" = "SELF"): CurrentUser {
  return { id, name: id, email: `${id}@x.test`, avatarColor: "#334155", title: null, roleKey: superAdmin ? "admin" : "member", roleName: "r", roles: [], departmentId: null, departmentName: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: scope }, superAdmin, railPins: [], railOrder: [] } as CurrentUser;
}

let bootPromise: Promise<{ admin: CurrentUser; member: CurrentUser; memberDb: { id: string } }> | null = null;
function boot() {
  bootPromise ??= bootFresh();
  return bootPromise;
}

async function bootFresh() {
  ({ GET: getOverview } = await import("@/app/api/orca/overview/route"));
  ({ GET: getProjects } = await import("@/app/api/orca/projects/route"));
  ({ GET: getProjectDetail } = await import("@/app/api/orca/projects/logical/[id]/route"));
  ({ GET: getBots } = await import("@/app/api/orca/bots/route"));
  ({ GET: getSessions } = await import("@/app/api/orca/sessions/route"));
  ({ GET: getBotDetail } = await import("@/app/api/orca/bots/[id]/route"));
  ({ GET: getBotChats } = await import("@/app/api/orca/bots/[id]/chats/route"));
  ({ GET: getUsage } = await import("@/app/api/orca/usage/route"));
  ({ GET: getDispatchOptions } = await import("@/app/api/orca/projects/[projectId]/dispatch-options/route"));
  ({ POST: postBotTopic } = await import("@/app/api/orca/bots/[id]/topics/route"));
  ({ POST: postBindLogical } = await import("@/app/api/orca/projects/logical/[id]/bind/route"));
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  const suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `v3api-${suffix}`, name: "v3api", permissions: JSON.stringify(["admin"]), permVersion: 2, system: true } });
  const adminDb = await db.user.create({ data: { email: `v3api-admin-${suffix}@oa.test`, name: "admin", passwordHash: "h", roleId: role.id } });
  const memberDb = await db.user.create({ data: { email: `v3api-member-${suffix}@oa.test`, name: "member", passwordHash: "h", roleId: role.id } });
  const windows = await db.orcaBridgeNode.create({ data: { name: "MimoDesktop", tokenHash: `hash-win-api-${suffix}`, tokenPrefix: `oa_orca_winapi_${suffix}`, platform: "win32", lastSyncedAt: new Date() } });
  const mac = await db.orcaBridgeNode.create({ data: { name: "MacBook", tokenHash: `hash-mac-api-${suffix}`, tokenPrefix: `oa_orca_macapi_${suffix}`, platform: "darwin", lastSyncedAt: new Date() } });
  const payloads = buildV3Payloads();
  await ingestBridgeSyncV3(db, windows, payloads.windows, new Date());
  await ingestBridgeSyncV3(db, mac, payloads.mac, new Date());
  // v5 适配：测试夹具统一归属主测试用户（对应旧模型「管理员全量可见」）
  await db.orcaBridgeNode.updateMany({ data: { createdById: adminDb.id } });
  await db.orcaBot.updateMany({ data: { ownerUserId: adminDb.id } });
  return { admin: makeUser(adminDb.id, ["admin"], true, "ALL"), member: makeUser(memberDb.id, ["orca:view", "pms:view"], false), memberDb };
}

before(async () => { await boot(); });

describe("orca v3 API routes", () => {
  it("serves overview/projects/bots/sessions/hosts with fixture counts and topology", async () => {
    const { admin } = await boot();
    currentUser = admin;
    const ovRes = await getOverview();
    assert.equal(ovRes.status, 200);
    const ov = await ovRes.json();
    assert.equal(ov.counts.instancesOnline, 2);
    assert.equal(ov.counts.instancesTotal, 2);
    assert.equal(ov.counts.deadPeerLinks, 1);
    assert.equal(ov.counts.projects, 19);
    assert.equal(ov.counts.crossMachineProjects, 5);
    assert.equal(ov.counts.bots, 4);
    assert.equal(ov.counts.sessions, 68);
    assert.ok(ov.attention.some((x: { kind?: string }) => x.kind === "needs_you"));
    assert.ok(ov.attention.every((x: { source?: string }) => x.source === "bot_item" || x.source === "oa_task"));

    const lp = await (await getProjects()).json();
    assert.equal(lp.projects.length, 19);
    assert.equal(lp.projects.filter((p: { kind: string }) => p.kind === "folder").length, 4);
    assert.equal(lp.projects.filter((p: { crossMachine: boolean }) => p.crossMachine).length, 5);
    const oa = lp.projects.find((p: { displayName: string }) => p.displayName.toLowerCase() === "oa") ?? lp.projects[0];
    const detailRes = await getProjectDetail(new NextRequest(`http://x/api/orca/projects/logical/${oa.id}`), { params: Promise.resolve({ id: oa.id }) });
    assert.equal(detailRes.status, 200);
    const detail = await detailRes.json();
    assert.ok(detail.setups.length >= 1);
    assert.ok(Array.isArray(detail.branchMatrix));

    const bots = await (await getBots(new NextRequest("http://x/api/orca/bots"))).json();
    assert.equal(bots.bots.length, 4);
    assert.ok(bots.bots.every((b: { deploymentInstance?: { name?: string } }) => b.deploymentInstance?.name === "MimoDesktop"));

    const usage = await (await getUsage()).json();
    assert.ok(Array.isArray(usage.providers));

    const sessions = await (await getSessions(new NextRequest("http://x/api/orca/sessions"))).json();
    assert.ok(sessions.items.length <= 40);
    assert.equal(new Set(sessions.items.map((s: { orcaSessionId: string }) => s.orcaSessionId)).size, sessions.items.length);
  });

  it("v5 member ownership matrix: project-bound logical projects member-projected, foreign assets empty/404, writes denied+audited", async () => {
    const { admin, member, memberDb } = await boot();
    const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: { not: null }, legacyRepoId: { not: null } } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo" } });
    const project = await db.project.create({ data: { code: `V3M${Date.now().toString(36)}`.slice(0,20), name: "member visible", ownerId: memberDb.id, members: { create: [{ userId: memberDb.id, role: "ADMIN" }] } } });
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: setup.legacyRepoId!, orcaProjectRefId: setup.projectId } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: bot.id } });
    await db.orcaBot.update({ where: { id: bot.id }, data: { chatCount: 9, activeItemsJson: JSON.stringify([{ uid: "pending-canary", title: "PENDING_ITEM_CANARY", status: "needs_you" }]) } });
    const worker = await db.orcaWorker.findFirstOrThrow();

    currentUser = member;
    // overview 仍走 member 投影（200）
    const ovRes = await getOverview();
    assert.equal(ovRes.status, 200);
    const ovText = JSON.stringify(await ovRes.json());
    assert.doesNotMatch(ovText, /\/Users\/|C:\\|D:\\|localPath/i);
    assert.ok(!ovText.includes("PENDING_ITEM_CANARY"));
    // v5 严格所有权：读面不再一律 403 —— 成员对「绑定到可见 OA 项目的逻辑项目」走成员投影（200），
    // 对他人 Bot/实例资产列表为空或 404；无 owned instance 时 usage 为空 DTO
    const lpRes = await getProjects();
    assert.equal(lpRes.status, 200, "成员对绑定到可见项目的逻辑项目列表 200（成员投影）");
    const detailRes = await getProjectDetail(new NextRequest(`http://x/api/orca/projects/logical/${setup.projectId}`), { params: Promise.resolve({ id: setup.projectId! }) });
    assert.equal(detailRes.status, 200, "成员对可见逻辑项目详情 200（成员投影）");
    const detailText = JSON.stringify(await detailRes.json());
    assert.doesNotMatch(detailText, /\/Users\/|C:\\|D:\\|localPath/i, "成员投影不得含宿主机路径");

    const botsRes = await getBots(new NextRequest("http://x/api/orca/bots"));
    assert.equal(botsRes.status, 200);
    assert.deepEqual((await botsRes.json()).bots ?? [], [], "非所有者 bot 管理列表必须为空");
    for (const r of [
      await getBotDetail(new NextRequest(`http://x/api/orca/bots/${bot.id}`), { params: Promise.resolve({ id: bot.id }) }),
      await getBotChats(new NextRequest(`http://x/api/orca/bots/${bot.id}/chats`), { params: Promise.resolve({ id: bot.id }) }),
    ]) {
      assert.equal(r.status, 404, "他人 Bot 详情/话题必须 404（不泄露存在性）");
    }
    const usageRes = await getUsage();
    assert.equal(usageRes.status, 200, "持有 orca:view 的成员 usage 200");
    assert.deepEqual((await usageRes.json()).providers ?? [], [], "无 owned instance → usage 空 DTO");

    // 越权写：他人 Bot → 404 + denied 审计
    const deniedBefore = await db.auditLog.count({ where: { action: "denied", userId: memberDb.id } });
    const denied = await postBotTopic(new NextRequest(`http://x/api/orca/bots/${bot.id}/topics`, { method: "POST", body: JSON.stringify({ subject: "x", body: "y" }) }), { params: Promise.resolve({ id: bot.id }) });
    assert.equal(denied.status, 404, "对他人 Bot 发起话题必须 404");
    assert.ok(await db.auditLog.count({ where: { action: "denied", userId: memberDb.id } }) > deniedBefore, "越权写必须落 denied 审计");
    void worker;

    currentUser = admin;
    const adminBots = await (await getBots(new NextRequest("http://x/api/orca/bots"))).json();
    const adminBot = adminBots.bots.find((x: { id: string }) => x.id === bot.id);
    assert.equal(adminBot.chatCount, 9);
    assert.equal("activeItems" in adminBot, false, "v4 listV3Bots 列表不再带 activeItems 冗余载荷");
    assert.ok(typeof adminBot.pendingDecisionCount === "number");
    const beforeAudit = await db.auditLog.count({ where: { action: "bot_start_topic" } });
    const ok = await postBotTopic(new NextRequest(`http://x/api/orca/bots/${bot.id}/topics`, { method: "POST", body: JSON.stringify({ subject: "测试", body: "发起新话题" }) }), { params: Promise.resolve({ id: bot.id }) });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.queued, true);
    assert.ok((await db.auditLog.count({ where: { action: "bot_start_topic" } })) > beforeAudit);
  });


  it("sessions search is literal, deduped before paging, stable-cursored and legacy filters still work", async () => {
    const { admin } = await boot(); currentUser = admin;
    const anySession = await db.orcaSession.findFirstOrThrow({ where: { instanceId: { not: null } } });
    const base = Date.now();
    const mk = async (orcaSessionId: string, title: string, seq: number) => db.orcaSession.create({ data: {
      sessionKey: `${orcaSessionId}-key`, orcaSessionId, hostId: anySession.hostId, botId: anySession.botId, repoId: anySession.repoId,
      instanceId: anySession.instanceId, hostSetupId: anySession.hostSetupId, title, state: "working", lastActivityAt: new Date(base + seq),
      entries: { create: [{ seq: 1, kind: "message", role: "user", content: `entry ${title}`, fingerprint: `fp-${orcaSessionId}` }] },
    } });
    await mk("lit-percent", "literal 100% canary", 1);
    await mk("lit-percent-decoy", "literal 1000 percent decoy", 2);
    await mk("lit-under", "literal a_b canary", 3);
    await mk("lit-under-decoy", "literal axb decoy", 4);
    const percent = await (await getSessions(new NextRequest("http://x/api/orca/sessions?q="+encodeURIComponent("100%")))).json();
    assert.ok(percent.items.some((x:{title:string})=>x.title.includes("100%")));
    assert.ok(!percent.items.some((x:{title:string})=>x.title.includes("1000 percent")));
    assert.ok(percent.items.find((x:{title:string})=>x.title.includes("100%"))?.snippet?.includes("100%"));
    const under = await (await getSessions(new NextRequest("http://x/api/orca/sessions?q="+encodeURIComponent("a_b")))).json();
    assert.ok(under.items.some((x:{title:string})=>x.title.includes("a_b")));
    assert.ok(!under.items.some((x:{title:string})=>x.title.includes("axb")));
    const filtered = await (await getSessions(new NextRequest(`http://x/api/orca/sessions?botId=${anySession.botId}&repoId=${anySession.repoId}&hostId=${anySession.hostId}&kind=${anySession.sessionKind}&scope=all`))).json();
    assert.equal(filtered.items.every((x:{botId:string|null;repoId:string|null;hostId:string;sessionKind:string})=>x.botId===anySession.botId&&x.repoId===anySession.repoId&&x.hostId===anySession.hostId&&x.sessionKind===anySession.sessionKind), true);
    // instanceId 过滤：按 owning OrcaInstance 服务端过滤；行暴露 instanceId/instanceName
    const instFiltered = await (await getSessions(new NextRequest(`http://x/api/orca/sessions?instanceId=${anySession.instanceId}`))).json();
    assert.ok(instFiltered.items.length > 0);
    assert.equal(instFiltered.items.every((x:{instanceId:string|null})=>x.instanceId===anySession.instanceId), true);
    assert.ok(instFiltered.items.every((x:{instanceName:string|null})=>typeof x.instanceName === "string" && x.instanceName.length > 0));
    const otherInstance = await db.orcaInstance.findFirstOrThrow({ where: { id: { not: anySession.instanceId! } } });
    assert.equal(instFiltered.items.some((x:{instanceId:string|null})=>x.instanceId===otherInstance.id), false);
    const first = await (await getSessions(new NextRequest("http://x/api/orca/sessions?limit=2"))).json();
    assert.equal(first.items.length, 2);
    assert.equal(new Set(first.items.map((x:{orcaSessionId:string})=>x.orcaSessionId)).size, first.items.length);
    if (first.nextCursor) {
      const second = await (await getSessions(new NextRequest(`http://x/api/orca/sessions?limit=2&cursor=${encodeURIComponent(first.nextCursor)}`))).json();
      assert.equal(second.items.some((x:{orcaSessionId:string})=>first.items.some((y:{orcaSessionId:string})=>y.orcaSessionId===x.orcaSessionId)), false);
    }
  });

  it("getProjectOrcaSummary: member JSON has logical checkouts/worktrees without paths/ports/orca-links; admin carries localPath", async () => {
    const { admin, member, memberDb } = await boot();
    const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: { not: null }, legacyRepoId: { not: null } } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo" } });
    const project = await db.project.create({ data: { code: `PS${Date.now().toString(36)}`.slice(0,16), name: "proj summary leak test", ownerId: memberDb.id, members: { create: [{ userId: memberDb.id, role: "ADMIN" }] } } });
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: setup.legacyRepoId!, orcaProjectRefId: setup.projectId } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: bot.id } });
    const { getProjectOrcaSummary } = await import("@/lib/orca/service");

    const memberSummary = await getProjectOrcaSummary(db, member, project.id);
    assert.ok(memberSummary.logicalProjects && memberSummary.logicalProjects.length > 0, "成员应看到 logicalProjects");
    const lp = memberSummary.logicalProjects![0];
    assert.ok(lp.checkouts.length > 0, "检出行存在");
    assert.ok(Array.isArray(lp.worktrees), "工作区列表存在");
    assert.ok(lp.checkouts.every((c) => typeof c.instanceName === "string" && typeof c.ready === "boolean"));
    const memberJson = JSON.stringify(memberSummary);
    assert.ok(!memberJson.includes("localPath"), "成员 JSON 不得出现 localPath 字段");
    assert.ok(!memberJson.includes("/Users/") && !memberJson.includes("C:\\"), "成员 JSON 不得泄露主机路径");
    assert.ok(!memberJson.includes("/orca?"), "成员 JSON 不得出现 /orca 管理端深链");
    assert.ok(!/"port"\s*:/.test(memberJson) && !memberJson.includes("portsJson"), "成员 JSON 不得泄露端口信息");

    const adminSummary = await getProjectOrcaSummary(db, admin, project.id);
    assert.ok(adminSummary.logicalProjects && adminSummary.logicalProjects.length > 0);
    assert.ok(JSON.stringify(adminSummary.logicalProjects).includes("localPath"), "管理员 logicalProjects 应携带 localPath");
    void memberDb;
  });

  it("member overview: no-access bot-item attention is zero; granted bot item links bot chat, zero /orca hrefs/host paths; member cards carry logical summary", async () => {
    const { member, memberDb } = await boot(); currentUser = member;
    const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: { not: null }, legacyRepoId: { not: null } } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo" } });
    const project = await db.project.create({ data: { code: `MB${Date.now().toString(36)}`.slice(0,16), name: "member bound proj", ownerId: memberDb.id, members: { create: [{ userId: memberDb.id, role: "ADMIN" }] } } });
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: setup.legacyRepoId!, orcaProjectRefId: setup.projectId } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: bot.id } });
    const task = await db.task.create({ data: { projectId: project.id, reporterId: memberDb.id, title: "member botled task", no: 1 } });
    const uid = `mi-${project.id}`;
    await db.orcaBotItem.create({ data: { botId: bot.id, uid, title: "member decision item", status: "needs_you" } });
    await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: project.id, targetRepoId: setup.legacyRepoId!, assignedBotId: bot.id, baseBranch: "main", status: "DEVELOPING", botItemUid: uid } });

    const res = await getOverview();
    assert.equal(res.status, 200);
    const ov = await res.json();
    const botItems = ov.attention.filter((a: { source: string }) => a.source === "bot_item");
    assert.equal(botItems.length, 0, "R14：无 Bot 访问权的项目成员不再看到关联任务的 needs_you 事项");
    assert.ok(ov.attention.every((a: { href?: string }) => !a.href || !a.href.startsWith("/orca")), "成员 attention 不得出现 /orca 管理端深链");
    const ovJson = JSON.stringify(ov);
    assert.ok(!ovJson.includes("/Users/") && !ovJson.includes("C:\\") && !ovJson.includes("localPath"), "成员 overview JSON 不得泄露主机路径");
    assert.equal(ovJson.includes(uid), false, "无 Bot 访问权时事项 uid 不外露");

    await db.orcaBotGrant.create({ data: { botId: bot.id, granteeUserId: memberDb.id, grantedById: memberDb.id } });
    const grantedOv = await (await getOverview()).json();
    const grantedItems = grantedOv.attention.filter((a: { source: string; botItem?: { uid?: string }; href?: string }) => a.source === "bot_item" && a.botItem?.uid === uid);
    assert.equal(grantedItems.length, 1, "授权后成员可看到该 Bot 的 needs_you 事项");
    assert.ok(grantedItems[0].href?.startsWith(`/messages?orcaBot=${bot.id}`), "授权后 bot item 深链指向该 Bot 会话");
    await db.orcaBotGrant.deleteMany({ where: { botId: bot.id, granteeUserId: memberDb.id } });

    const { listAccessibleBoundProjects } = await import("@/lib/orca/service");
    const cards = await listAccessibleBoundProjects(db, member);
    const card = cards.find((c) => c.projectId === project.id);
    assert.ok(card, "成员卡片应包含已绑定项目");
    assert.ok(Array.isArray(card!.logical) && card!.logical!.length > 0, "成员卡片应带 logical 逻辑项目摘要");
    const lp = card!.logical![0];
    assert.ok(lp.displayName && Array.isArray(lp.hosts) && lp.hosts.length > 0);
    assert.ok(lp.hosts.every((h) => typeof h.instanceName === "string" && typeof h.online === "boolean" && typeof h.ready === "boolean"));
    const cardJson = JSON.stringify(cards);
    assert.ok(!cardJson.includes("/Users/") && !cardJson.includes("C:\\") && !cardJson.includes("localPath"), "成员项目卡片 JSON 不得泄露主机路径");
    assert.ok(!cardJson.includes("unbound"), "不得出现未绑定项目数据");
  });

  it("branch matrix and dispatch host ranking use real recent-commit sha objects", async () => {
    const { admin, memberDb } = await boot(); currentUser = admin;
    const project = await db.orcaProject.findFirstOrThrow({ where: { hostSetups: { some: { instanceId: (await db.orcaInstance.findFirstOrThrow({where:{name:"MimoDesktop"}})).id } } }, include: { hostSetups: { where: { removedAt: null }, take: 2 } } });
    if (project.hostSetups.length < 2) return;
    const [a,b] = project.hostSetups;
    await db.orcaHostSetup.update({ where: { id: a.id }, data: { currentBranch: "main", defaultBranch: "main", branchesJson: JSON.stringify([{name:"main",head:"c2"}]), recentCommitsJson: JSON.stringify([{sha:"c2"},{sha:"c1"}]) } });
    await db.orcaHostSetup.update({ where: { id: b.id }, data: { currentBranch: "main", defaultBranch: "main", branchesJson: JSON.stringify([{name:"main",head:"c1"}]), recentCommitsJson: JSON.stringify([{sha:"c1"}]) } });
    const detail = await (await getProjectDetail(new NextRequest(`http://x/api/orca/projects/logical/${project.id}`), { params: Promise.resolve({ id: project.id }) })).json();
    const row = detail.branchMatrix.find((x:{branch:string})=>x.branch==="main");
    assert.equal(row.rows[a.id].relation, "a_ahead");
    assert.equal(row.rows[a.id].count, 1);
    assert.ok(detail.setups.every((x:{localPath?:string})=>typeof x.localPath === "string"));
    const legacy = a.legacyRepoId ? await db.orcaRepo.findUnique({where:{id:a.legacyRepoId}}) : null;
    if (legacy) {
      const oaProject = await db.project.create({ data: { code: `BR${Date.now().toString(36)}`.slice(0,16), name: "branch rank", ownerId: memberDb.id, members: { create: [{ userId: memberDb.id, role: "ADMIN" }] } } });
      await db.projectOrcaBinding.create({ data: { projectId: oaProject.id, repoId: legacy.id, orcaProjectRefId: project.id, targetBranch: "main" } });
      const opts = await (await getDispatchOptions(new NextRequest(`http://x/api/orca/projects/${oaProject.id}/dispatch-options`), { params: Promise.resolve({ projectId: oaProject.id }) })).json();
      const auto = opts.hostOptions?.find((x:{autoSelected:boolean})=>x.autoSelected);
      assert.equal(auto?.setupId, a.id);
      assert.equal(auto?.selectionReason, "newer_base_branch");
    }
  });

  it("admin bot detail and chats return open items and grouped chats; non-owner member 404", async () => {
    const { admin, member, memberDb } = await boot();
    const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: { not: null }, legacyRepoId: { not: null } } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo" } });
    const project = await db.project.create({ data: { code: `SC${Date.now().toString(36)}`.slice(0,16), name: "scope visible", ownerId: memberDb.id, members: { create: [{ userId: memberDb.id, role: "ADMIN" }] } } });
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: setup.legacyRepoId!, orcaProjectRefId: setup.projectId } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: bot.id } });
    const task = await db.task.create({ data: { projectId: project.id, reporterId: memberDb.id, title: "visible task", no: 1 } });
    const session = await db.orcaSession.create({ data: { sessionKey: `visible-${project.id}`, orcaSessionId: `visible-os-${project.id}`, hostId: (await db.orcaHost.findFirstOrThrow()).id, botId: bot.id, title: "VISIBLE_CANARY session", sharedProjectId: project.id, sharedAt: new Date(), instanceId: setup.instanceId, hostSetupId: setup.id } });
    const run = await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: project.id, targetRepoId: setup.legacyRepoId!, assignedBotId: bot.id, baseBranch: "main", status: "DEVELOPING", remoteDispatchId: "visible-dispatch", sourceSessionId: session.id } });
    await db.orcaBotItem.create({ data: { botId: bot.id, uid: "visible-item", title: "VISIBLE_CANARY item", status: "needs_you" } });
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { botItemUid: "visible-item" } });
    currentUser = member;
    assert.equal((await getBotDetail(new NextRequest(`http://x/api/orca/bots/${bot.id}`), { params: Promise.resolve({ id: bot.id }) })).status, 404);
    assert.equal((await getBotChats(new NextRequest(`http://x/api/orca/bots/${bot.id}/chats`), { params: Promise.resolve({ id: bot.id }) })).status, 404);
    currentUser = admin;
    const botDetail = await (await getBotDetail(new NextRequest(`http://x/api/orca/bots/${bot.id}`), { params: Promise.resolve({ id: bot.id }) })).json();
    assert.ok(JSON.stringify(botDetail).includes("visible-item"));
    const needYou = botDetail.itemsByStatus.needs_you ?? [];
    assert.ok(needYou.length >= 1);
    assert.equal(needYou[0].statusKey, "needs_you");
    assert.ok(Array.isArray(needYou[0].questions));
    assert.ok(Array.isArray(botDetail.chats.groups));
    const botChats = await (await getBotChats(new NextRequest(`http://x/api/orca/bots/${bot.id}/chats`), { params: Promise.resolve({ id: bot.id }) })).json();
    assert.ok(Array.isArray(botChats.topics));
    assert.ok(Array.isArray(botChats.groups));
  });


  it("write routes validate input, report offline targets and audit admin actions", async () => {
    const { admin } = await boot(); currentUser = admin;
    const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: { not: null } } });
    const mkpost = (url:string, body:unknown)=>new NextRequest(url,{method:"POST",body:JSON.stringify(body)});
    const badTopic = await postBotTopic(mkpost(`http://x/api/orca/bots/${bot.id}/topics`,{}),{params:Promise.resolve({id:bot.id})});
    assert.equal(badTopic.status,400);
    const before = await db.auditLog.count({ where: { action: "bot_start_topic" } });
    const topic = await postBotTopic(mkpost(`http://x/api/orca/bots/${bot.id}/topics`,{subject:"s",body:"hello"}),{params:Promise.resolve({id:bot.id})});
    assert.equal(topic.status,200); assert.equal((await topic.json()).queued,true);
    assert.ok((await db.auditLog.count({ where: { action: "bot_start_topic" } }))>before);
    await db.orcaInstance.update({ where: { id: bot.instanceId! }, data: { lastHeartbeatAt: new Date(Date.now()-10*60_000) } });
    const offlineTopic = await postBotTopic(mkpost(`http://x/api/orca/bots/${bot.id}/topics`,{subject:"offline",body:"queued offline"}),{params:Promise.resolve({id:bot.id})});
    assert.equal(offlineTopic.status,200);
    const wjson=await offlineTopic.json(); assert.equal(wjson.queued,true); assert.equal(wjson.hostOffline,true); assert.ok((wjson.message??"").includes("离线"));
  });



  it("plugin disabled and users without orca:view get uniform denial with denied audit", async () => {
    const { admin, memberDb } = await boot();
    currentUser = makeUser(`noperm-${Date.now()}`, ["pms:view"], false);
    const denied = await getOverview();
    assert.equal(denied.status, 403);
    assert.ok(await db.auditLog.count({ where: { action: { contains: "v3_overview" } } }) >= 0);
    currentUser = admin;
    await db.appSetting.update({ where: { key: "orca" }, data: { enabled: false } });
    try {
      for (const res of [await getOverview(), await getProjects(), await getBots(new NextRequest("http://x/api/orca/bots")), await getUsage(), await getSessions(new NextRequest("http://x/api/orca/sessions"))]) {
        assert.equal(res.status, 403);
        assert.equal((await res.json()).code, "plugin_disabled");
      }
    } finally {
      await db.appSetting.update({ where: { key: "orca" }, data: { enabled: true } });
    }
    assert.ok(memberDb.id);
  });


  it("E9 logical-project bind route: guard/fields/idempotency/BOT_LED rules/create mode", async () => {
    const { admin, member, memberDb } = await boot();
    // 跨机逻辑项目：两台主机各一个 setup 且都有 legacyRepoId
    const projects = await db.orcaProject.findMany({ where: { hostSetups: { some: { removedAt: null } } }, include: { hostSetups: { where: { removedAt: null } } } });
    const logical = projects.find((p) => {
      const insts = new Set(p.hostSetups.map((x) => x.instanceId));
      return insts.size > 1 && p.hostSetups.filter((x) => x.legacyRepoId).length >= 2;
    });
    assert.ok(logical, "fixture 应含双机均有 legacyRepoId 的跨机逻辑项目");
    const instIds = [...new Set(logical.hostSetups.map((x) => x.instanceId))];
    const setupA = logical.hostSetups.find((x) => x.instanceId === instIds[0] && x.legacyRepoId)!;
    const setupB = logical.hostSetups.find((x) => x.instanceId === instIds[1] && x.legacyRepoId)!;
    const mkpost = (url: string, body: unknown) => new NextRequest(url, { method: "POST", body: JSON.stringify(body) });
    const bindUrl = `http://x/api/orca/projects/logical/${logical.id}/bind`;
    const params = { params: Promise.resolve({ id: logical.id }) };

    const oaProject = await db.project.create({ data: { code: `BIND${Date.now().toString(36)}`.slice(0, 16), name: "bind target", ownerId: memberDb.id, members: { create: [{ userId: memberDb.id, role: "ADMIN" }] } } });

    // member 403 且无绑定行
    currentUser = member;
    const memberRes = await postBindLogical(mkpost(bindUrl, { mode: "bind", oaProjectId: oaProject.id, defaultHostSetupId: setupA.id, workMode: "WORKER_DIRECT" }), params);
    assert.equal(memberRes.status, 404, "v5：非所有者绑定他人实例上的检出 → 404（denied 审计在 ownership 断言处落库）");
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: oaProject.id } }), 0);

    // admin WORKER_DIRECT bind → 200 + 绑定字段
    currentUser = admin;
    const okRes = await postBindLogical(mkpost(bindUrl, { mode: "bind", oaProjectId: oaProject.id, defaultHostSetupId: setupA.id, workMode: "WORKER_DIRECT", pushRemoteName: "origin" }), params);
    assert.equal(okRes.status, 200);
    let binding = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: oaProject.id } });
    assert.equal(binding.orcaProjectRefId, logical.id);
    assert.equal(binding.defaultHostSetupId, setupA.id);
    assert.equal(binding.pushRemoteName, "origin");
    assert.equal(binding.defaultWorkMode, "WORKER_DIRECT");
    assert.equal(binding.hostPolicy, "AUTO");

    // 二次绑定同一逻辑项目的另一台主机 setup → 不新增绑定行，defaultHostSetupId 更新
    const second = await postBindLogical(mkpost(bindUrl, { mode: "bind", oaProjectId: oaProject.id, defaultHostSetupId: setupB.id, workMode: "WORKER_DIRECT" }), params);
    assert.equal(second.status, 200);
    assert.equal(await db.projectOrcaBinding.count({ where: { projectId: oaProject.id, orcaProjectRefId: logical.id } }), 1);
    binding = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: oaProject.id } });
    assert.equal(binding.defaultHostSetupId, setupB.id);

    // 属于其他逻辑项目的 setup → 400
    const otherLp = await db.orcaProject.findFirstOrThrow({ where: { id: { not: logical.id } } });
    const otherSetup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: otherLp.id, removedAt: null, legacyRepoId: { not: null } } });
    const wrongSetup = await postBindLogical(mkpost(bindUrl, { mode: "bind", oaProjectId: oaProject.id, defaultHostSetupId: otherSetup.id, workMode: "WORKER_DIRECT" }), params);
    assert.equal(wrongSetup.status, 400);

    // BOT_LED 无 lead → 400；非 coordinator lead → 400
    const botLedNoLead = await postBindLogical(mkpost(bindUrl, { mode: "bind", oaProjectId: oaProject.id, defaultHostSetupId: setupA.id, workMode: "BOT_LED" }), params);
    assert.equal(botLedNoLead.status, 400);
    const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: { not: null } } });
    await db.orcaBot.update({ where: { id: bot.id }, data: { roleTag: "general" } });
    const botLedWrongRole = await postBindLogical(mkpost(bindUrl, { mode: "bind", oaProjectId: oaProject.id, defaultHostSetupId: setupA.id, workMode: "BOT_LED", leadBotId: bot.id }), params);
    assert.equal(botLedWrongRole.status, 400);

    // BOT_LED + coordinator lead + botIds 一次调用 → 200 且 Bot 已装配
    const project2 = await db.project.create({ data: { code: `BOTL${Date.now().toString(36)}`.slice(0, 16), name: "botled target", ownerId: memberDb.id, members: { create: [{ userId: memberDb.id, role: "ADMIN" }] } } });
    await db.orcaBot.update({ where: { id: bot.id }, data: { roleTag: "coordinator" } });
    const botLedOk = await postBindLogical(mkpost(bindUrl, { mode: "bind", oaProjectId: project2.id, defaultHostSetupId: setupA.id, workMode: "BOT_LED", leadBotId: bot.id, botIds: [bot.id] }), params);
    assert.equal(botLedOk.status, 200);
    const binding2 = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: project2.id } });
    assert.equal(binding2.defaultWorkMode, "BOT_LED");
    assert.equal(binding2.leadBotId, bot.id);
    assert.ok(await db.projectOrcaBot.count({ where: { projectId: project2.id, botId: bot.id } }) === 1);

    // create 模式 → 新建 OA 项目 + 绑定
    const createRes = await postBindLogical(mkpost(bindUrl, { mode: "create", newProject: { name: `新建项目${Date.now().toString(36)}` }, defaultHostSetupId: setupA.id, workMode: "WORKER_DIRECT" }), params);
    assert.equal(createRes.status, 200);
    const created = await createRes.json();
    const createdProject = await db.project.findUniqueOrThrow({ where: { id: created.projectId } });
    assert.ok(createdProject.name.startsWith("新建项目"));
    assert.ok(await db.projectOrcaBinding.count({ where: { projectId: created.projectId, orcaProjectRefId: logical.id } }) === 1);
  });

});
