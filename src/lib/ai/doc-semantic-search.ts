/**
 * 云文档混合检索（关键词 + 语义向量 + 可选 Rerank 精排），供全局搜索与 AI 的 search_accessible_docs 工具（含 Hermes MCP）共用。
 * 零越权：调用方传入的 where 必须已经包含当前用户的空间可见范围（visibleSpaceWhere）；这里只在该范围内取候选文档，
 * 只读取这些文档的向量、只把这些文档的片段发给嵌入 / 重排序模型。
 * 平滑降级：没有可用的嵌入模型、模型超时或报错时，返回与原来完全一致的关键词搜索结果。
 */
import { createHash } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import { bytesToVector, cosineSimilarity, createEmbeddings, vectorToBytes } from "./embeddings";
import { rerankDocuments } from "./rerank";
import { resolveCapabilityModel, type CapabilityViewer } from "./model-registry";

/** 参与语义打分的候选文档上限（按最近更新排序） */
const CANDIDATE_LIMIT = 200;
/** 单次检索最多为多少个分块补建索引；其余文档在之后的检索中陆续补齐 */
const MAX_INDEX_CHUNKS_PER_QUERY = 96;
const CHUNK_CHARS = 400;
const CHUNK_OVERLAP = 60;
const MAX_CHUNKS_PER_DOC = 6;
const SEMANTIC_MIN_SCORE = 0.3;
const RERANK_POOL = 24;
const RERANK_MIN_SCORE = 0.02;
const DEFAULT_BUDGET_MS = 8_000;
/** 补建索引不受单次检索的时间预算限制：超出预算时本次先用已有向量，索引在后台写完供下次使用 */
const INDEX_TIMEOUT_MS = 60_000;

type IndexedRow = { documentId: string; chunkIndex: number; contentHash: string; dimensions: number; content: string; vector: Uint8Array };

/** 正在补建索引的文档（modelKey:documentId），避免并发检索重复请求嵌入模型 */
const indexing = new Set<string>();

export type DocSearchHit = {
  id: string;
  title: string;
  icon: string | null;
  kind: string;
  spaceName: string;
  text: string;
  updatedAt: Date;
  matchedBy: "keyword" | "semantic" | "both";
  /** 语义相似度（余弦），未参与语义打分时为 null */
  similarity: number | null;
  /** Rerank 相关性分数，未精排时为 null */
  rerankScore: number | null;
  /** 语义命中的最佳片段 */
  passage: string | null;
};

export type DocSearchResult = {
  mode: "keyword" | "hybrid";
  reranked: boolean;
  hits: DocSearchHit[];
  /** 降级为关键词搜索的原因（未配置模型 / 超时 / 出错） */
  fallbackReason: string | null;
  embeddingModel: string | null;
  rerankModel: string | null;
};

export type DocSearchOptions = {
  /** 已包含当前用户可见范围的文档条件（deletedAt、isTemplate、space: visibleSpaceWhere(user) 等） */
  where: Prisma.DocumentWhereInput;
  limit: number;
  signal?: AbortSignal;
  budgetMs?: number;
  /** false：只做关键词搜索（例如用户未开启语义检索的场景） */
  semantic?: boolean;
};

const docSelect = { id: true, title: true, icon: true, kind: true, text: true, updatedAt: true, space: { select: { name: true } } } as const;
type DocRow = { id: string; title: string; icon: string | null; kind: string; text: string; updatedAt: Date; space: { name: string } };

const toHit = (d: DocRow, matchedBy: DocSearchHit["matchedBy"]): DocSearchHit => ({
  id: d.id,
  title: d.title,
  icon: d.icon,
  kind: d.kind,
  spaceName: d.space.name,
  text: d.text,
  updatedAt: d.updatedAt,
  matchedBy,
  similarity: null,
  rerankScore: null,
  passage: null,
});

export function docContentHash(title: string, text: string): string {
  return createHash("sha256").update(`${title}\n${text}`).digest("hex").slice(0, 32);
}

/** 标题 + 正文切成有重叠的片段，每段都带上标题，便于嵌入模型理解上下文 */
export function chunkDocument(title: string, text: string): string[] {
  const t = title.trim();
  const body = text.replace(/\s+/g, " ").trim();
  if (!body) return t ? [t] : [];
  const chunks: string[] = [];
  for (let start = 0; start < body.length && chunks.length < MAX_CHUNKS_PER_DOC; start += CHUNK_CHARS - CHUNK_OVERLAP) {
    chunks.push((t ? `${t}\n` : "") + body.slice(start, start + CHUNK_CHARS));
    if (start + CHUNK_CHARS >= body.length) break;
  }
  return chunks;
}

async function keywordSearch(client: DbClient, q: string, opts: DocSearchOptions): Promise<DocRow[]> {
  return client.document.findMany({
    where: { AND: [opts.where, { OR: [{ title: { contains: q } }, { text: { contains: q } }] }] },
    orderBy: { updatedAt: "desc" },
    take: opts.limit,
    select: docSelect,
  });
}

function keywordOnly(rows: DocRow[], reason: string | null): DocSearchResult {
  return { mode: "keyword", reranked: false, hits: rows.map((d) => toHit(d, "keyword")), fallbackReason: reason, embeddingModel: null, rerankModel: null };
}

/** 为内容变化或尚未索引的文档写入向量；失败只记录日志（下次检索再补），不影响本次结果 */
async function indexDocuments(
  client: DbClient,
  emb: NonNullable<Awaited<ReturnType<typeof resolveCapabilityModel>>>,
  modelKey: string,
  dims: number,
  stale: { id: string; hash: string; chunks: string[] }[],
): Promise<IndexedRow[]> {
  const keys = stale.map((s) => `${modelKey}:${s.id}`);
  keys.forEach((k) => indexing.add(k));
  try {
    const { vectors } = await createEmbeddings(emb.endpoint, { model: emb.model, input: stale.flatMap((s) => s.chunks), signal: AbortSignal.timeout(INDEX_TIMEOUT_MS) });
    // 不同维度的向量绝不混算：模型返回的维度与查询向量不一致时整批丢弃
    if (vectors.some((v) => v.length !== dims)) throw new Error("嵌入模型返回的向量维度与查询向量不一致");
    let k = 0;
    const data = stale.flatMap((s) =>
      s.chunks.map((content, chunkIndex) => ({ documentId: s.id, modelKey, dimensions: dims, chunkIndex, contentHash: s.hash, content, vector: vectorToBytes(vectors[k++]) })),
    );
    await client.$transaction([
      client.aiDocEmbedding.deleteMany({ where: { modelKey, documentId: { in: stale.map((s) => s.id) } } }),
      client.aiDocEmbedding.createMany({ data }),
    ]);
    return data;
  } catch (e) {
    console.warn("[ai] 文档向量索引失败，下次检索再补：", e instanceof Error ? e.message.slice(0, 200) : e);
    return [];
  } finally {
    keys.forEach((k) => indexing.delete(k));
  }
}

export async function searchDocsHybrid(client: DbClient, viewer: CapabilityViewer | null, query: string, opts: DocSearchOptions): Promise<DocSearchResult> {
  const q = query.trim();
  const keywordRows = await keywordSearch(client, q, opts);
  if (!viewer || opts.semantic === false || q.length < 2) return keywordOnly(keywordRows, null);
  let emb: Awaited<ReturnType<typeof resolveCapabilityModel>>;
  try {
    emb = await resolveCapabilityModel(client, viewer, "EMBEDDING");
  } catch {
    emb = null;
  }
  if (!emb) return keywordOnly(keywordRows, "未配置嵌入模型");
  const budgetMs = opts.budgetMs ?? DEFAULT_BUDGET_MS;
  const deadline = Date.now() + budgetMs;
  const budget = AbortSignal.timeout(budgetMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, budget]) : budget;
  try {
    return await semanticSearch(client, viewer, q, opts, emb, keywordRows, signal, deadline);
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    const reason = e instanceof Error ? e.message : String(e);
    console.warn("[ai] 语义检索失败，已回退关键词搜索：", reason.slice(0, 200));
    return keywordOnly(keywordRows, reason);
  }
}

async function semanticSearch(
  client: DbClient,
  viewer: CapabilityViewer,
  q: string,
  opts: DocSearchOptions,
  emb: NonNullable<Awaited<ReturnType<typeof resolveCapabilityModel>>>,
  keywordRows: DocRow[],
  signal: AbortSignal,
  deadline: number,
): Promise<DocSearchResult> {
  const recent = await client.document.findMany({ where: opts.where, orderBy: { updatedAt: "desc" }, take: CANDIDATE_LIMIT, select: docSelect });
  const docs = new Map<string, DocRow>();
  for (const d of [...keywordRows, ...recent]) docs.set(d.id, d);
  const ids = [...docs.keys()];
  const modelKey = `${emb.providerId}:${emb.model}`;

  const [queryVec] = (await createEmbeddings(emb.endpoint, { model: emb.model, input: [q], signal })).vectors;
  const dims = queryVec.length;

  const rows: IndexedRow[] = await client.aiDocEmbedding.findMany({
    where: { modelKey, documentId: { in: ids } },
    select: { documentId: true, chunkIndex: true, contentHash: true, dimensions: true, content: true, vector: true },
  });
  const byDoc = new Map<string, IndexedRow[]>();
  for (const r of rows) (byDoc.get(r.documentId) ?? byDoc.set(r.documentId, []).get(r.documentId)!).push(r);

  // 缺失、内容已变化或维度与当前模型不一致的文档重新建索引（不同维度的向量绝不混算）
  const stale: { id: string; hash: string; chunks: string[] }[] = [];
  let budgetChunks = MAX_INDEX_CHUNKS_PER_QUERY;
  for (const d of docs.values()) {
    const hash = docContentHash(d.title, d.text);
    const existing = byDoc.get(d.id);
    if (existing?.length && existing.every((r) => r.contentHash === hash && r.dimensions === dims)) continue;
    const chunks = chunkDocument(d.title, d.text);
    byDoc.delete(d.id);
    if (!chunks.length || chunks.length > budgetChunks || indexing.has(`${modelKey}:${d.id}`)) continue;
    budgetChunks -= chunks.length;
    stale.push({ id: d.id, hash, chunks });
  }
  if (stale.length) {
    const job = indexDocuments(client, emb, modelKey, dims, stale);
    let handle: ReturnType<typeof setTimeout> | undefined;
    const timer = new Promise<null>((resolve) => {
      handle = setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
    });
    const fresh = await Promise.race([job, timer]).finally(() => clearTimeout(handle));
    for (const row of fresh ?? []) (byDoc.get(row.documentId) ?? byDoc.set(row.documentId, []).get(row.documentId)!).push(row);
  }

  const lq = q.toLowerCase();
  type Scored = { doc: DocRow; sim: number | null; passage: string | null; titleHit: boolean; textHit: boolean; score: number };
  const scored: Scored[] = [];
  for (const d of docs.values()) {
    let sim: number | null = null;
    let passage: string | null = null;
    for (const r of byDoc.get(d.id) ?? []) {
      if (r.dimensions !== dims) continue;
      const s = cosineSimilarity(queryVec, bytesToVector(r.vector));
      if (sim === null || s > sim) {
        sim = s;
        passage = r.content;
      }
    }
    const titleHit = d.title.toLowerCase().includes(lq);
    const textHit = d.text.toLowerCase().includes(lq);
    if (!titleHit && !textHit && (sim === null || sim < SEMANTIC_MIN_SCORE)) continue;
    scored.push({ doc: d, sim, passage, titleHit, textHit, score: (sim ?? 0) + (titleHit ? 0.2 : 0) + (textHit ? 0.1 : 0) });
  }
  scored.sort((a, b) => b.score - a.score || b.doc.updatedAt.getTime() - a.doc.updatedAt.getTime());

  let pool = scored.slice(0, Math.max(opts.limit, RERANK_POOL));
  let reranked = false;
  let rerankModel: string | null = null;
  const rerankScores = new Map<string, number>();
  let rr: Awaited<ReturnType<typeof resolveCapabilityModel>> = null;
  try {
    rr = pool.length ? await resolveCapabilityModel(client, viewer, "RERANK") : null;
  } catch {
    rr = null;
  }
  if (rr) {
    try {
      const results = await rerankDocuments(rr.endpoint, {
        model: rr.model,
        query: q,
        documents: pool.map((s) => s.passage ?? `${s.doc.title}\n${s.doc.text.slice(0, CHUNK_CHARS)}`),
        topN: pool.length,
        signal,
      });
      for (const r of results) rerankScores.set(pool[r.index].doc.id, r.score);
      pool = pool
        .filter((s) => rerankScores.has(s.doc.id) && (s.titleHit || s.textHit || rerankScores.get(s.doc.id)! >= RERANK_MIN_SCORE))
        .sort((a, b) => rerankScores.get(b.doc.id)! - rerankScores.get(a.doc.id)!);
      reranked = true;
      rerankModel = rr.model;
    } catch (e) {
      if (signal.aborted && opts.signal?.aborted) throw e;
      // 重排序失败只影响排序，保留混合检索的顺序
      console.warn("[ai] Rerank 失败，保留混合检索排序：", e instanceof Error ? e.message.slice(0, 200) : e);
    }
  }

  const hits = pool.slice(0, opts.limit).map((s) => ({
    ...toHit(s.doc, s.titleHit || s.textHit ? (s.sim !== null && s.sim >= SEMANTIC_MIN_SCORE ? "both" : "keyword") : "semantic"),
    similarity: s.sim,
    rerankScore: rerankScores.get(s.doc.id) ?? null,
    passage: s.passage,
  })) satisfies DocSearchHit[];
  return { mode: "hybrid", reranked, hits, fallbackReason: null, embeddingModel: emb.model, rerankModel };
}
