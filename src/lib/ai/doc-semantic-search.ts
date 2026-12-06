/**
 * 云文档混合检索（关键词 + 语义向量 + 可选 Rerank 精排），供全局搜索与 AI 的 search_accessible_docs 工具（含 Hermes MCP）共用。
 * 零越权：调用方传入的 where 必须已经包含当前用户的空间可见范围（visibleSpaceWhere）；这里只在该范围内取候选文档，
 * 只读取这些文档的向量、只把这些文档的片段发给嵌入 / 重排序模型。
 * 平滑降级：没有可用的嵌入模型、模型超时或报错时，返回与原来完全一致的关键词搜索结果。
 * 分块、向量打分与 Rerank 的通用流程在 ./semantic-core，交付物检索也复用它。
 */
import type { Prisma } from "@/generated/prisma/client";
import type { DbClient } from "@/lib/db";
import type { CapabilityViewer } from "./model-registry";
import { chunkText, contentHash, rankHybrid, runWithEmbeddingModel, SEMANTIC_CANDIDATE_LIMIT, SEMANTIC_CHUNK_CHARS, type EmbeddingModel, type EmbeddingStore } from "./semantic-core";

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
  return contentHash(title, text);
}

/** 标题 + 正文切成有重叠的片段，每段都带上标题，便于嵌入模型理解上下文 */
export function chunkDocument(title: string, text: string): string[] {
  return chunkText(title, text);
}

const docEmbeddingStore: EmbeddingStore = {
  label: "文档",
  async load(client, modelKey, itemIds) {
    const rows = await client.aiDocEmbedding.findMany({
      where: { modelKey, documentId: { in: itemIds } },
      select: { documentId: true, chunkIndex: true, contentHash: true, dimensions: true, content: true, vector: true },
    });
    return rows.map(({ documentId, ...r }) => ({ itemId: documentId, ...r }));
  },
  async replace(client, modelKey, itemIds, chunks) {
    const data = chunks.map(({ itemId, ...c }) => ({ documentId: itemId, modelKey, ...c }));
    await client.$transaction([client.aiDocEmbedding.deleteMany({ where: { modelKey, documentId: { in: itemIds } } }), client.aiDocEmbedding.createMany({ data })]);
  },
};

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

export async function searchDocsHybrid(client: DbClient, viewer: CapabilityViewer | null, query: string, opts: DocSearchOptions): Promise<DocSearchResult> {
  const q = query.trim();
  const keywordRows = await keywordSearch(client, q, opts);
  if (!viewer || opts.semantic === false || q.length < 2) return keywordOnly(keywordRows, null);
  return runWithEmbeddingModel(
    client,
    viewer,
    opts,
    (emb, signal, deadline) => semanticSearch(client, viewer, q, opts, emb, keywordRows, signal, deadline),
    (reason) => keywordOnly(keywordRows, reason),
  );
}

async function semanticSearch(
  client: DbClient,
  viewer: CapabilityViewer,
  q: string,
  opts: DocSearchOptions,
  emb: EmbeddingModel,
  keywordRows: DocRow[],
  signal: AbortSignal,
  deadline: number,
): Promise<DocSearchResult> {
  const recent = await client.document.findMany({ where: opts.where, orderBy: { updatedAt: "desc" }, take: SEMANTIC_CANDIDATE_LIMIT, select: docSelect });
  const docs = new Map<string, DocRow>();
  for (const d of [...keywordRows, ...recent]) docs.set(d.id, d);

  const { matches, reranked, rerankModel } = await rankHybrid<DocRow>({
    client,
    viewer,
    q,
    items: [...docs.values()],
    limit: opts.limit,
    emb,
    store: docEmbeddingStore,
    signal,
    callerSignal: opts.signal,
    deadline,
    hashOf: (d) => docContentHash(d.title, d.text),
    chunksOf: (d) => chunkDocument(d.title, d.text),
    hitOf: (d, lq) => ({ titleHit: d.title.toLowerCase().includes(lq), textHit: d.text.toLowerCase().includes(lq) }),
    passageOf: (d) => `${d.title}\n${d.text.slice(0, SEMANTIC_CHUNK_CHARS)}`,
  });

  const hits = matches.map((m) => ({ ...toHit(m.item, m.matchedBy), similarity: m.similarity, rerankScore: m.rerankScore, passage: m.passage })) satisfies DocSearchHit[];
  return { mode: "hybrid", reranked, hits, fallbackReason: null, embeddingModel: emb.model, rerankModel };
}
