/**
 * Hermes 一键配对同步（服务端核心逻辑，不依赖 next/*，供 API Route、Server Action 与测试共用）。
 *
 * 安全设计：
 * - 配对令牌 hpair_ + 256 bit 随机数；数据库只保存 SHA-256 哈希与末 4 位，明文只在签发当次返回给签发人；
 * - 短期有效（15 分钟），绑定目标 Hermes 连接与签发人：使用时重新校验签发人仍可管理该连接
 *   （系统级连接需 settings:ai；个人连接只有创建者本人，超级管理员同样不能操作他人的个人连接）；
 * - GET 拉取脚本与 POST plan（--dry-run）都不消耗令牌；POST sync 在事务内用条件 UPDATE 原子消费，并发 / 重放只有一个成功；
 * - OA 侧已有 MCP 连接密钥（无论启用还是停用）的 profile 绝不覆写或轮换；缺失的才签发每 profile 一把的新密钥；
 * - 审计日志与弹窗摘要只含 profile 名称与脱敏末 4 位，绝不记录 API_SERVER_KEY、OA_MCP_KEY 或令牌明文。
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AiProvider } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { hashInboundToken, parseBearer, verifyInboundToken } from "@/lib/im/webhook-crypto";
import { publicBaseUrl } from "@/lib/im/webhook-outbound";
import { audit } from "@/lib/services/notify";
import { canBindAgentProvider, canManageProvider, requireManageableProvider, type AiActor } from "./admin";
import { isDefaultHermesProfile, validateHermesProfileName } from "./hermes";
import {
  ensureProfileChat,
  HERMES_AUTO_AGENT_VISIBILITIES,
  pickDefaultAgentName,
  resolveAutoAgentVisibility,
  takenAgentNames,
  type HermesAutoAgentVisibility,
  type ProfileChatResult,
} from "./hermes-chat";
import { visibleProfileAgents } from "./hermes-profile-agents";
import { buildHermesPairCommand, buildHermesPairScript, buildHermesPairScriptPreview, isLoopbackBaseUrl, maskPairToken } from "./hermes-pair-script";
import { MCP_KEY_PREFIX, mcpEndpoint } from "./mcp";
import { hitRateLimit } from "./rate-limit";
import { decryptApiKey, encryptApiKey, maskApiKey, maskStoredApiKey } from "./secret";
import { AI_SYSTEM_PROVIDER_ADMIN_ONLY, AI_VISIBILITY_LABELS, HERMES_DEFAULT_MODEL, MCP_KEY_ENV, MCP_SERVER_NAME, providerAuditDetail } from "./shared";
import { canManageSharedAi, canUseAi, loadAiViewer, type AiViewer } from "./visibility";

export const HERMES_PAIR_TOKEN_PREFIX = "hpair_";
export const HERMES_PAIR_TTL_MS = 15 * 60_000;
export const HERMES_PAIR_SCRIPT_BASE_PATH = "/api/ai/hermes/pair";
export const HERMES_PAIR_SYNC_PATH = "/api/ai/hermes/pair/sync";
export const HERMES_PAIR_PLAN_PATH = "/api/ai/hermes/pair/plan";
const AUTH_FAIL_RATE_PER_MINUTE = 30;
const SCRIPT_GET_RATE_PER_MINUTE = 60;
const MAX_PROFILES = 100;

export const createHermesPairTokenSchema = z.object({
  providerId: z.string().min(1, "缺少 Hermes 连接 ID"),
  autoGenerateKeys: z.boolean().default(true),
  syncMcp: z.boolean().default(true),
  hermesDir: z
    .string()
    .max(500, "目录路径不能超过 500 字符")
    .nullish()
    .transform((v) => v?.trim() || null)
    .refine((v) => !v || !/[\r\n\0]/.test(v), "Hermes 目录不能包含换行符")
    .refine((v) => !v || v.startsWith("/") || v.startsWith("~"), "Hermes 目录请填写绝对路径，例如 /vol1/1000/docker/hermes/data"),
  /** 同步后为尚无（签发人可见）助手的已启用 profile 自动创建默认助手，并为签发人建立私聊 */
  autoCreateAgents: z.boolean().default(true),
  /** 自动创建的助手可见范围：个人连接只能 PRIVATE；ALL 仅限系统级连接（签发时与同步时都会校验） */
  defaultAgentVisibility: z.enum(HERMES_AUTO_AGENT_VISIBILITIES).default("PRIVATE"),
  /** 重新生成：同时作废本人此前为该连接签发、尚未使用的令牌 */
  revokePrevious: z.boolean().optional().default(false),
});

export type CreateHermesPairTokenInput = z.output<typeof createHermesPairTokenSchema>;

const reportedProfileSchema = z.object({
  name: z.string().max(80),
  apiKey: z.string().max(1000).nullish(),
  apiKeyGenerated: z.boolean().optional(),
  modelName: z.string().max(200).nullish(),
  hasLocalMcpKey: z.boolean().optional(),
});

export const hermesPairSyncPayloadSchema = z.object({
  hermesDir: z.string().max(500).nullish(),
  profiles: z.array(reportedProfileSchema).min(1, "没有上报任何 profile").max(MAX_PROFILES, `单次最多同步 ${MAX_PROFILES} 个 profile`),
  /** 脚本加了 --no-mcp 时为 false：本次不配置 MCP */
  syncMcp: z.boolean().optional(),
});

export const hermesPairPlanPayloadSchema = z.object({
  profiles: z.array(z.object({ name: z.string().max(80) })).min(1, "没有上报任何 profile").max(MAX_PROFILES),
  syncMcp: z.boolean().optional(),
});

export type HermesPairMcpAction = "issued" | "kept_existing" | "kept_disabled" | "skipped";

export type HermesPairSyncProfileSummary = {
  name: string;
  action: "created" | "updated";
  hasApiKey: boolean;
  apiKeyGenerated: boolean;
  apiKeyChanged: boolean;
  apiKeyMask: string | null;
  mcpAction: HermesPairMcpAction;
  mcpKeyMask: string | null;
  /** OA 保留了已有 MCP 密钥，但 Hermes 本地 .env 里没有 OA_MCP_KEY：需要在「Hermes 接入」页轮换后手动配置 */
  localMcpKeyMissing: boolean;
};

/** 每个 profile 的默认助手处理结果；conversationId 只给签发人本人（用于「去聊天」），界面不展示 */
export type HermesPairAgentSummary = ProfileChatResult;

export type HermesPairSyncSummary = {
  syncedAt: string;
  hermesDir: string | null;
  createdProfiles: string[];
  updatedProfiles: string[];
  skippedProfiles: { name: string; reason: string }[];
  apiKeysGenerated: string[];
  mcpIssued: string[];
  mcpKeptExisting: string[];
  mcpKeptDisabled: string[];
  mcpSkipped: string[];
  /** 本次有 .env 变更（新生成 API_SERVER_KEY 或写入 OA_MCP_KEY），需要重启 Hermes 生效 */
  restartRequired: boolean;
  profiles: HermesPairSyncProfileSummary[];
  /** 以下为自动建助手结果；旧版本的摘要没有这些字段 */
  autoCreateAgents?: boolean;
  agentVisibility?: HermesAutoAgentVisibility;
  agentsCreated?: string[];
  agentsReused?: string[];
  agents?: HermesPairAgentSummary[];
};

export type IssuedHermesPairToken = {
  tokenId: string;
  tokenHint: string;
  connectionId: string;
  connectionName: string;
  autoGenerateKeys: boolean;
  syncMcp: boolean;
  hermesDir: string | null;
  autoCreateAgents: boolean;
  defaultAgentVisibility: HermesAutoAgentVisibility;
  expiresAt: string;
  /** 服务器当前时间：前端据此校正倒计时，避免本机时钟偏差 */
  serverNow: string;
  publicBaseUrl: string;
  isLoopback: boolean;
  /** 含令牌明文，仅用于复制；界面展示用 commandMasked */
  command: string;
  dryRunCommand: string;
  commandMasked: string;
  /** 与真实脚本一致，令牌替换为占位符 */
  scriptPreview: string;
};

export type HermesPairTokenStatus = {
  tokenId: string;
  connectionId: string;
  connectionName: string;
  status: "pending" | "consumed" | "revoked" | "expired";
  tokenHint: string;
  expiresAt: string;
  serverNow: string;
  consumedAt: string | null;
  revokedAt: string | null;
  summary: HermesPairSyncSummary | null;
};

const newPairToken = () => HERMES_PAIR_TOKEN_PREFIX + randomBytes(32).toString("base64url");
const newMcpKey = () => MCP_KEY_PREFIX + randomBytes(32).toString("base64url");

async function requireManageableHermesConnection(client: DbClient, actor: AiActor, providerId: string): Promise<AiProvider> {
  const provider = await requireManageableProvider(client, actor, providerId);
  if (provider.kind !== "HERMES") throw new Error("该服务不是 Hermes 连接");
  return provider;
}

function pairUrls(token: string) {
  const base = publicBaseUrl();
  return {
    base,
    scriptUrl: `${base}${HERMES_PAIR_SCRIPT_BASE_PATH}/${encodeURIComponent(token)}`,
    syncUrl: `${base}${HERMES_PAIR_SYNC_PATH}`,
    planUrl: `${base}${HERMES_PAIR_PLAN_PATH}`,
    isLoopback: isLoopbackBaseUrl(base),
  };
}

function parseSummary(raw: string | null | undefined): HermesPairSyncSummary | null {
  if (!raw) return null;
  try {
    return JSON.parse(raw) as HermesPairSyncSummary;
  } catch {
    return null;
  }
}

/** 签发一次性配对令牌：只保存哈希；revokePrevious 时作废本人此前为该连接签发的未使用令牌 */
export async function issueHermesPairToken(client: DbClient, actor: AiActor, input: CreateHermesPairTokenInput, now = new Date()): Promise<IssuedHermesPairToken> {
  const provider = await requireManageableHermesConnection(client, actor, input.providerId);
  if (input.defaultAgentVisibility === "ALL" && (provider.scope !== "SYSTEM" || !canManageSharedAi(actor))) {
    throw new Error("个人 Hermes 连接只能创建仅自己可见的助手，不能设为全员可用");
  }
  if (input.revokePrevious) {
    await client.aiHermesPairToken.updateMany({
      where: { providerId: provider.id, createdById: actor.id, consumedAt: null, revokedAt: null },
      data: { revokedAt: now },
    });
  }
  const token = newPairToken();
  const tokenHint = token.slice(-4);
  const row = await client.aiHermesPairToken.create({
    data: {
      providerId: provider.id,
      tokenHash: hashInboundToken(token),
      tokenHint,
      autoGenerateKeys: input.autoGenerateKeys,
      syncMcp: input.syncMcp,
      hermesDir: input.hermesDir,
      autoCreateAgents: input.autoCreateAgents,
      defaultAgentVisibility: input.defaultAgentVisibility,
      createdById: actor.id,
      expiresAt: new Date(now.getTime() + HERMES_PAIR_TTL_MS),
    },
  });
  // 过期 7 天以上的历史令牌顺手清理（只剩哈希，留着没有用处）
  await client.aiHermesPairToken.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 7 * 86_400_000) } } }).catch(() => undefined);

  const opts = [
    input.autoGenerateKeys ? "自动补全 API_SERVER_KEY" : "不自动补全 Key",
    input.syncMcp ? "双向配置 MCP" : "不配置 MCP",
    input.hermesDir ? "指定目录" : "自动探测目录",
    input.autoCreateAgents ? `自动建助手（${AI_VISIBILITY_LABELS[input.defaultAgentVisibility]}）` : "不自动建助手",
  ];
  await audit(client, {
    entityType: "ai_hermes_pair",
    entityId: provider.id,
    action: "issue_token",
    detail: `${providerAuditDetail(provider)}（令牌 ••••${tokenHint}，${opts.join("、")}）`,
    userId: actor.id,
  });

  const { base, scriptUrl, syncUrl, planUrl, isLoopback } = pairUrls(token);
  const maskedUrl = scriptUrl.replace(encodeURIComponent(token), maskPairToken(token));
  return {
    tokenId: row.id,
    tokenHint,
    connectionId: provider.id,
    connectionName: provider.name,
    autoGenerateKeys: row.autoGenerateKeys,
    syncMcp: row.syncMcp,
    hermesDir: row.hermesDir,
    autoCreateAgents: row.autoCreateAgents,
    defaultAgentVisibility: row.defaultAgentVisibility === "ALL" ? "ALL" : "PRIVATE",
    expiresAt: row.expiresAt.toISOString(),
    serverNow: now.toISOString(),
    publicBaseUrl: base,
    isLoopback,
    command: buildHermesPairCommand(scriptUrl),
    dryRunCommand: buildHermesPairCommand(scriptUrl, ["--dry-run"]),
    commandMasked: buildHermesPairCommand(maskedUrl),
    scriptPreview: buildHermesPairScriptPreview({
      syncUrl,
      planUrl,
      connectionName: provider.name,
      autoGenerateKeys: row.autoGenerateKeys,
      syncMcp: row.syncMcp,
      defaultHermesDir: row.hermesDir,
    }),
  };
}

async function requireManageablePairToken(client: DbClient, actor: AiActor, tokenId: string) {
  const row = await client.aiHermesPairToken.findUnique({ where: { id: tokenId }, include: { provider: true } });
  if (!row || row.provider.kind !== "HERMES" || !canManageProvider(row.provider, actor)) throw new Error("配对令牌不存在或无权访问");
  return row;
}

/** 弹窗轮询 / 手动刷新：不含令牌与任何密钥 */
export async function getHermesPairTokenStatus(client: DbClient, actor: AiActor, tokenId: string, now = new Date()): Promise<HermesPairTokenStatus> {
  const row = await requireManageablePairToken(client, actor, tokenId);
  const status: HermesPairTokenStatus["status"] = row.consumedAt ? "consumed" : row.revokedAt ? "revoked" : row.expiresAt <= now ? "expired" : "pending";
  return {
    tokenId: row.id,
    connectionId: row.providerId,
    connectionName: row.provider.name,
    status,
    tokenHint: row.tokenHint,
    expiresAt: row.expiresAt.toISOString(),
    serverNow: now.toISOString(),
    consumedAt: row.consumedAt?.toISOString() ?? null,
    revokedAt: row.revokedAt?.toISOString() ?? null,
    summary: status === "consumed" ? summaryFor(parseSummary(row.resultSummary), actor.id === row.createdById) : null,
  };
}

/** 私聊会话属于签发人：其他能管理该连接的管理员看到的摘要里去掉会话 ID 与私有助手的名字 */
function summaryFor(summary: HermesPairSyncSummary | null, isIssuer: boolean): HermesPairSyncSummary | null {
  if (!summary?.agents || isIssuer) return summary;
  return {
    ...summary,
    agents: summary.agents.map((a) => ({ ...a, conversationId: null, agentName: a.visibility === "PRIVATE" ? null : a.agentName })),
  };
}

/** 手动作废尚未使用的令牌（已使用的不可作废，返回 alreadyConsumed） */
export async function revokeHermesPairToken(client: DbClient, actor: AiActor, tokenId: string, now = new Date()): Promise<{ revoked: boolean; alreadyConsumed: boolean }> {
  const row = await requireManageablePairToken(client, actor, tokenId);
  const updated = await client.aiHermesPairToken.updateMany({ where: { id: row.id, consumedAt: null, revokedAt: null }, data: { revokedAt: now } });
  if (updated.count === 1) {
    await audit(client, {
      entityType: "ai_hermes_pair",
      entityId: row.providerId,
      action: "revoke_token",
      detail: `${providerAuditDetail(row.provider)}（令牌 ••••${row.tokenHint}）`,
      userId: actor.id,
    });
    return { revoked: true, alreadyConsumed: false };
  }
  const latest = await client.aiHermesPairToken.findUnique({ where: { id: row.id }, select: { consumedAt: true } });
  return { revoked: false, alreadyConsumed: !!latest?.consumedAt };
}

// ── 脚本直接调用的 HTTP 接口（不依赖浏览器 Cookie，proxy.ts 已放行 /api/ai/hermes/pair） ──

function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "local";
}

const NO_STORE = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };

function jsonResponse(status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", ...NO_STORE, ...headers } });
}

function textResponse(status: number, body: string, contentType = "text/plain; charset=utf-8", headers: Record<string, string> = {}) {
  return new Response(body, { status, headers: { "Content-Type": contentType, ...NO_STORE, ...headers } });
}

/**
 * 令牌无效时下发一段只打印中文原因并 exit 1 的脚本。HTTP 状态必须是 200：`curl -f` 遇到 4xx 会丢弃响应体，
 * bash 读到空输入后以 0 退出，用户只会看到「returned error: 409」。真实状态放在 X-OA-Pair-Status 里。
 */
const scriptError = (status: number, message: string, headers: Record<string, string> = {}) =>
  textResponse(200, `echo ${JSON.stringify(`错误：${message}`)} >&2; exit 1\n`, "text/x-shellscript; charset=utf-8", { "X-OA-Pair-Status": String(status), ...headers });

const isTokenShape = (t: string | null | undefined): t is string => typeof t === "string" && t.startsWith(HERMES_PAIR_TOKEN_PREFIX) && t.length >= 40 && t.length <= 120;

type PairCheck =
  | { ok: true; row: NonNullable<Awaited<ReturnType<typeof findPairToken>>>; token: string; creator: AiViewer }
  | { ok: false; status: number; error: string };

function findPairToken(client: DbClient, tokenHash: string) {
  return client.aiHermesPairToken.findUnique({ where: { tokenHash }, include: { provider: true } });
}

async function checkPairToken(client: DbClient, raw: string | null | undefined, now: Date): Promise<PairCheck> {
  if (!isTokenShape(raw)) return { ok: false, status: 401, error: "配对令牌无效" };
  const row = await findPairToken(client, hashInboundToken(raw));
  if (!row || !verifyInboundToken(raw, row.tokenHash) || row.provider.kind !== "HERMES") return { ok: false, status: 401, error: "配对令牌无效" };
  if (row.consumedAt) return { ok: false, status: 409, error: "配对令牌已使用（一次性有效），请在 OA 中重新生成" };
  if (row.revokedAt) return { ok: false, status: 410, error: "配对令牌已作废，请在 OA 中重新生成" };
  if (row.expiresAt <= now) return { ok: false, status: 410, error: "配对令牌已过期，请在 OA 中重新生成" };
  const creator = await loadAiViewer(client, row.createdById);
  if (!creator || !canManageProvider(row.provider, creator)) return { ok: false, status: 403, error: "签发人已无权管理该 Hermes 连接" };
  return { ok: true, row, token: raw, creator };
}

/** 只对「令牌格式不对 / 不存在」计入失败限流（防暴力猜测），过期 / 已使用属于正常的用户操作 */
function failLimited(check: { status: number }, ip: string, now: Date) {
  return check.status === 401 && hitRateLimit(`hermes-pair-fail:${ip}`, AUTH_FAIL_RATE_PER_MINUTE, 60_000, now.getTime());
}

type NormalizedProfile = { name: string; apiKey: string | null; apiKeyGenerated: boolean; modelName: string | null; hasLocalMcpKey: boolean };

/** profile 名称沿用 hermes.ts 规则（规范化、过滤保留别名与非法名称）并去重；不合法的进入 skipped */
export function normalizeReportedProfiles(items: z.output<typeof reportedProfileSchema>[] | { name: string }[]) {
  const valid = new Map<string, NormalizedProfile>();
  const skipped: { name: string; reason: string }[] = [];
  for (const item of items as z.output<typeof reportedProfileSchema>[]) {
    let name: string;
    try {
      name = validateHermesProfileName(item.name);
    } catch (e) {
      skipped.push({ name: item.name.slice(0, 80), reason: e instanceof Error ? e.message : "profile 名称不合法" });
      continue;
    }
    if (valid.has(name)) {
      skipped.push({ name: item.name.slice(0, 80), reason: "与其他 profile 重名" });
      continue;
    }
    const apiKey = item.apiKey?.trim() || null;
    if (apiKey && /[\s]/.test(apiKey)) {
      skipped.push({ name, reason: "API_SERVER_KEY 含空白字符，请检查 .env" });
      continue;
    }
    valid.set(name, {
      name,
      apiKey,
      apiKeyGenerated: !!item.apiKeyGenerated && !!apiKey,
      modelName: item.modelName?.trim() || null,
      hasLocalMcpKey: !!item.hasLocalMcpKey,
    });
  }
  return { profiles: [...valid.values()], skipped };
}

async function readJson(req: Request): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    return { ok: true, body: await req.json() };
  } catch {
    return { ok: false };
  }
}

/** GET /api/ai/hermes/pair/[token]：返回 bash 同步脚本；不消耗令牌（可多次拉取、先 --dry-run 预检） */
export async function handleHermesPairScriptGet(req: Request, rawToken: string, client: DbClient, now = new Date()): Promise<Response> {
  const ip = clientIp(req);
  if (hitRateLimit(`hermes-pair-get:${ip}`, SCRIPT_GET_RATE_PER_MINUTE, 60_000, now.getTime())) {
    return scriptError(429, "请求过于频繁，请稍后重试", { "Retry-After": "60" });
  }
  let token = rawToken;
  try {
    token = decodeURIComponent(rawToken);
  } catch {}
  const check = await checkPairToken(client, token.trim(), now);
  if (!check.ok) {
    if (failLimited(check, ip, now)) return scriptError(429, "无效请求过多，请稍后重试", { "Retry-After": "60" });
    return scriptError(check.status, check.error);
  }
  const { syncUrl, planUrl } = pairUrls(check.token);
  const script = buildHermesPairScript({
    syncUrl,
    planUrl,
    token: check.token,
    connectionName: check.row.provider.name,
    autoGenerateKeys: check.row.autoGenerateKeys,
    syncMcp: check.row.syncMcp,
    defaultHermesDir: check.row.hermesDir,
  });
  return textResponse(200, script, "text/x-shellscript; charset=utf-8");
}

async function authorizePost(req: Request, client: DbClient, now: Date): Promise<PairCheck | { ok: false; response: Response }> {
  const ip = clientIp(req);
  const check = await checkPairToken(client, parseBearer(req.headers.get("authorization")), now);
  if (!check.ok && failLimited(check, ip, now)) return { ok: false, response: jsonResponse(429, { ok: false, error: "请求过于频繁，请稍后重试" }, { "Retry-After": "60" }) };
  return check;
}

type PairRow = NonNullable<Awaited<ReturnType<typeof findPairToken>>>;

/** 自动建助手的前置条件：返回跳过原因，null 表示可以创建或沿用 */
function agentSkipReason(row: PairRow, creator: AiViewer, profileEnabled: boolean): string | null {
  if (!canUseAi(creator)) return "签发人没有 AI 助手使用权限（ai:use），未创建助手";
  if (!row.provider.enabled) return "Hermes 连接已停用，未创建助手";
  if (!profileEnabled) return "profile 已停用，未创建助手";
  return null;
}

export type HermesPairAgentPlan = { action: "create" | "reuse" | "skip"; agentName: string | null; reason: string | null };

/** --dry-run 预览：哪些 profile 会新建默认助手（含拟用名称）、哪些沿用已有助手；只读 */
async function planAgents(client: DbClient, row: PairRow, creator: AiViewer, names: string[]): Promise<Map<string, HermesPairAgentPlan>> {
  const out = new Map<string, HermesPairAgentPlan>();
  const profiles = await client.aiHermesProfile.findMany({ where: { providerId: row.providerId, name: { in: names } }, select: { id: true, name: true, enabled: true } });
  const byName = new Map(profiles.map((p) => [p.name, p]));
  const agents = await visibleProfileAgents(client, creator, profiles.map((p) => p.id));
  const taken = await takenAgentNames(client, creator);
  for (const name of names) {
    const profile = byName.get(name);
    const skip = agentSkipReason(row, creator, profile ? profile.enabled : true);
    const pick = profile ? agents.get(profile.id)?.[0] : undefined;
    if (skip) out.set(name, { action: "skip", agentName: null, reason: skip });
    else if (pick) out.set(name, { action: "reuse", agentName: pick.name, reason: pick.enabled ? null : "助手已停用，不会建立聊天框" });
    else if (!canBindAgentProvider(row.provider, creator)) out.set(name, { action: "skip", agentName: null, reason: AI_SYSTEM_PROVIDER_ADMIN_ONLY });
    else out.set(name, { action: "create", agentName: pickDefaultAgentName(row.provider.name, name, taken), reason: null });
  }
  return out;
}

/**
 * POST /api/ai/hermes/pair/plan（--dry-run）：只上报 profile 名称，返回将新增 / 更新哪些 profile、各自的 MCP 处理方式，
 * 以及开启自动建助手时每个 profile 将新建还是沿用助手。不消耗令牌、不写数据库、不接收任何 Key。
 */
export async function handleHermesPairPlanPost(req: Request, client: DbClient, now = new Date()): Promise<Response> {
  const check = await authorizePost(req, client, now);
  if (!check.ok) return "response" in check ? check.response : jsonResponse(check.status, { ok: false, error: check.error });
  const body = await readJson(req);
  if (!body.ok) return jsonResponse(400, { ok: false, error: "请求体不是有效的 JSON" });
  const parsed = hermesPairPlanPayloadSchema.safeParse(body.body);
  if (!parsed.success) return jsonResponse(400, { ok: false, error: parsed.error.issues[0]?.message || "参数校验失败" });
  const { profiles, skipped } = normalizeReportedProfiles(parsed.data.profiles);
  const syncMcp = check.row.syncMcp && parsed.data.syncMcp !== false;
  const existing = await client.aiHermesProfile.findMany({
    where: { providerId: check.row.providerId, name: { in: profiles.map((p) => p.name) } },
    select: { name: true, mcpCredential: { select: { enabled: true } } },
  });
  const byName = new Map(existing.map((p) => [p.name, p]));
  const agentPlan = check.row.autoCreateAgents ? await planAgents(client, check.row, check.creator, profiles.map((p) => p.name)) : null;
  return jsonResponse(200, {
    ok: true,
    connectionName: check.row.provider.name,
    syncMcp,
    autoCreateAgents: check.row.autoCreateAgents,
    agentVisibility: resolveAutoAgentVisibility(check.row.provider, check.creator, check.row.defaultAgentVisibility),
    expiresAt: check.row.expiresAt.toISOString(),
    profiles: profiles.map((p) => {
      const row = byName.get(p.name);
      const cred = row?.mcpCredential;
      const mcp = !syncMcp ? "skip" : !cred ? "issue" : cred.enabled ? "keep_existing" : "keep_disabled";
      const agent = agentPlan?.get(p.name);
      return agent ? { name: p.name, exists: !!row, mcp, agent } : { name: p.name, exists: !!row, mcp };
    }),
    skippedProfiles: skipped,
  });
}

class ClaimLost extends Error {}

/** AUTH_SECRET 变更后旧密文无法解密：视为「不同」，直接用上报的新 Key 覆盖 */
function storedKey(cipher: string | null): string | null {
  try {
    return decryptApiKey(cipher);
  } catch {
    return null;
  }
}

/**
 * POST /api/ai/hermes/pair/sync：校验并原子消费令牌，upsert 上报的 profile（保留 baseUrlOverride、启用状态），
 * 加密保存 API_SERVER_KEY；按需为没有 MCP 连接密钥的 profile 签发新密钥，明文只出现在本次响应里交给脚本写入 Hermes。
 */
export async function handleHermesPairSyncPost(req: Request, client: DbClient, now = new Date()): Promise<Response> {
  const check = await authorizePost(req, client, now);
  if (!check.ok) return "response" in check ? check.response : jsonResponse(check.status, { ok: false, error: check.error });
  const body = await readJson(req);
  if (!body.ok) return jsonResponse(400, { ok: false, error: "请求体不是有效的 JSON" });
  const parsed = hermesPairSyncPayloadSchema.safeParse(body.body);
  if (!parsed.success) return jsonResponse(400, { ok: false, error: parsed.error.issues[0]?.message || "同步参数校验失败" });
  const { profiles, skipped } = normalizeReportedProfiles(parsed.data.profiles);
  if (!profiles.length) return jsonResponse(400, { ok: false, error: skipped[0]?.reason || "没有可同步的有效 profile", skippedProfiles: skipped });

  const { row } = check;
  const syncMcp = row.syncMcp && parsed.data.syncMcp !== false;
  try {
    // 自动建助手会给每个 profile 多出数次写入：放宽交互式事务默认的 5 秒超时
    const result = await client.$transaction(async (tx) => {
      // 条件 UPDATE 原子消费：并发 / 重放的请求中只有一个 count === 1；其余事务内的写入随异常一起回滚
      const claimed = await tx.aiHermesPairToken.updateMany({
        where: { id: row.id, consumedAt: null, revokedAt: null, expiresAt: { gt: now } },
        data: { consumedAt: now },
      });
      if (claimed.count !== 1) throw new ClaimLost();

      const summary: HermesPairSyncSummary = {
        syncedAt: now.toISOString(),
        hermesDir: parsed.data.hermesDir?.trim().slice(0, 500) || row.hermesDir || null,
        createdProfiles: [],
        updatedProfiles: [],
        skippedProfiles: skipped,
        apiKeysGenerated: [],
        mcpIssued: [],
        mcpKeptExisting: [],
        mcpKeptDisabled: [],
        mcpSkipped: [],
        restartRequired: false,
        profiles: [],
      };
      const mcpConfigs: { profileName: string; action: HermesPairMcpAction; mcpKey?: string; keyMask: string | null }[] = [];
      const synced: { id: string; name: string; enabled: boolean }[] = [];

      for (const item of profiles) {
        const existing = await tx.aiHermesProfile.findUnique({
          where: { providerId_name: { providerId: row.providerId, name: item.name } },
          include: { mcpCredential: true },
        });
        let saved;
        let apiKeyChanged = false;
        if (existing) {
          // 只更新 Key 与模型名：baseUrlOverride、启用状态等 OA 侧设置保持不变；未上报 Key 时也不清空已有 Key
          apiKeyChanged = !!item.apiKey && storedKey(existing.apiKeyEncrypted) !== item.apiKey;
          const data = { ...(apiKeyChanged ? { apiKeyEncrypted: encryptApiKey(item.apiKey!) } : {}), ...(item.modelName ? { modelName: item.modelName } : {}) };
          saved = Object.keys(data).length ? await tx.aiHermesProfile.update({ where: { id: existing.id }, data }) : existing;
          summary.updatedProfiles.push(item.name);
        } else {
          apiKeyChanged = !!item.apiKey;
          saved = await tx.aiHermesProfile.create({
            data: {
              providerId: row.providerId,
              name: item.name,
              apiKeyEncrypted: item.apiKey ? encryptApiKey(item.apiKey) : null,
              baseUrlOverride: null,
              modelName: item.modelName || (isDefaultHermesProfile(item.name) ? HERMES_DEFAULT_MODEL : item.name),
              enabled: true,
            },
          });
          summary.createdProfiles.push(item.name);
        }
        synced.push({ id: saved.id, name: item.name, enabled: saved.enabled });
        if (item.apiKeyGenerated) {
          summary.apiKeysGenerated.push(item.name);
          summary.restartRequired = true;
        }

        let mcpAction: HermesPairMcpAction = "skipped";
        let mcpKeyMask: string | null = null;
        const cred = existing?.mcpCredential ?? null;
        if (!syncMcp) {
          summary.mcpSkipped.push(item.name);
        } else if (!cred) {
          const key = newMcpKey();
          const hint = key.slice(-4);
          await tx.aiMcpCredential.create({
            data: { providerId: row.providerId, profileId: saved.id, tokenHash: hashInboundToken(key), tokenHint: hint, enabled: true, createdById: row.createdById, lastUsedAt: null },
          });
          mcpAction = "issued";
          mcpKeyMask = `••••${hint}`;
          summary.mcpIssued.push(item.name);
          summary.restartRequired = true;
          mcpConfigs.push({ profileName: item.name, action: mcpAction, mcpKey: key, keyMask: mcpKeyMask });
        } else {
          // 已有密钥（启用或被管理员停用）一律保持原状，不覆写、不轮换、不私自重新启用
          mcpAction = cred.enabled ? "kept_existing" : "kept_disabled";
          mcpKeyMask = `••••${cred.tokenHint}`;
          (cred.enabled ? summary.mcpKeptExisting : summary.mcpKeptDisabled).push(item.name);
        }
        if (mcpAction !== "issued") mcpConfigs.push({ profileName: item.name, action: mcpAction, keyMask: mcpKeyMask });

        summary.profiles.push({
          name: item.name,
          action: existing ? "updated" : "created",
          hasApiKey: !!saved.apiKeyEncrypted,
          apiKeyGenerated: item.apiKeyGenerated,
          apiKeyChanged,
          apiKeyMask: item.apiKey ? maskApiKey(item.apiKey) : maskStoredApiKey(saved.apiKeyEncrypted),
          mcpAction,
          mcpKeyMask,
          localMcpKeyMissing: mcpAction === "kept_existing" && !item.hasLocalMcpKey,
        });
      }

      if (row.autoCreateAgents) {
        // 与 profile 写入同一事务：任何一步失败都整体回滚、令牌不消耗，重跑结果一致
        const visibility = resolveAutoAgentVisibility(row.provider, check.creator, row.defaultAgentVisibility);
        Object.assign(summary, { autoCreateAgents: true, agentVisibility: visibility, agentsCreated: [], agentsReused: [], agents: [] });
        const existingAgents = await visibleProfileAgents(tx, check.creator, synced.map((p) => p.id));
        const taken = await takenAgentNames(tx, check.creator);
        for (const p of synced) {
          const skip = agentSkipReason(row, check.creator, p.enabled);
          const r: ProfileChatResult = skip
            ? { profileName: p.name, status: "skipped", agentName: null, visibility: null, conversationId: null, dmCreated: false, reason: skip }
            : await ensureProfileChat(tx, check.creator, {
                profile: { id: p.id, name: p.name, enabled: p.enabled, provider: row.provider },
                visibility,
                existing: existingAgents.get(p.id) ?? [],
                taken,
                auditSource: "一键同步自动创建",
              });
          summary.agents!.push(r);
          if (r.status === "created") summary.agentsCreated!.push(p.name);
          if (r.status === "reused") summary.agentsReused!.push(p.name);
        }
      }

      await tx.aiHermesPairToken.update({ where: { id: row.id }, data: { resultSummary: JSON.stringify(summary) } });

      const parts = [
        summary.createdProfiles.length ? `新增 ${summary.createdProfiles.join("、")}` : "",
        summary.updatedProfiles.length ? `更新 ${summary.updatedProfiles.join("、")}` : "",
        summary.apiKeysGenerated.length ? `生成 API_SERVER_KEY：${summary.apiKeysGenerated.join("、")}` : "",
        summary.mcpIssued.length ? `MCP 新签发：${summary.mcpIssued.join("、")}` : "",
        summary.mcpKeptExisting.length ? `MCP 保留已有：${summary.mcpKeptExisting.join("、")}` : "",
        summary.mcpKeptDisabled.length ? `MCP 保持停用：${summary.mcpKeptDisabled.join("、")}` : "",
        syncMcp ? "" : "未配置 MCP",
        summary.agentsCreated?.length ? `自动新建助手：${summary.agentsCreated.join("、")}` : "",
        summary.agentsReused?.length ? `沿用已有助手：${summary.agentsReused.length} 个` : "",
        summary.agents?.some((a) => a.dmCreated) ? `为签发人新建聊天框 ${summary.agents.filter((a) => a.dmCreated).length} 个` : "",
        skipped.length ? `跳过 ${skipped.length} 个不合法名称` : "",
      ].filter(Boolean);
      await audit(tx, {
        entityType: "ai_hermes_pair",
        entityId: row.providerId,
        action: "sync",
        detail: `${providerAuditDetail(row.provider)}（令牌 ••••${row.tokenHint}）：${parts.join("；")}`.slice(0, 2000),
        userId: row.createdById,
      });
      for (const name of summary.mcpIssued) {
        await audit(tx, { entityType: "ai_mcp", entityId: row.providerId, action: "issue_key", detail: `Hermes profile ${name}（一键配对自动签发）`, userId: row.createdById });
      }
      return { summary, mcpConfigs };
    }, { timeout: 30_000, maxWait: 10_000 });
    return jsonResponse(200, {
      ok: true,
      connectionName: row.provider.name,
      mcpUrl: mcpEndpoint(),
      mcpServerName: MCP_SERVER_NAME,
      mcpKeyEnv: MCP_KEY_ENV,
      // 脚本只需要助手名称与是否已建好聊天框，会话 ID 不下发到服务器终端
      summary: result.summary.agents
        ? { ...result.summary, agents: result.summary.agents.map(({ conversationId, ...a }) => ({ ...a, hasChat: !!conversationId })) }
        : result.summary,
      mcpConfigs: result.mcpConfigs,
    });
  } catch (err) {
    if (err instanceof ClaimLost) return jsonResponse(409, { ok: false, error: "配对令牌已被使用、作废或过期，请在 OA 中重新生成" });
    console.error("[ai] Hermes 一键配对同步失败", err instanceof Error ? err.message : err);
    return jsonResponse(500, { ok: false, error: "服务端同步失败（令牌未消耗），请稍后重试" });
  }
}
