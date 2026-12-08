/**
 * Orca 持久化可靠指令派发队列（Outbox 模式）与加密唤醒 Webhook 投递（不依赖 next/*）。
 *
 * 核心保障：
 * 1. 幂等键（idempotencyKey）防重复入队；
 * 2. 并发安全原子认领（conditional updateMany）+ 租约过期自动回收（防 Bridge 掉线卡死）；
 * 3. 可选加密唤醒 Webhook（AES-256-GCM 存储、发送前 assertResolvedPublic 防 SSRF、异步轻量 POST、失败绝不阻塞入队）；
 * 4. 增量会话轮次上行入库前二次纵深防御 redactSecrets 脱敏。
 */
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
import { redactOptional, redactSecrets } from "./redact";
import { looksLikeHostPath, sanitizeDisplayName, type OrcaCommandType } from "./types";

export const DEFAULT_COMMAND_LEASE_MS = 5 * 60_000;
export const MAX_COMMAND_LEASE_MS = 30 * 60_000;
const WAKE_WEBHOOK_TIMEOUT_MS = 3_000;

export type EnqueueCommandInput = {
  nodeId: string;
  hostId?: string | null;
  projectId?: string | null;
  taskId?: string | null;
  sessionId?: string | null;
  commandType: OrcaCommandType;
  payload: Record<string, unknown>;
  idempotencyKey?: string | null;
  requestedById?: string | null;
  wakeFetch?: typeof fetch;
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

/**
 * 入队一条持久化 Outbox 指令（幂等键冲突时返回已存在的同键记录），
 * 若配置了加密入站唤醒 Webhook 则在后台异步触发轻量唤醒（不阻塞入队）。
 */
export async function enqueueOrcaCommand(client: DbClient, input: EnqueueCommandInput) {
  await assertOrcaPluginEnabled(client);
  const node = await client.orcaBridgeNode.findUnique({
    where: { id: input.nodeId },
    select: { id: true, enabled: true },
  });
  if (!node || !node.enabled) {
    throw new OrcaPluginError(409, "bridge_node_unavailable", "目标 Orca 同步节点已停用或不存在，请检查节点连接状态");
  }

  const idem = input.idempotencyKey?.trim() || null;
  if (idem) {
    const existing = await client.orcaCommand.findUnique({ where: { idempotencyKey: idem } });
    if (existing) return existing;
  }

  let cmd;
  try {
    cmd = await client.orcaCommand.create({
      data: {
        nodeId: input.nodeId,
        hostId: input.hostId ?? null,
        projectId: input.projectId ?? null,
        taskId: input.taskId ?? null,
        sessionId: input.sessionId ?? null,
        commandType: input.commandType,
        payloadJson: JSON.stringify(input.payload ?? {}),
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
  const wakeEncrypted = await resolveWakeWebhookEncrypted(client, { nodeId: input.nodeId, projectId: input.projectId });
  if (wakeEncrypted) {
    void triggerWakeWebhook(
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
  }

  return cmd;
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

  const candidates = await client.orcaCommand.findMany({
    where: {
      nodeId: node.id,
      AND: [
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
    const res = await client.orcaCommand.updateMany({
      where: {
        id: cand.id,
        nodeId: node.id,
        OR: [
          { status: "QUEUED" },
          { status: { in: ["CLAIMED", "RUNNING"] }, claimLeaseUntil: { lte: now } },
        ],
      },
      data: {
        status: "CLAIMED",
        attemptCount: { increment: 1 },
        claimLeaseUntil: leaseUntil,
      },
    });
    if (res.count !== 1) continue;

    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(cand.payloadJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) payload = parsed as Record<string, unknown>;
    } catch {
      payload = {};
    }

    claimed.push({
      id: cand.id,
      nodeId: cand.nodeId,
      hostId: cand.hostId,
      orcaHostId: cand.host?.orcaHostId ?? null,
      hostName: cand.host?.name ?? null,
      hostKind: cand.host?.kind ?? null,
      projectId: cand.projectId,
      taskId: cand.taskId,
      sessionId: cand.sessionId,
      commandType: cand.commandType as OrcaCommandType,
      payload,
      attemptCount: cand.attemptCount + 1,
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
  if (!cmd || cmd.nodeId !== node.id) {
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
  await client.orcaCommand.updateMany({
    where: { id: commandId, nodeId: node.id, status: { in: ["CLAIMED", "RUNNING"] } },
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
  state?: "working" | "waiting" | "blocked" | "done" | "closed";
  lastAsked?: string | null;
  lastSaid?: string | null;
  sharedProjectId?: string | null;
  entries?: Array<{
    seq: number;
    kind?: "message" | "tool_group";
    role?: "user" | "assistant";
    content: string;
    occurredAt?: string | null;
  }>;
};

function entryFp(seq: number, kind: string, role: string, content: string): string {
  return createHash("sha256").update(`${seq}:${kind}:${role}:${content}`, "utf8").digest("hex").slice(0, 24);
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

  const cleanTitle = redactSecrets((input.title?.trim() || "Orca 会话")).slice(0, 300);
  const cleanWorktree = input.worktreeName ? sanitizeDisplayName(input.worktreeName, "workspace") : null;
  const rawBranch = input.branch ? input.branch.replace(/^refs\/heads\//, "") : null;
  const cleanBranch = rawBranch && !looksLikeHostPath(rawBranch) ? redactSecrets(rawBranch).slice(0, 200) : null;
  const cleanAsked = redactOptional(input.lastAsked)?.slice(0, 2000) ?? null;
  const cleanSaid = redactOptional(input.lastSaid)?.slice(0, 2000) ?? null;

  const existing = await client.orcaSession.findUnique({ where: { sessionKey }, select: { id: true, sharedProjectId: true } });

  const messageCount = input.entries ? input.entries.filter((e) => (e.kind ?? "message") === "message").length : undefined;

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
      agent: input.agent ? redactSecrets(input.agent).slice(0, 60) : null,
      title: cleanTitle,
      state: input.state ?? "waiting",
      isHomeChat: false,
      messageCount: messageCount ?? 0,
      lastAsked: cleanAsked,
      lastSaid: cleanSaid,
      lastActivityAt: now,
      // 仅对任务/项目显式产生的研发会话自动共享到所属项目；已存在的私人会话绝不自动覆盖 sharedProjectId
      sharedProjectId: input.sharedProjectId ?? null,
      sharedAt: input.sharedProjectId ? now : null,
    },
    update: {
      ...(input.sessionKind ? { sessionKind: input.sessionKind } : {}),
      ...(botId ? { botId } : {}),
      ...(input.repoId ? { repoId: input.repoId } : {}),
      ...(cleanWorktree ? { worktreeName: cleanWorktree } : {}),
      ...(cleanBranch ? { branch: cleanBranch } : {}),
      ...(input.agent ? { agent: redactSecrets(input.agent).slice(0, 60) } : {}),
      ...(input.title ? { title: cleanTitle } : {}),
      ...(input.state ? { state: input.state } : {}),
      ...(messageCount !== undefined ? { messageCount } : {}),
      ...(cleanAsked !== null ? { lastAsked: cleanAsked } : {}),
      ...(cleanSaid !== null ? { lastSaid: cleanSaid } : {}),
      lastActivityAt: now,
      ...(!existing?.sharedProjectId && input.sharedProjectId ? { sharedProjectId: input.sharedProjectId, sharedAt: now } : {}),
    },
  });

  if (input.entries && input.entries.length > 0) {
    const keptSeqs: number[] = [];
    for (const e of input.entries.slice(0, 500)) {
      const kind = e.kind === "tool_group" ? "tool_group" : "message";
      const role = e.role === "user" ? "user" : "assistant";
      const cleanContent = redactSecrets(e.content ?? "").slice(0, 100_000);
      const fp = entryFp(e.seq, kind, role, cleanContent);
      const occurredAt = e.occurredAt ? new Date(e.occurredAt) : null;
      const safeDate = occurredAt && !Number.isNaN(occurredAt.getTime()) ? occurredAt : null;
      await client.orcaSessionEntry.upsert({
        where: { sessionId_seq: { sessionId: row.id, seq: e.seq } },
        create: {
          sessionId: row.id,
          seq: e.seq,
          fingerprint: fp,
          kind,
          role,
          content: cleanContent,
          occurredAt: safeDate,
        },
        update: {
          fingerprint: fp,
          kind,
          role,
          content: cleanContent,
          occurredAt: safeDate,
        },
      });
      keptSeqs.push(e.seq);
    }
    if (keptSeqs.length > 0) {
      await client.orcaSessionEntry.deleteMany({
        where: { sessionId: row.id, seq: { notIn: keptSeqs } },
      });
    }
  }

  return { id: row.id, orcaSessionId: row.orcaSessionId };
}

/** 递归净化任意 JSON 结果中的敏感凭据与误带宿主机路径的字段 */
export function redactJsonValue(val: unknown): unknown {
  if (typeof val === "string") return redactSecrets(val);
  if (Array.isArray(val)) return val.map(redactJsonValue);
  if (val && typeof val === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
      out[k] = redactJsonValue(v);
    }
    return out;
  }
  return val;
}
