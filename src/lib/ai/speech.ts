/**
 * 语音识别（STT / ASR）：OpenAI 兼容 `POST …/audio/transcriptions`（multipart：file、model、可选 language / prompt），
 * 兼容返回 `{ text }` 或纯文本。适用于 OpenAI Whisper、硅基流动 SenseVoice / TeleSpeech、Groq、通义、LocalAI、
 * vLLM、Faster-Whisper / Speaches 等。
 */
import { AiServiceError, type AiEndpointConfig } from "./client";
import { capabilityEndpoint, capabilityFetch } from "./capability-http";

export const STT_MAX_BYTES = 25 * 1024 * 1024;
export const STT_TIMEOUT_MS = 90_000;

export type AudioFormat = { ext: string; mime: string };

/** 允许上传的音频类型（扩展名 → MIME）；浏览器录音通常是 webm / ogg / mp4，前端优先转成 wav */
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
  "audio/mp4": "m4a",
  "audio/x-m4a": "m4a",
  "audio/m4a": "m4a",
  "video/mp4": "mp4",
  "audio/aac": "aac",
  "audio/x-aac": "aac",
  "audio/flac": "flac",
  "audio/x-flac": "flac",
};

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

/** 兼容 `{ text }`、`{ result }`、`{ data: { text } }`、`{ results: [{ text }] }`、`{ output: { text } }` 与纯文本 */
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
  const pick = (o: unknown): string | null => {
    if (typeof o === "string") return o;
    if (!o || typeof o !== "object") return null;
    const r = o as Record<string, unknown>;
    for (const k of ["text", "result", "transcript", "transcription"]) if (typeof r[k] === "string") return r[k] as string;
    if (Array.isArray(r.results)) {
      const parts = r.results.map(pick).filter((x): x is string => x !== null);
      if (parts.length) return parts.join("");
    }
    if (Array.isArray(r.segments)) {
      const parts = r.segments.map(pick).filter((x): x is string => x !== null);
      if (parts.length) return parts.join("");
    }
    return pick(r.data) ?? pick(r.output);
  };
  const text = pick(v);
  if (text === null) {
    const err = (v as { error?: { message?: unknown } | string } | null)?.error;
    const msg = typeof err === "string" ? err : typeof err?.message === "string" ? err.message : null;
    throw new AiServiceError(msg ? `语音识别失败：${msg}` : "语音识别服务没有返回识别文本，请确认所选模型是语音识别模型");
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
};

export async function transcribeAudio(cfg: AiEndpointConfig, req: TranscribeRequest): Promise<{ text: string }> {
  const form = new FormData();
  form.append("file", new Blob([req.audio], { type: req.mimeType }), req.filename);
  form.append("model", req.model);
  if (req.language?.trim()) form.append("language", req.language.trim());
  if (req.prompt?.trim()) form.append("prompt", req.prompt.trim());
  const res = await capabilityFetch(cfg, capabilityEndpoint(cfg.baseUrl, "audio/transcriptions"), {
    body: form,
    timeoutMs: req.timeoutMs ?? STT_TIMEOUT_MS,
    signal: req.signal,
    what: "语音识别",
  });
  const body = await res.text().catch(() => "");
  return { text: parseTranscriptionResponse(res.headers.get("content-type"), body) };
}
