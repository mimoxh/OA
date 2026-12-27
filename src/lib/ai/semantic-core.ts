/**
 * 混合语义检索的通用核心：分块、内容指纹、惰性补建向量索引、余弦相似度打分与可选的 Rerank 精排。
 * 云文档（AiDocEmbedding）与多维表格交付物（BaseDeliverableEmbedding）各自提供候选条目与向量存取，打分流程共用这里的实现。
 * 零越权由调用方保证：传进来的候选条目必须已经按当前用户的可见范围过滤，这里只读取这些条目的向量、
 * 只把这些条目的片段发给嵌入 / 重排序模型。不依赖 next/*。
 */
import "server-only";
import { createHash } from "node:crypto";
import type { DbClient } from "@/lib/db";
import { bytesToVector, cosineSimilarity, createEmbeddings, vectorToBytes } from "./embeddings";
import { rerankDocuments } from "./rerank";
import { resolveCapabilityModel, type CapabilityViewer } from "./model-registry";

/** 参与语义打分的候选条目上限（按最近更新排序） */
export const SEMANTIC_CANDIDATE_LIMIT = 200;
/** 单次检索最多为多少个分块补建索引；其余条目在之后的检索中陆续补齐 */
const MAX_INDEX_CHUNKS_PER_QUERY = 96;
export const SEMANTIC_CHUNK_CHARS = 400;
const CHUNK_OVERLAP = 60;
export const SEMANTIC_MAX_CHUNKS = 6;
export const SEMANTIC_MIN_SCORE = 0.3;
const RERANK_POOL = 24;
const RERANK_MIN_SCORE = 0.02;
const DEFAULT_BUDGET_MS = 8_000;
/** 补建索引不受单次检索的时间预算限制：超出预算时本次先用已有向量，索引在后台写完供下次使用 */
const INDEX_TIMEOUT_MS = 60_000;

export type EmbeddingModel = NonNullable<Awaited<ReturnType<typeof resolveCapabilityModel>>>;

export type EmbeddingChunk<V extends Uint8Array = Uint8Array> = { itemId: string; chunkIndex: number; contentHash: string; dimensions: number; content: string; vector: V };

/** 一种语料的向量存取（云文档、交付物各一个实现） */
export interface EmbeddingStore {
  /** 语料名称：用于日志，也用来区分不同语料里正在补建索引的条目 */
  readonly label: string;
  load(client: DbClient, modelKey: string, itemIds: string[]): Promise<EmbeddingChunk[]>;
  /** 用新的分块整体替换这些条目在该模型下的索引 */
  replace(client: DbClient, modelKey: string, itemIds: string[], chunks: EmbeddingChunk<Uint8Array<ArrayBuffer>>[]): Promise<void>;
}

/** 正在补建索引的条目（语料:modelKey:id），避免并发检索重复请求嵌入模型 */
const indexing = new Set<string>();

export function contentHash(title: string, text: string): string {
  return createHash("sha256").update(`${title}\n${text}`).digest("hex").slice(0, 32);
}

/** 标题 + 正文切成有重叠的片段，每段都带上标题，便于嵌入模型理解上下文 */
export function chunkText(title: string, text: string): string[] {
  const t = title.trim();
  const body = text.replace(/\s+/g, " ").trim();
  if (!body) return t ? [t] : [];
  const chunks: string[] = [];
  for (let start = 0; start < body.length && chunks.length < SEMANTIC_MAX_CHUNKS; start += SEMANTIC_CHUNK_CHARS - CHUNK_OVERLAP) {
    chunks.push((t ? `${t}\n` : "") + body.slice(start, start + SEMANTIC_CHUNK_CHARS));
    if (start + SEMANTIC_CHUNK_CHARS >= body.length) break;
  }
  return chunks;
}

/** 检索结果的摘要：以查询词为中心截一段，没有命中就从头截 */
export function snippet(text: string, q: string, len = 160) {
  const t = text.replace(/\s+/g, " ").trim();
  const i = q ? t.toLowerCase().indexOf(q.toLowerCase()) : -1;
  const start = i > 40 ? i - 40 : 0;
  return (start > 0 ? "…" : "") + t.slice(start, start + len) + (t.length > start + len ? "…" : "");
}

/**
 * 解析当前用户可用的嵌入模型并在时间预算内执行语义检索。
 * 没有可用模型、模型超时或报错时返回 fallback(原因)；调用方自己的 signal 中止时原样抛出。
 */
export async function runWithEmbeddingModel<R>(
  client: DbClient,
  viewer: CapabilityViewer,
  opts: { signal?: AbortSignal; budgetMs?: number },
  run: (emb: EmbeddingModel, signal: AbortSignal, deadline: number) => Promise<R>,
  fallback: (reason: string) => R,
): Promise<R> {
  let emb: Awaited<ReturnType<typeof resolveCapabilityModel>>;
  try {
    emb = await resolveCapabilityModel(client, viewer, "EMBEDDING");
  } catch {
    emb = null;
  }
  if (!emb) return fallback("未配置嵌入模型");
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const budget = AbortSignal.timeout(budgetMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, budget]) : budget;
  try {
    return await run(emb, signal, deadline);
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    const reason = e instanceof Error ? e.message : String(e);
    console.warn("[ai] 语义检索失败，已回退关键词搜索：", reason.slice(0, 200));
    return fallback(reason);
  }
}

/** 为内容变化或尚未索引的条目写入向量；失败只记录日志（下次检索再补），不影响本次结果 */
async function indexItems(
  client: DbClient,
  store: EmbeddingStore,
  emb: EmbeddingModel,
  modelKey: string,
  dims: number,
  stale: { id: string; hash: string; chunks: string[] }[],
): Promise<EmbeddingChunk[]> {
  const keys = stale.map((s) => `${store.label}:${modelKey}:${s.id}`);
  keys.forEach((k) => indexing.add(k));
  try {
    const { vectors } = await createEmbeddings(emb.endpoint, { model: emb.model, input: stale.flatMap((s) => s.chunks), signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) });
    // 不同维度的向量绝不混算：模型返回的维度与查询向量不一致时整批丢弃
    if (vectors.some((v) => v.length !== dims)) throw new Error("嵌入模型返回的向量维度与查询向量不一致");
    let k = 0;
    const data = stale.flatMap((s) => s.chunks.map((content, chunkIndex) => ({ itemId: s.id, chunkIndex, contentHash: s.hash, dimensions: dims, content, vector: vectorToBytes(vectors[k++]) })));
    await store.replace(client, modelKey, stale.map((s) => s.id), data);
    return data;
  } catch (e) {
    console.warn(`[ai] ${store.label}向量索引失败，下次检索再补：`, e instanceof Error ? e.message.slice(0, 200) : e);
    return [];
  } finally {
    keys.forEach((k) => indexing.delete(k));
  }
}

export type HybridMatch<T> = {
  item: T;
  /** 语义相似度（余弦），未参与语义打分时为 null */
  similarity: number | null;
  /** 语义命中的最佳片段 */
  passage: string | null;
  titleHit: boolean;
  textHit: boolean;
  /** Rerank 相关性分数，未精排时为 null */
  rerankScore: number | null;
  matchedBy: "keyword" | "semantic" | "both";
};

export type HybridRankInput<T> = {
  client: DbClient;
  viewer: CapabilityViewer;
  /** 已去掉首尾空白的查询 */
  q: string;
  /** 已按当前用户可见范围过滤的候选条目（id 不重复） */
  items: T[];
  limit: number;
  emb: EmbeddingModel;
  store: EmbeddingStore;
  /** 调用方 signal 与时间预算合并后的 signal */
  signal: AbortSignal;
  /** 调用方自己的 signal：它中止时 Rerank 的错误原样抛出 */
  callerSignal?: AbortSignal;
  deadline: number;
  /** 内容指纹：与索引里的不一致时重建索引 */
  hashOf: (item: T) => string;
  chunksOf: (item: T) => string[];
  /** 查询词（已转小写）是否出现在标题 / 正文里 */
  hitOf: (item: T, lowerQuery: string) => { titleHit: boolean; textHit: boolean };
  /** 没有语义片段时交给 Rerank 的文本 */
  passageOf: (item: T) => string;
  /** 分块前调用一次，参数是索引缺失或已过期的条目：正文需要按需加载的语料在这里加载 */
  hydrate?: (outdated: T[]) => Promise<void>;
};

/** 候选条目的混合打分：查询向量 × 分块向量的余弦相似度 + 关键词加权，再按可用的重排序模型精排 */
export async function rankHybrid<T extends { id: string; updatedAt: Date }>(p: HybridRankInput<T>): Promise<{ matches: HybridMatch<T>[]; reranked: boolean; rerankModel: string | null }> {
  const { client, emb, store, q, items, signal } = p;
  const ids = items.map((d) => d.id);
  const modelKey = `${emb.providerId}:${emb.model}`;

  const [queryVec] = (await createEmbeddings(emb.endpoint, { model: emb.model, input: [q], signal })).vectors;
  const dims = queryVec.length;

  const rows = await store.load(client, modelKey, ids);
  const byItem = new Map<string, EmbeddingChunk[]>();
  for (const r of rows) (byItem.get(r.itemId) ?? byItem.set(r.itemId, []).get(r.itemId)!).push(r);

  // 缺失、内容已变化或维度与当前模型不一致的条目重新建索引（不同维度的向量绝不混算）
  const outdated: { item: T; hash: string }[] = [];
  for (const d of items) {
    const hash = p.hashOf(d);
    const existing = byItem.get(d.id);
    if (existing?.length && existing.every((r) => r.contentHash === hash && r.dimensions === dims)) continue;
    outdated.push({ item: d, hash });
  }
  if (outdated.length && p.hydrate) await p.hydrate(outdated.map((o) => o.item));
  const stale: { id: string; hash: string; chunks: string[] }[] = [];
  let budgetChunks = MAX_INDEX_CHUNKS_PER_QUERY;
  for (const { item: d, hash } of outdated) {
    const chunks = p.chunksOf(d);
    byItem.delete(d.id);
    if (!chunks.length || chunks.length > budgetChunks || indexing.has(`${store.label}:${modelKey}:${d.id}`)) continue;
    budgetChunks -= chunks.length;
    stale.push({ id: d.id, hash, chunks });
  }
  if (stale.length) {
    const job = indexItems(client, store, emb, modelKey, dims, stale);
    let handle: ReturnType<typeof setTimeout> | undefined;
    const timer = new Promise<null>((resolve) => {
      handle = setTimeout(() => resolve(null), Math.max(0, p.deadline - Date.now()));
    });
    const fresh = await Promise.race([job, timer]).finally(() => clearTimeout(handle));
    for (const row of fresh ?? []) (byItem.get(row.itemId) ?? byItem.set(row.itemId, []).get(row.itemId)!).push(row);
  }

  const lq = q.toLowerCase();
  type Scored = { item: T; sim: number | null; passage: string | null; titleHit: boolean; textHit: boolean; score: number };
  const scored: Scored[] = [];
  for (const d of items) {
    let sim: number | null = null;
    let passage: string | null = null;
    for (const r of byItem.get(d.id) ?? []) {
      if (r.dimensions !== dims) continue;
      const s = cosineSimilarity(queryVec, bytesToVector(r.vector));
      if (sim === null || s > sim) {
        sim = s;
        passage = r.content;
      }
    }
    const { titleHit, textHit } = p.hitOf(d, lq);
    if (!titleHit && !textHit && (sim === null || sim < SEMANTIC_MIN_SCORE)) continue;
    scored.push({ item: d, sim, passage, titleHit, textHit, score: (sim ?? 0) + (titleHit ? 0.2 : 0) + (textHit ? 0.1 : 0) });
  }
  scored.sort((a, b) => b.score - a.score || b.item.updatedAt.getTime() - a.item.updatedAt.getTime());

  let pool = scored.slice(0, Math.max(p.limit, RERANK_POOL));
  let reranked = false;
  let rerankModel: string | null = null;
  const rerankScores = new Map<string, number>();
  let rr: Awaited<ReturnType<typeof resolveCapabilityModel>> = null;
  try {
    rr = pool.length ? await resolveCapabilityModel(client, p.viewer, "RERANK") : null;
  } catch {
    rr = null;
  }
  if (rr) {
    try {
      const results = await rerankDocuments(rr.endpoint, {
        model: rr.model,
        query: q,
        documents: pool.map((s) => s.passage ?? p.passageOf(s.item)),
        topN: pool.length,
        signal,
      });
      for (const r of results) rerankScores.set(pool[r.index].item.id, r.score);
      pool = pool
        .filter((s) => rerankScores.has(s.item.id) && (s.titleHit || s.textHit || rerankScores.get(s.item.id)! >= RERANK_MIN_SCORE))
        .sort((a, b) => rerankScores.get(b.item.id)! - rerankScores.get(a.item.id)!);
      reranked = true;
      rerankModel = rr.model;
    } catch (e) {
      if (signal.aborted && p.callerSignal?.aborted) throw e;
      // 重排序失败只影响排序，保留混合检索的顺序
      console.warn("[ai] Rerank 失败，保留混合检索排序：", e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }

  const matches = pool.slice(0, p.limit).map((s) => ({
    item: s.item,
    similarity: s.sim,
    passage: s.passage,
    titleHit: s.titleHit,
    textHit: s.textHit,
    rerankScore: rerankScores.get(s.item.id) ?? null,
    matchedBy: s.titleHit || s.textHit ? (s.sim !== null && s.sim >= SEMANTIC_MIN_SCORE ? "both" : "keyword") : "semantic",
  })) satisfies HybridMatch<T>[];
  return { matches, reranked, rerankModel };
}
