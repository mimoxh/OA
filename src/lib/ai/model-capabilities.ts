/**
 * 模型能力类型（客户端 / 服务端共用的纯函数与常量，不依赖数据库与 next/*）：
 * - CHAT：对话生成，保存在 AiProvider.models（存量模型全部视为对话模型）；
 * - STT / EMBEDDING / RERANK：语音识别、文本嵌入、重排序，保存在 AiModelCapability，永远不进入对话模型下拉框。
 */

export const AI_MODEL_CAPABILITIES = ["CHAT", "STT", "EMBEDDING", "RERANK"] as const;
export type AiModelCapabilityType = (typeof AI_MODEL_CAPABILITIES)[number];

/** 需要单独登记（AiModelCapability）的非对话能力 */
export const AI_EXTRA_CAPABILITIES = ["STT", "EMBEDDING", "RERANK"] as const;
export type AiExtraCapability = (typeof AI_EXTRA_CAPABILITIES)[number];

export const AI_CAPABILITY_LABELS: Record<AiModelCapabilityType, string> = {
  CHAT: "对话",
  STT: "语音识别",
  EMBEDDING: "嵌入",
  RERANK: "重排序",
};

export const AI_CAPABILITY_COLORS = { CHAT: "blue", STT: "purple", EMBEDDING: "green", RERANK: "orange" } as const satisfies Record<AiModelCapabilityType, string>;

export const AI_CAPABILITY_DESCRIPTIONS: Record<AiExtraCapability, string> = {
  STT: "IM 与 AI 输入框的语音输入：录音后转写为文字（兼容 /audio/transcriptions 与 Chat Completions input_audio）",
  EMBEDDING: "云文档与 AI 知识检索的语义向量（OpenAI 兼容 /embeddings）",
  RERANK: "对检索候选片段做相关性精排（通用 /rerank 协议）",
};

export const AI_MODEL_DEFAULT_SCOPES = ["SYSTEM", "PERSONAL"] as const;
export type AiModelDefaultScope = (typeof AI_MODEL_DEFAULT_SCOPES)[number];

/** 系统默认在 AiModelDefault.ownerKey 中的取值（个人偏好为用户 id） */
export const SYSTEM_DEFAULT_OWNER = "SYSTEM";

export function isExtraCapability(v: unknown): v is AiExtraCapability {
  return typeof v === "string" && (AI_EXTRA_CAPABILITIES as readonly string[]).includes(v);
}

const RERANK_RE = /rerank/;
const TTS_RE = /(?:^|[^a-z])tts(?:[^a-z]|$)|[-_]tts|tts[-_]|text[-_]?to[-_]?speech/;
const STT_RE = /whisper|sensevoice|telespeech|paraformer|transcri|speech|(?:^|[^a-z])asr(?:[^a-z]|$)/;
const EMBEDDING_RE = /embed|bge-m3|bge-large|bge-small|bge-base|m3e-/;

/**
 * 按模型 id 的常见命名特征预归类（拉取 /v1/models 时使用，用户可以随时改）：
 * rerank → 重排序；whisper / sensevoice / telespeech / paraformer / asr / speech / transcribe（排除 tts）→ 语音识别；
 * embed / bge-m3 / bge-large / bge-small → 嵌入；其余 → 对话。重排序优先，避免 bge-reranker-v2-m3 被当成嵌入模型。
 */
export function classifyModelId(id: string): AiModelCapabilityType {
  const m = id.trim().toLowerCase();
  if (!m) return "CHAT";
  if (RERANK_RE.test(m)) return "RERANK";
  if (STT_RE.test(m) && !TTS_RE.test(m)) return "STT";
  if (EMBEDDING_RE.test(m)) return "EMBEDDING";
  return "CHAT";
}

export type TypedModel = { model: string; capability: AiModelCapabilityType };

/** 去空白、去重（同名以最后一次的类型为准）、限长 */
export function normalizeTypedModels(list: readonly TypedModel[]): TypedModel[] {
  const map = new Map<string, AiModelCapabilityType>();
  for (const item of list) {
    const model = item.model.trim();
    if (!model || model.length > 200) continue;
    map.delete(model);
    map.set(model, (AI_MODEL_CAPABILITIES as readonly string[]).includes(item.capability) ? item.capability : "CHAT");
  }
  return [...map].slice(0, 200).map(([model, capability]) => ({ model, capability }));
}

/** 表单里的类型化模型列表拆成：对话模型（AiProvider.models）与非对话模型（AiModelCapability） */
export function splitTypedModels(list: readonly TypedModel[]): { chat: string[]; extra: { model: string; capability: AiExtraCapability }[] } {
  const chat: string[] = [];
  const extra: { model: string; capability: AiExtraCapability }[] = [];
  for (const m of normalizeTypedModels(list)) {
    if (m.capability === "CHAT") chat.push(m.model);
    else extra.push({ model: m.model, capability: m.capability });
  }
  return { chat, extra };
}
