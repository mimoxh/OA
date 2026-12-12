// OA × Orca v5 Phase 1 QA round-31：
// (M1) 没有有效检出的逻辑项目绑定一律展示中性占位「逻辑项目」，绝不回退 legacy 仓库名 / 手工名（含已移除与 stale 实例两种形态）；
// (M2) enqueueBotTopic 全部授权复查与数据组装收进写锁（beforeCommit 竞态：解绑 / 改名 / 撤销授权 / 撤权限一律整体回滚，0 命令 0 关联）；
// (M3) OA 项目可见性先于逻辑项目绑定关系判定：不可见 OA 项目无论是否绑定都返回同一个 404 / 同一条 denied 审计，不泄露绑定关系；
// (M4) 成员投影对 scp 单段主机 / 内网域名 / IPv4-mapped IPv6 等非公网远端主机按 host 解析脱敏（含别名整条丢弃与已知主机清单）。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { orcaErrorResponse, OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { enqueueBotTopic } from "@/lib/orca/v3/write-actions";
import { getProjectOrcaSummary, listAccessibleBoundProjects } from "@/lib/orca/service";
import { getProjectOrcaDispatchOptions } from "@/lib/orca/virtual-user";
import { listConvertibleBoundProjectsForUser } from "@/lib/orca/session-chat";
import { deleteBridgeNode } from "@/lib/orca/bridge";
import { canSeeOaProject, resolveV3Access } from "@/lib/orca/v3/access";
import { isInternalHost, memberSafeRemoteKey, redactInternalHosts, redactKnownHosts, remoteUrlHost } from "@/lib/orca/remotes";
import { canonicalRemoteKey, parseRemoteLocation } from "@/lib/orca/v3/canonical-remote";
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

/** T4 合成内网主机（纯虚构，仅本测试使用）。 */
const T4_FORGE = "forge.r31.home.arpa";
const T4_CORP = "git.r31.corp";
const T4_IP = "10.31.40.7";
const T4_OWNER = "secret-team";
const PLACEHOLDER_NAME = "逻辑项目";

function actorOf(key: string, permissions: readonly string[], pmsScope: "ALL" | "SELF" = "ALL"): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: pmsScope } };
}
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);
const foreignActor = () => actorOf("foreign", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
const granteeActor = () => actorOf("grantee", ["pms:view", "orca:view"]);
const weakActor = () => actorOf("weak", ["pms:view", "orca:view"]);
const scopedActor = () => actorOf("scoped", ["pms:view", "orca:view"], "SELF");

type SetupInput = { ref: string; displayName: string; projectKey?: string | null; remotes?: { name: string; url: string }[]; lastActivityAt?: string };
type WorktreeInput = { workspaceKey: string; orcaRepoId: string; name: string };

function inventoryPayload(installationId: string, instanceName: string, setups: SetupInput[], botKey: string | null, worktrees: WorktreeInput[] = []) {
  const head = "1111111111111111111111111111111111111111";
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
      ...(s.lastActivityAt ? { lastActivityAt: s.lastActivityAt } : {}),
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

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

async function createNode(key: string, name: string, ownerId: string) {
  return db.orcaBridgeNode.create({
    data: { name, tokenHash: `qa-r31-${key}-${suffix}`, tokenPrefix: `oa_qa_r31${key}_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ownerId },
  });
}

const setupByRef = (ref: string) => db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: ref } });

async function expectPluginError(promise: Promise<unknown>, status: number, code: string) {
  try {
    await promise;
  } catch (err) {
    assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError, got ${String(err)}`);
    assert.equal(err.status, status);
    assert.equal(err.code, code);
    return;
  }
  assert.fail(`expected ${status}/${code}`);
}

function assertNoNeedles(value: unknown, needles: readonly string[], label: string) {
  const json = JSON.stringify(value);
  for (const needle of needles) assert.equal(json.includes(needle), false, `${label} 泄露片段 ${needle}`);
}

const topicCommandCount = () => db.orcaCommand.count({ where: { commandType: "bot.start_topic" } });
const deniedCount = (userId: string) => db.auditLog.count({ where: { action: "denied", userId } });

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  await db.appSetting.upsert({ where: { key: "pms" }, create: { key: "pms", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r31-${suffix}`, name: "qa-r31", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "member", "foreign", "grantee", "weak", "scoped"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r31-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, memberActor());
  await syncActorRole(db, foreignActor());
  await syncActorRole(db, granteeActor());
  await syncActorRole(db, weakActor());
  await syncActorRole(db, scopedActor());

  Object.assign(names, {
    instV: `inst-r31-v-${suffix}`, instF: `inst-r31-f-${suffix}`, instF2: `inst-r31-f2-${suffix}`,
    keyLA: `github:acme/r31-la-${suffix}`, keyLB: `github:acme/r31-lb-${suffix}`, keyLX: `github:acme/r31-lx-${suffix}`,
    checkoutLA1: `R31LA1own_${suffix}`, checkoutLA2: `R31LA2foreign_${suffix}`, checkoutLB: `R31LBcheckout_${suffix}`, checkoutLX: `R31LXcheckout_${suffix}`,
    legacyA: `R31LegacyA_${suffix}`, legacyB: `R31LegacyB_${suffix}`, legacyC: `R31LegacyC_${suffix}`,
    manualLA: `R31手工项目名_${suffix}`,
  });
  Object.assign(refs, {
    la1: `r31-la1-${suffix}`, la2: `r31-la2-${suffix}`, lb1: `r31-lb1-${suffix}`, lx1: `r31-lx1-${suffix}`,
    t4a: `r31-t4a-${suffix}`, t4b: `r31-t4b-${suffix}`, t4c: `r31-t4c-${suffix}`,
  });

  const nodeV = await createNode("v", "R31ViewerNode", ids.viewer);
  const nodeF = await createNode("f", "R31ForeignGoneNode", ids.foreign);
  const nodeF2 = await createNode("f2", "R31ForeignIntranetNode", ids.foreign);
  Object.assign(ids, { nodeV: nodeV.id, nodeF: nodeF.id, nodeF2: nodeF2.id });

  // 节点 V（查看者）：LA / LB / LX 各一个检出；节点 F（稍后删除）：LA 的第二个检出（同一 origin 真实归并）
  await ingestBridgeSyncV3(db, nodeV, inventoryPayload(names.instV, `R31ViewerInst_${suffix}`, [
    { ref: refs.la1, displayName: names.checkoutLA1, projectKey: names.keyLA, remotes: [{ name: "origin", url: `https://github.com/acme/r31-la-${suffix}.git` }] },
    { ref: refs.lb1, displayName: names.checkoutLB, projectKey: names.keyLB, remotes: [{ name: "origin", url: `https://github.com/acme/r31-lb-${suffix}.git` }] },
    { ref: refs.lx1, displayName: names.checkoutLX, projectKey: names.keyLX, remotes: [{ name: "origin", url: `https://github.com/acme/r31-lx-${suffix}.git` }] },
  ], `bot-r31-v-${suffix}`), new Date());
  await ingestBridgeSyncV3(db, nodeF, inventoryPayload(names.instF, `R31ForeignGoneInst_${suffix}`, [
    { ref: refs.la2, displayName: names.checkoutLA2, projectKey: names.keyLA, remotes: [{ name: "origin", url: `https://github.com/acme/r31-la-${suffix}.git` }] },
  ], null), new Date());

  // 节点 F2（T4）：同一逻辑项目的三个检出，主远端与 native projectKey 都在内网 forge 上；第二 / 三检出的名字就是内网主机名
  const t4Origin = `ssh://git@${T4_FORGE}:2222/${T4_OWNER}/r31-core.git`;
  const t4Native = `git:${T4_FORGE}/${T4_OWNER}/r31-core`;
  await ingestBridgeSyncV3(db, nodeF2, inventoryPayload(names.instF2, `R31IntranetInst_${suffix}`, [
    {
      ref: refs.t4a, displayName: `R31Core_${suffix}`, projectKey: t4Native, lastActivityAt: new Date().toISOString(),
      remotes: [
        { name: "origin", url: t4Origin },
        { name: "mirror", url: "git@nas:r31-mirror.git" },
        { name: "backup", url: "nas:r31-backup" },
        { name: "corp", url: `https://${T4_CORP}/${T4_OWNER}/r31-core.git` },
        { name: "lan", url: `http://${T4_IP}:3000/${T4_OWNER}/r31-core.git` },
        { name: "public", url: "https://github.com/acme/r31-core.git" },
      ],
    },
    { ref: refs.t4b, displayName: T4_FORGE, projectKey: t4Native, remotes: [{ name: "origin", url: t4Origin }], lastActivityAt: ago(3_600_000) },
    { ref: refs.t4c, displayName: "nas", projectKey: t4Native, remotes: [{ name: "origin", url: t4Origin }], lastActivityAt: ago(2 * 3_600_000) },
  ], null, [{ workspaceKey: `wt-r31-${suffix}`, orcaRepoId: refs.t4a, name: `r31-wt-${suffix}` }]), new Date());

  const [la1, la2, lb1, lx1, t4a] = await Promise.all([refs.la1, refs.la2, refs.lb1, refs.lx1, refs.t4a].map(setupByRef));
  Object.assign(ids, {
    setupLA1: la1.id, setupLA2: la2.id, setupLB: lb1.id, setupLX: lx1.id, setupT4a: t4a.id,
    instanceV: la1.instanceId, instanceF: la2.instanceId, instanceF2: t4a.instanceId,
    logicalLA: la1.projectId!, logicalLB: lb1.projectId!, logicalLX: lx1.projectId!, logicalT4: t4a.projectId!,
    repoLA: la1.legacyRepoId!, repoLB: lb1.legacyRepoId!, repoLX: lx1.legacyRepoId!, repoT4: t4a.legacyRepoId!,
  });
  assert.equal(la2.projectId, ids.logicalLA, "节点 F 的检出应由同一 origin 真实归并进 LA");
  // LA 手工名；legacy 仓库名与任何检出名都不同：出现它就说明回退到了 legacy 仓库名
  await db.orcaProject.update({ where: { id: ids.logicalLA }, data: { customName: names.manualLA } });
  await db.orcaRepo.update({ where: { id: ids.repoLA }, data: { displayName: names.legacyA } });
  await db.orcaRepo.update({ where: { id: ids.repoLB }, data: { displayName: names.legacyB } });
  // T4 逻辑项目主页指向内网 forge
  await db.orcaProject.update({ where: { id: ids.logicalT4 }, data: { webUrl: `https://${T4_FORGE}/${T4_OWNER}/r31-core` } });
  // T4 worktree 的 linkedPr / linkedIssue 直接写库（ingest 载荷不带 href 字段）
  await db.orcaWorktree.updateMany({
    where: { instanceId: ids.instanceF2, workspaceKey: `wt-r31-${suffix}` },
    data: {
      linkedPrJson: JSON.stringify({ number: 7, title: "r31 pr", url: `http://nas/${T4_OWNER}/r31-core/pulls/7`, href: `https://${T4_FORGE}/${T4_OWNER}/r31-core/pulls/7` }),
      linkedIssueJson: JSON.stringify({ number: 3, title: "r31 issue", url: `https://${T4_CORP}/${T4_OWNER}/r31-core/issues/3` }),
    },
  });

  const botV = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: `bot-r31-v-${suffix}` } });
  Object.assign(ids, { botV: botV.id, hostV: botV.hostId });
  await db.orcaBot.update({ where: { id: ids.botV }, data: { roleTag: "coordinator", ownerUserId: ids.viewer } });
  await db.orcaBotGrant.create({ data: { botId: ids.botV, granteeUserId: ids.grantee, grantedById: ids.viewer } });
  await db.orcaBotGrant.create({ data: { botId: ids.botV, granteeUserId: ids.weak, grantedById: ids.viewer } });
  await db.orcaBotGrant.create({ data: { botId: ids.botV, granteeUserId: ids.scoped, grantedById: ids.viewer } });

  // 纯 legacy 仓库（不挂任何逻辑项目）
  const repoC = await db.orcaRepo.create({
    data: { repoKey: `r31-legacy-c-${suffix}`, hostId: ids.hostV, orcaRepoId: `r31-legacy-c-repo-${suffix}`, displayName: names.legacyC, kind: "git" },
  });
  ids.repoC = repoC.id;

  // OA 项目 P：三条绑定 (a) LA (b) LB (c) 纯 legacy；查看者 owner，member / scoped 是普通成员
  const project = await db.project.create({
    data: { code: `QAR31${suffix}`.toUpperCase().slice(0, 20), name: "QA Round31 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }, { userId: ids.scoped, role: "member" }] } },
  });
  ids.project = project.id;
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ids.repoLA, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalLA, defaultHostSetupId: ids.setupLA1, hostPolicy: "PINNED", createdById: ids.viewer } });
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ids.repoLB, isPrimary: false, targetBranch: "main", orcaProjectRefId: ids.logicalLB, createdById: ids.viewer } });
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ids.repoC, isPrimary: false, targetBranch: "main", orcaProjectRefId: null, createdById: ids.viewer } });
  // T4 逻辑项目绑定到 P（成员经它可见 LT4）
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ids.repoT4, isPrimary: false, targetBranch: "main", orcaProjectRefId: ids.logicalT4, createdById: ids.foreign } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botV, isPrimary: true, createdById: ids.viewer } });

  // P2：scoped 可见的另一项目，绑定 LX（T3 对照：可见但未绑定到 P 的逻辑项目）
  const project2 = await db.project.create({
    data: { code: `QAR31B${suffix}`.toUpperCase().slice(0, 20), name: "QA Round31 项目二", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.scoped, role: "member" }] } },
  });
  ids.project2 = project2.id;
  await db.projectOrcaBinding.create({ data: { projectId: project2.id, repoId: ids.repoLX, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalLX, createdById: ids.viewer } });

  // Q：scoped 不可见的私有项目（scoped 不是成员）
  const projectQ = await db.project.create({
    data: { code: `QAR31Q${suffix}`.toUpperCase().slice(0, 20), name: "QA Round31 隐秘项目", visibility: "PRIVATE", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }] } },
  });
  ids.projectQ = projectQ.id;

  ids.task = (await db.task.create({ data: { projectId: project.id, reporterId: ids.viewer, title: `R31 可见任务 ${suffix}`, status: "TODO", priority: "MEDIUM", no: 31 } })).id;

  // T1 初始形态：LA / LB 的全部检出都已移除
  await db.orcaHostSetup.updateMany({ where: { id: { in: [ids.setupLA1, ids.setupLA2, ids.setupLB] } }, data: { removedAt: new Date() } });
});

after(async () => {
  try {
    await db.orcaTaskLink.deleteMany({ where: { createdById: { in: [ids.viewer, ids.member, ids.grantee, ids.weak, ids.scoped] } } });
    await db.task.deleteMany({ where: { id: ids.task } });
    for (const p of [ids.project, ids.project2, ids.projectQ]) {
      if (!p) continue;
      await db.projectOrcaBot.deleteMany({ where: { projectId: p } });
      await db.projectOrcaBinding.deleteMany({ where: { projectId: p } });
      await db.projectMember.deleteMany({ where: { projectId: p } });
      await db.project.deleteMany({ where: { id: p } });
    }
  } catch {
    // 清理失败不影响测试结论（行均带随机后缀，不干扰其他测试）
  }
  await db.$disconnect();
});

type Summary = {
  connected: { orcaProjectId: string | null; name: string }[];
  bindings: { orcaProjectRefId: string | null; repo: { displayName: string } }[];
  logicalProjects: { orcaProjectId: string; displayName: string }[];
};
const summaryOf = async (actor: OrcaActor) => (await getProjectOrcaSummary(db, actor, ids.project)) as unknown as Summary;

function assertBindingNames(summary: Summary, expected: { la: string; lb: string; legacy: string }, label: string) {
  const connectedByRef = new Map(summary.connected.map((c) => [c.orcaProjectId, c.name]));
  assert.equal(connectedByRef.get(ids.logicalLA), expected.la, `${label} connected(a)`);
  assert.equal(connectedByRef.get(ids.logicalLB), expected.lb, `${label} connected(b)`);
  assert.equal(connectedByRef.get(null), expected.legacy, `${label} connected(c)`);
  const bindingByRef = new Map(summary.bindings.map((b) => [b.orcaProjectRefId, b.repo.displayName]));
  assert.equal(bindingByRef.get(ids.logicalLA), expected.la, `${label} bindings(a)`);
  assert.equal(bindingByRef.get(ids.logicalLB), expected.lb, `${label} bindings(b)`);
  assert.equal(bindingByRef.get(null), expected.legacy, `${label} bindings(c)`);
}

const legacyNeedlesAB = () => [names.legacyA, names.legacyB];

describe("R31-M1 无有效检出的逻辑项目绑定：中性占位，绝不回退 legacy 仓库名 / 手工名", () => {
  it("已移除形态：四个表面的绑定展示名都是「逻辑项目」，纯 legacy 绑定保留仓库名", async () => {
    for (const [label, actor] of [["viewer", viewerActor()], ["member", memberActor()]] as const) {
      const summary = await summaryOf(actor);
      assertBindingNames(summary, { la: PLACEHOLDER_NAME, lb: PLACEHOLDER_NAME, legacy: names.legacyC }, `${label} 项目摘要`);
      assertNoNeedles(JSON.stringify(summary), [names.manualLA], `${label} 手工名不外露`);
      assertNoNeedles([summary.connected, summary.bindings.map((b) => b.repo.displayName), summary.logicalProjects], legacyNeedlesAB(), `${label} 不回退 legacy 仓库名`);

      const dispatch = await getProjectOrcaDispatchOptions(db, actor, ids.project);
      const dispatchNames = new Map(dispatch.repos.map((r) => [r.id, r.displayName]));
      assert.equal(dispatchNames.get(ids.repoLA), PLACEHOLDER_NAME, `${label} dispatch(a)`);
      assert.equal(dispatchNames.get(ids.repoLB), PLACEHOLDER_NAME, `${label} dispatch(b)`);
      assert.equal(dispatchNames.get(ids.repoC), names.legacyC, `${label} dispatch(c)`);
      assertNoNeedles(dispatch.repos, legacyNeedlesAB(), `${label} dispatch 仓库名`);

      const convertible = await listConvertibleBoundProjectsForUser(db, actor);
      const conv = convertible.find((p) => p.projectId === ids.project);
      assert.ok(conv, `${label} 可转换项目列表缺少 P`);
      const convNames = new Map(conv.repos.map((r) => [r.id, r.displayName]));
      assert.equal(convNames.get(ids.repoLA), PLACEHOLDER_NAME, `${label} convertible(a)`);
      assert.equal(convNames.get(ids.repoLB), PLACEHOLDER_NAME, `${label} convertible(b)`);
      assert.equal(convNames.get(ids.repoC), names.legacyC, `${label} convertible(c)`);
      assertNoNeedles(conv.repos, legacyNeedlesAB(), `${label} convertible 仓库名`);

      const cards = await listAccessibleBoundProjects(db, actor);
      const card = cards.find((p) => p.projectId === ids.project);
      assert.ok(card, `${label} 成员卡片缺少 P`);
      const cardNames = new Map(card.repos.map((r) => [r.id, r.displayName]));
      assert.equal(cardNames.get(ids.repoLA), PLACEHOLDER_NAME, `${label} 成员卡片(a)`);
      assert.equal(cardNames.get(ids.repoLB), PLACEHOLDER_NAME, `${label} 成员卡片(b)`);
      assert.equal(cardNames.get(ids.repoC), names.legacyC, `${label} 成员卡片(c)`);
      assertNoNeedles(card.repos, legacyNeedlesAB(), `${label} 成员卡片仓库名`);
    }
  });

  it("stale 实例形态：节点删除后结论不变", async () => {
    // LA1 保持已移除；恢复 LA2 后删除节点 F：LA 的检出全部落在 stale 实例上
    await db.orcaHostSetup.update({ where: { id: ids.setupLA2 }, data: { removedAt: null } });
    await deleteBridgeNode(db, foreignActor(), ids.nodeF);
    try {
      for (const [label, actor] of [["viewer", viewerActor()], ["member", memberActor()]] as const) {
        const summary = await summaryOf(actor);
        assertBindingNames(summary, { la: PLACEHOLDER_NAME, lb: PLACEHOLDER_NAME, legacy: names.legacyC }, `${label} stale 形态`);
        assertNoNeedles(JSON.stringify(summary), [names.manualLA], `${label} stale 形态手工名不外露`);
        assertNoNeedles([summary.connected, summary.bindings.map((b) => b.repo.displayName)], legacyNeedlesAB(), `${label} stale 形态不回退 legacy 仓库名`);
      }
    } finally {
      await db.orcaHostSetup.update({ where: { id: ids.setupLA2 }, data: { removedAt: new Date() } });
    }
  });

  it("对照：恢复检出后 (a) 是手工名、(b) 是检出派生名，绝不是 legacy 仓库名", async () => {
    await db.orcaHostSetup.updateMany({ where: { id: { in: [ids.setupLA1, ids.setupLB] } }, data: { removedAt: null } });
    // 恢复后的形态有意保留：T2/T3 需要 LA 有有效检出
    for (const [label, actor] of [["viewer", viewerActor()], ["member", memberActor()]] as const) {
      const summary = await summaryOf(actor);
      assertBindingNames(summary, { la: names.manualLA, lb: names.checkoutLB, legacy: names.legacyC }, `${label} 恢复后`);
      assertNoNeedles([summary.connected, summary.bindings.map((b) => b.repo.displayName)], legacyNeedlesAB(), `${label} 恢复后不回退 legacy 仓库名`);
    }
  });
});

describe("R31-M2 enqueueBotTopic 写锁内复查：beforeCommit 竞态整体回滚", () => {
  it("(i) 提交前解绑：404 + 0 命令 0 关联 + denied +1 + 不唤醒；恢复绑定后同一请求成功", async () => {
    const viewer = viewerActor();
    const subject = `R31 竞态话题一 ${suffix}`;
    const binding = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: ids.project, orcaProjectRefId: ids.logicalLA } });
    const wakeCalls: unknown[] = [];
    const wakeFetch = (async () => { wakeCalls.push(1); return new Response("ok"); }) as typeof fetch;

    const commandsBefore = await topicCommandCount();
    const linksBefore = await db.orcaTaskLink.count();
    const deniedBefore = await deniedCount(ids.viewer);
    await expectPluginError(
      enqueueBotTopic(db, viewer, ids.botV, { subject, body: "请同步进展", oaProjectId: ids.project, orcaProjectRefId: ids.logicalLA, taskIds: [ids.task] }, {
        wakeFetch,
        beforeCommit: async () => { await db.projectOrcaBinding.delete({ where: { id: binding.id } }); },
      }),
      404, "not_found",
    );
    assert.equal(await topicCommandCount(), commandsBefore, "解绑竞态不应下发命令");
    assert.equal(await db.orcaTaskLink.count(), linksBefore, "解绑竞态不应写关联");
    assert.equal(await deniedCount(ids.viewer), deniedBefore + 1, "解绑竞态应落一条 denied 审计");
    assert.equal(wakeCalls.length, 0, "失败入队绝不唤醒");
    const payloads = await db.orcaCommand.findMany({ where: { commandType: "bot.start_topic" }, select: { payloadJson: true } });
    assertNoNeedles(payloads.map((p) => p.payloadJson), [subject], "命令载荷不应含竞态话题标题");

    // 恢复绑定：同一请求成功入队并写关联
    await db.projectOrcaBinding.create({ data: { projectId: ids.project, repoId: ids.repoLA, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalLA, defaultHostSetupId: ids.setupLA1, hostPolicy: "PINNED", createdById: ids.viewer } });
    const ok = await enqueueBotTopic(db, viewer, ids.botV, { subject: `R31 恢复话题 ${suffix}`, body: "请同步进展", oaProjectId: ids.project, orcaProjectRefId: ids.logicalLA, taskIds: [ids.task] }, { wakeFetch });
    assert.equal(await topicCommandCount(), commandsBefore + 1);
    assert.ok((await db.orcaTaskLink.count()) > linksBefore, "成功入队应写任务关联");
    assert.ok(ok.commandId);
  });

  it("(ii) 提交前改名：命令载荷的 contextBlock 用新名而非旧名", async () => {
    const viewer = viewerActor();
    const newName = `R31新手工名_${suffix}`;
    const topic = await enqueueBotTopic(db, viewer, ids.botV, { subject: `R31 改名话题 ${suffix}`, body: "请同步进展", oaProjectId: ids.project, orcaProjectRefId: ids.logicalLA }, {
      beforeCommit: async () => { await db.orcaProject.update({ where: { id: ids.logicalLA }, data: { customName: newName } }); },
    });
    const command = await db.orcaCommand.findUniqueOrThrow({ where: { id: topic.commandId } });
    const payload = JSON.parse(command.payloadJson) as { contextBlock?: string };
    assert.equal(payload.contextBlock?.includes(newName), true, "contextBlock 应带写锁内读到的新名");
    assert.equal(payload.contextBlock?.includes(names.manualLA), false, "contextBlock 不应带锁外预检时的旧名");
  });

  it("(iii) 提交前撤销 Bot 授权：404 + 0 命令 0 关联 + denied +1", async () => {
    const grantee = granteeActor();
    const commandsBefore = await topicCommandCount();
    const linksBefore = await db.orcaTaskLink.count();
    const deniedBefore = await deniedCount(ids.grantee);
    await expectPluginError(
      enqueueBotTopic(db, grantee, ids.botV, { subject: `R31 撤权话题 ${suffix}`, body: "请同步进展" }, {
        beforeCommit: async () => { await db.orcaBotGrant.deleteMany({ where: { botId: ids.botV, granteeUserId: ids.grantee } }); },
      }),
      404, "not_found",
    );
    assert.equal(await topicCommandCount(), commandsBefore);
    assert.equal(await db.orcaTaskLink.count(), linksBefore);
    assert.equal(await deniedCount(ids.grantee), deniedBefore + 1);
  });

  it("(iv) 提交前失去 orca:view：403 + 0 命令 0 关联 + denied +1", async () => {
    const weak = weakActor();
    const commandsBefore = await topicCommandCount();
    const linksBefore = await db.orcaTaskLink.count();
    const deniedBefore = await deniedCount(ids.weak);
    await expectPluginError(
      enqueueBotTopic(db, weak, ids.botV, { subject: `R31 失权话题 ${suffix}`, body: "请同步进展" }, {
        beforeCommit: async () => { await syncActorRole(db, actorOf("weak", ["pms:view"])); },
      }),
      403, "forbidden",
    );
    assert.equal(await topicCommandCount(), commandsBefore);
    assert.equal(await db.orcaTaskLink.count(), linksBefore);
    assert.equal(await deniedCount(ids.weak), deniedBefore + 1);
    // 恢复权限，避免影响后续用例
    await syncActorRole(db, weakActor());
  });

  it("(v) 提交前目标 OA 项目变为不可见：写锁内先复查 OA 项目可见性，404  OA 项目语义 + denied entityType=project", async () => {
    const scoped = scopedActor();
    const memberRow = await db.projectMember.findFirstOrThrow({ where: { projectId: ids.project, userId: ids.scoped } });
    const projectRow = await db.project.findUniqueOrThrow({ where: { id: ids.project }, select: { visibility: true } });
    const commandsBefore = await topicCommandCount();
    const linksBefore = await db.orcaTaskLink.count();
    const deniedBefore = await deniedCount(ids.scoped);
    let caught: OrcaPluginError | null = null;
    try {
      await enqueueBotTopic(db, scoped, ids.botV, { subject: `R31 项目失可见话题 ${suffix}`, body: "请同步进展", oaProjectId: ids.project, orcaProjectRefId: ids.logicalLA, taskIds: [] }, {
        beforeCommit: async () => {
          await db.projectMember.delete({ where: { id: memberRow.id } });
          if (canSeeOaProject(await resolveV3Access(db, scoped), ids.project)) {
            await db.project.update({ where: { id: ids.project }, data: { visibility: "PRIVATE" } });
          }
          assert.equal(canSeeOaProject(await resolveV3Access(db, scoped), ids.project), false, "前提：提交前 P 对 scoped 已不可见");
        },
      });
    } catch (err) {
      assert.ok(err instanceof OrcaPluginError, `expected OrcaPluginError, got ${String(err)}`);
      caught = err;
    } finally {
      await db.projectMember.create({ data: { projectId: ids.project, userId: ids.scoped, role: memberRow.role } });
      await db.project.update({ where: { id: ids.project }, data: { visibility: projectRow.visibility } });
    }
    assert.ok(caught, "项目失可见竞态应拒绝");
    // 错误语义必须是 OA 项目（而非逻辑项目）：证明写锁内 OA 项目可见性先于逻辑项目复查
    assert.equal(caught.status, 404);
    assert.equal(caught.code, "not_found");
    assert.equal(caught.message, "关联的 OA 项目不存在或无权访问");
    assert.equal(await topicCommandCount(), commandsBefore, "不应下发命令");
    assert.equal(await db.orcaTaskLink.count(), linksBefore, "不应写关联");
    assert.equal(await deniedCount(ids.scoped), deniedBefore + 1, "应恰好 +1 denied");
    const auditRow = await db.auditLog.findFirst({ where: { action: "denied", userId: ids.scoped }, orderBy: { createdAt: "desc" }, select: { entityType: true, entityId: true } });
    assert.deepEqual(auditRow, { entityType: "project", entityId: ids.project });
    assert.equal(canSeeOaProject(await resolveV3Access(db, scoped), ids.project), true, "恢复后 P 应对 scoped 重新可见（M3 前提）");
  });
});

describe("R31-M3 OA 项目可见性优先：绑定关系不可探测", () => {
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

  it("不可见 OA 项目：绑定前后同一个 404 / 同一条审计 / 恰好 +1 denied", async () => {
    const scoped = scopedActor();
    // 前提：scoped 的 PMS 数据范围看不到私有项目 Q，但 LA 经绑定到可见项目 P 对 scoped 可见
    const access = await resolveV3Access(db, scoped);
    assert.equal(canSeeOaProject(access, ids.projectQ), false, "前提：Q 对 scoped 不可见");
    assert.equal(canSeeOaProject(access, ids.project), true, "前提：P 对 scoped 可见");
    assert.equal(access.orcaProjectIds.has(ids.logicalLA), true, "前提：LA 经 P 对 scoped 可见");

    const commandsBefore = await topicCommandCount();
    const linksBefore = await db.orcaTaskLink.count();

    // 第一次：Q 未绑定 LA
    const denied0 = await deniedCount(ids.scoped);
    const first = await capture(enqueueBotTopic(db, scoped, ids.botV, { subject: `R31 探测一 ${suffix}`, body: "请同步进展", oaProjectId: ids.projectQ, orcaProjectRefId: ids.logicalLA }));
    const auditFirst = await latestDenied(ids.scoped);
    const denied1 = await deniedCount(ids.scoped);

    // 直接入库绑定 Q–LA 后第二次：错误三元组 / 响应体 / 审计行完全一致
    await db.projectOrcaBinding.create({ data: { projectId: ids.projectQ, repoId: ids.repoLA, isPrimary: false, orcaProjectRefId: ids.logicalLA, createdById: ids.viewer } });
    const second = await capture(enqueueBotTopic(db, scoped, ids.botV, { subject: `R31 探测二 ${suffix}`, body: "请同步进展", oaProjectId: ids.projectQ, orcaProjectRefId: ids.logicalLA }));
    const auditSecond = await latestDenied(ids.scoped);
    const denied2 = await deniedCount(ids.scoped);

    assert.deepEqual(second.triple, first.triple, "绑定前后错误三元组必须一致");
    assert.deepEqual(second.body, first.body, "绑定前后响应体必须一致");
    assert.equal(first.status, 404);
    assert.equal(first.triple.code, "not_found");
    assert.equal(denied1 - denied0, 1, "第一次恰好 +1 denied");
    assert.equal(denied2 - denied1, 1, "第二次恰好 +1 denied");
    assert.deepEqual(auditSecond, auditFirst, "绑定前后审计行必须一致");
    assert.deepEqual(auditFirst, { entityType: "project", entityId: ids.projectQ, detail: "越权拦截：发起 Bot 话题时引用了不存在或无权访问的 OA 项目" });

    // 不存在的 OA 项目：同一三元组，同样 +1
    const missing = `missing-r31-${suffix}`;
    const third = await capture(enqueueBotTopic(db, scoped, ids.botV, { subject: `R31 探测三 ${suffix}`, body: "请同步进展", oaProjectId: missing, orcaProjectRefId: ids.logicalLA }));
    assert.deepEqual(third.triple, first.triple);
    assert.equal((await deniedCount(ids.scoped)) - denied2, 1);

    assert.equal(await topicCommandCount(), commandsBefore, "三次探测都不应下发命令");
    assert.equal(await db.orcaTaskLink.count(), linksBefore, "三次探测都不应写关联");

    // 对照 1：可见 P + 已绑定 LA → 成功
    const ok = await enqueueBotTopic(db, scoped, ids.botV, { subject: `R31 合法话题 ${suffix}`, body: "请同步进展", oaProjectId: ids.project, orcaProjectRefId: ids.logicalLA });
    assert.ok(ok.commandId);
    // 对照 2：可见 P + 可见但未绑定到 P 的 LX（绑定在 P2 上）→ 逻辑项目 404 +1 denied
    const deniedBeforeControl = await deniedCount(ids.scoped);
    await expectPluginError(enqueueBotTopic(db, scoped, ids.botV, { subject: `R31 对照话题 ${suffix}`, body: "请同步进展", oaProjectId: ids.project, orcaProjectRefId: ids.logicalLX }), 404, "not_found");
    assert.equal((await deniedCount(ids.scoped)) - deniedBeforeControl, 1);
    const controlAudit = await latestDenied(ids.scoped);
    assert.equal(controlAudit.entityType, "orca_project");
    assert.equal(controlAudit.entityId, ids.logicalLX);
  });
});

describe("R31-M4 成员投影：非公网远端主机按 host 解析脱敏", () => {
  it("前提：库行与所有者投影保留原始内网 key", async () => {
    const persisted = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalT4 } });
    assert.equal(persisted.projectKey, `git:${T4_FORGE}/${T4_OWNER}/r31-core`);
    assert.equal(persisted.primaryRemoteKey, `git:${T4_FORGE}/${T4_OWNER}/r31-core`);
  });

  it("成员投影：列表与详情无任何内网主机 / owner 路径，SCP 单段主机远端 url 置空", async () => {
    const member = memberActor();
    const needles = ["home.arpa", T4_CORP, T4_IP, T4_OWNER, "@nas", "nas:", "//nas"];
    const rows = await listLogicalProjects(db, member) as unknown as { id: string; projectKey: string; displayName: string; aliases: string[]; remoteKeys: string[]; primaryRemoteKey: string | null }[];
    const row = rows.find((p) => p.id === ids.logicalT4);
    assert.ok(row, "成员列表缺少 T4 逻辑项目");
    assertNoNeedles(row, needles, "成员列表");
    assert.equal(row.aliases.some((a) => a.includes(T4_FORGE) || a === "nas"), false, "别名不得含内网主机");
    assert.equal(row.displayName.includes(T4_FORGE), false);
    assert.equal(row.remoteKeys.includes(`git:内网地址/r31-core`), true);
    assert.equal(row.primaryRemoteKey, "git:内网地址/r31-core");
    assert.equal(row.projectKey, "git:内网地址/r31-core");
    const persisted = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalT4 } });
    const rawKeys = JSON.parse(persisted.remoteKeysJson) as string[];
    assert.deepEqual([...row.remoteKeys].sort(), [...new Set(rawKeys.map(memberSafeRemoteKey))].sort(), "每个 remoteKey 都是 memberSafeRemoteKey 投影");

    const detail = await getLogicalProject(db, member, ids.logicalT4) as unknown as {
      projectKey: string; primaryRemoteKey: string | null; webUrl: string | null; aliases: string[]; displayName: string;
      setups: { orcaRepoId: string; displayName: string; pushRemoteKey: string | null; remotes: { name: string; url: string | null }[]; worktrees: { linkedPr: unknown; linkedIssue: unknown }[] }[];
      removedSetups?: { orcaRepoId: string; displayName: string }[];
    };
    assertNoNeedles(detail, needles, "成员详情");
    assert.equal(detail.projectKey, "git:内网地址/r31-core");
    assert.equal(detail.primaryRemoteKey, "git:内网地址/r31-core");
    assert.equal(detail.webUrl, null, "内网 webUrl 置空");
    assert.equal(detail.aliases.some((a) => a.includes(T4_FORGE) || a === "nas"), false);
    assert.ok(detail.setups.length >= 1);
    const detailed = detail.setups.find((s) => s.remotes.some((r) => r.name === "mirror"));
    assert.ok(detailed, "详情缺少带完整远端清单的检出");
    const byName = new Map(detailed.remotes.map((r) => [r.name, r.url]));
    assert.equal(byName.get("origin"), null, "origin 内网远端 url 置空");
    assert.equal(byName.get("mirror"), null, "scp user@host 远端 url 置空");
    assert.equal(byName.get("backup"), null, "scp 单段主机远端 url 置空");
    assert.equal(byName.get("corp"), null, ".corp 远端 url 置空");
    assert.equal(byName.get("lan"), null, "内网 IP 远端 url 置空");
    assert.equal(byName.get("public"), "https://github.com/acme/r31-core.git", "公网远端原样保留");
    for (const setup of detail.setups) {
      if (setup.pushRemoteKey) assert.equal(setup.pushRemoteKey.includes(T4_FORGE), false, "pushRemoteKey 脱敏");
      assert.equal(setup.remotes.every((r) => r.url === null || !r.url.includes(T4_FORGE)), true, "任何检出的远端都不含内网主机");
    }
    // 以内网主机命名的检出：成员投影 displayName 一律是占位符，绝不保留原始主机名
    const allSetupRows = [...detail.setups, ...(detail.removedSetups ?? [])];
    assert.equal(allSetupRows.some((s) => s.displayName === "nas"), false, "检出名不得保留单段内网主机 nas");
    assert.equal(allSetupRows.some((s) => s.displayName.includes(T4_FORGE)), false, "检出名不得含内网 forge 主机");
    assert.equal(allSetupRows.find((s) => s.orcaRepoId === refs.t4c)?.displayName, "内网地址", "nas 检出名应为占位符");
    assert.equal(allSetupRows.find((s) => s.orcaRepoId === refs.t4b)?.displayName, "内网地址", "forge 检出名应为占位符");

    const main = detail.setups.find((s) => s.worktrees.length > 0);
    assert.ok(main, "详情缺少 worktree");
    const wt = main.worktrees[0] as { linkedPr: { url?: string | null; href?: string | null } | null; linkedIssue: { url?: string | null } | null };
    assert.equal(wt.linkedPr?.url ?? null, null, "linkedPr 内网 url 置空");
    assertNoNeedles([wt.linkedPr, wt.linkedIssue], needles, "worktree 链接");
  });

  it("所有者对照：列表与详情保留原始 key / 远端 / webUrl / 别名", async () => {
    const foreign = foreignActor();
    const rows = await listLogicalProjects(db, foreign) as unknown as { id: string; projectKey: string; primaryRemoteKey: string | null; remoteKeys: string[]; aliases: string[] }[];
    const row = rows.find((p) => p.id === ids.logicalT4);
    assert.ok(row, "所有者列表缺少 T4 逻辑项目");
    assert.equal(row.projectKey, `git:${T4_FORGE}/${T4_OWNER}/r31-core`);
    assert.equal(row.primaryRemoteKey, `git:${T4_FORGE}/${T4_OWNER}/r31-core`);
    assert.equal(row.aliases.includes(T4_FORGE), true, "所有者投影保留主机名别名");

    const detail = await getLogicalProject(db, foreign, ids.logicalT4) as unknown as {
      projectKey: string; primaryRemoteKey: string | null; webUrl: string | null;
      setups: { orcaRepoId: string; displayName: string; pushRemoteKey: string | null; remotes: { name: string; url: string | null }[] }[];
    };
    assert.equal(detail.projectKey, `git:${T4_FORGE}/${T4_OWNER}/r31-core`);
    assert.equal(detail.primaryRemoteKey, `git:${T4_FORGE}/${T4_OWNER}/r31-core`);
    assert.equal(detail.webUrl, `https://${T4_FORGE}/${T4_OWNER}/r31-core`);
    assert.equal(detail.setups.find((s) => s.orcaRepoId === refs.t4c)?.displayName, "nas", "所有者保留 nas 检出原始名");
    assert.equal(detail.setups.find((s) => s.orcaRepoId === refs.t4b)?.displayName, T4_FORGE, "所有者保留 forge 检出原始名");
    const setupA = detail.setups.find((s) => s.orcaRepoId === refs.t4a);
    assert.ok(setupA);
    assert.equal(setupA.pushRemoteKey, `git:${T4_FORGE}/${T4_OWNER}/r31-core`);
    // 与库中 remotesJson 原样一致（ingest 自己的规范化口径）
    const stored = await db.orcaHostSetup.findUniqueOrThrow({ where: { id: ids.setupT4a } });
    const storedRemotes = (JSON.parse(stored.remotesJson) as { name: string; url: string }[]);
    const dtoByName = new Map(setupA.remotes.map((r) => [r.name, r.url]));
    for (const remote of storedRemotes) {
      assert.equal(dtoByName.get(remote.name), remote.url, `所有者远端 ${remote.name} 原样保留`);
    }
    assert.ok(dtoByName.get("mirror")?.includes("nas"), "所有者保留 scp 内网远端");
    assert.ok(dtoByName.get("backup")?.includes("nas"), "所有者保留单段主机远端");
  });

  it("纯函数：parseRemoteLocation / remoteUrlHost / isInternalHost / redactInternalHosts / redactKnownHosts", () => {
    assert.deepEqual(parseRemoteLocation(`ssh://git@${T4_FORGE}:2222/${T4_OWNER}/r31-core.git`), { host: T4_FORGE, path: `/${T4_OWNER}/r31-core.git` });
    assert.equal(remoteUrlHost("git@nas:r31-mirror.git"), "nas");
    assert.equal(remoteUrlHost("nas:r31-backup"), "nas");
    assert.equal(remoteUrlHost(`https://${T4_CORP}/${T4_OWNER}/r31-core.git`), T4_CORP);
    assert.equal(remoteUrlHost(`http://${T4_IP}:3000/${T4_OWNER}/r31-core.git`), T4_IP);
    assert.equal(remoteUrlHost("https://github.com/acme/r31-core.git"), "github.com");
    assert.equal(remoteUrlHost("git@[fd00::1]:team/repo.git"), "fd00::1");
    assert.deepEqual(parseRemoteLocation("git@[fd00::1]:team/repo.git"), { host: "fd00::1", path: "team/repo.git" });
    assert.equal(parseRemoteLocation("C:\\repo"), null);
    assert.equal(parseRemoteLocation("/srv/git/x.git"), null);
    assert.equal(parseRemoteLocation("file:///x"), null);
    // canonical key 口径不变：单段路径得不出 key
    assert.equal(canonicalRemoteKey("git@nas:r31-mirror.git"), null);
    assert.equal(canonicalRemoteKey("nas:r31-backup"), null);

    for (const host of ["x.corp", "x.home", "x.private", "x.localdomain", "corp", "::ffff:10.0.0.1", T4_CORP, T4_FORGE]) {
      assert.equal(isInternalHost(host), true, `${host} 应判内网`);
    }
    assert.equal(isInternalHost("github.com"), false);

    assert.equal(redactInternalHosts("https://github.com/acme/x"), "https://github.com/acme/x");
    assert.equal(redactInternalHosts("git@github.com:acme/x.git"), "git@github.com:acme/x.git");
    const once = redactInternalHosts(`git@nas:repo.git http://nas/x ssh://git@forge.x.home.arpa:2222/a/b.git http://${T4_IP}:3000/a/b`);
    assert.equal(once.includes("nas"), false);
    assert.equal(redactInternalHosts(once), once, "幂等");

    assert.equal(redactKnownHosts("nas-repo nasa nas", ["nas"]), "nas-repo nasa 内网地址");
    assert.equal(redactKnownHosts("nas.example.com nas:22", ["nas"]), "nas.example.com 内网地址");
    assert.equal(redactKnownHosts("x", []), redactInternalHosts("x"));
  });
});
