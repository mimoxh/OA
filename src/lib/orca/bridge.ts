/**
 * Orca Bridge 节点配对、凭据生命周期与增量幂等同步核心逻辑（不依赖 next/*，供 API / Actions / 测试共用）。
 */
import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { hitRateLimit } from "@/lib/ai/rate-limit";
import { saveSnapshot, snapshotSchema } from "@/lib/im/orca-catalog-sync";
import { hashInboundToken, parseBearer, verifyInboundToken } from "@/lib/im/webhook-crypto";
import { publicBaseUrl } from "@/lib/im/webhook-outbound";
import { audit } from "@/lib/services/notify";
import { botRenameAuditDetail, ORCA_BOT_RENAME_AUDIT } from "./bot-identity";
import { assertOrcaPluginEnabled, assertOrcaView, OrcaPluginError, recordOrcaDeniedAudit, reloadFreshUserForTx, withDeferredDeniedAudits, type OrcaActor } from "./guard";
import { assertOwnsNode } from "./ownership";
import { redactOptional, redactSecrets, sanitizeOrcaJsonValue } from "./redact";
import { isSafeBotModelEffort, isSafeBotModelId, sanitizeIngestAgentCatalog } from "./bot-model-shared";
import { parseGitRemote, safeExternalWebUrl, sanitizeRepoWebUrl } from "./remotes";
import { inferDefaultBotRoleTag, looksLikeHostPath, sanitizeDisplayName } from "./types";
import { ensureOrcaBotVirtualUser } from "./virtual-user";
import { encryptWakeWebhookUrl, maskEncryptedWakeWebhook, mergeSessionEntries } from "./commands";
import { foldLegacyViews } from "./v3/legacy-fold";
import { upsertWorkerReports } from "./v3/worker-store";
import { dedupeSessionsByOrcaId, isEmptyWorkspaceAgentReport, isIdentityProtectedSessionRow, isProtectedSessionRow } from "./v3/session-dedupe";
import { isClosedItemStatus } from "./v3/view-helpers";
import { chatStateTier, isHardClosedChatState } from "./v3/chat-state";
import { withOrcaWriteTransaction } from "./v3/tx";
import { queueEvent } from "@/lib/realtime/buffer";
import { cascadeNodeRemovedGroups } from "./group-bot-cascade";
import { reconcileOrcaNativeGroups } from "./native-groups";
import { parseUrlBounded } from "@/lib/url/bounded";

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
      // 无效或超长的 origin / referer 忽略
      const u = parseUrlBounded(hdr.trim());
      if (u && (u.protocol === "http:" || u.protocol === "https:")) {
        proto = u.protocol === "http:" ? "http" : "https";
        break;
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

/** 签发 15 分钟有效的一次性 Bridge 配对码（v5：全员可配对，节点及资产仅接入人可见） */
export async function issueBridgePairToken(
  client: DbClient,
  actor: OrcaActor,
  input: { nodeName?: string | null; baseUrl?: string | null } = {},
  now = new Date(),
): Promise<IssuedBridgePairToken> {
  await assertOrcaPluginEnabled(client);
  await assertOrcaView(client, actor, "issue_pair_code");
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
  await assertOwnsNode(client, actor, nodeId, "rotate_node");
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
  await assertOwnsNode(client, actor, nodeId, "toggle_node");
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
  await assertOwnsNode(client, actor, nodeId, "revoke_node");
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

type RevokedNodeRemovalRefs = {
  nodeId: string;
  hostIds: string[];
  repoIds: string[];
  synthInstanceIds: string[];
  virtualUserIds: string[];
  counts: { hosts: number; repos: number; bots: number; sessions: number; commands: number };
};

/** 合成实例（legacy-node:<id> / peer-view:<id>:*）匹配参数 */
function syntheticInstanceArgs(nodeId: string): { legacyInstId: string; peerPrefix: string } {
  return { legacyInstId: `legacy-node:${nodeId}`, peerPrefix: `peer-view:${nodeId}:` };
}

async function collectRevokedNodeRemovalRefs(client: DbClient, nodeId: string): Promise<RevokedNodeRemovalRefs> {
  const hosts = await client.orcaHost.findMany({ where: { nodeId }, select: { id: true } });
  const hostIds = hosts.map((h) => h.id);
  const repos = await client.orcaRepo.findMany({ where: { host: { nodeId } }, select: { id: true } });
  const repoIds = repos.map((r) => r.id);
  const { legacyInstId, peerPrefix } = syntheticInstanceArgs(nodeId);
  const synthInstances = await client.orcaInstance.findMany({
    where: {
      OR: [{ installationId: legacyInstId }, { installationId: { startsWith: peerPrefix } }],
    },
    select: { id: true },
  });
  const synthInstanceIds = synthInstances.map((i) => i.id);
  const virtualUsers = await client.orcaBotVirtualUser.findMany({
    where: { bot: { host: { nodeId } } },
    select: { userId: true },
  });
  const virtualUserIds = virtualUsers.map((v) => v.userId);
  const [hostCount, repoCount, botCount, sessionCount, commandCount] = await Promise.all([
    client.orcaHost.count({ where: { nodeId } }),
    client.orcaRepo.count({ where: { host: { nodeId } } }),
    client.orcaBot.count({ where: { host: { nodeId } } }),
    client.orcaSession.count({ where: { host: { nodeId } } }),
    client.orcaCommand.count({ where: { nodeId } }),
  ]);
  return {
    nodeId,
    hostIds,
    repoIds,
    synthInstanceIds,
    virtualUserIds,
    counts: { hosts: hostCount, repos: repoCount, bots: botCount, sessions: sessionCount, commands: commandCount },
  };
}

/** 阻断统计：全部用按 nodeId 参数化的关联子查询，绝不构造随数据量增长的 id IN 列表（规避 P2029） */
async function collectRevokedNodeBlockers(client: DbClient, nodeId: string): Promise<string[]> {
  const { legacyInstId, peerPrefix } = syntheticInstanceArgs(nodeId);
  const q = (strings: TemplateStringsArray, ...params: string[]) =>
    client.$queryRaw<{ c: bigint | number }[]>(strings, ...params).then((rows) => Number(rows[0]?.c ?? 0));
  const [bindingCount, defaultSetupCount, projectBotCount, taskRunCount, eventSessionCount, imThreadCount, sharedSessionCount, taskLinkCount, unsettledCommandCount] = await Promise.all([
    q`SELECT COUNT(*) AS c FROM "ProjectOrcaBinding" b
      WHERE EXISTS (SELECT 1 FROM "OrcaRepo" r JOIN "OrcaHost" h ON r."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND r."id" = b."repoId")
        OR EXISTS (SELECT 1 FROM "OrcaBot" o JOIN "OrcaHost" h ON o."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND (o."id" = b."leadBotId" OR o."id" = b."autoPostMergeBotId"))`,
    q`SELECT COUNT(*) AS c FROM "ProjectOrcaBinding" b
      WHERE b."defaultHostSetupId" IS NOT NULL AND EXISTS (
        SELECT 1 FROM "OrcaHostSetup" s JOIN "OrcaInstance" i ON s."instanceId" = i."id"
        WHERE s."id" = b."defaultHostSetupId"
          AND (i."nodeId" = ${nodeId} OR i."installationId" = ${legacyInstId} OR substr(i."installationId", 1, length(${peerPrefix})) = ${peerPrefix}))`,
    q`SELECT COUNT(*) AS c FROM "ProjectOrcaBot" pb
      WHERE EXISTS (SELECT 1 FROM "OrcaBot" o JOIN "OrcaHost" h ON o."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND o."id" = pb."botId")`,
    q`SELECT COUNT(*) AS c FROM "TaskOrcaRun" t
      WHERE EXISTS (SELECT 1 FROM "OrcaRepo" r JOIN "OrcaHost" h ON r."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND r."id" = t."targetRepoId")
        OR EXISTS (SELECT 1 FROM "OrcaBot" o JOIN "OrcaHost" h ON o."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND o."id" = t."assignedBotId")
        OR EXISTS (SELECT 1 FROM "OrcaHostSetup" s JOIN "OrcaInstance" i ON s."instanceId" = i."id" WHERE s."id" = t."targetHostSetupId" AND (i."installationId" = ${legacyInstId} OR substr(i."installationId", 1, length(${peerPrefix})) = ${peerPrefix}))
        OR EXISTS (SELECT 1 FROM "OrcaInstance" i WHERE i."id" = t."targetInstanceId" AND (i."installationId" = ${legacyInstId} OR substr(i."installationId", 1, length(${peerPrefix})) = ${peerPrefix}))
        OR EXISTS (SELECT 1 FROM "OrcaSession" s JOIN "OrcaHost" h ON s."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND (s."id" = t."sourceSessionId" OR s."id" = t."planSessionId" OR s."id" = t."devSessionId" OR s."id" = t."qaSessionId"))`,
    q`SELECT COUNT(*) AS c FROM "TaskOrcaEvent" e JOIN "OrcaSession" s ON s."id" = e."relatedSessionId" JOIN "OrcaHost" h ON h."id" = s."hostId" WHERE e."relatedSessionId" IS NOT NULL AND h."nodeId" = ${nodeId}`,
    q`SELECT COUNT(*) AS c FROM "OrcaImThreadBinding" x
      WHERE EXISTS (SELECT 1 FROM "OrcaBot" o JOIN "OrcaHost" h ON o."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND o."id" = x."orcaBotId")
        OR EXISTS (SELECT 1 FROM "OrcaSession" s JOIN "OrcaHost" h ON s."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND s."id" = x."sessionId")`,
    q`SELECT COUNT(*) AS c FROM "OrcaSession" s JOIN "OrcaHost" h ON s."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND s."sharedProjectId" IS NOT NULL`,
    q`SELECT COUNT(*) AS c FROM "OrcaTaskLink" l
      WHERE EXISTS (SELECT 1 FROM "OrcaBot" o JOIN "OrcaHost" h ON o."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND o."id" = l."botId")
        OR EXISTS (SELECT 1 FROM "OrcaSession" s JOIN "OrcaHost" h ON s."hostId" = h."id" WHERE h."nodeId" = ${nodeId} AND s."id" = l."sessionId")
        OR EXISTS (SELECT 1 FROM "OrcaCommand" cmd WHERE cmd."nodeId" = ${nodeId} AND cmd."id" = l."commandId")`,
    q`SELECT COUNT(*) AS c FROM "OrcaCommand" WHERE "nodeId" = ${nodeId} AND "status" IN ('QUEUED', 'CLAIMED', 'RUNNING')`,
  ]);
  return [
    bindingCount ? `项目仓库绑定 ${bindingCount} 个` : null,
    defaultSetupCount ? `项目默认检出引用 ${defaultSetupCount} 个` : null,
    projectBotCount ? `项目 Bot ${projectBotCount} 个` : null,
    taskRunCount ? `任务研发记录 ${taskRunCount} 条` : null,
    eventSessionCount ? `任务历史报告引用的会话 ${eventSessionCount} 条` : null,
    imThreadCount ? `项目群话题 ${imThreadCount} 个` : null,
    sharedSessionCount ? `已共享到项目的会话 ${sharedSessionCount} 个` : null,
    taskLinkCount ? `任务关联 ${taskLinkCount} 条` : null,
    unsettledCommandCount ? `未结束的指令 ${unsettledCommandCount} 条` : null,
  ].filter((x): x is string => Boolean(x));
}

function nodeInUseMessage(blockers: string[]): string {
  return `该节点仍被 OA 业务数据引用（${blockers.join("、")}），为避免连带删除这些数据，暂不能移除记录；请先解除对应绑定、改选项目默认检出、取消共享或任务关联，并等待或取消未结束的指令`;
}

const REMOVAL_CHUNK_SIZE = 100;

function chunkList<T>(items: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

/** 移除节点记录的授权（插件启用 + orca:view + 节点接入人本人）：锁外预检与写锁内用 freshActor 原样重跑；超管 / orca:admin 无旁路，他人节点与不存在的节点同为 404 + denied 审计 */
async function authorizeRevokedNodeRemoval(c: DbClient, u: OrcaActor, nodeId: string): Promise<void> {
  await assertOrcaPluginEnabled(c);
  await assertOrcaView(c, u, `remove_node:${nodeId}`);
  await assertOwnsNode(c, u, nodeId, "remove_revoked_node");
}

/**
 * 移除已撤销节点记录（v5：仅节点接入人本人，createdById === actor.id）：先取写锁并以原子守卫删除阻断并发业务引用，再清理兼容标量。
 * 写锁内重新加载操作人（激活态 / 权限 / 插件启用态）并复查节点所有权与已撤销状态；拒绝时 0 删除，denied 审计经缓冲在回滚后落库。
 */
export async function removeRevokedBridgeNode(
  client: DbClient,
  actor: OrcaActor,
  nodeId: string,
  opts: { beforeCommit?: () => Promise<void> } = {},
): Promise<{ nodeId: string; nodeName: string }> {
  return withDeferredDeniedAudits(client, async () => {
  await authorizeRevokedNodeRemoval(client, actor, nodeId);
  await opts.beforeCommit?.();

  const { legacyInstId, peerPrefix } = syntheticInstanceArgs(nodeId);
  return withOrcaWriteTransaction(client, async (tx) => {
    let fresh: OrcaActor;
    try {
      fresh = await reloadFreshUserForTx(tx, actor);
    } catch (error) {
      await recordOrcaDeniedAudit(tx, actor, "orca_bridge", nodeId, "越权操作被拦截：移除节点记录提交前账号已停用（remove_revoked_node）");
      throw error;
    }
    await authorizeRevokedNodeRemoval(tx, fresh, nodeId);
    const locked = await tx.orcaBridgeNode.updateMany({ where: { id: nodeId, enabled: false, createdById: fresh.id }, data: { enabled: false } });
    if (locked.count === 0) {
      const existing = await tx.orcaBridgeNode.findUnique({ where: { id: nodeId }, select: { createdById: true } });
      if (!existing || existing.createdById !== fresh.id) throw new OrcaPluginError(404, "not_found", "节点不存在");
      throw new OrcaPluginError(409, "node_enabled", "请先撤销该节点接入后再移除记录");
    }
    const node = await tx.orcaBridgeNode.findUnique({ where: { id: nodeId } });
    if (!node) throw new OrcaPluginError(404, "not_found", "节点不存在");

    const refs = await collectRevokedNodeRemovalRefs(tx, nodeId);
    // 节点删除会级联带走 Bot、会话与席位：先记下哪些 Orca 原生群聊在本节点上有席位，删完后收敛它们的成员行
    const nativeGroupIds = (
      await tx.orcaNativeGroup.findMany({ where: { members: { some: { bot: { host: { nodeId } } } } }, select: { id: true } })
    ).map((g) => g.id);
    const blockers = await collectRevokedNodeBlockers(tx, nodeId);
    if (blockers.length) {
      throw new OrcaPluginError(409, "node_in_use", nodeInUseMessage(blockers));
    }

    // 映射与授权随节点级联删除：先让它的 Bot 退出所有非原生群，删完就认不出来了
    await cascadeNodeRemovedGroups(tx, nodeId);

    const deleted = await tx.$executeRaw`
      DELETE FROM "OrcaBridgeNode"
      WHERE "id" = ${nodeId} AND "enabled" = 0 AND "createdById" = ${fresh.id}
        AND NOT EXISTS (SELECT 1 FROM "OrcaCommand" c WHERE c."nodeId" = ${nodeId} AND c."status" IN ('QUEUED', 'CLAIMED', 'RUNNING'))
        AND NOT EXISTS (SELECT 1 FROM "OrcaTaskLink" l WHERE l."commandId" IN (SELECT "id" FROM "OrcaCommand" WHERE "nodeId" = ${nodeId}))
        AND NOT EXISTS (
          SELECT 1 FROM "ProjectOrcaBinding" b
          JOIN "OrcaHostSetup" s ON s."id" = b."defaultHostSetupId"
          JOIN "OrcaInstance" i ON i."id" = s."instanceId"
          WHERE i."nodeId" = ${nodeId} OR i."installationId" = ${legacyInstId} OR substr(i."installationId", 1, length(${peerPrefix})) = ${peerPrefix}
        )
        AND NOT EXISTS (
          SELECT 1 FROM "TaskOrcaRun" t
          WHERE EXISTS (SELECT 1 FROM "OrcaHostSetup" s JOIN "OrcaInstance" i ON s."instanceId" = i."id" WHERE s."id" = t."targetHostSetupId" AND (i."installationId" = ${legacyInstId} OR substr(i."installationId", 1, length(${peerPrefix})) = ${peerPrefix}))
            OR EXISTS (SELECT 1 FROM "OrcaInstance" i WHERE i."id" = t."targetInstanceId" AND (i."installationId" = ${legacyInstId} OR substr(i."installationId", 1, length(${peerPrefix})) = ${peerPrefix}))
        )
        AND NOT EXISTS (
          SELECT 1 FROM "TaskOrcaEvent" e
          JOIN "OrcaSession" s ON s."id" = e."relatedSessionId"
          JOIN "OrcaHost" h ON h."id" = s."hostId"
          WHERE e."relatedSessionId" IS NOT NULL AND h."nodeId" = ${nodeId}
        )
        AND NOT EXISTS (
          SELECT 1 FROM "OrcaHost" h WHERE h."nodeId" = ${nodeId} AND (
            EXISTS (SELECT 1 FROM "OrcaRepo" r WHERE r."hostId" = h."id" AND (
              EXISTS (SELECT 1 FROM "ProjectOrcaBinding" b WHERE b."repoId" = r."id")
              OR EXISTS (SELECT 1 FROM "TaskOrcaRun" t WHERE t."targetRepoId" = r."id")))
            OR EXISTS (SELECT 1 FROM "OrcaBot" o WHERE o."hostId" = h."id" AND (
              EXISTS (SELECT 1 FROM "ProjectOrcaBot" pb WHERE pb."botId" = o."id")
              OR EXISTS (SELECT 1 FROM "TaskOrcaRun" t WHERE t."assignedBotId" = o."id")
              OR EXISTS (SELECT 1 FROM "OrcaImThreadBinding" i WHERE i."orcaBotId" = o."id")
              OR EXISTS (SELECT 1 FROM "OrcaTaskLink" l WHERE l."botId" = o."id")
              OR EXISTS (SELECT 1 FROM "ProjectOrcaBinding" b WHERE b."leadBotId" = o."id" OR b."autoPostMergeBotId" = o."id")))
            OR EXISTS (SELECT 1 FROM "OrcaSession" s WHERE s."hostId" = h."id" AND (
              s."sharedProjectId" IS NOT NULL
              OR EXISTS (SELECT 1 FROM "OrcaTaskLink" l WHERE l."sessionId" = s."id")
              OR EXISTS (SELECT 1 FROM "OrcaImThreadBinding" i WHERE i."sessionId" = s."id")
              OR EXISTS (SELECT 1 FROM "TaskOrcaRun" t WHERE t."sourceSessionId" = s."id" OR t."planSessionId" = s."id" OR t."devSessionId" = s."id" OR t."qaSessionId" = s."id")))
          )
        )`;
    if (deleted !== 1) {
      const freshBlockers = await collectRevokedNodeBlockers(tx, nodeId);
      throw new OrcaPluginError(
        409,
        "node_in_use",
        freshBlockers.length ? nodeInUseMessage(freshBlockers) : "节点状态已变化，请刷新后重试",
      );
    }

    await tx.orcaBridgePairToken.updateMany({ where: { consumedNodeId: nodeId }, data: { consumedNodeId: null } });
    for (const ids of chunkList(refs.synthInstanceIds, REMOVAL_CHUNK_SIZE)) {
      await tx.orcaInstance.deleteMany({ where: { id: { in: ids } } });
    }
    await tx.orcaInstance.updateMany({ where: { nodeId }, data: { nodeId: null, authority: "removed" } });
    for (const ids of chunkList(refs.hostIds, REMOVAL_CHUNK_SIZE)) {
      await tx.orcaInstance.updateMany({ where: { legacyHostId: { in: ids } }, data: { legacyHostId: null, authority: "removed" } });
    }
    for (const ids of chunkList(refs.repoIds, REMOVAL_CHUNK_SIZE)) {
      await tx.orcaHostSetup.updateMany({ where: { legacyRepoId: { in: ids } }, data: { legacyRepoId: null } });
    }
    for (const ids of chunkList(refs.virtualUserIds, REMOVAL_CHUNK_SIZE)) {
      await tx.user.updateMany({ where: { id: { in: ids } }, data: { active: false } });
    }

    // 席位已随节点级联删除：群里残留的 Bot 虚拟成员行（虚拟用户只停用、不删除）清掉，群聊随后由查询层按零席位推导为已失效
    for (const group of await reconcileOrcaNativeGroups(tx, nativeGroupIds)) {
      queueEvent([group.ownerUserId], { type: "conversation.updated", conversationId: group.conversationId });
    }

    await audit(tx, {
      entityType: "orca_bridge",
      entityId: nodeId,
      action: "remove",
      detail: `移除已撤销节点「${node.name}」记录（清理主机 ${refs.counts.hosts}、仓库 ${refs.counts.repos}、Bot ${refs.counts.bots}、会话 ${refs.counts.sessions}、指令 ${refs.counts.commands}）`,
      userId: fresh.id,
    });
    return { nodeId, nodeName: node.name };
  });
  });
}

/** 彻底删除节点及其同步的主机/仓库/Bot/会话 */
export async function deleteBridgeNode(client: DbClient, actor: OrcaActor, nodeId: string): Promise<void> {
  await assertOrcaPluginEnabled(client);
  await assertOwnsNode(client, actor, nodeId, "delete_node");
  const node = await client.orcaBridgeNode.findUnique({ where: { id: nodeId } });
  if (!node) throw new OrcaPluginError(404, "not_found", "同步节点不存在");
  await withOrcaWriteTransaction(client, async (tx) => {
    await cascadeNodeRemovedGroups(tx, nodeId);
    await tx.orcaBridgeNode.delete({ where: { id: nodeId } });
  });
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
  await assertOwnsNode(client, actor, nodeId, "set_node_webhook");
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
  question: z.unknown().nullish(),
  decisions: z
    .array(
      z.union([
        z.object({
          question: z.string().max(1000),
          multi: z.boolean().optional(),
          replies: z
            .array(
              z.object({
                label: z.string().max(240),
                detail: z.string().max(1000).nullish(),
                description: z.string().max(1000).nullish(),
                recommended: z.boolean().optional(),
              }),
            )
            .max(12)
            .optional()
            .default([]),
        }),
        z.object({
          label: z.string().max(200),
          description: z.string().max(600).nullish(),
          detail: z.string().max(600).nullish(),
          recommended: z.boolean().optional(),
        }),
      ]),
    )
    .max(20)
    .optional()
    .default([]),
  updatedAt: z.string().max(60).nullish(),
  // v2 兼容扩展：真实 v2 Bridge 可省略；上报时用于折叠期间保留 native item/link 事实。
  version: z.number().int().min(0).optional(),
  description: z.string().max(5000).nullish(),
  doneMeans: z.string().max(2000).nullish(),
  waitNote: z.string().max(2000).nullish(),
  closeNote: z.string().max(2000).nullish(),
  chat: z.object({ id: z.string().max(200), title: z.string().max(300).nullish() }).nullish(),
  closedAt: z.string().max(60).nullish(),
  links: z.array(z.object({
    kind: z.string().max(60),
    ref: z.string().max(500),
    title: z.string().max(300).nullish(),
    state: z.string().max(80).nullish(),
    agent: z.string().max(100).nullish(),
    host: z.string().max(160).nullish(),
    startedAt: z.string().max(60).nullish(),
    settledAt: z.string().max(60).nullish(),
    pr: z.object({ number: z.number().int().nullish(), url: z.string().max(500).nullish(), state: z.string().max(60).nullish(), title: z.string().max(300).nullish() }).nullish(),
  })).max(100).optional().default([]),
});

const botInputSchema = z.object({
  orcaBotId: z.string().min(1).max(200),
  name: z.string().min(1).max(120),
  agent: z.string().max(60).nullish(),
  // 键存在才写入（undefined = 保留；null = 清除）；不安全的 id 一律按 null 入库
  model: z.string().max(160).nullish(),
  effort: z.string().max(40).nullish(),
  specialty: z.string().max(1000).nullish(),
  paused: z.boolean().optional().default(false),
  chatCount: z.number().int().min(0).max(100_000).optional().default(0),
  activeItems: z.array(botItemInputSchema).max(100).optional().default([]),
});

const sessionEntryInputSchema = z.object({
  seq: z.number().int().min(0).max(100_000),
  fingerprint: z.string().max(128).optional(),
  kind: z.enum(["message", "tool_group", "tool"]).default("message"),
  role: z.enum(["user", "assistant"]).default("assistant"),
  content: z.string().max(120_000),
  toolName: z.string().max(120).nullish(),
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
  state: z.enum(["working", "waiting", "blocked", "done", "closed", "inactive"]).optional().default("waiting"),
  isHomeChat: z.boolean().optional().default(false),
  messageCount: z.number().int().min(0).max(100_000).optional(),
  lastAsked: z.string().max(2000).nullish(),
  lastSaid: z.string().max(2000).nullish(),
  lastActivityAt: z.union([z.string().max(60), z.number()]).nullish(),
  /** 当 orca agent read 返回 limited: true（尾部截断切片）时为 true，走重叠锚点合并防止覆盖早期历史 */
  isPartialTail: z.boolean().optional().default(false),
  /** 仅当会话有变更时才上报 entries；省略则保留库中已有轮次 */
  entries: z.array(sessionEntryInputSchema).max(500).optional(),
});

const legacyWorkerInputSchema = z.object({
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
  startedAt: z.string().max(60).nullish(),
  settledAt: z.string().max(60).nullish(),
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
  workers: z.array(legacyWorkerInputSchema).max(1000).optional().default([]),
});

export const bridgeSyncPayloadSchema = z.object({
  bridgeVersion: z.string().max(40).optional(),
  platform: z.string().max(40).optional(),
  syncedAt: z.string().max(60).optional(),
  hosts: z.array(hostSyncInputSchema).min(1, "至少需要上报 1 台主机").max(32),
});

function parseDateSafe(v: string | number | null | undefined, fallback: Date): Date {
  if (v === null || v === undefined || v === "") return fallback;
  const d = typeof v === "number" ? new Date(v) : new Date(v);
  return Number.isNaN(d.getTime()) ? fallback : d;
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

export type LegacyHostSyncInput = z.infer<typeof hostSyncInputSchema>;

/** ingestLegacyHost 实际入参：agents/activeItems 允许 undefined（= 本层未上报，绝不覆盖既有数据）。 */
export type LegacyHostIngestInput = Omit<LegacyHostSyncInput, "agents" | "bots"> & {
  agents?: LegacyHostSyncInput["agents"];
  bots: (Omit<LegacyHostSyncInput["bots"][number], "activeItems"> & { activeItems?: LegacyHostSyncInput["bots"][number]["activeItems"] })[];
};

export type LegacyIngestCounters = {
  hostsUpserted: number;
  reposUpserted: number;
  botsUpserted: number;
  sessionsUpserted: number;
  entriesUpserted: number;
  catalogSnapshotsUpdated: number;
  /** 本次同步由非关闭态翻转为关闭态的既有会话行 id（供同步路由广播实时事件） */
  closedSessionIds?: Set<string>;
  /** 本次同步状态分层（active / inactive / closed）发生变化的既有会话行 id（供同步路由广播实时事件） */
  stateChangedSessionIds?: Set<string>;
};

/** 单台 legacy/v2 主机的幂等投影；v3 ingest 复用同一代码路径维护兼容行。 */
export async function ingestLegacyHost(
  client: DbClient,
  node: { id: string; name: string },
  h: LegacyHostIngestInput,
  now: Date,
  counters: LegacyIngestCounters,
  opts: { bridgeVersion?: string } = {},
): Promise<{ hostId: string; repoIdByOrcaId: Map<string, string>; botIdByOrcaId: Map<string, string> }> {
  const bridgeVersion = opts.bridgeVersion;
  const hostKey = `${node.id}:${h.orcaHostId}`;
  // agents 为 undefined 表示本层未上报（v3 activity/heartbeat），绝不覆盖既有基座清单；数组（含空）为权威快照。
  const agentsProvided = h.agents !== undefined;
  const safeAgents = sanitizeIngestAgentCatalog(h.agents ?? []);
  const agentsSummary = safeAgents.map((a) => ({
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
      ...(agentsProvided ? { agentsJson: JSON.stringify(agentsSummary) } : {}),
      lastSeenAt: now,
    },
  });
  counters.hostsUpserted++;

  // 向后兼容：把基座与模型同步进 OA 现有的 OrcaCatalogSnapshot 表
  if (safeAgents.length > 0) {
    const candidate = {
      version: 1 as const,
      source: {
        host: sanitizeCatalogHost(h.kind === "local" ? node.name : h.name),
        label: `${h.name}（Orca Bridge）`.slice(0, 60),
        platform: h.platform?.slice(0, 20) ?? undefined,
        generator: `oa-orca-bridge/${bridgeVersion ?? "1"}`,
      },
      generatedAt: now.toISOString(),
      defaultAgent: safeAgents.find((a) => a.isDefault)?.id ?? null,
      agents: safeAgents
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
              description: null,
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
      counters.catalogSnapshotsUpdated++;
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
    counters.reposUpserted++;
  }

  // 2. Bots
  const botIdByOrcaId = new Map<string, string>();
  for (const b of h.bots) {
    const botKey = `${hostKey}:${b.orcaBotId}`;
    // activeItems 为 undefined 表示本层未上报权威快照（v3 activity 仅有版本增量），绝不覆盖既有列表。
    const itemsProvided = b.activeItems !== undefined;
    // activeItemsJson 仅存活跃（未关闭）事项摘要，不再存选项；选项统一从 OrcaBotItem.questionJson 读取。
    const items = (b.activeItems ?? [])
      .filter((it) => !isClosedItemStatus(it.status, it.closedAt))
      .map((it) => ({
        uid: it.uid,
        number: it.number ?? null,
        title: redactSecrets(it.title),
        status: it.status,
        gist: redactOptional(it.gist),
        updatedAt: it.updatedAt ?? null,
      }));

    // 更名留痕：脱敏出口靠它在 Bot 更名后仍能认出旧名（旧会话标题 / 旧动态里的名字）
    const prevBot = await client.orcaBot.findUnique({ where: { botKey }, select: { id: true, name: true, modelSwitchCommandId: true } });
    if (prevBot && prevBot.name !== b.name) {
      await audit(client, { entityType: ORCA_BOT_RENAME_AUDIT, entityId: prevBot.id, action: "rename", detail: botRenameAuditDetail(prevBot.name, b.name) });
    }
    // model/effort 键存在才写入（undefined = 保留）；值不过安全校验一律按 null 入库。
    // 切换挂起（modelSwitchCommandId 非空）期间 agent/model/effort 由回执独占，同步快照绝不覆盖。
    const switchPending = !!prevBot?.modelSwitchCommandId;
    const syncModel = b.model === undefined ? undefined : b.model !== null && isSafeBotModelId(b.model) ? b.model : null;
    const syncEffort = b.effort === undefined ? undefined : b.effort !== null && isSafeBotModelEffort(b.effort) ? b.effort : null;
    const botRow = await client.orcaBot.upsert({
      where: { botKey },
      create: {
        botKey,
        hostId: hostRow.id,
        orcaBotId: b.orcaBotId,
        name: b.name,
        agent: b.agent ?? null,
        ...(syncModel !== undefined ? { model: syncModel } : {}),
        ...(syncEffort !== undefined ? { effort: syncEffort } : {}),
        specialty: redactOptional(b.specialty),
        paused: b.paused,
        chatCount: b.chatCount,
        activeItemsJson: JSON.stringify(items),
        roleTag: inferDefaultBotRoleTag(b.name, b.specialty),
        lastSyncedAt: now,
      },
      update: {
        name: b.name,
        ...(switchPending
          ? {}
          : {
              agent: b.agent ?? null,
              ...(syncModel !== undefined ? { model: syncModel } : {}),
              ...(syncEffort !== undefined ? { effort: syncEffort } : {}),
            }),
        specialty: redactOptional(b.specialty),
        paused: b.paused,
        chatCount: b.chatCount,
        ...(itemsProvided ? { activeItemsJson: JSON.stringify(items) } : {}),
        lastSyncedAt: now,
      },
    });
    await ensureOrcaBotVirtualUser(client, botRow);
    // v2 兼容扩展：若携带 version/links，则同步 native OrcaBotItem；普通 v2 快照不受影响。
    for (const it of b.activeItems ?? []) {
      if (it.version === undefined) continue;
      const existingItem = await client.orcaBotItem.findUnique({ where: { botId_uid: { botId: botRow.id, uid: it.uid } } });
      const itemData = {
        botId: botRow.id,
        uid: it.uid,
        number: it.number ?? null,
        title: redactSecrets(it.title),
        description: redactOptional(it.description) ?? null,
        doneMeans: redactOptional(it.doneMeans) ?? null,
        status: it.status,
        questionJson:
          it.question !== null && it.question !== undefined
            ? JSON.stringify(sanitizeOrcaJsonValue(it.question))
            : it.questionText || it.decisions.length > 0
              ? JSON.stringify(
                  sanitizeOrcaJsonValue({
                    ...(it.questionText ? { text: it.questionText } : {}),
                    ...(it.decisions.length > 0 ? { decisions: it.decisions } : {}),
                  }),
                )
              : null,
        waitNote: redactOptional(it.waitNote) ?? null,
        closeNote: redactOptional(it.closeNote) ?? null,
        chatOrcaId: it.chat?.id ?? null,
        chatTitle: redactOptional(it.chat?.title) ?? null,
        version: it.version,
        orcaUpdatedAt: parseDateSafe(it.updatedAt, now),
        closedAt: it.closedAt ? parseDateSafe(it.closedAt, now) : null,
      };
      const itemRow = existingItem
        ? existingItem.version === it.version
          ? existingItem
          : await client.orcaBotItem.update({ where: { id: existingItem.id }, data: itemData })
        : await client.orcaBotItem.create({ data: itemData });
      if (!existingItem || existingItem.version !== it.version) {
        await client.orcaBotItemLink.deleteMany({ where: { itemId: itemRow.id } });
        for (const [position, link] of it.links.entries()) {
          await client.orcaBotItemLink.create({
            data: {
              itemId: itemRow.id,
              kind: link.kind,
              ref: redactSecrets(link.ref),
              title: redactOptional(link.title) ?? null,
              state: link.state ?? null,
              agent: link.agent ?? null,
              executorHostLabel: redactOptional(link.host) ?? null,
              prJson: link.pr ? JSON.stringify({ ...link.pr, url: safeExternalWebUrl(link.pr.url), title: redactOptional(link.pr.title) ?? null }) : null,
              startedAt: link.startedAt ? parseDateSafe(link.startedAt, now) : null,
              settledAt: link.settledAt ? parseDateSafe(link.settledAt, now) : null,
              position,
            },
          });
        }
      }
    }

    botIdByOrcaId.set(b.orcaBotId, botRow.id);
    counters.botsUpserted++;
  }

  // 3. Sessions & Entries（增量：仅当上报了 entries 时更新轮次，且绝不覆盖管理员设置的 sharedProjectId）
  for (const s of dedupeSessionsByOrcaId(h.sessions)) {
    const sessionKey = `${hostKey}:${s.orcaSessionId}`;
    let botId = s.orcaBotId ? (botIdByOrcaId.get(s.orcaBotId) ?? null) : null;
    if (!botId && s.orcaBotId) {
      const existingBot = await client.orcaBot.findFirst({
        where: { hostId: hostRow.id, orcaBotId: s.orcaBotId },
        select: { id: true },
      });
      botId = existingBot?.id ?? null;
    }
    const repoId = s.orcaRepoId ? (repoIdByOrcaId.get(s.orcaRepoId) ?? null) : null;
    const cleanTitle = redactSecrets(s.title?.trim() || "未命名会话").slice(0, 300);
    const cleanAsked = redactOptional(s.lastAsked)?.slice(0, 2000) ?? null;
    const cleanSaid = redactOptional(s.lastSaid)?.slice(0, 2000) ?? null;

    let messageCount =
      s.messageCount !== undefined
        ? s.messageCount
        : s.entries
          ? s.entries.filter((e) => e.kind === "message").length
          : undefined;

    // 防御加固：库中已是 Bot 对话 / 主页会话 / 已归属 Bot / 已有正文的行，
    // 遇到同 orcaSessionId 的「空 workspace_agent」上报时只刷新状态与活跃时间，绝不降级身份、清空 Bot 归属、覆盖标题或反悔已关闭态。
    const existingRow = await client.orcaSession.findUnique({
      where: { sessionKey },
      select: { id: true, sessionKind: true, isHomeChat: true, botId: true, state: true, messageCount: true, isPartialTail: true, lastActivityAt: true },
    });
    // 本次未携带任何新轮次（entries 省略或为空数组，常见于关闭态翻转的轻量上报）：库中已有轮次原样保留，
    // 消息计数与缺口标记（isPartialTail → hasGap）也必须随之保留，严禁被清零 / 抹掉。
    const carriesNoEntries = !s.entries || s.entries.length === 0;
    if (existingRow && carriesNoEntries && !(typeof messageCount === "number" && messageCount > 0)) messageCount = undefined;
    const nextIsPartialTail = existingRow && carriesNoEntries ? existingRow.isPartialTail : s.isPartialTail === true;
    const wasClosed = existingRow ? isHardClosedChatState(existingRow.state) : false;
    const markClosedFlip = (nextState: string) => {
      if (existingRow && !wasClosed && isHardClosedChatState(nextState)) counters.closedSessionIds?.add(existingRow.id);
    };
    const markStateFlip = (nextState: string) => {
      if (existingRow && chatStateTier(existingRow.state) !== chatStateTier(nextState)) counters.stateChangedSessionIds?.add(existingRow.id);
    };
    const lastActivityAt = parseDateSafe(s.lastActivityAt, existingRow?.lastActivityAt ?? now);
    const cleanWorktreeName = s.worktreeName ? sanitizeDisplayName(s.worktreeName, "workspace") : null;
    const cleanBranch = s.branch ? redactSecrets(s.branch.replace(/^refs\/heads\//, "")) : null;
    // Bot 话题的折叠态（inactive / closed）只由权威 Bot 聊天同步（botHome 标签页实况）或用户显式发消息唤醒来改变：
    // 普通工作区 agent 快照（sessionKind !== "bot_chat"）即便上报 working，也绝不把它顶回活跃、不触发状态广播。
    const keepFoldedBotChatState =
      !!existingRow && existingRow.sessionKind === "bot_chat" && s.sessionKind !== "bot_chat" && chatStateTier(existingRow.state) !== "active";
    if (existingRow && isProtectedSessionRow(existingRow) && isEmptyWorkspaceAgentReport(s)) {
      const nextState = keepFoldedBotChatState ? existingRow.state : wasClosed && isIdentityProtectedSessionRow(existingRow) ? "closed" : s.state;
      markClosedFlip(nextState);
      markStateFlip(nextState);
      await client.orcaSession.update({
        where: { id: existingRow.id },
        data: {
          state: nextState,
          ...(repoId ? { repoId } : {}),
          ...(cleanWorktreeName ? { worktreeName: cleanWorktreeName } : {}),
          ...(cleanSaid !== null ? { lastSaid: cleanSaid } : {}),
          ...(lastActivityAt > existingRow.lastActivityAt ? { lastActivityAt } : {}),
        },
      });
      counters.sessionsUpserted++;
      continue;
    }

    const identityProtectedWorkspaceAgent = existingRow && isIdentityProtectedSessionRow(existingRow) && s.sessionKind === "workspace_agent";
    const resolvedBotId = botId ?? (s.orcaBotId === null ? null : existingRow?.botId ?? null);
    const sessionRow = identityProtectedWorkspaceAgent
      ? await client.orcaSession.update({
          where: { id: existingRow.id },
          data: {
            state: keepFoldedBotChatState ? existingRow.state : wasClosed ? "closed" : s.state,
            ...(repoId ? { repoId } : {}),
            ...(cleanWorktreeName ? { worktreeName: cleanWorktreeName } : {}),
            ...(cleanBranch ? { branch: cleanBranch } : {}),
            ...(s.agent ? { agent: s.agent } : {}),
            ...(messageCount !== undefined ? { messageCount } : {}),
            isPartialTail: nextIsPartialTail,
            lastAsked: cleanAsked,
            lastSaid: cleanSaid,
            ...(lastActivityAt > existingRow.lastActivityAt ? { lastActivityAt } : {}),
          },
        })
      : await client.orcaSession.upsert({
          where: { sessionKey },
          create: {
            sessionKey,
            orcaSessionId: s.orcaSessionId,
            sessionKind: s.sessionKind,
            hostId: hostRow.id,
            botId: resolvedBotId,
            repoId,
            worktreeName: cleanWorktreeName,
            branch: cleanBranch,
            agent: s.agent ?? null,
            title: cleanTitle,
            state: s.state,
            isHomeChat: s.isHomeChat,
            messageCount: messageCount ?? 0,
            isPartialTail: nextIsPartialTail,
            lastAsked: cleanAsked,
            lastSaid: cleanSaid,
            lastActivityAt,
          },
          update: {
            sessionKind: s.sessionKind,
            botId: resolvedBotId,
            repoId,
            worktreeName: cleanWorktreeName,
            branch: cleanBranch,
            agent: s.agent ?? null,
            title: cleanTitle,
            state: s.state,
            isHomeChat: s.isHomeChat,
            ...(messageCount !== undefined ? { messageCount } : {}),
            isPartialTail: nextIsPartialTail,
            ...(s.lastAsked !== undefined ? { lastAsked: cleanAsked } : {}),
            ...(s.lastSaid !== undefined ? { lastSaid: cleanSaid } : {}),
            lastActivityAt,
          },
        });
    markClosedFlip(sessionRow.state);
    markStateFlip(sessionRow.state);
    counters.sessionsUpserted++;

    if (s.entries !== undefined) {
      const merged = await mergeSessionEntries(client, sessionRow.id, s.entries, {
        isPartialTail: s.isPartialTail === true,
        fallbackDate: lastActivityAt,
      });
      counters.entriesUpserted += merged.entriesUpserted;
    }
  }
  return { hostId: hostRow.id, repoIdByOrcaId, botIdByOrcaId };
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
  /** 本次同步翻转为关闭态的既有会话行 id；仅供同步路由广播实时事件，不回传给 Bridge */
  closedSessionIds?: string[];
  /** 本次同步状态分层发生变化的既有会话行 id；仅供同步路由广播实时事件，不回传给 Bridge */
  stateChangedSessionIds?: string[];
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

  const counters: LegacyIngestCounters = {
    hostsUpserted: 0,
    reposUpserted: 0,
    botsUpserted: 0,
    sessionsUpserted: 0,
    entriesUpserted: 0,
    catalogSnapshotsUpdated: 0,
    closedSessionIds: new Set<string>(),
    stateChangedSessionIds: new Set<string>(),
  };

  for (const h of payload.hosts) {
    // v3 折叠预过滤：已解析到其他 bridge 实例的环境视角不再重建影子资产；空环境只维护 PeerLink。
    if (h.kind === "environment") {
      const ownerInstance = await client.orcaInstance.findUnique({ where: { nodeId: node.id } });
      if (ownerInstance) {
        const link = await client.orcaPeerLink.findUnique({
          where: { fromInstanceId_environmentId: { fromInstanceId: ownerInstance.id, environmentId: h.orcaHostId } },
          include: { peerInstance: { select: { id: true, authority: true, nodeId: true } } },
        });
        const empty = h.repos.length === 0 && h.bots.length === 0 && h.sessions.length === 0;
        const resolved = link?.peerInstance?.authority === "bridge" && link.peerInstance.nodeId !== node.id;
        if (resolved || empty) {
          await client.orcaPeerLink.upsert({
            where: { fromInstanceId_environmentId: { fromInstanceId: ownerInstance.id, environmentId: h.orcaHostId } },
            create: {
              fromInstanceId: ownerInstance.id,
              environmentId: h.orcaHostId,
              name: h.name,
              reachable: h.online,
              lastProbeAt: now,
              ...(h.online ? { lastReachableAt: now } : {}),
            },
            update: {
              name: h.name,
              reachable: h.online,
              lastProbeAt: now,
              ...(h.online ? { lastReachableAt: now } : {}),
            },
          });
          continue;
        }
      }
    }
    await ingestLegacyHost(client, node, h, now, counters, { bridgeVersion: payload.bridgeVersion });
  }

  await foldLegacyViews(client, { now });

  // v5：新入库 / 历史遗留 Bot 回填 ownerUserId = 节点接入人（仅补缺，绝不覆盖既有归属）
  {
    const ownerRow = await client.orcaBridgeNode.findUnique({ where: { id: node.id }, select: { createdById: true } });
    if (ownerRow?.createdById) {
      await client.orcaBot.updateMany({
        where: { ownerUserId: null, host: { nodeId: node.id } },
        data: { ownerUserId: ownerRow.createdById },
      });
    }
  }

  {
    const nodeBots = await client.orcaBot.findMany({ where: { host: { nodeId: node.id } }, select: { id: true, name: true, roleTag: true } });
    for (const bot of nodeBots) await ensureOrcaBotVirtualUser(client, bot);
  }

  // v2 兼容扩展：部分后期 v2 Bridge 已上报 worker 摘要；仅本机 local 视角参与合成，环境副本不重复计数。
  const localInstance = await client.orcaInstance.findUnique({ where: { nodeId: node.id } });
  if (localInstance) {
    for (const h of payload.hosts) {
      if (h.kind === "local" && h.workers.length > 0) await upsertWorkerReports(client, localInstance.id, h.workers, now);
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
    hostsUpserted: counters.hostsUpserted,
    reposUpserted: counters.reposUpserted,
    botsUpserted: counters.botsUpserted,
    sessionsUpserted: counters.sessionsUpserted,
    entriesUpserted: counters.entriesUpserted,
    catalogSnapshotsUpdated: counters.catalogSnapshotsUpdated,
    syncedAt: now.toISOString(),
    closedSessionIds: [...(counters.closedSessionIds ?? [])],
    stateChangedSessionIds: [...(counters.stateChangedSessionIds ?? [])],
  };
}
