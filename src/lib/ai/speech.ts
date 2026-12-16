/**
 * 语音识别（STT / ASR）：
 * 1. 传统 OpenAI Whisper 风格 `POST …/audio/transcriptions`（multipart：file、model、可选 language / prompt），
 *    适用于 OpenAI Whisper、硅基流动 SenseVoice / TeleSpeech、Groq、LocalAI、vLLM、Faster-Whisper / Speaches 等；
 * 2. Chat Completions `input_audio` 风格 `POST …/chat/completions`（JSON），
 *    适用于小米 MiMo（mimo-v2.5-asr）、通义 Qwen-ASR（qwen*-asr*）以及仅开放 `/chat/completions` 的聚合网关
 *    （`/audio/transcriptions` 返回 404/405 时自动回退）。
 */
import type { ResolveHost } from "@/lib/im/webhook-crypto";
import { AiServiceError, type AiEndpointConfig } from "./client";
import { capabilityEndpoint, capabilityFetch, capabilityHttpError } from "./capability-http";
import { urlHostnameBounded } from "@/lib/url/bounded";

export const STT_MAX_BYTES = 25 * 1024 * 1024;
export const STT_TIMEOUT_MS = 90_000;

export type AudioFormat = { ext: string; mime: string };
export type ChatAudioInputStyle = "data-url" | "openai-format";

/** 允许上传的音频类型（扩展名 → 规范 MIME）；浏览器录音通常是 webm / ogg / mp4，前端优先转成 wav */
export const STT_AUDIO_TYPES: Record<string, string> = {
  wav: "audio/wav",
  webm: "audio/webm",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  opus: "audio/ogg",
  mp3: "audio/mpeg",
  mpga: "audio/mpeg",
  mpeg: "audio/mpeg",
  mp4: "audio/mp4",
  m4a: "audio/mp4",
  aac: "audio/aac",
  flac: "audio/flac",
};

const MIME_EXT: Record<string, string> = {
  "audio/wav": "wav",
  "audio/x-wav": "wav",
  "audio/wave": "wav",
  "audio/vnd.wave": "wav",
  "audio/webm": "webm",
  "video/webm": "webm",
  "audio/ogg": "ogg",
  "audio/opus": "ogg",
  "audio/mpeg": "mp3",
  "audio/mp3": "mp3",
  "audio/mpga": "mp3",
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "video/mp4": "mp4",
  "audio/aac": "aac",
  "audio/x-aac": "aac",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

/** 归一化音频 MIME（如 audio/wave、audio/x-wav → audio/wav；audio/mp3 → audio/mpeg），确保 Data URL 符合小米等网关校验 */
export function normalizeAudioMime(mimeType: string | null | undefined, filename?: string | null): string {
  const raw = (mimeType ?? "").split(";")[0].trim().toLowerCase();
  if (raw) {
    const ext = MIME_EXT[raw];
    if (ext && STT_AUDIO_TYPES[ext]) return STT_AUDIO_TYPES[ext];
  }
  const extFromName = (filename ?? "").toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1];
  if (extFromName && STT_AUDIO_TYPES[extFromName]) return STT_AUDIO_TYPES[extFromName];
  return raw || "audio/wav";
}

/** 按文件头识别音频格式（不信任前端声明的类型） */
export function sniffAudioFormat(b: Uint8Array): AudioFormat | null {
  const at = (off: number, s: string) => s.split("").every((c, i) => b[off + i] === c.charCodeAt(0));
  if (b.length < 12) return null;
  if (at(0, "RIFF") && at(8, "WAVE")) return { ext: "wav", mime: "audio/wav" };
  if (b[0] === 0x1a && b[1] === 0x45 && b[2] === 0xdf && b[3] === 0xa3) return { ext: "webm", mime: "audio/webm" };
  if (at(0, "OggS")) return { ext: "ogg", mime: "audio/ogg" };
  if (at(0, "fLaC")) return { ext: "flac", mime: "audio/flac" };
  if (at(4, "ftyp")) return { ext: "m4a", mime: "audio/mp4" };
  if (at(0, "ID3")) return { ext: "mp3", mime: "audio/mpeg" };
  if (b[0] === 0xff && (b[1] & 0xf6) === 0xf0) return { ext: "aac", mime: "audio/aac" };
  if (b[0] === 0xff && (b[1] & 0xe0) === 0xe0) return { ext: "mp3", mime: "audio/mpeg" };
  return null;
}

/** 文件头识别优先；识别不了时只接受白名单内的声明类型 / 扩展名 */
export function detectAudioFormat(bytes: Uint8Array, declaredMime: string | null | undefined, filename: string | null | undefined): AudioFormat | null {
  const sniffed = sniffAudioFormat(bytes);
  if (sniffed) return sniffed;
  const mime = (declaredMime ?? "").split(";")[0].trim().toLowerCase();
  const byMime = MIME_EXT[mime];
  if (byMime) return { ext: byMime, mime: STT_AUDIO_TYPES[byMime] ?? mime };
  const ext = (filename ?? "").toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1];
  if (ext && STT_AUDIO_TYPES[ext]) return { ext, mime: STT_AUDIO_TYPES[ext] };
  return null;
}

function resolveAudioMimeAndFormat(bytes: Uint8Array, mimeType: string | null | undefined, filename: string | null | undefined): { mime: string; format: string } {
  const sniffed = sniffAudioFormat(bytes);
  if (sniffed) return { mime: sniffed.mime, format: sniffed.ext };
  const mime = normalizeAudioMime(mimeType, filename);
  const extFromName = (filename ?? "").toLowerCase().match(/\.([a-z0-9]{2,5})$/)?.[1];
  const format = MIME_EXT[mime] ?? (extFromName && STT_AUDIO_TYPES[extFromName] ? extFromName : "wav");
  return { mime, format };
}

// ── Chat Completions `input_audio` 路由与请求构造 ──

/** 是否为小米 MiMo 官方域名（api.xiaomimimo.com / token-plan-*.xiaomimimo.com 等） */
export function isXiaomiMimoBaseUrl(baseUrl: string): boolean {
  const host = urlHostnameBounded(baseUrl.trim())?.replace(/\.+$/, "").toLowerCase();
  return host === "xiaomimimo.com" || (host?.endsWith(".xiaomimimo.com") ?? false);
}

/** 明确仅通过 /chat/completions + input_audio 提供语音识别的模型（mimo-*-asr* / qwen*-asr*） */
const CHAT_COMPLETIONS_ASR_MODEL_RE = /(?:^|\/)(?:mimo[-_][a-z0-9._-]*asr|qwen[a-z0-9._-]*[-_]asr)(?:[^a-z]|$)/i;

/** 在 /chat/completions 语音识别时偏好 Data URL + asr_options 的模型（mimo-* / qwen*-asr*） */
const DATA_URL_AUDIO_MODEL_RE = /(?:^|\/)(?:mimo[-_][a-z0-9._-]*|qwen[a-z0-9._-]*[-_]asr(?:[^a-z]|$))/i;

export function isChatCompletionsAsrModel(model: string): boolean {
  return CHAT_COMPLETIONS_ASR_MODEL_RE.test(model.trim());
}

/** 是否应跳过 /audio/transcriptions，直接请求 /chat/completions */
export function shouldUseChatCompletionsSttDirect(baseUrl: string, model: string): boolean {
  return isXiaomiMimoBaseUrl(baseUrl) || isChatCompletionsAsrModel(model);
}

/** 在 /chat/completions 语音识别时是否优先使用 Data URL 形式（小米 MiMo / Qwen-ASR） */
export function prefersDataUrlAudioInput(baseUrl: string, model: string): boolean {
  return isXiaomiMimoBaseUrl(baseUrl) || DATA_URL_AUDIO_MODEL_RE.test(model.trim());
}

const INPUT_AUDIO_SCHEMA_ERROR_RE =
  /input_audio|data[\s_-]*url|mime[\s_-]*type|audio.*format|format.*(?:required|missing|invalid|unsupported|expected)|invalid.*(?:base64|audio|content)|unrecognized.*(?:field|key).*format|additional\s+properties/i;

function isInputAudioSchemaError(status: number, body: string): boolean {
  return (status === 400 || status === 422) && INPUT_AUDIO_SCHEMA_ERROR_RE.test(body);
}

export function buildChatAudioPayload(req: TranscribeRequest, style: ChatAudioInputStyle): Record<string, unknown> {
  const { mime, format } = resolveAudioMimeAndFormat(req.audio, req.mimeType, req.filename);
  const base64 = Buffer.from(req.audio.buffer, req.audio.byteOffset, req.audio.byteLength).toString("base64");
  const language = req.language?.trim() || "";
  const prompt = req.prompt?.trim() || "";

  if (style === "data-url") {
    const messages: Record<string, unknown>[] = [];
    if (prompt) messages.push({ role: "system", content: prompt });
    messages.push({
      role: "user",
      content: [
        {
          type: "input_audio",
          input_audio: {
            data: `data:${mime};base64,${base64}`,
          },
        },
      ],
    });
    return {
      model: req.model,
      messages,
      asr_options: {
        language: language || "auto",
      },
    };
  }

  const instructionParts = [
    "请准确转写这段音频中的语音内容，仅输出转写文本本身，不要添加任何解释、前缀或额外内容；如果音频中没有清晰人声，请返回空字符串。",
  ];
  if (language && language.toLowerCase() !== "auto") instructionParts.push(`音频语言：${language}`);
  if (prompt) instructionParts.push(`参考上下文：${prompt}`);

  return {
    model: req.model,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: instructionParts.join("\n") },
          {
            type: "input_audio",
            input_audio: {
              data: base64,
              format,
            },
          },
        ],
      },
    ],
  };
}

// ── 响应解析 ──

function extractErrorField(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const err = (v as { error?: { message?: unknown; msg?: unknown } | string }).error;
  if (typeof err === "string" && err.trim()) return err.trim();
  if (err && typeof err === "object") {
    if (typeof err.message === "string" && err.message.trim()) return err.message.trim();
    if (typeof err.msg === "string" && err.msg.trim()) return err.msg.trim();
  }
  return null;
}

function extractContentParts(content: unknown): string | null {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    const chunks: string[] = [];
    for (const part of content) {
      if (typeof part === "string") {
        chunks.push(part);
      } else if (part && typeof part === "object") {
        const p = part as Record<string, unknown>;
        if (typeof p.text === "string") chunks.push(p.text);
        else if (typeof p.content === "string") chunks.push(p.content);
        else if (typeof p.transcript === "string") chunks.push(p.transcript);
      }
    }
    return chunks.join("");
  }
  return null;
}

/**
 * 从 `/chat/completions` JSON 中提取 `choices[0].message.content`（兼容字符串与数组 content parts）。
 * 当 `choices[0].message` 合法存在但内容为空串 / null（如静音或纯音测试音频）时，返回 `""` 而非报错。
 */
function extractChatChoiceText(v: unknown): string | null {
  if (!v || typeof v !== "object") return null;
  const choices = (v as { choices?: unknown }).choices;
  if (!Array.isArray(choices) || choices.length === 0) return null;
  const first = choices[0];
  if (!first || typeof first !== "object") return null;
  const c = first as Record<string, unknown>;
  if (c.message && typeof c.message === "object") {
    const msg = c.message as Record<string, unknown>;
    const fromContent = extractContentParts(msg.content);
    if (fromContent !== null) return fromContent;
    const audio = msg.audio as Record<string, unknown> | undefined;
    if (audio && typeof audio.transcript === "string") return audio.transcript;
    if (typeof msg.text === "string") return msg.text;
    if (msg.content === null || msg.content === undefined) return "";
  }
  if (typeof c.text === "string") return c.text;
  return null;
}

function pickTranscriptionText(o: unknown): string | null {
  if (typeof o === "string") return o;
  if (!o || typeof o !== "object") return null;
  const r = o as Record<string, unknown>;
  for (const k of ["text", "result", "transcript", "transcription"]) if (typeof r[k] === "string") return r[k] as string;
  if (Array.isArray(r.results)) {
    const parts = r.results.map(pickTranscriptionText).filter((x): x is string => x !== null);
    if (parts.length) return parts.join("");
  }
  if (Array.isArray(r.segments)) {
    const parts = r.segments.map(pickTranscriptionText).filter((x): x is string => x !== null);
    if (parts.length) return parts.join("");
  }
  return pickTranscriptionText(r.data) ?? pickTranscriptionText(r.output);
}

/** 解析 `/chat/completions` 语音识别响应：要求合法 JSON 且含 `choices[0].message`（或 `text` 等识别字段）；空字符串合法通过 */
export function parseChatTranscriptionResponse(contentType: string | null, body: string): string {
  const raw = body.trim();
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    const ct = (contentType ?? "").toLowerCase();
    const hint = ct.includes("html") || /^<!doctype|^<html/i.test(raw) ? "返回了网页而非 JSON，请确认服务地址是否正确" : "返回了无法解析的非 JSON 响应";
    throw new AiServiceError(`语音识别失败：${hint}`);
  }
  const errMsg = extractErrorField(v);
  if (errMsg) throw new AiServiceError(`语音识别失败：${errMsg}`);
  const text = extractChatChoiceText(v) ?? pickTranscriptionText(v);
  if (text === null) {
    throw new AiServiceError("语音识别服务没有返回识别文本，请确认所选模型是语音识别模型");
  }
  return text.trim();
}

/** 兼容 `{ text }`、`{ result }`、`{ data: { text } }`、`{ results: [{ text }] }`、`{ output: { text } }`、`choices[0].message` 与纯文本 */
export function parseTranscriptionResponse(contentType: string | null, body: string): string {
  const raw = body.trim();
  const looksJson = (contentType ?? "").includes("json") || /^[{[]/.test(raw);
  if (!looksJson) return raw;
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return raw;
  }
  const errMsg = extractErrorField(v);
  if (errMsg) throw new AiServiceError(`语音识别失败：${errMsg}`);
  const text = extractChatChoiceText(v) ?? pickTranscriptionText(v);
  if (text === null) {
    throw new AiServiceError("语音识别服务没有返回识别文本，请确认所选模型是语音识别模型");
  }
  return text.trim();
}

export type TranscribeRequest = {
  model: string;
  audio: Uint8Array<ArrayBuffer>;
  filename: string;
  mimeType: string;
  language?: string | null;
  prompt?: string | null;
  signal?: AbortSignal;
  timeoutMs?: number;
  /** 可选测试注入：离线验证域名校验与 HTTP 请求 */
  resolve?: ResolveHost;
  fetchImpl?: typeof fetch;
};

async function transcribeViaChatCompletions(
  cfg: AiEndpointConfig,
  req: TranscribeRequest,
  priorFailure?: { status: number; body: string },
): Promise<{ text: string }> {
  const url = capabilityEndpoint(cfg.baseUrl, "chat/completions");
  const timeoutMs = req.timeoutMs ?? STT_TIMEOUT_MS;
  const primaryStyle: ChatAudioInputStyle = prefersDataUrlAudioInput(cfg.baseUrl, req.model) ? "data-url" : "openai-format";
  const alternateStyle: ChatAudioInputStyle = primaryStyle === "data-url" ? "openai-format" : "data-url";

  const sendStyle = (style: ChatAudioInputStyle) =>
    capabilityFetch(cfg, url, {
      body: JSON.stringify(buildChatAudioPayload(req, style)),
      json: true,
      raw: true,
      timeoutMs,
      signal: req.signal,
      what: "语音识别",
      resolve: req.resolve,
      fetchImpl: req.fetchImpl,
    });

  const res = await sendStyle(primaryStyle);
  const body = await res.text().catch(() => "");
  if (res.ok) {
    return { text: parseChatTranscriptionResponse(res.headers.get("content-type"), body) };
  }

  // 小米 MiMo 官方域名严格要求 Data URL，不做格式切换重试；通用网关若因 input_audio schema 差异返回 400/422，切换另一种格式轻量重试一次
  if (!isXiaomiMimoBaseUrl(cfg.baseUrl) && isInputAudioSchemaError(res.status, body)) {
    const retryRes = await sendStyle(alternateStyle);
    const retryBody = await retryRes.text().catch(() => "");
    if (retryRes.ok) {
      return { text: parseChatTranscriptionResponse(retryRes.headers.get("content-type"), retryBody) };
    }
    throw capabilityHttpError(cfg, "语音识别", retryRes.status, retryBody || body);
  }

  // 仅当 /audio/transcriptions 与 /chat/completions 均为 404（或直连 /chat/completions 返回 404）时才提示接口不存在
  if (res.status === 404 && priorFailure && priorFailure.status !== 404) {
    throw capabilityHttpError(cfg, "语音识别", priorFailure.status, priorFailure.body);
  }

  throw capabilityHttpError(cfg, "语音识别", res.status, body);
}

export async function transcribeAudio(cfg: AiEndpointConfig, req: TranscribeRequest): Promise<{ text: string }> {
  if (shouldUseChatCompletionsSttDirect(cfg.baseUrl, req.model)) {
    return transcribeViaChatCompletions(cfg, req);
  }

  const { mime } = resolveAudioMimeAndFormat(req.audio, req.mimeType, req.filename);
  const form = new FormData();
  form.append("file", new Blob([req.audio], { type: mime }), req.filename);
  form.append("model", req.model);
  if (req.language?.trim()) form.append("language", req.language.trim());
  if (req.prompt?.trim()) form.append("prompt", req.prompt.trim());

  const res = await capabilityFetch(cfg, capabilityEndpoint(cfg.baseUrl, "audio/transcriptions"), {
    body: form,
    raw: true,
    timeoutMs: req.timeoutMs ?? STT_TIMEOUT_MS,
    signal: req.signal,
    what: "语音识别",
    resolve: req.resolve,
    fetchImpl: req.fetchImpl,
  });
  const body = await res.text().catch(() => "");
  if (res.ok) {
    return { text: parseTranscriptionResponse(res.headers.get("content-type"), body) };
  }

  if (res.status === 404 || res.status === 405) {
    return transcribeViaChatCompletions(cfg, req, { status: res.status, body });
  }

  throw capabilityHttpError(cfg, "语音识别", res.status, body);
}
