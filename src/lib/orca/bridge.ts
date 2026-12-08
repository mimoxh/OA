/**
 * Orca Bridge 节点配对、凭据生命周期与增量幂等同步核心逻辑（不依赖 next/*，供 API / Actions / 测试共用）。
 */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { hitRateLimit } from "@/lib/ai/rate-limit";
import { saveSnapshot, snapshotSchema } from "@/lib/im/orca-catalog-sync";
import { hashInboundToken, parseBearer, verifyInboundToken } from "@/lib/im/webhook-crypto";
import { publicBaseUrl } from "@/lib/im/webhook-outbound";
import { audit } from "@/lib/services/notify";
import { assertOrcaAdmin, assertOrcaPluginEnabled, OrcaPluginError, type OrcaActor } from "./guard";
import { redactOptional, redactSecrets } from "./redact";
import { parseGitRemote, safeExternalWebUrl, sanitizeRepoWebUrl } from "./remotes";
import { inferDefaultBotRoleTag, looksLikeHostPath, sanitizeDisplayName } from "./types";
import { encryptWakeWebhookUrl, maskEncryptedWakeWebhook } from "./commands";

function hashWorktreeIdServer(raw: string): string {
  const s = raw.trim();
  if (!s) return "";
  const sha12 = (v: string) => createHash("sha256").update(v, "utf8").digest("hex").slice(0, 12);
  const sep = s.indexOf("::");
  if (sep >= 0) {
    const prefix = s.slice(0, sep).trim();
    const suffix = s.slice(sep + 2).trim();
    const safePrefix = !prefix || looksLikeHostPath(prefix) || /[\\/:]/.test(prefix) ? `repo_${sha12(prefix || s)}` : prefix;
    if (!suffix) return safePrefix;
    if (/^wt_[a-f0-9]{12}$/i.test(suffix)) return `${safePrefix}::${suffix}`;
    if (looksLikeHostPath(suffix) || /[\\/:]/.test(suffix)) {
      return `${safePrefix}::wt_${sha12(suffix)}`;
    }
    return `${safePrefix}::${redactSecrets(suffix)}`;
  }
  if (looksLikeHostPath(s) || /[\\/:]/.test(s)) {
    return `wt_${sha12(s)}`;
  }
  return redactSecrets(s);
}

export const BRIDGE_PAIR_CODE_PREFIX = "oapair_";
export const BRIDGE_NODE_TOKEN_PREFIX = "oa_orca_";
export const BRIDGE_PAIR_TTL_MS = 15 * 60_000;
export const MAX_BRIDGE_SYNC_BYTES = 8 * 1024 * 1024;
const PAIR_RATE_LIMIT_PER_MIN = 15;

export function generatePairCode(): { code: string; hash: string; prefix: string } {
  const code = BRIDGE_PAIR_CODE_PREFIX + randomBytes(24).toString("base64url");
  return { code, hash: hashInboundToken(code), prefix: code.slice(0, BRIDGE_PAIR_CODE_PREFIX.length + 6) };
}

export function generateNodeToken(): { token: string; hash: string; prefix: string } {
  const token = BRIDGE_NODE_TOKEN_PREFIX + randomBytes(32).toString("base64url");
  return { token, hash: hashInboundToken(token), prefix: token.slice(0, BRIDGE_NODE_TOKEN_PREFIX.length + 6) };
}

function shSingleQuote(v: string): string {
  return `'${v.replace(/'/g, `'"'"'`)}'`;
}

function isLocalOrLanHostname(hostWithPort: string): boolean {
  const h = hostWithPort.replace(/:\d+$/, "").replace(/^\[|\]$/g, "").toLowerCase();
  return (
    h === "localhost" ||
    h === "::1" ||
    h.endsWith(".local") ||
    h.endsWith(".lan") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

/**
 * 从请求头推导 OA 外部访问 Origin（优先 OA_PUBLIC_BASE_URL > x-forwarded-proto > origin/referer 协议 > RFC1918/localhost/.local 回退 http）。
 */
export function resolveOriginFromHeaders(
  getHeader: (name: string) => string | null,
  envBaseUrl: string | undefined = process.env.OA_PUBLIC_BASE_URL,
): string | null {
  if (envBaseUrl?.trim()) return envBaseUrl.trim().replace(/\/+$/, "");
  const rawHost = getHeader("x-forwarded-host") ?? getHeader("host");
  if (!rawHost) return null;
  const host = rawHost.split(",")[0].trim();
  if (!host) return null;

  const fwdProto = getHeader("x-forwarded-proto")?.split(",")[0].trim().toLowerCase();
  let proto: "http" | "https" | null = fwdProto === "http" || fwdProto === "https" ? fwdProto : null;

  if (!proto) {
    for (const hdr of [getHeader("origin"), getHeader("referer")]) {
      if (!hdr) continue;
      try {
        const u = new URL(hdr.trim());
        if (u.protocol === "http:" || u.protocol === "https:") {
          proto = u.protocol === "http:" ? "http" : "https";
          break;
        }
      } catch {
        // ignore invalid origin/referer
      }
    }
  }

  if (!proto) {
    proto = isLocalOrLanHostname(host) ? "http" : "https";
  }

  return `${proto}://${host}`;
}

function psSingleQuote(v: string): string {
  return `'${v.replace(/'/g, "''")}'`;
}

export type PairCommandBundle = {
  unix: string;
  windows: string;
  watchUnix: string;
  watchWindows: string;
  scriptUrl: string;
};

export function buildBridgeCommands(baseUrl: string, code: string, nodeName?: string | null): PairCommandBundle {
  const base = baseUrl.replace(/\/+$/, "");
  const scriptUrl = `${base}/api/orca/bridge/script`;
  const cleanName = nodeName?.trim() || "";
  const unixNameArg = cleanName ? ` --name ${shSingleQuote(cleanName)}` : "";
  const winNameArg = cleanName ? ` --name ${psSingleQuote(cleanName)}` : "";
  return {
    scriptUrl,
    unix: `mkdir -p "$HOME/.orca" && curl -fsSL ${shSingleQuote(scriptUrl)} -o "$HOME/.orca/oa-orca-bridge.mjs" && node "$HOME/.orca/oa-orca-bridge.mjs" --pair --url ${shSingleQuote(base)} --code ${shSingleQuote(code)}${unixNameArg}`,
    windows: `New-Item -ItemType Directory -Force "$HOME\\.orca" | Out-Null; Invoke-WebRequest -UseBasicParsing ${psSingleQuote(scriptUrl)} -OutFile "$HOME\\.orca\\oa-orca-bridge.mjs"; node "$HOME\\.orca\\oa-orca-bridge.mjs" --pair --url ${psSingleQuote(base)} --code ${psSingleQuote(code)}${winNameArg}`,
    watchUnix: `node "$HOME/.orca/oa-orca-bridge.mjs" --watch --interval 60`,
    watchWindows: `node "$HOME\\.orca\\oa-orca-bridge.mjs" --watch --interval 60`,
  };
}

export type IssuedBridgePairToken = {
  tokenId: string;
  code: string;
  prefix: string;
  nodeName: string | null;
  expiresAt: string;
  serverNow: string;
  baseUrl: string;
  commands: PairCommandBundle;
};

/** 签发 15 分钟有效的一次性 Bridge 配对码（仅 orca:admin） */
export async function issueBridgePairToken(
  client: DbClient,
  actor: OrcaActor,
  input: { nodeName?: string | null; baseUrl?: string | null } = {},
  now = new Date(),
): Promise<IssuedBridgePairToken> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, actor, "issue_pair_code");
  const nodeName = input.nodeName?.trim().slice(0, 60) || null;
  const { code, hash, prefix } = generatePairCode();
  const expiresAt = new Date(now.getTime() + BRIDGE_PAIR_TTL_MS);

  const row = await client.orcaBridgePairToken.create({
    data: {
      tokenHash: hash,
      tokenPrefix: prefix,
      nodeName,
      createdById: actor.id,
      expiresAt,
    },
  });

  await audit(client, {
    entityType: "orca_bridge",
    entityId: row.id,
    action: "issue_pair_code",
    detail: `签发配对码 ${prefix}…${nodeName ? `（节点：${nodeName}）` : ""}`,
    userId: actor.id,
  });

  const base = (input.baseUrl?.trim() || publicBaseUrl()).replace(/\/+$/, "");
  return {
    tokenId: row.id,
    code,
    prefix,
    nodeName,
    expiresAt: expiresAt.toISOString(),
    serverNow: now.toISOString(),
    baseUrl: base,
    commands: buildBridgeCommands(base, code, nodeName),
  };
}

const pairExchangeSchema = z.object({
  code: z.string().trim().min(10, "配对码格式不正确").max(200),
  nodeName: z.string().trim().min(1).max(80).optional(),
  platform: z.string().trim().max(40).optional(),
  bridgeVersion: z.string().trim().max(40).optional(),
});

export type ExchangePairResult = {
  nodeId: string;
  nodeName: string;
  token: string;
  tokenPrefix: string;
  pairedAt: string;
};

/**
 * 原子单次消费配对码，创建 OrcaBridgeNode 并签发长效同步 Token（明文仅此次返回）。
 * 含限流防暴力猜测与事务内条件更新防并发重放。
 */
export async function exchangeBridgePairCode(
  client: DbClient,
  rawInput: unknown,
  opts: { rateKey?: string; now?: Date } = {},
): Promise<ExchangePairResult> {
  await assertOrcaPluginEnabled(client);
  const now = opts.now ?? new Date();
  const rateKey = `orca-bridge-pair:${opts.rateKey ?? "global"}`;
  if (hitRateLimit(rateKey, PAIR_RATE_LIMIT_PER_MIN, 60_000, now.getTime())) {
    throw new OrcaPluginError(429, "rate_limited", "配对请求过于频繁，请 1 分钟后再试");
  }

  const parsed = pairExchangeSchema.safeParse(rawInput);
  if (!parsed.success) {
    throw new OrcaPluginError(400, "invalid_payload", parsed.error.issues[0]?.message ?? "配对参数不正确");
  }
  const { code, nodeName, platform, bridgeVersion } = parsed.data;
  const codeHash = hashInboundToken(code);

  const pairRow = await client.orcaBridgePairToken.findUnique({ where: { tokenHash: codeHash } });
  if (!pairRow || !verifyInboundToken(code, pairRow.tokenHash)) {
    throw new OrcaPluginError(401, "invalid_pair_code", "配对码无效或已过期，请在 OA「Orca 研发」重新生成");
  }
  if (pairRow.revokedAt) {
    throw new OrcaPluginError(401, "pair_code_revoked", "配对码已作废，请重新生成");
  }
  if (pairRow.consumedAt) {
    throw new OrcaPluginError(401, "pair_code_consumed", "配对码已被使用，每个配对码只能使用一次");
  }
  if (pairRow.expiresAt.getTime() <= now.getTime()) {
    throw new OrcaPluginError(401, "pair_code_expired", "配对码已过期（超过 15 分钟），请重新生成");
  }

  const { token, hash: tokenHash, prefix: tokenPrefix } = generateNodeToken();
  const finalName = nodeName?.trim() || pairRow.nodeName || "Orca 开发节点";

  const created = await client.$transaction(async (tx) => {
    const claimed = await tx.orcaBridgePairToken.updateMany({
      where: {
        id: pairRow.id,
        consumedAt: null,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      data: { consumedAt: now },
    });
    if (claimed.count !== 1) {
      throw new OrcaPluginError(401, "pair_code_consumed", "配对码已被使用或已过期");
    }

    const node = await tx.orcaBridgeNode.create({
      data: {
        name: finalName,
        tokenHash,
        tokenPrefix,
        platform: platform || null,
        bridgeVersion: bridgeVersion || null,
        enabled: true,
        createdById: pairRow.createdById,
      },
    });

    await tx.orcaBridgePairToken.update({
      where: { id: pairRow.id },
      data: { consumedNodeId: node.id },
    });

    await audit(tx, {
      entityType: "orca_bridge",
      entityId: node.id,
      action: "pair",
      detail: `配对同步节点「${node.name}」（${tokenPrefix}…${platform ? `，${platform}` : ""}）`,
      userId: pairRow.createdById,
    });

    return node;
  });

  return {
    nodeId: created.id,
    nodeName: created.name,
    token,
    tokenPrefix: created.tokenPrefix,
    pairedAt: now.toISOString(),
  };
}

/** 轮换节点同步 Token（旧 Token 立即失效，明文仅返回一次） */
export async function rotateBridgeNodeToken(
  client: DbClient,
  actor: OrcaActor,
  nodeId: string,
): Promise<{ nodeId: string; nodeName: string; token: string; tokenPrefix: string }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, actor, `rotate_node:${nodeId}`);
  const node = await client.orcaBridgeNode.findUnique({ where: { id: nodeId } });
  if (!node) throw new OrcaPluginError(404, "not_found", "同步节点不存在");

  const { token, hash, prefix } = generateNodeToken();
  await client.orcaBridgeNode.update({
    where: { id: nodeId },
    data: { tokenHash: hash, tokenPrefix: prefix, enabled: true },
  });
  await audit(client, {
    entityType: "orca_bridge",
    entityId: nodeId,
    action: "rotate_token",
    detail: `轮换节点「${node.name}」同步密钥（新前缀 ${prefix}…）`,
    userId: actor.id,
  });
  return { nodeId: node.id, nodeName: node.name, token, tokenPrefix: prefix };
}

/** 启用 / 停用同步节点（保留已同步数据） */
export async function setBridgeNodeEnabled(client: DbClient, actor: OrcaActor, nodeId: string, enabled: boolean): Promise<void> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, actor, `toggle_node:${nodeId}`);
  const node = await client.orcaBridgeNode.findUnique({ where: { id: nodeId } });
  if (!node) throw new OrcaPluginError(404, "not_found", "同步节点不存在");
  await client.orcaBridgeNode.update({ where: { id: nodeId }, data: { enabled } });
  await audit(client, {
    entityType: "orca_bridge",
    entityId: nodeId,
    action: enabled ? "enable" : "disable",
    detail: `${enabled ? "启用" : "停用"}节点「${node.name}」`,
    userId: actor.id,
  });
}

/** 吊销节点凭证：立即失效 Token 并停用节点，保留已同步的仓库 / 项目绑定数据 */
export async function revokeBridgeNode(client: DbClient, actor: OrcaActor, nodeId: string): Promise<void> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, actor, `revoke_node:${nodeId}`);
  const node = await client.orcaBridgeNode.findUnique({ where: { id: nodeId } });
  if (!node) throw new OrcaPluginError(404, "not_found", "同步节点不存在");
  const revokedHash = `revoked_${nodeId}_${randomBytes(12).toString("hex")}`;
  await client.orcaBridgeNode.update({
    where: { id: nodeId },
    data: { enabled: false, tokenHash: revokedHash, tokenPrefix: "已吊销" },
  });
  await audit(client, {
    entityType: "orca_bridge",
    entityId: nodeId,
    action: "revoke",
    detail: `吊销节点「${node.name}」凭据`,
    userId: actor.id,
  });
}

/** 彻底删除节点及其同步的主机/仓库/Bot/会话 */
export async function deleteBridgeNode(client: DbClient, actor: OrcaActor, nodeId: string): Promise<void> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, actor, `delete_node:${nodeId}`);
  const node = await client.orcaBridgeNode.findUnique({ where: { id: nodeId } });
  if (!node) throw new OrcaPluginError(404, "not_found", "同步节点不存在");
  await client.orcaBridgeNode.delete({ where: { id: nodeId } });
  await audit(client, {
    entityType: "orca_bridge",
    entityId: nodeId,
    action: "delete",
    detail: `删除同步节点「${node.name}」`,
    userId: actor.id,
  });
}

/** 配置或清空节点级加密入站唤醒 Webhook URL（仅 orca:admin；不回显明文） */
export async function setBridgeNodeWakeWebhook(
  client: DbClient,
  actor: OrcaActor,
  nodeId: string,
  input: { wakeWebhookUrl?: string; clear?: boolean },
): Promise<{ hasWakeWebhook: boolean; wakeWebhookMasked: string | null }> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaAdmin(client, actor, `set_node_webhook:${nodeId}`);
  const node = await client.orcaBridgeNode.findUnique({ where: { id: nodeId } });
  if (!node) throw new OrcaPluginError(404, "not_found", "同步节点不存在");

  let encrypted: string | null = null;
  if (!input.clear && input.wakeWebhookUrl?.trim()) {
    try {
      encrypted = encryptWakeWebhookUrl(input.wakeWebhookUrl);
    } catch (e) {
      throw new OrcaPluginError(400, "invalid_webhook_url", e instanceof Error ? e.message : "唤醒 Webhook URL 不合法");
    }
  }

  await client.orcaBridgeNode.update({
    where: { id: nodeId },
    data: { wakeWebhookUrlEncrypted: encrypted },
  });
  const masked = maskEncryptedWakeWebhook(encrypted);
  await audit(client, {
    entityType: "orca_bridge",
    entityId: nodeId,
    action: encrypted ? "set_wake_webhook" : "clear_wake_webhook",
    detail: encrypted ? `为节点「${node.name}」配置加密唤醒 Webhook（${masked}）` : `清空节点「${node.name}」唤醒 Webhook`,
    userId: actor.id,
  });
  return { hasWakeWebhook: Boolean(encrypted), wakeWebhookMasked: masked };
}

/** 校验 Bridge Bearer Token */
export async function authenticateBridgeNode(client: DbClient, authHeader: string | null | undefined) {
  await assertOrcaPluginEnabled(client);
  const token = parseBearer(authHeader);
  if (!token || token.length > 200) {
    throw new OrcaPluginError(401, "unauthorized", "缺少有效的 Bridge 同步 Token");
  }
  const hash = hashInboundToken(token);
  const node = await client.orcaBridgeNode.findUnique({ where: { tokenHash: hash } });
  if (!node || !node.enabled || !verifyInboundToken(token, node.tokenHash)) {
    throw new OrcaPluginError(401, "invalid_token", "Bridge 同步 Token 无效或节点已停用/吊销");
  }
  return node;
}

// ── 增量同步 Schema 与幂等入库 ──

const remoteInputSchema = z.object({
  name: z.string().max(80).default("origin"),
  url: z.string().max(500).default(""),
  provider: z.enum(["forgejo", "github", "gitlab", "other"]).optional(),
  webUrl: z.string().max(500).nullish(),
});

const commitInputSchema = z.object({
  sha: z.string().min(4).max(64),
  shortSha: z.string().max(16).optional(),
  message: z.string().max(500).default(""),
  author: z.string().max(120).nullish(),
  committedAt: z.string().max(60).nullish(),
});

const worktreeInputSchema = z.object({
  worktreeId: z.string().max(400).default(""),
  name: z.string().max(160).default("workspace"),
  branch: z.string().max(200).nullish(),
  isMain: z.boolean().optional().default(false),
  state: z.string().max(40).optional().default("idle"),
  agent: z.string().max(80).nullish(),
  linkedPr: z
    .object({
      title: z.string().max(300).nullish(),
      url: z.string().max(500).nullish(),
      number: z.number().int().nullish(),
      state: z.string().max(40).nullish(),
    })
    .nullish(),
  linkedIssue: z
    .object({
      title: z.string().max(300).nullish(),
      url: z.string().max(500).nullish(),
      number: z.union([z.string().max(40), z.number().int()]).nullish(),
    })
    .nullish(),
  lastActivityAt: z.string().max(60).nullish(),
});

const hostAgentInputSchema = z.object({
  id: z.string().min(1).max(60),
  name: z.string().max(80).nullish(),
  isDefault: z.boolean().optional().default(false),
  models: z
    .array(
      z.object({
        id: z.string().min(1).max(120),
        label: z.string().max(200).optional(),
        description: z.string().max(1000).nullish(),
        isDefault: z.boolean().optional(),
        efforts: z
          .array(
            z.union([
              z.string().max(32),
              z.object({ value: z.string().max(32), label: z.string().max(60).optional() }),
            ]),
          )
          .max(32)
          .optional(),
        defaultEffort: z.string().max(32).nullish(),
      }),
    )
    .max(500)
    .optional()
    .default([]),
});

const repoInputSchema = z.object({
  orcaRepoId: z.string().min(1).max(200),
  orcaProjectId: z.string().max(200).nullish(),
  displayName: z.string().min(1).max(200),
  localPath: z.string().max(1000).nullish(),
  kind: z.enum(["git", "folder"]).optional().default("git"),
  remotes: z.array(remoteInputSchema).max(20).optional().default([]),
  currentBranch: z.string().max(200).nullish(),
  defaultBranch: z.string().max(200).nullish(),
  recentCommits: z.array(commitInputSchema).max(15).optional().default([]),
  worktrees: z.array(worktreeInputSchema).max(100).optional().default([]),
});

const botItemInputSchema = z.object({
  uid: z.string().max(120).default(""),
  number: z.number().int().nullish(),
  title: z.string().min(1).max(300),
  status: z.string().max(40).default("in_progress"),
  gist: z.string().max(1000).nullish(),
  questionText: z.string().max(4000).nullish(),
  decisions: z
    .array(
      z.object({
        label: z.string().max(200),
        description: z.string().max(600).nullish(),
        recommended: z.boolean().optional(),
      }),
    )
    .max(12)
    .optional()
    .default([]),
  updatedAt: z.string().max(60).nullish(),
});

const botInputSchema = z.object({
  orcaBotId: z.string().min(1).max(200),
  name: z.string().min(1).max(120),
  agent: z.string().max(60).nullish(),
  specialty: z.string().max(1000).nullish(),
  paused: z.boolean().optional().default(false),
  chatCount: z.number().int().min(0).max(100_000).optional().default(0),
  activeItems: z.array(botItemInputSchema).max(100).optional().default([]),
});

const sessionEntryInputSchema = z.object({
  seq: z.number().int().min(0).max(100_000),
  fingerprint: z.string().max(128).optional(),
  kind: z.enum(["message", "tool_group"]).default("message"),
  role: z.enum(["user", "assistant"]).default("assistant"),
  content: z.string().max(120_000),
  occurredAt: z.string().max(60).nullish(),
});

const sessionInputSchema = z.object({
  orcaSessionId: z.string().min(1).max(200),
  sessionKind: z.enum(["bot_chat", "workspace_agent", "worker_dispatch"]).optional().default("bot_chat"),
  orcaBotId: z.string().max(200).nullish(),
  orcaRepoId: z.string().max(200).nullish(),
  worktreeName: z.string().max(160).nullish(),
  branch: z.string().max(200).nullish(),
  agent: z.string().max(60).nullish(),
  title: z.string().max(300).optional().default("未命名会话"),
  state: z.enum(["working", "waiting", "blocked", "done", "closed"]).optional().default("waiting"),
  isHomeChat: z.boolean().optional().default(false),
  messageCount: z.number().int().min(0).max(100_000).optional(),
  lastAsked: z.string().max(2000).nullish(),
  lastSaid: z.string().max(2000).nullish(),
  lastActivityAt: z.union([z.string().max(60), z.number()]).nullish(),
  /** 仅当会话有变更时才上报 entries；省略则保留库中已有轮次 */
  entries: z.array(sessionEntryInputSchema).max(500).optional(),
});

const hostSyncInputSchema = z.object({
  orcaHostId: z.string().min(1).max(160),
  name: z.string().min(1).max(120),
  kind: z.enum(["local", "environment"]).optional().default("local"),
  platform: z.string().max(40).nullish(),
  online: z.boolean().optional().default(true),
  agents: z.array(hostAgentInputSchema).max(64).optional().default([]),
  repos: z.array(repoInputSchema).max(500).optional().default([]),
  bots: z.array(botInputSchema).max(200).optional().default([]),
  sessions: z.array(sessionInputSchema).max(1000).optional().default([]),
});

export const bridgeSyncPayloadSchema = z.object({
  bridgeVersion: z.string().max(40).optional(),
  platform: z.string().max(40).optional(),
  syncedAt: z.string().max(60).optional(),
  hosts: z.array(hostSyncInputSchema).min(1, "至少需要上报 1 台主机").max(32),
});

export type BridgeSyncPayload = z.input<typeof bridgeSyncPayloadSchema>;

function parseDateSafe(v: string | number | null | undefined, fallback: Date): Date {
  if (v === null || v === undefined || v === "") return fallback;
  const d = typeof v === "number" ? new Date(v) : new Date(v);
  return Number.isNaN(d.getTime()) ? fallback : d;
}

function entryFingerprint(seq: number, kind: string, role: string, content: string): string {
  return createHash("sha256").update(`${seq}:${kind}:${role}:${content}`, "utf8").digest("hex").slice(0, 24);
}

function sanitizeCatalogHost(raw: string): string {
  const h = raw
    .trim()
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[^A-Za-z0-9]+/, "")
    .slice(0, 64)
    .replace(/[-.]+$/, "");
  return h || "orca-host";
}

export type BridgeSyncStats = {
  nodeId: string;
  hostsUpserted: number;
  reposUpserted: number;
  botsUpserted: number;
  sessionsUpserted: number;
  entriesUpserted: number;
  catalogSnapshotsUpdated: number;
  syncedAt: string;
};

/**
 * 幂等增量入库：同步主机、仓库、专职 Bot（含 Items）、会话与脱敏对话轮次，
 * 并向后兼容地刷新 OA 现有 OrcaCatalogSnapshot（基座与模型目录）。
 */
export async function ingestBridgeSync(
  client: DbClient,
  node: { id: string; name: string },
  rawPayload: unknown,
  now = new Date(),
): Promise<BridgeSyncStats> {
  await assertOrcaPluginEnabled(client);
  const parsed = bridgeSyncPayloadSchema.safeParse(rawPayload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new OrcaPluginError(400, "invalid_payload", issue ? `${issue.path.join(".")}: ${issue.message}` : "同步数据格式不正确");
  }
  const payload = parsed.data;

  let hostsUpserted = 0;
  let reposUpserted = 0;
  let botsUpserted = 0;
  let sessionsUpserted = 0;
  let entriesUpserted = 0;
  let catalogSnapshotsUpdated = 0;

  for (const h of payload.hosts) {
    const hostKey = `${node.id}:${h.orcaHostId}`;
    const agentsSummary = h.agents.map((a) => ({
      id: a.id,
      name: a.name ?? null,
      isDefault: a.isDefault === true,
      models: a.models.map((m) => ({
        id: m.id,
        label: m.label?.trim() || m.id,
        efforts: (m.efforts ?? []).map((e) => (typeof e === "string" ? e : e.value)),
      })),
    }));

    const hostRow = await client.orcaHost.upsert({
      where: { hostKey },
      create: {
        hostKey,
        nodeId: node.id,
        orcaHostId: h.orcaHostId,
        name: h.name,
        kind: h.kind,
        platform: h.platform ?? null,
        online: h.online,
        agentsJson: JSON.stringify(agentsSummary),
        lastSeenAt: now,
      },
      update: {
        name: h.name,
        kind: h.kind,
        platform: h.platform ?? null,
        online: h.online,
        agentsJson: JSON.stringify(agentsSummary),
        lastSeenAt: now,
      },
    });
    hostsUpserted++;

    // 向后兼容：把基座与模型同步进 OA 现有的 OrcaCatalogSnapshot 表
    if (h.agents.length > 0) {
      const candidate = {
        version: 1 as const,
        source: {
          host: sanitizeCatalogHost(h.kind === "local" ? node.name : h.name),
          label: `${h.name}（Orca Bridge）`.slice(0, 60),
          platform: h.platform?.slice(0, 20) ?? undefined,
          generator: `oa-orca-bridge/${payload.bridgeVersion ?? "1"}`,
        },
        generatedAt: now.toISOString(),
        defaultAgent: h.agents.find((a) => a.isDefault)?.id ?? null,
        agents: h.agents
          .filter((a) => /^[a-z0-9][a-z0-9._-]*$/.test(a.id.toLowerCase()))
          .map((a) => ({
            id: a.id.toLowerCase(),
            name: a.name ?? null,
            installed: true,
            isDefault: a.isDefault === true,
            modelSource: a.models.length ? ("live" as const) : null,
            models: a.models
              .filter((m) => /^[A-Za-z0-9][\w.:/@+-]*$/.test(m.id))
              .map((m) => ({
                id: m.id,
                label: m.label ?? m.id,
                description: m.description ?? null,
                isDefault: m.isDefault === true,
                efforts: (m.efforts ?? [])
                  .map((e) => (typeof e === "string" ? { value: e.toLowerCase(), label: e } : { value: e.value.toLowerCase(), label: e.label ?? e.value }))
                  .filter((e) => /^[a-z][a-z0-9_-]{0,23}$/.test(e.value)),
                defaultEffort: m.defaultEffort && /^[a-z][a-z0-9_-]{0,23}$/.test(m.defaultEffort.toLowerCase()) ? m.defaultEffort.toLowerCase() : null,
              })),
          })),
      };
      const validSnap = snapshotSchema.safeParse(candidate);
      if (validSnap.success) {
        await saveSnapshot(client, validSnap.data, "token", now);
        catalogSnapshotsUpdated++;
      }
    }

    // 1. Repos
    const repoIdByOrcaId = new Map<string, string>();
    for (const r of h.repos) {
      const repoKey = `${hostKey}:${r.orcaRepoId}`;
      const remotes = r.remotes.map((rem) => {
        const parsedRemote = parseGitRemote(rem.name, rem.url);
        return {
          name: parsedRemote.name,
          url: parsedRemote.url,
          provider: rem.provider ?? parsedRemote.provider,
          // 纵深防御：始终优先使用剥离凭据/查询串后的规范化 webUrl，不直接采信未净化的 rem.webUrl
          webUrl: parsedRemote.webUrl ?? sanitizeRepoWebUrl(rem.webUrl),
        };
      });
      const commits = r.recentCommits.slice(0, 15).map((c) => ({
        sha: c.sha,
        shortSha: c.shortSha || c.sha.slice(0, 7),
        message: redactSecrets(c.message),
        author: c.author ?? null,
        committedAt: c.committedAt ?? null,
      }));
      const worktrees = r.worktrees.map((w) => {
        const rawBranch = w.branch ? w.branch.replace(/^refs\/heads\//, "") : null;
        const cleanBranch = rawBranch && !looksLikeHostPath(rawBranch) ? redactSecrets(rawBranch) : null;
        const cleanAgent = w.agent && !looksLikeHostPath(w.agent) ? redactSecrets(w.agent) : null;
        return {
          worktreeId: hashWorktreeIdServer(w.worktreeId),
          name: sanitizeDisplayName(w.name, "workspace"),
          branch: cleanBranch,
          isMain: w.isMain,
          state: w.state,
          agent: cleanAgent,
          linkedPr: w.linkedPr
            ? {
                title: redactOptional(w.linkedPr.title),
                url: safeExternalWebUrl(w.linkedPr.url),
                number: w.linkedPr.number ?? null,
                state: redactOptional(w.linkedPr.state),
              }
            : null,
          linkedIssue: w.linkedIssue
            ? {
                title: redactOptional(w.linkedIssue.title),
                url: safeExternalWebUrl(w.linkedIssue.url),
                number: w.linkedIssue.number ?? null,
              }
            : null,
          lastActivityAt: w.lastActivityAt ?? null,
        };
      });

      const repoRow = await client.orcaRepo.upsert({
        where: { repoKey },
        create: {
          repoKey,
          hostId: hostRow.id,
          orcaRepoId: r.orcaRepoId,
          orcaProjectId: r.orcaProjectId ?? null,
          displayName: r.displayName,
          localPath: r.localPath ?? null,
          kind: r.kind,
          remotesJson: JSON.stringify(remotes),
          currentBranch: r.currentBranch ? r.currentBranch.replace(/^refs\/heads\//, "") : null,
          defaultBranch: r.defaultBranch ? r.defaultBranch.replace(/^refs\/heads\//, "") : null,
          recentCommitsJson: JSON.stringify(commits),
          worktreesJson: JSON.stringify(worktrees),
          lastSyncedAt: now,
        },
        update: {
          orcaProjectId: r.orcaProjectId ?? null,
          displayName: r.displayName,
          localPath: r.localPath ?? null,
          kind: r.kind,
          remotesJson: JSON.stringify(remotes),
          currentBranch: r.currentBranch ? r.currentBranch.replace(/^refs\/heads\//, "") : null,
          defaultBranch: r.defaultBranch ? r.defaultBranch.replace(/^refs\/heads\//, "") : null,
          recentCommitsJson: JSON.stringify(commits),
          worktreesJson: JSON.stringify(worktrees),
          lastSyncedAt: now,
        },
      });
      repoIdByOrcaId.set(r.orcaRepoId, repoRow.id);
      reposUpserted++;
    }

    // 2. Bots
    const botIdByOrcaId = new Map<string, string>();
    for (const b of h.bots) {
      const botKey = `${hostKey}:${b.orcaBotId}`;
      const items = b.activeItems.map((it) => ({
        uid: it.uid,
        number: it.number ?? null,
        title: redactSecrets(it.title),
        status: it.status,
        gist: redactOptional(it.gist),
        questionText: redactOptional(it.questionText),
        decisions: it.decisions.map((d) => ({
          label: redactSecrets(d.label),
          description: redactOptional(d.description),
          recommended: d.recommended === true,
        })),
        updatedAt: it.updatedAt ?? null,
      }));

      const botRow = await client.orcaBot.upsert({
        where: { botKey },
        create: {
          botKey,
          hostId: hostRow.id,
          orcaBotId: b.orcaBotId,
          name: b.name,
          agent: b.agent ?? null,
          specialty: redactOptional(b.specialty),
          paused: b.paused,
          chatCount: b.chatCount,
          activeItemsJson: JSON.stringify(items),
          roleTag: inferDefaultBotRoleTag(b.name, b.specialty),
          lastSyncedAt: now,
        },
        update: {
          name: b.name,
          agent: b.agent ?? null,
          specialty: redactOptional(b.specialty),
          paused: b.paused,
          chatCount: b.chatCount,
          activeItemsJson: JSON.stringify(items),
          lastSyncedAt: now,
        },
      });
      botIdByOrcaId.set(b.orcaBotId, botRow.id);
      botsUpserted++;
    }

    // 3. Sessions & Entries（增量：仅当上报了 entries 时更新轮次，且绝不覆盖管理员设置的 sharedProjectId）
    for (const s of h.sessions) {
      const sessionKey = `${hostKey}:${s.orcaSessionId}`;
      const botId = s.orcaBotId ? (botIdByOrcaId.get(s.orcaBotId) ?? null) : null;
      const repoId = s.orcaRepoId ? (repoIdByOrcaId.get(s.orcaRepoId) ?? null) : null;
      const cleanTitle = redactSecrets(s.title?.trim() || "未命名会话").slice(0, 300);
      const cleanAsked = redactOptional(s.lastAsked)?.slice(0, 2000) ?? null;
      const cleanSaid = redactOptional(s.lastSaid)?.slice(0, 2000) ?? null;
      const lastActivityAt = parseDateSafe(s.lastActivityAt, now);

      const messageCount =
        s.messageCount !== undefined
          ? s.messageCount
          : s.entries
            ? s.entries.filter((e) => e.kind === "message").length
            : undefined;

      const sessionRow = await client.orcaSession.upsert({
        where: { sessionKey },
        create: {
          sessionKey,
          orcaSessionId: s.orcaSessionId,
          sessionKind: s.sessionKind,
          hostId: hostRow.id,
          botId,
          repoId,
          worktreeName: s.worktreeName ? sanitizeDisplayName(s.worktreeName, "workspace") : null,
          branch: s.branch ? redactSecrets(s.branch.replace(/^refs\/heads\//, "")) : null,
          agent: s.agent ?? null,
          title: cleanTitle,
          state: s.state,
          isHomeChat: s.isHomeChat,
          messageCount: messageCount ?? 0,
          lastAsked: cleanAsked,
          lastSaid: cleanSaid,
          lastActivityAt,
        },
        update: {
          sessionKind: s.sessionKind,
          botId,
          repoId,
          worktreeName: s.worktreeName ? sanitizeDisplayName(s.worktreeName, "workspace") : null,
          branch: s.branch ? redactSecrets(s.branch.replace(/^refs\/heads\//, "")) : null,
          agent: s.agent ?? null,
          title: cleanTitle,
          state: s.state,
          isHomeChat: s.isHomeChat,
          ...(messageCount !== undefined ? { messageCount } : {}),
          lastAsked: cleanAsked,
          lastSaid: cleanSaid,
          lastActivityAt,
        },
      });
      sessionsUpserted++;

      if (s.entries !== undefined) {
        // 幂等更新轮次：按 seq upsert，并清理超出新快照长度的陈旧尾部条目
        const keptSeqs: number[] = [];
        for (const e of s.entries) {
          // 全类型纵深防御脱敏：覆盖 message、tool_group 及任何未来 kind
          const cleanContent = redactSecrets(e.content);
          const fp = e.fingerprint || entryFingerprint(e.seq, e.kind, e.role, cleanContent);
          const occurredAt = e.occurredAt ? parseDateSafe(e.occurredAt, lastActivityAt) : null;
          await client.orcaSessionEntry.upsert({
            where: { sessionId_seq: { sessionId: sessionRow.id, seq: e.seq } },
            create: {
              sessionId: sessionRow.id,
              seq: e.seq,
              fingerprint: fp,
              kind: e.kind,
              role: e.role,
              content: cleanContent,
              occurredAt,
            },
            update: {
              fingerprint: fp,
              kind: e.kind,
              role: e.role,
              content: cleanContent,
              occurredAt,
            },
          });
          keptSeqs.push(e.seq);
          entriesUpserted++;
        }
        if (keptSeqs.length > 0) {
          await client.orcaSessionEntry.deleteMany({
            where: { sessionId: sessionRow.id, seq: { notIn: keptSeqs } },
          });
        }
      }
    }
  }

  await client.orcaBridgeNode.update({
    where: { id: node.id },
    data: {
      lastSyncedAt: now,
      ...(payload.platform ? { platform: payload.platform } : {}),
      ...(payload.bridgeVersion ? { bridgeVersion: payload.bridgeVersion } : {}),
    },
  });

  return {
    nodeId: node.id,
    hostsUpserted,
    reposUpserted,
    botsUpserted,
    sessionsUpserted,
    entriesUpserted,
    catalogSnapshotsUpdated,
    syncedAt: now.toISOString(),
  };
}
