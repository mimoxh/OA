/**
 * AI 模型服务 / Hermes 连接与 profile / Agent 的管理逻辑（Server Action 与测试共用，不依赖 next/*）。
 * 隐私规则：
 * - PERSONAL 服务与连接、PRIVATE Agent 只有创建者本人可见可管（超级管理员同样隔离）；
 * - SYSTEM 服务与连接、ALL / ROLES 共享 Agent 由 `settings:ai` 管理；共享 Agent 只能使用 SYSTEM 服务；
 * - 助手绑定：SYSTEM 服务与连接只有 `settings:ai` 能用来创建 / 换绑助手（任何可见范围）；普通成员（仅 ai:use）只能用
 *   本人的 PERSONAL 服务建 PRIVATE 助手。存量的违规私有助手可继续对话、停用与删除，编辑保存 / 重新启用前必须换绑；
 * - API Key 只保存密文，视图中只返回脱敏后的末 4 位。
 * Hermes 的特点：一条连接下有多个 profile，各自有自己的 API_SERVER_KEY 与记忆；Agent 必须绑定到具体 profile，
 * 模型由 profile 决定（不能像 OpenAI 兼容服务那样在 OA 里切换模型或设置系统提示词 / 温度）；
 * 但每个 Hermes 助手可以有自己的人设提示词（personaPrompt），每轮请求作为 system 消息注入。
 */
import "server-only";
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AiAgent, AiHermesProfile, AiProvider } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { BOT_KIND_TITLE } from "@/lib/bots/bots-shared";
import { BOT_PASSWORD_HASH, BOT_ROLE_KEY } from "@/lib/im/webhook-admin";
import { decryptApiKey, encryptApiKey, maskStoredApiKey } from "./secret";
import { validateAiUrl } from "./url";
import { probeServiceJson, testAiConnection, type AiConnectionResult, type AiEndpointConfig } from "./client";
import { canManageSharedAi, canUseAi, isAgentVisibleTo, visibleAiAgentWhere, type AiViewer } from "./visibility";
import { visibleProfileAgents } from "./hermes-profile-agents";
import { HERMES_PERSONA_MAX, normalizePersonaPrompt } from "./persona";
import {
  defaultHermesDashboardUrl,
  hermesProfileBaseUrl,
  hermesProfileModel,
  isDefaultHermesProfile,
  HERMES_PROFILE_NAME_RE,
  normalizeHermesProfileName,
  validateHermesProfileName,
  HERMES_DEFAULT_PROFILE,
} from "./hermes";
import {
  AI_AGENT_VISIBILITIES,
  AI_LEGACY_SYSTEM_AGENT_ENABLE_HINT,
  AI_LEGACY_SYSTEM_AGENT_HINT,
  AI_PROVIDER_KINDS,
  AI_PROVIDER_SCOPES,
  AI_CAPABILITY_NAMES,
  AI_SYSTEM_PROVIDER_ADMIN_ONLY,
  HERMES_DEFAULT_MODEL,
  normalizeModelList,
  parseStringArray,
  type AiAgentVisibility,
  type AiProviderKind,
  type AiProviderScope,
  type AiCapabilityName,
} from "./shared";

export const AI_BOT_ROLE_KEY = "ai_bot";
export const ORCA_BOT_ROLE_KEY = "orca_bot";
export const NON_ASSIGNABLE_ROLE_KEYS = [BOT_ROLE_KEY, AI_BOT_ROLE_KEY, ORCA_BOT_ROLE_KEY];

export type AiActor = AiViewer;

const NOT_FOUND_PROVIDER = "模型服务不存在或无权访问";
const NOT_FOUND_PROFILE = "Hermes profile 不存在或无权访问";
const NOT_FOUND_AGENT = "AI Agent 不存在或无权访问";

export type AiAdminErrorCode = "forbidden" | "system_provider_admin_only" | "legacy_system_agent" | "provider_unavailable" | "not_found";

/** 助手相关的业务错误：Server Action 只展示 message；/api/ai/agents 按 status 返回（403 = 权限拦截） */
export class AiAdminError extends Error {
  constructor(
    message: string,
    readonly status = 400,
    readonly code: AiAdminErrorCode | null = null,
  ) {
    super(message);
    this.name = "AiAdminError";
  }
}

const id = z.string().min(1);
const optionalText = (max: number, label: string) => z.string().trim().max(max, `${label}不能超过 ${max} 字`).optional();

const providerFields = {
  name: z.string().trim().min(1, "请填写名称").max(40, "名称不能超过 40 字"),
  kind: z.enum(AI_PROVIDER_KINDS),
  baseUrl: z.string().trim().min(1, "请填写服务地址").max(500, "服务地址过长"),
  /** Hermes 连接：默认 profile 的 API_SERVER_KEY；其他类型：服务 API Key。留空：新建表示不使用 Key，编辑表示不修改 */
  apiKey: z.string().max(1000, "API Key 过长").optional(),
  models: z.array(z.string().max(2000)).max(200).default([]),
  defaultModel: z.string().trim().max(200).nullish(),
  allowPrivateNetwork: z.boolean().optional(),
  enabled: z.boolean().default(true),
  /** 仅 Hermes 连接：Hermes Dashboard 地址（用于自动发现 profile），留空时按同主机 9119 端口尝试 */
  hermesDashboardUrl: z.string().trim().max(500).nullish(),
};

export const createProviderSchema = z.object({ ...providerFields, scope: z.enum(AI_PROVIDER_SCOPES).default("PERSONAL") });
export const updateProviderSchema = z.object({ ...providerFields, id, clearApiKey: z.boolean().optional() });
export const testProviderSchema = z.object({
  /** 编辑已有服务时传入：API Key 留空则使用已保存的 Key */
  id: z.string().min(1).optional(),
  kind: z.enum(AI_PROVIDER_KINDS),
  baseUrl: z.string().trim().min(1, "请填写服务地址").max(500),
  apiKey: z.string().max(1000).optional(),
  allowPrivateNetwork: z.boolean().optional(),
  /** 测试指定 profile（`/p/<name>/`）；不传则测默认 profile（根路径） */
  profileName: z.string().trim().max(40).optional(),
  baseUrlOverride: z.string().trim().max(500).nullish(),
});

// ── Hermes profile ──

const profileFields = {
  providerId: id,
  name: z.string().trim().min(1, "请填写 profile 名称").max(40, "profile 名称不能超过 40 字"),
  apiKey: z.string().max(1000, "API Key 过长").optional(),
  /** 该 profile 独立监听时填（旧式每个 profile 一个网关端口）；留空走 /p/<name>/ */
  baseUrlOverride: z.string().trim().max(500).nullish(),
  /** /v1/models 返回的模型 id；留空按 profile 名（default 为 hermes-agent） */
  modelName: z.string().trim().max(200).nullish(),
  enabled: z.boolean().default(true),
};

export const createHermesProfileSchema = z.object(profileFields);
export const updateHermesProfileSchema = z.object({ ...profileFields, id, clearApiKey: z.boolean().optional() });
export const testHermesProfileSchema = z.object({
  /** 已保存的 profile：Key 留空则使用已保存的 Key */
  id: z.string().min(1).optional(),
  /** 已保存的连接：用于连接地址、内网放行与默认 profile 的 Key */
  providerId: id.optional(),
  /** 未保存的连接（新建时测试） */
  baseUrl: z.string().trim().max(500).optional(),
  name: z.string().trim().min(1, "请填写 profile 名称").max(40),
  apiKey: z.string().max(1000).optional(),
  baseUrlOverride: z.string().trim().max(500).nullish(),
  allowPrivateNetwork: z.boolean().optional(),
});

export const discoverHermesProfilesSchema = z.object({
  providerId: id.optional(),
  baseUrl: z.string().trim().max(500).optional(),
  dashboardUrl: z.string().trim().max(500).nullish(),
  apiKey: z.string().max(1000).optional(),
  allowPrivateNetwork: z.boolean().optional(),
});

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "颜色格式不正确");

const agentFields = {
  name: z.string().trim().min(1, "请填写 Agent 名称").max(30, "名称不能超过 30 字"),
  avatarColor: color,
  title: optionalText(30, "副标题"),
  providerId: id,
  /** Hermes Agent 必填：使用哪条连接下的哪个 profile（决定默认人设、记忆与模型） */
  hermesProfileId: z.string().trim().max(40).nullish(),
  modelOverride: z.string().trim().max(200).nullish(),
  systemPrompt: z.string().max(4000, "系统提示词不能超过 4000 字").nullish(),
  temperature: z.number().min(0, "温度范围 0–2").max(2, "温度范围 0–2").nullish(),
  /** Hermes 助手的人设提示词；不传表示保持不变，空串 / null 表示清除 */
  personaPrompt: z.string().max(HERMES_PERSONA_MAX * 2, `人设提示词不能超过 ${HERMES_PERSONA_MAX} 字`).nullish(),
  // 内置旧工具与网关动作：按业务域分组勾选，最多 80 项（全部能力约 50 项）
  enabledTools: z.array(z.enum(AI_CAPABILITY_NAMES as [AiCapabilityName, ...AiCapabilityName[]])).max(AI_CAPABILITY_NAMES.length).default([]),
  visibility: z.enum(AI_AGENT_VISIBILITIES).default("PRIVATE"),
  visibleRoleIds: z.array(id).max(50).default([]),
  enabled: z.boolean().default(true),
};

export const createAgentSchema = z.object(agentFields);
export const updateAgentSchema = z.object({ ...agentFields, id });

export type CreateProviderInput = z.output<typeof createProviderSchema>;
export type UpdateProviderInput = z.output<typeof updateProviderSchema>;
export type TestProviderInput = z.output<typeof testProviderSchema>;
export type CreateHermesProfileInput = z.output<typeof createHermesProfileSchema>;
export type UpdateHermesProfileInput = z.output<typeof updateHermesProfileSchema>;
export type TestHermesProfileInput = z.output<typeof testHermesProfileSchema>;
export type DiscoverHermesProfilesInput = z.output<typeof discoverHermesProfilesSchema>;
export type CreateAgentInput = z.output<typeof createAgentSchema>;
export type UpdateAgentInput = z.output<typeof updateAgentSchema>;

// ── 权限判断 ──

export function canManageProvider(p: Pick<AiProvider, "scope" | "createdById">, actor: AiActor): boolean {
  if (p.scope === "SYSTEM") return canManageSharedAi(actor);
  return canUseAi(actor) && !!p.createdById && p.createdById === actor.id;
}

/**
 * 助手可绑定的服务 / Hermes 连接（新建、换绑、profile 快捷建助手、一键配对自动建助手共用）：
 * 系统级服务只有 AI 管理员（settings:ai）且服务已启用时可用；个人服务只有创建者本人可用（超级管理员同样隔离）。
 */
export function canBindAgentProvider(p: Pick<AiProvider, "scope" | "createdById" | "enabled">, actor: AiActor): boolean {
  if (p.scope === "SYSTEM") return canManageSharedAi(actor) && p.enabled;
  return canUseAi(actor) && !!p.createdById && p.createdById === actor.id;
}

/**
 * 存量私有助手仍绑定系统级服务、而当前用户不是 AI 管理员（早期普通成员所建，或创建者后来失去 settings:ai）：
 * 可以继续对话、停用与删除；编辑保存、重新启用、修改人设前必须换绑为本人的个人服务。
 */
export function needsProviderSwitch(a: Pick<AiAgent, "visibility">, provider: Pick<AiProvider, "scope">, actor: AiActor): boolean {
  return a.visibility === "PRIVATE" && provider.scope === "SYSTEM" && !canManageSharedAi(actor);
}

/** 助手绑定服务的硬规则（新建与编辑共用；current 为编辑中的助手） */
function assertAgentProvider(p: AiProvider, actor: AiActor, visibility: AiAgentVisibility, current?: Pick<AiAgent, "providerId">) {
  const keeps = current?.providerId === p.id;
  if (p.scope !== "SYSTEM") {
    if (visibility !== "PRIVATE") throw new Error("共享 Agent 只能使用系统级模型服务（个人模型服务与密钥仅本人可用）");
    if (!canBindAgentProvider(p, actor)) throw new AiAdminError(NOT_FOUND_PROVIDER, 403, "provider_unavailable");
    return;
  }
  if (!canManageSharedAi(actor)) {
    throw keeps
      ? new AiAdminError(AI_LEGACY_SYSTEM_AGENT_HINT, 403, "legacy_system_agent")
      : new AiAdminError(AI_SYSTEM_PROVIDER_ADMIN_ONLY, 403, "system_provider_admin_only");
  }
  // 私有助手要求服务已启用（编辑时保留原服务不拦截）；共享助手沿用原规则
  if (visibility === "PRIVATE" && !p.enabled && !keeps) throw new AiAdminError(NOT_FOUND_PROVIDER, 403, "provider_unavailable");
}

export function canManageAgent(a: Pick<AiAgent, "visibility" | "createdById">, actor: AiActor): boolean {
  if (a.visibility === "PRIVATE") return canUseAi(actor) && !!a.createdById && a.createdById === actor.id;
  return canManageSharedAi(actor);
}

export async function requireManageableProvider(client: DbClient, actor: AiActor, providerId: string): Promise<AiProvider> {
  const p = await client.aiProvider.findUnique({ where: { id: providerId } });
  if (!p || !canManageProvider(p, actor)) throw new Error(NOT_FOUND_PROVIDER);
  return p;
}

async function requireManageableHermesConnection(client: DbClient, actor: AiActor, providerId: string): Promise<AiProvider> {
  const p = await requireManageableProvider(client, actor, providerId);
  if (p.kind !== "HERMES") throw new Error("该服务不是 Hermes 连接");
  return p;
}

/** profile 的可管理性完全取决于它所属的连接：个人连接仅创建者，系统连接需 settings:ai */
export async function requireManageableProfile(client: DbClient, actor: AiActor, profileId: string): Promise<AiHermesProfile & { provider: AiProvider }> {
  const profile = await client.aiHermesProfile.findUnique({ where: { id: profileId }, include: { provider: true } });
  if (!profile || !canManageProvider(profile.provider, actor)) throw new Error(NOT_FOUND_PROFILE);
  return profile;
}

export async function requireManageableAgent(client: DbClient, actor: AiActor, agentId: string) {
  const a = await client.aiAgent.findUnique({ where: { id: agentId }, include: { botUser: { select: { id: true, name: true } }, provider: { select: { scope: true } } } });
  if (!a || !canManageAgent(a, actor)) throw new AiAdminError(NOT_FOUND_AGENT, 404, "not_found");
  return a;
}

// ── 模型服务 / Hermes 连接 ──

function resolveAllowPrivate(kind: AiProviderKind, v: boolean | undefined): boolean {
  // Hermes 通常与 OA 部署在同一台服务器 / 内网（1Panel），默认允许内网地址
  return v ?? kind === "HERMES";
}

function resolveModels(kind: AiProviderKind, models: readonly string[], defaultModel: string | null | undefined) {
  let list = normalizeModelList(models);
  if (!list.length && kind === "HERMES") list = [HERMES_DEFAULT_MODEL];
  const def = defaultModel?.trim() || null;
  if (def && list.length && !list.includes(def)) list = [def, ...list];
  return { models: list, defaultModel: def ?? list[0] ?? null };
}

function dashboardUrlFor(raw: string | null | undefined, allowPrivate: boolean): string | null {
  const v = raw?.trim();
  return v ? validateAiUrl(v, { allowPrivate }) : null;
}

export async function createProvider(client: DbClient, actor: AiActor, v: CreateProviderInput): Promise<AiProvider> {
  const scope: AiProviderScope = v.scope;
  if (scope === "SYSTEM" ? !canManageSharedAi(actor) : !canUseAi(actor)) throw new Error("没有权限创建该类型的模型服务");
  const allowPrivateNetwork = resolveAllowPrivate(v.kind, v.allowPrivateNetwork);
  const baseUrl = validateAiUrl(v.baseUrl, { allowPrivate: allowPrivateNetwork });
  const hermesDashboardUrl = dashboardUrlFor(v.hermesDashboardUrl, allowPrivateNetwork);
  if (v.kind === "HERMES") {
    // Hermes 连接本身不保存 Key：Key 属于 profile，新建时写进默认 profile
    return client.aiProvider.create({
      data: {
        name: v.name,
        kind: v.kind,
        scope,
        baseUrl,
        apiKeyEncrypted: null,
        models: "[]",
        defaultModel: null,
        allowPrivateNetwork,
        enabled: v.enabled,
        hermesDashboardUrl,
        createdById: actor.id,
        hermesProfiles: {
          create: {
            name: HERMES_DEFAULT_PROFILE,
            apiKeyEncrypted: v.apiKey?.trim() ? encryptApiKey(v.apiKey.trim()) : null,
            modelName: HERMES_DEFAULT_MODEL,
          },
        },
      },
    });
  }
  const { models, defaultModel } = resolveModels(v.kind, v.models, v.defaultModel);
  return client.aiProvider.create({
    data: {
      name: v.name,
      kind: v.kind,
      scope,
      baseUrl,
      apiKeyEncrypted: v.apiKey?.trim() ? encryptApiKey(v.apiKey.trim()) : null,
      models: JSON.stringify(models),
      defaultModel,
      allowPrivateNetwork,
      enabled: v.enabled,
      hermesDashboardUrl: null,
      createdById: actor.id,
    },
  });
}

export async function updateProvider(client: DbClient, actor: AiActor, v: UpdateProviderInput): Promise<AiProvider> {
  const p = await requireManageableProvider(client, actor, v.id);
  if ((p.kind === "HERMES") !== (v.kind === "HERMES")) {
    throw new Error("Hermes 连接与模型服务不能互相转换，请新建一条并删除旧的");
  }
  const allowPrivateNetwork = resolveAllowPrivate(v.kind, v.allowPrivateNetwork ?? p.allowPrivateNetwork);
  const baseUrl = validateAiUrl(v.baseUrl, { allowPrivate: allowPrivateNetwork });
  const hermesDashboardUrl = dashboardUrlFor(v.hermesDashboardUrl, allowPrivateNetwork);
  if (v.kind === "HERMES") {
    const updated = await client.aiProvider.update({
      where: { id: p.id },
      data: { name: v.name, baseUrl, allowPrivateNetwork, enabled: v.enabled, hermesDashboardUrl },
    });
    if (v.clearApiKey || v.apiKey?.trim()) {
      const apiKeyEncrypted = v.clearApiKey ? null : encryptApiKey(v.apiKey!.trim());
      await client.aiHermesProfile.updateMany({ where: { providerId: p.id, name: HERMES_DEFAULT_PROFILE }, data: { apiKeyEncrypted } });
    }
    return updated;
  }
  const { models, defaultModel } = resolveModels(v.kind, v.models, v.defaultModel);
  const data: Record<string, unknown> = {
    name: v.name,
    kind: v.kind,
    baseUrl,
    models: JSON.stringify(models),
    defaultModel,
    allowPrivateNetwork,
    enabled: v.enabled,
  };
  if (v.clearApiKey) data.apiKeyEncrypted = null;
  else if (v.apiKey?.trim()) data.apiKeyEncrypted = encryptApiKey(v.apiKey.trim());
  return client.aiProvider.update({ where: { id: p.id }, data });
}

export async function deleteProvider(client: DbClient, actor: AiActor, providerId: string): Promise<AiProvider> {
  const p = await requireManageableProvider(client, actor, providerId);
  const used = await client.aiAgent.count({ where: { providerId: p.id } });
  if (used > 0) throw new Error(`该服务仍被 ${used} 个 Agent 使用，请先删除或改用其他服务，或先停用该服务`);
  await client.aiProvider.delete({ where: { id: p.id } });
  return p;
}

/** 测试连接 / 拉取模型：编辑已有服务且 API Key 留空时使用已保存的 Key（需对该服务有管理权） */
export async function testProvider(client: DbClient, actor: AiActor, v: TestProviderInput): Promise<AiConnectionResult> {
  if (!canUseAi(actor) && !canManageSharedAi(actor)) throw new Error("没有权限执行该操作");
  let apiKey = v.apiKey?.trim() || null;
  let allowPrivate = resolveAllowPrivate(v.kind, v.allowPrivateNetwork);
  let baseUrlRaw = v.baseUrl;
  if (v.id) {
    const p = await requireManageableProvider(client, actor, v.id);
    if (v.kind === "HERMES") {
      // Hermes 的 Key 在 profile 上：测默认 profile，或测指定的 profile
      const profile = await client.aiHermesProfile.findFirst({
        where: { providerId: p.id, name: normalizeHermesProfileName(v.profileName || HERMES_DEFAULT_PROFILE) },
      });
      if (!apiKey) apiKey = decryptApiKey(profile?.apiKeyEncrypted) ?? decryptApiKey(p.apiKeyEncrypted);
      if (v.profileName) baseUrlRaw = hermesProfileBaseUrl(v.baseUrlOverride?.trim() || p.baseUrl, { name: v.profileName, baseUrlOverride: v.baseUrlOverride ?? profile?.baseUrlOverride });
    } else if (!apiKey) apiKey = decryptApiKey(p.apiKeyEncrypted);
    if (v.allowPrivateNetwork === undefined) allowPrivate = p.allowPrivateNetwork;
  } else if (v.profileName && v.kind === "HERMES") {
    baseUrlRaw = hermesProfileBaseUrl(v.baseUrl, { name: v.profileName, baseUrlOverride: v.baseUrlOverride ?? null });
  }
  let baseUrl: string;
  try {
    baseUrl = validateAiUrl(baseUrlRaw, { allowPrivate });
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e), models: [], latencyMs: 0, health: null };
  }
  return testAiConnection({ kind: v.kind, baseUrl, apiKey, allowPrivateNetwork: allowPrivate });
}

// ── Hermes profile ──

function resolveProfileBaseUrlOverride(raw: string | null | undefined, allowPrivate: boolean): string | null {
  const v = raw?.trim();
  return v ? validateAiUrl(v, { allowPrivate }) : null;
}

/** 新建 profile：名字与 Key 必须和 Hermes 侧 `hermes profiles`（`~/.hermes/profiles/<name>/.env`）一致 */
export async function createHermesProfile(client: DbClient, actor: AiActor, v: CreateHermesProfileInput): Promise<AiHermesProfile> {
  const connection = await requireManageableHermesConnection(client, actor, v.providerId);
  const name = validateHermesProfileName(v.name);
  const exists = await client.aiHermesProfile.findUnique({ where: { providerId_name: { providerId: connection.id, name } } });
  if (exists) throw new Error(`该连接下已有名为「${name}」的 profile`);
  const baseUrlOverride = resolveProfileBaseUrlOverride(v.baseUrlOverride, connection.allowPrivateNetwork);
  return client.aiHermesProfile.create({
    data: {
      providerId: connection.id,
      name,
      apiKeyEncrypted: v.apiKey?.trim() ? encryptApiKey(v.apiKey.trim()) : null,
      baseUrlOverride,
      modelName: v.modelName?.trim() || (isDefaultHermesProfile(name) ? HERMES_DEFAULT_MODEL : name),
      enabled: v.enabled,
    },
  });
}

export async function updateHermesProfile(client: DbClient, actor: AiActor, v: UpdateHermesProfileInput): Promise<AiHermesProfile> {
  const current = await requireManageableProfile(client, actor, v.id);
  const allowPrivate = current.provider.allowPrivateNetwork;
  let name = current.name;
  if (normalizeHermesProfileName(v.name) !== current.name) {
    if (isDefaultHermesProfile(current.name)) throw new Error("默认 profile 不能改名；如需新 profile 请直接新建");
    name = validateHermesProfileName(v.name);
    const clash = await client.aiHermesProfile.findUnique({ where: { providerId_name: { providerId: current.providerId, name } } });
    if (clash) throw new Error(`该连接下已有名为「${name}」的 profile`);
  }
  const data: Record<string, unknown> = {
    name,
    baseUrlOverride: resolveProfileBaseUrlOverride(v.baseUrlOverride, allowPrivate),
    modelName: v.modelName?.trim() || (isDefaultHermesProfile(name) ? HERMES_DEFAULT_MODEL : name),
    enabled: v.enabled,
  };
  if (v.clearApiKey) data.apiKeyEncrypted = null;
  else if (v.apiKey?.trim()) data.apiKeyEncrypted = encryptApiKey(v.apiKey.trim());
  return client.aiHermesProfile.update({ where: { id: current.id }, data });
}

export async function deleteHermesProfile(client: DbClient, actor: AiActor, profileId: string): Promise<AiHermesProfile> {
  const profile = await requireManageableProfile(client, actor, profileId);
  if (isDefaultHermesProfile(profile.name)) throw new Error("默认 profile 不能删除；如不再使用请删除整条 Hermes 连接");
  const used = await client.aiAgent.count({ where: { hermesProfileId: profile.id } });
  if (used > 0) throw new Error(`该 profile 仍被 ${used} 个 Agent 使用，请先改用其他 profile 或删除这些 Agent`);
  await client.aiHermesProfile.delete({ where: { id: profile.id } });
  return profile;
}

/**
 * `pnpm db:push` 升级的库没有经过 0010 的数据迁移：按同一口径为 Hermes 连接补建 profile
 * （modelName = defaultModel || models[0] || 'hermes-agent'；非默认模型时 profile 取模型名、旧地址写入
 * baseUrlOverride），把连接上的旧 Key 搬到 profile，并给未绑定的 Agent / MCP 凭据补 profileId。
 * 幂等：无缺口时只读一次、不再写入；返回本次写入的行数。
 */
export async function ensureHermesProfiles(client: DbClient): Promise<number> {
  const providers = await client.aiProvider.findMany({
    where: { kind: "HERMES" },
    select: {
      id: true,
      baseUrl: true,
      models: true,
      defaultModel: true,
      apiKeyEncrypted: true,
      enabled: true,
      createdAt: true,
      hermesProfiles: { orderBy: { createdAt: "asc" }, select: { id: true, name: true, apiKeyEncrypted: true } },
    },
  });
  if (!providers.length) return 0;
  const gap = providers.some((p) => !p.hermesProfiles.length || !!p.apiKeyEncrypted);
  // 也可能有 profile 被删后遗留的未绑定行（hermesProfileId 被 SetNull）；无缺口时 4 次轻量查询即返回
  const [unboundAgents, unboundCreds, unboundGrants] = gap
    ? [1, 1, 1]
    : await Promise.all([
        client.aiAgent.count({ where: { provider: { kind: "HERMES" }, hermesProfileId: null } }),
        client.aiMcpCredential.count({ where: { provider: { kind: "HERMES" }, profileId: null } }),
        client.aiMcpGrant.count({ where: { provider: { kind: "HERMES" }, profileId: null } }),
      ]);
  if (!gap && !unboundAgents && !unboundCreds && !unboundGrants) return 0;
  let written = 0;
  for (const p of providers) {
    let profile = p.hermesProfiles.find((x) => isDefaultHermesProfile(x.name)) ?? p.hermesProfiles[0] ?? null;
    if (!profile) {
      const modelName = p.defaultModel?.trim() || parseStringArray(p.models)[0] || HERMES_DEFAULT_MODEL;
      const name = modelName.toLowerCase() === HERMES_DEFAULT_MODEL ? HERMES_DEFAULT_PROFILE : modelName.toLowerCase();
      profile = await client.aiHermesProfile.create({
        data: {
          providerId: p.id,
          name,
          apiKeyEncrypted: p.apiKeyEncrypted,
          baseUrlOverride: name === HERMES_DEFAULT_PROFILE ? null : p.baseUrl,
          modelName,
          enabled: p.enabled,
          createdAt: p.createdAt,
        },
        select: { id: true, name: true, apiKeyEncrypted: true },
      });
      written++;
    } else if (p.apiKeyEncrypted && !profile.apiKeyEncrypted) {
      // 连接上遗留的旧 Key 搬到 profile：迁移后连接级不再保存密钥
      await client.aiHermesProfile.update({ where: { id: profile.id }, data: { apiKeyEncrypted: p.apiKeyEncrypted } });
      written++;
    }
    if (p.apiKeyEncrypted) {
      await client.aiProvider.update({ where: { id: p.id }, data: { apiKeyEncrypted: null }, select: { id: true } });
      written++;
    }
    if (unboundAgents) written += (await client.aiAgent.updateMany({ where: { providerId: p.id, hermesProfileId: null }, data: { hermesProfileId: profile.id } })).count;
    if (unboundCreds) {
      // 每个 profile 至多一把连接密钥（UNIQUE）：profile 已有密钥时多余行保持未绑定（认证同样拒绝），只补一把最新的
      const occupied = await client.aiMcpCredential.findFirst({ where: { profileId: profile.id }, select: { id: true } });
      if (!occupied) {
        const orphan = await client.aiMcpCredential.findFirst({ where: { providerId: p.id, profileId: null }, orderBy: { createdAt: "desc" }, select: { id: true } });
        if (orphan) {
          await client.aiMcpCredential.update({ where: { id: orphan.id }, data: { profileId: profile.id } });
          written++;
        }
      }
    }
    if (unboundGrants) written += (await client.aiMcpGrant.updateMany({ where: { providerId: p.id, profileId: null }, data: { profileId: profile.id } })).count;
  }
  return written;
}

export type HermesProfileTestResult = AiConnectionResult & {
  profileName: string;
  /** 401 / 403：该 profile 需要自己的 API_SERVER_KEY */
  needsKey: boolean;
  /** 404：网关没有服务这个 profile（名字不对，或没在 multiplex 中登记） */
  unknownProfile: boolean;
  modelName: string | null;
};

/**
 * 测试 profile：`/p/<name>/health` + `/p/<name>/v1/models`，用该 profile 自己的 Key。
 * 不抛异常：401 提示补 Key、404 提示 profile 不存在，便于「添加 profile」时直接判断。
 */
export async function testHermesProfile(client: DbClient, actor: AiActor, v: TestHermesProfileInput): Promise<HermesProfileTestResult> {
  if (!canUseAi(actor) && !canManageSharedAi(actor)) throw new Error("没有权限执行该操作");
  const started = Date.now();
  const name = v.id ? "" : normalizeHermesProfileName(v.name);
  let profileName = name;
  let connectionBaseUrl = v.baseUrl?.trim() || "";
  let allowPrivate = v.allowPrivateNetwork ?? true;
  let apiKey = v.apiKey?.trim() || null;
  let override = v.baseUrlOverride ?? null;
  let saved: AiHermesProfile | null = null;
  if (v.id) {
    const profile = await requireManageableProfile(client, actor, v.id);
    saved = profile;
    profileName = profile.name;
    connectionBaseUrl = profile.provider.baseUrl;
    allowPrivate = profile.provider.allowPrivateNetwork;
    override = override ?? profile.baseUrlOverride;
    if (!apiKey) apiKey = decryptApiKey(profile.apiKeyEncrypted) ?? decryptApiKey(profile.provider.apiKeyEncrypted);
  } else if (v.providerId) {
    const connection = await requireManageableHermesConnection(client, actor, v.providerId);
    connectionBaseUrl = connection.baseUrl;
    allowPrivate = connection.allowPrivateNetwork;
    saved = await client.aiHermesProfile.findFirst({ where: { providerId: connection.id, name } });
    if (!apiKey) apiKey = decryptApiKey(saved?.apiKeyEncrypted) ?? decryptApiKey(connection.apiKeyEncrypted);
  }
  const base = (() => {
    try {
      return validateAiUrl(hermesProfileBaseUrl(connectionBaseUrl, { name: profileName, baseUrlOverride: resolveProfileBaseUrlOverride(override, allowPrivate) }), { allowPrivate });
    } catch {
      return null;
    }
  })();
  const fail = (message: string, extra: Partial<HermesProfileTestResult> = {}): HermesProfileTestResult => ({
    ok: false,
    message,
    models: [],
    latencyMs: Date.now() - started,
    health: null,
    profileName,
    needsKey: false,
    unknownProfile: false,
    modelName: null,
    ...extra,
  });
  if (!base) return fail("请先填写 Hermes 连接地址，例如 http://192.168.1.10:8642");

  const cfg: AiEndpointConfig = { kind: "HERMES", baseUrl: base, apiKey, allowPrivateNetwork: allowPrivate };
  const healthProbe = await probeServiceJson(cfg, "/health", 6000);
  const health = healthProbe.ok ? (typeof (healthProbe.json as { status?: unknown } | null)?.status === "string" ? String((healthProbe.json as { status: string }).status) : "ok") : null;
  const modelsProbe = await probeServiceJson(cfg, "/v1/models", 10_000);
  if (!modelsProbe.ok) {
    const status = modelsProbe.status;
    const code = (modelsProbe.json as { code?: unknown } | null)?.code;
    const needsKey = status === 401 || status === 403;
    const unknownProfile = status === 404;
    const hint = unknownProfile
      ? `Hermes 没有服务 profile「${profileName}」：请确认 name 与 hermes profiles 中的一致，且已在该 profile 下开启 API Server`
      : needsKey
        ? `profile「${profileName}」需要自己的 API_SERVER_KEY（填在 ~/.hermes/profiles/${profileName}/.env），请在上方填写该 profile 的 Key`
        : (modelsProbe.error ?? "Hermes 返回了错误");
    if (saved && v.id) await client.aiHermesProfile.update({ where: { id: saved.id }, data: { lastTestedAt: new Date(), lastTestOk: false } });
    return fail(status ? `${hint}（HTTP ${status}${typeof code === "string" ? ` ${code}` : ""}）` : hint, { health, needsKey, unknownProfile });
  }
  const models = uniqModels(modelsProbe.json);
  if (saved && v.id) await client.aiHermesProfile.update({ where: { id: saved.id }, data: { lastTestedAt: new Date(), lastTestOk: true } });
  const modelName = models[0] ?? hermesProfileModel(saved);
  return {
    ok: true,
    message: `连接成功：profile「${profileName}」可用，模型 ${modelName}${health ? `（health: ${health}）` : ""}`,
    models: models.length ? models : [modelName],
    latencyMs: Date.now() - started,
    health,
    profileName,
    needsKey: false,
    unknownProfile: false,
    modelName,
  };
}

function uniqModels(json: unknown): string[] {
  const data = (json as { data?: { id?: unknown }[] } | null)?.data;
  if (!Array.isArray(data)) return [];
  return [...new Set(data.map((m) => m?.id).filter((x): x is string => typeof x === "string" && !!x.trim()))].slice(0, 200);
}

export type HermesProfileProbe = {
  name: string;
  isDefault: boolean;
  status: "ok" | "key_required" | "unavailable";
  modelName: string | null;
  /** 数据库里已经配置过这个 profile */
  known: boolean;
  profileId: string | null;
  message: string | null;
};

export type HermesDiscovery = {
  ok: boolean;
  message: string;
  dashboardUrl: string | null;
  gatewayMode: string | null;
  /** dashboard 能列出 profile；manual = 只能手动填写 */
  source: "dashboard" | "manual";
  profiles: HermesProfileProbe[];
};

/**
 * 发现 profile：Hermes API Server 没有「列出 profile」的接口，但 Dashboard 的公开接口 GET /api/status
 * 会返回全部 profile 名与网关模式。拿不到 Dashboard 时退回手动填写，再逐个探测 /p/<name>/v1/models。
 */
export async function discoverHermesProfiles(client: DbClient, actor: AiActor, v: DiscoverHermesProfilesInput): Promise<HermesDiscovery> {
  if (!canUseAi(actor) && !canManageSharedAi(actor)) throw new Error("没有权限执行该操作");
  let baseUrl = v.baseUrl?.trim() || "";
  let allowPrivate = v.allowPrivateNetwork ?? true;
  let dashboardRaw = v.dashboardUrl?.trim() || null;
  let apiKey = v.apiKey?.trim() || null;
  let known: { id: string; name: string; modelName: string | null; baseUrlOverride: string | null; apiKeyEncrypted: string | null }[] = [];
  if (v.providerId) {
    const connection = await requireManageableHermesConnection(client, actor, v.providerId);
    baseUrl = connection.baseUrl;
    allowPrivate = connection.allowPrivateNetwork;
    dashboardRaw = dashboardRaw ?? connection.hermesDashboardUrl;
    const profiles = await client.aiHermesProfile.findMany({ where: { providerId: connection.id }, orderBy: { createdAt: "asc" } });
    known = profiles.map((p) => ({ id: p.id, name: p.name, modelName: p.modelName, baseUrlOverride: p.baseUrlOverride, apiKeyEncrypted: p.apiKeyEncrypted }));
    if (!apiKey) {
      const def = profiles.find((p) => isDefaultHermesProfile(p.name));
      apiKey = decryptApiKey(def?.apiKeyEncrypted) ?? decryptApiKey(connection.apiKeyEncrypted);
    }
  }
  const fail = (message: string): HermesDiscovery => ({ ok: false, message, dashboardUrl: null, gatewayMode: null, source: "manual", profiles: [] });
  if (!baseUrl) return fail("请先填写 Hermes 连接地址，例如 http://192.168.1.10:8642");
  let connectionBase: string;
  let dashboardUrl: string | null;
  try {
    connectionBase = validateAiUrl(baseUrl, { allowPrivate });
    dashboardUrl = dashboardRaw ? validateAiUrl(dashboardRaw, { allowPrivate }) : defaultHermesDashboardUrl(connectionBase);
  } catch (e) {
    return fail(e instanceof Error ? e.message : String(e));
  }

  let names: string[] = [];
  let gatewayMode: string | null = null;
  let source: "dashboard" | "manual" = "manual";
  let dashboardMessage = "";
  if (dashboardUrl) {
    const status = await probeServiceJson({ kind: "HERMES", baseUrl: dashboardUrl, apiKey: null, allowPrivateNetwork: allowPrivate }, "/api/status", 6000);
    const body = status.json as { profiles?: unknown; parked_profiles?: unknown; gateway_mode?: unknown } | null;
    const list = Array.isArray(body?.profiles) ? body!.profiles.filter((x): x is string => typeof x === "string") : [];
    if (status.ok && list.length) {
      names = list;
      gatewayMode = typeof body?.gateway_mode === "string" ? body.gateway_mode : null;
      source = "dashboard";
    } else {
      dashboardMessage = status.ok
        ? "Dashboard 已连通，但没有返回 profile 列表，请手动添加。"
        : `未能从 Dashboard（${dashboardUrl}）读取 profile 列表：${status.error ?? "无响应"}。Hermes Dashboard 默认只监听 127.0.0.1：跨机访问需在其鉴权保护下用 hermes dashboard --host 0.0.0.0 启动；也可以直接手动添加 profile。`;
    }
  }
  if (!names.length) names = ["default", ...known.map((k) => k.name)];
  const unique = [...new Set(names.map((n) => normalizeHermesProfileName(n)).filter((n) => n && HERMES_PROFILE_NAME_RE.test(n)))].slice(0, 20);

  const probes = await Promise.all(
    unique.map(async (name): Promise<HermesProfileProbe> => {
      const saved = known.find((k) => k.name === name);
      const key = saved ? (decryptApiKey(saved.apiKeyEncrypted) ?? apiKey) : apiKey;
      const base = hermesProfileBaseUrl(connectionBase, { name, baseUrlOverride: saved?.baseUrlOverride ?? null });
      const r = await probeServiceJson({ kind: "HERMES", baseUrl: base, apiKey: key, allowPrivateNetwork: allowPrivate }, "/v1/models", 6000);
      const models = (r.json as { data?: { id?: unknown }[] } | null)?.data;
      const modelName = models?.find((m) => typeof m?.id === "string")?.id as string | undefined;
      const status: HermesProfileProbe["status"] = r.ok ? "ok" : r.status === 401 || r.status === 403 ? "key_required" : "unavailable";
      return {
        name,
        isDefault: isDefaultHermesProfile(name),
        status,
        modelName: modelName ?? saved?.modelName ?? (isDefaultHermesProfile(name) ? HERMES_DEFAULT_MODEL : name),
        known: !!saved,
        profileId: saved?.id ?? null,
        message: status === "ok" ? null : status === "key_required" ? "该 profile 需要自己的 API_SERVER_KEY" : (r.error ?? "该 profile 未被网关服务"),
      };
    }),
  );
  const okCount = probes.filter((p) => p.status === "ok").length;
  const message =
    source === "dashboard"
      ? `从 Dashboard 发现 ${unique.length} 个 profile（${okCount} 个已连通）${gatewayMode ? `，网关模式：${gatewayMode}` : ""}`
      : dashboardMessage || "未启用 Dashboard 自动发现，请手动添加 profile。";
  return { ok: true, message, dashboardUrl, gatewayMode, source, profiles: probes };
}

// ── Agent ──

async function ensureAiBotRole(client: DbClient) {
  return client.role.upsert({
    where: { key: AI_BOT_ROLE_KEY },
    create: { key: AI_BOT_ROLE_KEY, name: "AI 机器人", description: "内置 AI Agent 影子账号专用，无任何业务权限", permissions: "[]", permVersion: 2, system: true },
    update: {},
  });
}

async function validateAgentInput(client: DbClient, actor: AiActor, v: CreateAgentInput | UpdateAgentInput, current?: AiAgent) {
  const visibility: AiAgentVisibility = v.visibility;
  if (visibility === "PRIVATE") {
    if (!canUseAi(actor)) throw new AiAdminError("没有权限创建 AI Agent", 403, "forbidden");
  } else if (!canManageSharedAi(actor)) {
    throw new AiAdminError("只有 AI 管理员可以设置全员 / 指定角色可见的共享 Agent", 403, "forbidden");
  }
  const provider = await client.aiProvider.findUnique({ where: { id: v.providerId }, include: { hermesProfiles: true } });
  if (!provider) throw new AiAdminError(NOT_FOUND_PROVIDER, 403, "provider_unavailable");
  assertAgentProvider(provider, actor, visibility, current);
  const wantedProfile = v.hermesProfileId?.trim() || null;
  if (wantedProfile && !provider.hermesProfiles.some((p) => p.id === wantedProfile)) {
    // 传入的 profile 不属于所选连接：按它自己的连接同样校验，系统级 / 他人的连接明确拒绝，而不是静默忽略
    const owner = await client.aiHermesProfile.findUnique({ where: { id: wantedProfile }, include: { provider: true } });
    if (owner) assertAgentProvider(owner.provider, actor, visibility, current);
  }
  let roleIds: string[] = [];
  if (visibility === "ROLES") {
    roleIds = [...new Set(v.visibleRoleIds)];
    if (!roleIds.length) throw new Error("请选择至少一个可见角色");
    const found = await client.role.count({ where: { id: { in: roleIds }, key: { notIn: NON_ASSIGNABLE_ROLE_KEYS } } });
    if (found !== roleIds.length) throw new Error("所选角色不存在");
  }
  if (provider.kind === "HERMES") {
    const profile = wantedProfile ? provider.hermesProfiles.find((p) => p.id === wantedProfile) : provider.hermesProfiles.find((p) => isDefaultHermesProfile(p.name));
    if (!profile) throw new Error("请选择该 Hermes 连接下的 profile");
    if (!profile.enabled) throw new Error("该 Hermes profile 已停用，请先在「Hermes 连接」中启用");
    // Hermes 的记忆与模型由 profile 决定：这三项在 OA 侧清空，避免出现「看起来生效但 Hermes 忽略」的配置；
    // 人设提示词按助手单独保存，每轮注入
    const personaPrompt = v.personaPrompt === undefined ? (current?.personaPrompt ?? null) : normalizePersonaPrompt(v.personaPrompt);
    return { provider, profile, modelOverride: null, systemPrompt: null, temperature: null, personaPrompt, roleIds, visibility };
  }
  const models = parseStringArray(provider.models);
  const modelOverride = v.modelOverride?.trim() || null;
  if (modelOverride && models.length && !models.includes(modelOverride)) throw new Error(`模型「${modelOverride}」不在该模型服务的模型列表中`);
  const extraModels = await client.aiModelCapability.findMany({ where: { providerId: provider.id }, select: { model: true } });
  if (!models.length && extraModels.length) throw new Error("该模型服务只登记了语音识别 / 嵌入 / 重排序模型，没有可用于对话的模型");
  if (modelOverride && extraModels.some((m) => m.model === modelOverride)) throw new Error(`模型「${modelOverride}」不是对话模型，不能用于 Agent`);
  return { provider, profile: null, modelOverride, systemPrompt: v.systemPrompt?.trim() || null, temperature: v.temperature ?? null, personaPrompt: null, roleIds, visibility };
}

export async function createAgent(client: DbClient, actor: AiActor, v: CreateAgentInput) {
  const { provider, profile, modelOverride, systemPrompt, temperature, personaPrompt, roleIds, visibility } = await validateAgentInput(client, actor, v);
  const role = await ensureAiBotRole(client);
  const user = await client.user.create({
    data: {
      email: `bot-${randomBytes(8).toString("hex")}@ai.bot.invalid`,
      name: v.name,
      passwordHash: BOT_PASSWORD_HASH,
      isBot: true,
      active: v.enabled,
      roleId: role.id,
      avatarColor: v.avatarColor,
      title: v.title || BOT_KIND_TITLE[provider.kind === "HERMES" ? "hermes" : "ai"],
    },
  });
  return client.aiAgent.create({
    data: {
      botUserId: user.id,
      providerId: provider.id,
      hermesProfileId: profile?.id ?? null,
      modelOverride,
      systemPrompt,
      temperature,
      personaPrompt,
      enabledTools: JSON.stringify([...new Set(v.enabledTools)]),
      visibility,
      visibleRoleIds: JSON.stringify(roleIds),
      enabled: v.enabled,
      createdById: actor.id,
    },
  });
}

export async function updateAgent(client: DbClient, actor: AiActor, v: UpdateAgentInput) {
  const a = await requireManageableAgent(client, actor, v.id);
  const { provider, profile, modelOverride, systemPrompt, temperature, personaPrompt, roleIds, visibility } = await validateAgentInput(client, actor, v, a);
  await client.user.update({
    where: { id: a.botUserId },
    data: { name: v.name, avatarColor: v.avatarColor, title: v.title || BOT_KIND_TITLE[provider.kind === "HERMES" ? "hermes" : "ai"], active: v.enabled },
  });
  return client.aiAgent.update({
    where: { id: a.id },
    data: {
      providerId: provider.id,
      hermesProfileId: profile?.id ?? null,
      modelOverride,
      systemPrompt,
      temperature,
      personaPrompt,
      enabledTools: JSON.stringify([...new Set(v.enabledTools)]),
      visibility,
      visibleRoleIds: JSON.stringify(roleIds),
      enabled: v.enabled,
    },
  });
}

/**
 * 只修改 Hermes 助手的人设（聊天页快捷入口）：权限与编辑助手相同——
 * 私有助手仅创建者本人（超级管理员也不行），共享助手需要 `settings:ai`。
 */
export async function setAgentPersona(client: DbClient, actor: AiActor, botUserId: string, raw: string | null) {
  const a = await client.aiAgent.findUnique({ where: { botUserId }, include: { provider: { select: { kind: true, scope: true } }, botUser: { select: { id: true, name: true } } } });
  if (!a || !canManageAgent(a, actor)) throw new AiAdminError(NOT_FOUND_AGENT, 404, "not_found");
  if (a.provider.kind !== "HERMES") throw new Error("只有 Hermes 助手支持设置人设");
  if (needsProviderSwitch(a, a.provider, actor)) throw new AiAdminError(AI_LEGACY_SYSTEM_AGENT_HINT, 403, "legacy_system_agent");
  const personaPrompt = normalizePersonaPrompt(raw);
  // 不换 Hermes 会话代次：人设每轮随 system 消息下发，修改立即生效且保留已有对话记忆
  if ((a.personaPrompt ?? null) !== personaPrompt) await client.aiAgent.update({ where: { id: a.id }, data: { personaPrompt } });
  return { agent: a, personaPrompt };
}

/** 停用随时可以；存量违规助手（见 needsProviderSwitch）重新启用前必须先换绑为本人的个人服务 */
export async function setAgentEnabled(client: DbClient, actor: AiActor, agentId: string, enabled: boolean) {
  const a = await requireManageableAgent(client, actor, agentId);
  if (enabled && needsProviderSwitch(a, a.provider, actor)) throw new AiAdminError(AI_LEGACY_SYSTEM_AGENT_ENABLE_HINT, 403, "legacy_system_agent");
  await client.aiAgent.update({ where: { id: a.id }, data: { enabled } });
  await client.user.update({ where: { id: a.botUserId }, data: { active: enabled } });
  return a;
}

/** 删除 Agent；影子账号保留为停用状态，历史消息仍能显示名称与头像 */
export async function deleteAgent(client: DbClient, actor: AiActor, agentId: string) {
  const a = await requireManageableAgent(client, actor, agentId);
  await client.aiAgent.delete({ where: { id: a.id } });
  await client.aiConversationState.deleteMany({ where: { botUserId: a.botUserId } });
  // 主动推送配置不挂外键（见 schema 注释）：随助手一并删除白名单、任务与投递记录
  await client.aiAgentProactiveConfig.deleteMany({ where: { agentId: a.id } });
  await client.user.update({ where: { id: a.botUserId }, data: { active: false } });
  return a;
}

// ── 视图（只含可安全返回前端的字段） ──

export type AiHermesProfileView = {
  id: string;
  name: string;
  isDefault: boolean;
  /** 实际请求地址（默认根路径，其他为 /p/<name>/，或 baseUrlOverride） */
  baseUrl: string;
  baseUrlOverride: string | null;
  modelName: string;
  /** 已配置时为「已配置 (••••abcd)」，明文永不返回 */
  apiKeyMask: string | null;
  enabled: boolean;
  /** 该 profile 下已创建的助手数量（>1 时界面提示共享记忆） */
  agentCount: number;
  /** 当前用户可见、绑定该 profile 的助手（只含名称与启用状态）：首个用于 profile 卡片的「去聊天」 */
  chatAgents: { name: string; enabled: boolean }[];
  lastTestOk: boolean | null;
  lastTestedAt: string | null;
};

/** 供 Agent 表单选择：只含名称与数量，不含地址与密钥 */
export type AiHermesProfileOption = { id: string; name: string; modelName: string; enabled: boolean; agentCount: number };

export type AiProviderView = {
  id: string;
  name: string;
  kind: AiProviderKind;
  scope: AiProviderScope;
  baseUrl: string;
  /** 仅 Hermes 连接有：Dashboard 地址（用于自动发现 profile） */
  hermesDashboardUrl: string | null;
  hermesProfiles: AiHermesProfileView[];
  models: string[];
  defaultModel: string | null;
  allowPrivateNetwork: boolean;
  enabled: boolean;
  /** 已配置时为「已配置 (••••abcd)」，未配置为 null；明文永不返回 */
  apiKeyMask: string | null;
  agentCount: number;
  createdAt: string;
};

/** 供 Agent 表单选择的模型服务（不含地址与密钥信息） */
export type AiProviderOption = {
  id: string;
  name: string;
  kind: AiProviderKind;
  scope: AiProviderScope;
  models: string[];
  defaultModel: string | null;
  hermesProfiles: AiHermesProfileOption[];
};

export type AiAgentView = {
  id: string;
  botUserId: string;
  name: string;
  avatarColor: string;
  title: string | null;
  providerId: string;
  providerName: string;
  providerKind: AiProviderKind;
  providerScope: AiProviderScope;
  /** Hermes Agent：绑定的 profile 与该 profile 下已有的助手数 */
  hermesProfileId: string | null;
  hermesProfileName: string | null;
  profileAgentCount: number;
  modelOverride: string | null;
  effectiveModel: string | null;
  /** 仅可管理者可见 */
  systemPrompt: string | null;
  /** Hermes 助手的人设提示词，仅可管理者可见 */
  personaPrompt: string | null;
  temperature: number | null;
  enabledTools: string[];
  visibility: AiAgentVisibility;
  visibleRoleIds: string[];
  enabled: boolean;
  mine: boolean;
  manageable: boolean;
  /** 仅可管理者：存量私有助手仍绑定系统级服务而当前用户不是 AI 管理员，编辑保存 / 重新启用前须换绑个人服务 */
  needsProviderSwitch: boolean;
  createdAt: string;
};

type ProfileRow = AiHermesProfile & { _count?: { agents: number } };
type ProviderRow = AiProvider & { _count?: { agents: number }; hermesProfiles?: ProfileRow[] };

export function hermesProfileView(connection: Pick<AiProvider, "baseUrl">, p: ProfileRow): AiHermesProfileView {
  return {
    id: p.id,
    name: p.name,
    isDefault: isDefaultHermesProfile(p.name),
    baseUrl: hermesProfileBaseUrl(connection.baseUrl, p),
    baseUrlOverride: p.baseUrlOverride,
    modelName: hermesProfileModel(p),
    apiKeyMask: maskStoredApiKey(p.apiKeyEncrypted),
    enabled: p.enabled,
    agentCount: p._count?.agents ?? 0,
    chatAgents: [],
    lastTestOk: p.lastTestOk,
    lastTestedAt: p.lastTestedAt?.toISOString() ?? null,
  };
}

export function providerView(p: ProviderRow): AiProviderView {
  const profiles = (p.hermesProfiles ?? []).map((x) => hermesProfileView(p, x));
  const defaultProfile = profiles.find((x) => x.isDefault) ?? profiles[0] ?? null;
  return {
    id: p.id,
    name: p.name,
    kind: p.kind as AiProviderKind,
    scope: p.scope as AiProviderScope,
    baseUrl: p.baseUrl,
    hermesDashboardUrl: p.hermesDashboardUrl,
    hermesProfiles: profiles,
    models: parseStringArray(p.models),
    defaultModel: p.kind === "HERMES" ? (defaultProfile?.modelName ?? null) : p.defaultModel,
    allowPrivateNetwork: p.allowPrivateNetwork,
    enabled: p.enabled,
    apiKeyMask: p.kind === "HERMES" ? (defaultProfile?.apiKeyMask ?? null) : maskStoredApiKey(p.apiKeyEncrypted),
    agentCount: p._count?.agents ?? 0,
    createdAt: p.createdAt.toISOString(),
  };
}

/**
 * Agent 表单与聊天只用对话模型：只登记了语音识别 / 嵌入 / 重排序模型、没有任何对话模型的服务不出现在 Agent 的服务下拉框里。
 * 没有登记任何模型的服务保持原样可选（手动填写模型名）。
 */
function isChatProvider(p: AiProvider & { _count?: { capabilityModels?: number } }): boolean {
  if (p.kind === "HERMES") return true;
  return parseStringArray(p.models).length > 0 || !(p._count?.capabilityModels ?? 0);
}

function providerOption(p: ProviderRow): AiProviderOption {
  return {
    id: p.id,
    name: p.name,
    kind: p.kind as AiProviderKind,
    scope: p.scope as AiProviderScope,
    models: parseStringArray(p.models),
    defaultModel: p.defaultModel,
    hermesProfiles: (p.hermesProfiles ?? []).map((x) => ({ id: x.id, name: x.name, modelName: hermesProfileModel(x), enabled: x.enabled, agentCount: x._count?.agents ?? 0 })),
  };
}

const agentInclude = {
  botUser: { select: { name: true, avatarColor: true, title: true, active: true } },
  provider: { select: { name: true, kind: true, scope: true, defaultModel: true, models: true } },
  hermesProfile: { select: { name: true, modelName: true, _count: { select: { agents: true } } } },
} as const;

type AgentRow = AiAgent & {
  botUser: { name: string; avatarColor: string; title: string | null; active: boolean };
  provider: { name: string; kind: string; scope: string; defaultModel: string | null; models: string };
  hermesProfile: { name: string; modelName: string | null; _count: { agents: number } } | null;
};

export function agentView(a: AgentRow, actor: AiActor): AiAgentView {
  const manageable = canManageAgent(a, actor);
  const hermes = a.provider.kind === "HERMES";
  return {
    id: a.id,
    botUserId: a.botUserId,
    name: a.botUser.name,
    avatarColor: a.botUser.avatarColor,
    title: a.botUser.title,
    providerId: a.providerId,
    providerName: a.provider.name,
    providerKind: a.provider.kind as AiProviderKind,
    providerScope: a.provider.scope as AiProviderScope,
    hermesProfileId: a.hermesProfileId,
    hermesProfileName: a.hermesProfile?.name ?? null,
    profileAgentCount: a.hermesProfile?._count.agents ?? 0,
    modelOverride: a.modelOverride,
    effectiveModel: hermes ? hermesProfileModel(a.hermesProfile) : (a.modelOverride ?? a.provider.defaultModel ?? parseStringArray(a.provider.models)[0] ?? null),
    systemPrompt: manageable ? a.systemPrompt : null,
    personaPrompt: manageable && hermes ? a.personaPrompt : null,
    temperature: a.temperature,
    enabledTools: parseStringArray(a.enabledTools),
    visibility: a.visibility as AiAgentVisibility,
    visibleRoleIds: manageable ? parseStringArray(a.visibleRoleIds) : [],
    enabled: a.enabled && a.botUser.active,
    mine: a.createdById === actor.id,
    manageable,
    needsProviderSwitch: manageable && needsProviderSwitch(a, a.provider, actor),
    createdAt: a.createdAt.toISOString(),
  };
}

export type AiSettingsData = {
  canManageShared: boolean;
  /** 有 ai:use：可以创建私有助手并与助手对话 */
  canUseAi: boolean;
  /** 「模型服务」页：只有 OpenAI 兼容 / Anthropic / Gemini */
  personalProviders: AiProviderView[];
  systemProviders: AiProviderView[];
  /** 「Hermes 连接」页：个人 Hermes 连接 + （仅管理员）系统级 Hermes 连接（含各自的 profile） */
  hermesConnections: AiProviderView[];
  /** 新建 / 编辑助手可选的服务：管理员 = 本人的个人服务 + 已启用的系统级服务；普通成员只有本人的个人服务 */
  providerOptions: AiProviderOption[];
  myAgents: AiAgentView[];
  sharedAgents: AiAgentView[];
  availableAgents: AiAgentView[];
  roles: { id: string; name: string }[];
};

/**
 * 设置页数据：严格按创建者与权限过滤，任何查询都不会返回他人的个人服务 / 私有 Agent。
 * 普通成员不加载任何系统级服务 / 连接：既不能用它们建助手，也不应看到其地址与密钥信息（对话使用公共助手不受影响）。
 */
export async function loadAiSettings(client: DbClient, actor: AiActor): Promise<AiSettingsData> {
  await ensureHermesProfiles(client);
  const admin = canManageSharedAi(actor);
  const use = canUseAi(actor);
  const providerInclude = {
    _count: { select: { agents: true, capabilityModels: true } },
    hermesProfiles: { orderBy: { createdAt: "asc" }, include: { _count: { select: { agents: true } } } },
  } as const;
  const [personal, system, mine, shared, available, roles] = await Promise.all([
    use ? client.aiProvider.findMany({ where: { scope: "PERSONAL", createdById: actor.id }, orderBy: { createdAt: "asc" }, include: providerInclude }) : Promise.resolve([]),
    admin ? client.aiProvider.findMany({ where: { scope: "SYSTEM" }, orderBy: { createdAt: "asc" }, include: providerInclude }) : Promise.resolve([]),
    use ? client.aiAgent.findMany({ where: { createdById: actor.id, visibility: "PRIVATE" }, orderBy: { createdAt: "asc" }, include: agentInclude }) : Promise.resolve([]),
    admin ? client.aiAgent.findMany({ where: { visibility: { in: ["ALL", "ROLES"] } }, orderBy: { createdAt: "asc" }, include: agentInclude }) : Promise.resolve([]),
    use
      ? client.aiAgent.findMany({
          where: { AND: [visibleAiAgentWhere(actor), { visibility: { in: ["ALL", "ROLES"] } }, { botUser: { active: true } }] },
          orderBy: { createdAt: "asc" },
          include: agentInclude,
        })
      : Promise.resolve([]),
    admin
      ? client.role.findMany({ where: { key: { notIn: NON_ASSIGNABLE_ROLE_KEYS } }, orderBy: { createdAt: "asc" }, select: { id: true, name: true } })
      : Promise.resolve([]),
  ]);
  const usableSystem = system.filter((p) => p.enabled);
  const personalHermes = personal.filter((p) => p.kind === "HERMES");
  const systemHermes = system.filter((p) => p.kind === "HERMES");
  const hermesConnections = [...personalHermes, ...systemHermes].map(providerView);
  const chatAgents = await visibleProfileAgents(
    client,
    actor,
    hermesConnections.flatMap((c) => c.hermesProfiles.map((p) => p.id)),
  );
  for (const c of hermesConnections) {
    for (const p of c.hermesProfiles) p.chatAgents = (chatAgents.get(p.id) ?? []).map((a) => ({ name: a.name, enabled: a.enabled }));
  }
  return {
    canManageShared: admin,
    canUseAi: use,
    personalProviders: personal.filter((p) => p.kind !== "HERMES").map(providerView),
    systemProviders: system.filter((p) => p.kind !== "HERMES").map(providerView),
    hermesConnections,
    providerOptions: [...personal, ...usableSystem].filter(isChatProvider).map(providerOption),
    myAgents: mine.map((a) => agentView(a, actor)),
    sharedAgents: shared.map((a) => agentView(a, actor)),
    availableAgents: available.filter((a) => isAgentVisibleTo(a, actor)).map((a) => agentView(a, actor)),
    roles,
  };
}
