/**
 * 语音识别 / 嵌入 / 重排序的 HTTP 接口实现（API 路由只做鉴权与请求解析，这里不依赖 next/*，便于测试）。
 * 错误统一抛 CapabilityApiError：status 是返回给浏览器的状态码，上游服务的 401 / 404 等一律映射为 502，
 * 避免前端把「模型服务密钥错误」误判为「登录过期」。
 */
import { z } from "zod";
import type { DbClient } from "@/lib/db";
import { AiServiceError } from "./client";
import { AI_CAPABILITY_LABELS, type AiExtraCapability } from "./model-capabilities";
import { resolveCapabilityModel, type CapabilityViewer, type ResolvedCapabilityModel } from "./model-registry";
import { canUseAi } from "./visibility";
import { detectAudioFormat, STT_MAX_BYTES, transcribeAudio } from "./speech";
import { createEmbeddings, EMBEDDING_MAX_BATCH, EMBEDDING_MAX_INPUT_CHARS } from "./embeddings";
import { RERANK_MAX_DOC_CHARS, RERANK_MAX_DOCUMENTS, rerankDocuments } from "./rerank";
import { hitRateLimit } from "./rate-limit";

export class CapabilityApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "CapabilityApiError";
  }
}

export const SETTINGS_AI_URL = "/settings/ai?tab=providers";

/** 允许上传的录音格式（按文件头识别后的扩展名） */
export const STT_ALLOWED_EXTS = ["wav", "webm", "mp4", "m4a", "ogg", "mp3"] as const;

const RATE: Record<AiExtraCapability, number> = { STT: 30, EMBEDDING: 60, RERANK: 60 };

export function requireCapabilityUser(viewer: CapabilityViewer, capability: AiExtraCapability, now = Date.now()) {
  if (!canUseAi(viewer)) throw new CapabilityApiError("没有使用 AI 的权限（需要 ai:use）", 403, "forbidden");
  if (hitRateLimit(`ai-cap:${capability}:${viewer.id}`, RATE[capability], 60_000, now)) {
    throw new CapabilityApiError(`${AI_CAPABILITY_LABELS[capability]}请求过于频繁，请稍后再试`, 429, "rate_limited");
  }
}

async function pickModel(client: DbClient, viewer: CapabilityViewer, capability: AiExtraCapability, model: string | null | undefined): Promise<ResolvedCapabilityModel> {
  let r: ResolvedCapabilityModel | null;
  try {
    r = await resolveCapabilityModel(client, viewer, capability, { modelId: model?.trim() || null });
  } catch {
    throw new CapabilityApiError("模型不存在或无权使用", 404, "model_not_found");
  }
  if (!r) {
    throw new CapabilityApiError(
      `还没有可用的${AI_CAPABILITY_LABELS[capability]}模型：请在「设置 → AI 助手 → 模型服务」中添加${AI_CAPABILITY_LABELS[capability]}模型（或联系管理员设置系统默认）`,
      409,
      "no_model",
    );
  }
  return r;
}

function upstream(e: unknown, capability: AiExtraCapability): CapabilityApiError {
  if (e instanceof CapabilityApiError) return e;
  if ((e as { name?: string })?.name === "AbortError") return new CapabilityApiError("请求已取消", 499, "aborted");
  const msg = e instanceof Error ? e.message : String(e);
  return new CapabilityApiError(e instanceof AiServiceError || e instanceof Error ? msg || `${AI_CAPABILITY_LABELS[capability]}服务出错` : `${AI_CAPABILITY_LABELS[capability]}服务出错`, 502, "upstream_error");
}

// ── 语音识别 ──

export const transcriptionFieldsSchema = z.object({
  language: z
    .string()
    .trim()
    .max(16)
    .regex(/^[a-zA-Z]{2,3}(?:[-_][a-zA-Z0-9]{2,8})?$/, "language 参数格式不正确，例如 zh、en")
    .optional(),
  model: z.string().trim().max(200).optional(),
});

export type TranscriptionResult = { text: string; model: string; providerName: string; durationMs: number };

export async function transcribeForUser(
  client: DbClient,
  viewer: CapabilityViewer,
  input: { bytes: Uint8Array<ArrayBuffer>; mimeType: string | null; filename: string | null; language?: string; model?: string; signal?: AbortSignal },
): Promise<TranscriptionResult> {
  requireCapabilityUser(viewer, "STT");
  if (!input.bytes.byteLength) throw new CapabilityApiError("录音内容为空，请重新录制", 400, "empty_audio");
  if (input.bytes.byteLength > STT_MAX_BYTES) throw new CapabilityApiError("音频文件不能超过 25 MB", 413, "too_large");
  const fmt = detectAudioFormat(input.bytes, input.mimeType, input.filename);
  if (!fmt || !(STT_ALLOWED_EXTS as readonly string[]).includes(fmt.ext)) {
    throw new CapabilityApiError("不支持的音频格式，请上传 wav / webm / mp4 / m4a / ogg / mp3 文件", 415, "unsupported_format");
  }
  const m = await pickModel(client, viewer, "STT", input.model);
  const started = Date.now();
  try {
    const { text } = await transcribeAudio(m.endpoint, {
      model: m.model,
      audio: input.bytes,
      filename: `voice.${fmt.ext}`,
      mimeType: fmt.mime,
      language: input.language,
      signal: input.signal,
    });
    return { text, model: m.model, providerName: m.providerName, durationMs: Date.now() - started };
  } catch (e) {
    throw upstream(e, "STT");
  }
}

// ── 嵌入 ──

const EMBEDDING_MAX_TOTAL_CHARS = 64_000;

export const embeddingsRequestSchema = z.object({
  // 单条字符串先规整为数组，校验失败时才能给出具体原因（union 的报错只有笼统的 Invalid input）
  input: z.preprocess(
    (v) => (typeof v === "string" ? [v] : v),
    z
      .array(z.string("input 必须是字符串或字符串数组").min(1, "input 不能为空").max(EMBEDDING_MAX_INPUT_CHARS, `每条文本最多 ${EMBEDDING_MAX_INPUT_CHARS} 字`), "input 必须是字符串或字符串数组")
      .min(1, "input 不能为空")
      .max(EMBEDDING_MAX_BATCH, `一次最多 ${EMBEDDING_MAX_BATCH} 条文本`),
  ),
  model: z.string().trim().max(200).optional(),
});

export type EmbeddingsResult = { model: string; providerName: string; dimensions: number; data: { index: number; embedding: number[] }[]; durationMs: number };

export async function embedForUser(client: DbClient, viewer: CapabilityViewer, raw: unknown, signal?: AbortSignal): Promise<EmbeddingsResult> {
  requireCapabilityUser(viewer, "EMBEDDING");
  const v = parseBody(embeddingsRequestSchema, raw);
  const input = v.input;
  if (input.reduce((n, s) => n + s.length, 0) > EMBEDDING_MAX_TOTAL_CHARS) throw new CapabilityApiError(`文本总长度不能超过 ${EMBEDDING_MAX_TOTAL_CHARS} 字`, 413, "too_large");
  const m = await pickModel(client, viewer, "EMBEDDING", v.model);
  const started = Date.now();
  try {
    const r = await createEmbeddings(m.endpoint, { model: m.model, input, signal });
    return { model: m.model, providerName: m.providerName, dimensions: r.dimensions, data: r.vectors.map((embedding, index) => ({ index, embedding })), durationMs: Date.now() - started };
  } catch (e) {
    throw upstream(e, "EMBEDDING");
  }
}

// ── 重排序 ──

export const rerankRequestSchema = z.object({
  query: z.string().trim().min(1, "query 不能为空").max(2000, "query 最多 2000 字"),
  documents: z
    .array(z.string().max(RERANK_MAX_DOC_CHARS, `每条文档最多 ${RERANK_MAX_DOC_CHARS} 字`))
    .min(1, "documents 不能为空")
    .max(RERANK_MAX_DOCUMENTS, `一次最多 ${RERANK_MAX_DOCUMENTS} 条文档`),
  topN: z.number().int().min(1).max(RERANK_MAX_DOCUMENTS).optional(),
  model: z.string().trim().max(200).optional(),
});

export type RerankResult = { model: string; providerName: string; results: { index: number; score: number }[]; durationMs: number };

export async function rerankForUser(client: DbClient, viewer: CapabilityViewer, raw: unknown, signal?: AbortSignal): Promise<RerankResult> {
  requireCapabilityUser(viewer, "RERANK");
  const v = parseBody(rerankRequestSchema, raw);
  const m = await pickModel(client, viewer, "RERANK", v.model);
  const started = Date.now();
  try {
    const results = await rerankDocuments(m.endpoint, { model: m.model, query: v.query, documents: v.documents, topN: v.topN, signal });
    return { model: m.model, providerName: m.providerName, results, durationMs: Date.now() - started };
  } catch (e) {
    throw upstream(e, "RERANK");
  }
}

function parseBody<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  const r = schema.safeParse(raw);
  if (!r.success) {
    const msg = r.error.issues[0]?.message;
    throw new CapabilityApiError(msg && !/^Invalid|^Expected|^Too/.test(msg) ? msg : "请求参数错误", 400, "bad_request");
  }
  return r.data;
}
