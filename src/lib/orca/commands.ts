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
import { isSafeGitBranchName, sanitizeOrcaJsonValue, sanitizeOrcaOptional, sanitizeOrcaText } from "./redact";
import { looksLikeHostPath, sanitizeDisplayName, type OrcaCommandType } from "./types";
import { alignTailWindow, contentFingerprint } from "./v3/session-align";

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

  let anchorSeq: number | null = null;
  let deleteAfterSeq: number | null = null;
  let writeFrom = 0;
  let insertGap = false;
  let gapSeq: number | null = null;
  let skipWrites = false;

  if (opts.isPartialTail) {
    const existing = await client.orcaSessionEntry.findMany({
      where: { sessionId },
      orderBy: { seq: "asc" },
      select: { seq: true, kind: true, role: true, content: true, contentHash: true },
    });
    const storedHashes = existing.map((row) => row.contentHash ?? contentFingerprint(row.kind, row.role, row.content));
    const incomingHashes = normalized.map((row) => row.contentHash);
    const aligned = alignTailWindow(storedHashes, incomingHashes);

    if (aligned.mode === "contained") {
      skipWrites = true;
    } else if (existing.length === 0) {
      anchorSeq = 0;
      deleteAfterSeq = normalized.length - 1;
    } else if (aligned.mode === "gap") {
      const maxSeq = existing[existing.length - 1].seq;
      insertGap = aligned.insertGap && existing[existing.length - 1].kind !== "gap";
      gapSeq = maxSeq + 1;
      anchorSeq = maxSeq + (insertGap ? 2 : 1);
      deleteAfterSeq = anchorSeq + normalized.length - 1;
    } else {
      writeFrom = aligned.appendFrom;
      if (writeFrom >= normalized.length) {
        skipWrites = true;
      } else if (aligned.replaceStoredFrom !== null) {
        const replaceSeq = existing[aligned.replaceStoredFrom].seq;
        anchorSeq = replaceSeq - aligned.appendFrom;
      } else if (aligned.overlap > 0) {
        anchorSeq = existing[existing.length - aligned.overlap].seq;
      } else {
        anchorSeq = existing[existing.length - 1].seq + 1;
      }
      if (!skipWrites && anchorSeq !== null) deleteAfterSeq = anchorSeq + normalized.length - 1;
    }
  } else if (normalized[0].rawSeq === 0) {
    anchorSeq = 0;
    deleteAfterSeq = normalized.length - 1;
  }

  let entriesUpserted = 0;
  if (!skipWrites) {
    if (insertGap && gapSeq !== null) {
      const gapContent = "中间有未同步的历史";
      const gapHash = contentFingerprint("gap", "assistant", gapContent);
      await client.orcaSessionEntry.upsert({
        where: { sessionId_seq: { sessionId, seq: gapSeq } },
        create: {
          sessionId,
          seq: gapSeq,
          fingerprint: entryFp(gapSeq, "gap", "assistant", gapContent),
          kind: "gap",
          role: "assistant",
          content: gapContent,
          contentHash: gapHash,
        },
        update: {
          fingerprint: entryFp(gapSeq, "gap", "assistant", gapContent),
          kind: "gap",
          role: "assistant",
          content: gapContent,
          contentHash: gapHash,
          toolName: null,
        },
      });
      entriesUpserted++;
    }

    for (let i = writeFrom; i < normalized.length; i++) {
      const item = normalized[i];
      const seq = anchorSeq !== null ? anchorSeq + i : item.rawSeq;
      const fp = entryFp(seq, item.kind, item.role, item.content);
      await client.orcaSessionEntry.upsert({
        where: { sessionId_seq: { sessionId, seq } },
        create: {
          sessionId,
          seq,
          fingerprint: fp,
          kind: item.kind,
          role: item.role,
          content: item.content,
          contentHash: item.contentHash,
          toolName: item.toolName,
          occurredAt: item.occurredAt,
        },
        update: {
          fingerprint: fp,
          kind: item.kind,
          role: item.role,
          content: item.content,
          contentHash: item.contentHash,
          toolName: item.toolName,
          occurredAt: item.occurredAt,
        },
      });
      entriesUpserted++;
    }

    if (deleteAfterSeq !== null) {
      await client.orcaSessionEntry.deleteMany({
        where: { sessionId, seq: { gt: deleteAfterSeq } },
      });
    }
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

  const existing = await client.orcaSession.findUnique({ where: { sessionKey }, select: { id: true, sharedProjectId: true } });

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
    },
    update: {
      ...(input.sessionKind ? { sessionKind: input.sessionKind } : {}),
      ...(botId ? { botId } : {}),
      ...(input.repoId ? { repoId: input.repoId } : {}),
      ...(cleanWorktree ? { worktreeName: cleanWorktree } : {}),
      ...(cleanBranch ? { branch: cleanBranch } : {}),
      ...(input.agent ? { agent: sanitizeOrcaText(input.agent).slice(0, 60) } : {}),
      ...(input.title ? { title: cleanTitle } : {}),
      ...(input.state ? { state: input.state } : {}),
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

/** 递归净化任意 JSON 结果中的敏感凭据与宿主机路径 */
export function redactJsonValue(val: unknown): unknown {
  return sanitizeOrcaJsonValue(val);
}
