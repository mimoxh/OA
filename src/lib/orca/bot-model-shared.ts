/**
 * Orca Bot 基座 / 模型 / 推理档位切换（bot.set_model）的纯函数与类型（前后端共用，不依赖 next/* 或数据库）。
 * 目录投影零容忍：凡未通过安全正则的 id 一律丢弃，绝不回流到任何 DTO。
 */
import { sanitizeOrcaText } from "./redact";

export const MIN_BOT_SET_MODEL_BRIDGE_VERSION = "3.6.0";
export const BOT_MODEL_AGENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
// 真实模型 id 形如 "gpt-6.2-sol"、"provider/id"、"mimo-v2.5-pro[1M]"
export const BOT_MODEL_MODEL_RE = /^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,159}$/;
export const BOT_MODEL_EFFORT_RE = /^[a-z][a-z0-9_-]{0,23}$/;

export function isSafeBotModelAgent(v: unknown): v is string {
  return typeof v === "string" && BOT_MODEL_AGENT_RE.test(v);
}

export function isSafeBotModelId(v: unknown): v is string {
  return typeof v === "string" && BOT_MODEL_MODEL_RE.test(v) && !v.includes("..") && !v.includes("//");
}

export function isSafeBotModelEffort(v: unknown): v is string {
  return typeof v === "string" && BOT_MODEL_EFFORT_RE.test(v);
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

function clipSanitize(input: string, max: number): string {
  return sanitizeOrcaText(input).slice(0, max);
}

/** 容忍解析 OrcaInstance.agentsJson（ingest agentSchema 的形状：efforts 为字符串或 {value,label}）。丢弃一切 id 不安全的基座/模型/档位；描述不投影。 */
export function parseBotModelCatalog(agentsJson: string | null | undefined): BotModelCatalogAgent[] {
  if (!agentsJson) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(agentsJson);
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  const out: BotModelCatalogAgent[] = [];
  for (const a of raw.slice(0, 64)) {
    const ao = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
    if (!isSafeBotModelAgent(ao.id)) continue;
    const models: BotModelCatalogAgent["models"] = [];
    if (Array.isArray(ao.models)) {
      for (const m of ao.models.slice(0, 128)) {
        const mo = (m && typeof m === "object" ? m : {}) as Record<string, unknown>;
        if (!isSafeBotModelId(mo.id)) continue;
        const efforts: { value: string; label: string }[] = [];
        if (Array.isArray(mo.efforts)) {
          for (const e of mo.efforts.slice(0, 32)) {
            if (typeof e === "string") {
              if (isSafeBotModelEffort(e)) efforts.push({ value: e, label: e });
            } else if (e && typeof e === "object") {
              const eo = e as Record<string, unknown>;
              if (!isSafeBotModelEffort(eo.value)) continue;
              const label = typeof eo.label === "string" && eo.label.trim() ? clipSanitize(eo.label, 120) : eo.value;
              efforts.push({ value: eo.value, label });
            }
          }
        }
        const labelRaw = typeof mo.label === "string" && mo.label.trim() ? clipSanitize(mo.label, 120) : mo.id;
        models.push({
          id: mo.id,
          label: labelRaw,
          isDefault: mo.isDefault === true,
          efforts,
          defaultEffort: isSafeBotModelEffort(mo.defaultEffort) ? mo.defaultEffort : null,
        });
      }
    }
    out.push({
      id: ao.id,
      name: typeof ao.name === "string" && ao.name.trim() ? clipSanitize(ao.name, 80) : null,
      isDefault: ao.isDefault === true,
      models,
    });
  }
  return out;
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
  botId: string;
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
