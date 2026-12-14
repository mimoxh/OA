// OA × Orca v5 Phase 1 QA round-32：
// (M1) 成员卡片 logical.displayName 与 repos.displayName 共用同一条「有效检出才有名字」规则；
// (M2) enqueueBotTopic 在目标 OA 项目可见性确认前绝不查询 ProjectOrcaBinding（SQL 级探针，含 beforeCommit 失可见竞态）；
// (M3) IPv4-mapped / 内嵌 IPv6 内网远端在成员投影中按规范化后的字面量分类脱敏；
// (M4) 文本脱敏单趟完成：公网 URL 原子保留，svc.home.arpa.example.com 这类公网后缀不误伤。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import Database from "better-sqlite3";
import { createRequire } from "node:module";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { enqueueBotTopic } from "@/lib/orca/v3/write-actions";
import { listAccessibleBoundProjects } from "@/lib/orca/service";
import { deleteBridgeNode } from "@/lib/orca/bridge";
import { canSeeOaProject, isOaProjectVisibleToUser, resolveV3Access } from "@/lib/orca/v3/access";
import { isInternalHost, memberSafeRemoteKey, memberSafeWebUrl, redactInternalHosts, redactKnownHosts } from "@/lib/orca/remotes";
import { canonicalRemoteKey } from "@/lib/orca/v3/canonical-remote";
import { syncActorRole } from "./actor-role";

const currentUser: CurrentUser | null = null;
const dalPath = require.resolve("@/lib/auth/dal");
require.cache[dalPath] = {
  id: dalPath,
  filename: dalPath,
  loaded: true,
  exports: {
    getCurrentUser: async () => currentUser,
    getEnabledApps: async () => getEnabledAppKeys(db),
    isAppEnabled: async (k: string) => (await getEnabledAppKeys(db)).has(k as never),
    can: (u: CurrentUser, p: string) => u.permissions.includes("admin") || u.permissions.includes(p),
  },
} as unknown as NodeJS.Module;

const ids: Record<string, string> = {};
const names: Record<string, string> = {};
const refs: Record<string, string> = {};
let suffix = "";

const V6_OWNER = "secret-team-r32";
const V6_DOTTED_URL = `http://[::ffff:192.168.32.10]/${V6_OWNER}/r32-core.git`;
const V6_HEX_URL = `http://[::ffff:c0a8:200b]/${V6_OWNER}/r32-hex.git`;
const NAS_HOST = "nas-r32.home.arpa";
const PLACEHOLDER_NAME = "逻辑项目";

function actorOf(key: string, permissions: readonly string[], pmsScope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: pmsScope } };
}
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);
const foreignActor = () => actorOf("foreign", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const scopedActor = () => actorOf("scoped", ["pms:view", "orca:view"], "SELF");

type SetupInput = { ref: string; displayName: string; projectKey?: string | null; remotes?: { name: string; url: string }[] };
type WorktreeInput = { workspaceKey: string; orcaRepoId: string; name: string };

function inventoryPayload(installationId: string, instanceName: string, setups: SetupInput[], botKey: string | null, worktrees: WorktreeInput[] = []) {
  const head = "2222222222222222222222222222222222222222";
  return {
    protocolVersion: 3 as const,
    bridgeVersion: "3.5.0",
    platform: "darwin",
    syncedAt: new Date().toISOString(),
    layer: "inventory" as const,
    instance: { installationId, runtimeId: `runtime-${installationId}`, name: instanceName, platform: "darwin", agents: [{ id: "codex", name: "Codex", isDefault: true }] },
    complete: { setups: true, worktrees: true, bots: true, items: true, automations: true, workers: true },
    peers: [],
    setups: setups.map((s) => ({
      orcaRepoId: s.ref,
      orcaProjectId: s.projectKey ?? null,
      displayName: s.displayName,
      kind: "git",
      localPath: `/private/${s.ref}`,
      dirExists: true,
      remotes: s.remotes ?? [],
      currentBranch: "main",
      defaultBranch: "main",
      headSha: head,
      branches: [{ name: "main", head, upstream: null, ahead: 0, behind: 0 }],
      unpushedBranches: [],
      rootCommits: [],
      recentCommits: [],
      dirtyCount: 0,
    })),
    worktrees: worktrees.map((w) => ({
      workspaceKey: w.workspaceKey,
      orcaRepoId: w.orcaRepoId,
      kind: "repo",
      name: w.name,
      branch: "main",
      headSha: head,
      isMain: false,
      isArchived: false,
      agents: [],
    })),
    bots: botKey ? [{ orcaBotId: botKey, name: `Bot_${botKey}`, agent: "codex", specialty: "全栈研发", paused: false, chatCount: 1, tools: [], itemCounts: {}, items: [] }] : [],
    automations: [],
    runs: [],
    workers: [],
    sessions: botKey ? [{ orcaSessionId: `home-${botKey}`, sessionKind: "bot_chat", orcaBotId: botKey, title: "主会话", state: "waiting", isHomeChat: true, messageCount: 0, entries: [] }] : [],
    usage: [],
    ports: [],
  } as never;
}

async function createNode(key: string, name: string, ownerId: string) {
  return db.orcaBridgeNode.create({
    data: { name, tokenHash: `qa-r32-${key}-${suffix}`, tokenPrefix: `oa_qa_r32${key}_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ownerId },
  });
}

const setupByRef = (ref: string) => db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: ref } });
const topicCommandCount = () => db.orcaCommand.count({ where: { commandType: "bot.start_topic" } });
const deniedCount = (userId: string) => db.auditLog.count({ where: { action: "denied", userId } });

function assertNoNeedles(value: unknown, needles: readonly string[], label: string) {
  const json = JSON.stringify(value);
  for (const needle of needles) assert.equal(json.includes(needle), false, `${label} 泄露片段 ${needle}`);
}

// Prisma adapter 通过 pnpm 解析到自己的 better-sqlite3 副本；必须补丁同一模块实例的 prototype
const adapterRequire = createRequire(require.resolve("@prisma/adapter-better-sqlite3"));
const AdapterDatabase = adapterRequire("better-sqlite3") as typeof Database;
const originalPrepare = AdapterDatabase.prototype.prepare;
const bindingSql: string[] = [];
let probeArmed = false;
AdapterDatabase.prototype.prepare = function prepareProbe(this: Database.Database, source: string) {
  if (probeArmed && /ProjectOrcaBinding/i.test(source)) bindingSql.push(source);
  return originalPrepare.call(this, source);
} as typeof Database.prototype.prepare;
function armProbe() {
  bindingSql.length = 0;
  probeArmed = true;
}
function disarmProbe() {
  probeArmed = false;
}

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r32-${suffix}`, name: "qa-r32", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "member", "foreign", "scoped"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r32-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, memberActor());
  await syncActorRole(db, foreignActor());
  await syncActorRole(db, scopedActor());

  Object.assign(names, {
    instV: `inst-r32-v-${suffix}`, instF: `inst-r32-f-${suffix}`,
    keyLA: `github:acme/r32-la-${suffix}`, keyLB: `github:acme/r32-lb-${suffix}`,
    checkoutLA1: `R32LA1own_${suffix}`, checkoutLA2: `R32LA2foreign_${suffix}`, checkoutLB: `R32LBforeign_${suffix}`,
    manualLA: `R32手工项目名_${suffix}`, manualLB: `R32LB手工项目名_${suffix}`,
  });
  Object.assign(refs, {
    la1: `r32-la1-${suffix}`, la2: `r32-la2-${suffix}`, lb: `r32-lb-${suffix}`,
    v6a: `r32-v6a-${suffix}`, v6b: `r32-v6b-${suffix}`, nas: `r32-nas-${suffix}`,
  });

  const nodeV = await createNode("v", "R32ViewerNode", ids.viewer);
  const nodeF = await createNode("f", "R32ForeignGoneNode", ids.foreign);
  Object.assign(ids, { nodeV: nodeV.id, nodeF: nodeF.id });

  await ingestBridgeSyncV3(db, nodeV, inventoryPayload(names.instV, `R32ViewerInst_${suffix}`, [
    { ref: refs.la1, displayName: names.checkoutLA1, projectKey: names.keyLA, remotes: [{ name: "origin", url: `https://github.com/acme/r32-la-${suffix}.git` }] },
    { ref: refs.v6a, displayName: `R32V6A_${suffix}`, remotes: [{ name: "origin", url: V6_DOTTED_URL }] },
    { ref: refs.v6b, displayName: `R32V6B_${suffix}`, remotes: [{ name: "origin", url: V6_HEX_URL }] },
    { ref: refs.nas, displayName: `R32Nas_${suffix}`, remotes: [{ name: "origin", url: `https://${NAS_HOST}/repo/project.git` }] },
  ], `bot-r32-v-${suffix}`, [
    { workspaceKey: `wt-r32-v6-${suffix}`, orcaRepoId: refs.v6a, name: `r32-v6-wt-${suffix}` },
    { workspaceKey: `wt-r32-public-${suffix}`, orcaRepoId: refs.nas, name: `r32-public-wt-${suffix}` },
    { workspaceKey: `wt-r32-internal-${suffix}`, orcaRepoId: refs.nas, name: `r32-internal-wt-${suffix}` },
  ]), new Date());
  await ingestBridgeSyncV3(db, nodeF, inventoryPayload(names.instF, `R32ForeignGoneInst_${suffix}`, [
    { ref: refs.la2, displayName: names.checkoutLA2, projectKey: names.keyLA, remotes: [{ name: "origin", url: `https://github.com/acme/r32-la-${suffix}.git` }] },
    { ref: refs.lb, displayName: names.checkoutLB, projectKey: names.keyLB, remotes: [{ name: "origin", url: `https://github.com/acme/r32-lb-${suffix}.git` }] },
  ], null), new Date());

  const [la1, la2, lb, v6a, v6b, nas] = await Promise.all([refs.la1, refs.la2, refs.lb, refs.v6a, refs.v6b, refs.nas].map(setupByRef));
  Object.assign(ids, {
    setupLA1: la1.id, setupLA2: la2.id, setupLB: lb.id, setupV6a: v6a.id, setupV6b: v6b.id, setupNas: nas.id,
    instanceV: la1.instanceId, instanceF: la2.instanceId,
    logicalLA: la1.projectId!, logicalLB: lb.projectId!, logicalV6a: v6a.projectId!, logicalV6b: v6b.projectId!, logicalNas: nas.projectId!,
    repoLA: la1.legacyRepoId!, repoLB: lb.legacyRepoId!, repoV6a: v6a.legacyRepoId!, repoV6b: v6b.legacyRepoId!, repoNas: nas.legacyRepoId!,
  });
  assert.equal(la2.projectId, ids.logicalLA, "两个 LA 检出应由同一 origin 归并");
  await db.orcaProject.update({ where: { id: ids.logicalLA }, data: { customName: names.manualLA } });
  await db.orcaProject.update({ where: { id: ids.logicalLB }, data: { customName: names.manualLB } });

  const v6Web = `http://[::ffff:c0a8:200a]/${V6_OWNER}/r32-core`;
  await db.orcaProject.update({ where: { id: ids.logicalV6a }, data: { webUrl: v6Web } });
  await db.orcaProject.update({ where: { id: ids.logicalV6b }, data: { webUrl: `http://[::ffff:c0a8:200b]/${V6_OWNER}/r32-hex` } });
  await db.orcaProject.update({ where: { id: ids.logicalNas }, data: { webUrl: `https://${NAS_HOST}/repo/project` } });
  names.v6Web = v6Web;

  await db.orcaWorktree.updateMany({
    where: { instanceId: ids.instanceV, workspaceKey: `wt-r32-v6-${suffix}` },
    data: {
      linkedPrJson: JSON.stringify({
        number: 9,
        title: `fix ${V6_DOTTED_URL}`,
        url: V6_DOTTED_URL,
        href: `http://[::ffff:c0a8:200a]:8443/${V6_OWNER}/r32-core/pull/9?x=1#c`,
      }),
      linkedIssueJson: JSON.stringify({
        number: 4,
        title: `issue http://[::ffff:c0a8:200a]/${V6_OWNER}/r32-core/issues/4`,
        url: `http://[::ffff:c0a8:200a]/${V6_OWNER}/r32-core/issues/4`,
        href: `http://[::ffff:192.168.32.10]/${V6_OWNER}/r32-core/issues/4`,
      }),
    },
  });

  const publicPr = {
    number: 1,
    title: "see https://[2001:db8::1]/org/repo/pull/1 and svc.home.arpa.example.com",
    url: "https://[2001:db8::1]/org/repo/pull/1",
    href: "https://[2001:db8::1]:8443/org/repo/pull/1?tab=files#r1",
  };
  const publicIssue = {
    title: "https://svc.home.arpa.example.com/org/repo/pull/7",
    url: "https://svc.home.arpa.example.com/org/repo/pull/7",
    href: "https://svc.home.arpa.example.com/org/repo/pull/7",
  };
  names.publicPrJson = JSON.stringify(publicPr);
  names.publicIssueJson = JSON.stringify(publicIssue);
  await db.orcaWorktree.updateMany({
    where: { instanceId: ids.instanceV, workspaceKey: `wt-r32-public-${suffix}` },
    data: { linkedPrJson: names.publicPrJson, linkedIssueJson: names.publicIssueJson },
  });
  await db.orcaWorktree.updateMany({
    where: { instanceId: ids.instanceV, workspaceKey: `wt-r32-internal-${suffix}` },
    data: {
      linkedPrJson: JSON.stringify({
        number: 2,
        title: `fix ${NAS_HOST} regression`,
        url: `https://${NAS_HOST}/repo/pull/2`,
        href: `https://${NAS_HOST}/repo/pull/2`,
      }),
    },
  });

  const botV = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: `bot-r32-v-${suffix}` } });
  Object.assign(ids, { botV: botV.id, hostV: botV.hostId });
  await db.orcaBot.update({ where: { id: ids.botV }, data: { roleTag: "coordinator", ownerUserId: ids.viewer } });
  await db.orcaBotGrant.create({ data: { botId: ids.botV, granteeUserId: ids.scoped, grantedById: ids.viewer } });

  const project = await db.project.create({
    data: { code: `QAR32${suffix}`.toUpperCase().slice(0, 20), name: "QA Round32 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }, { userId: ids.scoped, role: "member" }] } },
  });
  ids.project = project.id;
  const bind = (repoId: string, orcaProjectRefId: string, isPrimary = false) => db.projectOrcaBinding.create({
    data: { projectId: project.id, repoId, isPrimary, targetBranch: "main", orcaProjectRefId, createdById: ids.viewer },
  });
  // LB 的唯一检出在节点 F 上；绑定兼容用的 legacy 仓库行放在存活主机 V 上，删除节点 F 后卡片仍保留这条绑定
  ids.repoLB = (await db.orcaRepo.create({
    data: { repoKey: `r32-lb-binding-${suffix}`, hostId: ids.hostV, orcaRepoId: `r32-lb-binding-${suffix}`, displayName: `R32LegacyLB_${suffix}`, kind: "git" },
  })).id;
  await bind(ids.repoLA, ids.logicalLA, true);
  await bind(ids.repoLB, ids.logicalLB);
  await bind(ids.repoV6a, ids.logicalV6a);
  await bind(ids.repoV6b, ids.logicalV6b);
  await bind(ids.repoNas, ids.logicalNas);
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botV, isPrimary: true, createdById: ids.viewer } });

  const projectQ = await db.project.create({
    data: { code: `QAR32Q${suffix}`.toUpperCase().slice(0, 20), name: "QA Round32 隐秘项目", visibility: "PRIVATE", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }] } },
  });
  ids.projectQ = projectQ.id;
});

after(async () => {
  AdapterDatabase.prototype.prepare = originalPrepare;
  await db.$disconnect();
});

type BoundCard = {
  projectId: string;
  repos: { id: string; displayName: string }[];
  logical: { displayName: string }[];
};
async function boundCard(actor: OrcaActor): Promise<BoundCard> {
  const cards = await listAccessibleBoundProjects(db, actor) as unknown as BoundCard[];
  const card = cards.find((p) => p.projectId === ids.project);
  assert.ok(card, "成员卡片缺少 P");
  return card;
}
function assertBoundCardName(card: BoundCard, repoId: string, expected: string, label: string) {
  const index = card.repos.findIndex((r) => r.id === repoId);
  assert.notEqual(index, -1, `${label} repos 缺少绑定`);
  assert.equal(card.logical[index]?.displayName, expected, `${label} logical.displayName`);
  assert.equal(card.repos[index]?.displayName, expected, `${label} repos.displayName`);
}
function assertManualHidden(card: BoundCard, repoId: string, manualName: string, label: string) {
  assertBoundCardName(card, repoId, PLACEHOLDER_NAME, label);
  assert.equal(JSON.stringify(card).includes(manualName), false, `${label} 手工名不得出现在卡片 JSON`);
}

describe("R32-M1 成员卡片 logical.displayName 与 repos.displayName 同一规则", () => {
  it("对照：有有效检出时二者都是手工名", async () => {
    for (const [label, actor] of [["member", memberActor()], ["owner", viewerActor()]] as const) {
      const card = await boundCard(actor);
      assertBoundCardName(card, ids.repoLA, names.manualLA, `${label} live`);
    }
  });

  it("(a) 全部检出已移除：二者都是「逻辑项目」，手工名不外露", async () => {
    await db.orcaHostSetup.updateMany({ where: { id: { in: [ids.setupLA1, ids.setupLA2] } }, data: { removedAt: new Date() } });
    for (const [label, actor] of [["member", memberActor()], ["owner", viewerActor()]] as const) {
      assertManualHidden(await boundCard(actor), ids.repoLA, names.manualLA, `${label} removed`);
    }
  });

  it("(b) 全部检出落在 stale 实例：二者仍是「逻辑项目」，手工名不外露", async () => {
    for (const [label, actor] of [["member", memberActor()], ["owner", viewerActor()]] as const) {
      assertBoundCardName(await boundCard(actor), ids.repoLB, names.manualLB, `${label} stale-live control`);
    }
    await deleteBridgeNode(db, foreignActor(), ids.nodeF);
    for (const [label, actor] of [["member", memberActor()], ["owner", viewerActor()]] as const) {
      assertManualHidden(await boundCard(actor), ids.repoLB, names.manualLB, `${label} stale`);
    }
    const staleSetup = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: ids.setupLB }, select: { removedAt: true } });
    assert.equal(staleSetup.removedAt, null, "LB 是 stale 而非 removed");
  });
});

describe("R32-M2 enqueueBotTopic：OA 项目可见性确认前零 ProjectOrcaBinding 查询", () => {
  async function capture(promise: Promise<unknown>) {
    try {
      await promise;
    } catch (err) {
      assert.ok(err instanceof OrcaPluginError);
      const res = orcaErrorResponse(err);
      return { triple: { status: err.status, code: err.code, message: err.message }, status: res.status, body: await res.json() };
    }
    assert.fail("expected OrcaPluginError");
  }
  const latestDenied = async (userId: string) => {
    const row = await db.auditLog.findFirst({ where: { action: "denied", userId }, orderBy: { createdAt: "desc" }, select: { entityType: true, entityId: true, detail: true } });
    assert.ok(row);
    return row;
  };

  it("SQL 探针可用；可见 OA 项目 + 已绑定逻辑项目的成功入队确实会查询绑定表", async () => {
    armProbe();
    await db.projectOrcaBinding.count();
    disarmProbe();
    assert.ok(bindingSql.length >= 1, "prototype SQL 探针未捕获 projectOrcaBinding.count");

    armProbe();
    const ok = await enqueueBotTopic(db, scopedActor(), ids.botV, { subject: `R32 合法话题 ${suffix}`, body: "请同步进展", oaProjectId: ids.project, orcaProjectRefId: ids.logicalLA });
    disarmProbe();
    assert.ok(ok.commandId);
    assert.ok(bindingSql.length >= 1, "成功路径应查询 ProjectOrcaBinding");
  });

  it("(a) 不可见 / 不存在 OA 项目：绑定与否同一 404 三元组、同一响应体、采样窗口内零绑定表 SQL", async () => {
    const scoped = scopedActor();
    const access = await resolveV3Access(db, scoped);
    assert.equal(canSeeOaProject(access, ids.projectQ), false, "前提：Q 对 scoped 不可见");
    assert.equal(access.orcaProjectIds.has(ids.logicalLA), true, "前提：LA 经 P 对 scoped 可见");

    const commandsBefore = await topicCommandCount();
    const linksBefore = await db.orcaTaskLink.count();
    const denied0 = await deniedCount(ids.scoped);
    const results: Awaited<ReturnType<typeof capture>>[] = [];
    const entityIds: string[] = [];

    async function probeDenied(oaProjectId: string, label: string) {
      const beforeDenied = await deniedCount(ids.scoped);
      armProbe();
      const result = await capture(enqueueBotTopic(db, scoped, ids.botV, { subject: `R32 ${label} ${suffix}`, body: "请同步进展", oaProjectId, orcaProjectRefId: ids.logicalLA }));
      disarmProbe();
      assert.equal(bindingSql.length, 0, `${label} 不应查询 ProjectOrcaBinding`);
      assert.equal((await deniedCount(ids.scoped)) - beforeDenied, 1, `${label} denied 恰好 +1`);
      const auditRow = await latestDenied(ids.scoped);
      assert.deepEqual(auditRow, { entityType: "project", entityId: oaProjectId, detail: "越权拦截：发起 Bot 话题时引用了不存在或无权访问的 OA 项目" });
      results.push(result);
      entityIds.push(oaProjectId);
    }

    await probeDenied(ids.projectQ, "探测未绑定");
    await db.projectOrcaBinding.create({ data: { projectId: ids.projectQ, repoId: ids.repoLA, isPrimary: false, orcaProjectRefId: ids.logicalLA, createdById: ids.viewer } });
    await probeDenied(ids.projectQ, "探测已绑定");
    const missing = `missing-r32-${suffix}`;
    await probeDenied(missing, "探测不存在");

    assert.deepEqual(results[1].triple, results[0].triple, "绑定前后错误三元组必须一致");
    assert.deepEqual(results[2].triple, results[0].triple, "不存在项目错误三元组必须一致");
    assert.deepEqual(results[1].body, results[0].body, "绑定前后响应体必须一致");
    assert.deepEqual(results[2].body, results[0].body, "不存在项目响应体必须一致");
    assert.equal(results[0].status, 404);
    assert.deepEqual(results[0].triple, { status: 404, code: "not_found", message: "关联的 OA 项目不存在或无权访问" });
    assert.deepEqual(entityIds, [ids.projectQ, ids.projectQ, missing]);
    assert.equal((await deniedCount(ids.scoped)) - denied0, 3, "三次探测总计恰好 +3 denied");
    assert.equal(await topicCommandCount(), commandsBefore, "三次探测都不应下发命令");
    assert.equal(await db.orcaTaskLink.count(), linksBefore, "三次探测都不应写关联");
  });

  it("(b) beforeCommit 中失去可见性：从采样点开始到拒绝零绑定表 SQL", async () => {
    const scoped = scopedActor();
    const memberRow = await db.projectMember.findFirstOrThrow({ where: { projectId: ids.project, userId: ids.scoped } });
    const projectRow = await db.project.findUniqueOrThrow({ where: { id: ids.project }, select: { visibility: true } });
    const commandsBefore = await topicCommandCount();
    const linksBefore = await db.orcaTaskLink.count();
    const deniedBefore = await deniedCount(ids.scoped);
    let caught: OrcaPluginError | null = null;
    try {
      try {
        await enqueueBotTopic(db, scoped, ids.botV, { subject: `R32 项目失可见话题 ${suffix}`, body: "请同步进展", oaProjectId: ids.project, orcaProjectRefId: ids.logicalLA }, {
          beforeCommit: async () => {
            await db.projectMember.delete({ where: { id: memberRow.id } });
            if (await isOaProjectVisibleToUser(db, scoped, ids.project)) {
              await db.project.update({ where: { id: ids.project }, data: { visibility: "PRIVATE" } });
            }
            assert.equal(await isOaProjectVisibleToUser(db, scoped, ids.project), false, "前提：提交前 P 对 scoped 已不可见");
            // 锁外预检是在项目仍可见时运行的，可能产生的 ProjectOrcaBinding 查询在采样窗口之外
            armProbe();
          },
        });
      } catch (err) {
        assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError, got ${String(err)}`);
        caught = err;
      }
      disarmProbe();
      assert.ok(caught, "项目失可见竞态应拒绝");
      assert.equal(bindingSql.length, 0, "采样窗口内不应查询 ProjectOrcaBinding");
      assert.equal(caught.status, 404);
      assert.equal(caught.code, "not_found");
      assert.equal(caught.message, "关联的 OA 项目不存在或无权访问");
      assert.equal(await topicCommandCount(), commandsBefore, "不应下发命令");
      assert.equal(await db.orcaTaskLink.count(), linksBefore, "不应写关联");
      assert.equal(await deniedCount(ids.scoped), deniedBefore + 1, "应恰好 +1 denied");
      const auditRow = await latestDenied(ids.scoped);
      assert.equal(auditRow.entityType, "project");
      assert.equal(auditRow.entityId, ids.project);
    } finally {
      disarmProbe();
      await db.projectMember.create({ data: { projectId: ids.project, userId: ids.scoped, role: memberRow.role } });
      await db.project.update({ where: { id: ids.project }, data: { visibility: projectRow.visibility } });
    }
    assert.equal(await isOaProjectVisibleToUser(db, scoped, ids.project), true, "恢复后 P 应对 scoped 重新可见");
  });
});

describe("R32-M3 IPv4-mapped / 内嵌 IPv6 内网远端成员投影", () => {
  const needles = ["c0a8", "192.168.32", "::ffff", V6_OWNER];

  it("成员列表与详情：key / pushRemoteKey / url / webUrl / PR 链接全脱敏，owner 路径不外露", async () => {
    const member = memberActor();
    const rows = await listLogicalProjects(db, member) as unknown as {
      id: string; projectKey: string; primaryRemoteKey: string | null; remoteKeys: string[]; aliases: string[]; webUrl: string | null;
    }[];
    const rowA = rows.find((p) => p.id === ids.logicalV6a);
    const rowB = rows.find((p) => p.id === ids.logicalV6b);
    assert.ok(rowA && rowB, "成员列表缺少两个 IPv6 逻辑项目");
    assert.equal(rowA.projectKey, "git:内网地址/r32-core");
    assert.equal(rowA.primaryRemoteKey, "git:内网地址/r32-core");
    assert.equal(rowA.remoteKeys.includes("git:内网地址/r32-core"), true);
    assert.equal(rowB.projectKey, "git:内网地址/r32-hex");
    assert.equal(rowB.primaryRemoteKey, "git:内网地址/r32-hex");
    assert.equal(rowA.webUrl, null);
    assert.equal(rowB.webUrl, null);
    for (const row of [rowA, rowB]) {
      assert.equal(row.remoteKeys.every((k) => !needles.some((n) => k.includes(n))), true, "remoteKeys 不得含内网片段");
      assert.equal(row.aliases.some((a) => needles.some((n) => a.includes(n))), false, "aliases 不得含内网片段");
    }

    const detail = await getLogicalProject(db, member, ids.logicalV6a) as unknown as {
      projectKey: string; primaryRemoteKey: string | null; webUrl: string | null; aliases: string[];
      setups: { pushRemoteKey: string | null; remotes: { url: string | null }[]; worktrees: { linkedPr: { url?: string | null; href?: string | null; title?: string | null } | null; linkedIssue: { url?: string | null; href?: string | null; title?: string | null } | null }[] }[];
    };
    assert.equal(detail.projectKey, "git:内网地址/r32-core");
    assert.equal(detail.primaryRemoteKey, "git:内网地址/r32-core");
    assert.equal(detail.webUrl, null);
    assert.equal(detail.aliases.some((a) => needles.some((n) => a.includes(n))), false);
    assert.ok(detail.setups.length >= 1);
    for (const setup of detail.setups) {
      assert.equal(setup.pushRemoteKey, "git:内网地址/r32-core");
      assert.equal(setup.remotes.every((r) => r.url === null), true, "成员侧内网远端 url 全置空");
    }
    const wt = detail.setups.flatMap((s) => s.worktrees)[0];
    assert.ok(wt?.linkedPr && wt.linkedIssue, "详情缺少 v6 worktree 链接");
    assert.equal(wt.linkedPr.url ?? null, null);
    assert.equal(wt.linkedIssue.url ?? null, null);
    for (const text of [wt.linkedPr.href, wt.linkedPr.title, wt.linkedIssue.href, wt.linkedIssue.title]) {
      assert.equal(typeof text, "string");
      const redacted = text as string;
      assert.equal(redacted.includes("]/"), false, "脱敏后不得留下 ]/ 尾巴");
      assert.equal(redacted.includes("[内网地址]"), true, "URL 应替换为带括号占位符");
    }
    const hexDetail = await getLogicalProject(db, member, ids.logicalV6b) as unknown as {
      projectKey: string; primaryRemoteKey: string | null; webUrl: string | null;
      setups: { pushRemoteKey: string | null; remotes: { url: string | null }[] }[];
    };
    assert.equal(hexDetail.projectKey, "git:内网地址/r32-hex");
    assert.equal(hexDetail.primaryRemoteKey, "git:内网地址/r32-hex");
    assert.equal(hexDetail.webUrl, null);
    for (const setup of hexDetail.setups) {
      assert.equal(setup.pushRemoteKey, "git:内网地址/r32-hex");
      assert.equal(setup.remotes.every((r) => r.url === null), true, "hex 成员侧内网远端 url 全置空");
    }
    assertNoNeedles([rows.filter((r) => r.id === ids.logicalV6a || r.id === ids.logicalV6b), detail, hexDetail], needles, "成员 IPv6 投影");
  });

  it("所有者投影：保留 canonical 原始 key、未脱敏远端 URL 与 webUrl", async () => {
    const detail = await getLogicalProject(db, viewerActor(), ids.logicalV6a) as unknown as {
      projectKey: string; primaryRemoteKey: string | null; webUrl: string | null;
      setups: { orcaRepoId: string; pushRemoteKey: string | null; remotes: { name: string; url: string | null }[] }[];
    };
    const canonical = canonicalRemoteKey(V6_DOTTED_URL);
    assert.equal(canonical, `git:[::ffff:c0a8:200a]/${V6_OWNER}/r32-core`);
    assert.equal(detail.projectKey, canonical);
    assert.equal(detail.primaryRemoteKey, canonical);
    assert.equal(detail.webUrl, names.v6Web);
    const setup = detail.setups.find((s) => s.orcaRepoId === refs.v6a);
    assert.ok(setup);
    assert.equal(setup.pushRemoteKey, canonical);
    assert.equal(setup.remotes.find((r) => r.name === "origin")?.url, `http://[::ffff:c0a8:200a]/${V6_OWNER}/r32-core.git`);

    const ownerRows = await listLogicalProjects(db, viewerActor()) as unknown as { id: string; projectKey: string; primaryRemoteKey: string | null; webUrl: string | null }[];
    const ownerRowA = ownerRows.find((r) => r.id === ids.logicalV6a);
    assert.ok(ownerRowA);
    assert.equal(ownerRowA.projectKey, canonical);
    assert.equal(ownerRowA.primaryRemoteKey, canonical);
    assert.equal(ownerRowA.webUrl, names.v6Web);

    const canonicalHex = canonicalRemoteKey(V6_HEX_URL);
    assert.equal(canonicalHex, `git:[::ffff:c0a8:200b]/${V6_OWNER}/r32-hex`);
    const hexDetail = await getLogicalProject(db, viewerActor(), ids.logicalV6b) as unknown as { projectKey: string; primaryRemoteKey: string | null; webUrl: string | null };
    assert.equal(hexDetail.projectKey, canonicalHex);
    assert.equal(hexDetail.primaryRemoteKey, canonicalHex);
    assert.equal(hexDetail.webUrl, `http://[::ffff:c0a8:200b]/${V6_OWNER}/r32-hex`);
  });
});

describe("R32-M4 单趟文本脱敏边界与成员 worktree 链接", () => {
  it("成员详情：公网 IPv6 / home.arpa.example.com 深等于输入，真实内网 nas 链接脱敏", async () => {
    const detail = await getLogicalProject(db, memberActor(), ids.logicalNas) as unknown as {
      setups: { worktrees: { workspaceKey: string; linkedPr: unknown; linkedIssue: unknown }[] }[];
    };
    const worktrees = detail.setups.flatMap((s) => s.worktrees);
    const publicWt = worktrees.find((w) => w.workspaceKey === `wt-r32-public-${suffix}`);
    const internalWt = worktrees.find((w) => w.workspaceKey === `wt-r32-internal-${suffix}`);
    assert.ok(publicWt && internalWt, "缺少两个 nas worktree");
    assert.deepEqual(publicWt.linkedPr, JSON.parse(names.publicPrJson));
    assert.deepEqual(publicWt.linkedIssue, JSON.parse(names.publicIssueJson));
    const internalPr = internalWt.linkedPr as { url: string | null; href: string; title: string };
    assert.equal(internalPr.url, null);
    assert.equal(internalPr.href.includes(NAS_HOST), false);
    assert.equal(internalPr.title.includes(NAS_HOST), false);
  });

  it("纯函数：公网 URL 原子保留，内网 URL / 裸名 / 方括号 IPv6 幂等脱敏", () => {
    for (const unchanged of [
      "https://[2001:db8::1]/org/repo/pull/1",
      "https://[2001:db8::1]:8443/org/repo/pull/1?x=1#c",
      "见 https://svc.home.arpa.example.com/org/repo/pull/7 与 svc.home.arpa.example.com。",
      "foo.home.arpa.example.com",
      "a[::2] b[::-1]",
    ]) {
      assert.equal(redactInternalHosts(unchanged), unchanged, unchanged);
    }
    const redactions: [string, string][] = [
      ["nas.home.arpa", "内网地址"],
      ["https://nas.home.arpa/repo", "[内网地址]"],
      ["http://[::ffff:192.168.1.10]/org/repo.git", "[内网地址]"],
      ["http://[::ffff:c0a8:10a]/org/repo.git", "[内网地址]"],
      ["[fd00::1]:3000 ok", "[内网地址] ok"],
    ];
    for (const [input, output] of redactions) {
      assert.equal(redactInternalHosts(input), output, input);
      assert.equal(redactInternalHosts(output), output, `${input} 幂等`);
    }
    assert.equal(redactKnownHosts("https://github.com/nas/repo/pull/1 nas", ["nas"]), "https://github.com/nas/repo/pull/1 内网地址");
  });

  it("纯函数：isInternalHost / memberSafeRemoteKey / memberSafeWebUrl 的 IPv6 与 WHATWG IPv4 分类", () => {
    for (const host of ["::ffff:c0a8:10a", "[::ffff:c0a8:10a]", "::ffff:192.168.1.10", "0:0:0:0:0:ffff:c0a8:010a", "::ffff:7f00:1", "::ffff:a9fe:1", "::ffff:6440:1", "::c0a8:10a", "::", "::1", "fe80::1", "fd12:3456::1", "fc00::1", "0.0.0.0", "127.0.0.1", "169.254.1.1", "100.64.0.1", "10.1.2.3", "172.16.0.1", "192.168.0.1", "2130706433", "0x7f.1", "nas.home.arpa"]) {
      assert.equal(isInternalHost(host), true, `${host} 应判内网`);
    }
    for (const host of ["2001:db8::1", "[2001:db8::1]", "::ffff:8.8.8.8", "::ffff:808:808", "8.8.8.8", "100.128.0.1", "172.32.0.1", "svc.home.arpa.example.com", "github.com"]) {
      assert.equal(isInternalHost(host), false, `${host} 应判公网`);
    }
    assert.equal(memberSafeRemoteKey("git:[::ffff:c0a8:10a]/org/repo"), "git:内网地址/repo");
    assert.equal(memberSafeRemoteKey("git:[2001:db8::1]/org/repo"), "git:[2001:db8::1]/org/repo");
    assert.equal(memberSafeWebUrl("http://[::ffff:c0a8:10a]/org/repo"), null);
    assert.equal(memberSafeWebUrl("https://[2001:db8::1]/org/repo"), "https://[2001:db8::1]/org/repo");
  });
});
