/** Orca v3 Bridge 同步摄取：实例身份、PeerLink、native 资产与 legacy 兼容投影。 */
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { ingestLegacyHost, type BridgeSyncStats, type LegacyIngestCounters } from "../bridge";
import { OrcaPluginError, recordOrcaDeniedAudit } from "../guard";
import { sanitizeOrcaText, stripForbiddenBridgePayloadKeys } from "../redact";
import { parseGitRemote, safeExternalWebUrl } from "../remotes";
import { looksLikeHostPath, sanitizeDisplayName } from "../types";
import { canonicalRemoteKey, describeSetupRemotes } from "./canonical-remote";
import { foldLegacyViews } from "./legacy-fold";
import { deriveBranch, deriveGroupKey, deriveSessionTitle } from "./session-derive";
import { reconcileAndPersistProjects } from "./projects";
import { isLocalExecutorLabel, upsertWorkerReports } from "./worker-store";
import { dedupeSessionsByOrcaId, isEmptyWorkspaceAgentReport, isIdentityProtectedSessionRow, isProtectedSessionRow } from "./session-dedupe";
import { applyBotItemSnapshot, botItemSnapshotSchema } from "./bot-item-store";
import { syncBotLedRuns } from "./bot-led";
import { assertValidInstallationId } from "./installation-id";
import { includingRemovedOrcaRows } from "./removed-rows";
import { withOrcaTransaction, withOrcaWriteTransaction } from "./tx";
import { sanitizeAccountKey } from "./usage-view";
import { isClosedItemStatus } from "./view-helpers";
import { chatStateTier } from "./chat-state";
import { ensureOrcaBotVirtualUser } from "../virtual-user";
import { retireMissingSeats, syncOrcaNativeGroups, type NativeGroupSeat } from "../native-groups";
import { mirrorOrcaNativeGroups } from "../native-group-messaging";
import { mirrorGroupBranches } from "../group-branch-dispatch";
import { sanitizeIngestAgentCatalog } from "../bot-model-shared";
export { sanitizeAccountKey } from "./usage-view";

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
  /** false = 本轮 `orca agent models` 对该基座探测失败，models 不是权威快照，服务端保留已存目录 */
  modelsComplete: z.boolean().optional(),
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
  /** Bot 显示名辅助字段（`orca worktree ps` 的 wt.bot 是显示名）；botOrcaId 才是规范化后的 Bot UUID */
  botName: z.string().max(200).nullish(),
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
  ports: z.array(z.object({ port: z.number().int().min(1).max(65535), protocol: z.string().max(20).nullish() })).max(64).optional(),
  terminalCount: z.number().int().min(0).max(10_000).nullish(),
  linkedPr: z.object({ number: z.number().int().nullish(), url: z.string().max(500).nullish(), state: z.string().max(60).nullish(), title: z.string().max(300).nullish() }).nullish(),
  linkedIssue: z.object({ number: z.number().int().nullish(), url: z.string().max(500).nullish(), title: z.string().max(300).nullish() }).nullish(),
  lastActivityAt: dateish,
  createdAt: dateish,
});

const itemSchema = botItemSnapshotSchema;

const botSchema = z.object({
  orcaBotId: z.string().min(1).max(200),
  name: z.string().min(1).max(120),
  agent: z.string().max(80).nullish(),
  // 键存在才写入（undefined = 保留；null = 清除）
  model: z.string().max(160).nullish(),
  effort: z.string().max(40).nullish(),
  specialty: z.string().max(500).nullish(),
  paused: z.boolean().optional().default(false),
  chatCount: z.number().int().min(0).optional().default(0),
  tools: z.array(z.object({ name: z.string().max(120), status: z.string().max(60) })).max(100).optional(),
  itemCounts: z.record(z.string(), z.number().int()).nullish(),
  // null = Bridge 没能定位到 Bot 目录（未知），与探测到但缺失（false）区分
  dependencies: z.object({ soul: z.boolean(), memory: z.boolean(), skills: z.boolean() }).nullish(),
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
  state: z.enum(["working", "waiting", "blocked", "done", "closed", "inactive"]).optional().default("waiting"),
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
    capabilities: z.object({
      botSetModel: z.object({ supported: z.boolean(), options: z.array(z.string().max(40)).max(16).optional().default([]) }).optional(),
    }).optional(),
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
  // v5 #12：Orca 原生群组元数据（Bridge 从群成员会话归并；服务端与 sessions 取并集，缺席不影响）
  groups: z.array(z.object({
    groupKey: z.string().max(400).nullish(),
    workspaceKey: z.string().max(240).nullish(),
    name: z.string().max(160).nullish(),
    members: z.array(z.object({ orcaBotId: z.string().min(1).max(200), orcaSessionId: z.string().min(1).max(200) })).max(100),
  })).max(200).optional(),
  usage: z.array(z.object({
    provider: z.string().max(100),
    status: z.enum(["ok", "unavailable"]).nullish(),
    errorKind: z.enum(["auth", "network", "unknown"]).nullish(),
    planType: z.string().max(120).nullish(),
    accountKey: z
      .string()
      .max(64)
      .nullish()
      .transform((v) => (v === undefined ? undefined : sanitizeAccountKey(v))),
    sessionPercent: z.number().nullish(),
    sessionResetsAt: dateish,
    sessionWindowMinutes: z.number().int().min(1).max(100_000).nullish(),
    weeklyPercent: z.number().nullish(),
    weeklyResetsAt: dateish,
    weeklyWindowMinutes: z.number().int().min(1).max(100_000).nullish(),
    monthlyPercent: z.number().nullish(),
    monthlyResetsAt: dateish,
    buckets: z.array(z.object({
      name: z.string().max(160),
      group: z.string().max(120).nullish(),
      usedPercent: z.number(),
      resetsAt: dateish,
    })).max(8).optional(),
    updatedAt: dateish,
  })).max(50).optional(),
  ports: z.array(z.object({ port: z.number().int(), protocol: z.string().max(20).nullish() })).max(200).optional(),
  complete: z.object({ setups: z.boolean().optional(), worktrees: z.boolean().optional(), bots: z.boolean().optional(), items: z.boolean().optional(), automations: z.boolean().optional(), workers: z.boolean().optional(), agents: z.boolean().optional(), usage: z.boolean().optional(), ports: z.boolean().optional(), sessions: z.boolean().optional(), groups: z.boolean().optional() }).optional(),
});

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

type AgentInput = z.output<typeof agentSchema>;

function parseStoredAgents(raw: string | null | undefined): AgentInput[] {
  if (!raw) return [];
  try {
    const parsed = z.array(agentSchema).safeParse(JSON.parse(raw));
    return parsed.success ? (sanitizeIngestAgentCatalog(parsed.data) as AgentInput[]) : [];
  } catch {
    return [];
  }
}

/**
 * 基座模型目录按基座增量合并：
 * - 单个基座本轮 models 探测失败（modelsComplete === false，或整节 complete.agents !== true 且 models 为空）时，保留库中已存的非空目录；
 * - 整节不完整（complete.agents !== true）时，本轮没出现的旧基座也保留，不因一次子探测失败整表清空；
 * - complete.agents === true 且该基座未标记失败时，上报即权威（含真实为空）。
 */
export function mergeAgentCatalog(prior: readonly AgentInput[], incoming: readonly AgentInput[], sectionComplete: boolean): AgentInput[] {
  const priorById = new Map(prior.map((a) => [a.id, a]));
  const out: AgentInput[] = incoming.map((a) => {
    const old = priorById.get(a.id);
    const probeFailed = a.modelsComplete === false || (!sectionComplete && a.models.length === 0);
    const keepOld = probeFailed && !!old && old.models.length > 0;
    const { modelsComplete: _modelsComplete, ...rest } = a;
    void _modelsComplete;
    return keepOld ? { ...rest, models: old!.models } : rest;
  });
  if (!sectionComplete) {
    const seen = new Set(incoming.map((a) => a.id));
    for (const old of prior) {
      if (seen.has(old.id)) continue;
      const { modelsComplete: _modelsComplete, ...rest } = old;
      void _modelsComplete;
      out.push(rest);
    }
  }
  return out;
}

/** 记录 v3 heartbeat/claim 心跳；不触碰资产库存，未提供 agents 时保留既有清单。 */
export async function recordV3InstanceHeartbeat(
  client: DbClient,
  node: { id: string; name: string },
  input: { installationId: string; runtimeId?: string | null; name?: string | null; platform?: string | null; bridgeVersion?: string | null; orcaVersion?: string | null; agents?: z.output<typeof bridgeSyncV3PayloadSchema>["instance"]["agents"] },
  now = new Date(),
) {
  assertValidInstallationId(input.installationId);
  const installationId = input.installationId;
  const mismatch = async (detail: string): Promise<never> => {
    await recordOrcaDeniedAudit(client, null, "orca_bridge_node", node.id, detail);
    throw new OrcaPluginError(409, "installation_mismatch", "Orca installationId 与既有受管实例身份不一致，已拒绝重新绑定");
  };

  const nodeRow = await client.orcaBridgeNode.findUnique({ where: { id: node.id }, select: { installationId: true } });
  if (nodeRow?.installationId && nodeRow.installationId !== installationId) {
    await mismatch(`installationId 冲突：节点已锁定 ${nodeRow.installationId}，收到 ${installationId}`);
  }
  const existingIdentity = await client.orcaInstance.findUnique({ where: { installationId }, select: { nodeId: true } });
  if (existingIdentity?.nodeId && existingIdentity.nodeId !== node.id) {
    await mismatch(`installationId 冲突：${installationId} 已绑定其他同步节点`);
  }

  return withOrcaTransaction(client, async (tx) => {
    await tx.orcaBridgeNode.updateMany({
      where: { id: node.id, installationId: null },
      data: { installationId },
    });
    const lockedNode = await tx.orcaBridgeNode.findUnique({ where: { id: node.id }, select: { installationId: true } });
    if (lockedNode?.installationId !== installationId) {
      throw new OrcaPluginError(409, "installation_mismatch", "Orca installationId 与节点身份锁不一致，已拒绝重新绑定");
    }

    const byInstallation = await tx.orcaInstance.findUnique({ where: { installationId } });
    if (byInstallation?.nodeId && byInstallation.nodeId !== node.id) {
      throw new OrcaPluginError(409, "installation_mismatch", "Orca installationId 已绑定其他同步节点，已拒绝抢占");
    }
    const byNode = await tx.orcaInstance.findFirst({ where: { nodeId: node.id } });
    if (byInstallation && byNode && byNode.id !== byInstallation.id) {
      if (!byNode.installationId.startsWith("legacy-node:")) {
        throw new OrcaPluginError(409, "installation_mismatch", "同步节点已绑定其他真实 Orca installationId，已拒绝重新绑定");
      }
      await tx.orcaInstance.update({ where: { id: byNode.id }, data: { nodeId: null } });
    }
    const upgradeableByNode = !byInstallation && byNode
      ? byNode.installationId === installationId || byNode.installationId.startsWith("legacy-node:")
        ? byNode
        : null
      : null;
    if (!byInstallation && byNode && !upgradeableByNode) {
      throw new OrcaPluginError(409, "installation_mismatch", "同步节点已绑定其他真实 Orca installationId，已拒绝重新绑定");
    }

    const priorInstance = byInstallation ?? upgradeableByNode;
    const runtimeProvided = input.runtimeId !== null && input.runtimeId !== undefined;
    const runtimeChanged = Boolean(priorInstance && runtimeProvided && (priorInstance.runtimeId ?? null) !== input.runtimeId);
    const instanceData = {
      nodeId: node.id,
      name: sanitizeDisplayName(input.name ?? priorInstance?.name ?? node.name, "instance"),
      platform: input.platform ?? priorInstance?.platform ?? null,
      runtimeId: runtimeProvided ? input.runtimeId ?? null : priorInstance?.runtimeId ?? null,
      ...(runtimeChanged ? { runtimeChangedAt: now } : {}),
      protocolVersion: 3,
      bridgeVersion: input.bridgeVersion ?? null,
      authority: "bridge",
      ...(input.orcaVersion ? { orcaVersion: input.orcaVersion } : {}),
      ...(input.agents ? { agentsJson: JSON.stringify(input.agents) } : {}),
      lastHeartbeatAt: now,
    };
    const instance = byInstallation
      ? await tx.orcaInstance.update({ where: { id: byInstallation.id }, data: instanceData })
      : upgradeableByNode
        ? await tx.orcaInstance.update({ where: { id: upgradeableByNode.id }, data: { ...instanceData, installationId } })
        : await tx.orcaInstance.create({ data: { installationId, ...instanceData } });

    const peerOr: { installationId?: string; runtimeId?: string }[] = [{ installationId }];
    if (instance.runtimeId) peerOr.push({ runtimeId: instance.runtimeId });
    await tx.orcaInstance.deleteMany({
      where: {
        authority: "peer_view",
        id: { not: instance.id },
        OR: peerOr,
      },
    }).catch(() => {});

    const hostKey = `${node.id}:local`;
    const agentsJson = input.agents ? JSON.stringify(input.agents) : instance.agentsJson;
    const host = await tx.orcaHost.upsert({
      where: { hostKey },
      create: { hostKey, nodeId: node.id, orcaHostId: "local", name: instance.name, kind: "local", platform: instance.platform, online: true, agentsJson, lastSeenAt: now },
      update: { name: instance.name, platform: instance.platform, online: true, agentsJson, lastSeenAt: now },
    });
    if (instance.legacyHostId !== host.id) await tx.orcaInstance.update({ where: { id: instance.id }, data: { legacyHostId: host.id } });
    await tx.orcaBridgeNode.update({
      where: { id: node.id },
      data: {
        protocolVersion: 3,
        lastHeartbeatAt: now,
        ...(input.platform ? { platform: input.platform } : {}),
        ...(input.bridgeVersion ? { bridgeVersion: input.bridgeVersion } : {}),
      },
    });
    return { instance: await tx.orcaInstance.findUniqueOrThrow({ where: { id: instance.id } }), runtimeChanged };
  }, { timeout: 30_000, maxWait: 5_000 });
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
  // 所有拒绝性校验（installationId 合法性、全残缺载荷）都必须先于任何数据库写入：被 400/409/422 拒绝的请求零副作用。
  assertValidInstallationId(installationId);
  if (
    payload.layer === "inventory" &&
    payload.complete &&
    payload.complete.setups === false &&
    payload.complete.worktrees === false &&
    payload.complete.bots === false
  ) {
    throw new OrcaPluginError(422, "incomplete_payload", "inventory 所有关键资产 section 均标记为不完整，已拒绝执行清理与覆盖");
  }
  // 基座清单仅 inventory 层且确有内容（或显式 complete.agents）时权威；activity/heartbeat 一律视为「未提供」。
  const agentsProvided = payload.layer === "inventory" && (payload.instance.agents.length > 0 || payload.complete?.agents === true);
  let agentsSnapshot: AgentInput[] | undefined;
  if (agentsProvided) {
    const prior = await client.orcaInstance.findUnique({ where: { installationId }, select: { agentsJson: true } });
    agentsSnapshot = mergeAgentCatalog(parseStoredAgents(prior?.agentsJson), sanitizeIngestAgentCatalog(payload.instance.agents) as AgentInput[], payload.complete?.agents === true);
  }
  const heartbeat = await recordV3InstanceHeartbeat(client, node, {
    installationId: payload.instance.installationId,
    runtimeId: payload.instance.runtimeId,
    name: payload.instance.name,
    platform: payload.instance.platform ?? payload.platform ?? null,
    bridgeVersion: payload.bridgeVersion ?? null,
    orcaVersion: payload.instance.orcaVersion ?? null,
    agents: agentsSnapshot,
  }, now);
  const instance = await client.orcaInstance.update({
    where: { id: heartbeat.instance.id },
    data: {
      ...(payload.layer === "activity" ? { lastActivitySyncAt: now } : {}),
      ...(payload.layer === "inventory" ? { lastInventoryAt: now } : {}),
    },
  });
  await upsertPeers(client, instance.id, payload.peers, now);
  // usage / ports：采集失败（complete.<section> === false）时保留上一次有效快照，绝不用空数组清空
  // capabilities 仅 inventory 层且确携带时权威；缺席 = 保留已存快照
  if (payload.layer === "inventory" && payload.instance.capabilities !== undefined) {
    await client.orcaInstance.update({ where: { id: instance.id }, data: { capabilitiesJson: JSON.stringify(payload.instance.capabilities) } });
  }
  if (payload.usage !== undefined && payload.complete?.usage !== false) await client.orcaInstance.update({ where: { id: instance.id }, data: { usageJson: JSON.stringify(payload.usage) } });
  if (payload.ports !== undefined && payload.complete?.ports !== false) await client.orcaInstance.update({ where: { id: instance.id }, data: { portsJson: JSON.stringify(payload.ports) } });
  await client.orcaBridgeNode.update({
    where: { id: node.id },
    data: {
      protocolVersion: 3,
      lastHeartbeatAt: now,
      ...(payload.layer !== "heartbeat" ? { lastSyncedAt: now } : {}),
      ...(payload.platform ? { platform: payload.platform } : {}),
      ...(payload.bridgeVersion ? { bridgeVersion: payload.bridgeVersion } : {}),
    },
  });
  if (payload.layer === "heartbeat") {
    return { nodeId: node.id, hostsUpserted: 0, reposUpserted: 0, botsUpserted: 0, sessionsUpserted: 0, entriesUpserted: 0, catalogSnapshotsUpdated: 0, syncedAt: now.toISOString(), instanceId: instance.id, layer: payload.layer };
  }

  const counters: LegacyIngestCounters = { hostsUpserted: 0, reposUpserted: 0, botsUpserted: 0, sessionsUpserted: 0, entriesUpserted: 0, catalogSnapshotsUpdated: 0, closedSessionIds: new Set<string>(), stateChangedSessionIds: new Set<string>() };
  const setups = payload.setups ?? [];
  const bots = payload.bots ?? [];
  // 同一 orcaSessionId 的 bot_chat 与 workspace_agent 双视角先合并，bot_chat / 主页会话身份优先
  const sessions = dedupeSessionsByOrcaId(payload.sessions ?? []);
  const legacyHostInput = {
    orcaHostId: "local",
    name: instance.name,
    kind: "local" as const,
    platform: instance.platform,
    online: true,
    agents: agentsSnapshot ? agentsSnapshot.map((a) => ({ ...a, isDefault: a.isDefault === true })) : undefined,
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
      model: b.model,
      effort: b.effort,
      specialty: clean(b.specialty) ?? null,
      paused: b.paused,
      chatCount: b.chatCount,
      activeItems: payload.complete?.items === true
        ? b.items
            .filter((it) => !isClosedItemStatus(it.status, dt(it.closedAt)))
            .map((it) => {
              const qObj = it.question && typeof it.question === "object" && !Array.isArray(it.question) ? (it.question as Record<string, unknown>) : null;
              const gistRaw = qObj && typeof qObj.gist === "string" ? qObj.gist : it.description;
              return {
                uid: it.uid,
                number: it.number ?? null,
                title: clean(it.title) ?? it.title,
                status: it.status,
                gist: clean(gistRaw) ?? null,
                updatedAt: dt(it.updatedAt)?.toISOString() ?? null,
              };
            })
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
      // 重新上报的检出复用并恢复原来的行（legacyRepoId 唯一，已移除的行也占着它）
      const byLegacy = legacyRepoId ? await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ legacyRepoId }) }).catch(() => null) : null;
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
      // 软移除必须占写锁：与项目归并的分组持久化互斥，绝不在其锁内重读与挂载之间穿插
      await withOrcaWriteTransaction(client, (tx) =>
        tx.orcaHostSetup.updateMany({ where: { instanceId: instance.id, orcaRepoId: { notIn: setups.map((s) => s.orcaRepoId) }, removedAt: null }, data: { removedAt: now } }),
      );
    }
  }

  const findSetupId = async (orcaRepoId: string | null | undefined) => {
    if (!orcaRepoId) return null;
    // 工作区 / 会话记的是属于哪个检出：检出恢复时沿用同一行，移除期间不能把这层归属冲掉
    return setupIdByOrcaId.get(orcaRepoId)
      ?? (await client.orcaHostSetup.findUnique({
        where: includingRemovedOrcaRows({ instanceId_orcaRepoId: { instanceId: instance.id, orcaRepoId } }),
        select: { id: true },
      }).catch(() => null))?.id
      ?? null;
  };

  if (payload.worktrees !== undefined) {
    // worktree 的 Bot 归属统一规范化为 Bot UUID：旧 Bridge 上报的是显示名（wt.bot），按本机 Bot 清单映射回 orcaBotId
    const hostBots = await client.orcaBot.findMany({ where: { hostId: legacy.hostId }, select: { orcaBotId: true, name: true } });
    const botIdSet = new Set(hostBots.map((b) => b.orcaBotId));
    const botIdByName = new Map<string, string>();
    for (const b of hostBots) if (!botIdByName.has(b.name)) botIdByName.set(b.name, b.orcaBotId);
    const normalizeWorktreeBotId = (raw: string | null, name: string | null): string | null => {
      if (raw && botIdSet.has(raw)) return raw;
      for (const candidate of [raw, name]) {
        if (!candidate) continue;
        const mapped = botIdByName.get(candidate) ?? botIdByName.get(sanitizeDisplayName(candidate, "bot"));
        if (mapped) return mapped;
      }
      return raw ?? null;
    };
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
        botOrcaId: normalizeWorktreeBotId(w.botOrcaId ?? null, w.botName ?? null),
        parentInstallationId: w.parent?.installationId ?? null,
        parentWorkspaceKey: w.parent?.workspaceKey ?? null,
        lineageOrigin: w.lineageOrigin ?? null,
        agentsJson: JSON.stringify(w.agents.map((a) => ({ ...a, taskTitle: clean(a.taskTitle) ?? null, lastAssistantMessage: clean(a.lastAssistantMessage) ?? null }))),
        linkedPrJson: w.linkedPr ? JSON.stringify({ ...w.linkedPr, url: safeExternalWebUrl(w.linkedPr.url), title: clean(w.linkedPr.title) ?? null }) : null,
        linkedIssueJson: w.linkedIssue ? JSON.stringify({ ...w.linkedIssue, url: safeExternalWebUrl(w.linkedIssue.url), title: clean(w.linkedIssue.title) ?? null }) : null,
        // 只保留端口号与协议；未上报（activity 层 / 采集失败）时保留既有值
        ...(w.ports !== undefined ? { portsJson: JSON.stringify(w.ports.map((p) => ({ port: p.port, protocol: p.protocol ?? null }))) } : {}),
        ...(w.terminalCount != null ? { terminalCount: w.terminalCount } : {}),
        lastActivityAt: dt(w.lastActivityAt),
        orcaCreatedAt: dt(w.createdAt),
        lastSeenAt: now,
        removedAt: null,
      };
      await client.orcaWorktree.upsert({
        where: { instanceId_workspaceKey: { instanceId: instance.id, workspaceKey: w.workspaceKey } },
        create: data,
        update: data,
      });
    }
    if (payload.complete?.worktrees === true) {
      await client.orcaWorktree.updateMany({ where: { instanceId: instance.id, workspaceKey: { notIn: payload.worktrees.map((w) => w.workspaceKey) }, removedAt: null }, data: { removedAt: now } });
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
          ...(b.dependencies !== undefined ? { dependenciesJson: b.dependencies === null ? null : JSON.stringify(b.dependencies) } : {}),
          itemsSyncedAt: now,
        },
      });
      for (const item of b.items) await applyBotItemSnapshot(client, botRow.id, instance.id, item);
    }
  }

  if (payload.bots !== undefined) {
    // 历史行自愈：本实例 Bot 的 Item Link 若标着 "local" 却没归属实例（旧版本入库），一律回填为上报实例
    const localLinks = await client.orcaBotItemLink.findMany({ where: { executorInstanceId: null, executorHostLabel: { not: null }, item: { bot: { instanceId: instance.id } } }, select: { id: true, executorHostLabel: true } });
    const localLinkIds = localLinks.filter((l) => isLocalExecutorLabel(l.executorHostLabel)).map((l) => l.id);
    if (localLinkIds.length) await client.orcaBotItemLink.updateMany({ where: { id: { in: localLinkIds } }, data: { executorInstanceId: instance.id } });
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
        removedAt: null,
      };
      await client.orcaAutomation.upsert({ where: { instanceId_orcaAutomationId: { instanceId: instance.id, orcaAutomationId: a.orcaAutomationId } }, create: data, update: data });
    }
    if (payload.complete?.automations === true) {
      await client.orcaAutomation.updateMany({ where: { instanceId: instance.id, orcaAutomationId: { notIn: payload.automations.map((a) => a.orcaAutomationId) }, removedAt: null }, data: { removedAt: now } });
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
      ? await client.orcaWorktree.findFirst({ where: { instanceId: instance.id, workspaceKey: s.workspaceKey, removedAt: null } })
      : s.worktreeName
        ? await client.orcaWorktree.findFirst({ where: { instanceId: instance.id, name: s.worktreeName, removedAt: null } })
        : null;
    const bot = s.orcaBotId
      ? await client.orcaBot.findFirst({ where: { hostId: legacy.hostId, orcaBotId: s.orcaBotId }, select: { name: true } })
      : null;
    const workspaceKey = s.workspaceKey ?? worktree?.workspaceKey ?? null;
    // 已有内容的会话遇到空 workspace_agent 视角，或 Bot 对话 / 主页会话 / 已归属 Bot 的行遇到任意 workspace_agent 视角：
    // 只补实例与工作区引用，绝不改写标题 / chatKind / 分组
    if ((isProtectedSessionRow(row) && isEmptyWorkspaceAgentReport(s)) || (isIdentityProtectedSessionRow(row) && s.sessionKind === "workspace_agent")) {
      await client.orcaSession.update({
        where: { id: row.id },
        data: {
          instanceId: instance.id,
          ...(row.worktreeKey ? {} : { worktreeKey: workspaceKey }),
          ...(row.hostSetupId ? {} : { hostSetupId: worktree?.hostSetupId ?? (await findSetupId(s.orcaRepoId)) }),
        },
      });
      continue;
    }
    const groupWorktreeName = s.groupName ?? s.worktreeName ?? worktree?.name ?? null;
    const groupKey = deriveGroupKey({ installationId, orcaSessionId: s.orcaSessionId, workspaceKey, workspaceKind: worktree?.kind ?? null, worktreeName: groupWorktreeName, groupName: s.groupName ?? null, paneKey: s.paneKey ?? null });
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
        title: deriveSessionTitle(s.title, { worktreeName: s.worktreeName ?? worktree?.name ?? null, botName: bot?.name ?? null, agent: s.agent ?? null, isHomeChat: s.isHomeChat }),
        ...(s.sessionKind === "bot_chat" ? { state: s.state } : {}),
      },
    });
    if (s.sessionKind === "bot_chat") {
      // 同 orcaSessionId 副本行状态分层传播（硬关闭绝不回开）：
      // closed → 所有非硬关闭副本一并 closed；inactive → 活跃副本一并 inactive；活跃 → inactive 副本随之回开
      const siblingRows = await client.orcaSession.findMany({
        where: {
          orcaSessionId: s.orcaSessionId,
          sessionKind: "bot_chat",
          id: { not: row.id },
          OR: [
            { instanceId: instance.id },
            ...(row.botId ? [{ botId: row.botId }] : []),
          ],
        },
        select: { id: true, state: true },
      });
      const sourceTier = chatStateTier(s.state);
      const flips = new Map<string, string>();
      for (const r of siblingRows) {
        const tier = chatStateTier(r.state);
        if (tier === "closed") continue;
        if (sourceTier === "closed") flips.set(r.id, "closed");
        else if (sourceTier === "inactive" && tier === "active") flips.set(r.id, "inactive");
        else if (sourceTier === "active" && tier === "inactive") flips.set(r.id, s.state);
      }
      for (const [id, nextState] of flips) {
        await client.orcaSession.update({ where: { id }, data: { state: nextState } });
        if (nextState === "closed") counters.closedSessionIds?.add(id);
        counters.stateChangedSessionIds?.add(id);
      }
    }
  }

  if (payload.bots?.some((b) => b.items.length)) await syncBotLedRuns(client);

  if (payload.setups !== undefined) await reconcileAndPersistProjects(client);

  // v5：新入库 / 历史遗留 Bot 回填 ownerUserId = 节点接入人（仅补缺），并确保每个 Bot 都有受控虚拟用户
  {
    const ownerRow = await client.orcaBridgeNode.findUnique({ where: { id: node.id }, select: { createdById: true } });
    if (ownerRow?.createdById) {
      await client.orcaBot.updateMany({
        where: { ownerUserId: null, host: { nodeId: node.id } },
        data: { ownerUserId: ownerRow.createdById },
      });
    }
    const nodeBots = await client.orcaBot.findMany({ where: { host: { nodeId: node.id } }, select: { id: true, name: true, roleTag: true } });
    for (const bot of nodeBots) await ensureOrcaBotVirtualUser(client, bot);
  }

  // 只有「inventory 层 + complete.groups === true + 载荷确实带 groups 段」才是权威完整盘点，可以据此对账缺失席位
  const groupsComplete = payload.layer === "inventory" && payload.complete?.groups === true && payload.groups !== undefined;
  // v5 #12：群会话归并为所有者的 Orca 原生群聊（仅所有者可见）
  let nativeGroupSeats: NativeGroupSeat[] = [];
  if (payload.sessions !== undefined || payload.groups !== undefined) {
    nativeGroupSeats = await syncOrcaNativeGroups(client, { hostId: legacy.hostId, hostKey, sessions, groups: payload.groups ?? [], complete: groupsComplete }, now);
  }
  // v5 #13：成员 Bot 群会话上的新助手消息与待拍板事项回写进原生群聊（幂等）
  if (payload.sessions !== undefined || payload.groups !== undefined || payload.bots !== undefined) {
    await mirrorOrcaNativeGroups(client, { hostId: legacy.hostId });
    // v5 #15 / Phase 3：普通群私密支线话题上 Bot 主动发出的新消息与新待拍板事项写回支线（幂等）
    await mirrorGroupBranches(client, { hostId: legacy.hostId });
  }
  // 席位对账放在消息回写之后：mirrorOrcaNativeGroups 经席位找群聊，群被删前最后的消息必须先落进它的历史
  if (groupsComplete) await retireMissingSeats(client, { hostId: legacy.hostId, reported: nativeGroupSeats });

  return {
    nodeId: node.id,
    hostsUpserted: counters.hostsUpserted,
    reposUpserted: counters.reposUpserted,
    botsUpserted: counters.botsUpserted,
    sessionsUpserted: counters.sessionsUpserted,
    entriesUpserted: counters.entriesUpserted,
    catalogSnapshotsUpdated: counters.catalogSnapshotsUpdated,
    syncedAt: now.toISOString(),
    closedSessionIds: [...(counters.closedSessionIds ?? [])],
    stateChangedSessionIds: [...(counters.stateChangedSessionIds ?? [])],
    instanceId: instance.id,
    layer: payload.layer,
  };
}
