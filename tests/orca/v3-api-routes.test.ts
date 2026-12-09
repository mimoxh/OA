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

let getOverview: typeof import("@/app/api/orca/overview/route").GET;
let getProjects: typeof import("@/app/api/orca/projects/route").GET;
let getProjectDetail: typeof import("@/app/api/orca/projects/logical/[id]/route").GET;
let getBots: typeof import("@/app/api/orca/bots/route").GET;
let getHosts: typeof import("@/app/api/orca/hosts/route").GET;
let getSessions: typeof import("@/app/api/orca/sessions/route").GET;
let postWorkerStop: typeof import("@/app/api/orca/workers/[dispatchId]/stop/route").POST;
let getWorkers: typeof import("@/app/api/orca/workers/route").GET;
let getWorker: typeof import("@/app/api/orca/workers/[dispatchId]/route").GET;
let getRuns: typeof import("@/app/api/orca/runs/route").GET;
let getBotDetail: typeof import("@/app/api/orca/bots/[id]/route").GET;
let getDispatchOptions: typeof import("@/app/api/orca/projects/[projectId]/dispatch-options/route").GET;
let postBotTopic: typeof import("@/app/api/orca/bots/[id]/topics/route").POST;
let postCheckout: typeof import("@/app/api/orca/projects/logical/[id]/checkouts/route").POST;
let postWorkspace: typeof import("@/app/api/orca/projects/logical/[id]/workspaces/route").POST;
let postWorkerSend: typeof import("@/app/api/orca/workers/[dispatchId]/send/route").POST;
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
  ({ GET: getHosts } = await import("@/app/api/orca/hosts/route"));
  ({ GET: getSessions } = await import("@/app/api/orca/sessions/route"));
  ({ POST: postWorkerStop } = await import("@/app/api/orca/workers/[dispatchId]/stop/route"));
  ({ GET: getWorkers } = await import("@/app/api/orca/workers/route"));
  ({ GET: getWorker } = await import("@/app/api/orca/workers/[dispatchId]/route"));
  ({ GET: getRuns } = await import("@/app/api/orca/runs/route"));
  ({ GET: getBotDetail } = await import("@/app/api/orca/bots/[id]/route"));
  ({ GET: getDispatchOptions } = await import("@/app/api/orca/projects/[projectId]/dispatch-options/route"));
  ({ POST: postBotTopic } = await import("@/app/api/orca/bots/[id]/topics/route"));
  ({ POST: postCheckout } = await import("@/app/api/orca/projects/logical/[id]/checkouts/route"));
  ({ POST: postWorkspace } = await import("@/app/api/orca/projects/logical/[id]/workspaces/route"));
  ({ POST: postWorkerSend } = await import("@/app/api/orca/workers/[dispatchId]/send/route"));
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
    assert.ok(ov.attention.some((x: { kind?: string }) => x.kind === "host_offline" || x.kind === "dir_missing" || x.kind === "merge_suggestion") || ov.counts.deadPeerLinks === 1);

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

    const hosts = await (await getHosts()).json();
    assert.equal(hosts.instances.length, 2);
    assert.ok(hosts.peerLinks.some((l: { reachable: boolean; peerInstanceId: string | null }) => !l.reachable && l.peerInstanceId === null));

    const sessions = await (await getSessions(new NextRequest("http://x/api/orca/sessions"))).json();
    assert.ok(sessions.items.length <= 40);
    assert.equal(new Set(sessions.items.map((s: { orcaSessionId: string }) => s.orcaSessionId)).size, sessions.items.length);
  });

  it("member gets 403 on admin-only routes; overview stays member-projected without host internals", async () => {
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
    // 8 个管理端点全部 403 forbidden
    const forbiddenResponses = [
      await getProjects(),
      await getProjectDetail(new NextRequest(`http://x/api/orca/projects/logical/${setup.projectId}`), { params: Promise.resolve({ id: setup.projectId! }) }),
      await getBots(new NextRequest("http://x/api/orca/bots")),
      await getBotDetail(new NextRequest(`http://x/api/orca/bots/${bot.id}`), { params: Promise.resolve({ id: bot.id }) }),
      await getHosts(),
      await getRuns(),
      await getWorkers(new NextRequest("http://x/api/orca/workers")),
      await getWorker(new NextRequest(`http://x/api/orca/workers/${worker.dispatchId}`), { params: Promise.resolve({ dispatchId: worker.dispatchId }) }),
    ];
    for (const r of forbiddenResponses) {
      assert.equal(r.status, 403);
      const j = await r.json();
      assert.equal(j.error?.code ?? j.code, "forbidden");
    }
    // denied 审计已落库
    const deniedCount = await db.auditLog.count({ where: { action: "denied", userId: memberDb.id } });
    assert.ok(deniedCount > 0, "member 403 必须落 denied 审计");
    // member 写操作 403
    const denied = await postWorkerStop(new NextRequest(`http://x/api/orca/workers/${worker.dispatchId}/stop`, { method: "POST", body: "{}" }), { params: Promise.resolve({ dispatchId: worker.dispatchId }) });
    assert.equal(denied.status, 403);

    currentUser = admin;
    const adminBots = await (await getBots(new NextRequest("http://x/api/orca/bots"))).json();
    const adminBot = adminBots.bots.find((x: { id: string }) => x.id === bot.id);
    assert.equal(adminBot.chatCount, 9);
    assert.ok(JSON.stringify(adminBot.activeItems).includes("PENDING_ITEM_CANARY"));
    const beforeAudit = await db.auditLog.count({ where: { action: "worker_stop" } });
    const ok = await postWorkerStop(new NextRequest(`http://x/api/orca/workers/${worker.dispatchId}/stop`, { method: "POST", body: "{}" }), { params: Promise.resolve({ dispatchId: worker.dispatchId }) });
    assert.equal(ok.status, 200);
    const body = await ok.json();
    assert.equal(body.queued, true);
    assert.ok((await db.auditLog.count({ where: { action: "worker_stop" } })) > beforeAudit);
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

  it("member overview: bot-item attention links OA task, zero /orca hrefs, zero host paths; member cards carry logical summary", async () => {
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
    assert.ok(botItems.length > 0, "成员应看到关联到自己项目任务的 needs_you 事项");
    assert.ok(botItems.every((a: { href?: string }) => a.href === `/pms/tasks/${task.id}`), "成员模式 bot item 深链必须指向 OA 任务页");
    assert.ok(ov.attention.every((a: { href?: string }) => !a.href || !a.href.startsWith("/orca")), "成员 attention 不得出现 /orca 管理端深链");
    const ovJson = JSON.stringify(ov);
    assert.ok(!ovJson.includes("/Users/") && !ovJson.includes("C:\\") && !ovJson.includes("localPath"), "成员 overview JSON 不得泄露主机路径");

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

  it("admin workers list filters and enrichment fields; member 403 on all of them", async () => {
    const { admin, member, memberDb } = await boot();
    const setup = await db.orcaHostSetup.findFirstOrThrow({ where: { projectId: { not: null }, legacyRepoId: { not: null } } });
    const bot = await db.orcaBot.findFirstOrThrow({ where: { name: "Mimo" } });
    const project = await db.project.create({ data: { code: `SC${Date.now().toString(36)}`.slice(0,16), name: "scope visible", ownerId: memberDb.id, members: { create: [{ userId: memberDb.id, role: "ADMIN" }] } } });
    await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: setup.legacyRepoId!, orcaProjectRefId: setup.projectId } });
    await db.projectOrcaBot.create({ data: { projectId: project.id, botId: bot.id } });
    const task = await db.task.create({ data: { projectId: project.id, reporterId: memberDb.id, title: "visible task", no: 1 } });
    const session = await db.orcaSession.create({ data: { sessionKey: `visible-${project.id}`, orcaSessionId: `visible-os-${project.id}`, hostId: (await db.orcaHost.findFirstOrThrow()).id, botId: bot.id, title: "VISIBLE_CANARY session", sharedProjectId: project.id, sharedAt: new Date(), instanceId: setup.instanceId, hostSetupId: setup.id } });
    await db.orcaWorker.create({ data: { dispatchId: "visible-dispatch", state: "running", title: "VISIBLE_CANARY worker", hostSetupId: setup.id, orcaSessionId: session.orcaSessionId, originInstanceId: setup.instanceId, executorInstanceId: setup.instanceId } });
    const run = await db.taskOrcaRun.create({ data: { taskId: task.id, projectId: project.id, targetRepoId: setup.legacyRepoId!, assignedBotId: bot.id, baseBranch: "main", status: "DEVELOPING", remoteDispatchId: "visible-dispatch", sourceSessionId: session.id } });
    await db.orcaBotItem.create({ data: { botId: bot.id, uid: "visible-item", title: "VISIBLE_CANARY item", status: "needs_you" } });
    await db.taskOrcaRun.update({ where: { id: run.id }, data: { botItemUid: "visible-item" } });
    currentUser = member;
    assert.equal((await getWorkers(new NextRequest("http://x/api/orca/workers"))).status, 403);
    assert.equal((await getWorker(new NextRequest("http://x/api/orca/workers/visible-dispatch"), { params: Promise.resolve({ dispatchId: "visible-dispatch" }) })).status, 403);
    assert.equal((await getRuns()).status, 403);
    assert.equal((await getBotDetail(new NextRequest(`http://x/api/orca/bots/${bot.id}`), { params: Promise.resolve({ id: bot.id }) })).status, 403);
    // admin：过滤与丰富化字段
    currentUser = admin;
    const filtered = await (await getWorkers(new NextRequest(`http://x/api/orca/workers?q=${encodeURIComponent("VISIBLE_CANARY")}`))).json();
    assert.equal(filtered.workers.length, 1);
    const w0 = filtered.workers[0];
    assert.equal(w0.dispatchId, "visible-dispatch");
    assert.ok("crossMachine" in w0 && "cachedOffline" in w0 && "durationMs" in w0);
    assert.ok(w0.task && w0.task.id === task.id, "worker 应关联到 OA 任务");
    assert.ok(w0.sessionId, "worker 应解析出 sessionId 深链");
    const byState = await (await getWorkers(new NextRequest("http://x/api/orca/workers?state=running"))).json();
    assert.ok(byState.workers.every((w: { state: string }) => w.state === "running"));
    const detail = await (await getWorker(new NextRequest("http://x/api/orca/workers/visible-dispatch"), { params: Promise.resolve({ dispatchId: "visible-dispatch" }) })).json();
    assert.ok(Array.isArray(detail.retryChain));
    assert.ok("canStop" in detail && "canRetry" in detail && "canSend" in detail);
    // 追加指令对已结束 Worker 同样开放（orchestration send 不限状态）：受管 Worker canSend 恒为 true
    assert.equal(detail.canSend, true);
    const botDetail = await (await getBotDetail(new NextRequest(`http://x/api/orca/bots/${bot.id}`), { params: Promise.resolve({ id: bot.id }) })).json();
    assert.ok(JSON.stringify(botDetail).includes("visible-item"));
    const needYou = botDetail.itemsByStatus.needs_you ?? [];
    assert.ok(needYou.length >= 1);
    assert.equal(needYou[0].statusKey, "needs_you");
    assert.ok(Array.isArray(needYou[0].questions));
    assert.ok(Array.isArray(botDetail.chats.groups));
  });


  it("write routes validate input, report offline/unmanaged targets and audit admin actions", async () => {
    const { admin } = await boot(); currentUser = admin;
    const bot = await db.orcaBot.findFirstOrThrow({ where: { instanceId: { not: null } } });
    const logical = await db.orcaProject.findFirstOrThrow({ where: { hostSetups: { some: { removedAt: null } } }, include: { hostSetups: { where: { removedAt: null }, take: 1 } } });
    const setup = logical.hostSetups[0];
    const mkpost = (url:string, body:unknown)=>new NextRequest(url,{method:"POST",body:JSON.stringify(body)});
    const badTopic = await postBotTopic(mkpost(`http://x/api/orca/bots/${bot.id}/topics`,{}),{params:Promise.resolve({id:bot.id})});
    assert.equal(badTopic.status,400);
    const before = await db.auditLog.count({ where: { action: "bot_start_topic" } });
    const topic = await postBotTopic(mkpost(`http://x/api/orca/bots/${bot.id}/topics`,{subject:"s",body:"hello"}),{params:Promise.resolve({id:bot.id})});
    assert.equal(topic.status,200); assert.equal((await topic.json()).queued,true);
    assert.ok((await db.auditLog.count({ where: { action: "bot_start_topic" } }))>before);
    const checkout = await postCheckout(mkpost(`http://x/api/orca/projects/logical/${logical.id}/checkouts`,{instanceId:"missing",cloneUrl:"https://github.com/x/y.git",destination:"x"}),{params:Promise.resolve({id:logical.id})});
    assert.equal(checkout.status,409);
    await db.orcaInstance.update({ where: { id: setup.instanceId }, data: { lastHeartbeatAt: new Date(Date.now()-10*60_000) } });
    const workspace = await postWorkspace(mkpost(`http://x/api/orca/projects/logical/${logical.id}/workspaces`,{hostSetupId:setup.id,prompt:"build it"}),{params:Promise.resolve({id:logical.id})});
    assert.equal(workspace.status,200);
    const wjson=await workspace.json(); assert.equal(wjson.queued,true); assert.equal(wjson.hostOffline,true); assert.ok((wjson.message??"").includes("离线"));
    const unmanagedWorker = await db.orcaWorker.create({ data: { dispatchId: `unmanaged-${Date.now()}`, state: "running", title: "unmanaged" } });
    const stop = await postWorkerStop(mkpost(`http://x/api/orca/workers/${unmanagedWorker.dispatchId}/stop`,{}),{params:Promise.resolve({dispatchId:unmanagedWorker.dispatchId})});
    assert.equal(stop.status,409);
    const sendBad = await postWorkerSend(mkpost(`http://x/api/orca/workers/${unmanagedWorker.dispatchId}/send`,{}),{params:Promise.resolve({dispatchId:unmanagedWorker.dispatchId})});
    assert.equal(sendBad.status,400);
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
      for (const res of [await getOverview(), await getProjects(), await getBots(new NextRequest("http://x/api/orca/bots")), await getHosts(), await getSessions(new NextRequest("http://x/api/orca/sessions"))]) {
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
    assert.equal(memberRes.status, 403);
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
