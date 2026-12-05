/**
 * 语音识别 / 嵌入 / 重排序模型的登记、默认模型与运行时解析（Server Action、API 路由与测试共用，不依赖 next/*）。
 * 隐私规则与模型服务一致：
 * - 模型挂在模型服务（AiProvider）下，PERSONAL 服务的模型、密钥与测试结果只有创建者本人可见可用（超级管理员同样隔离）；
 * - 系统默认只能由 `settings:ai` 设置，且只能指向系统级服务的模型；个人偏好可指向本人的个人服务或已启用的系统服务；
 * - 运行时：显式指定（需可见）→ 个人偏好 → 系统默认 → 自动选择第一个可用模型（本人的优先）。
 */
import { z } from "zod";
import type { AiModelCapability, AiProvider, Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { AiEndpointConfig } from "./client";
import { AiServiceError } from "./client";
import { canManageProvider, requireManageableProvider } from "./admin";
import { decryptApiKey } from "./secret";
import { validateAiUrl } from "./url";
import { canManageSharedAi, canUseAi, type AiViewer } from "./visibility";
import { normalizeModelList, parseStringArray } from "./shared";
import {
  AI_CAPABILITY_LABELS,
  AI_EXTRA_CAPABILITIES,
  AI_MODEL_DEFAULT_SCOPES,
  SYSTEM_DEFAULT_OWNER,
  type AiExtraCapability,
  type AiModelDefaultScope,
} from "./model-capabilities";
import { synthTestWav } from "./wav";
import { transcribeAudio } from "./speech";
import { createEmbeddings } from "./embeddings";
import { rerankDocuments } from "./rerank";

const NOT_FOUND_MODEL = "模型不存在或无权使用";
/** 只有 OpenAI 兼容协议的服务支持登记非对话模型 */
const CAPABILITY_PROVIDER_KIND = "OPENAI_COMPATIBLE";

export const capabilityModelEntrySchema = z.object({
  model: z.string().trim().min(1, "请填写模型 ID").max(200, "模型 ID 过长"),
  capability: z.enum(AI_EXTRA_CAPABILITIES),
  enabled: z.boolean().default(true),
});
export const capabilityModelListSchema = z.array(capabilityModelEntrySchema).max(200).default([]);
export type CapabilityModelEntryInput = z.input<typeof capabilityModelEntrySchema>;

export const setModelDefaultSchema = z.object({
  scope: z.enum(AI_MODEL_DEFAULT_SCOPES),
  capability: z.enum(AI_EXTRA_CAPABILITIES),
  /** null：清除（个人偏好清除后跟随系统默认） */
  modelId: z.string().min(1).nullable(),
});

export const testCapabilityModelSchema = z.object({
  /** 已保存的模型服务：API Key 留空时使用已保存的 Key */
  providerId: z.string().min(1).optional(),
  baseUrl: z.string().trim().min(1, "请填写服务地址").max(500),
  apiKey: z.string().max(1000).optional(),
  allowPrivateNetwork: z.boolean().optional(),
  model: z.string().trim().min(1, "请填写模型 ID").max(200),
  capability: z.enum(AI_EXTRA_CAPABILITIES),
});

// ── 可见性 ──

/** 解析与使用模型只需要用户 id 与有效权限（AI 工具上下文没有角色列表） */
export type CapabilityViewer = Pick<AiViewer, "id" | "permissions">;

/** 当前用户可使用的某类模型：已启用的系统级服务，或本人的个人服务（且服务与模型都已启用） */
export function visibleCapabilityModelWhere(viewer: CapabilityViewer, capability: AiExtraCapability): Prisma.AiModelCapabilityWhereInput {
  if (!canUseAi(viewer)) return { id: { in: [] } };
  return {
    capability,
    enabled: true,
    provider: {
      is: {
        enabled: true,
        kind: CAPABILITY_PROVIDER_KIND,
        OR: [{ scope: "SYSTEM" }, { scope: "PERSONAL", createdById: viewer.id }],
      },
    },
  };
}

function usableBy(p: Pick<AiProvider, "scope" | "createdById" | "enabled" | "kind">, viewer: CapabilityViewer): boolean {
  if (!canUseAi(viewer) || !p.enabled || p.kind !== CAPABILITY_PROVIDER_KIND) return false;
  return p.scope === "SYSTEM" || (p.scope === "PERSONAL" && !!p.createdById && p.createdById === viewer.id);
}

export function providerEndpoint(p: Pick<AiProvider, "kind" | "baseUrl" | "apiKeyEncrypted" | "allowPrivateNetwork">): AiEndpointConfig {
  return { kind: p.kind, baseUrl: p.baseUrl, apiKey: decryptApiKey(p.apiKeyEncrypted), allowPrivateNetwork: p.allowPrivateNetwork };
}

// ── 登记 ──

/**
 * 整体替换某个模型服务下的非对话模型（随「编辑模型服务」保存）。同名模型若仍在对话模型列表中会被移出，
 * 保证语音识别 / 嵌入 / 重排序模型不会出现在 Agent 与聊天的模型下拉框里。
 */
export async function syncProviderCapabilityModels(client: DbClient, actor: AiViewer, providerId: string, raw: readonly CapabilityModelEntryInput[]) {
  const p = await requireManageableProvider(client, actor, providerId);
  const parsed = capabilityModelListSchema.parse(raw);
  const byModel = new Map<string, z.output<typeof capabilityModelEntrySchema>>();
  for (const e of parsed) {
    byModel.delete(e.model);
    byModel.set(e.model, e);
  }
  const list = [...byModel.values()];
  if (list.length && p.kind !== CAPABILITY_PROVIDER_KIND) throw new Error("语音识别 / 嵌入 / 重排序模型目前仅支持 OpenAI 兼容协议的模型服务");

  const chat = parseStringArray(p.models);
  const extraIds = new Set(list.map((e) => e.model));
  const cleanedChat = normalizeModelList(chat.filter((m) => !extraIds.has(m)));
  if (cleanedChat.length !== chat.length || (p.defaultModel && extraIds.has(p.defaultModel))) {
    await client.aiProvider.update({
      where: { id: p.id },
      data: { models: JSON.stringify(cleanedChat), defaultModel: p.defaultModel && !extraIds.has(p.defaultModel) ? p.defaultModel : (cleanedChat[0] ?? null) },
    });
  }

  const existing = await client.aiModelCapability.findMany({ where: { providerId: p.id } });
  const keep = new Set(list.map((e) => e.model));
  const removed = existing.filter((e) => !keep.has(e.model)).map((e) => e.id);
  if (removed.length) await client.aiModelCapability.deleteMany({ where: { id: { in: removed } } });
  for (const e of list) {
    const cur = existing.find((x) => x.model === e.model);
    if (!cur) {
      await client.aiModelCapability.create({ data: { providerId: p.id, model: e.model, capability: e.capability, enabled: e.enabled } });
    } else if (cur.capability !== e.capability) {
      // 类型变了：之前的测试结果、维度与引用它的默认设置都不再成立
      await client.aiModelDefault.deleteMany({ where: { modelId: cur.id } });
      await client.aiModelCapability.update({
        where: { id: cur.id },
        data: { capability: e.capability, enabled: e.enabled, dimensions: null, lastTestOk: null, lastTestedAt: null, lastTestMessage: null },
      });
    } else if (cur.enabled !== e.enabled) {
      await client.aiModelCapability.update({ where: { id: cur.id }, data: { enabled: e.enabled } });
    }
  }
  return client.aiModelCapability.findMany({ where: { providerId: p.id }, orderBy: { createdAt: "asc" } });
}

// ── 默认模型 ──

export async function setModelDefault(client: DbClient, actor: CapabilityViewer, input: z.input<typeof setModelDefaultSchema>) {
  const v = setModelDefaultSchema.parse(input);
  const scope: AiModelDefaultScope = v.scope;
  if (scope === "SYSTEM" ? !canManageSharedAi(actor) : !canUseAi(actor)) throw new Error("没有权限设置该默认模型");
  const ownerKey = scope === "SYSTEM" ? SYSTEM_DEFAULT_OWNER : actor.id;
  if (!v.modelId) {
    await client.aiModelDefault.deleteMany({ where: { ownerKey, capability: v.capability } });
    return null;
  }
  const m = await client.aiModelCapability.findUnique({ where: { id: v.modelId }, include: { provider: true } });
  if (!m || m.capability !== v.capability) throw new Error(NOT_FOUND_MODEL);
  if (scope === "SYSTEM") {
    // 系统默认对全员生效：只能使用系统级服务，避免把某个人的私有密钥暴露给所有人使用
    if (m.provider.scope !== "SYSTEM") throw new Error("系统默认模型只能选择系统级模型服务中的模型（个人模型服务与密钥仅本人可用）");
  } else if (!usableBy(m.provider, actor) || !m.enabled) {
    throw new Error(NOT_FOUND_MODEL);
  }
  return client.aiModelDefault.upsert({
    where: { ownerKey_capability: { ownerKey, capability: v.capability } },
    create: { ownerKey, scope, capability: v.capability, modelId: m.id, updatedById: actor.id },
    update: { modelId: m.id, scope, updatedById: actor.id },
  });
}

// ── 运行时解析 ──

export type ResolvedCapabilityModel = {
  id: string;
  model: string;
  capability: AiExtraCapability;
  dimensions: number | null;
  providerId: string;
  providerName: string;
  providerScope: string;
  source: "explicit" | "personal" | "system" | "auto";
  endpoint: AiEndpointConfig;
};

type ModelRow = AiModelCapability & { provider: AiProvider };

function resolved(m: ModelRow, source: ResolvedCapabilityModel["source"]): ResolvedCapabilityModel {
  return {
    id: m.id,
    model: m.model,
    capability: m.capability as AiExtraCapability,
    dimensions: m.dimensions,
    providerId: m.providerId,
    providerName: m.provider.name,
    providerScope: m.provider.scope,
    source,
    endpoint: providerEndpoint(m.provider),
  };
}

/**
 * 当前用户本次请求使用哪个模型。没有任何可用模型时返回 null（调用方据此降级，例如回退关键词搜索）。
 * modelId 显式指定时必须对该用户可见，否则抛出「模型不存在或无权使用」。
 */
export async function resolveCapabilityModel(
  client: DbClient,
  viewer: CapabilityViewer,
  capability: AiExtraCapability,
  opts: { modelId?: string | null } = {},
): Promise<ResolvedCapabilityModel | null> {
  if (!canUseAi(viewer)) return null;
  const visible = visibleCapabilityModelWhere(viewer, capability);
  if (opts.modelId) {
    // 可传模型记录 id，也可传模型名（多个服务登记了同名模型时本人的个人服务优先）
    const byId = await client.aiModelCapability.findFirst({ where: { AND: [visible, { id: opts.modelId }] }, include: { provider: true } });
    const byName = byId
      ? []
      : await client.aiModelCapability.findMany({ where: { AND: [visible, { model: opts.modelId }] }, include: { provider: true }, orderBy: { createdAt: "asc" } });
    const m = byId ?? byName.find((x) => x.provider.scope === "PERSONAL") ?? byName[0];
    if (!m) throw new AiServiceError(NOT_FOUND_MODEL, 404);
    return resolved(m, "explicit");
  }
  const defaults = await client.aiModelDefault.findMany({ where: { capability, ownerKey: { in: [viewer.id, SYSTEM_DEFAULT_OWNER] } } });
  for (const [owner, source] of [
    [viewer.id, "personal"],
    [SYSTEM_DEFAULT_OWNER, "system"],
  ] as const) {
    const d = defaults.find((x) => x.ownerKey === owner);
    if (!d) continue;
    const extra: Prisma.AiModelCapabilityWhereInput = owner === SYSTEM_DEFAULT_OWNER ? { provider: { is: { scope: "SYSTEM" } } } : {};
    const m = await client.aiModelCapability.findFirst({ where: { AND: [visible, extra, { id: d.modelId }] }, include: { provider: true } });
    if (m) return resolved(m, source);
  }
  const candidates = await client.aiModelCapability.findMany({ where: visible, include: { provider: true }, orderBy: { createdAt: "asc" }, take: 50 });
  const pick = candidates.find((m) => m.provider.scope === "PERSONAL") ?? candidates[0];
  return pick ? resolved(pick, "auto") : null;
}

// ── 探测（测试连接） ──

export type CapabilityProbeResult = {
  ok: boolean;
  message: string;
  latencyMs: number;
  /** 嵌入模型：实测向量维度 */
  dimensions?: number | null;
  /** 重排序模型：两条候选文档的相关性分数（按原顺序） */
  scores?: number[] | null;
  /** 语音识别：测试音频的转写结果（可能为空） */
  text?: string | null;
};

const PROBE_TIMEOUT_MS = 20_000;
const RERANK_PROBE = {
  query: "OA 系统如何提交请假审批？",
  documents: ["在 OA 的审批中心选择「请假」流程，填写请假时间与事由后提交，由直属上级审批。", "今天午餐食堂供应番茄炒蛋和红烧肉。"],
};

export async function probeCapability(cfg: AiEndpointConfig, model: string, capability: AiExtraCapability): Promise<CapabilityProbeResult> {
  const started = Date.now();
  const label = AI_CAPABILITY_LABELS[capability];
  try {
    if (capability === "STT") {
      const { text } = await transcribeAudio(cfg, { model, audio: synthTestWav(), filename: "oa-probe.wav", mimeType: "audio/wav", timeoutMs: PROBE_TIMEOUT_MS });
      const shown = text ? `返回「${text.slice(0, 40)}${text.length > 40 ? "…" : ""}」` : "测试音频为提示音，返回空文本属正常";
      return { ok: true, message: `语音识别通路正常（16kHz 单声道 WAV 测试音频，${shown}）`, latencyMs: Date.now() - started, text };
    }
    if (capability === "EMBEDDING") {
      const r = await createEmbeddings(cfg, { model, input: ["OA 嵌入模型连通性测试"], timeoutMs: PROBE_TIMEOUT_MS });
      return { ok: true, message: `嵌入可用：返回 ${r.dimensions} 维向量`, latencyMs: Date.now() - started, dimensions: r.dimensions };
    }
    const results = await rerankDocuments(cfg, { model, query: RERANK_PROBE.query, documents: RERANK_PROBE.documents, timeoutMs: PROBE_TIMEOUT_MS });
    const scores = RERANK_PROBE.documents.map((_, i) => results.find((r) => r.index === i)?.score ?? null);
    const fmt = (n: number | null) => (n === null ? "—" : n.toFixed(4));
    return {
      ok: true,
      message: `重排序可用：相关文档得分 ${fmt(scores[0])}，无关文档得分 ${fmt(scores[1])}`,
      latencyMs: Date.now() - started,
      scores: scores.map((s) => s ?? 0),
    };
  } catch (e) {
    return { ok: false, message: `${label}测试失败：${e instanceof Error ? e.message : String(e)}`, latencyMs: Date.now() - started };
  }
}

/** 设置页「测试」：编辑已有服务且 API Key 留空时使用已保存的 Key；测试结果写回已登记的模型 */
export async function testCapabilityModel(client: DbClient, actor: AiViewer, input: z.input<typeof testCapabilityModelSchema>): Promise<CapabilityProbeResult> {
  const v = testCapabilityModelSchema.parse(input);
  if (!canUseAi(actor) && !canManageSharedAi(actor)) throw new Error("没有权限执行该操作");
  let apiKey = v.apiKey?.trim() || null;
  let allowPrivate = v.allowPrivateNetwork ?? false;
  let provider: AiProvider | null = null;
  if (v.providerId) {
    provider = await requireManageableProvider(client, actor, v.providerId);
    if (provider.kind !== CAPABILITY_PROVIDER_KIND) throw new Error("语音识别 / 嵌入 / 重排序模型目前仅支持 OpenAI 兼容协议的模型服务");
    if (!apiKey) apiKey = decryptApiKey(provider.apiKeyEncrypted);
    if (v.allowPrivateNetwork === undefined) allowPrivate = provider.allowPrivateNetwork;
  }
  let baseUrl: string;
  try {
    baseUrl = validateAiUrl(v.baseUrl, { allowPrivate });
  } catch (e) {
    return { ok: false, message: e instanceof Error ? e.message : String(e), latencyMs: 0 };
  }
  const result = await probeCapability({ kind: CAPABILITY_PROVIDER_KIND, baseUrl, apiKey, allowPrivateNetwork: allowPrivate }, v.model, v.capability);
  if (provider) {
    const entry = await client.aiModelCapability.findUnique({ where: { providerId_model: { providerId: provider.id, model: v.model } } });
    if (entry && entry.capability === v.capability) {
      await client.aiModelCapability.update({
        where: { id: entry.id },
        data: {
          lastTestOk: result.ok,
          lastTestedAt: new Date(),
          lastTestMessage: result.message.slice(0, 300),
          ...(result.ok && result.dimensions ? { dimensions: result.dimensions } : {}),
        },
      });
    }
  }
  return result;
}

// ── 视图 ──

export type CapabilityModelView = {
  id: string;
  model: string;
  capability: AiExtraCapability;
  enabled: boolean;
  dimensions: number | null;
  lastTestOk: boolean | null;
  lastTestedAt: string | null;
  lastTestMessage: string | null;
};

export type CapabilityModelOption = {
  id: string;
  model: string;
  capability: AiExtraCapability;
  providerId: string;
  providerName: string;
  providerScope: string;
  dimensions: number | null;
};

export type CapabilityDefaultView = { modelId: string; model: string; providerName: string; providerScope: string; usable: boolean } | null;

export type EffectiveCapabilityView = { model: string; providerName: string; source: ResolvedCapabilityModel["source"]; dimensions: number | null } | null;

export type CapabilitySettingsData = {
  /** 设置页可见的模型服务（本人的个人服务；管理员另含全部系统服务）下登记的非对话模型 */
  byProvider: Record<string, CapabilityModelView[]>;
  systemDefaults: Record<AiExtraCapability, CapabilityDefaultView>;
  personalDefaults: Record<AiExtraCapability, CapabilityDefaultView>;
  effective: Record<AiExtraCapability, EffectiveCapabilityView>;
  /** 系统默认可选项：仅系统级服务的模型（只有管理员拿得到） */
  systemOptions: CapabilityModelOption[];
  /** 个人偏好可选项：本人的个人服务 + 已启用的系统服务 */
  personalOptions: CapabilityModelOption[];
};

function modelView(m: AiModelCapability): CapabilityModelView {
  return {
    id: m.id,
    model: m.model,
    capability: m.capability as AiExtraCapability,
    enabled: m.enabled,
    dimensions: m.dimensions,
    lastTestOk: m.lastTestOk,
    lastTestedAt: m.lastTestedAt?.toISOString() ?? null,
    lastTestMessage: m.lastTestMessage,
  };
}

function optionView(m: ModelRow): CapabilityModelOption {
  return {
    id: m.id,
    model: m.model,
    capability: m.capability as AiExtraCapability,
    providerId: m.providerId,
    providerName: m.provider.name,
    providerScope: m.provider.scope,
    dimensions: m.dimensions,
  };
}

const emptyByCap = <T,>(v: T): Record<AiExtraCapability, T> => ({ STT: v, EMBEDDING: v, RERANK: v });

/** 设置页数据：严格按创建者与权限过滤，任何查询都不会返回他人的个人服务下的模型 */
export async function loadCapabilitySettings(client: DbClient, actor: AiViewer): Promise<CapabilitySettingsData> {
  const admin = canManageSharedAi(actor);
  const use = canUseAi(actor);
  const providerWhere: Prisma.AiProviderWhereInput[] = [];
  if (use) providerWhere.push({ scope: "PERSONAL", createdById: actor.id });
  if (admin) providerWhere.push({ scope: "SYSTEM" });
  const rows = providerWhere.length
    ? await client.aiModelCapability.findMany({ where: { provider: { is: { OR: providerWhere } } }, include: { provider: true }, orderBy: { createdAt: "asc" } })
    : [];
  const byProvider: Record<string, CapabilityModelView[]> = {};
  for (const r of rows) {
    if (!canManageProvider(r.provider, actor)) continue;
    (byProvider[r.providerId] ??= []).push(modelView(r));
  }
  const personalOptionsRows = use
    ? await client.aiModelCapability.findMany({
        where: { OR: AI_EXTRA_CAPABILITIES.map((c) => visibleCapabilityModelWhere(actor, c)) },
        include: { provider: true },
        orderBy: { createdAt: "asc" },
      })
    : [];
  const systemOptionsRows = admin
    ? await client.aiModelCapability.findMany({ where: { provider: { is: { scope: "SYSTEM", kind: CAPABILITY_PROVIDER_KIND } } }, include: { provider: true }, orderBy: { createdAt: "asc" } })
    : [];
  const defaults = await client.aiModelDefault.findMany({
    where: { ownerKey: { in: [SYSTEM_DEFAULT_OWNER, actor.id] } },
    include: { model: { include: { provider: true } } },
  });
  const systemDefaults = emptyByCap<CapabilityDefaultView>(null);
  const personalDefaults = emptyByCap<CapabilityDefaultView>(null);
  for (const d of defaults) {
    if (!(AI_EXTRA_CAPABILITIES as readonly string[]).includes(d.capability)) continue;
    const cap = d.capability as AiExtraCapability;
    const p = d.model.provider;
    const isSystem = d.ownerKey === SYSTEM_DEFAULT_OWNER;
    // 个人偏好可能指向自己的个人服务；系统默认只会指向系统服务，名称可以展示给成员
    if (!isSystem && p.scope === "PERSONAL" && p.createdById !== actor.id) continue;
    const view = {
      modelId: d.modelId,
      model: d.model.model,
      providerName: p.name,
      providerScope: p.scope,
      usable: d.model.enabled && usableBy(p, actor) && (!isSystem || p.scope === "SYSTEM"),
    };
    if (isSystem) systemDefaults[cap] = view;
    else personalDefaults[cap] = view;
  }
  const effective = emptyByCap<EffectiveCapabilityView>(null);
  for (const cap of AI_EXTRA_CAPABILITIES) {
    const r = await resolveCapabilityModel(client, actor, cap);
    effective[cap] = r ? { model: r.model, providerName: r.providerName, source: r.source, dimensions: r.dimensions } : null;
  }
  return {
    byProvider,
    systemDefaults,
    personalDefaults,
    effective,
    systemOptions: systemOptionsRows.map(optionView),
    personalOptions: personalOptionsRows.map(optionView),
  };
}

/** 输入框（语音输入）与 API 使用：只返回当前用户可用的模型名称，不含地址与密钥 */
export async function capabilityStatus(client: DbClient, viewer: CapabilityViewer) {
  const out = emptyByCap<{ available: boolean; model: string | null; providerName: string | null }>({ available: false, model: null, providerName: null });
  if (!canUseAi(viewer)) return { canUse: false, canConfigure: false, ...out };
  for (const cap of AI_EXTRA_CAPABILITIES) {
    const r = await resolveCapabilityModel(client, viewer, cap);
    out[cap] = { available: !!r, model: r?.model ?? null, providerName: r?.providerName ?? null };
  }
  return { canUse: true, canConfigure: true, ...out };
}
