/**
 * 文本嵌入：OpenAI 兼容 `POST …/embeddings`（`{ model, input, encoding_format: "float" }`），
 * 兼容单条 / 批量的 `data[].embedding`（含 base64 编码）、`{ embeddings: [...] }` 与 TEI 的二维数组返回。
 */
import { AiServiceError, type AiEndpointConfig } from "./client";
import { capabilityEndpoint, capabilityFetch } from "./capability-http";

export const EMBEDDING_TIMEOUT_MS = 30_000;
export const EMBEDDING_MAX_BATCH = 32;
export const EMBEDDING_MAX_INPUT_CHARS = 8000;

function toNumbers(v: unknown): number[] | null {
  if (Array.isArray(v) && v.length && v.every((x) => typeof x === "number" && Number.isFinite(x))) return v as number[];
  if (typeof v === "string" && v) {
    try {
      const bin = Buffer.from(v, "base64");
      if (bin.byteLength % 4 !== 0 || !bin.byteLength) return null;
      return Array.from(new Float32Array(bin.buffer.slice(bin.byteOffset, bin.byteOffset + bin.byteLength)));
    } catch {
      return null;
    }
  }
  return null;
}

export function parseEmbeddingResponse(json: unknown, expected: number): number[][] {
  let rows: { index: number; vec: number[] | null }[] = [];
  const obj = json as { data?: unknown; embeddings?: unknown; error?: { message?: unknown } | string } | null;
  if (Array.isArray(obj)) {
    rows = obj.map((v, i) => ({ index: i, vec: toNumbers(v) }));
  } else if (obj && Array.isArray(obj.data)) {
    rows = (obj.data as { index?: unknown; embedding?: unknown }[]).map((d, i) => ({
      index: typeof d?.index === "number" ? d.index : i,
      vec: toNumbers(d?.embedding),
    }));
  } else if (obj && Array.isArray(obj.embeddings)) {
    rows = (obj.embeddings as unknown[]).map((v, i) => ({ index: i, vec: toNumbers((v as { embedding?: unknown })?.embedding ?? v) }));
  } else {
    const err = obj?.error;
    const msg = typeof err === "string" ? err : typeof err?.message === "string" ? err.message : null;
    throw new AiServiceError(msg ? `嵌入请求失败：${msg}` : "嵌入服务返回格式无法识别（缺少 data[].embedding），请确认所选模型是嵌入模型");
  }
  rows.sort((a, b) => a.index - b.index);
  const vectors = rows.map((r) => r.vec);
  if (vectors.length !== expected || vectors.some((v) => !v)) throw new AiServiceError(`嵌入服务返回了 ${vectors.length} 条有效向量，期望 ${expected} 条`);
  const dim = vectors[0]!.length;
  if (vectors.some((v) => v!.length !== dim)) throw new AiServiceError("嵌入服务返回的向量维度不一致");
  return vectors as number[][];
}

export type EmbeddingRequest = { model: string; input: string[]; signal?: AbortSignal; timeoutMs?: number };
export type EmbeddingResult = { vectors: number[][]; dimensions: number };

export async function createEmbeddings(cfg: AiEndpointConfig, req: EmbeddingRequest): Promise<EmbeddingResult> {
  if (!req.input.length) return { vectors: [], dimensions: 0 };
  const vectors: number[][] = [];
  for (let i = 0; i < req.input.length; i += EMBEDDING_MAX_BATCH) {
    const batch = req.input.slice(i, i + EMBEDDING_MAX_BATCH).map((s) => s.slice(0, EMBEDDING_MAX_INPUT_CHARS) || " ");
    const res = await capabilityFetch(cfg, capabilityEndpoint(cfg.baseUrl, "embeddings"), {
      body: JSON.stringify({ model: req.model, input: batch, encoding_format: "float" }),
      json: true,
      timeoutMs: req.timeoutMs ?? EMBEDDING_TIMEOUT_MS,
      signal: req.signal,
      what: "嵌入",
    });
    const json = await res.json().catch(() => null);
    vectors.push(...parseEmbeddingResponse(json, batch.length));
  }
  const dimensions = vectors[0]?.length ?? 0;
  if (vectors.some((v) => v.length !== dimensions)) throw new AiServiceError("嵌入服务返回的向量维度不一致");
  return { vectors, dimensions };
}

export function cosineSimilarity(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / Math.sqrt(na * nb) : 0;
}

/** 向量以 Float32 小端字节保存（SQLite BLOB），1024 维约 4 KB */
export function vectorToBytes(v: ArrayLike<number>): Uint8Array<ArrayBuffer> {
  const f = Float32Array.from(v as ArrayLike<number>);
  const out = new Uint8Array(new ArrayBuffer(f.byteLength));
  const view = new DataView(out.buffer);
  for (let i = 0; i < f.length; i++) view.setFloat32(i * 4, f[i], true);
  return out;
}

export function bytesToVector(b: Uint8Array): Float32Array {
  const view = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out = new Float32Array(Math.floor(b.byteLength / 4));
  for (let i = 0; i < out.length; i++) out[i] = view.getFloat32(i * 4, true);
  return out;
}
