/**
 * Orca 持久化可靠指令派发队列（Outbox 模式）与加密唤醒 Webhook 投递（不依赖 next/*）。
 *
 * 核心保障：
 * 1. 幂等键（idempotencyKey）防重复入队；
 * 2. 并发安全原子认领（conditional updateMany）+ 租约过期自动回收（防 Bridge 掉线卡死）；
 * 3. 可选加密唤醒 Webhook（AES-256-GCM 存储、发送前 assertResolvedPublic 防 SSRF、异步轻量 POST、失败绝不阻塞入队）；
 * 4. 增量会话轮次上行入库前二次纵深防御 redactSecrets 脱敏。
 */
import "server-only";
import { createHash } from "node:crypto";
import { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import {
  assertResolvedPublic,
  decryptOptional,
  encryptSecret,
  maskUrl,
  validateOutboundUrl,
} from "@/lib/im/webhook-crypto";
import { assertOrcaPluginEnabled, OrcaPluginError } from "./guard";
import { isSafeGitBranchName, sanitizeOrcaJsonValue, sanitizeOrcaOptional, sanitizeOrcaText } from "./redact";
import { looksLikeHostPath, sanitizeDisplayName, type OrcaCommandType } from "./types";
import { isInstanceOnline } from "./v3/instance-online";
import { includingRemovedOrcaRows } from "./v3/removed-rows";
import { runSqliteImmediateTx, type OrcaWriteTx } from "./v3/tx";
import { isCanceledRunBlockedCommand, isRoundGuardedTaskCommand, requiresRoundTokenMatch } from "./v3/round";
import { isHardClosedChatState } from "./v3/chat-state";
import { alignTailWindowByMessages, contentFingerprint } from "./v3/session-align";

export const DEFAULT_COMMAND_LEASE_MS = 5 * 60_000;
export const MAX_COMMAND_LEASE_MS = 30 * 60_000;
const WAKE_WEBHOOK_TIMEOUT_MS = 3_000;

export type EnqueueCommandInput = {
  nodeId: string;
  targetInstanceId?: string | null;
  hostId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  commandType: OrcaCommandType;
  payload: Record<string, unknown>;
  idempotencyKey?: string | null;
  requestedById?: string | null;
  wakeFetch?: typeof fetch;
  deferWake?: (task: () => Promise<boolean>) => void;
};

export type ClaimedCommandDTO = {
  id: string;
  nodeId: string;
  hostId: string | null;
  orcaHostId: string | null;
  hostName: string | null;
  hostKind: string | null;
  projectId: string | null;
  taskId: string | null;
  sessionId: string | null;
  commandType: OrcaCommandType;
  payload: Record<string, unknown>;
  attemptCount: number;
  targetInstanceId: string | null;
  instanceId: string | null;
  phase: string;
  checkpoint: unknown;
  claimLeaseUntil: string;
  createdAt: string;
};

/** 校验并加密入站唤醒 Webhook URL（空串表示清空，返回 null） */
export function encryptWakeWebhookUrl(rawUrl: string | null | undefined): string | null {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return null;
  const validated = validateOutboundUrl(trimmed);
  return encryptSecret(validated);
}

/** 仅向管理员展示脱敏后的唤醒 Webhook 摘要（如 https://host/…），绝不返回明文 */
export function maskEncryptedWakeWebhook(encrypted: string | null | undefined): string | null {
  if (!encrypted) return null;
  try {
    const plain = decryptOptional(encrypted);
    return plain ? maskUrl(plain) : null;
  } catch {
    return "（已配置）";
  }
}

/** 异步轻量唤醒 Webhook：仅通知 Bridge 有新指令可拉取，失败静默忽略绝不阻塞 Outbox */
export async function triggerWakeWebhook(
  encryptedUrl: string | null | undefined,
  eventBody: {
    commandId: string;
    commandType: string;
    nodeId: string;
    hostId?: string | null;
    projectId?: string | null;
    taskId?: string | null;
  },
  opts: { fetchImpl?: typeof fetch } = {},
): Promise<boolean> {
  if (!encryptedUrl) return false;
  let plainUrl: string | null = null;
  try {
    plainUrl = decryptOptional(encryptedUrl);
  } catch {
    return false;
  }
  if (!plainUrl) return false;

  try {
    await assertResolvedPublic(plainUrl);
    const f = opts.fetchImpl ?? globalThis.fetch;
    const res = await f(plainUrl, {
      method: "POST",
      redirect: "manual",
      headers: {
        "Content-Type": "application/json",
        "User-Agent": "oa-orca-plugin/2.0",
        "X-OA-Orca-Event": "orca.command.queued",
      },
      body: JSON.stringify({
        event: "orca.command.queued",
        ...eventBody,
        queuedAt: new Date().toISOString(),
      }),
      signal: AbortSignal.timeout(WAKE_WEBHOOK_TIMEOUT_MS),
    });
    if (res.status >= 300 && res.status < 400) return false;
    return res.ok;
  } catch {
    return false;
  }
}

async function resolveWakeWebhookEncrypted(
  client: DbClient,
  input: { nodeId: string; projectId?: string | null },
): Promise<string | null> {
  if (input.projectId) {
    const binding = await client.projectOrcaBinding.findFirst({
      where: { projectId: input.projectId, wakeWebhookUrlEncrypted: { not: null } },
      orderBy: [{ isPrimary: "desc" }, { createdAt: "asc" }],
      select: { wakeWebhookUrlEncrypted: true },
    });
    if (binding?.wakeWebhookUrlEncrypted) return binding.wakeWebhookUrlEncrypted;
  }
  const node = await client.orcaBridgeNode.findUnique({
    where: { id: input.nodeId },
    select: { wakeWebhookUrlEncrypted: true },
  });
  return node?.wakeWebhookUrlEncrypted ?? null;
}

export type ResolvedCommandTarget = {
  instanceId: string | null;
  nodeId: string;
  hostId: string | null;
  online: boolean;
};

/** 从 v3 native Setup/Bot/Session 或 legacy repo 解析指令目标实例；无实例的纯 v2 数据保持 nodeId 兼容路由。 */
export async function resolveCommandTarget(
  client: DbClient,
  input: { hostSetupId?: string | null; botId?: string | null; sessionId?: string | null; repoId?: string | null },
  now = new Date(),
): Promise<ResolvedCommandTarget> {
  let legacyHost: { id: string; nodeId: string; kind?: string; orcaHostId?: string } | null = null;
  let instanceId: string | null = null;

  if (input.hostSetupId) {
    const setup = await client.orcaHostSetup.findUnique({ where: { id: input.hostSetupId, removedAt: null }, include: { instance: true } });
    if (!setup) throw new OrcaPluginError(404, "not_found", "目标 Orca Setup 不存在");
    instanceId = setup.instanceId;
    legacyHost = setup.instance.legacyHostId ? { id: setup.instance.legacyHostId, nodeId: setup.instance.nodeId ?? "" } : null;
  } else if (input.botId) {
    const bot = await client.orcaBot.findUnique({ where: { id: input.botId }, include: { host: { select: { id: true, nodeId: true, kind: true, orcaHostId: true } } } });
    if (!bot) throw new OrcaPluginError(404, "not_found", "目标 Orca Bot 不存在");
    legacyHost = bot.host;
    instanceId = bot.instanceId;
  } else if (input.sessionId) {
    const session = await client.orcaSession.findUnique({ where: { id: input.sessionId }, include: { host: { select: { id: true, nodeId: true, kind: true, orcaHostId: true } } } });
    if (!session) throw new OrcaPluginError(404, "not_found", "目标 Orca 会话不存在");
    legacyHost = session.host;
    instanceId = session.instanceId;
  } else if (input.repoId) {
    const repo = await client.orcaRepo.findUnique({ where: { id: input.repoId }, include: { host: { select: { id: true, nodeId: true, kind: true, orcaHostId: true } } } });
    if (!repo) throw new OrcaPluginError(404, "not_found", "目标 Orca 仓库不存在");
    legacyHost = repo.host;
    // 只取仓库所在的机器：检出移除后仓库仍在那台机器上（指令是否还能发往已移除的检出由入队时判断）
    const setup = await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ legacyRepoId: repo.id }) }).catch(() => null);
    instanceId = setup?.instanceId ?? null;
  } else {
    throw new OrcaPluginError(400, "invalid_payload", "缺少 Orca 指令目标");
  }

  let instance = instanceId ? await client.orcaInstance.findUnique({ where: { id: instanceId } }) : null;
  if (!instance && legacyHost) {
    if (legacyHost.kind === "environment" && legacyHost.orcaHostId) {
      instance = await client.orcaInstance.findUnique({ where: { installationId: `peer-view:${legacyHost.nodeId}:${legacyHost.orcaHostId}` } }).catch(() => null);
    } else {
      instance = await client.orcaInstance.findFirst({ where: { OR: [{ legacyHostId: legacyHost.id }, { nodeId: legacyHost.nodeId }] } });
    }
  }
  if (instance) {
    if (!instance.nodeId) throw new OrcaPluginError(409, "host_unmanaged", "目标主机仅是远端环境视图，尚未配对受管 Bridge，无法派发指令");
    const node = await client.orcaBridgeNode.findUnique({ where: { id: instance.nodeId } });
    return {
      instanceId: instance.id,
      nodeId: instance.nodeId,
      hostId: instance.legacyHostId ?? legacyHost?.id ?? null,
      online: node ? isInstanceOnline(instance, node, now) : false,
    };
  }

  if (!legacyHost) throw new OrcaPluginError(409, "host_unmanaged", "目标主机尚未建立 Orca 实例，无法派发指令");
  const node = await client.orcaBridgeNode.findUnique({ where: { id: legacyHost.nodeId } });
  const heartbeat = node?.lastHeartbeatAt ?? node?.lastSyncedAt ?? null;
  return {
    instanceId: null,
    nodeId: legacyHost.nodeId,
    hostId: legacyHost.id,
    online: Boolean(node?.enabled && heartbeat && now.getTime() - heartbeat.getTime() <= 5 * 60_000),
  };
}

async function inferTargetInstanceId(client: DbClient, input: EnqueueCommandInput): Promise<string | null> {
  if (input.targetInstanceId !== undefined) return input.targetInstanceId;
  if (input.sessionId) {
    const row = await client.orcaSession.findUnique({ where: { id: input.sessionId }, select: { instanceId: true } });
    if (row?.instanceId) return row.instanceId;
  }
  const payload = input.payload as { targetRepoId?: unknown; botId?: unknown; assignedBotId?: unknown; consultBotId?: unknown; targetHostSetupId?: unknown; hostSetupId?: unknown };
  const hostSetupId = typeof payload.hostSetupId === "string" ? payload.hostSetupId : typeof payload.targetHostSetupId === "string" ? payload.targetHostSetupId : null;
  if (hostSetupId) {
    // 指令点名了这个检出：已移除也要认出它的机器，否则会落到下面按 Bot 推断的另一台机器，而不是入队时的 host_setup_removed
    const row = await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id: hostSetupId }), select: { instanceId: true } });
    if (row?.instanceId) return row.instanceId;
  }
  // task.bot_consult 以会诊 Bot 为目标；其他同时带 repo+bot 的任务指令以执行仓为目标。
  const consultBotId = typeof payload.consultBotId === "string" ? payload.consultBotId : null;
  if (consultBotId) {
    const row = await client.orcaBot.findUnique({ where: { id: consultBotId }, select: { instanceId: true } });
    if (row?.instanceId) return row.instanceId;
  }
  const repoId = typeof payload.targetRepoId === "string" ? payload.targetRepoId : null;
  if (repoId) {
    // 同上：执行仓的检出已移除时，绝不改派到 Bot 所在的机器
    const row = await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ legacyRepoId: repoId }), select: { instanceId: true } }).catch(() => null);
    if (row?.instanceId) return row.instanceId;
  }
  const botId = typeof payload.botId === "string" ? payload.botId : typeof payload.assignedBotId === "string" ? payload.assignedBotId : null;
  if (botId) {
    const row = await client.orcaBot.findUnique({ where: { id: botId }, select: { instanceId: true } });
    if (row?.instanceId) return row.instanceId;
  }
  if (input.hostId) {
    const host = await client.orcaHost.findUnique({ where: { id: input.hostId }, select: { kind: true } });
    const inst = await client.orcaInstance.findFirst({ where: { OR: [{ legacyHostId: input.hostId }, ...(host?.kind === "local" ? [{ nodeId: input.nodeId }] : [])] }, select: { id: true, nodeId: true, legacyHostId: true } });
    if (inst?.legacyHostId === input.hostId || (host?.kind === "local" && inst?.nodeId === input.nodeId)) return inst.id;
  }
  return null;
}

/**
 * 入队一条持久化 Outbox 指令（幂等键冲突时返回已存在的同键记录），
 * 若配置了加密入站唤醒 Webhook 则在后台异步触发轻量唤醒（不阻塞入队）。
 */
export async function enqueueOrcaCommand(client: OrcaWriteTx, input: EnqueueCommandInput) {
  await assertOrcaPluginEnabled(client);
  const idem = input.idempotencyKey?.trim() || null;
  if (idem) {
    const existing = await client.orcaCommand.findUnique({ where: { idempotencyKey: idem } });
    if (existing) return existing;
  }

  const node = await client.orcaBridgeNode.findUnique({
    where: { id: input.nodeId },
    select: { id: true, enabled: true, lastHeartbeatAt: true, lastSyncedAt: true },
  });
  const targetInstanceId = await inferTargetInstanceId(client, input);
  let effectiveNodeId = input.nodeId;
  let hostOffline = false;
  let targetInstance = null;
  if (targetInstanceId) {
    targetInstance = await client.orcaInstance.findUnique({ where: { id: targetInstanceId } });
    if (!targetInstance || !targetInstance.nodeId) {
      throw new OrcaPluginError(409, "host_unmanaged", "目标主机仅是远端环境视图，尚未配对受管 Bridge，无法派发指令");
    }
    effectiveNodeId = targetInstance.nodeId;
    const targetNode = targetInstance.nodeId === node?.id ? node : await client.orcaBridgeNode.findUnique({ where: { id: targetInstance.nodeId }, select: { id: true, enabled: true, lastHeartbeatAt: true, lastSyncedAt: true } });
    if (!targetNode || !targetNode.enabled) {
      throw new OrcaPluginError(409, "bridge_node_unavailable", "目标 Orca 同步节点已停用或不存在，请检查节点连接状态");
    }
    hostOffline = !isInstanceOnline(targetInstance, targetNode, new Date());
  } else if (!node || !node.enabled) {
    throw new OrcaPluginError(409, "bridge_node_unavailable", "目标 Orca 同步节点已停用或不存在，请检查节点连接状态");
  }

  let payload = input.payload ?? {};
  if (targetInstance && ["task.direct_develop", "task.develop_approved", "task.changes_requested", "task.merge_requested"].includes(input.commandType)) {
    const p = payload as Record<string, unknown>;
    const explicitHostSetupId = typeof p.hostSetupId === "string" ? p.hostSetupId : typeof p.targetHostSetupId === "string" ? p.targetHostSetupId : null;
    const orcaRepoId = typeof p.orcaRepoId === "string" ? p.orcaRepoId : null;
    const legacyRepoId = typeof p.targetRepoId === "string" ? p.targetRepoId : null;
    // 三种定位都要看到已移除的行：命中即拒绝入队，而不是当作「没有检出」丢掉 forkOfKey 等推送保护后照常派发
    let setup = null;
    if (explicitHostSetupId) {
      setup = await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id: explicitHostSetupId }) });
      if (!setup || setup.instanceId !== targetInstance.id) {
        throw new OrcaPluginError(409, "host_setup_missing", "指令指定的执行主机检出不存在或不属于目标实例");
      }
    }
    if (!setup && orcaRepoId) {
      setup = await client.orcaHostSetup.findFirst({ where: includingRemovedOrcaRows({ instanceId: targetInstance.id, orcaRepoId }) });
    }
    if (!setup && legacyRepoId) {
      setup = await client.orcaHostSetup.findFirst({ where: includingRemovedOrcaRows({ instanceId: targetInstance.id, legacyRepoId }) }).catch(() => null);
    }
    if (setup?.removedAt) {
      throw new OrcaPluginError(409, "host_setup_removed", "指令指定的执行主机检出已被移除，已拒绝入队");
    }
    if (setup) {
      let remotes: unknown[] = [];
      let installedAgents: unknown[] = [];
      try { const parsed = JSON.parse(setup.remotesJson); if (Array.isArray(parsed)) remotes = parsed; } catch {}
      try { const parsed = JSON.parse(targetInstance.agentsJson || "[]"); if (Array.isArray(parsed)) installedAgents = parsed; } catch {}
      const explicitPush = typeof p.pushRemoteName === "string" && p.pushRemoteName.trim() ? p.pushRemoteName : null;
      payload = {
        ...p,
        remotes,
        forkOfKey: setup.forkOfKey ?? undefined,
        installedAgents,
        pushRemoteName: explicitPush ?? setup.pushRemoteName ?? undefined,
      };
    }
  }

  let cmd;
  try {
    cmd = await client.orcaCommand.create({
      data: {
        nodeId: effectiveNodeId,
        targetInstanceId,
        hostId: input.hostId ?? null,
        projectId: input.projectId ?? null,
        taskId: input.taskId ?? null,
        sessionId: input.sessionId ?? null,
        commandType: input.commandType,
        payloadJson: JSON.stringify(payload),
        status: "QUEUED",
        idempotencyKey: idem,
        requestedById: input.requestedById ?? null,
      },
    });
  } catch (e) {
    if (idem && e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002") {
      const existing = await client.orcaCommand.findUnique({ where: { idempotencyKey: idem } });
      if (existing) return existing;
    }
    throw e;
  }

  // 可选唤醒 Webhook：完全非阻塞，失败不影响 Outbox 轮询兜底
  const wakeEncrypted = await resolveWakeWebhookEncrypted(client, { nodeId: effectiveNodeId, projectId: input.projectId });
  if (wakeEncrypted) {
    const wakeTask = () => triggerWakeWebhook(
      wakeEncrypted,
      {
        commandId: cmd.id,
        commandType: cmd.commandType,
        nodeId: cmd.nodeId,
        hostId: cmd.hostId,
        projectId: cmd.projectId,
        taskId: cmd.taskId,
      },
      { fetchImpl: input.wakeFetch },
    );
    if (input.deferWake) input.deferWake(wakeTask);
    else void wakeTask();
  }

  if (hostOffline) {
    const botTargeted = input.commandType.startsWith("bot.") || input.commandType.startsWith("bot_item.") || Boolean((input.payload as { botId?: unknown; consultBotId?: unknown } | undefined)?.botId) || Boolean((input.payload as { consultBotId?: unknown } | undefined)?.consultBotId);
    const message = botTargeted ? "Bot 所在主机离线，指令已排队" : "目标主机离线，指令已排队";
    await client.orcaCommand.update({ where: { id: cmd.id }, data: { errorMessage: message } });
    return Object.assign(cmd, { queued: true, hostOffline: true, message, errorMessage: message });
  }
  return Object.assign(cmd, { queued: true, hostOffline: false });
}

/** 排队超过这个时长仍未被节点领取，就通知设置人（只通知一次） */
export const STALE_OFFLINE_COMMAND_MS = 24 * 60 * 60_000;
const STALE_NOTIFY_BATCH = 200;
const STALE_NOTIFY_POLL_MS = 10 * 60_000;

/**
 * 节点离线 24 小时通知：排队超过 24 小时仍未被领取（QUEUED）的指令，给设置人（发出指令的人：发消息 / 设负责人或协作人的人）
 * 发一条站内通知，返回发出的通知数。每条指令经条件更新 staleNotifiedAt 抢占，重复调用或多实例并发都只通知一次；
 * 设置人已停用或已看不到该 Bot（Bot 指令按 view 能力，无 Bot 指令按节点所有权）时不通知。now 由调用方传入（调度器 / 测试）。
 */
export async function notifyStaleOfflineCommands(client: DbClient, now: Date = new Date()): Promise<number> {
  const stale = await client.orcaCommand.findMany({
    where: { status: "QUEUED", staleNotifiedAt: null, requestedById: { not: null }, createdAt: { lt: new Date(now.getTime() - STALE_OFFLINE_COMMAND_MS) } },
    orderBy: { createdAt: "asc" },
    take: STALE_NOTIFY_BATCH,
    select: { id: true, requestedById: true, nodeId: true, sessionId: true, taskId: true, payloadJson: true },
  });
  if (!stale.length) return 0;
  const { notify } = await import("@/lib/services/notify");
  const { withRealtimeBuffer } = await import("@/lib/realtime/buffer");
  const { hasOrcaBotCapability } = await import("./ownership");
  const { getTaskHref } = await import("@/lib/pms/links");
  let sent = 0;
  for (const cmd of stale) {
    const requesterId = cmd.requestedById!;
    const { result, flush } = await withRealtimeBuffer(() =>
      runSqliteImmediateTx(client, async (tx) => {
        const claimed = await tx.orcaCommand.updateMany({ where: { id: cmd.id, status: "QUEUED", staleNotifiedAt: null }, data: { staleNotifiedAt: now } });
        if (claimed.count !== 1) return false;
        const requester = await tx.user.findUnique({ where: { id: requesterId }, select: { active: true, isBot: true } });
        if (!requester?.active || requester.isBot) return false;
        const task = cmd.taskId
          ? await tx.task.findUnique({ where: { id: cmd.taskId }, select: { id: true, title: true, projectId: true, orcaRun: { select: { assignedBotId: true } } } })
          : null;
        const session = cmd.sessionId ? await tx.orcaSession.findUnique({ where: { id: cmd.sessionId }, select: { botId: true } }) : null;
        const payloadBotId = (() => {
          try {
            const id = (JSON.parse(cmd.payloadJson) as { botId?: unknown }).botId;
            return typeof id === "string" ? id : null;
          } catch {
            return null;
          }
        })();
        const botId = task?.orcaRun?.assignedBotId ?? session?.botId ?? payloadBotId;
        const node = await tx.orcaBridgeNode.findUnique({ where: { id: cmd.nodeId }, select: { createdById: true } });
        const visible = botId ? await hasOrcaBotCapability(tx, { id: requesterId }, botId, "view") : node?.createdById === requesterId;
        if (!visible) return false;
        const bot = botId ? await tx.orcaBot.findUnique({ where: { id: botId }, select: { name: true } }) : null;
        const who = bot ? `Orca Bot「${bot.name}」` : "Orca 节点";
        await notify(tx, {
          userIds: [requesterId],
          includeActor: true,
          type: "system",
          title: `${who}所在电脑已离线超过 24 小时`,
          body: task
            ? `任务「${task.title}」的接手请求仍在排队，节点上线后会自动发出；如需尽快处理，可以改派给其他负责人。`
            : "离线期间发出的消息仍在排队，节点上线后会自动发出。",
          link: task ? getTaskHref(task) : botId ? `/messages?orcaBot=${botId}` : null,
        });
        return true;
      }),
    );
    await flush();
    if (result) sent += 1;
  }
  return sent;
}

/** 生产调度：由实时服务（server/realtime.ts）定期调用 notifyStaleOfflineCommands；返回停止函数 */
export function startStaleOfflineCommandNotifier(opts: { client: DbClient; intervalMs?: number; log?: (...args: unknown[]) => void }): () => void {
  const log = opts.log ?? console.log;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const sent = await notifyStaleOfflineCommands(opts.client, new Date());
      if (sent) log(`[orca] 已通知 ${sent} 条离线超过 24 小时的排队指令`);
    } catch (e) {
      console.error("[orca] 离线排队通知失败", e instanceof Error ? e.message : String(e));
    } finally {
      running = false;
    }
  };
  const timer = setInterval(() => void tick(), opts.intervalMs ?? STALE_NOTIFY_POLL_MS);
  timer.unref();
  const first = setTimeout(() => void tick(), 30_000);
  first.unref();
  return () => {
    clearInterval(timer);
    clearTimeout(first);
  };
}

/** 指令归属谓词：legacy 空目标按 nodeId；一旦 targetInstanceId 存在，只有该实例当前绑定的节点可操作。 */
export async function commandOwnershipWhere(client: DbClient, node: { id: string }): Promise<Prisma.OrcaCommandWhereInput> {
  const instance = await client.orcaInstance.findUnique({ where: { nodeId: node.id }, select: { id: true } });
  return {
    OR: [
      { targetInstanceId: null, nodeId: node.id },
      ...(instance ? [{ targetInstanceId: instance.id }] : []),
    ],
  };
}

/**
 * Bridge 节点原子认领待执行指令（含租约已过期的 CLAIMED/RUNNING 指令安全重领）。
 * 对每条候选指令执行条件 updateMany，确保并发多进程 / 多线程绝不重复认领同一条指令。
 */
export async function claimOrcaCommands(
  client: DbClient,
  node: { id: string },
  opts: { hostIds?: string[]; limit?: number; leaseMs?: number; now?: Date } = {},
): Promise<ClaimedCommandDTO[]> {
  await assertOrcaPluginEnabled(client);
  const now = opts.now ?? new Date();
  const limit = Math.min(Math.max(Math.floor(opts.limit ?? 5), 1), 20);
  const leaseMs = Math.min(Math.max(Math.floor(opts.leaseMs ?? DEFAULT_COMMAND_LEASE_MS), 15_000), MAX_COMMAND_LEASE_MS);
  const leaseUntil = new Date(now.getTime() + leaseMs);

  let hostFilter: Prisma.OrcaCommandWhereInput = {};
  if (opts.hostIds && opts.hostIds.length > 0) {
    const hosts = await client.orcaHost.findMany({
      where: {
        nodeId: node.id,
        OR: [{ id: { in: opts.hostIds } }, { orcaHostId: { in: opts.hostIds } }],
      },
      select: { id: true },
    });
    const resolvedHostIds = hosts.map((h) => h.id);
    hostFilter = { OR: [{ hostId: null }, ...(resolvedHostIds.length ? [{ hostId: { in: resolvedHostIds } }] : [])] };
  }

  const ownership = await commandOwnershipWhere(client, node);
  const candidates = await client.orcaCommand.findMany({
    where: {
      AND: [
        ownership,
        hostFilter,
        {
          OR: [
            { status: "QUEUED" },
            { status: { in: ["CLAIMED", "RUNNING"] }, claimLeaseUntil: { lte: now } },
          ],
        },
      ],
    },
    orderBy: [{ createdAt: "asc" }],
    take: limit * 3,
    include: {
      host: { select: { id: true, orcaHostId: true, name: true, kind: true } },
    },
  });

  const claimed: ClaimedCommandDTO[] = [];
  for (const cand of candidates) {
    if (claimed.length >= limit) break;
    const claimWhere: Prisma.OrcaCommandWhereInput = {
      id: cand.id,
      AND: [ownership],
      OR: [
        { status: "QUEUED" },
        { status: { in: ["CLAIMED", "RUNNING"] }, claimLeaseUntil: { lte: now } },
      ],
    };
    const claimData = {
      status: "CLAIMED" as const,
      attemptCount: { increment: 1 },
      claimLeaseUntil: leaseUntil,
    };
    // 携带研发轮次 roundToken 的任务指令：认领前必须在写锁内核对轮次仍有效，
    // 旧轮次（已中止 / 已重派 / token 不符）的指令就地作废，绝不下发给 Bridge
    let payloadRoundToken: string | null = null;
    if (cand.taskId && cand.commandType.startsWith("task.")) {
      try {
        const parsed = JSON.parse(cand.payloadJson) as { roundToken?: unknown } | null;
        if (parsed && typeof parsed.roundToken === "string" && parsed.roundToken) payloadRoundToken = parsed.roundToken;
      } catch {
        payloadRoundToken = null;
      }
    }
    let res: { count: number };
    const roundBound = !!cand.taskId && isRoundGuardedTaskCommand(cand.commandType);
    if (roundBound && cand.taskId) {
      const outcome = await runSqliteImmediateTx(client, async (tx) => {
        const run = await tx.taskOrcaRun.findUnique({
          where: { taskId: cand.taskId! },
          select: { status: true, checkpointJson: true },
        });
        let runToken: string | null = null;
        if (run?.checkpointJson) {
          try {
            const cp = JSON.parse(run.checkpointJson) as { roundToken?: unknown } | null;
            if (cp && typeof cp.roundToken === "string") runToken = cp.roundToken;
          } catch {
            runToken = null;
          }
        }
        // 无 roundToken 的运行属于历史遗留 / token 丢失场景：失败与进度回执会从指令恢复 token，claim 不得误杀。
        // 未携带 token 的指令：运行已中止一律作废；合并 / 交接 / 清理 / 会诊在运行已有 token 时缺 token 同样作废。
        // 清理是终态（含已中止）下的收尾动作，不因运行已中止而作废，只按轮次 token 拦截
        const canceledBlocks = isCanceledRunBlockedCommand(cand.commandType);
        const stale = payloadRoundToken
          ? !run || (canceledBlocks && run.status === "CANCELED") || (runToken !== null && runToken !== payloadRoundToken)
          : !!run && ((canceledBlocks && run.status === "CANCELED") || (runToken !== null && requiresRoundTokenMatch(cand.commandType)));
        if (stale) {
          await tx.orcaCommand.updateMany({
            where: claimWhere,
            data: { status: "CANCELED", completedAt: now, claimLeaseUntil: null, errorMessage: "研发轮次已中止或已重派，旧轮次指令已自动取消" },
          });
          return { stale: true as const, count: 0 };
        }
        const claimedRes = await tx.orcaCommand.updateMany({ where: claimWhere, data: claimData });
        return { stale: false as const, count: claimedRes.count };
      });
      if (outcome.stale) continue;
      res = { count: outcome.count };
    } else {
      res = await client.orcaCommand.updateMany({
        where: claimWhere,
        data: claimData,
      });
    }
    if (res.count !== 1) continue;
    if (cand.errorMessage?.includes("离线，指令已排队")) {
      await client.orcaCommand.update({ where: { id: cand.id }, data: { errorMessage: null } });
    }

    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(cand.payloadJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }

    let checkpoint: unknown = null;
    try {
      checkpoint = cand.checkpointJson ? JSON.parse(cand.checkpointJson) : null;
    } catch {
      checkpoint = null;
    }

    // 指令带权威 targetInstanceId 时，下发给执行机的主机信息一律取该实例自己的 legacy host，
    // 不采信入队时写入的 hostId（历史指令可能记的是绑定默认仓所在机）。
    let claimHost = cand.host;
    if (cand.targetInstanceId) {
      const inst = await client.orcaInstance.findUnique({ where: { id: cand.targetInstanceId }, select: { legacyHostId: true } });
      if (inst?.legacyHostId && inst.legacyHostId !== cand.hostId) {
        claimHost = await client.orcaHost.findUnique({ where: { id: inst.legacyHostId }, select: { id: true, orcaHostId: true, name: true, kind: true } }) ?? cand.host;
      }
    }

    claimed.push({
      id: cand.id,
      nodeId: cand.nodeId,
      hostId: claimHost?.id ?? cand.hostId,
      orcaHostId: claimHost?.orcaHostId ?? null,
      hostName: claimHost?.name ?? null,
      hostKind: claimHost?.kind ?? null,
      projectId: cand.projectId,
      taskId: cand.taskId,
      sessionId: cand.sessionId,
      commandType: cand.commandType as OrcaCommandType,
      payload,
      attemptCount: cand.attemptCount + 1,
      targetInstanceId: cand.targetInstanceId,
      instanceId: cand.targetInstanceId,
      phase: cand.phase,
      checkpoint,
      claimLeaseUntil: leaseUntil.toISOString(),
      createdAt: cand.createdAt.toISOString(),
    });
  }

  return claimed;
}

/** 校验指令归属当前 Bridge 节点且处于可更新态 */
export async function assertOwnedActiveCommand(
  client: DbClient,
  node: { id: string },
  commandId: string,
) {
  await assertOrcaPluginEnabled(client);
  const cmd = await client.orcaCommand.findUnique({
    where: { id: commandId },
    include: { host: { select: { id: true, nodeId: true, orcaHostId: true, hostKey: true } } },
  });
  const ownership = await commandOwnershipWhere(client, node);
  const owned = cmd
    ? await client.orcaCommand.count({ where: { id: commandId, AND: [ownership] } })
    : 0;
  if (!cmd || owned !== 1) {
    throw new OrcaPluginError(404, "not_found", "指令不存在或不属于当前节点");
  }
  if (cmd.status === "CANCELED" || cmd.status === "SUCCEEDED" || cmd.status === "FAILED") {
    throw new OrcaPluginError(409, "command_already_settled", `指令当前状态为 ${cmd.status}，无法重复提交`);
  }
  return cmd;
}

/** 续租并标记为 RUNNING */
export async function touchCommandLease(
  client: DbClient,
  node: { id: string },
  commandId: string,
  opts: { leaseMs?: number; now?: Date } = {},
) {
  const now = opts.now ?? new Date();
  const leaseMs = Math.min(Math.max(Math.floor(opts.leaseMs ?? DEFAULT_COMMAND_LEASE_MS), 15_000), MAX_COMMAND_LEASE_MS);
  const leaseUntil = new Date(now.getTime() + leaseMs);
  const ownership = await commandOwnershipWhere(client, node);
  await client.orcaCommand.updateMany({
    where: { id: commandId, AND: [ownership], status: { in: ["CLAIMED", "RUNNING"] } },
    data: { status: "RUNNING", claimLeaseUntil: leaseUntil },
  });
  return leaseUntil;
}

export type IncrementalSessionPayload = {
  orcaSessionId: string;
  sessionKind?: "bot_chat" | "workspace_agent" | "worker_dispatch";
  orcaBotId?: string | null;
  botId?: string | null;
  repoId?: string | null;
  worktreeName?: string | null;
  branch?: string | null;
  agent?: string | null;
  title?: string | null;
  state?: "working" | "waiting" | "blocked" | "done" | "closed" | "inactive";
  lastAsked?: string | null;
  lastSaid?: string | null;
  sharedProjectId?: string | null;
  /** 当 orca agent read 返回 limited: true（尾部截断切片）时必须为 true，防止按 seq 0 覆写早期历史 */
  isPartialTail?: boolean;
  entries?: Array<{
    seq: number;
    fingerprint?: string;
    kind?: "message" | "tool_group" | "tool";
    role?: "user" | "assistant";
    content: string;
    toolName?: string | null;
    occurredAt?: string | null;
  }>;
};

function entryFp(seq: number, kind: string, role: string, content: string): string {
  return createHash("sha256").update(`${seq}:${kind}:${role}:${content}`, "utf8").digest("hex").slice(0, 24);
}

export type SessionEntryInput = {
  seq: number;
  fingerprint?: string;
  kind?: "message" | "tool_group" | "tool";
  role?: "user" | "assistant";
  content: string;
  toolName?: string | null;
  occurredAt?: string | null;
};

/**
 * R2-Major 3：统一会话轮次合并写入（支持完整快照与 limited: true 尾部截断切片的指纹重叠对齐）：
 * - 若为完整快照（!isPartialTail 且首条 seq === 0）：从 seq 0 幂等覆写并清理 >= M 的陈旧尾部；
 * - 若为显式非零起始偏移切片（!isPartialTail 且首条 seq > 0）：按指定 seq 增量 upsert，保留更早轮次；
 * - 若为尾部截断切片（isPartialTail === true）：通过 (kind, role, content) 与库中已有历史尾部寻找最长重叠锚点
 *   anchorSeq（允许末尾 0~2 条刚完成流式更新的原位变更；若完全无重叠则先补一条 gap 缺口标记再追加），绝不覆写早期历史。
 */
export async function mergeSessionEntries(
  client: DbClient,
  sessionId: string,
  rawEntries: readonly SessionEntryInput[],
  opts: { isPartialTail?: boolean; fallbackDate?: Date } = {},
): Promise<{ entriesUpserted: number; totalMessages: number }> {
  const sliced = rawEntries.slice(0, 500);
  const normalized = sliced.map((e) => {
    const kind = e.kind === "tool_group" || e.kind === "tool" ? e.kind : "message";
    const role = e.role === "user" ? "user" : "assistant";
    const content = sanitizeOrcaText(e.content ?? "").slice(0, 100_000);
    const toolName = kind === "tool" && e.toolName ? sanitizeOrcaText(e.toolName).slice(0, 120) : null;
    const parsedDate = e.occurredAt ? new Date(e.occurredAt) : null;
    const occurredAt = parsedDate && !Number.isNaN(parsedDate.getTime()) ? parsedDate : (opts.fallbackDate ?? null);
    return {
      rawSeq: e.seq,
      kind,
      role,
      content,
      toolName,
      contentHash: contentFingerprint(kind, role, content),
      occurredAt,
    };
  });

  if (normalized.length === 0) {
    const totalMessages = await client.orcaSessionEntry.count({ where: { sessionId, kind: "message" } });
    return { entriesUpserted: 0, totalMessages };
  }

  type ExistingEntry = {
    seq: number;
    kind: string;
    role: string;
    content: string;
    contentHash: string | null;
    toolName: string | null;
  };
  let existing: ExistingEntry[] = [];
  let insertGap = false;
  let gapSeq: number | null = null;
  let deleteAfterSeq: number | null = null;
  const writes: { item: (typeof normalized)[number]; seq: number }[] = [];

  const toolGroupCount = (content: string): number => {
    try {
      const parsed = JSON.parse(content) as { count?: unknown };
      return typeof parsed.count === "number" && Number.isFinite(parsed.count) ? parsed.count : 0;
    } catch {
      return 0;
    }
  };

  if (opts.isPartialTail) {
    existing = await client.orcaSessionEntry.findMany({
      where: { sessionId },
      orderBy: { seq: "asc" },
      select: { seq: true, kind: true, role: true, content: true, contentHash: true, toolName: true },
    });
    const storedShape = existing.map((row) => ({ kind: row.kind, hash: row.contentHash ?? contentFingerprint(row.kind, row.role, row.content) }));
    const incomingShape = normalized.map((row) => ({ kind: row.kind, hash: row.contentHash }));
    const aligned = alignTailWindowByMessages(storedShape, incomingShape);

    if (aligned.mode === "contained") {
      // 过期窗口：库存已覆盖该 message 序列，零写入。
    } else if (aligned.mode === "append" || existing.length === 0) {
      for (let i = 0; i < normalized.length; i++) writes.push({ item: normalized[i], seq: i });
      deleteAfterSeq = normalized.length - 1;
    } else if (aligned.mode === "tools_only") {
      const lastStored = existing[existing.length - 1];
      const lastIncoming = normalized[normalized.length - 1];
      if (lastStored.kind === "tool_group" && lastIncoming.kind === "tool_group") {
        if (toolGroupCount(lastIncoming.content) >= toolGroupCount(lastStored.content)) {
          writes.push({ item: lastIncoming, seq: lastStored.seq });
        }
      } else {
        for (let i = 0; i < normalized.length; i++) writes.push({ item: normalized[i], seq: lastStored.seq + 1 + i });
      }
    } else if (aligned.mode === "gap") {
      const maxSeq = existing[existing.length - 1].seq;
      insertGap = existing[existing.length - 1].kind !== "gap";
      gapSeq = maxSeq + 1;
      const anchorSeq = maxSeq + (insertGap ? 2 : 1);
      for (let i = 0; i < normalized.length; i++) writes.push({ item: normalized[i], seq: anchorSeq + i });
      deleteAfterSeq = anchorSeq + normalized.length - 1;
    } else if (aligned.storedAnchorIdx !== null && aligned.incomingAnchorIdx !== null) {
      const anchorSeq = existing[aligned.storedAnchorIdx].seq;
      const incomingAnchorIdx = aligned.incomingAnchorIdx;
      for (let i = incomingAnchorIdx; i < normalized.length; i++) {
        writes.push({ item: normalized[i], seq: anchorSeq + i - incomingAnchorIdx });
      }
      deleteAfterSeq = anchorSeq + normalized.length - 1 - incomingAnchorIdx;

      // 窗口头切在同一个 tool_group 中间：第一条锚定 message 之前的 boundary group 不整体写入，
      // 仅当它证明库存前一行的聚合计数偏小时，原位保留较大计数。
      const boundary = incomingAnchorIdx > 0 ? normalized[incomingAnchorIdx - 1] : null;
      const before = existing.find((row) => row.seq === anchorSeq - 1);
      if (boundary?.kind === "tool_group" && before?.kind === "tool_group" && toolGroupCount(before.content) < toolGroupCount(boundary.content)) {
        writes.unshift({ item: boundary, seq: before.seq });
      }
    }
  } else if (normalized[0].rawSeq === 0) {
    for (let i = 0; i < normalized.length; i++) writes.push({ item: normalized[i], seq: i });
    deleteAfterSeq = normalized.length - 1;
  } else {
    for (const item of normalized) writes.push({ item, seq: item.rawSeq });
  }

  if (!opts.isPartialTail && writes.length) {
    const rows = await client.orcaSessionEntry.findMany({
      where: { sessionId, seq: { in: writes.map((w) => w.seq) } },
      select: { seq: true, kind: true, role: true, content: true, contentHash: true, toolName: true },
    });
    existing = [...existing];
    const seen = new Set(existing.map((row) => row.seq));
    for (const row of rows) if (!seen.has(row.seq)) existing.push(row);
    existing.sort((a, b) => a.seq - b.seq);
  }
  const existingBySeq = new Map(existing.map((row) => [row.seq, row]));

  let entriesUpserted = 0;
  const writeRow = async (input: {
    seq: number;
    kind: string;
    role: string;
    content: string;
    contentHash: string;
    toolName: string | null;
    occurredAt: Date | null;
  }) => {
    const old = existingBySeq.get(input.seq);
    if (old && old.contentHash === input.contentHash && old.kind === input.kind && old.role === input.role && (old.toolName ?? null) === input.toolName) return;
    const fp = entryFp(input.seq, input.kind, input.role, input.content);
    await client.orcaSessionEntry.upsert({
      where: { sessionId_seq: { sessionId, seq: input.seq } },
      create: {
        sessionId,
        seq: input.seq,
        fingerprint: fp,
        kind: input.kind,
        role: input.role,
        content: input.content,
        contentHash: input.contentHash,
        toolName: input.toolName,
        occurredAt: input.occurredAt,
      },
      update: {
        fingerprint: fp,
        kind: input.kind,
        role: input.role,
        content: input.content,
        contentHash: input.contentHash,
        toolName: input.toolName,
        occurredAt: input.occurredAt,
      },
    });
    entriesUpserted++;
  };

  if (insertGap && gapSeq !== null) {
    const gapContent = "中间有未同步的历史";
    await writeRow({
      seq: gapSeq,
      kind: "gap",
      role: "assistant",
      content: gapContent,
      contentHash: contentFingerprint("gap", "assistant", gapContent),
      toolName: null,
      occurredAt: null,
    });
  }

  for (const write of writes) {
    await writeRow({ ...write.item, seq: write.seq });
  }

  if (deleteAfterSeq !== null) {
    await client.orcaSessionEntry.deleteMany({
      where: { sessionId, seq: { gt: deleteAfterSeq } },
    });
  }

  const totalMessages = await client.orcaSessionEntry.count({
    where: { sessionId, kind: "message" },
  });
  await client.orcaSession.update({
    where: { id: sessionId },
    data: { messageCount: totalMessages },
  });

  return { entriesUpserted, totalMessages };
}

/**
 * 增量写入或更新 OrcaSession 与脱敏对话轮次（供 progress / complete 实时回写规划会话、Worker 会话、续聊回复），
 * 强制全字段 redactSecrets 脱敏与 worktreeName 路径剥离。
 */
export async function upsertIncrementalSession(
  client: DbClient,
  host: { id: string; hostKey: string },
  input: IncrementalSessionPayload,
  now = new Date(),
  // 服务端权威归属（绝不来自桥端载荷）：指令目标实例
  attribution: { instanceId?: string | null } = {},
): Promise<{ id: string; orcaSessionId: string }> {
  const sessionKey = `${host.hostKey}:${input.orcaSessionId}`;
  let botId = input.botId ?? null;
  if (!botId && input.orcaBotId) {
    const bot = await client.orcaBot.findFirst({
      where: { hostId: host.id, orcaBotId: input.orcaBotId },
      select: { id: true },
    });
    botId = bot?.id ?? null;
  }

  const cleanTitle = sanitizeOrcaText(input.title?.trim() || "Orca 会话").slice(0, 300);
  const cleanWorktree = input.worktreeName ? sanitizeDisplayName(input.worktreeName, "workspace") : null;
  const rawBranch = input.branch ? input.branch.trim().replace(/^refs\/heads\//, "") : null;
  const cleanBranch = rawBranch && isSafeGitBranchName(rawBranch) && !looksLikeHostPath(rawBranch) ? sanitizeOrcaText(rawBranch).slice(0, 200) : null;
  const cleanAsked = sanitizeOrcaOptional(input.lastAsked)?.slice(0, 2000) ?? null;
  const cleanSaid = sanitizeOrcaOptional(input.lastSaid)?.slice(0, 2000) ?? null;

  const existing = await client.orcaSession.findUnique({ where: { sessionKey }, select: { id: true, sharedProjectId: true, instanceId: true, sessionKind: true, isHomeChat: true, botId: true, messageCount: true, state: true } });
  // 指令回执（含迟到的成功回执）绝不把已关闭（closed / archived）会话改回 waiting 等开放态：关闭态只由 Orca 同步权威改写
  const keepClosed = !!existing && isHardClosedChatState(existing.state) && !isHardClosedChatState(input.state);
  // 已是 Bot 对话 / 主页会话的行，绝不被增量回写里的 workspace_agent / worker_dispatch 视角降级
  const keepKind = !!existing && (existing.sessionKind === "bot_chat" || existing.isHomeChat) && input.sessionKind !== "bot_chat";

  const row = await client.orcaSession.upsert({
    where: { sessionKey },
    create: {
      sessionKey,
      orcaSessionId: input.orcaSessionId,
      sessionKind: input.sessionKind ?? "bot_chat",
      hostId: host.id,
      botId,
      repoId: input.repoId ?? null,
      worktreeName: cleanWorktree,
      branch: cleanBranch,
      agent: input.agent ? sanitizeOrcaText(input.agent).slice(0, 60) : null,
      title: cleanTitle,
      state: input.state ?? "waiting",
      isHomeChat: false,
      messageCount: input.entries ? input.entries.filter((e) => (e.kind ?? "message") === "message").length : 0,
      lastAsked: cleanAsked,
      lastSaid: cleanSaid,
      lastActivityAt: now,
      // 仅对任务/项目显式产生的研发会话自动共享到所属项目；已存在的私人会话绝不自动覆盖 sharedProjectId
      sharedProjectId: input.sharedProjectId ?? null,
      sharedAt: input.sharedProjectId ? now : null,
      instanceId: attribution.instanceId ?? null,
    },
    update: {
      ...(input.sessionKind && !keepKind ? { sessionKind: input.sessionKind } : {}),
      ...(attribution.instanceId && !existing?.instanceId ? { instanceId: attribution.instanceId } : {}),
      ...(botId ? { botId } : {}),
      ...(input.repoId ? { repoId: input.repoId } : {}),
      ...(cleanWorktree ? { worktreeName: cleanWorktree } : {}),
      ...(cleanBranch ? { branch: cleanBranch } : {}),
      ...(input.agent ? { agent: sanitizeOrcaText(input.agent).slice(0, 60) } : {}),
      ...(input.title ? { title: cleanTitle } : {}),
      ...(input.state && !keepClosed ? { state: input.state } : {}),
      ...(cleanAsked !== null ? { lastAsked: cleanAsked } : {}),
      ...(cleanSaid !== null ? { lastSaid: cleanSaid } : {}),
      lastActivityAt: now,
      ...(!existing?.sharedProjectId && input.sharedProjectId ? { sharedProjectId: input.sharedProjectId, sharedAt: now } : {}),
    },
  });

  if (input.entries && input.entries.length > 0) {
    await mergeSessionEntries(client, row.id, input.entries, {
      isPartialTail: input.isPartialTail === true,
    });
  }

  return { id: row.id, orcaSessionId: row.orcaSessionId };
}

/**
 * 指令产生的研发会话应落在哪台主机：严格按指令目标实例（cmd.targetInstanceId，缺省回退 run.targetInstanceId）解析
 * 其 legacy host（hostKey）与 instanceId；只有纯 v2 无实例数据时才回退 cmd.host。
 * repoId 同样取执行 Setup 在该实例上的 legacy 仓，避免把会话挂到另一台机器的仓库行上。
 */
export async function resolveCommandSessionHome(
  client: DbClient,
  cmd: { targetInstanceId?: string | null; host: { id: string; hostKey: string } | null },
  run?: { targetInstanceId?: string | null; targetHostSetupId?: string | null; targetRepoId?: string | null } | null,
): Promise<{ host: { id: string; hostKey: string } | null; instanceId: string | null; repoId: string | null }> {
  const instanceId = cmd.targetInstanceId ?? run?.targetInstanceId ?? null;
  let host = cmd.host;
  let repoId = run?.targetRepoId ?? null;
  if (instanceId) {
    const instance = await client.orcaInstance.findUnique({ where: { id: instanceId }, select: { legacyHostId: true } });
    if (instance?.legacyHostId && instance.legacyHostId !== cmd.host?.id) {
      const row = await client.orcaHost.findUnique({ where: { id: instance.legacyHostId }, select: { id: true, hostKey: true } });
      if (row) host = row;
    }
    if (run?.targetHostSetupId) {
      // 会话产生时检出还在：之后被移除也仍归到当时执行的仓库
      const setup = await client.orcaHostSetup.findUnique({ where: includingRemovedOrcaRows({ id: run.targetHostSetupId }), select: { instanceId: true, legacyRepoId: true } });
      if (setup && setup.instanceId === instanceId) repoId = setup.legacyRepoId ?? null;
    }
    if (repoId && host) {
      const repo = await client.orcaRepo.findUnique({ where: { id: repoId }, select: { hostId: true } });
      if (repo && repo.hostId !== host.id) repoId = null;
    }
  }
  return { host, instanceId, repoId };
}

/** 递归净化任意 JSON 结果中的敏感凭据与宿主机路径 */
export function redactJsonValue(val: unknown): unknown {
  return sanitizeOrcaJsonValue(val);
}
