/** Orca v3 Bridge 同步摄取：实例身份、PeerLink、native 资产与 legacy 兼容投影。 */
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { ingestLegacyHost, type BridgeSyncStats, type LegacyIngestCounters } from "../bridge";
import { OrcaPluginError } from "../guard";
import { sanitizeOrcaJsonValue, sanitizeOrcaText, stripForbiddenBridgePayloadKeys } from "../redact";
import { parseGitRemote, safeExternalWebUrl } from "../remotes";
import { looksLikeHostPath, sanitizeDisplayName } from "../types";
import { canonicalRemoteKey, describeSetupRemotes } from "./canonical-remote";
import { foldLegacyViews } from "./legacy-fold";
import { deriveBranch, deriveGroupKey, deriveSessionTitle } from "./session-derive";
import { reconcileAndPersistProjects } from "./projects";
import { upsertWorkerReports } from "./worker-store";
import { syncBotLedRuns } from "./bot-led";

export { isInstanceOnline, ORCA_INSTANCE_ONLINE_WINDOW_MS, ORCA_V2_INSTANCE_ONLINE_WINDOW_MS } from "./instance-online";

const dateish = z.union([z.string().max(80), z.number()]).nullish();
const clean = (v: string | null | undefined) => (v ? sanitizeOrcaText(v) : v);
const dt = (v: string | number | null | undefined): Date | null => {
  if (v === null || v === undefined || v === "") return null;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? null : d;
};

const agentSchema = z.object({
  id: z.string().max(80),
  name: z.string().max(120).nullish(),
  isDefault: z.boolean().optional(),
  models: z.array(z.object({
    id: z.string().max(160),
    label: z.string().max(200).nullish(),
    description: z.string().max(500).nullish(),
    isDefault: z.boolean().optional(),
    efforts: z.array(z.union([z.string().max(40), z.object({ value: z.string().max(40), label: z.string().max(80).nullish() })])).optional().default([]),
    defaultEffort: z.string().max(40).nullish(),
  })).optional().default([]),
});

const commitSchema = z.object({
  sha: z.string().max(80),
  shortSha: z.string().max(20).optional().default(""),
  message: z.string().max(1000),
  author: z.string().max(160).nullish(),
  committedAt: z.string().max(80).nullish(),
});

const setupSchema = z.object({
  orcaRepoId: z.string().min(1).max(200),
  orcaProjectId: z.string().max(240).nullish(),
  displayName: z.string().min(1).max(200),
  kind: z.enum(["git", "folder"]).optional().default("git"),
  localPath: z.string().max(500).nullish(),
  dirExists: z.boolean().optional().default(true),
  remotes: z.array(z.object({ name: z.string().max(80), url: z.string().max(500) })).max(32).optional().default([]),
  upstreamUrl: z.string().max(500).nullish(),
  currentBranch: z.string().max(200).nullish(),
  defaultBranch: z.string().max(200).nullish(),
  headSha: z.string().max(80).nullish(),
  branches: z.array(z.object({ name: z.string().max(200), head: z.string().max(80), upstream: z.string().max(240).nullish(), ahead: z.number().int().nullish(), behind: z.number().int().nullish() })).max(300).optional().default([]),
  unpushedBranches: z.array(z.string().max(200)).max(200).optional().default([]),
  rootCommits: z.array(z.string().max(80)).max(20).optional().default([]),
  recentCommits: z.array(commitSchema).max(50).optional().default([]),
  dirtyCount: z.number().int().min(0).optional().default(0),
  lastActivityAt: dateish,
});

const worktreeSchema = z.object({
  workspaceKey: z.string().min(1).max(240),
  orcaRepoId: z.string().max(200).nullish(),
  kind: z.string().max(40).optional().default("repo"),
  name: z.string().max(200),
  branch: z.string().max(200).nullish(),
  headSha: z.string().max(80).nullish(),
  isMain: z.boolean().optional().default(false),
  isArchived: z.boolean().optional().default(false),
  status: z.string().max(60).nullish(),
  botOrcaId: z.string().max(200).nullish(),
  parent: z.object({ installationId: z.string().max(200), workspaceKey: z.string().max(240) }).nullish(),
  lineageOrigin: z.string().max(240).nullish(),
  agents: z.array(z.object({
    orcaSessionId: z.string().max(200).nullish(),
    agentType: z.string().max(80).nullish(),
    state: z.string().max(60).nullish(),
    taskTitle: z.string().max(300).nullish(),
    toolName: z.string().max(120).nullish(),
    lastAssistantMessage: z.string().max(2000).nullish(),
    updatedAt: dateish,
  })).max(100).optional().default([]),
  linkedPr: z.object({ number: z.number().int().nullish(), url: z.string().max(500).nullish(), state: z.string().max(60).nullish(), title: z.string().max(300).nullish() }).nullish(),
  linkedIssue: z.object({ number: z.number().int().nullish(), url: z.string().max(500).nullish(), title: z.string().max(300).nullish() }).nullish(),
  lastActivityAt: dateish,
  createdAt: dateish,
});

const itemSchema = z.object({
  uid: z.string().min(1).max(200),
  number: z.number().int().nullish(),
  title: z.string().max(500),
  description: z.string().max(5000).nullish(),
  doneMeans: z.string().max(2000).nullish(),
  status: z.string().max(60),
  question: z.unknown().nullish(),
  waitNote: z.string().max(2000).nullish(),
  closeNote: z.string().max(2000).nullish(),
  chat: z.object({ id: z.string().max(200), title: z.string().max(300).nullish() }).nullish(),
  version: z.number().int().min(0).optional().default(0),
  lastActivityAt: dateish,
  createdAt: dateish,
  updatedAt: dateish,
  closedAt: dateish,
  links: z.array(z.object({
    kind: z.string().max(60),
    ref: z.string().max(500),
    title: z.string().max(300).nullish(),
    state: z.string().max(80).nullish(),
    agent: z.string().max(100).nullish(),
    host: z.string().max(160).nullish(),
    startedAt: dateish,
    settledAt: dateish,
    pr: z.object({ number: z.number().int().nullish(), url: z.string().max(500).nullish(), state: z.string().max(60).nullish(), title: z.string().max(300).nullish() }).nullish(),
  })).max(100).optional().default([]),
});

const botSchema = z.object({
  orcaBotId: z.string().min(1).max(200),
  name: z.string().min(1).max(120),
  agent: z.string().max(80).nullish(),
  specialty: z.string().max(500).nullish(),
  paused: z.boolean().optional().default(false),
  chatCount: z.number().int().min(0).optional().default(0),
  tools: z.array(z.object({ name: z.string().max(120), status: z.string().max(60) })).max(100).optional(),
  itemCounts: z.record(z.string(), z.number().int()).nullish(),
  items: z.array(itemSchema).max(300).optional().default([]),
});

const sessionEntrySchema = z.object({
  seq: z.number().int().min(0).max(100_000),
  fingerprint: z.string().max(128).optional(),
  kind: z.enum(["message", "tool_group", "tool"]).optional().default("message"),
  role: z.enum(["user", "assistant"]).optional().default("assistant"),
  content: z.string().max(120_000),
  toolName: z.string().max(120).nullish(),
  occurredAt: z.string().max(80).nullish(),
});

const sessionSchema = z.object({
  orcaSessionId: z.string().min(1).max(200),
  sessionKind: z.enum(["bot_chat", "workspace_agent", "worker_dispatch"]).optional().default("bot_chat"),
  orcaBotId: z.string().max(200).nullish(),
  orcaRepoId: z.string().max(200).nullish(),
  worktreeName: z.string().max(160).nullish(),
  branch: z.string().max(200).nullish(),
  agent: z.string().max(80).nullish(),
  title: z.string().max(300).optional().default("未命名会话"),
  state: z.enum(["working", "waiting", "blocked", "done", "closed"]).optional().default("waiting"),
  isHomeChat: z.boolean().optional().default(false),
  messageCount: z.number().int().min(0).max(100_000).optional(),
  lastAsked: z.string().max(2000).nullish(),
  lastSaid: z.string().max(2000).nullish(),
  lastActivityAt: dateish,
  isPartialTail: z.boolean().optional().default(false),
  entries: z.array(sessionEntrySchema).max(500).optional(),
  workspaceKey: z.string().max(240).nullish(),
  chatKind: z.string().max(60).nullish(),
  groupName: z.string().max(160).nullish(),
  dispatchId: z.string().max(200).nullish(),
  paneKey: z.string().max(240).nullish(),
});

const workerSchema = z.object({
  dispatchId: z.string().min(1).max(200),
  orcaTaskId: z.string().max(200).nullish(),
  orcaRunId: z.string().max(200).nullish(),
  workerState: z.string().max(80),
  dispatchStatus: z.string().max(80).nullish(),
  stage: z.string().max(80).nullish(),
  liveness: z.string().max(80).nullish(),
  activity: z.string().max(2000).nullish(),
  waitingOnHuman: z.boolean().nullish(),
  coordinatedFrom: z.string().max(200).nullish(),
  executorHostLabel: z.string().max(200).nullish(),
  workspaceKey: z.string().max(240).nullish(),
  orcaRepoId: z.string().max(200).nullish(),
  title: z.string().max(300).nullish(),
  agent: z.string().max(100).nullish(),
  retryOfDispatchId: z.string().max(200).nullish(),
  orcaSessionId: z.string().max(200).nullish(),
  lastSaid: z.string().max(2000).nullish(),
  outputCursor: z.string().max(200).nullish(),
  startedAt: dateish,
  settledAt: dateish,
});

export const bridgeSyncV3PayloadSchema = z.object({
  protocolVersion: z.literal(3),
  bridgeVersion: z.string().max(40).optional(),
  platform: z.string().max(40).optional(),
  syncedAt: z.string().max(80).optional(),
  layer: z.enum(["heartbeat", "activity", "inventory"]),
  instance: z.object({
    installationId: z.string().min(1).max(200),
    runtimeId: z.string().max(200).nullish(),
    name: z.string().min(1).max(120),
    platform: z.string().max(40).nullish(),
    orcaVersion: z.string().max(40).nullish(),
    agents: z.array(agentSchema).max(64).optional().default([]),
  }),
  peers: z.array(z.object({
    environmentId: z.string().min(1).max(200),
    name: z.string().min(1).max(160),
    endpointHost: z.string().max(200).nullish(),
    reachable: z.boolean(),
    peerRuntimeId: z.string().max(200).nullish(),
    peerInstallationId: z.string().max(200).nullish(),
    lastUsedAt: dateish,
  })).max(100).optional().default([]),
  setups: z.array(setupSchema).max(500).optional(),
  worktrees: z.array(worktreeSchema).max(1000).optional(),
  bots: z.array(botSchema).max(200).optional(),
  automations: z.array(z.object({
    orcaAutomationId: z.string().max(200), name: z.string().max(200), agent: z.string().max(100).nullish(), rrule: z.string().max(300).nullish(), timezone: z.string().max(80).nullish(), enabled: z.boolean(), orcaProjectId: z.string().max(240).nullish(), orcaRepoId: z.string().max(200).nullish(), nextRunAt: dateish, lastRunAt: dateish, lastRunStatus: z.string().max(80).nullish(),
  })).max(300).optional(),
  runs: z.array(z.object({ orcaRunId: z.string().max(200), objective: z.string().max(1000), legacy: z.boolean().optional() })).max(1000).optional(),
  workers: z.array(workerSchema).max(1000).optional(),
  sessions: z.array(sessionSchema).max(1000).optional(),
  usage: z.array(z.object({ provider: z.string().max(100), sessionPercent: z.number().nullish(), sessionResetsAt: dateish, weeklyPercent: z.number().nullish(), weeklyResetsAt: dateish })).max(50).optional(),
  ports: z.array(z.object({ port: z.number().int(), protocol: z.string().max(20).nullish() })).max(200).optional(),
  complete: z.object({ setups: z.boolean().optional(), worktrees: z.boolean().optional(), bots: z.boolean().optional(), items: z.boolean().optional(), automations: z.boolean().optional(), workers: z.boolean().optional() }).optional(),
});

export type BridgeSyncV3Payload = z.input<typeof bridgeSyncV3PayloadSchema>;

async function upsertPeers(client: DbClient, instanceId: string, peers: z.output<typeof bridgeSyncV3PayloadSchema>["peers"], now: Date) {
  for (const p of peers ?? []) {
    const peerInstance = p.peerInstallationId
      ? await client.orcaInstance.findUnique({ where: { installationId: p.peerInstallationId } })
      : p.peerRuntimeId
        ? await client.orcaInstance.findFirst({ where: { runtimeId: p.peerRuntimeId } })
        : null;
    const existing = await client.orcaPeerLink.findUnique({
      where: { fromInstanceId_environmentId: { fromInstanceId: instanceId, environmentId: p.environmentId } },
    });
    const data = {
      name: clean(p.name) ?? p.name,
      endpointHost: p.endpointHost ?? null,
      reachable: p.reachable,
      peerRuntimeId: p.peerRuntimeId ?? null,
      peerInstallationId: p.peerInstallationId ?? null,
      peerInstanceId: peerInstance?.id ?? existing?.peerInstanceId ?? null,
      lastProbeAt: now,
      lastUsedAt: dt(p.lastUsedAt),
      ...(p.reachable ? { lastReachableAt: now } : {}),
    };
    if (existing) await client.orcaPeerLink.update({ where: { id: existing.id }, data });
    else await client.orcaPeerLink.create({ data: { fromInstanceId: instanceId, environmentId: p.environmentId, ...data } });
  }
}

/** 记录 v3 heartbeat/claim 心跳；不触碰资产库存，未提供 agents 时保留既有清单。 */
export async function recordV3InstanceHeartbeat(
  client: DbClient,
  node: { id: string; name: string },
  input: { installationId: string; runtimeId?: string | null; name?: string | null; platform?: string | null; bridgeVersion?: string | null; orcaVersion?: string | null; agents?: z.output<typeof bridgeSyncV3PayloadSchema>["instance"]["agents"] },
  now = new Date(),
) {
  const installationId = input.installationId;
  const byInstallation = await client.orcaInstance.findUnique({ where: { installationId } });
  const byNode = byInstallation ? null : await client.orcaInstance.findFirst({ where: { nodeId: node.id } });
  await client.orcaInstance.updateMany({
    where: { nodeId: node.id, installationId: { not: installationId }, ...(byNode ? { id: { not: byNode.id } } : {}) },
    data: { nodeId: null },
  });
  const priorInstance = byInstallation ?? byNode;
  const runtimeChanged = Boolean(priorInstance && (priorInstance.runtimeId ?? null) !== (input.runtimeId ?? null));
  const instanceData = {
    nodeId: node.id,
    name: sanitizeDisplayName(input.name || byInstallation?.name || byNode?.name || node.name, "instance"),
    platform: input.platform ?? byInstallation?.platform ?? byNode?.platform ?? null,
    runtimeId: input.runtimeId ?? null,
    ...(runtimeChanged ? { runtimeChangedAt: now } : {}),
    protocolVersion: 3,
    bridgeVersion: input.bridgeVersion ?? null,
    authority: "bridge",
    ...(input.orcaVersion ? { orcaVersion: input.orcaVersion } : {}),
    ...(input.agents ? { agentsJson: JSON.stringify(input.agents) } : {}),
    lastHeartbeatAt: now,
  };
  const instance = byInstallation
    ? await client.orcaInstance.update({ where: { id: byInstallation.id }, data: instanceData })
    : byNode
      ? await client.orcaInstance.update({ where: { id: byNode.id }, data: { ...instanceData, installationId } })
      : await client.orcaInstance.create({ data: { installationId, ...instanceData } });

  await client.orcaInstance.deleteMany({
    where: {
      authority: "peer_view",
      id: { not: instance.id },
      OR: [{ runtimeId: input.runtimeId ?? "__none__" }, { installationId }],
    },
  }).catch(() => {});

  const hostKey = `${node.id}:local`;
  const agentsJson = input.agents ? JSON.stringify(input.agents) : instance.agentsJson;
  const host = await client.orcaHost.upsert({
    where: { hostKey },
    create: { hostKey, nodeId: node.id, orcaHostId: "local", name: instance.name, kind: "local", platform: instance.platform, online: true, agentsJson, lastSeenAt: now },
    update: { name: instance.name, platform: instance.platform, online: true, agentsJson, lastSeenAt: now },
  });
  if (instance.legacyHostId !== host.id) await client.orcaInstance.update({ where: { id: instance.id }, data: { legacyHostId: host.id } });
  await client.orcaBridgeNode.update({
    where: { id: node.id },
    data: {
      protocolVersion: 3,
      installationId,
      lastHeartbeatAt: now,
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.bridgeVersion ? { bridgeVersion: input.bridgeVersion } : {}),
    },
  });
  return { instance: await client.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } }), runtimeChanged };
}

/** 摄取 protocolVersion=3 同步载荷。 */
export async function ingestBridgeSyncV3(
  client: DbClient,
  node: { id: string; name: string },
  rawPayload: unknown,
  now = new Date(),
): Promise<BridgeSyncStats & { instanceId: string; layer: string }> {
  const parsed = bridgeSyncV3PayloadSchema.safeParse(stripForbiddenBridgePayloadKeys(rawPayload));
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OrcaPluginError(400, "invalid_payload", issue ? `${issue.path.join(".")}: ${issue.message}` : "同步数据格式不正确");
  }
  const payload = parsed.data;
  const installationId = payload.instance.installationId;
  const hostKey = `${node.id}:local`;
  // 基座清单仅 inventory 层权威（空数组亦为权威清空）；activity/heartbeat 一律视为「未提供」，绝不用空数组推断。
  const heartbeat = await recordV3InstanceHeartbeat(client, node, {
    installationId: payload.instance.installationId,
    runtimeId: payload.instance.runtimeId,
    name: payload.instance.name,
    platform: payload.instance.platform ?? payload.platform ?? null,
    bridgeVersion: payload.bridgeVersion ?? null,
    orcaVersion: payload.instance.orcaVersion ?? null,
    agents: payload.layer === "inventory" ? payload.instance.agents : undefined,
  }, now);
  const instance = await client.orcaInstance.update({
    where: { id: heartbeat.instance.id },
    data: {
      ...(payload.layer === "activity" ? { lastActivitySyncAt: now } : {}),
      ...(payload.layer === "inventory" ? { lastInventoryAt: now } : {}),
    },
  });
  await upsertPeers(client, instance.id, payload.peers, now);
  if (payload.usage !== undefined) await client.orcaInstance.update({ where: { id: instance.id }, data: { usageJson: JSON.stringify(payload.usage) } });
  if (payload.ports !== undefined) await client.orcaInstance.update({ where: { id: instance.id }, data: { portsJson: JSON.stringify(payload.ports) } });
  await client.orcaBridgeNode.update({
    where: { id: node.id },
    data: {
      protocolVersion: 3,
      installationId: payload.instance.installationId,
      lastHeartbeatAt: now,
      ...(payload.layer !== "heartbeat" ? { lastSyncedAt: now } : {}),
      ...(payload.platform ? { platform: payload.platform } : {}),
      ...(payload.bridgeVersion ? { bridgeVersion: payload.bridgeVersion } : {}),
    },
  });
  if (payload.layer === "heartbeat") {
    return { nodeId: node.id, hostsUpserted: 0, reposUpserted: 0, botsUpserted: 0, sessionsUpserted: 0, entriesUpserted: 0, catalogSnapshotsUpdated: 0, syncedAt: now.toISOString(), instanceId: instance.id, layer: payload.layer };
  }

  const counters: LegacyIngestCounters = { hostsUpserted: 0, reposUpserted: 0, botsUpserted: 0, sessionsUpserted: 0, entriesUpserted: 0, catalogSnapshotsUpdated: 0 };
  const setups = payload.setups ?? [];
  const bots = payload.bots ?? [];
  const sessions = payload.sessions ?? [];
  const authoritativeAssets = payload.layer === "inventory";
  const legacyHostInput = {
    orcaHostId: "local",
    name: instance.name,
    kind: "local" as const,
    platform: instance.platform,
    online: true,
    agents: authoritativeAssets ? payload.instance.agents.map((a) => ({ ...a, isDefault: a.isDefault === true })) : undefined,
    repos: setups.map((s) => ({
      orcaRepoId: s.orcaRepoId,
      orcaProjectId: s.orcaProjectId ?? null,
      displayName: sanitizeDisplayName(s.displayName, "setup"),
      localPath: s.localPath ?? null,
      kind: s.kind,
      remotes: s.remotes,
      currentBranch: s.currentBranch ?? null,
      defaultBranch: s.defaultBranch ?? null,
      recentCommits: s.recentCommits.slice(0, 15),
      worktrees: [],
    })),
    bots: bots.map((b) => ({
      orcaBotId: b.orcaBotId,
      name: sanitizeDisplayName(b.name, "bot"),
      agent: b.agent ?? null,
      specialty: clean(b.specialty) ?? null,
      paused: b.paused,
      chatCount: b.chatCount,
      activeItems: authoritativeAssets
        ? b.items.map((it) => ({
            uid: it.uid,
            number: it.number ?? null,
            title: clean(it.title) ?? it.title,
            status: it.status,
            gist: clean(it.description) ?? null,
            questionText: typeof it.question === "string" ? clean(it.question) : null,
            decisions: [],
            updatedAt: dt(it.updatedAt)?.toISOString() ?? null,
          }))
        : undefined,
    })),
    sessions: sessions.map((s) => ({ ...s, title: clean(s.title) ?? s.title, lastActivityAt: s.lastActivityAt ?? null })),
  };
  const legacy = await ingestLegacyHost(client, node, legacyHostInput as unknown as Parameters<typeof ingestLegacyHost>[2], now, counters, { bridgeVersion: payload.bridgeVersion ?? "3" });
  await foldLegacyViews(client, { now });

  const setupIdByOrcaId = new Map<string, string>();
  if (payload.setups !== undefined) {
    for (const s of setups) {
      const facts = describeSetupRemotes({ orcaProjectId: s.orcaProjectId, remotes: s.remotes, upstreamUrl: s.upstreamUrl });
      const legacyRepoId = legacy.repoIdByOrcaId.get(s.orcaRepoId) ?? null;
      const storageRemotes = s.remotes.map((r) => {
        const parsed = parseGitRemote(r.name, r.url);
        return { name: parsed.name, url: parsed.url };
      });
      const upstreamKey = canonicalRemoteKey(s.upstreamUrl);
      if (s.upstreamUrl && upstreamKey && !s.remotes.some((r) => canonicalRemoteKey(r.url) === upstreamKey)) {
        storageRemotes.push({ name: "upstream", url: parseGitRemote("upstream", s.upstreamUrl).url });
      }
      const data = {
        instanceId: instance.id,
        legacyRepoId,
        orcaRepoId: s.orcaRepoId,
        orcaProjectId: s.orcaProjectId ?? null,
        displayName: sanitizeDisplayName(s.displayName, "setup"),
        kind: s.kind,
        localPath: s.localPath ?? null,
        dirExists: s.dirExists,
        remotesJson: JSON.stringify(storageRemotes),
        canonicalKey: facts.primaryKey,
        remoteKeysJson: JSON.stringify(facts.remoteKeys),
        isFork: facts.isFork,
        forkOfKey: facts.forkOfKey,
        pushRemoteName: facts.pushRemoteName,
        pushRemoteKey: facts.pushRemoteKey,
        currentBranch: s.currentBranch ?? null,
        defaultBranch: s.defaultBranch ?? null,
        headSha: s.headSha ?? null,
        branchesJson: JSON.stringify(s.branches),
        rootCommitsJson: JSON.stringify(s.rootCommits),
        recentCommitsJson: JSON.stringify(s.recentCommits),
        dirtyCount: s.dirtyCount,
        unpushedBranchesJson: JSON.stringify(s.unpushedBranches),
        lastActivityAt: dt(s.lastActivityAt),
        lastInventoryAt: now,
        removedAt: null,
      };
      const byLegacy = legacyRepoId ? await client.orcaHostSetup.findUnique({ where: { legacyRepoId } }).catch(() => null) : null;
      const row = byLegacy
        ? await client.orcaHostSetup.update({ where: { id: byLegacy.id }, data })
        : await client.orcaHostSetup.upsert({
            where: { instanceId_orcaRepoId: { instanceId: instance.id, orcaRepoId: s.orcaRepoId } },
            create: data,
            update: data,
          });
      setupIdByOrcaId.set(s.orcaRepoId, row.id);
    }
    if (payload.complete?.setups) {
      await client.orcaHostSetup.updateMany({ where: { instanceId: instance.id, orcaRepoId: { notIn: setups.map((s) => s.orcaRepoId) }, removedAt: null }, data: { removedAt: now } });
    }
  }

  const findSetupId = async (orcaRepoId: string | null | undefined) => {
    if (!orcaRepoId) return null;
    return setupIdByOrcaId.get(orcaRepoId)
      ?? (await client.orcaHostSetup.findUnique({
        where: { instanceId_orcaRepoId: { instanceId: instance.id, orcaRepoId } },
        select: { id: true },
      }).catch(() => null))?.id
      ?? null;
  };

  if (payload.worktrees !== undefined) {
    for (const w of payload.worktrees) {
      const data = {
        instanceId: instance.id,
        hostSetupId: await findSetupId(w.orcaRepoId),
        workspaceKey: w.workspaceKey,
        kind: w.kind,
        name: sanitizeDisplayName(w.name, "workspace"),
        branch: w.branch && !looksLikeHostPath(w.branch) ? clean(w.branch) : null,
        headSha: w.headSha ?? null,
        isMain: w.isMain,
        isArchived: w.isArchived,
        status: w.status ?? null,
        botOrcaId: w.botOrcaId ?? null,
        parentInstallationId: w.parent?.installationId ?? null,
        parentWorkspaceKey: w.parent?.workspaceKey ?? null,
        lineageOrigin: w.lineageOrigin ?? null,
        agentsJson: JSON.stringify(w.agents.map((a) => ({ ...a, taskTitle: clean(a.taskTitle) ?? null, lastAssistantMessage: clean(a.lastAssistantMessage) ?? null }))),
        linkedPrJson: w.linkedPr ? JSON.stringify({ ...w.linkedPr, url: safeExternalWebUrl(w.linkedPr.url), title: clean(w.linkedPr.title) ?? null }) : null,
        linkedIssueJson: w.linkedIssue ? JSON.stringify({ ...w.linkedIssue, url: safeExternalWebUrl(w.linkedIssue.url), title: clean(w.linkedIssue.title) ?? null }) : null,
        lastActivityAt: dt(w.lastActivityAt),
        orcaCreatedAt: dt(w.createdAt),
        lastSeenAt: now,
      };
      await client.orcaWorktree.upsert({
        where: { instanceId_workspaceKey: { instanceId: instance.id, workspaceKey: w.workspaceKey } },
        create: data,
        update: data,
      });
    }
    if (payload.complete?.worktrees) {
      await client.orcaWorktree.deleteMany({ where: { instanceId: instance.id, workspaceKey: { notIn: payload.worktrees.map((w) => w.workspaceKey) } } });
    }
  }

  if (payload.bots !== undefined) {
    const botRows = await client.orcaBot.findMany({ where: { hostId: legacy.hostId } });
    for (const botRow of botRows) await client.orcaBot.update({ where: { id: botRow.id }, data: { instanceId: instance.id } });
    for (const b of bots) {
      const botRow = botRows.find((x) => x.orcaBotId === b.orcaBotId);
      if (!botRow) continue;
      await client.orcaBot.update({
        where: { id: botRow.id },
        data: {
          instanceId: instance.id,
          ...(b.tools !== undefined ? { toolsJson: JSON.stringify(b.tools) } : {}),
          ...(b.itemCounts != null ? { itemCountsJson: JSON.stringify(b.itemCounts) } : {}),
          itemsSyncedAt: now,
        },
      });
      for (const item of b.items) {
        const existing = await client.orcaBotItem.findUnique({ where: { botId_uid: { botId: botRow.id, uid: item.uid } } });
        const itemData = {
          botId: botRow.id,
          uid: item.uid,
          number: item.number ?? null,
          title: clean(item.title) ?? item.title,
          description: clean(item.description) ?? null,
          doneMeans: clean(item.doneMeans) ?? null,
          status: item.status,
          questionJson: item.question === null || item.question === undefined ? null : JSON.stringify(sanitizeOrcaJsonValue(item.question)),
          waitNote: clean(item.waitNote) ?? null,
          closeNote: clean(item.closeNote) ?? null,
          chatOrcaId: item.chat?.id ?? null,
          chatTitle: clean(item.chat?.title) ?? null,
          version: item.version,
          lastActivityAt: dt(item.lastActivityAt),
          orcaCreatedAt: dt(item.createdAt),
          orcaUpdatedAt: dt(item.updatedAt),
          closedAt: dt(item.closedAt),
        };
        const row = existing
          ? existing.version === item.version
            ? existing
            : await client.orcaBotItem.update({ where: { id: existing.id }, data: itemData })
          : await client.orcaBotItem.create({ data: itemData });
        if (!existing || existing.version !== item.version) {
          await client.orcaBotItemLink.deleteMany({ where: { itemId: row.id } });
          for (const [position, link] of item.links.entries()) {
            await client.orcaBotItemLink.create({
              data: {
                itemId: row.id,
                kind: link.kind,
                ref: clean(link.ref) ?? link.ref,
                title: clean(link.title) ?? null,
                state: link.state ?? null,
                agent: link.agent ?? null,
                executorHostLabel: clean(link.host) ?? null,
                prJson: link.pr ? JSON.stringify({ ...link.pr, url: safeExternalWebUrl(link.pr.url), title: clean(link.pr.title) ?? null }) : null,
                startedAt: dt(link.startedAt),
                settledAt: dt(link.settledAt),
                position,
              },
            });
          }
        }
      }
    }
  }

  if (payload.automations !== undefined) {
    for (const a of payload.automations) {
      const data = {
        instanceId: instance.id,
        orcaAutomationId: a.orcaAutomationId,
        name: sanitizeDisplayName(a.name, "automation"),
        agent: a.agent ?? null,
        rrule: a.rrule ?? null,
        timezone: a.timezone ?? null,
        enabled: a.enabled,
        orcaProjectId: a.orcaProjectId ?? null,
        orcaRepoId: a.orcaRepoId ?? null,
        nextRunAt: dt(a.nextRunAt),
        lastRunAt: dt(a.lastRunAt),
        lastRunStatus: a.lastRunStatus ?? null,
      };
      await client.orcaAutomation.upsert({ where: { instanceId_orcaAutomationId: { instanceId: instance.id, orcaAutomationId: a.orcaAutomationId } }, create: data, update: data });
    }
    if (payload.complete?.automations) {
      await client.orcaAutomation.deleteMany({ where: { instanceId: instance.id, orcaAutomationId: { notIn: payload.automations.map((a) => a.orcaAutomationId) } } });
    }
  }

  if (payload.runs !== undefined) {
    for (const r of payload.runs) {
      const objective = clean(r.objective) ?? r.objective;
      const data = { instanceId: instance.id, orcaRunId: r.orcaRunId, objective, isContainer: objective.startsWith("Coordinated from "), isLegacy: r.legacy === true, lastSeenAt: now };
      await client.orcaRun.upsert({ where: { instanceId_orcaRunId: { instanceId: instance.id, orcaRunId: r.orcaRunId } }, create: data, update: data });
    }
  }

  if (payload.workers !== undefined) {
    // Worker 行是跨实例执行历史，不按 inventory 缺失删除；只做多侧字段级合并。
    await upsertWorkerReports(client, instance.id, payload.workers, now);
  }

  // native session enrichment（在 legacy upsert 之后回填同一张兼容行）。
  for (const s of sessions) {
    const sessionKey = `${hostKey}:${s.orcaSessionId}`;
    const row = await client.orcaSession.findUnique({ where: { sessionKey } });
    if (!row) continue;
    const worktree = s.workspaceKey
      ? await client.orcaWorktree.findUnique({ where: { instanceId_workspaceKey: { instanceId: instance.id, workspaceKey: s.workspaceKey } } })
      : s.worktreeName
        ? await client.orcaWorktree.findFirst({ where: { instanceId: instance.id, name: s.worktreeName } })
        : null;
    const bot = s.orcaBotId
      ? await client.orcaBot.findFirst({ where: { hostId: legacy.hostId, orcaBotId: s.orcaBotId }, select: { name: true } })
      : null;
    const workspaceKey = s.workspaceKey ?? worktree?.workspaceKey ?? null;
    const groupWorktreeName = s.groupName ?? s.worktreeName ?? worktree?.name ?? null;
    const groupKey = workspaceKey
      ? deriveGroupKey({ installationId, workspaceKey, workspaceKind: worktree?.kind ?? null, worktreeName: groupWorktreeName, paneKey: s.paneKey ?? null })
      : null;
    await client.orcaSession.update({
      where: { id: row.id },
      data: {
        instanceId: instance.id,
        hostSetupId: worktree?.hostSetupId ?? (await findSetupId(s.orcaRepoId)),
        worktreeKey: workspaceKey,
        groupKey: groupKey?.groupKey ?? null,
        chatKind: s.chatKind ?? groupKey?.chatKind ?? null,
        dispatchId: s.dispatchId ?? null,
        branch: deriveBranch({ branch: row.branch ?? s.branch ?? null }, worktree),
        title: deriveSessionTitle(s.title, { worktreeName: s.worktreeName ?? worktree?.name ?? null, botName: bot?.name ?? null, agent: s.agent ?? null }),
      },
    });
  }

  if (payload.bots?.some((b) => b.items.length)) await syncBotLedRuns(client);

  if (payload.setups !== undefined) await reconcileAndPersistProjects(client);

  return {
    nodeId: node.id,
    hostsUpserted: counters.hostsUpserted,
    reposUpserted: counters.reposUpserted,
    botsUpserted: counters.botsUpserted,
    sessionsUpserted: counters.sessionsUpserted,
    entriesUpserted: counters.entriesUpserted,
    catalogSnapshotsUpdated: counters.catalogSnapshotsUpdated,
    syncedAt: now.toISOString(),
    instanceId: instance.id,
    layer: payload.layer,
  };
}
