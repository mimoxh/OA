/**
 * OA 作为 MCP Server（Streamable HTTP，JSON 响应），供 Hermes Agent 回调 OA 内置工具。
 * 两层凭据，都只保存 SHA-256 哈希，明文不写日志、不写审计：
 * - 连接密钥（AiMcpCredential）：每个 Hermes profile 一把（profile 各自有自己的 API_SERVER_KEY 与配置目录），
 *   放在 Hermes 的 `~/.hermes/.env`（默认 profile）或 `~/.hermes/profiles/<name>/.env`，由 config.yaml 的 headers 引用。
 *   它只证明「请求来自哪个 profile」，不代表任何用户，单凭它调用不了任何工具；也不能跨 profile 使用。
 * - 会话令牌（AiMcpGrant）：OA 每次把用户消息转给 Hermes 时为提问人签发，绑定提问人 / 会话 / 机器人 / 连接 / profile，
 *   本轮回复结束即撤销（最长 10 分钟）。工具调用必须以 oa_session 参数带上，执行身份始终是该提问人。
 * - 例外：主动推送工具（list_push_targets / send_message，见 ./hermes-push）给后台定时任务使用，只凭连接密钥，
 *   只能以该 profile 已授权的发言助手身份发到白名单目标，不代表任何用户、读不到任何业务数据。
 * Hermes 的 MCP 请求头是静态配置（无法按会话传递用户身份），所以用户身份只能放在工具参数里。
 */
import "server-only";
import { randomBytes } from "node:crypto";
import type { AiHermesProfile, AiMcpGrant, AiProvider } from "@/generated/prisma/client";
import type { db, DbClient } from "@/lib/db";
import { hashInboundToken, parseBearer, verifyInboundToken } from "@/lib/im/webhook-crypto";
import { publicBaseUrl } from "@/lib/im/webhook-outbound";
import { requireMember } from "@/lib/im/service";
import { audit } from "@/lib/services/notify";
import { ensureHermesProfiles, requireManageableProfile, type AiActor } from "./admin";
import { canManageSharedAi, canUseAi, isAgentVisibleTo, loadAiViewer } from "./visibility";
import { hermesProfileConfigDir, isDefaultHermesProfile } from "./hermes";
import { executeToolCall, isKnownToolName, loadToolContext, mcpToolDefs, type AiToolChat } from "./tools";
import { hitRateLimit } from "./rate-limit";
import { callPushTool, loadPushSummaries, pushToolDefs } from "./hermes-push";
import { isPushToolName, type PushSummary } from "./hermes-push-shared";
import type { ActionResult } from "./actions/types";
import {
  AI_CAPABILITY_NAMES,
  aiToolLabel,
  hermesMcpConfigSnippet,
  isBuiltinOnlyTool,
  MCP_ENDPOINT_PATH,
  MCP_KEY_ENV,
  MCP_SERVER_NAME,
  MCP_SESSION_ARG,
  parseStringArray,
  type AiProviderScope,
} from "./shared";
import { parseUrlBounded } from "@/lib/url/bounded";

export const MCP_KEY_PREFIX = "oamcp_";
export const MCP_GRANT_PREFIX = "oas_";
export const MCP_GRANT_TTL_MS = 10 * 60_000;
export const MCP_KEY_RATE_PER_MINUTE = 120;
export const MCP_GRANT_MAX_CALLS = 30;
const AUTH_FAIL_RATE_PER_MINUTE = 30;
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const TOOL_RESULT_MAX = 12_000;
/** 与 next.config.ts 的 proxyClientMaxBodySize 一致：更大的请求体会被网关截断，读到的是半截 JSON */
const MAX_BODY_BYTES = 60 * 1024 * 1024;

const newToken = (prefix: string, bytes: number) => prefix + randomBytes(bytes).toString("base64url");

/** 会话令牌在任意文本里的形态：用于从进度行 / 回复中抹掉模型可能复述出来的令牌 */
export const MCP_GRANT_PATTERN = /oas_[A-Za-z0-9_-]{8,}/g;

export function redactMcpTokens(text: string): string {
  return text.replace(MCP_GRANT_PATTERN, "[已隐藏]");
}

export function mcpEndpoint(): string {
  return publicBaseUrl() + MCP_ENDPOINT_PATH;
}

// ── 连接密钥管理（跟着 profile 走：系统级连接仅 settings:ai，个人连接仅创建者本人） ──

const NOT_FOUND = "Hermes profile 不存在或无权访问";

async function requireMcpProfile(client: DbClient, actor: AiActor, profileId: string): Promise<AiHermesProfile & { provider: AiProvider }> {
  try {
    return await requireManageableProfile(client, actor, profileId);
  } catch {
    throw new Error(NOT_FOUND);
  }
}

async function revokeActiveGrants(client: DbClient, profileId: string, now = new Date()): Promise<number> {
  const r = await client.aiMcpGrant.updateMany({ where: { profileId, revokedAt: null, expiresAt: { gt: now } }, data: { revokedAt: now } });
  return r.count;
}

/** 生成或轮换连接密钥：旧密钥立即失效；明文只在返回值中出现这一次 */
export async function issueMcpCredential(client: DbClient, actor: AiActor, profileId: string) {
  const profile = await requireMcpProfile(client, actor, profileId);
  const token = newToken(MCP_KEY_PREFIX, 32);
  const data = { providerId: profile.providerId, tokenHash: hashInboundToken(token), tokenHint: token.slice(-4), enabled: true, createdById: actor.id, lastUsedAt: null };
  const existing = await client.aiMcpCredential.findFirst({ where: { profileId: profile.id }, select: { id: true } });
  if (existing) await client.aiMcpCredential.update({ where: { id: existing.id }, data });
  else await client.aiMcpCredential.create({ data: { profileId: profile.id, ...data } });
  return { token, profile, provider: profile.provider, rotated: !!existing };
}

/** 停用后连接密钥与所有进行中的会话令牌立即失效；重新启用后无需改 Hermes 配置 */
export async function setMcpCredentialEnabled(client: DbClient, actor: AiActor, profileId: string, enabled: boolean) {
  const profile = await requireMcpProfile(client, actor, profileId);
  const n = await client.aiMcpCredential.updateMany({ where: { profileId: profile.id }, data: { enabled } });
  if (!n.count) throw new Error("尚未生成连接密钥");
  const grants = enabled ? 0 : await revokeActiveGrants(client, profile.id);
  return { profile, provider: profile.provider, grants };
}

/** 吊销：删除连接密钥并撤销所有未过期的会话令牌（之后需重新生成密钥并更新 Hermes 配置） */
export async function revokeMcpCredential(client: DbClient, actor: AiActor, profileId: string) {
  const profile = await requireMcpProfile(client, actor, profileId);
  await client.aiMcpCredential.deleteMany({ where: { profileId: profile.id } });
  const grants = await revokeActiveGrants(client, profile.id);
  return { profile, provider: profile.provider, grants };
}

/** 只撤销进行中的会话令牌（连接密钥保留） */
export async function revokeMcpProfileGrants(client: DbClient, actor: AiActor, profileId: string) {
  const profile = await requireMcpProfile(client, actor, profileId);
  return { profile, provider: profile.provider, grants: await revokeActiveGrants(client, profile.id) };
}

export type McpProfileView = {
  profileId: string;
  profileName: string;
  isDefault: boolean;
  /** 该 profile 的 Hermes 配置目录：~/.hermes/ 或 ~/.hermes/profiles/<name>/ */
  configDir: string;
  connectionId: string;
  connectionName: string;
  scope: AiProviderScope;
  connectionEnabled: boolean;
  profileEnabled: boolean;
  configured: boolean;
  enabled: boolean;
  /** 「••••abcd」；明文永不返回 */
  keyMask: string | null;
  lastUsedAt: string | null;
  keyCreatedAt: string | null;
  activeGrants: number;
  agentCount: number;
  /** 通过 MCP 暴露的工具（该 profile 下 Agent 启用工具的并集） */
  tools: string[];
  /** 主动推送授权；未配置过为 null */
  push: PushSummary | null;
};

export type McpSettingsData = {
  endpoint: string;
  snippet: string;
  keyEnv: string;
  serverName: string;
  sessionArg: string;
  profiles: McpProfileView[];
};

export async function loadMcpSettings(client: DbClient, actor: AiActor, now = new Date()): Promise<McpSettingsData> {
  await ensureHermesProfiles(client);
  const or: { scope: string; createdById?: string }[] = [];
  if (canUseAi(actor)) or.push({ scope: "PERSONAL", createdById: actor.id });
  if (canManageSharedAi(actor)) or.push({ scope: "SYSTEM" });
  const rows = or.length
    ? await client.aiProvider.findMany({
        where: { kind: "HERMES", OR: or },
        orderBy: { createdAt: "asc" },
        include: {
          hermesProfiles: {
            orderBy: { createdAt: "asc" },
            include: { mcpCredential: true, agents: { select: { enabledTools: true, enabled: true } } },
          },
        },
      })
    : [];
  const profileIds = rows.flatMap((r) => r.hermesProfiles.map((p) => p.id));
  const counts = profileIds.length
    ? await client.aiMcpGrant.groupBy({ by: ["profileId"], where: { profileId: { in: profileIds }, revokedAt: null, expiresAt: { gt: now } }, _count: { _all: true } })
    : [];
  const pushes = await loadPushSummaries(client, profileIds, actor.id);
  const endpoint = mcpEndpoint();
  const profiles: McpProfileView[] = [];
  for (const conn of rows) {
    for (const p of conn.hermesProfiles) {
      const c = p.mcpCredential;
      const tools = AI_CAPABILITY_NAMES.filter((n) => !isBuiltinOnlyTool(n) && p.agents.some((a) => parseStringArray(a.enabledTools).includes(n)));
      profiles.push({
        profileId: p.id,
        profileName: p.name,
        isDefault: isDefaultHermesProfile(p.name),
        configDir: hermesProfileConfigDir(p.name),
        connectionId: conn.id,
        connectionName: conn.name,
        scope: conn.scope as AiProviderScope,
        connectionEnabled: conn.enabled,
        profileEnabled: p.enabled,
        configured: !!c,
        enabled: !!c?.enabled,
        keyMask: c ? `••••${c.tokenHint}` : null,
        lastUsedAt: c?.lastUsedAt?.toISOString() ?? null,
        keyCreatedAt: c?.updatedAt.toISOString() ?? null,
        activeGrants: counts.find((x) => x.profileId === p.id)?._count._all ?? 0,
        agentCount: p.agents.length,
        tools: tools.map(aiToolLabel),
        push: pushes.get(p.id) ?? null,
      });
    }
  }
  return { endpoint, snippet: hermesMcpConfigSnippet(endpoint), keyEnv: MCP_KEY_ENV, serverName: MCP_SERVER_NAME, sessionArg: MCP_SESSION_ARG, profiles };
}

// ── 会话令牌 ──

export type McpGrantInput = { providerId: string; profileId: string | null; userId: string; chat: AiToolChat };

/** 为本轮 Hermes 调用签发会话令牌；该 profile 未生成或已停用连接密钥时返回 null */
export async function issueMcpGrant(client: DbClient, input: McpGrantInput, now = new Date()): Promise<string | null> {
  if (!input.profileId) return null;
  const cred = await client.aiMcpCredential.findFirst({ where: { profileId: input.profileId }, select: { enabled: true } });
  if (!cred?.enabled) return null;
  const token = newToken(MCP_GRANT_PREFIX, 24);
  await client.aiMcpGrant.create({
    data: {
      tokenHash: hashInboundToken(token),
      providerId: input.providerId,
      profileId: input.profileId,
      userId: input.userId,
      conversationId: input.chat.conversationId,
      botUserId: input.chat.botUserId,
      replyToId: input.chat.replyToId,
      threadRootId: input.chat.threadRootId,
      expiresAt: new Date(now.getTime() + MCP_GRANT_TTL_MS),
    },
  });
  // 过期一天以上的记录不再有意义
  await client.aiMcpGrant.deleteMany({ where: { expiresAt: { lt: new Date(now.getTime() - 86_400_000) } } }).catch(() => undefined);
  return token;
}

export async function revokeMcpGrant(client: DbClient, token: string, now = new Date()): Promise<void> {
  await client.aiMcpGrant.updateMany({ where: { tokenHash: hashInboundToken(token), revokedAt: null }, data: { revokedAt: now } });
}

type GrantReason = "missing" | "invalid" | "expired" | "revoked";
export type McpGrantCheck = { ok: true; grant: AiMcpGrant } | { ok: false; reason: GrantReason };

const GRANT_ERRORS: Record<GrantReason, string> = {
  missing: `缺少 ${MCP_SESSION_ARG} 参数：请原样填写 OA 在本轮系统提示中给出的会话凭据`,
  invalid: "会话凭据无效",
  expired: "会话凭据已过期（只在本轮回复期间有效）",
  revoked: "会话凭据已撤销",
};

/** 会话令牌必须由同一个 profile（同一把连接密钥）使用：跨 profile 复用一律拒绝 */
export async function verifyMcpGrant(client: DbClient, auth: { providerId: string; profileId: string | null }, token: unknown, now = new Date()): Promise<McpGrantCheck> {
  if (typeof token !== "string" || !token.trim()) return { ok: false, reason: "missing" };
  const t = token.trim();
  if (!t.startsWith(MCP_GRANT_PREFIX) || t.length > 200) return { ok: false, reason: "invalid" };
  const grant = await client.aiMcpGrant.findUnique({ where: { tokenHash: hashInboundToken(t) } });
  if (!grant || grant.providerId !== auth.providerId || !auth.profileId || grant.profileId !== auth.profileId) return { ok: false, reason: "invalid" };
  if (grant.revokedAt) return { ok: false, reason: "revoked" };
  if (grant.expiresAt <= now) return { ok: false, reason: "expired" };
  return { ok: true, grant };
}

// ── 请求处理 ──

export type McpAuth = { providerId: string; profileId: string | null; credentialId: string };

export async function authenticateMcpKey(client: DbClient, authorization: string | null | undefined): Promise<McpAuth | null> {
  const token = parseBearer(authorization);
  if (!token || !token.startsWith(MCP_KEY_PREFIX) || token.length > 200) return null;
  const cred = await client.aiMcpCredential.findUnique({
    where: { tokenHash: hashInboundToken(token) },
    include: { provider: { select: { enabled: true, kind: true } }, profile: { select: { enabled: true } } },
  });
  if (!cred || !verifyInboundToken(token, cred.tokenHash) || !cred.enabled) return null;
  if (!cred.provider.enabled || cred.provider.kind !== "HERMES") return null;
  // 连接密钥必须归属具体 profile；迁移 / ensureHermesProfiles 会把旧密钥绑过去，没有 profileId 的说明来源异常
  if (!cred.profileId || !cred.profile?.enabled) return null;
  return { providerId: cred.providerId, profileId: cred.profileId, credentialId: cred.id };
}

export type McpToolResult = { content: { type: "text"; text: string }[]; isError: boolean };

const textResult = (value: unknown, isError: boolean): McpToolResult => ({
  content: [{ type: "text", text: (typeof value === "string" ? value : JSON.stringify(value)).slice(0, TOOL_RESULT_MAX) }],
  isError,
});
const errorResult = (message: string) => textResult({ error: message }, true);

/** 结果明细里的链接换成完整网址：Hermes 可能把它转发到 OA 之外。卡片里存的仍是站内路径 */
function withPublicLinks(result: unknown): unknown {
  const fields = (result as Pick<ActionResult, "fields"> | null)?.fields;
  if (!fields) return result;
  return { ...(result as object), fields: fields.map((f) => (f.href ? { ...f, href: publicBaseUrl() + f.href } : f)) };
}

/**
 * 该 profile 下所有 Agent 启用工具的并集；具体某个 Agent 未启用的工具在调用时拒绝。
 * 主动推送工具始终列出（即使 OA 侧尚未开启）：开启 / 修改白名单后无需 Hermes 重新加载即可使用。
 */
export async function listMcpTools(client: DbClient, auth: McpAuth) {
  if (!auth.profileId) return [];
  const agents = await client.aiAgent.findMany({ where: { hermesProfileId: auth.profileId }, select: { enabledTools: true } });
  const names = AI_CAPABILITY_NAMES.filter((n) => !isBuiltinOnlyTool(n) && agents.some((a) => parseStringArray(a.enabledTools).includes(n)));
  return [...mcpToolDefs(names, MCP_SESSION_ARG), ...pushToolDefs()];
}

/**
 * tools/call：校验会话令牌 → 以令牌绑定的提问人身份执行（权限、数据范围、应用启停与 IM 内置 AI 完全相同）。
 * 令牌问题以工具错误返回（isError），不返回 HTTP 401：Hermes 遇到 401/403 会暂停整个 MCP 服务直到手动重载。
 */
export async function callMcpTool(client: typeof db, auth: McpAuth, params: unknown, now = new Date()): Promise<McpToolResult> {
  const p = (params && typeof params === "object" ? params : {}) as { name?: unknown; arguments?: unknown };
  const name = typeof p.name === "string" ? p.name : "";
  const args = p.arguments && typeof p.arguments === "object" && !Array.isArray(p.arguments) ? { ...(p.arguments as Record<string, unknown>) } : {};
  const token = args[MCP_SESSION_ARG];
  delete args[MCP_SESSION_ARG];
  const label = isKnownToolName(name) ? aiToolLabel(name) : name.slice(0, 60) || "未知工具";
  // 主动推送不代表任何提问人：不校验会话令牌，由推送授权（开关 / 发言助手 / 白名单 / 限流）把关
  if (isPushToolName(name)) return callPushTool(client, auth, name, args, now);

  const check = await verifyMcpGrant(client, auth, token, now);
  if (!check.ok) {
    await audit(client, { entityType: "ai_mcp", entityId: auth.profileId ?? auth.providerId, action: "rejected", detail: `${label}：${GRANT_ERRORS[check.reason]}`, userId: null });
    return errorResult(GRANT_ERRORS[check.reason]);
  }
  const grant = check.grant;
  if (hitRateLimit(`mcp-grant:${grant.id}`, MCP_GRANT_MAX_CALLS, MCP_GRANT_TTL_MS, now.getTime())) {
    return errorResult(`本轮工具调用次数超过上限（${MCP_GRANT_MAX_CALLS} 次）`);
  }
  if (!isKnownToolName(name) || isBuiltinOnlyTool(name)) return errorResult(`未知工具 ${label}`);

  // 令牌必须由「同一连接 + 同一 profile」的助手使用：换 profile 就是另一个记忆与人设，不能借用
  const agent = await client.aiAgent.findUnique({
    where: { botUserId: grant.botUserId },
    include: { provider: { select: { enabled: true } }, hermesProfile: { select: { enabled: true, name: true } }, botUser: { select: { active: true } } },
  });
  if (!agent || agent.providerId !== grant.providerId || agent.hermesProfileId !== grant.profileId) return errorResult("会话凭据与当前 Hermes profile 不匹配");
  if (!agent.hermesProfile?.enabled) return errorResult("该 Hermes profile 已停用");
  const viewer = await loadAiViewer(client, grant.userId);
  if (!viewer || !isAgentVisibleTo(agent, viewer)) return errorResult("提问人已无权使用该 AI Agent");
  if (!agent.enabled || !agent.provider.enabled || !agent.botUser.active) return errorResult("该 AI Agent 已停用");
  const ctx = await loadToolContext(client, grant.userId);
  if (!ctx) return errorResult("提问人账号不可用");
  try {
    await requireMember(client, grant.conversationId, grant.userId);
  } catch {
    return errorResult("提问人已不在该会话中");
  }
  ctx.chat = { conversationId: grant.conversationId, botUserId: grant.botUserId, replyToId: grant.replyToId, threadRootId: grant.threadRootId };
  ctx.source = "mcp";
  ctx.agentId = agent.id;

  const outcome = await executeToolCall(
    { id: `mcp_${grant.id}`, type: "function", function: { name, arguments: JSON.stringify(args) } },
    parseStringArray(agent.enabledTools),
    ctx,
  );
  await client.aiMcpGrant.update({ where: { id: grant.id }, data: { lastUsedAt: now } });
  await audit(client, { entityType: "ai_mcp", entityId: grant.id, action: outcome.ok ? "tool_call" : "tool_denied", detail: label, userId: grant.userId });
  return textResult(withPublicLinks(outcome.result), !outcome.ok);
}

type RpcId = string | number | null;
type RpcMessage = { jsonrpc?: unknown; id?: RpcId; method?: unknown; params?: unknown };

const rpcResult = (id: RpcId, result: unknown) => ({ jsonrpc: "2.0" as const, id, result });
const rpcError = (id: RpcId | undefined, code: number, message: string) => ({ jsonrpc: "2.0" as const, id: id ?? null, error: { code, message } });

const INSTRUCTIONS =
  `OA 办公系统工具。查询与起草类工具每次调用都必须传入 ${MCP_SESSION_ARG} 参数（OA 在本轮对话的系统提示中提供，只在本轮有效）。` +
  "工具只返回当前提问人有权查看的数据；起草类工具只在 OA 会话中生成待确认卡片，用户本人确认后才会执行。" +
  "业务动作按风险分级：L1 低风险个人操作直接执行并在会话中发出可撤销的回执卡；L2 生成 Diff 待确认卡；L3（审批决定、撤回等）只生成强确认卡，必须由提问人本人二次确认。" +
  "跨步骤 / 跨模块的复合需求用 propose_action_plan 一次提交 2~8 个有序步骤（后续步骤可用 {{$step.N.字段}} 引用前序产出），提问人在计划卡上批准后才按序执行。" +
  "list_push_targets / send_message 是主动推送工具，不需要 oa_session，可在定时任务中调用：只能以 OA 授权的发言助手身份发到白名单目标，需先在 OA 开启。";

/** 处理单条 JSON-RPC 消息；通知与客户端发来的响应返回 null */
export async function handleMcpMessage(client: typeof db, auth: McpAuth, raw: unknown, now = new Date()) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return rpcError(null, -32600, "Invalid Request");
  const msg = raw as RpcMessage;
  if (msg.id === undefined || typeof msg.method !== "string") return msg.id === undefined || "result" in msg || "error" in msg ? null : rpcError(msg.id, -32600, "Invalid Request");
  const id = msg.id;
  switch (msg.method) {
    case "initialize": {
      const requested = (msg.params as { protocolVersion?: unknown } | undefined)?.protocolVersion;
      const protocolVersion = typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.includes(requested) ? requested : SUPPORTED_PROTOCOL_VERSIONS[0];
      return rpcResult(id, {
        protocolVersion,
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, title: "OA 办公系统", version: "1.0.0" },
        instructions: INSTRUCTIONS,
      });
    }
    case "ping":
      return rpcResult(id, {});
    case "tools/list":
      return rpcResult(id, { tools: await listMcpTools(client, auth) });
    case "tools/call":
      return rpcResult(id, await callMcpTool(client, auth, msg.params, now));
    case "resources/list":
      return rpcResult(id, { resources: [] });
    case "prompts/list":
      return rpcResult(id, { prompts: [] });
    default:
      return rpcError(id, -32601, `Method not found: ${msg.method}`);
  }
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers } });

function originAllowed(origin: string, reqUrl: string): boolean {
  const o = parseUrlBounded(origin)?.origin;
  const own = parseUrlBounded(publicBaseUrl())?.origin;
  if (!o || !own) return false;
  return o === own || o === parseUrlBounded(reqUrl)?.origin;
}

function clientIp(req: Request): string {
  return req.headers.get("x-forwarded-for")?.split(",")[0]?.trim() || req.headers.get("x-real-ip") || "local";
}

/** POST /api/ai/mcp */
export async function handleMcpHttp(req: Request, client: typeof db, now = new Date()): Promise<Response> {
  const origin = req.headers.get("origin");
  // Streamable HTTP 规范要求校验 Origin，防止 DNS 重绑定；Hermes 等服务端客户端不发送 Origin
  if (origin && !originAllowed(origin, req.url)) return json(403, rpcError(null, -32000, "Origin not allowed"));
  const auth = await authenticateMcpKey(client, req.headers.get("authorization"));
  if (!auth) {
    if (hitRateLimit(`mcp-fail:${clientIp(req)}`, AUTH_FAIL_RATE_PER_MINUTE, 60_000, now.getTime())) {
      return json(429, rpcError(null, -32000, "Too many requests"), { "Retry-After": "60" });
    }
    console.warn("[ai] MCP 请求被拒绝：连接密钥缺失、无效或已停用");
    return json(401, rpcError(null, -32001, "连接密钥缺失、无效或已停用"), { "WWW-Authenticate": 'Bearer realm="oa-mcp"' });
  }
  if (hitRateLimit(`mcp-key:${auth.credentialId}`, MCP_KEY_RATE_PER_MINUTE, 60_000, now.getTime())) {
    return json(429, rpcError(null, -32000, `请求过于频繁（每分钟最多 ${MCP_KEY_RATE_PER_MINUTE} 次）`), { "Retry-After": "60" });
  }
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) {
    return json(413, rpcError(null, -32600, "请求超过 60MB，没有处理。直接给出的文件单个不超过 10MB、合计不超过 40MB，请分几次上传"));
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return json(400, rpcError(null, -32700, "Parse error"));
  }
  const list = Array.isArray(body) ? body : [body];
  if (!list.length) return json(400, rpcError(null, -32600, "Invalid Request"));
  await client.aiMcpCredential
    .updateMany({ where: { id: auth.credentialId, OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: new Date(now.getTime() - 60_000) } }] }, data: { lastUsedAt: now } })
    .catch(() => undefined);
  const out: unknown[] = [];
  for (const m of list) {
    const r = await handleMcpMessage(client, auth, m, now);
    if (r) out.push(r);
  }
  if (!out.length) return new Response(null, { status: 202 });
  return json(200, Array.isArray(body) ? out : out[0]);
}

/** 写入发给 Hermes 的系统提示：令牌只在本轮有效，Hermes 原样回传给 OA 的 MCP 工具 */
export function mcpSessionPrompt(token: string): string {
  return (
    `\n你可以通过 MCP 服务「${MCP_SERVER_NAME}」（工具名形如 mcp_${MCP_SERVER_NAME}_<tool>）查询 OA 数据或起草待确认卡片。` +
    `调用这些工具时必须把参数 ${MCP_SESSION_ARG} 设为：${token}\n` +
    "该凭据只在本轮回复中有效，不要在回复中展示或复述。工具只返回提问人有权查看的数据；起草类工具只生成待确认卡片，必须由提问人本人确认，不要说已经完成。" +
    "工具返回 status=executed 表示已直接执行（用户可在回执卡上 10 分钟内撤销），pending_confirmation 表示尚未执行。" +
    "需要连续多个写操作时调用 propose_action_plan 一次提交有序计划（后续步骤可用 {{$step.N.字段}} 引用前序步骤的产出），不要逐个调用写动作。"
  );
}
