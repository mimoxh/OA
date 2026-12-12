// OA × Orca v5 Phase 1 QA round-29：失效节点派生字段收口 —— 逻辑项目的名称 / 别名 / 远端只从查看者可见的有效检出重算（手工名保留），归并输入排除失效检出；
// 待处理归并建议两端都须是可见有效检出；群会话来源实例失效后 groupKey 换成不透明短哈希；只剩失效检出的两种绑定形态派单一律 409；live-source Worker 随检出失效从 2 条降为 1 条。
import "./setup-db";
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { db } from "@/lib/db";
import { ALL_DATA_SCOPES } from "@/lib/auth/data-scope";
import { getEnabledAppKeys } from "@/lib/apps-store";
import type { CurrentUser } from "@/lib/auth/dal";
import { OrcaPluginError, type OrcaActor } from "@/lib/orca/guard";
import { ingestBridgeSyncV3 } from "@/lib/orca/v3/ingest";
import { buildLogicalProjectDetail, getLogicalProject, listLogicalProjects } from "@/lib/orca/v3/projects-view";
import { reconcileAndPersistProjects } from "@/lib/orca/v3/projects";
import { listV3Sessions } from "@/lib/orca/v3/sessions-view";
import { getV3Bot } from "@/lib/orca/v3/bots-view";
import { filterVisibleWorkers, resolveV3Access } from "@/lib/orca/v3/access";
import { loadInstanceNodeResolution } from "@/lib/orca/v3/session-link";
import { groupKeysToOpaque, opaqueGroupKey } from "@/lib/orca/v3/session-derive";
import { grantOrcaBot } from "@/lib/orca/ownership";
import { getProjectOrcaSummary, listAccessibleBoundProjects } from "@/lib/orca/service";
import { dispatchTaskToOrca } from "@/lib/orca/task-loop";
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
let taskNo = 1;
const wakeOk = async () => new Response(null);
const ROOT_COMMIT = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const INTRANET_HOST = "192.168.77.9";
const INTRANET_OWNER = "secret-team";

function actorOf(key: string, permissions: readonly string[]): OrcaActor {
  return { id: ids[key], name: key, departmentId: null, permissions, dataScopes: { ...ALL_DATA_SCOPES, pms: "ALL" } };
}
/** 节点 V / V2 的接入人：在 shared / named / local 逻辑项目上都有自有检出。 */
const viewerActor = () => actorOf("viewer", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
/** 节点 F（稍后删除）与节点 K（始终存活）的接入人。 */
const foreignActor = () => actorOf("foreign", ["pms:view", "orca:view", "orca:admin", "orca:dispatch"]);
/** 没有任何节点的纯项目成员。 */
const memberActor = () => actorOf("member", ["pms:view", "orca:view"]);

type SetupInput = { ref: string; displayName: string; projectKey?: string | null; remotes?: { name: string; url: string }[]; rootCommits?: string[]; lastActivityAt?: string };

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
      rootCommits: s.rootCommits ?? [],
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
const intranet = (repo: string) => `http://${INTRANET_HOST}:3000/${INTRANET_OWNER}/${repo}.git`;
const old = () => new Date(Date.now() - 2 * 86_400_000).toISOString();

const viewerInventory = () => inventoryPayload(names.instV, names.instVName, [
  { ref: refs.vShared, displayName: names.ownShared, projectKey: names.sharedKey, remotes: [{ name: "origin", url: github(`r29-shared-${suffix}`) }], lastActivityAt: old() },
  { ref: refs.vNamed, displayName: names.ownNamed, projectKey: names.namedKey, remotes: [{ name: "origin", url: github(`r29-named-${suffix}`) }], lastActivityAt: old() },
  { ref: refs.vLocal, displayName: names.ownLocal, rootCommits: [ROOT_COMMIT], lastActivityAt: old() },
], `bot-r29-v-${suffix}`);

async function createNode(key: string, name: string, ownerId: string) {
  return db.orcaBridgeNode.create({
    data: { name, tokenHash: `qa-r29-${key}-${suffix}`, tokenPrefix: `oa_qa_r29${key}_${suffix}`, platform: "darwin", bridgeVersion: "3.5.0", lastSyncedAt: new Date(), createdById: ownerId },
  });
}

const setupByRef = (ref: string) => db.orcaHostSetup.findFirstOrThrow({ where: { orcaRepoId: ref } });

async function createStaleSideSetup(tag: string, data: { projectId?: string | null; legacyRepoId?: string | null }) {
  return db.orcaHostSetup.create({
    data: {
      instanceId: ids.instanceF,
      projectId: data.projectId ?? null,
      legacyRepoId: data.legacyRepoId ?? null,
      orcaRepoId: `r29-a-f-${tag}-${suffix}`,
      orcaProjectId: `github:acme/r29-${tag}-${suffix}`,
      displayName: `R29Stale_${tag}_${suffix}`,
      kind: "git",
      localPath: `/private/r29-${tag}`,
      dirExists: true,
      remotesJson: JSON.stringify([{ name: "origin", url: github(`r29-${tag}-${suffix}`) }]),
      remoteKeysJson: JSON.stringify([`github:acme/r29-${tag}-${suffix}`]),
      currentBranch: "main",
      defaultBranch: "main",
      headSha: "1111111111111111111111111111111111111111",
      branchesJson: JSON.stringify([{ name: "main", head: "1111111111111111111111111111111111111111", upstream: null, ahead: 0, behind: 0 }]),
      lastActivityAt: new Date(),
      lastInventoryAt: new Date(),
    },
  });
}

async function createTask(projectId: string) {
  return db.task.create({ data: { projectId, no: taskNo++, title: `R29 任务 ${taskNo}`, reporterId: ids.viewer, status: "TODO" } });
}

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

/** 节点 F 的失效检出能派生出的全部可识别片段：内网远端主机 / owner / 仓库名、自动派生名、检出 ref、实例名与 installationId。 */
const staleNeedles = () => [
  INTRANET_HOST,
  INTRANET_OWNER,
  names.vaultShared,
  names.vaultNamed,
  names.staleShared,
  names.staleNamed,
  names.staleRooted,
  names.staleWorker,
  refs.fShared,
  refs.fNamed,
  refs.fRooted,
  refs.fWorker,
  names.instFName,
  names.instF,
];

function assertNoNeedles(value: unknown, needles: readonly string[], label: string) {
  const json = JSON.stringify(value);
  for (const needle of needles) assert.equal(json.includes(needle), false, `${label} 泄露片段 ${needle}`);
}

type RemoteSummary = { primary: { label: string } | null; mirrors: { label: string }[]; summary: string };
type ProjectRow = { id: string; projectKey: string; displayName: string; aliases: string[]; remoteKeys: string[]; primaryRemoteKey: string | null; remote: RemoteSummary; setupCount: number };
type SuggestionSide = { setupRef: string; displayName: string; instanceName: string | null };
type ProjectDetail = Omit<ProjectRow, "setupCount"> & { setups: { id: string }[]; pendingSuggestions: { id: string; rule: string; a: SuggestionSide; b: SuggestionSide }[] };
type Card = { projectId: string; logical: { displayName: string; remoteSummary: string | null; hosts: { instanceName: string }[] }[] };
type SessionRow = { id: string; instanceId: string | null; instanceName: string | null; groupKey: string | null; typeKey: string };

const listRow = async (actor: OrcaActor, logicalId: string) => {
  const row = ((await listLogicalProjects(db, actor)) as unknown as ProjectRow[]).find((p) => p.id === logicalId);
  assert.ok(row, `逻辑项目 ${logicalId} 不在 ${actor.name} 的列表中`);
  return row;
};
const detailOf = async (actor: OrcaActor, logicalId: string) => (await getLogicalProject(db, actor, logicalId)) as unknown as ProjectDetail;
const cardOf = async (actor: OrcaActor) => {
  const card = ((await listAccessibleBoundProjects(db, actor)) as unknown as Card[]).find((c) => c.projectId === ids.project);
  assert.ok(card, `${actor.name} 的成员绑定卡片缺少项目`);
  return card;
};
const summaryOf = async (actor: OrcaActor) => (await getProjectOrcaSummary(db, actor, ids.project)) as unknown as {
  connected: { orcaProjectId: string | null; name: string }[];
  logicalProjects: { orcaProjectId: string; displayName: string; remote: RemoteSummary; checkouts: { setupId: string }[] }[];
  availableLogicalProjects?: { id: string; displayName: string; remoteSummary: string | null; setups: { id: string }[] }[];
};
const sessionRowByTitle = async (actor: OrcaActor, title: string) => {
  const list = await listV3Sessions(db, actor, { q: title });
  const row = (list.items as unknown as SessionRow[]).find((s) => s.id === ids[`session:${title}`]);
  assert.ok(row, `${actor.name} 的会话列表缺少「${title}」`);
  return { row, list };
};
const suggestionPairs = (detail: { pendingSuggestions: { a: SuggestionSide; b: SuggestionSide }[] }) =>
  detail.pendingSuggestions.map((s) => [s.a.setupRef, s.b.setupRef].sort().join("|")).sort();
const pairOf = (a: string, b: string) => [a, b].sort().join("|");
const pendingSuggestionRows = () => db.orcaProjectMergeSuggestion.findMany({ where: { status: "PENDING", OR: [{ setupRefA: refs.vLocal }, { setupRefB: refs.vLocal }] } });
const adminMemberDetail = async () => {
  const detail = await buildLogicalProjectDetail(db, ids.logicalLocal, { admin: true });
  assert.ok(detail);
  return detail;
};
const workerRows = () => db.orcaWorker.findMany({ where: { dispatchId: { in: [ids.wLiveCheckout, ids.wStaleCheckout] } }, orderBy: { dispatchId: "asc" } });
const visibleWorkerIds = async (actor: OrcaActor) => (await filterVisibleWorkers(db, await resolveV3Access(db, actor), await workerRows())).map((w) => w.dispatchId).sort();

before(async () => {
  await db.appSetting.upsert({ where: { key: "orca" }, create: { key: "orca", enabled: true }, update: { enabled: true } });
  suffix = Math.random().toString(36).slice(2, 8);
  const role = await db.role.create({ data: { key: `qa-r29-${suffix}`, name: "qa-r29", permissions: "[]", permVersion: 1 } });
  for (const key of ["viewer", "foreign", "member"]) {
    ids[key] = (await db.user.create({ data: { email: `qa-r29-${key}-${suffix}@oa.test`, name: key, passwordHash: "x", roleId: role.id } })).id;
  }
  await syncActorRole(db, viewerActor());
  await syncActorRole(db, foreignActor());
  await syncActorRole(db, memberActor());

  Object.assign(names, {
    instV: `inst-r29-v-${suffix}`, instVName: `R29ViewerNode_${suffix}`,
    instV2: `inst-r29-v2-${suffix}`, instV2Name: `R29ViewerNodeTwo_${suffix}`,
    instF: `inst-r29-f-${suffix}`, instFName: `R29ForeignGone_${suffix}`,
    instK: `inst-r29-k-${suffix}`, instKName: `R29ForeignLive_${suffix}`,
    sharedKey: `github:acme/r29-shared-${suffix}`, namedKey: `github:acme/r29-named-${suffix}`,
    ownShared: `r29-own-shared-${suffix}`, ownNamed: `r29-own-named-${suffix}`, ownLocal: `r29-own-local-${suffix}`,
    v2Rooted: `R29OwnSecondRooted_${suffix}`, kRooted: `R29LiveForeignRooted_${suffix}`, kWorker: `r29-live-worker-${suffix}`,
    staleShared: `R29StaleShared_${suffix}`, staleNamed: `R29StaleNamed_${suffix}`, staleRooted: `R29StaleRooted_${suffix}`, staleWorker: `R29StaleWorker_${suffix}`,
    vaultShared: `r29-vault-${suffix}`, vaultNamed: `r29-named-vault-${suffix}`,
    manualName: `R29 手工命名项目 ${suffix}`,
  });
  // ref 排序：节点 F 的检出排在最前，且活跃时间最新 —— 归并后的自动派生名取自节点 F 的检出
  Object.assign(refs, {
    fShared: `r29-a-f-shared-${suffix}`, fNamed: `r29-a-f-named-${suffix}`, fRooted: `r29-a-f-rooted-${suffix}`, fWorker: `r29-a-f-worker-${suffix}`,
    vShared: `r29-b-v-shared-${suffix}`, vNamed: `r29-b-v-named-${suffix}`, vLocal: `r29-b-v-local-${suffix}`,
    v2Rooted: `r29-c-v2-rooted-${suffix}`,
    kRooted: `r29-d-k-rooted-${suffix}`, kWorker: `r29-d-k-worker-${suffix}`,
  });

  const nodeV = await createNode("v", "R29ViewerNode", ids.viewer);
  const nodeV2 = await createNode("v2", "R29ViewerNodeTwo", ids.viewer);
  const nodeF = await createNode("f", "R29ForeignGoneNode", ids.foreign);
  const nodeK = await createNode("k", "R29ForeignLiveNode", ids.foreign);
  Object.assign(ids, { nodeV: nodeV.id, nodeV2: nodeV2.id, nodeF: nodeF.id, nodeK: nodeK.id });

  // 四个节点各自经真实 v3 ingest 同步：shared / named 两个逻辑项目由「同一 origin」真实归并（规则 A），
  // 节点 F 一侧额外配了内网远端；local 检出没有远端，只与其它三个检出共享 root commit（真实归并服务产生 LOCAL_GIT_ROOT 建议）
  await ingestBridgeSyncV3(db, nodeV, viewerInventory(), new Date());
  await ingestBridgeSyncV3(db, nodeV2, inventoryPayload(names.instV2, names.instV2Name, [
    { ref: refs.v2Rooted, displayName: names.v2Rooted, remotes: [{ name: "origin", url: github(`r29-rooted-v2-${suffix}`) }], rootCommits: [ROOT_COMMIT] },
  ], null), new Date());
  await ingestBridgeSyncV3(db, nodeF, inventoryPayload(names.instF, names.instFName, [
    { ref: refs.fShared, displayName: names.staleShared, projectKey: names.sharedKey, remotes: [{ name: "origin", url: github(`r29-shared-${suffix}`) }, { name: "intranet", url: intranet(names.vaultShared) }], lastActivityAt: new Date().toISOString() },
    { ref: refs.fNamed, displayName: names.staleNamed, projectKey: names.namedKey, remotes: [{ name: "origin", url: github(`r29-named-${suffix}`) }, { name: "intranet", url: intranet(names.vaultNamed) }], lastActivityAt: new Date().toISOString() },
    { ref: refs.fRooted, displayName: names.staleRooted, remotes: [{ name: "origin", url: github(`r29-rooted-f-${suffix}`) }], rootCommits: [ROOT_COMMIT] },
    { ref: refs.fWorker, displayName: names.staleWorker, remotes: [{ name: "origin", url: github(`r29-workers-${suffix}`) }], lastActivityAt: new Date().toISOString() },
  ], null), new Date());
  await ingestBridgeSyncV3(db, nodeK, inventoryPayload(names.instK, names.instKName, [
    { ref: refs.kRooted, displayName: names.kRooted, remotes: [{ name: "origin", url: github(`r29-rooted-k-${suffix}`) }], rootCommits: [ROOT_COMMIT] },
    { ref: refs.kWorker, displayName: names.kWorker, remotes: [{ name: "origin", url: github(`r29-workers-${suffix}`) }], lastActivityAt: old() },
  ], `bot-r29-k-${suffix}`), new Date());

  const [vShared, vNamed, vLocal, fShared, fNamed, fWorker, kWorker] = await Promise.all(
    [refs.vShared, refs.vNamed, refs.vLocal, refs.fShared, refs.fNamed, refs.fWorker, refs.kWorker].map(setupByRef),
  );
  Object.assign(ids, {
    setupVShared: vShared.id, setupVNamed: vNamed.id, setupFShared: fShared.id, setupFWorker: fWorker.id, setupKWorker: kWorker.id,
    instanceV: vShared.instanceId, instanceF: fShared.instanceId, instanceK: kWorker.instanceId,
    logicalShared: vShared.projectId!, logicalNamed: vNamed.projectId!, logicalLocal: vLocal.projectId!, logicalWorker: kWorker.projectId!,
    repoVShared: vShared.legacyRepoId!, repoVNamed: vNamed.legacyRepoId!, repoKWorker: kWorker.legacyRepoId!,
  });
  assert.equal(fShared.projectId, ids.logicalShared, "shared 两侧检出应由同一 origin 真实归并");
  assert.equal(fNamed.projectId, ids.logicalNamed, "named 两侧检出应由同一 origin 真实归并");
  assert.equal(fWorker.projectId, ids.logicalWorker, "worker 两侧检出应由同一 origin 真实归并");

  // 手工项目名锚定在节点 F 一侧的检出 ref 上，经真实归并服务落到 named 逻辑项目
  await db.orcaProjectMergeOverride.create({ data: { kind: "RENAME", setupRefA: refs.fNamed, customName: names.manualName, createdById: ids.viewer } });
  await reconcileAndPersistProjects(db);

  const botV = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: `bot-r29-v-${suffix}` } });
  const botK = await db.orcaBot.findFirstOrThrow({ where: { orcaBotId: `bot-r29-k-${suffix}` } });
  Object.assign(ids, { botV: botV.id, hostV: botV.hostId, botK: botK.id, hostK: botK.hostId });
  await db.orcaBot.update({ where: { id: ids.botV }, data: { roleTag: "coordinator", ownerUserId: ids.viewer } });
  await db.orcaBot.update({ where: { id: ids.botK }, data: { ownerUserId: ids.foreign } });

  // OA 项目 P：绑定 shared / named 两个逻辑项目（legacy 仓库与默认检出都在查看者自己的节点上）
  const project = await db.project.create({
    data: { code: `QAR29${suffix}`.toUpperCase().slice(0, 20), name: "QA Round29 项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }, { userId: ids.member, role: "member" }] } },
  });
  ids.project = project.id;
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ids.repoVShared, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalShared, defaultHostSetupId: ids.setupVShared, hostPolicy: "PINNED", createdById: ids.viewer } });
  await db.projectOrcaBinding.create({ data: { projectId: project.id, repoId: ids.repoVNamed, isPrimary: false, targetBranch: "main", orcaProjectRefId: ids.logicalNamed, defaultHostSetupId: ids.setupVNamed, hostPolicy: "PINNED", createdById: ids.viewer } });
  await db.projectOrcaBot.create({ data: { projectId: project.id, botId: ids.botV, isPrimary: true, createdById: ids.viewer } });

  // 群会话：留在查看者存活主机上，来源实例却是节点 F 的实例（groupKey 内嵌其 installationId）；另有一组来源于查看者自有实例的对照
  names.staleGroupKey = `${names.instF}:group:ws-r29-${suffix}`;
  names.ownGroupKey = `${names.instV}:group:ws-r29-own-${suffix}`;
  const groupSessions: [string, string, string | null][] = [
    [`R29群甲${suffix}`, names.staleGroupKey, ids.instanceF],
    [`R29群乙${suffix}`, names.staleGroupKey, ids.instanceF],
    [`R29群丙${suffix}`, names.staleGroupKey, null],
    [`R29群对照${suffix}`, names.ownGroupKey, ids.instanceV],
  ];
  for (const [index, [title, groupKey, instanceId]] of groupSessions.entries()) {
    ids[`session:${title}`] = (await db.orcaSession.create({
      data: {
        sessionKey: `r29-group-${index}-${suffix}`, orcaSessionId: `bot-group-member-r29-${index}-${suffix}`, sessionKind: "bot_chat", hostId: ids.hostV, instanceId, botId: ids.botV,
        title, state: "working", chatKind: "group", groupKey, sharedProjectId: project.id, sharedAt: new Date(), sharedById: ids.viewer, lastActivityAt: new Date(Date.now() - index * 1000),
      },
    })).id;
  }
  names.groupA = groupSessions[0][0];
  names.groupB = groupSessions[1][0];
  names.groupC = groupSessions[2][0];
  names.groupOwn = groupSessions[3][0];

  // Worker 场景：OA 项目 PW 绑定 worker 逻辑项目；两条 Worker 的来源实例都是存活的节点 K，区别只在所在检出（节点 K / 节点 F）。
  // 成员经 Bot 授权可见两条 Worker 的同源会话，靠「可见项目的有效检出 + 任务运行关联」放行
  const workerProject = await db.project.create({
    data: { code: `QAR29W${suffix}`.toUpperCase().slice(0, 20), name: "QA Round29 Worker 项目", ownerId: ids.foreign, status: "ACTIVE", members: { create: [{ userId: ids.foreign, role: "owner" }, { userId: ids.member, role: "member" }] } },
  });
  ids.workerProject = workerProject.id;
  await db.projectOrcaBinding.create({ data: { projectId: workerProject.id, repoId: ids.repoKWorker, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalWorker, hostPolicy: "AUTO", createdById: ids.foreign } });
  await grantOrcaBot(db, foreignActor(), ids.botK, ids.member);
  ids.wLiveCheckout = `r29-w-live-${suffix}`;
  ids.wStaleCheckout = `r29-w-stale-${suffix}`;
  for (const [dispatchId, hostSetupId] of [[ids.wLiveCheckout, ids.setupKWorker], [ids.wStaleCheckout, ids.setupFWorker]]) {
    const rawSession = `r29s-${dispatchId}`;
    await db.orcaSession.create({
      data: { sessionKey: `r29-ws-${dispatchId}`, orcaSessionId: rawSession, sessionKind: "worker_dispatch", hostId: ids.hostK, instanceId: ids.instanceK, botId: ids.botK, title: `R29 Worker 会话 ${dispatchId}`, state: "working" },
    });
    await db.orcaWorker.create({
      data: { dispatchId, executorInstanceId: ids.instanceK, hostSetupId, title: `R29_WORKER_${dispatchId}`, agent: "codex", state: "running", orcaSessionId: rawSession, startedAt: new Date() },
    });
    const task = await createTask(workerProject.id);
    await db.taskOrcaRun.create({
      data: {
        taskId: task.id, projectId: workerProject.id, targetRepoId: ids.repoKWorker, assignedBotId: ids.botK, baseBranch: "main", status: "DEVELOPING",
        statusText: `status-${task.id}`, statusUpdatedAt: new Date(), triggeredById: ids.foreign, workMode: "WORKER_DIRECT", remoteDispatchId: dispatchId,
      } as never,
    });
  }

  // 派单场景：OA 项目 PD 的两种绑定形态都只指向节点 F 上的检出 ——
  // (1) 逻辑项目绑定：orcaProjectRefId 指向只有节点 F 检出的逻辑项目；(2) legacy 绑定：没有 orcaProjectRefId，legacy 仓库对应的检出在节点 F 上
  const dispatchProject = await db.project.create({
    data: { code: `QAR29D${suffix}`.toUpperCase().slice(0, 20), name: "QA Round29 派单项目", ownerId: ids.viewer, status: "ACTIVE", members: { create: [{ userId: ids.viewer, role: "owner" }] } },
  });
  ids.dispatchProject = dispatchProject.id;
  await db.projectOrcaBot.create({ data: { projectId: dispatchProject.id, botId: ids.botV, isPrimary: true, createdById: ids.viewer } });
  ids.logicalDispatch = (await db.orcaProject.create({
    data: { projectKey: `github:acme/r29-dispatch-${suffix}`, kind: "git", displayName: `r29-dispatch-${suffix}`, remoteKeysJson: JSON.stringify([`github:acme/r29-dispatch-${suffix}`]), lastActivityAt: new Date() },
  })).id;
  await createStaleSideSetup("dispatch", { projectId: ids.logicalDispatch });
  for (const key of ["repoLogical", "repoLegacy"]) {
    ids[key] = (await db.orcaRepo.create({
      data: { repoKey: `r29-${key}-${suffix}`, hostId: ids.hostV, orcaRepoId: `r29-legacy-${key}-${suffix}`, displayName: `r29-${key}`, currentBranch: "main", defaultBranch: "main" },
    })).id;
  }
  await createStaleSideSetup("legacy", { legacyRepoId: ids.repoLegacy });
  await db.projectOrcaBinding.create({ data: { projectId: dispatchProject.id, repoId: ids.repoLogical, isPrimary: true, targetBranch: "main", orcaProjectRefId: ids.logicalDispatch, hostPolicy: "AUTO", createdById: ids.viewer } });
  await db.projectOrcaBinding.create({ data: { projectId: dispatchProject.id, repoId: ids.repoLegacy, isPrimary: false, targetBranch: "main", hostPolicy: "AUTO", createdById: ids.viewer } });
});

after(async () => {
  await db.$disconnect();
});

describe("R29 删除前基线：节点 F 存活时其检出仍是有效成员", () => {
  it("归并快照由节点 F 的检出派生，成员卡片的内网远端主机名已脱敏，自有分支从不带出他人检出信息", async () => {
    assert.equal((await loadInstanceNodeResolution(db, [ids.instanceF])).staleInstanceIds.size, 0);
    const persisted = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalShared } });
    assert.equal(persisted.displayName, names.staleShared, "归并后的自动派生名应取自节点 F 的检出");
    assert.equal(persisted.remoteKeysJson.includes(INTRANET_HOST), true, "归并后的远端 key 应含节点 F 的内网远端");
    const named = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalNamed } });
    assert.equal(named.customName, names.manualName, "手工项目名应经真实归并服务落库");

    // 成员绑定卡片：两个有效检出都在卡片上，名称取自最近活跃的节点 F 检出；非全自有 → 远端主机名脱敏
    const card = await cardOf(viewerActor());
    const shared = card.logical.find((lp) => lp.hosts.length === 2 && lp.displayName === names.staleShared);
    assert.ok(shared, "删除前卡片应含两侧检出与节点 F 派生名");
    assert.equal(shared.remoteSummary?.includes(INTRANET_HOST), false, "删除前内网远端主机名应已脱敏");
    assert.equal(shared.remoteSummary?.includes("内网 Git"), true, "删除前卡片应带脱敏后的内网远端标识");

    // 仅项目成员：成员口径下两侧检出都可见，名称含节点 F 一侧；他人仍有效检出的内网远端只以脱敏形态出现，原始内网主机名不外露
    const memberRow = await listRow(memberActor(), ids.logicalShared);
    assert.equal(memberRow.displayName, names.staleShared);
    assert.equal(memberRow.setupCount, 2);
    assert.equal(memberRow.remoteKeys.some((k) => k.includes(INTRANET_HOST)), false, "成员列表不应包含他人检出的原始内网主机名");
    assert.deepEqual([...memberRow.remoteKeys].sort(), [`git:内网地址/${names.vaultShared}`, names.sharedKey].sort(), "成员列表只含脱敏后的内网远端 key");
    assertNoNeedles(memberRow, [INTRANET_HOST, INTRANET_OWNER], "删除前成员列表");

    // 自有分支：只由自有检出重算，他人检出（哪怕仍有效）的远端 / 派生名从不出现
    const ownRow = await listRow(viewerActor(), ids.logicalShared);
    assert.equal(ownRow.displayName, names.ownShared);
    assert.deepEqual(ownRow.remoteKeys, [names.sharedKey]);
    const ownDetail = await detailOf(viewerActor(), ids.logicalShared);
    assert.equal(ownDetail.displayName, names.ownShared);
    assertNoNeedles([ownRow, ownDetail], staleNeedles(), "删除前自有分支");
    assertNoNeedles((await summaryOf(viewerActor())).availableLogicalProjects, staleNeedles(), "删除前绑定候选");
  });

  it("共同 root commit 的待处理归并建议：两端都是自有有效检出时正常投影，他人检出一端的建议不投影", async () => {
    const rows = await pendingSuggestionRows();
    assert.deepEqual(rows.map((r) => r.pairKey).sort(), [pairOf(refs.vLocal, refs.v2Rooted), pairOf(refs.vLocal, refs.fRooted), pairOf(refs.vLocal, refs.kRooted)].sort(), "真实归并服务应产生三条 LOCAL_GIT_ROOT 建议");
    assert.equal(rows.every((r) => r.rule === "LOCAL_GIT_ROOT"), true);

    const detail = await detailOf(viewerActor(), ids.logicalLocal);
    assert.deepEqual(suggestionPairs(detail), [pairOf(refs.vLocal, refs.v2Rooted)], "所有者投影只含两端都自有的建议");
    const other = [detail.pendingSuggestions[0].a, detail.pendingSuggestions[0].b].find((s) => s.setupRef === refs.v2Rooted);
    assert.deepEqual(other, { setupRef: refs.v2Rooted, displayName: names.v2Rooted, instanceName: names.instV2Name });
    assertNoNeedles(detail, [refs.kRooted, names.kRooted, names.instKName, ...staleNeedles()], "所有者投影");

    // 成员口径的管理投影（不按自有实例收窄）：三条建议两端都有效，全部投影
    assert.deepEqual(suggestionPairs(await adminMemberDetail()), [pairOf(refs.vLocal, refs.v2Rooted), pairOf(refs.vLocal, refs.fRooted), pairOf(refs.vLocal, refs.kRooted)].sort());
  });

  it("群会话与 live-source Worker：节点 F 存活时实例字段与两条 Worker 都可见", async () => {
    const { row } = await sessionRowByTitle(viewerActor(), names.groupA);
    assert.equal(row.instanceId, ids.instanceF);
    assert.equal(row.instanceName, names.instFName);
    assert.equal(row.typeKey, "group_chat");
    assert.deepEqual(await visibleWorkerIds(memberActor()), [ids.wLiveCheckout, ids.wStaleCheckout].sort(), "删除前成员可见两条 live-source Worker");
  });
});

describe("R29 删除节点 F 之后", () => {
  before(async () => {
    await deleteBridgeNode(db, foreignActor(), ids.nodeF);
    assert.equal(await db.orcaBridgeNode.count({ where: { id: ids.nodeF } }), 0);
    assert.deepEqual([...(await loadInstanceNodeResolution(db, [ids.instanceF, ids.instanceV, ids.instanceK])).staleInstanceIds], [ids.instanceF]);
    assert.equal(await db.orcaHostSetup.count({ where: { instanceId: ids.instanceF, removedAt: null } }), 6, "节点 F 的检出行应仍在库中");
  });

  it("R29-M1 成员绑定卡片 / 逻辑项目列表 / 详情 / 项目 Orca 摘要：远端与自动派生名只来自可见有效检出，手工名保留", async () => {
    // 归并快照此时尚未重算，仍带着节点 F 检出派生的名称与内网远端 —— 以下投影全靠读时重算
    const persisted = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalShared } });
    assert.equal(persisted.displayName, names.staleShared);
    assert.equal(persisted.remoteKeysJson.includes(INTRANET_HOST), true);
    assert.equal(persisted.aliasesJson.includes(names.vaultShared), true);
    const needles = staleNeedles();

    for (const actor of [viewerActor(), memberActor()]) {
      const label = actor.name;
      const card = await cardOf(actor);
      assertNoNeedles(card, needles, `成员绑定卡片(${label})`);
      assert.deepEqual(card.logical.map((lp) => lp.displayName).sort(), [names.manualName, names.ownShared].sort(), `成员绑定卡片(${label}) 名称`);
      const sharedCard = card.logical.find((lp) => lp.displayName === names.ownShared);
      assert.equal(sharedCard?.hosts.length, 1);
      // 剩余有效检出全是查看者自有 → 所有者拿原始远端 key，但只有自有检出的远端；成员仍是脱敏标识
      assert.equal(sharedCard?.remoteSummary, actor.id === ids.viewer ? names.sharedKey : `GitHub acme/r29-shared-${suffix}`, `成员绑定卡片(${label}) 远端摘要`);

      const sharedRow = await listRow(actor, ids.logicalShared);
      const namedRow = await listRow(actor, ids.logicalNamed);
      const sharedDetail = await detailOf(actor, ids.logicalShared);
      const namedDetail = await detailOf(actor, ids.logicalNamed);
      assertNoNeedles([sharedRow, namedRow, sharedDetail, namedDetail], needles, `逻辑项目列表 / 详情(${label})`);
      for (const [kind, dto] of [["列表", sharedRow], ["详情", sharedDetail]] as const) {
        assert.equal(dto.displayName, names.ownShared, `逻辑项目${kind}(${label}) 自动派生名`);
        assert.deepEqual(dto.remoteKeys, [names.sharedKey], `逻辑项目${kind}(${label}) 远端 key`);
        assert.equal(dto.primaryRemoteKey, names.sharedKey);
        assert.equal(dto.projectKey, names.sharedKey);
        assert.deepEqual(dto.remote.mirrors, [], `逻辑项目${kind}(${label}) 不应再有镜像远端`);
        assert.equal(dto.remote.primary?.label, `acme/r29-shared-${suffix}`);
      }
      for (const [kind, dto] of [["列表", namedRow], ["详情", namedDetail]] as const) {
        assert.equal(dto.displayName, names.manualName, `逻辑项目${kind}(${label}) 手工名`);
        assert.deepEqual(dto.remoteKeys, [names.namedKey]);
        assert.deepEqual(dto.aliases.sort(), [names.ownNamed, `r29-named-${suffix}`].sort(), `逻辑项目${kind}(${label}) 别名只来自有效检出`);
      }
      assert.equal(sharedRow.setupCount, 1);
      assert.deepEqual(sharedDetail.setups.map((s) => s.id), [ids.setupVShared]);

      const summary = await summaryOf(actor);
      assertNoNeedles(summary, needles, `项目 Orca 摘要(${label})`);
      assert.deepEqual(summary.connected.map((c) => c.name).sort(), [names.manualName, names.ownShared].sort(), `项目 Orca 摘要(${label}) 已连接清单`);
      assert.deepEqual(summary.logicalProjects.map((lp) => lp.displayName).sort(), [names.manualName, names.ownShared].sort(), `项目 Orca 摘要(${label}) 逻辑项目`);
      assert.deepEqual(summary.logicalProjects.find((lp) => lp.orcaProjectId === ids.logicalShared)?.remote.mirrors, []);
    }
    const available = (await summaryOf(viewerActor())).availableLogicalProjects ?? [];
    assert.equal(available.find((lp) => lp.id === ids.logicalShared)?.displayName, names.ownShared);
    assert.equal(available.find((lp) => lp.id === ids.logicalShared)?.remoteSummary, names.sharedKey);
    assert.equal(available.find((lp) => lp.id === ids.logicalNamed)?.displayName, names.manualName);
  });

  it("R29-M1 只剩失效检出且无手工名的逻辑项目：名称回落中性占位，归并 key 不带失效检出信息", async () => {
    const actor = memberActor();
    const row = ((await listLogicalProjects(db, actor)) as unknown as ProjectRow[]).find((p) => p.id === ids.logicalWorker);
    assert.ok(row, "成员仍可见 worker 逻辑项目");
    // worker 逻辑项目仍有节点 K 的有效检出：名称 / 远端只来自它
    assert.equal(row.displayName, names.kWorker);
    assertNoNeedles(row, staleNeedles(), "worker 逻辑项目列表");

    // 临时把节点 K 的检出标记移除，项目只剩节点 F 的失效检出
    await db.orcaHostSetup.update({ where: { id: ids.setupKWorker }, data: { removedAt: new Date() } });
    try {
      const emptied = ((await listLogicalProjects(db, actor)) as unknown as ProjectRow[]).find((p) => p.id === ids.logicalWorker);
      assert.ok(emptied);
      assert.equal(emptied.setupCount, 0);
      assert.equal(emptied.displayName, "逻辑项目");
      assert.deepEqual(emptied.remoteKeys, []);
      assert.deepEqual(emptied.aliases, []);
      assert.equal(emptied.primaryRemoteKey, null);
      assert.equal(emptied.projectKey, `orca-project:${ids.logicalWorker}`);
      assertNoNeedles(emptied, [...staleNeedles(), names.kWorker, `r29-workers-${suffix}`], "只剩失效检出的逻辑项目");
    } finally {
      await db.orcaHostSetup.update({ where: { id: ids.setupKWorker }, data: { removedAt: null } });
    }
  });

  it("R29-M2 待处理归并建议：任一端指向失效 / 不可见检出时整条不投影", async () => {
    // 建议行仍在库中（尚未重跑归并），靠投影层过滤
    assert.equal((await pendingSuggestionRows()).length, 3);
    const afterForeignGone = await adminMemberDetail();
    assert.deepEqual(suggestionPairs(afterForeignGone), [pairOf(refs.vLocal, refs.v2Rooted), pairOf(refs.vLocal, refs.kRooted)].sort(), "节点 F 一端的建议应被过滤");
    assertNoNeedles(afterForeignGone.pendingSuggestions, staleNeedles(), "成员口径管理投影的建议");

    const ownerBefore = await detailOf(viewerActor(), ids.logicalLocal);
    assert.deepEqual(suggestionPairs(ownerBefore), [pairOf(refs.vLocal, refs.v2Rooted)], "两端仍有效的建议照常投影");

    // 查看者删除自己的第二个节点：建议另一端随之失效
    await deleteBridgeNode(db, viewerActor(), ids.nodeV2);
    assert.equal((await pendingSuggestionRows()).length, 3, "建议行应仍在库中");
    const ownerAfter = await detailOf(viewerActor(), ids.logicalLocal);
    assert.deepEqual(ownerAfter.pendingSuggestions, [], "删除一侧节点后建议整条不输出");
    assertNoNeedles(ownerAfter, [refs.v2Rooted, names.v2Rooted, names.instV2Name, names.instV2, ...staleNeedles()], "所有者投影");
    const adminAfter = await adminMemberDetail();
    assert.deepEqual(suggestionPairs(adminAfter), [pairOf(refs.vLocal, refs.kRooted)], "只剩两端都有效的建议");
    assertNoNeedles(adminAfter.pendingSuggestions, [refs.v2Rooted, names.v2Rooted, names.instV2Name, ...staleNeedles()], "成员口径管理投影的建议");
  });

  it("R29-M3 群会话来源实例失效：instanceId / instanceName 为 null，groupKey 是不透明短哈希且同组一致", async () => {
    const expected = opaqueGroupKey(names.staleGroupKey);
    assert.match(expected ?? "", /^grp_[0-9a-f]{12}$/);
    assert.equal(opaqueGroupKey(expected), expected, "短哈希幂等");

    for (const actor of [viewerActor(), memberActor()]) {
      const keys = new Set<string | null>();
      for (const title of [names.groupA, names.groupB, names.groupC]) {
        const { row, list } = await sessionRowByTitle(actor, title);
        assert.equal(row.instanceId, null, `${actor.name}「${title}」仍带出失效实例 id`);
        assert.equal(row.instanceName, null, `${actor.name}「${title}」仍带出失效实例名称`);
        assert.equal(row.typeKey, "group_chat");
        keys.add(row.groupKey);
        assertNoNeedles(list, [names.instF, names.instFName, ids.instanceF], `${actor.name} 会话列表`);
      }
      assert.deepEqual([...keys], [expected], `${actor.name} 同组三条会话的 groupKey 应是同一个不透明键`);

      // 不加筛选时同组会话折叠成一行，对照组仍单独成行
      const all = await listV3Sessions(db, actor, { kind: "group_chat" });
      const items = all.items as unknown as SessionRow[];
      assert.equal(items.filter((s) => s.groupKey === expected).length, 1, `${actor.name} 同组会话应折叠为一行`);
      assertNoNeedles(all, [names.instF, names.instFName, ids.instanceF], `${actor.name} 群会话列表`);
      const own = items.find((s) => s.id === ids[`session:${names.groupOwn}`]);
      assert.ok(own, `${actor.name} 缺少对照群会话`);
      // 来源于查看者自有有效实例的分组键原样保留；非节点接入人照旧拿短哈希
      assert.equal(own.groupKey, actor.id === ids.viewer ? names.ownGroupKey : opaqueGroupKey(names.ownGroupKey));
    }

    // Bot 详情的会话分组走同一判定
    const bot = await getV3Bot(db, viewerActor(), ids.botV);
    const groupKeys = bot.chats.groups.map((g) => g.groupKey).sort();
    assert.deepEqual(groupKeys, [expected, names.ownGroupKey].sort());
    assertNoNeedles(bot.chats, [names.instF], "Bot 详情会话分组");

    // 纯函数：同组内只要有一条来源实例失效，或键里内嵌的实例失效 / 不属于查看者，整组都脱敏
    const ctx = { staleInstanceIds: new Set(["x"]), instanceIdByInstallation: new Map([["inst-x", "x"], ["inst-live", "live"], ["inst-foreign", "foreign"]]), ownedInstanceIds: new Set(["live"]) };
    assert.deepEqual(
      [...groupKeysToOpaque([
        { groupKey: "inst-x:group:a", instanceId: null },
        { groupKey: "inst-live:group:b", instanceId: "live" },
        { groupKey: "inst-live:group:c", instanceId: "live" },
        { groupKey: "inst-live:group:c", instanceId: "x" },
        { groupKey: "inst-foreign:group:d", instanceId: null },
        { groupKey: "inst-gone:group:e", instanceId: null },
        { groupKey: "plain-key", instanceId: "live" },
        { groupKey: "plain-stale", instanceId: "x" },
      ], ctx)].sort(),
      ["inst-x:group:a", "inst-live:group:c", "inst-foreign:group:d", "inst-gone:group:e", "plain-stale"].sort(),
    );
  });

  it("R29-Minor 只剩失效检出时两种绑定形态的真实派单都返回 409 no_ready_setup，0 run / 0 command", async () => {
    for (const [label, repoId] of [["逻辑项目绑定", ids.repoLogical], ["legacy 绑定", ids.repoLegacy]] as const) {
      const task = await createTask(ids.dispatchProject);
      await expectPluginError(
        dispatchTaskToOrca(db, viewerActor(), { taskId: task.id, workMode: "WORKER_DIRECT", assignedBotId: ids.botV, executionMode: "PLAN_FIRST", targetRepoId: repoId, startNow: true }, { wakeFetch: wakeOk }),
        409,
        "no_ready_setup",
      );
      assert.equal(await db.taskOrcaRun.count({ where: { taskId: task.id } }), 0, `${label} 不应写入运行`);
      assert.equal(await db.orcaCommand.count({ where: { taskId: task.id } }), 0, `${label} 不应写入指令`);
    }
    assert.equal(await db.taskOrcaRun.count({ where: { projectId: ids.dispatchProject } }), 0);
    assert.equal(await db.orcaCommand.count({ where: { projectId: ids.dispatchProject } }), 0);

    // 对照：同一查看者 / 同一 Bot，向仍有自有有效检出的绑定派单照常成功
    const control = await createTask(ids.project);
    await dispatchTaskToOrca(db, viewerActor(), { taskId: control.id, workMode: "WORKER_DIRECT", assignedBotId: ids.botV, executionMode: "PLAN_FIRST", targetRepoId: ids.repoVShared, startNow: true }, { wakeFetch: wakeOk });
    assert.equal(await db.taskOrcaRun.count({ where: { taskId: control.id } }), 1);
    assert.equal((await db.orcaCommand.count({ where: { taskId: control.id } })) > 0, true);
  });

  it("R29-Minor 两条 live-source Worker：其中一侧检出失效后成员可见数从 2 条降为 1 条", async () => {
    const rows = await workerRows();
    assert.equal(rows.length, 2);
    assert.equal(rows.every((w) => w.executorInstanceId === ids.instanceK), true, "两条 Worker 的来源实例都是存活的节点 K");
    assert.deepEqual(await visibleWorkerIds(memberActor()), [ids.wLiveCheckout], "检出失效的那条 Worker 不再可见");
  });

  it("R29-M1 归并输入排除失效检出：重新同步后快照收敛，手工名不丢，指向失效检出的建议被清理", async () => {
    const result = await reconcileAndPersistProjects(db);
    const groupedRefs = result.groups.flatMap((g) => g.setupRefs);
    assert.equal(groupedRefs.some((ref) => ref.startsWith("r29-a-f-")), false, "失效检出不应进入归并输入");
    assert.equal(groupedRefs.includes(refs.v2Rooted), false, "已删除的第二个节点的检出不应进入归并输入");
    assert.equal(groupedRefs.includes(refs.vShared) && groupedRefs.includes(refs.kWorker), true);
    // stalePairKeys 是本轮要清理的建议键（含失效检出 ref），不属于归并产物
    assertNoNeedles([result.groups, result.suggestions], staleNeedles(), "归并分组与建议");
    assert.deepEqual(result.stalePairKeys, [pairOf(refs.vLocal, refs.fRooted), pairOf(refs.vLocal, refs.v2Rooted)].sort());
    assert.equal(result.groups.some((g) => g.installationIds.includes(names.instF)), false);

    // 查看者节点再同步一次（真实 ingest → 真实归并持久化）
    const nodeV = await db.orcaBridgeNode.findUniqueOrThrow({ where: { id: ids.nodeV } });
    await ingestBridgeSyncV3(db, nodeV, viewerInventory(), new Date());
    const shared = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalShared } });
    assert.equal(shared.displayName, names.ownShared);
    assert.deepEqual(JSON.parse(shared.remoteKeysJson), [names.sharedKey]);
    assert.equal(shared.primaryRemoteKey, names.sharedKey);
    assertNoNeedles(shared, staleNeedles(), "重算后的 shared 逻辑项目行");
    const named = await db.orcaProject.findUniqueOrThrow({ where: { id: ids.logicalNamed } });
    assert.equal(named.customName, names.manualName, "手工名锚点检出失效后手工名仍保留");
    assert.equal(named.displayName, names.manualName);
    assertNoNeedles(named, staleNeedles(), "重算后的 named 逻辑项目行");

    // 失效检出行保留原归属，不被改挂；指向失效检出的 PENDING 建议被清理，两端有效的保留
    assert.equal((await setupByRef(refs.fShared)).projectId, ids.logicalShared);
    assert.deepEqual((await pendingSuggestionRows()).map((r) => r.pairKey), [pairOf(refs.vLocal, refs.kRooted)]);
    // legacy 绑定没有被上提到失效检出，仍是 legacy 形态
    const legacyBinding = await db.projectOrcaBinding.findFirstOrThrow({ where: { projectId: ids.dispatchProject, repoId: ids.repoLegacy } });
    assert.equal(legacyBinding.orcaProjectRefId, null);
    assert.equal(legacyBinding.defaultHostSetupId, null);
  });
});
