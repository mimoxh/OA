// OA × Orca v5 Phase 1 QA round-30：逻辑项目与群组键边界收口 ——
// (M1) 项目 Orca 摘要 / 任务简报 / 话题简报 / 会话详情 / 总览与逻辑项目详情共用同一个查看者级有效检出范围，已连接清单不回退 legacy 仓库名；
// (M2) Bot 话题引用的逻辑项目必须对调用方可见且绑定到所选 OA 项目，会话详情读时复核历史引用；
// (M3) groupKey 按库里的完整分组判定，四种视图得到同一个不透明键；(M4) 成员投影对他人仍有效检出的内网远端主机脱敏。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import { loadOrcaOverview } from "@/lib/orca/v3/overview";
import { loadInstanceNodeResolution } from "@/lib/orca/v3/session-link";
import { opaqueGroupKey } from "@/lib/orca/v3/session-derive";
import { buildTaskBriefContext } from "@/lib/orca/v3/task-links";
import { enqueueBotTopic } from "@/lib/orca/v3/write-actions";
import { getProjectOrcaSummary, getSessionDetail } from "@/lib/orca/service";
import { memberSafeRemoteKey } from "@/lib/orca/remotes";
import { deleteBridgeNode } from "@/lib/orca/bridge";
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
/** 节点 F（稍后删除）一侧的内网镜像主机。 */
const STALE_INTRANET_HOST = "192.168.88.9";
/** 节点 K（始终存活）一侧的内网镜像：一个内网 IP、一个内网域名。 */
const LIVE_INTRANET_IP = "10.30.40.7";
const LIVE_INTRANET_DOMAIN = "forge.r30corp.internal";
const INTRANET_OWNER = "secret-team";
const PLACEHOLDER_NAME = "逻辑项目";

function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: "ALL" } };
}
/** 节点 V 的接入人：在 shared / solo 逻辑项目上有自有检出，OA 项目 P 的负责人。 */
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
/** 节点 F（稍后删除）与节点 K（始终存活）的接入人。 */
const foreignActor = () => actorOf("foreign", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
/** 没有任何节点的纯 OA 项目成员。 */
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);

type SetupInput = { ref: string; displayName: string; projectKey?: string | null; remotes?: { name: string; url: string }[]; lastActivityAt?: string };

function inventoryPayload(installationId: string, instanceName: string, setups: SetupInput[], botKey: string | null) {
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
    worktrees: [],
    bots: botKey ? [{ orcaBotId: botKey, name: `Bot_${botKey}`, agent: "codex", specialty: "全栈研发", paused: false, chatCount: 1, tools: [], itemCounts: {}, items: [] }] : [],
    automations: [],
    runs: [],
    workers: [],
    sessions: botKey ? [{ orcaSessionId: `home-${botKey}`, sessionKind: "bot_chat", orcaBotId: botKey, title: "主会话", state: "waiting", isHomeChat: true, messageCount: 0, entries: [] }] : [],
    usage: [],
    ports: [],
  } as never;
}

const github = (repo: string) => `https://github.com/acme/${repo}.git`;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();

async function createNode(key: string, name: string, ownerId: string) {
  return db.orcaBridgeNode.create({
    data: { name, tokenHash: `qa-r30-${key}-${suffix}`, tokenPrefix: `oa_qa_r30${key}_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ownerId },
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

/** 他人检出的原始内网远端主机 / owner。 */
const intranetNeedles = () => [STALE_INTRANET_HOST, LIVE_INTRANET_IP, LIVE_INTRANET_DOMAIN, INTRANET_OWNER];
/** 他人检出（节点 F 的失效检出 + 节点 K 的有效检出）能派生出的名称、仓库名与检出 ref。 */
const foreignCheckoutNeedles = () => [
  ...intranetNeedles(),
  names.staleShared,
  names.liveShared,
  names.staleVault,
  names.liveVault,
  names.liveVaultDomain,
  refs.fShared,
  refs.kShared,
];
/** 查看者的所有者投影里连他人实例也不该出现。 */
const foreignInstanceNeedles = () => [names.instF, names.instFName, names.instK, names.instKName];

type RemoteSummary = { primary: { provider: string; label: string } | null; mirrors: { provider: string; label: string }[]; summary: string };
type ProjectRow = { id: string; projectKey: string; displayName: string; aliases: string[]; remoteKeys: string[]; primaryRemoteKey: string | null; remote: RemoteSummary; setupCount: number };
type ProjectDetail = Omit<ProjectRow, "setupCount"> & { setups: { id: string; instanceName: string; remotes: { name: string; url: string | null }[]; pushRemoteKey: string | null }[] };
type SessionRow = { id: string; groupKey: string | null; typeKey: string };
type Summary = {
  connected: { orcaProjectId: string | null; name: string }[];
  logicalProjects: { orcaProjectId: string; displayName: string; remote: RemoteSummary; checkouts: { setupId: string; instanceName: string }[] }[];
  availableLogicalProjects?: { id: string; displayName: string; remoteSummary: string | null }[];
};

const listRow = async (actor: OrcaActor, logicalId: string) => {
  const row = ((await listLogicalProjects(db, actor)) as unknown as ProjectRow[]).find((p) => p.id === logicalId);
  assert.ok(row, `逻辑项目 ${logicalId} 不在 ${actor.name} 的列表中`);
  return row;
};
const detailOf = async (actor: OrcaActor, logicalId: string) => (await getLogicalProject(db, actor, logicalId)) as unknown as ProjectDetail;
const summaryOf = async (actor: OrcaActor) => (await getProjectOrcaSummary(db, actor, ids.project)) as unknown as Summary;
const topicCommandCount = () => db.orcaCommand.count({ where: { commandType: "bot.start_topic" } });
const deniedCount = (entityId: string) => db.auditLog.count({ where: { action: "denied", entityType: "orca_project", entityId, userId: ids.viewer } });
const groupRowsOf = (list: { items: unknown[] }) => (list.items as SessionRow[]).filter((s) => s.typeKey === "group_chat");

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r30-${suffix}`, name: "qa-r30", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "foreign", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r30-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, foreignActor());
  await syncActorRole(db, memberActor());

  Object.assign(names, {
    instV: `inst-r30-v-${suffix}`, instVName: `R30ViewerNode_${suffix}`,
    instF: `inst-r30-f-${suffix}`, instFName: `R30ForeignGone_${suffix}`,
    instK: `inst-r30-k-${suffix}`, instKName: `R30ForeignLive_${suffix}`,
    sharedKey: `github:acme/r30-shared-${suffix}`, soloKey: `github:acme/r30-solo-${suffix}`, privateKey: `github:acme/r30-private-${suffix}`,
    ownShared: `r30-own-shared-${suffix}`, ownSolo: `r30-own-solo-${suffix}`,
    staleShared: `R30StaleShared_${suffix}`, liveShared: `R30LiveForeignShared_${suffix}`, privateVault: `R30PrivateVault_${suffix}`,
    staleVault: `r30-stale-vault-${suffix}`, liveVault: `r30-live-vault-${suffix}`, liveVaultDomain: `r30-live-domain-vault-${suffix}`,
    legacyRepo: `R30LegacyRepoName_${suffix}`,
  });
  Object.assign(refs, {
    fShared: `r30-a-f-shared-${suffix}`,
    kShared: `r30-b-k-shared-${suffix}`, kPrivate: `r30-b-k-private-${suffix}`,
    vShared: `r30-c-v-shared-${suffix}`, vSolo: `r30-c-v-solo-${suffix}`,
  });

  const nodeV = await createNode("v", "R30ViewerNode", ids.viewer);
  const nodeF = await createNode("f", "R30ForeignGoneNode", ids.foreign);
  const nodeK = await createNode("k", "R30ForeignLiveNode", ids.foreign);
  Object.assign(ids, { nodeV: nodeV.id, nodeF: nodeF.id, nodeK: nodeK.id });

  // 三个节点各自经真实 v3 ingest 同步：shared 逻辑项目由「同一 origin」真实归并出查看者的自有检出与另一用户的两处检出（节点 F / 节点 K），
  // 他人两处检出都更活跃且各带内网镜像远端；solo 只有查看者的检出；private 只有节点 K 的检出，不绑定任何 OA 项目
  await ingestBridgeSyncV3(db, nodeV, inventoryPayload(names.instV, names.instVName, [
    { ref: refs.vShared, displayName: names.ownShared, projectKey: names.sharedKey, remotes: [{ name: "origin", url: github(`r30-shared-${suffix}`) }], lastActivityAt: ago(2 * 86_400_000) },
    { ref: refs.vSolo, displayName: names.ownSolo, projectKey: names.soloKey, remotes: [{ name: "origin", url: github(`r30-solo-${suffix}`) }], lastActivityAt: ago(2 * 86_400_000) },
  ], `bot-r30-v-${suffix}`), new Date());
  await ingestBridgeSyncV3(db, nodeF, inventoryPayload(names.instF, names.instFName, [
    { ref: refs.fShared, displayName: names.staleShared, projectKey: names.sharedKey, remotes: [{ name: "origin", url: github(`r30-shared-${suffix}`) }, { name: "intranet", url: `http://${STALE_INTRANET_HOST}:3000/${INTRANET_OWNER}/${names.staleVault}.git` }], lastActivityAt: ago(3_600_000) },
  ], null), new Date());
  await ingestBridgeSyncV3(db, nodeK, inventoryPayload(names.instK, names.instKName, [
    {
      ref: refs.kShared, displayName: names.liveShared, projectKey: names.sharedKey, lastActivityAt: new Date().toISOString(),
      remotes: [
        { name: "origin", url: github(`r30-shared-${suffix}`) },
        { name: "intranet", url: `http://${LIVE_INTRANET_IP}:3000/${INTRANET_OWNER}/${names.liveVault}.git` },
        { name: "mirror", url: `ssh://git@${LIVE_INTRANET_DOMAIN}/${INTRANET_OWNER}/${names.liveVaultDomain}.git` },
      ],
    },
    { ref: refs.kPrivate, displayName: names.privateVault, projectKey: names.privateKey, remotes: [{ name: "origin", url: github(`r30-private-${suffix}`) }], lastActivityAt: new Date().toISOString() },
  ], `bot-r30-k-${suffix}`), new Date());

  const [vShared, vSolo, fShared, kShared, kPrivate] = await Promise.all([refs.vShared, refs.vSolo, refs.fShared, refs.kShared, refs.kPrivate].map(setupByRef));
  Object.assign(ids, {
    setupVShared: vShared.id, setupKShared: kShared.id, setupFShared: fShared.id,
    instanceV: vShared.instanceId, instanceF: fShared.instanceId, instanceK: kShared.instanceId,
    logicalShared: vShared.projectId!, logicalSolo: vSolo.projectId!, logicalPrivate: kPrivate.projectId!,
    repoVShared: vShared.legacyRepoId!,
  });
  assert.equal(fShared.projectId, ids.logicalShared, "节点 F 的检出应由同一 origin 真实归并进 shared");
  assert.equal(kShared.projectId, ids.logicalShared, "节点 K 的检出应由同一 origin 真实归并进 shared");
  assert.notEqual(ids.logicalSolo, ids.logicalShared);
  assert.notEqual(ids.logicalPrivate, ids.logicalShared);
  const persisted = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalShared } });
  assert.equal(persisted.displayName, names.liveShared, "归并后的自动派生名应取自最活跃的他人检出");
  assert.equal([STALE_INTRANET_HOST, LIVE_INTRANET_IP, LIVE_INTRANET_DOMAIN].every((host) => persisted.remoteKeysJson.includes(host)), true, "归并快照应带着他人检出的内网远端");
  // 绑定的 legacy 仓库名与任何检出名都不同：出现它就说明回退到了 legacy 仓库名
  await db.orcaRepo.update({ where: { id: ids.repoVShared }, data: { displayName: names.legacyRepo } });

  const botV = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: `bot-r30-v-${suffix}` } });
  Object.assign(ids, { botV: botV.id, hostV: botV.hostId });
  await db.orcaBot.update({ where: { id: ids.botV }, data: { roleTag: "coordinator", ownerUserId: ids.viewer } });
  await db.orcaBot.updateMany({ where: { orcaBotId: `bot-r30-k-${suffix}` }, data: { ownerUserId: ids.foreign } });

  // OA 项目 P：只绑定 shared 逻辑项目（legacy 仓库与默认检出都在查看者自己的节点上）；solo / private 都没有绑定到 P
  const project = await db.project.create({
    data: { code: `QAR30${suffix}`.toUpperCase().slice(0, 20), name: "QA Round30 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }] } },
  });
  ids.project = project.id;
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ids.repoVShared, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalShared, defaultHostSetupId: ids.setupVShared, hostPolicy: "PINNED", createdById: ids.viewer } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botV, isPrimary: true, createdById: ids.viewer } });

  // 查看者自有主机上的会话：一条挂着 shared 引用，一条挂着历史遗留的无权 private 引用
  const createSession = async (key: string, data: Record<string, unknown>) => {
    ids[key] = (await db.orcaSession.create({
      data: { sessionKey: `r30-${key}-${suffix}`, orcaSessionId: `r30-raw-${key}-${suffix}`, sessionKind: "bot_chat", hostId: ids.hostV, instanceId: ids.instanceV, botId: ids.botV, title: `R30 ${key} ${suffix}`, state: "working", ...data } as never,
    })).id;
  };
  await createSession("sessionShared", { orcaProjectRefId: ids.logicalShared });
  await createSession("sessionPrivateRef", { orcaProjectRefId: ids.logicalPrivate });
  // 总览里的活跃 Worker：跑在查看者自有检出上
  await createSession("sessionWorker", { sessionKind: "worker_dispatch" });
  ids.workerDispatch = `r30-worker-${suffix}`;
  await db.orcaWorker.create({
    data: { dispatchId: ids.workerDispatch, executorInstanceId: ids.instanceV, hostSetupId: ids.setupVShared, title: `R30_WORKER_${suffix}`, agent: "codex", state: "running", orcaSessionId: `r30-raw-sessionWorker-${suffix}`, startedAt: new Date() },
  });

  // 群会话：键内嵌查看者自有的有效 installationId。混合组 = 自有开放会话 + 来源是节点 F 实例的关闭会话；对照组两条都来自自有实例
  names.mixedGroupKey = `${names.instV}:group:ws-r30-mixed-${suffix}`;
  names.ownGroupKey = `${names.instV}:group:ws-r30-own-${suffix}`;
  names.mixedOpenTitle = `R30混合组开放${suffix}`;
  names.mixedClosedTitle = `R30混合组关闭${suffix}`;
  const groupSessions: [string, string, string, string, string][] = [
    ["groupMixedOpen", names.mixedOpenTitle, names.mixedGroupKey, ids.instanceV, "working"],
    ["groupMixedClosed", names.mixedClosedTitle, names.mixedGroupKey, ids.instanceF, "closed"],
    ["groupOwnOpen", `R30对照组开放${suffix}`, names.ownGroupKey, ids.instanceV, "working"],
    ["groupOwnClosed", `R30对照组关闭${suffix}`, names.ownGroupKey, ids.instanceV, "closed"],
  ];
  for (const [index, [key, title, groupKey, instanceId, state]] of groupSessions.entries()) {
    await createSession(key, { title, chatKind: "group", groupKey, instanceId, state, lastActivityAt: new Date(Date.now() - index * 1000) });
  }
  names.ownOpenTitle = groupSessions[2][1];
});

after(async () => {
  await db.$disconnect();
});

describe("R30 删除前基线", () => {
  it("两处他人检出都有效时，查看者的逻辑项目详情与项目 Orca 摘要已经只按自有检出取名", async () => {
    assert.equal((await loadInstanceNodeResolution(db, [ids.instanceF, ids.instanceK, ids.instanceV])).staleInstanceIds.size, 0);
    const detail = await detailOf(viewerActor(), ids.logicalShared);
    assert.equal(detail.displayName, names.ownShared);
    assert.deepEqual(detail.setups.map((s) => s.id), [ids.setupVShared]);
    const summary = await summaryOf(viewerActor());
    assert.deepEqual(summary.logicalProjects.map((lp) => lp.displayName), [names.ownShared]);
    assert.deepEqual(summary.logicalProjects[0].checkouts.map((c) => c.setupId), [ids.setupVShared]);
    assert.deepEqual(summary.connected, [{ orcaProjectId: ids.logicalShared, name: names.ownShared }]);
    assertNoNeedles([detail, summary], [...foreignCheckoutNeedles(), ...foreignInstanceNeedles()], "删除前所有者投影");
  });

  it("成员投影含三处检出，内网远端主机在删除前同样只以脱敏形态出现", async () => {
    const row = await listRow(memberActor(), ids.logicalShared);
    assert.equal(row.setupCount, 3);
    assert.equal(row.displayName, names.liveShared);
    assert.deepEqual([...row.remoteKeys].sort(), [`git:内网地址/${names.liveVault}`, `git:内网地址/${names.liveVaultDomain}`, `git:内网地址/${names.staleVault}`, names.sharedKey].sort());
    assertNoNeedles(row, intranetNeedles(), "删除前成员列表");
  });
});

describe("R30 删除节点 F（他人两处检出删其一、留其一）之后", () => {
  before(async () => {
    await deleteBridgeNode(db, foreignActor(), ids.nodeF);
    assert.deepEqual([...(await loadInstanceNodeResolution(db, [ids.instanceF, ids.instanceK, ids.instanceV])).staleInstanceIds], [ids.instanceF]);
    assert.equal(await db.orcaHostSetup.count({ where: { id: ids.setupFShared, removedAt: null } }), 1, "节点 F 的检出行应仍在库中");
    const persisted = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalShared } });
    assert.equal(persisted.displayName, names.liveShared, "归并快照尚未重算，仍是他人检出派生的名称");
  });

  it("R30-M1 项目摘要 / 逻辑项目详情 / 任务简报 / 话题简报 / 会话详情 / 总览：同一查看者处处按自有有效检出取名，无他人自动名与内网镜像主机", async () => {
    const viewer = viewerActor();
    const needles = [...foreignCheckoutNeedles(), ...foreignInstanceNeedles()];

    const detail = await detailOf(viewer, ids.logicalShared);
    assert.equal(detail.displayName, names.ownShared);
    assert.deepEqual(detail.remoteKeys, [names.sharedKey]);
    assertNoNeedles(detail, needles, "逻辑项目详情");

    const summary = await summaryOf(viewer);
    assert.deepEqual(summary.logicalProjects.map((lp) => lp.orcaProjectId), [ids.logicalShared]);
    const lp = summary.logicalProjects[0];
    assert.equal(lp.displayName, detail.displayName, "项目摘要与逻辑项目详情的名称必须一致");
    assert.deepEqual(lp.remote, detail.remote, "项目摘要与逻辑项目详情的远端摘要必须一致");
    assert.deepEqual(lp.remote.mirrors, [], "他人检出的内网镜像远端不应出现");
    assert.deepEqual(lp.checkouts.map((c) => c.setupId), [ids.setupVShared], "项目摘要只列自有有效检出");
    assert.deepEqual(summary.connected, [{ orcaProjectId: ids.logicalShared, name: names.ownShared }]);
    assert.equal(summary.availableLogicalProjects?.find((x) => x.id === ids.logicalShared)?.displayName, names.ownShared);
    assert.equal(summary.availableLogicalProjects?.find((x) => x.id === ids.logicalShared)?.remoteSummary, names.sharedKey);
    assertNoNeedles(summary, [...needles, names.privateVault], "项目 Orca 摘要");
    assertNoNeedles([summary.connected, summary.logicalProjects, summary.availableLogicalProjects], [names.legacyRepo], "项目 Orca 摘要的逻辑项目名");

    // 任务简报：OA 项目 P 的主绑定逻辑项目名
    const brief = await buildTaskBriefContext(db, viewer, { oaProjectId: ids.project });
    assert.equal(brief.contextBlock.includes(`Orca 项目：${names.ownShared}`), true, "任务简报应带自有检出派生的逻辑项目名");
    assertNoNeedles(brief, needles, "任务简报");

    // 话题简报：真实入队，检查落库的命令载荷
    const before = await topicCommandCount();
    const topic = await enqueueBotTopic(db, viewer, ids.botV, { subject: `R30 合法话题 ${suffix}`, body: "请同步进展", oaProjectId: ids.project, orcaProjectRefId: ids.logicalShared });
    assert.equal(await topicCommandCount(), before + 1);
    const command = await db.orcaCommand.findUniqueOrThrow({ where: { id: topic.commandId } });
    const payload = JSON.parse(command.payloadJson) as { contextBlock?: string; orcaProjectRefId?: string };
    assert.equal(payload.orcaProjectRefId, ids.logicalShared);
    assert.equal(payload.contextBlock?.includes(`Orca 项目：${names.ownShared}`), true, "话题简报应带自有检出派生的逻辑项目名");
    assertNoNeedles(command.payloadJson, needles, "话题简报");

    // 会话详情
    const session = await getSessionDetail(db, viewer, ids.sessionShared);
    assert.equal(session.project?.orcaProjectId, ids.logicalShared);
    assert.equal(session.project?.displayName, names.ownShared);
    assertNoNeedles(session, needles, "会话详情");

    // 总览：自有检出上的活跃 Worker 带出的逻辑项目名
    const overview = await loadOrcaOverview(db, viewer);
    const worker = (overview.activeWorkers as { dispatchId: string; orcaProjectId: string | null; projectName: string | null }[]).find((w) => w.dispatchId === ids.workerDispatch);
    assert.ok(worker, "总览缺少自有检出上的活跃 Worker");
    assert.equal(worker.orcaProjectId, ids.logicalShared);
    assert.equal(worker.projectName, names.ownShared);
    // 成员规则下节点 K 的实例本身对查看者可见（实例名不算泄露），但它的检出派生名与内网远端不应出现
    assertNoNeedles(overview, foreignCheckoutNeedles(), "总览");
  });

  it("R30-M1 剩余有效检出标为已移除后：已连接清单给中性占位，不回退 legacy 仓库名", async () => {
    await db.orcaHostSetup.updateMany({ where: { id: { in: [ids.setupVShared, ids.setupKShared] } }, data: { removedAt: new Date() } });
    try {
      assert.equal((await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: ids.project }, include: { repo: true } })).repo.displayName, names.legacyRepo);
      for (const actor of [viewerActor(), memberActor()]) {
        const summary = await summaryOf(actor);
        assert.deepEqual(summary.connected, [{ orcaProjectId: ids.logicalShared, name: PLACEHOLDER_NAME }], `${actor.name} 的已连接清单应是中性占位`);
        assert.deepEqual(summary.logicalProjects, [], `${actor.name} 不应再有逻辑项目投影`);
        assertNoNeedles(summary.connected, [names.legacyRepo, names.ownShared, ...foreignCheckoutNeedles()], `${actor.name} 的已连接清单`);
      }
      // 任务简报没有可用名称时整段省略，同样不回退
      const brief = await buildTaskBriefContext(db, viewerActor(), { oaProjectId: ids.project });
      assert.equal(brief.contextBlock.includes("Orca 项目："), false);
      assertNoNeedles(brief, [names.legacyRepo, names.ownShared, ...foreignCheckoutNeedles()], "无有效检出时的任务简报");
    } finally {
      await db.orcaHostSetup.updateMany({ where: { id: { in: [ids.setupVShared, ids.setupKShared] } }, data: { removedAt: null } });
    }
    // 只移除查看者自己的检出：查看者落回成员投影，名称来自节点 K 的有效检出（成员规则本就可见），内网远端仍脱敏，也不回退 legacy 仓库名
    await db.orcaHostSetup.update({ where: { id: ids.setupVShared }, data: { removedAt: new Date() } });
    try {
      const summary = await summaryOf(viewerActor());
      assert.deepEqual(summary.connected, [{ orcaProjectId: ids.logicalShared, name: names.liveShared }]);
      assert.deepEqual(summary.logicalProjects.map((lp) => lp.checkouts.map((c) => c.setupId)), [[ids.setupKShared]]);
      assertNoNeedles(summary, [...intranetNeedles(), names.staleShared, names.staleVault, refs.fShared, names.instF, names.instFName], "查看者落回成员投影后的项目摘要");
      assertNoNeedles([summary.connected, summary.logicalProjects], [names.legacyRepo], "查看者落回成员投影后的逻辑项目名");
    } finally {
      await db.orcaHostSetup.update({ where: { id: ids.setupVShared }, data: { removedAt: null } });
    }
  });

  it("R30-M2 Bot 话题引用无权逻辑项目 / 未绑定到所选 OA 项目的逻辑项目：404 + denied 审计，0 命令 0 关联", async () => {
    const viewer = viewerActor();
    // 前提：该逻辑项目对查看者就是 404，而 Bot 与 OA 项目都是合法的
    await expectPluginError(getLogicalProject(db, viewer, ids.logicalPrivate), 404, "not_found");
    assert.equal((await getV3Bot(db, viewer, ids.botV)).id, ids.botV);

    const commandsBefore = await topicCommandCount();
    const linksBefore = await db.orcaTaskLink.count();
    const sessionsBefore = await db.orcaSession.count();
    const attempts: [string, string, Record<string, unknown>][] = [
      ["无权逻辑项目 + 合法 OA 项目", ids.logicalPrivate, { oaProjectId: ids.project, orcaProjectRefId: ids.logicalPrivate }],
      ["无权逻辑项目（不带 OA 项目）", ids.logicalPrivate, { orcaProjectRefId: ids.logicalPrivate }],
      ["自有但未绑定到该 OA 项目的逻辑项目", ids.logicalSolo, { oaProjectId: ids.project, orcaProjectRefId: ids.logicalSolo }],
      ["不存在的逻辑项目", `missing-${suffix}`, { oaProjectId: ids.project, orcaProjectRefId: `missing-${suffix}` }],
    ];
    for (const [label, refId, extra] of attempts) {
      const denied = await deniedCount(refId);
      await expectPluginError(enqueueBotTopic(db, viewer, ids.botV, { subject: `R30 越权话题 ${suffix}`, body: "请同步进展", ...extra }), 404, "not_found");
      assert.equal(await deniedCount(refId), denied + 1, `${label} 应落一条 denied 审计`);
      assert.equal(await topicCommandCount(), commandsBefore, `${label} 不应下发 bot.start_topic 命令`);
    }
    assert.equal(await db.orcaTaskLink.count(), linksBefore);
    assert.equal(await db.orcaSession.count(), sessionsBefore);
    assertNoNeedles(await db.orcaCommand.findMany({ where: { commandType: "bot.start_topic" }, select: { payloadJson: true } }), [names.privateVault, ids.logicalPrivate], "已入队的话题命令");

    // 对照：自有逻辑项目不带 OA 项目照常入队；绑定到所选 OA 项目的逻辑项目已在 M1 用例里成功入队
    const ok = await enqueueBotTopic(db, viewer, ids.botV, { subject: `R30 自有项目话题 ${suffix}`, body: "请同步进展", orcaProjectRefId: ids.logicalSolo });
    assert.equal(await topicCommandCount(), commandsBefore + 1);
    assert.equal((JSON.parse((await db.orcaCommand.findUniqueOrThrow({ where: { id: ok.commandId } })).payloadJson) as { orcaProjectRefId?: string }).orcaProjectRefId, ids.logicalSolo);
  });

  it("R30-M2 自有会话行上历史遗留的无权逻辑项目引用：会话详情不返回私有逻辑项目名", async () => {
    const stored = await db.orcaSession.findUniqueOrThrow({ where: { id: ids.sessionPrivateRef } });
    assert.equal(stored.orcaProjectRefId, ids.logicalPrivate, "历史引用仍在库中");
    const detail = await getSessionDetail(db, viewerActor(), ids.sessionPrivateRef);
    assert.equal(detail.id, ids.sessionPrivateRef);
    assert.equal(detail.project ?? null, null, "无权逻辑项目不应投影到会话详情");
    assertNoNeedles(detail, [names.privateVault, ids.logicalPrivate, `r30-private-${suffix}`], "会话详情");

    // 对照：逻辑项目的所有者（节点 K 的接入人）对自己的逻辑项目详情照常可见
    assert.equal((await detailOf(foreignActor(), ids.logicalPrivate)).displayName, names.privateVault);
  });

  it("R30-M3 自有开放会话 + 失效来源关闭会话的同一分组：四种视图返回同一个不透明键，不泄露 installationId", async () => {
    const viewer = viewerActor();
    const expected = opaqueGroupKey(names.mixedGroupKey);
    assert.match(expected ?? "", /^grp_[0-9a-f]{12}$/);
    const keys: Record<string, string | null | undefined> = {};

    // 视图 1：未筛选列表（同组折叠成一行）
    const all = await listV3Sessions(db, viewer, {});
    const mixedRows = (all.items as unknown as SessionRow[]).filter((s) => [ids.groupMixedOpen, ids.groupMixedClosed].includes(s.id));
    assert.equal(mixedRows.length, 1, "同组会话应折叠为一行");
    keys["未筛选列表"] = mixedRows[0].groupKey;
    assertNoNeedles(groupRowsOf(all).filter((s) => s.groupKey !== names.ownGroupKey), [names.instV], "未筛选列表的混合组");

    // 视图 2：搜索只命中开放会话
    const searched = await listV3Sessions(db, viewer, { q: names.mixedOpenTitle });
    assert.deepEqual((searched.items as unknown as SessionRow[]).map((s) => s.id), [ids.groupMixedOpen], "搜索应只命中开放会话");
    keys["仅命中开放会话的搜索"] = (searched.items as unknown as SessionRow[])[0].groupKey;
    assertNoNeedles(searched, [names.mixedGroupKey, names.instV], "搜索结果");

    // 视图 3 / 4：Bot 详情默认折叠关闭会话 / 展开关闭会话
    const folded = await getV3Bot(db, viewer, ids.botV);
    const foldedGroup = folded.chats.groups.find((g) => g.members.some((m) => m.sessionId === ids.groupMixedOpen));
    assert.ok(foldedGroup, "默认 Bot 详情缺少混合组");
    assert.deepEqual(foldedGroup.members.map((m) => m.sessionId), [ids.groupMixedOpen], "默认 Bot 详情应折叠关闭会话");
    keys["默认 Bot 详情"] = foldedGroup.groupKey;
    const expanded = await getV3Bot(db, viewer, ids.botV, { includeClosed: true });
    const expandedGroup = expanded.chats.groups.find((g) => g.members.some((m) => m.sessionId === ids.groupMixedOpen));
    assert.ok(expandedGroup, "展开关闭会话的 Bot 详情缺少混合组");
    assert.deepEqual(expandedGroup.members.map((m) => m.sessionId).sort(), [ids.groupMixedOpen, ids.groupMixedClosed].sort());
    keys["展开关闭会话的 Bot 详情"] = expandedGroup.groupKey;

    for (const [view, key] of Object.entries(keys)) assert.equal(key, expected, `${view} 的 groupKey 应是同一个不透明键`);
    for (const [view, bot] of [["默认 Bot 详情", folded], ["展开关闭会话的 Bot 详情", expanded]] as const) {
      assertNoNeedles(bot.chats.groups.filter((g) => g.groupKey !== names.ownGroupKey), [names.instV], `${view} 的混合组`);
      assertNoNeedles(bot.chats, [names.mixedGroupKey, names.instF], view);
    }

    // 分页与类型筛选同样不改变键
    const pagedKeys = new Set<string | null>();
    for (let offset = 0; offset < 4; offset++) {
      const page = await listV3Sessions(db, viewer, { kind: "group_chat", limit: 1, offset });
      assertNoNeedles(page, [names.mixedGroupKey], `群会话分页 offset=${offset}`);
      for (const row of page.items as unknown as SessionRow[]) if ([ids.groupMixedOpen, ids.groupMixedClosed].includes(row.id)) pagedKeys.add(row.groupKey);
    }
    assert.deepEqual([...pagedKeys], [expected]);
    const closedOnly = await listV3Sessions(db, viewer, { q: names.mixedClosedTitle });
    assert.deepEqual((closedOnly.items as unknown as SessionRow[]).map((s) => s.groupKey), [expected], "只命中关闭会话的搜索也是同一个键");

    // 对照组：两条会话都来自查看者自有的有效实例 —— 四种视图都保留原始键
    const ownKeys = [
      (all.items as unknown as SessionRow[]).find((s) => [ids.groupOwnOpen, ids.groupOwnClosed].includes(s.id))?.groupKey,
      ((await listV3Sessions(db, viewer, { q: names.ownOpenTitle })).items as unknown as SessionRow[])[0]?.groupKey,
      folded.chats.groups.find((g) => g.members.some((m) => m.sessionId === ids.groupOwnOpen))?.groupKey,
      expanded.chats.groups.find((g) => g.members.some((m) => m.sessionId === ids.groupOwnOpen))?.groupKey,
    ];
    assert.deepEqual(ownKeys, [names.ownGroupKey, names.ownGroupKey, names.ownGroupKey, names.ownGroupKey]);
  });

  it("R30-M4 纯成员的逻辑项目列表 / 详情：他人仍有效检出的内网远端主机已脱敏，所有者本人仍见原始远端", async () => {
    const safeKeys = [`git:内网地址/${names.liveVault}`, `git:内网地址/${names.liveVaultDomain}`, names.sharedKey].sort();
    const rawKeys = [`git:${LIVE_INTRANET_IP}/${INTRANET_OWNER}/${names.liveVault}`, `git:${LIVE_INTRANET_DOMAIN}/${INTRANET_OWNER}/${names.liveVaultDomain}`, names.sharedKey].sort();

    const member = memberActor();
    const row = await listRow(member, ids.logicalShared);
    const detail = await detailOf(member, ids.logicalShared);
    for (const [kind, dto] of [["列表", row], ["详情", detail]] as const) {
      // 成员口径：查看者与节点 K 的两处有效检出都可见，名称取自最活跃的节点 K 检出
      assert.equal(dto.displayName, names.liveShared, `成员${kind} 名称`);
      assert.deepEqual([...dto.remoteKeys].sort(), safeKeys, `成员${kind} remoteKeys 应是脱敏结果`);
      assert.equal(dto.primaryRemoteKey, names.sharedKey);
      assert.equal(dto.projectKey, names.sharedKey);
      assert.equal(dto.remote.primary?.label, `acme/r30-shared-${suffix}`);
      assert.deepEqual(dto.remote.mirrors.map((m) => m.label).sort(), [`内网地址/${names.liveVault}`, `内网地址/${names.liveVaultDomain}`].sort(), `成员${kind} 远端摘要的镜像标签应是脱敏结果`);
      assertNoNeedles(dto, [...intranetNeedles(), names.staleShared, names.staleVault, refs.fShared], `成员${kind}`);
    }
    assert.equal(row.setupCount, 2);
    assert.deepEqual(detail.setups.map((s) => s.id).sort(), [ids.setupVShared, ids.setupKShared].sort());
    // 检出自身的远端条目：内网远端只剩名称
    const foreignSetup = detail.setups.find((s) => s.id === ids.setupKShared);
    assert.deepEqual(foreignSetup?.remotes.map((r) => [r.name, r.url]).sort(), [["intranet", null], ["mirror", null], ["origin", github(`r30-shared-${suffix}`)]]);
    // 项目 Orca 摘要的成员投影同口径
    const summary = await summaryOf(member);
    assert.deepEqual(summary.logicalProjects.map((lp) => lp.displayName), [names.liveShared]);
    assert.deepEqual(summary.logicalProjects[0].remote, detail.remote);
    assertNoNeedles(summary, intranetNeedles(), "成员的项目 Orca 摘要");

    // 对照：节点 K 的接入人是该检出的所有者，自己的原始内网远端照常可见（且只有自有检出）
    const owner = foreignActor();
    const ownerRow = await listRow(owner, ids.logicalShared);
    const ownerDetail = await detailOf(owner, ids.logicalShared);
    for (const [kind, dto] of [["列表", ownerRow], ["详情", ownerDetail]] as const) {
      assert.equal(dto.displayName, names.liveShared, `所有者${kind} 名称`);
      assert.deepEqual([...dto.remoteKeys].sort(), rawKeys, `所有者${kind} 应见自己的原始远端`);
      assert.deepEqual(dto.remote.mirrors.map((m) => m.label).sort(), [`${LIVE_INTRANET_IP}/${INTRANET_OWNER}/${names.liveVault}`, `${LIVE_INTRANET_DOMAIN}/${INTRANET_OWNER}/${names.liveVaultDomain}`].sort());
      assertNoNeedles(dto, [STALE_INTRANET_HOST, names.ownShared, refs.vShared, names.instVName], `所有者${kind} 不含他人检出`);
    }
    assert.deepEqual(ownerDetail.setups.map((s) => s.id), [ids.setupKShared]);
    assert.equal(ownerDetail.setups[0].remotes.some((r) => r.url?.includes(LIVE_INTRANET_IP)), true);
  });

  it("R30 纯函数：内网远端 key 的成员脱敏只动内网主机，幂等", () => {
    const cases: [string, string][] = [
      ["git:192.168.1.5/team/vault", "git:内网地址/vault"],
      ["git:10.0.0.8:3000/team/sub/vault", "git:内网地址/vault"],
      ["git:forge.corp.internal/team/vault", "git:内网地址/vault"],
      ["git:nas/team/vault", "git:内网地址/vault"],
      ["git:gitlab.com/team/vault", "git:gitlab.com/team/vault"],
      ["github:acme/vault", "github:acme/vault"],
      ["git:inst-abc:repo-1", "git:inst-abc:repo-1"],
      ["folder:inst-abc:repo-1", "folder:inst-abc:repo-1"],
      ["split:repo-1", "split:repo-1"],
      ["orca-project:abc", "orca-project:abc"],
    ];
    for (const [input, output] of cases) {
      assert.equal(memberSafeRemoteKey(input), output, input);
      assert.equal(memberSafeRemoteKey(output), output, `${input} 幂等`);
    }
  });
});
