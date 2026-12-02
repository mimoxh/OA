/**
 * AI 模型服务与 Agent 的管理逻辑（Server Action 与测试共用，不依赖 next/*）。
 * 隐私规则：
 * - PERSONAL 模型服务、PRIVATE Agent 只有创建者本人可见可管（超级管理员同样隔离）；
 * - SYSTEM 模型服务与 ALL / ROLES 共享 Agent 由 `settings:ai` 管理；共享 Agent 只能使用 SYSTEM 模型服务；
 * - API Key 只保存密文，视图中只返回脱敏后的末 4 位。
 */
import { randomBytes } from "node:crypto";
import { z } from "zod";
import type { AiAgent, AiProvider } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { BOT_PASSWORD_HASH, BOT_ROLE_KEY } from "@/lib/im/webhook-admin";
import { decryptApiKey, encryptApiKey, maskStoredApiKey } from "./secret";
import { validateAiUrl } from "./url";
import { testAiConnection, type AiConnectionResult } from "./client";
import { canManageSharedAi, canUseAi, isAgentVisibleTo, visibleAiAgentWhere, type AiViewer } from "./visibility";
import {
  AI_AGENT_VISIBILITIES,
  AI_PROVIDER_KINDS,
  AI_PROVIDER_SCOPES,
  AI_TOOL_NAMES,
  BOT_KIND_TITLE,
  HERMES_DEFAULT_MODEL,
  normalizeModelList,
  parseStringArray,
  type AiAgentVisibility,
  type AiProviderKind,
  type AiProviderScope,
  type AiToolName,
} from "./shared";

export const AI_BOT_ROLE_KEY = "ai_bot";
export const NON_ASSIGNABLE_ROLE_KEYS = [BOT_ROLE_KEY, AI_BOT_ROLE_KEY];

export type AiActor = AiViewer;

const NOT_FOUND_PROVIDER = "模型服务不存在或无权访问";
const NOT_FOUND_AGENT = "AI Agent 不存在或无权访问";

const id = z.string().min(1);
const optionalText = (max: number, label: string) => z.string().trim().max(max, `${label}不能超过 ${max} 字`).optional();

const providerFields = {
  name: z.string().trim().min(1, "请填写名称").max(40, "名称不能超过 40 字"),
  kind: z.enum(AI_PROVIDER_KINDS),
  baseUrl: z.string().trim().min(1, "请填写服务地址").max(500, "服务地址过长"),
  /** 留空：新建时表示不使用 Key，编辑时表示不修改 */
  apiKey: z.string().max(1000, "API Key 过长").optional(),
  models: z.array(z.string().max(2000)).max(200).default([]),
  defaultModel: z.string().trim().max(200).nullish(),
  allowPrivateNetwork: z.boolean().optional(),
  enabled: z.boolean().default(true),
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
});

const color = z.string().regex(/^#[0-9a-fA-F]{6}$/, "颜色格式不正确");

const agentFields = {
  name: z.string().trim().min(1, "请填写 Agent 名称").max(30, "名称不能超过 30 字"),
  avatarColor: color,
  title: optionalText(30, "副标题"),
  providerId: id,
  modelOverride: z.string().trim().max(200).nullish(),
  systemPrompt: z.string().max(4000, "系统提示词不能超过 4000 字").nullish(),
  temperature: z.number().min(0, "温度范围 0–2").max(2, "温度范围 0–2").nullish(),
  enabledTools: z.array(z.enum(AI_TOOL_NAMES as [AiToolName, ...AiToolName[]])).max(20).default([]),
  visibility: z.enum(AI_AGENT_VISIBILITIES).default("PRIVATE"),
  visibleRoleIds: z.array(id).max(50).default([]),
  enabled: z.boolean().default(true),
};

export const createAgentSchema = z.object(agentFields);
export const updateAgentSchema = z.object({ ...agentFields, id });

export type CreateProviderInput = z.output<typeof createProviderSchema>;
export type UpdateProviderInput = z.output<typeof updateProviderSchema>;
export type TestProviderInput = z.output<typeof testProviderSchema>;
export type CreateAgentInput = z.output<typeof createAgentSchema>;
export type UpdateAgentInput = z.output<typeof updateAgentSchema>;

// ── 权限判断 ──

export function canManageProvider(p: Pick<AiProvider, "scope" | "createdById">, actor: AiActor): boolean {
  if (p.scope === "SYSTEM") return canManageSharedAi(actor);
  return canUseAi(actor) && !!p.createdById && p.createdById === actor.id;
}

/** 可否让 PRIVATE Agent 使用该服务：自己的 PERSONAL 服务，或已启用的 SYSTEM 服务 */
function canUseProvider(p: Pick<AiProvider, "scope" | "createdById" | "enabled">, actor: AiActor): boolean {
  if (p.scope === "SYSTEM") return canUseAi(actor) && p.enabled;
  return canUseAi(actor) && p.createdById === actor.id;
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

export async function requireManageableAgent(client: DbClient, actor: AiActor, agentId: string) {
  const a = await client.aiAgent.findUnique({ where: { id: agentId }, include: { botUser: { select: { id: true, name: true } } } });
  if (!a || !canManageAgent(a, actor)) throw new Error(NOT_FOUND_AGENT);
  return a;
}

// ── 模型服务 ──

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

export async function createProvider(client: DbClient, actor: AiActor, v: CreateProviderInput): Promise<AiProvider> {
  const scope: AiProviderScope = v.scope;
  if (scope === "SYSTEM" ? !canManageSharedAi(actor) : !canUseAi(actor)) throw new Error("没有权限创建该类型的模型服务");
  const allowPrivateNetwork = resolveAllowPrivate(v.kind, v.allowPrivateNetwork);
  const baseUrl = validateAiUrl(v.baseUrl, { allowPrivate: allowPrivateNetwork });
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
      createdById: actor.id,
    },
  });
}

export async function updateProvider(client: DbClient, actor: AiActor, v: UpdateProviderInput): Promise<AiProvider> {
  const p = await requireManageableProvider(client, actor, v.id);
  const allowPrivateNetwork = resolveAllowPrivate(v.kind, v.allowPrivateNetwork ?? p.allowPrivateNetwork);
  const baseUrl = validateAiUrl(v.baseUrl, { allowPrivate: allowPrivateNetwork });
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
  if (used > 0) throw new Error(`该模型服务仍被 ${used} 个 Agent 使用，请先删除或改用其他服务，或先停用该服务`);
  await client.aiProvider.delete({ where: { id: p.id } });
  return p;
}

/** 测试连接 / 拉取模型：编辑已有服务且 API Key 留空时使用已保存的 Key（需对该服务有管理权） */
export async function testProvider(client: DbClient, actor: AiActor, v: TestProviderInput): Promise<AiConnectionResult> {
  if (!canUseAi(actor) && !canManageSharedAi(actor)) throw new Error("没有权限执行该操作");
  let apiKey = v.apiKey?.trim() || null;
  let allowPrivate = resolveAllowPrivate(v.kind, v.allowPrivateNetwork);
  if (v.id) {
    const p = await requireManageableProvider(client, actor, v.id);
    if (!apiKey) apiKey = decryptApiKey(p.apiKeyEncrypted);
    if (v.allowPrivateNetwork === undefined) allowPrivate = p.allowPrivateNetwork;
  }
  let baseUrl: string;
  try {
    baseUrl = validateAiUrl(v.baseUrl, { allowPrivate });
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e), models: [], latencyMs: 0, health: null };
  }
  return testAiConnection({ kind: v.kind, baseUrl, apiKey, allowPrivateNetwork: allowPrivate });
}

// ── Agent ──

async function ensureAiBotRole(client: DbClient) {
  return client.role.upsert({
    where: { key: AI_BOT_ROLE_KEY },
    create: { key: AI_BOT_ROLE_KEY, name: "AI 机器人", description: "内置 AI Agent 影子账号专用，无任何业务权限", permissions: "[]", permVersion: 2, system: true },
    update: {},
  });
}

async function validateAgentInput(client: DbClient, actor: AiActor, v: CreateAgentInput, current?: AiAgent) {
  const visibility: AiAgentVisibility = v.visibility;
  if (visibility === "PRIVATE") {
    if (!canUseAi(actor)) throw new Error("没有权限创建 AI Agent");
  } else if (!canManageSharedAi(actor)) {
    throw new Error("只有 AI 管理员可以设置全员 / 指定角色可见的共享 Agent");
  }
  const provider = await client.aiProvider.findUnique({ where: { id: v.providerId } });
  const keepsProvider = current && current.providerId === v.providerId;
  if (!provider) throw new Error(NOT_FOUND_PROVIDER);
  if (visibility === "PRIVATE") {
    if (!canUseProvider(provider, actor) && !(keepsProvider && provider.scope === "SYSTEM")) throw new Error(NOT_FOUND_PROVIDER);
  } else if (provider.scope !== "SYSTEM") {
    throw new Error("共享 Agent 只能使用系统级模型服务（个人模型服务与密钥仅本人可用）");
  }
  const models = parseStringArray(provider.models);
  const modelOverride = v.modelOverride?.trim() || null;
  if (modelOverride && models.length && !models.includes(modelOverride)) throw new Error(`模型「${modelOverride}」不在该模型服务的模型列表中`);
  let roleIds: string[] = [];
  if (visibility === "ROLES") {
    roleIds = [...new Set(v.visibleRoleIds)];
    if (!roleIds.length) throw new Error("请选择至少一个可见角色");
    const found = await client.role.count({ where: { id: { in: roleIds }, key: { notIn: NON_ASSIGNABLE_ROLE_KEYS } } });
    if (found !== roleIds.length) throw new Error("所选角色不存在");
  }
  return { provider, modelOverride, roleIds, visibility };
}

export async function createAgent(client: DbClient, actor: AiActor, v: CreateAgentInput) {
  const { provider, modelOverride, roleIds, visibility } = await validateAgentInput(client, actor, v);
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
      modelOverride,
      systemPrompt: v.systemPrompt?.trim() || null,
      temperature: v.temperature ?? null,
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
  const { provider, modelOverride, roleIds, visibility } = await validateAgentInput(client, actor, v, a);
  await client.user.update({
    where: { id: a.botUserId },
    data: { name: v.name, avatarColor: v.avatarColor, title: v.title || BOT_KIND_TITLE[provider.kind === "HERMES" ? "hermes" : "ai"], active: v.enabled },
  });
  return client.aiAgent.update({
    where: { id: a.id },
    data: {
      providerId: provider.id,
      modelOverride,
      systemPrompt: v.systemPrompt?.trim() || null,
      temperature: v.temperature ?? null,
      enabledTools: JSON.stringify([...new Set(v.enabledTools)]),
      visibility,
      visibleRoleIds: JSON.stringify(roleIds),
      enabled: v.enabled,
    },
  });
}

export async function setAgentEnabled(client: DbClient, actor: AiActor, agentId: string, enabled: boolean) {
  const a = await requireManageableAgent(client, actor, agentId);
  await client.aiAgent.update({ where: { id: a.id }, data: { enabled } });
  await client.user.update({ where: { id: a.botUserId }, data: { active: enabled } });
  return a;
}

/** 删除 Agent；影子账号保留为停用状态，历史消息仍能显示名称与头像 */
export async function deleteAgent(client: DbClient, actor: AiActor, agentId: string) {
  const a = await requireManageableAgent(client, actor, agentId);
  await client.aiAgent.delete({ where: { id: a.id } });
  await client.aiConversationState.deleteMany({ where: { botUserId: a.botUserId } });
  await client.user.update({ where: { id: a.botUserId }, data: { active: false } });
  return a;
}

// ── 视图（只含可安全返回前端的字段） ──

export type AiProviderView = {
  id: string;
  name: string;
  kind: AiProviderKind;
  scope: AiProviderScope;
  baseUrl: string;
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
export type AiProviderOption = { id: string; name: string; kind: AiProviderKind; scope: AiProviderScope; models: string[]; defaultModel: string | null };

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
  modelOverride: string | null;
  effectiveModel: string | null;
  /** 仅可管理者可见 */
  systemPrompt: string | null;
  temperature: number | null;
  enabledTools: string[];
  visibility: AiAgentVisibility;
  visibleRoleIds: string[];
  enabled: boolean;
  mine: boolean;
  manageable: boolean;
  createdAt: string;
};

type ProviderRow = AiProvider & { _count?: { agents: number } };

export function providerView(p: ProviderRow): AiProviderView {
  return {
    id: p.id,
    name: p.name,
    kind: p.kind as AiProviderKind,
    scope: p.scope as AiProviderScope,
    baseUrl: p.baseUrl,
    models: parseStringArray(p.models),
    defaultModel: p.defaultModel,
    allowPrivateNetwork: p.allowPrivateNetwork,
    enabled: p.enabled,
    apiKeyMask: maskStoredApiKey(p.apiKeyEncrypted),
    agentCount: p._count?.agents ?? 0,
    createdAt: p.createdAt.toISOString(),
  };
}

function providerOption(p: AiProvider): AiProviderOption {
  return { id: p.id, name: p.name, kind: p.kind as AiProviderKind, scope: p.scope as AiProviderScope, models: parseStringArray(p.models), defaultModel: p.defaultModel };
}

const agentInclude = {
  botUser: { select: { name: true, avatarColor: true, title: true, active: true } },
  provider: { select: { name: true, kind: true, scope: true, defaultModel: true, models: true } },
} as const;

type AgentRow = AiAgent & {
  botUser: { name: string; avatarColor: string; title: string | null; active: boolean };
  provider: { name: string; kind: string; scope: string; defaultModel: string | null; models: string };
};

export function agentView(a: AgentRow, actor: AiActor): AiAgentView {
  const manageable = canManageAgent(a, actor);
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
    modelOverride: a.modelOverride,
    effectiveModel: a.modelOverride ?? a.provider.defaultModel ?? parseStringArray(a.provider.models)[0] ?? null,
    systemPrompt: manageable ? a.systemPrompt : null,
    temperature: a.temperature,
    enabledTools: parseStringArray(a.enabledTools),
    visibility: a.visibility as AiAgentVisibility,
    visibleRoleIds: manageable ? parseStringArray(a.visibleRoleIds) : [],
    enabled: a.enabled && a.botUser.active,
    mine: a.createdById === actor.id,
    manageable,
    createdAt: a.createdAt.toISOString(),
  };
}

export type AiSettingsData = {
  canManageShared: boolean;
  personalProviders: AiProviderView[];
  /** 管理员可见完整信息；普通成员为空数组（只通过 providerOptions 选择） */
  systemProviders: AiProviderView[];
  providerOptions: AiProviderOption[];
  myAgents: AiAgentView[];
  sharedAgents: AiAgentView[];
  availableAgents: AiAgentView[];
  roles: { id: string; name: string }[];
};

/** 设置页数据：严格按创建者与权限过滤，任何查询都不会返回他人的个人服务 / 私有 Agent */
export async function loadAiSettings(client: DbClient, actor: AiActor): Promise<AiSettingsData> {
  const admin = canManageSharedAi(actor);
  const use = canUseAi(actor);
  const [personal, system, mine, shared, available, roles] = await Promise.all([
    use
      ? client.aiProvider.findMany({ where: { scope: "PERSONAL", createdById: actor.id }, orderBy: { createdAt: "asc" }, include: { _count: { select: { agents: true } } } })
      : Promise.resolve([]),
    admin || use
      ? client.aiProvider.findMany({
          where: { scope: "SYSTEM", ...(admin ? {} : { enabled: true }) },
          orderBy: { createdAt: "asc" },
          include: { _count: { select: { agents: true } } },
        })
      : Promise.resolve([]),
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
  return {
    canManageShared: admin,
    personalProviders: personal.map(providerView),
    systemProviders: admin ? system.map(providerView) : [],
    providerOptions: [...personal, ...usableSystem].map(providerOption),
    myAgents: mine.map((a) => agentView(a, actor)),
    sharedAgents: shared.map((a) => agentView(a, actor)),
    availableAgents: available.filter((a) => isAgentVisibleTo(a, actor)).map((a) => agentView(a, actor)),
    roles,
  };
}
