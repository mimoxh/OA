/**
 * Orca Bot 基座 / 模型 / 推理档位切换（bot.set_model）的纯函数与类型（前后端共用，不依赖 next/* 或数据库）。
 * 目录投影零容忍：凡未通过安全正则的 id 一律丢弃，绝不回流到任何 DTO。
 */
import { redactSecrets, sanitizeOrcaText } from "./redact";
import type { VisibleBotId } from "./visible-bot-shared";

export const MIN_BOT_SET_MODEL_BRIDGE_VERSION = "3.6.0";
export const BOT_MODEL_AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
// 真实模型 id 形如 "gpt-6.2-sol"、"provider/id"、"mimo-v2.5-pro[1M]"
export const BOT_MODEL_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,159}$/;
export const BOT_MODEL_EFFORT_RE = /^[a-z][a-z0-9_-]{0,23}$/;

const SENSITIVE_CATALOG_KEYWORD_RE = /(?:token|secret|passw(?:or)?d|pwd|api[_-]?key|apikey|access[_-]?key|bearer|credential|private[_-]?key|session[_-]?key)/i;
const CATALOG_AT_SUFFIX_RE = /^(?:\d[0-9A-Za-z_-]{0,31}|latest|preview|default)$/;
const SENSITIVE_PATH_SEGMENT_RE = /^(?:users|home|root|private|etc|var|tmp|opt|mnt|srv|volumes|library|applications|system|\.ssh|\.env|\.aws|\.config|\.gnupg)$/i;
const CATALOG_LABEL_RE = /^[\p{L}\p{N} ._:()\[\]\/+@-]+$/u;

/** 目录 id / 标签的敏感形态判定（与 Bridge isSensitiveCatalogText 逐条同规）：命中即整体丢弃，绝不降级展示。 */
export function isSensitiveBotCatalogText(v: unknown): boolean {
  if (typeof v !== "string" || !v) return false;
  if (redactSecrets(v) !== v || sanitizeOrcaText(v) !== v) return true;
  if (SENSITIVE_CATALOG_KEYWORD_RE.test(v)) return true;
  const atCount = (v.match(/@/g) ?? []).length;
  if (atCount > 1) return true;
  if (atCount === 1) {
    const at = v.indexOf("@");
    if (v.slice(0, at).includes(":")) return true;
    if (!CATALOG_AT_SUFFIX_RE.test(v.slice(at + 1))) return true;
  }
  if (v.includes("\\") || v.startsWith("~") || /^[A-Za-z]:[\\/]/.test(v) || v.includes("/.") || v.toLowerCase().includes("file:")) return true;
  if (v.split("/").some((seg) => SENSITIVE_PATH_SEGMENT_RE.test(seg))) return true;
  for (const m of v.matchAll(/[A-Za-z0-9]{20,}/g)) {
    if (/[A-Za-z]/.test(m[0]) && /\d/.test(m[0])) return true;
  }
  return false;
}

export function isSafeBotModelAgent(v: unknown): v is string {
  return typeof v === "string" && BOT_MODEL_AGENT_RE.test(v) && !isSensitiveBotCatalogText(v);
}

export function isSafeBotModelId(v: unknown): v is string {
  return typeof v === "string" && BOT_MODEL_MODEL_RE.test(v) && !v.includes("..") && !v.includes("//") && !isSensitiveBotCatalogText(v);
}

export function isSafeBotModelEffort(v: unknown): v is string {
  return typeof v === "string" && BOT_MODEL_EFFORT_RE.test(v) && !isSensitiveBotCatalogText(v);
}

/** 目录展示标签白名单：非空 1..120、有限标点字符集且不命中敏感形态。 */
export function isSafeBotCatalogLabel(v: unknown): v is string {
  return typeof v === "string" && v.trim().length >= 1 && v.trim().length <= 120 && CATALOG_LABEL_RE.test(v.trim()) && !isSensitiveBotCatalogText(v.trim());
}


export type IngestCatalogAgent = {
  id: string;
  name?: string | null;
  isDefault?: boolean;
  models: {
    id: string;
    label?: string | null;
    isDefault?: boolean;
    efforts?: (string | { value: string; label?: string | null })[];
    defaultEffort?: string | null;
  }[];
  modelsComplete?: boolean;
};

/** ingest 入库前的目录净化：敏感/不安全 id 或显式标签按基座/模型/档位粒度整体丢弃，description 永不入库。 */
export function sanitizeIngestAgentCatalog(agents: readonly unknown[]): IngestCatalogAgent[] {
  const out: IngestCatalogAgent[] = [];
  for (const rawAgent of agents.slice(0, 64)) {
    const ao = (rawAgent && typeof rawAgent === "object" ? rawAgent : {}) as Record<string, unknown>;
    if (!isSafeBotModelAgent(ao.id)) continue;
    const namePresent = typeof ao.name === "string" && ao.name.trim().length > 0;
    if (namePresent && !isSafeBotCatalogLabel(ao.name)) continue;
    const models: NonNullable<IngestCatalogAgent["models"]> = [];
    if (Array.isArray(ao.models)) {
      for (const rawModel of ao.models.slice(0, 128)) {
        const mo = (rawModel && typeof rawModel === "object" ? rawModel : {}) as Record<string, unknown>;
        if (!isSafeBotModelId(mo.id)) continue;
        const labelPresent = typeof mo.label === "string" && mo.label.trim().length > 0;
        if (labelPresent && !isSafeBotCatalogLabel(mo.label)) continue;
        const efforts: NonNullable<IngestCatalogAgent["models"][number]["efforts"]> = [];
        if (Array.isArray(mo.efforts)) {
          for (const rawEffort of mo.efforts.slice(0, 32)) {
            if (typeof rawEffort === "string") {
              if (isSafeBotModelEffort(rawEffort)) efforts.push(rawEffort);
              continue;
            }
            if (!rawEffort || typeof rawEffort !== "object") continue;
            const eo = rawEffort as Record<string, unknown>;
            if (!isSafeBotModelEffort(eo.value)) continue;
            const effortLabelPresent = typeof eo.label === "string" && eo.label.trim().length > 0;
            if (effortLabelPresent && !isSafeBotCatalogLabel(eo.label)) continue;
            efforts.push({ value: eo.value, ...(effortLabelPresent ? { label: (eo.label as string).trim() } : {}) });
          }
        }
        models.push({
          id: mo.id,
          ...(labelPresent ? { label: (mo.label as string).trim() } : {}),
          ...(mo.isDefault === true ? { isDefault: true } : {}),
          efforts,
          defaultEffort: isSafeBotModelEffort(mo.defaultEffort) ? mo.defaultEffort : null,
        });
      }
    }
    out.push({
      id: ao.id,
      ...(namePresent ? { name: (ao.name as string).trim() } : {}),
      ...(ao.isDefault === true ? { isDefault: true } : {}),
      models,
      ...(ao.modelsComplete === false ? { modelsComplete: false } : {}),
    });
  }
  return out;
}

export type BotModelCatalogAgent = {
  id: string;
  name: string | null;
  isDefault: boolean;
  models: {
    id: string;
    label: string;
    isDefault: boolean;
    efforts: { value: string; label: string }[];
    defaultEffort: string | null;
  }[];
};

/** 容忍解析 OrcaInstance.agentsJson（读取侧同样执行零容忍目录净化）。丢弃一切不安全 id / 显式标签；描述不投影。 */
export function parseBotModelCatalog(agentsJson: string | null | undefined): BotModelCatalogAgent[] {
  if (!agentsJson) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(agentsJson);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return sanitizeIngestAgentCatalog(raw).map((a) => ({
    id: a.id,
    name: a.name ?? null,
    isDefault: a.isDefault === true,
    models: a.models.map((m) => ({
      id: m.id,
      label: m.label?.trim() || m.id,
      isDefault: m.isDefault === true,
      efforts: (m.efforts ?? []).map((e) => typeof e === "string" ? { value: e, label: e } : { value: e.value, label: e.label?.trim() || e.value }),
      defaultEffort: isSafeBotModelEffort(m.defaultEffort) ? m.defaultEffort : null,
    })),
  }));
}

export type BotModelSelection = { agent: string; model: string | null; effort: string | null };

export function validateBotModelSelection(
  catalog: BotModelCatalogAgent[],
  sel: BotModelSelection,
): { ok: true } | { ok: false; code: "agent_unavailable" | "model_unavailable" | "effort_unavailable" | "effort_requires_model"; message: string } {
  const agent = catalog.find((a) => a.id === sel.agent);
  if (!agent) return { ok: false, code: "agent_unavailable", message: "该基座在此 Bot 所在主机上不可用，请刷新后重试" };
  if (sel.model === null) {
    if (sel.effort !== null) return { ok: false, code: "effort_requires_model", message: "选择推理档位前必须先指定模型" };
    return { ok: true };
  }
  const model = agent.models.find((m) => m.id === sel.model);
  if (!model) return { ok: false, code: "model_unavailable", message: "该模型在此基座上不可用，请刷新后重试" };
  if (sel.effort !== null && !model.efforts.some((e) => e.value === sel.effort)) {
    return { ok: false, code: "effort_unavailable", message: "该推理档位在此模型上不可用，请刷新后重试" };
  }
  return { ok: true };
}

export type BotModelStateDTO = {
  botId: VisibleBotId;
  /** 查看者能否切换（所有者 / 管理级被授权人）；false 时其余字段一律为空，界面不显示切换器 */
  canManage: boolean;
  current: { agent: string | null; model: string | null; effort: string | null };
  pending: (BotModelSelection & { commandId: string; requestedAt: string; requestedByMe: boolean; hostOffline: boolean }) | null;
  lastError: (BotModelSelection & { message: string; at: string }) | null;
  agents: BotModelCatalogAgent[];
  hostOnline: boolean;
  switchable: boolean;
  unavailableReason: null | "host_unmanaged" | "node_unavailable" | "bridge_upgrade_required" | "cli_unsupported" | "catalog_empty";
  unavailableHint: string | null;
};

export const ORCA_BOT_MODEL_EVENT = "orca.bot.model";

export type BotSetModelReceipt = {
  status: "applied" | "mismatch" | "unverified";
  verified: boolean;
  orcaBotId: string;
  requested: { agent: string; model: string | null; effort: string | null };
  observed: { agent: string | null; model: string | null; effort: string | null } | null;
  applied: { agent: string; model: string | null; effort: string | null } | null;
};

const hasOwn = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/**
 * 回执里的一组 agent / model / effort：三个键必须显式出现（缺键 = 未知，绝不当作 null），值只能是通过白名单的字符串或显式 null。
 * 任一键缺失或值不可读即整组无效。
 */
function receiptSelection(raw: unknown, opts: { nullableAgent: boolean }): { agent: string | null; model: string | null; effort: string | null } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!hasOwn(o, "agent") || !hasOwn(o, "model") || !hasOwn(o, "effort")) return null;
  const agent = o.agent === null ? null : typeof o.agent === "string" && isSafeBotModelAgent(o.agent) ? o.agent : undefined;
  const model = o.model === null ? null : typeof o.model === "string" && isSafeBotModelId(o.model) ? o.model : undefined;
  const effort = o.effort === null ? null : typeof o.effort === "string" && isSafeBotModelEffort(o.effort) ? o.effort : undefined;
  if (agent === undefined || model === undefined || effort === undefined) return null;
  if (agent === null && !opts.nullableAgent) return null;
  return { agent, model, effort };
}

function sameModelSelection(a: { agent: string | null; model: string | null; effort: string | null }, b: { agent: string | null; model: string | null; effort: string | null }): boolean {
  return a.agent === b.agent && a.model === b.model && a.effort === b.effort;
}

/**
 * bot.set_model 桥端回执的严格契约解析；旧版扁平 `{applied:true,…}` 与任何不变量违规一律返回 null。
 * applied 回执必须同时携带完整且显式的 requested / observed / applied（三键齐全），且 observed.agent / model / effort
 * 与 requested、applied 逐字段严格相等：observed 为 null、缺字段或任一字段不一致都不是 applied。
 */
export function parseBotSetModelReceipt(raw: unknown): BotSetModelReceipt | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (o.status !== "applied" && o.status !== "mismatch" && o.status !== "unverified") return null;
  if (typeof o.verified !== "boolean" || typeof o.orcaBotId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/.test(o.orcaBotId) || o.orcaBotId.includes("..") || o.orcaBotId.includes("//")) return null;
  if (!Object.prototype.hasOwnProperty.call(o, "requested") || !Object.prototype.hasOwnProperty.call(o, "observed") || !Object.prototype.hasOwnProperty.call(o, "applied")) return null;
  const requested = receiptSelection(o.requested, { nullableAgent: false });
  if (!requested || !requested.agent) return null;
  let observed: BotSetModelReceipt["observed"] = null;
  if (o.observed !== null && o.observed !== undefined) {
    observed = receiptSelection(o.observed, { nullableAgent: true });
    if (!observed) return null;
  }
  let applied: BotSetModelReceipt["applied"] = null;
  if (o.applied !== null && o.applied !== undefined) {
    const parsed = receiptSelection(o.applied, { nullableAgent: false });
    if (!parsed || !parsed.agent) return null;
    applied = { agent: parsed.agent, model: parsed.model, effort: parsed.effort };
  }
  const receipt: BotSetModelReceipt = {
    status: o.status,
    verified: o.verified,
    orcaBotId: o.orcaBotId,
    requested: { agent: requested.agent, model: requested.model, effort: requested.effort },
    observed,
    applied,
  };
  if (receipt.status === "applied") {
    if (!receipt.verified || !receipt.applied || !receipt.observed) return null;
    if (!sameModelSelection(receipt.applied, receipt.requested) || !sameModelSelection(receipt.observed, receipt.requested) || !sameModelSelection(receipt.observed, receipt.applied)) return null;
  } else if (receipt.status === "mismatch") {
    if (!receipt.verified || receipt.applied !== null) return null;
  } else {
    if (receipt.verified || receipt.applied !== null) return null;
  }
  return receipt;
}

/** OrcaBot.modelSwitchJson 的存储形状 */
export type BotModelSwitchRecord = {
  state: "pending" | "applied" | "failed";
  commandId: string;
  agent: string;
  model: string | null;
  effort: string | null;
  requestedById: string | null;
  requestedAt: string;
  settledAt?: string;
  error?: string;
};

export function parseBotModelSwitchRecord(raw: string | null | undefined): BotModelSwitchRecord | null {
  if (!raw) return null;
  try {
    const o = JSON.parse(raw) as Record<string, unknown>;
    if (!o || typeof o !== "object") return null;
    if (o.state !== "pending" && o.state !== "applied" && o.state !== "failed") return null;
    if (!isSafeBotModelAgent(o.agent)) return null;
    return {
      state: o.state,
      commandId: typeof o.commandId === "string" ? o.commandId : "",
      agent: o.agent,
      model: typeof o.model === "string" ? o.model : null,
      effort: typeof o.effort === "string" ? o.effort : null,
      requestedById: typeof o.requestedById === "string" ? o.requestedById : null,
      requestedAt: typeof o.requestedAt === "string" ? o.requestedAt : "",
      ...(typeof o.settledAt === "string" ? { settledAt: o.settledAt } : {}),
      ...(typeof o.error === "string" ? { error: o.error } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * 依据目录推导下一次切换选择（切换器视图模型）：
 * - 换基座 → 该基座的默认模型（isDefault）与其 defaultEffort（须确属该模型档位）；
 * - 换模型 → 沿用当前档位（新模型仍列出时），否则 defaultEffort，否则 null；model=null 清空档位；
 * - 换档位 → 必须有非空模型；
 * - 目标不在目录 / current.agent 为 null 且非换基座 → null。返回值必过 validateBotModelSelection。
 */
export function nextBotModelSelection(
  agents: BotModelCatalogAgent[],
  current: { agent: string | null; model: string | null; effort: string | null },
  change: { agent: string } | { model: string | null } | { effort: string | null },
): BotModelSelection | null {
  let next: BotModelSelection;
  if ("agent" in change) {
    const agent = agents.find((a) => a.id === change.agent);
    if (!agent) return null;
    const defModel = agent.models.find((m) => m.isDefault) ?? null;
    const effort = defModel && defModel.defaultEffort && defModel.efforts.some((e) => e.value === defModel.defaultEffort) ? defModel.defaultEffort : null;
    next = { agent: agent.id, model: defModel?.id ?? null, effort };
  } else {
    if (!current.agent || !agents.some((a) => a.id === current.agent)) return null;
    const agent = agents.find((a) => a.id === current.agent)!;
    if ("model" in change) {
      if (change.model === null) {
        next = { agent: agent.id, model: null, effort: null };
      } else {
        const model = agent.models.find((m) => m.id === change.model);
        if (!model) return null;
        const keepEffort = current.effort && model.efforts.some((e) => e.value === current.effort) ? current.effort : null;
        const defEffort = model.defaultEffort && model.efforts.some((e) => e.value === model.defaultEffort) ? model.defaultEffort : null;
        next = { agent: agent.id, model: model.id, effort: keepEffort ?? defEffort };
      }
    } else {
      if (!current.model) return null;
      const model = agent.models.find((m) => m.id === current.model);
      if (!model) return null;
      next = { agent: agent.id, model: model.id, effort: change.effort };
    }
  }
  return validateBotModelSelection(agents, next).ok ? next : null;
}

export type BotModelSwitcherView = {
  agentLabel: string;
  modelLabel: string;
  effortLabel: string;
  status: "idle" | "pending" | "failed" | "unavailable";
  statusText: string | null;
  disabled: boolean;
  shown: { agent: string | null; model: string | null; effort: string | null };
};

/** 切换器纯视图模型：shown = 乐观选择 ?? 服务端 pending ?? current；状态优先级 pending > unavailable > failed > idle。 */
export function describeBotModelSwitcher(state: BotModelStateDTO, optimistic: BotModelSelection | null): BotModelSwitcherView {
  const shownSrc: { agent: string | null; model: string | null; effort: string | null } = optimistic ?? state.pending ?? state.current;
  const agentEntry = shownSrc.agent ? state.agents.find((a) => a.id === shownSrc.agent) : null;
  const modelEntry = agentEntry && shownSrc.model ? agentEntry.models.find((m) => m.id === shownSrc.model) : null;
  const effortEntry = modelEntry && shownSrc.effort ? modelEntry.efforts.find((e) => e.value === shownSrc.effort) : null;

  const agentLabel = shownSrc.agent ? agentEntry?.name ?? shownSrc.agent : "未设置";
  const modelLabel = shownSrc.model ? (modelEntry && modelEntry.label !== modelEntry.id ? modelEntry.label : null) ?? shownSrc.model : "默认模型";
  const effortLabel = shownSrc.model
    ? shownSrc.effort
      ? (effortEntry && effortEntry.label !== effortEntry.value ? effortEntry.label : null) ?? shownSrc.effort
      : "默认"
    : "默认";

  const isPending = Boolean(optimistic) || Boolean(state.pending);
  let status: BotModelSwitcherView["status"] = "idle";
  let statusText: string | null = null;
  if (isPending) {
    status = "pending";
    const offline = state.pending?.hostOffline === true || state.hostOnline === false;
    statusText = offline ? "已排队，主机上线后生效" : "切换中…";
  } else if (!state.switchable) {
    status = "unavailable";
    statusText = state.unavailableHint;
  } else if (state.lastError) {
    status = "failed";
    statusText = `切换失败：${state.lastError.message}`;
  }

  return {
    agentLabel,
    modelLabel,
    effortLabel,
    status,
    statusText,
    disabled: isPending || !state.switchable,
    shown: { agent: shownSrc.agent, model: shownSrc.model, effort: shownSrc.effort },
  };
}
