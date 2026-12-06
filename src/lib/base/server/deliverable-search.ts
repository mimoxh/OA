/**
 * 交付物的混合检索（关键词 + 语义向量 + 可选 Rerank 精排）与 AI 分段读取。
 * 零越权铁律：先用 filterVisibleRows 按当前用户过滤候选，之后才加载正文、构造摘录、
 * 把片段发给嵌入 / 重排序模型；解析不到行源的表一律视为不可见。
 * 通用打分流程在 @/lib/ai/semantic-core（与云文档检索共用）；本模块不进 server-only 依赖链。
 */
import type { DbClient } from "@/lib/db";
import type { TableKind } from "@/lib/base/core/types";
import { chunkText, contentHash, rankHybrid, runWithEmbeddingModel, SEMANTIC_CANDIDATE_LIMIT, SEMANTIC_CHUNK_CHARS, type EmbeddingModel, type EmbeddingStore } from "@/lib/ai/semantic-core";
import { filterVisibleRows, resolveRowSource, type BaseContext, type BaseUser, type RowSource } from "./source";
import { findBaseTable } from "./apps";
import { formatVersionLabel, getVisibleDeliverable } from "./deliverables";

export type DeliverableSearchHit = {
  versionId: string;
  tableKind: TableKind;
  tableRef: string;
  rowId: string;
  fieldId: string;
  version: number;
  versionLabel: string;
  isLatest: boolean;
  /** 查询词只出现在这个历史版本里（最新版已不含） */
  isHistoricalMatch: boolean;
  fileName: string;
  ext: string;
  family: string;
  mediaType: string;
  size: number;
  note: string | null;
  /** `${fileName} · ${versionLabel}` */
  title: string;
  /** 最新版为 versionLabel，如「第三版」；历史命中为「第一版（历史版本）」 */
  subtitle: string;
  snippet: string;
  /** rowSource.rowHref(tableRef, { id: rowId }) + (?|&)deliverable=<versionId> */
  href: string;
  createdById: string;
  createdAt: Date;
  matchedBy: "keyword" | "semantic" | "both";
  similarity: number | null;
  rerankScore: number | null;
  passage: string | null;
};

export type DeliverableSearchResult = {
  mode: "keyword" | "hybrid";
  reranked: boolean;
  hits: DeliverableSearchHit[];
  fallbackReason: string | null;
  embeddingModel: string | null;
  rerankModel: string | null;
};

export type DeliverableSearchOptions = {
  limit?: number;
  signal?: AbortSignal;
  budgetMs?: number;
  semantic?: boolean;
};

const META = {
  id: true,
  tableKind: true,
  tableRef: true,
  rowId: true,
  fieldId: true,
  version: true,
  isLatest: true,
  fileName: true,
  ext: true,
  family: true,
  mediaType: true,
  size: true,
  sha256: true,
  note: true,
  createdById: true,
  createdAt: true,
} as const;

type MetaRow = {
  id: string;
  tableKind: TableKind;
  tableRef: string;
  rowId: string;
  fieldId: string;
  version: number;
  isLatest: boolean;
  fileName: string;
  ext: string;
  family: string;
  mediaType: string;
  size: number;
  sha256: string;
  note: string | null;
  createdById: string;
  createdAt: Date;
};

const cellKey = (r: { tableKind: string; tableRef: string; rowId: string; fieldId: string }) => `${r.tableKind}\n${r.tableRef}\n${r.rowId}\n${r.fieldId}`;

/** 每个单元格只留一个命中：最新版命中时只留最新版；只有历史版本含查询词时留最新的那个历史版本 */
function pickPerCell(rows: MetaRow[]): { row: MetaRow; historical: boolean }[] {
  const byCell = new Map<string, MetaRow[]>();
  for (const r of rows) {
    const key = cellKey(r);
    (byCell.get(key) ?? byCell.set(key, []).get(key)!).push(r);
  }
  const out: { row: MetaRow; historical: boolean }[] = [];
  for (const group of byCell.values()) {
    const latest = group.find((r) => r.isLatest);
    if (latest) out.push({ row: latest, historical: false });
    else {
      const newest = [...group].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
      out.push({ row: newest, historical: true });
    }
  }
  return out;
}

function baseHit(r: MetaRow, historical: boolean): Omit<DeliverableSearchHit, "snippet" | "href"> {
  const versionLabel = formatVersionLabel(r.version);
  return {
    versionId: r.id,
    tableKind: r.tableKind as TableKind,
    tableRef: r.tableRef,
    rowId: r.rowId,
    fieldId: r.fieldId,
    version: r.version,
    versionLabel,
    isLatest: r.isLatest,
    isHistoricalMatch: historical,
    fileName: r.fileName,
    ext: r.ext,
    family: r.family,
    mediaType: r.mediaType,
    size: r.size,
    note: r.note,
    title: `${r.fileName} · ${versionLabel}`,
    subtitle: historical ? `${versionLabel}（历史版本）` : versionLabel,
    createdById: r.createdById,
    createdAt: r.createdAt,
    matchedBy: "keyword",
    similarity: null,
    rerankScore: null,
    passage: null,
  };
}

const deliverableEmbeddingStore: EmbeddingStore = {
  label: "交付物",
  async load(client, modelKey, itemIds) {
    const rows = await client.baseDeliverableEmbedding.findMany({
      where: { modelKey, versionId: { in: itemIds } },
      select: { versionId: true, chunkIndex: true, contentHash: true, dimensions: true, content: true, vector: true },
    });
    return rows.map(({ versionId, ...r }) => ({ itemId: versionId, ...r }));
  },
  async replace(client, modelKey, itemIds, chunks) {
    const data = chunks.map(({ itemId, ...c }) => ({ versionId: itemId, modelKey, ...c }));
    await client.$transaction([client.baseDeliverableEmbedding.deleteMany({ where: { modelKey, versionId: { in: itemIds } } }), client.baseDeliverableEmbedding.createMany({ data })]);
  },
};

/** 与 actions/domains/common.ts 的 snippet 同一逻辑：查询词窗口摘录 */
function snippetOf(text: string, q: string, len = 160) {
  const t = text.replace(/\s+/g, " ").trim();
  const i = q ? t.toLowerCase().indexOf(q.toLowerCase()) : -1;
  const start = i > 40 ? i - 40 : 0;
  return (start > 0 ? "…" : "") + t.slice(start, start + len) + (t.length > start + len ? "…" : "");
}

type Ordered = { row: MetaRow; historical: boolean; matchedBy: DeliverableSearchHit["matchedBy"]; similarity: number | null; rerankScore: number | null; passage: string | null };

export async function searchDeliverables(client: DbClient, user: BaseUser, query: string, opts: DeliverableSearchOptions = {}): Promise<DeliverableSearchResult> {
  const q = query.trim();
  const limit = Math.min(50, Math.max(1, opts.limit ?? 10));
  const empty: DeliverableSearchResult = { mode: "keyword", reranked: false, hits: [], fallbackReason: null, embeddingModel: null, rerankModel: null };
  if (!q) return empty;
  const ctx: BaseContext = { client, user };

  // 1) 关键词候选（元数据，不含正文）
  const keywordRows = await client.baseDeliverableVersion.findMany({
    where: { deletedAt: null, OR: [{ fileName: { contains: q } }, { note: { contains: q } }, { text: { contains: q } }] },
    orderBy: [{ isLatest: "desc" }, { createdAt: "desc" }],
    take: 300,
    select: META,
  }) as MetaRow[];

  // 2) 每个单元格只留一个命中 3) RBAC 过滤（先于任何正文加载 / 模型调用）
  const picked = pickPerCell(keywordRows);
  const visiblePickedRows = await filterVisibleRows(ctx, picked.map((p) => p.row));
  const visibleIds = new Set(visiblePickedRows.map((r) => r.id));
  const visible = picked.filter((p) => visibleIds.has(p.row.id));
  const latestHits = visible.filter((p) => !p.historical).sort((a, b) => b.row.createdAt.getTime() - a.row.createdAt.getTime());
  const historicalHits = visible.filter((p) => p.historical);

  // 截取之后才加载正文构造摘录、解析行链接
  const finish = async (ordered: Ordered[], result: Omit<DeliverableSearchResult, "hits">): Promise<DeliverableSearchResult> => {
    const cut = ordered.slice(0, limit);
    const texts = new Map(
      (await client.baseDeliverableVersion.findMany({ where: { id: { in: cut.map((c) => c.row.id) } }, select: { id: true, text: true } })).map((t) => [t.id, t.text]),
    );
    // 行源按表解析一次，行链接按行生成（同一张表里不同行的链接不同）
    const sourceOf = new Map<string, RowSource | null>();
    for (const c of cut) {
      const key = `${c.row.tableKind}\n${c.row.tableRef}`;
      if (!sourceOf.has(key)) sourceOf.set(key, await resolveRowSource(client, { tableKind: c.row.tableKind as TableKind, tableRef: c.row.tableRef }));
    }
    const hits = cut.map((c) => {
      const hit = baseHit(c.row, c.historical);
      const text = texts.get(c.row.id) ?? "";
      let snippet: string;
      if (text && text.toLowerCase().includes(q.toLowerCase())) snippet = snippetOf(text, q);
      else if (c.row.note?.toLowerCase().includes(q.toLowerCase())) snippet = snippetOf(c.row.note, q);
      else if (c.row.fileName.toLowerCase().includes(q.toLowerCase())) snippet = snippetOf(`${c.row.fileName} ${text}`, q);
      else if (c.passage) snippet = snippetOf(c.passage.slice(c.passage.indexOf("\n") + 1), "");
      else snippet = snippetOf(text || c.row.note || c.row.fileName, q);
      const source = sourceOf.get(`${c.row.tableKind}\n${c.row.tableRef}`);
      const base = source ? source.rowHref(c.row.tableRef, { id: c.row.rowId }) : "";
      const href = `${base}${base.includes("?") ? "&" : "?"}deliverable=${c.row.id}`;
      return { ...hit, matchedBy: c.matchedBy, similarity: c.similarity, rerankScore: c.rerankScore, passage: c.passage, snippet, href } satisfies DeliverableSearchHit;
    });
    return { ...result, hits };
  };

  // 关键词-only 排序：最新命中按提交时间倒序，再排历史命中
  const keywordOrdered: Ordered[] = [
    ...latestHits.map((p) => ({ row: p.row, historical: false, matchedBy: "keyword" as const, similarity: null, rerankScore: null, passage: null })),
    ...historicalHits.map((p) => ({ row: p.row, historical: true, matchedBy: "keyword" as const, similarity: null, rerankScore: null, passage: null })),
  ];

  if (opts.semantic === false || q.length < 2) return finish(keywordOrdered, { mode: "keyword", reranked: false, fallbackReason: null, embeddingModel: null, rerankModel: null });

  let fallbackReason: string | null = null;
  const hybrid = await runWithEmbeddingModel(
    client,
    user,
    opts,
    async (emb: EmbeddingModel, signal, deadline) => {
      // 语义候选：最近的 live 最新版本，RBAC 过滤后与关键词最新命中取并集
      const recent = await client.baseDeliverableVersion.findMany({
        where: { isLatest: true, deletedAt: null },
        orderBy: { createdAt: "desc" },
        take: SEMANTIC_CANDIDATE_LIMIT,
        select: META,
      }) as MetaRow[];
      const visibleRecent = await filterVisibleRows(ctx, recent);
      const byId = new Map<string, MetaRow>();
      for (const r of visibleRecent) byId.set(r.id, r);
      for (const p of latestHits) byId.set(p.row.id, p.row);
      const items = [...byId.values()].map((r) => ({ ...r, updatedAt: r.createdAt }));

      // 正文按需加载：只有缺索引 / 索引过期的条目才读 text
      const hydrated = new Map<string, string>();
      const keywordLatestIds = new Set(latestHits.map((p) => p.row.id));
      const { matches, reranked, rerankModel } = await rankHybrid<(typeof items)[number]>({
        client,
        viewer: user,
        q,
        items,
        limit,
        emb,
        store: deliverableEmbeddingStore,
        signal,
        callerSignal: opts.signal,
        deadline,
        hashOf: (r) => contentHash(r.fileName, `${r.sha256}\n${r.note ?? ""}`),
        chunksOf: (r) => chunkText(r.fileName + (r.note ? ` ${r.note}` : ""), hydrated.get(r.id) ?? ""),
        hitOf: (r, lq) => ({ titleHit: r.fileName.toLowerCase().includes(lq) || (r.note ?? "").toLowerCase().includes(lq), textHit: keywordLatestIds.has(r.id) }),
        passageOf: (r) => `${r.fileName}\n${(r.note ?? "") + (hydrated.get(r.id)?.slice(0, SEMANTIC_CHUNK_CHARS) ?? "")}`,
        hydrate: async (outdated) => {
          const rows = await client.baseDeliverableVersion.findMany({ where: { id: { in: outdated.map((o) => o.id) } }, select: { id: true, text: true } });
          for (const row of rows) hydrated.set(row.id, row.text);
        },
      });

      const ordered: Ordered[] = [
        ...matches.map((m) => ({ row: m.item as MetaRow, historical: false, matchedBy: m.matchedBy, similarity: m.similarity, rerankScore: m.rerankScore, passage: m.passage })),
        // 历史命中（其单元格的最新版必然未被关键词命中）以 keyword 身份排在最后；
        // 一个单元格只会在「最新版是纯语义命中且老版本是唯一关键词命中」时同时出现两条，这是有意为之
        ...historicalHits.map((p) => ({ row: p.row, historical: true, matchedBy: "keyword" as const, similarity: null, rerankScore: null, passage: null })),
      ];
      return finish(ordered, { mode: "hybrid", reranked, fallbackReason: null, embeddingModel: emb.model, rerankModel });
    },
    (reason) => {
      fallbackReason = reason;
      return null;
    },
  );
  if (hybrid) return hybrid;
  return finish(keywordOrdered, { mode: "keyword", reranked: false, fallbackReason, embeddingModel: null, rerankModel: null });
}

export type DeliverableRowLabel = { rowTitle: string; rowCode: string | null; tableName: string };

export const deliverableRowKey = (r: { tableKind: string; tableRef: string; rowId: string }) => `${r.tableKind}\n${r.tableRef}\n${r.rowId}`;

/**
 * 检索命中所在的行（任务编号与标题）与表名，供全站搜索展示「第N版 · 文件名 · 所属任务」。
 * 行按当前用户经行源重新读取：看不到的行不会出现在结果里（命中本身已按行 ACL 过滤，这里不放宽）。
 */
export async function loadDeliverableRowLabels(
  client: DbClient,
  user: BaseUser,
  hits: readonly Pick<DeliverableSearchHit, "tableKind" | "tableRef" | "rowId">[],
): Promise<Map<string, DeliverableRowLabel>> {
  const ctx: BaseContext = { client, user };
  const byTable = new Map<string, { tableKind: TableKind; tableRef: string; rowIds: string[] }>();
  for (const h of hits) {
    const key = `${h.tableKind}\n${h.tableRef}`;
    const group = byTable.get(key) ?? byTable.set(key, { tableKind: h.tableKind, tableRef: h.tableRef, rowIds: [] }).get(key)!;
    if (!group.rowIds.includes(h.rowId)) group.rowIds.push(h.rowId);
  }
  const out = new Map<string, DeliverableRowLabel>();
  for (const group of byTable.values()) {
    const source = await resolveRowSource(client, { tableKind: group.tableKind, tableRef: group.tableRef });
    if (!source) continue;
    const [rows, tableName] = await Promise.all([
      source.getRows(ctx, group.tableRef, group.rowIds),
      group.tableKind === "doc"
        ? client.document.findUnique({ where: { id: group.tableRef }, select: { title: true } }).then((d) => d?.title || "多维表格")
        : findBaseTable(client, group.tableRef).then((t) => t?.name ?? group.tableRef),
    ]);
    for (const row of rows) out.set(deliverableRowKey({ ...group, rowId: row.id }), { rowTitle: row.title || "未命名", rowCode: row.code ?? null, tableName });
  }
  return out;
}

// ───────────── AI 分段读取 ─────────────

export type DeliverableTextPage = {
  versionId: string;
  tableKind: TableKind;
  tableRef: string;
  rowId: string;
  fieldId: string;
  version: number;
  versionLabel: string;
  isLatest: boolean;
  fileName: string;
  ext: string;
  size: number;
  note: string | null;
  textStatus: string;
  createdById: string;
  createdByName: string;
  createdAt: string;
  href: string;
  totalChars: number;
  offset: number;
  text: string;
  truncated: boolean;
  nextOffset: number | null;
};

/** 分段读取一个可见交付物版本提取出的正文；不可见 / 不存在一律返回 null */
export async function readDeliverableText(ctx: BaseContext, versionId: string, opts: { offset?: number; maxChars?: number } = {}): Promise<DeliverableTextPage | null> {
  const row = await getVisibleDeliverable(ctx, versionId, { withText: true });
  if (!row) return null;
  const source = await resolveRowSource(ctx.client, { tableKind: row.tableKind as TableKind, tableRef: row.tableRef });
  const creator = await ctx.client.user.findUnique({ where: { id: row.createdById }, select: { name: true } });
  const text = row.text ?? "";
  const offset = Math.min(Math.max(0, opts.offset ?? 0), text.length);
  const max = Math.min(20000, Math.max(200, opts.maxChars ?? 6000));
  const slice = text.slice(offset, offset + max);
  const end = offset + slice.length;
  const base = source ? source.rowHref(row.tableRef, { id: row.rowId }) : "";
  return {
    versionId: row.id,
    tableKind: row.tableKind as TableKind,
    tableRef: row.tableRef,
    rowId: row.rowId,
    fieldId: row.fieldId,
    version: row.version,
    versionLabel: formatVersionLabel(row.version),
    isLatest: row.isLatest,
    fileName: row.fileName,
    ext: row.ext,
    size: row.size,
    note: row.note,
    textStatus: row.textStatus,
    createdById: row.createdById,
    createdByName: creator?.name ?? "已注销成员",
    createdAt: row.createdAt.toISOString(),
    href: `${base}${base.includes("?") ? "&" : "?"}deliverable=${row.id}`,
    totalChars: text.length,
    offset,
    text: slice,
    truncated: end < text.length,
    nextOffset: end < text.length ? end : null,
  };
}
