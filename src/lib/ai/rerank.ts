/**
 * 重排序（Rerank）：通用 `POST …/rerank`（`{ model, query, documents, top_n }`），兼容硅基流动、Jina、Cohere v1/v2、
 * 通义 / OneAPI / NewAPI、vLLM、Xinference，以及 TEI（`/rerank` + `{ query, texts }`，返回 `[{ index, score }]`）。
 * 响应兼容 `results` / `data` / `output.results` / 顶层数组，分数字段兼容 relevance_score / score。
 */
import { AiServiceError, type AiEndpointConfig } from "./client";
import { capabilityEndpoint, capabilityFetch, capabilityHttpError } from "./capability-http";
import { normalizeAiBaseUrl } from "./url";

export const RERANK_TIMEOUT_MS = 20_000;
export const RERANK_MAX_DOCUMENTS = 64;
export const RERANK_MAX_DOC_CHARS = 4000;

export type RerankScore = { index: number; score: number };

/** 主地址按版本段规则拼接（…/v1/rerank 或 …/v2/rerank）；不带版本段的服务（TEI）再试根路径 /rerank */
export function rerankEndpoints(baseUrl: string): string[] {
  const primary = capabilityEndpoint(baseUrl, "rerank");
  const bare = `${normalizeAiBaseUrl(baseUrl)}/rerank`;
  return primary === bare ? [primary] : [primary, bare];
}

function scoreOf(r: Record<string, unknown>): number | null {
  for (const k of ["relevance_score", "score", "relevanceScore"]) {
    const v = r[k];
    if (typeof v === "number" && Number.isFinite(v)) return v;
    if (typeof v === "string" && v.trim() && Number.isFinite(Number(v))) return Number(v);
  }
  return null;
}

export function parseRerankResponse(json: unknown, documentCount: number): RerankScore[] {
  const obj = json as Record<string, unknown> | unknown[] | null;
  let list: unknown = null;
  if (Array.isArray(obj)) list = obj;
  else if (obj && typeof obj === "object") {
    list = obj.results ?? obj.data ?? (obj.output as { results?: unknown } | undefined)?.results ?? null;
  }
  if (!Array.isArray(list)) {
    const err = (obj as { error?: { message?: unknown } | string } | null)?.error;
    const msg = typeof err === "string" ? err : typeof err?.message === "string" ? err.message : null;
    throw new AiServiceError(msg ? `重排序请求失败：${msg}` : "重排序服务返回格式无法识别（缺少 results[].relevance_score），请确认所选模型是重排序模型");
  }
  const out: RerankScore[] = [];
  const seen = new Set<number>();
  for (const item of list as Record<string, unknown>[]) {
    if (!item || typeof item !== "object") continue;
    const idx = typeof item.index === "number" ? item.index : typeof (item.document as { index?: unknown })?.index === "number" ? ((item.document as { index: number }).index) : null;
    const score = scoreOf(item);
    if (idx === null || score === null || idx < 0 || idx >= documentCount || seen.has(idx)) continue;
    seen.add(idx);
    out.push({ index: idx, score });
  }
  if (!out.length && documentCount > 0) throw new AiServiceError("重排序服务没有返回有效的相关性分数");
  return out.sort((a, b) => b.score - a.score);
}

export type RerankRequest = { model: string; query: string; documents: string[]; topN?: number; signal?: AbortSignal; timeoutMs?: number };

export async function rerankDocuments(cfg: AiEndpointConfig, req: RerankRequest): Promise<RerankScore[]> {
  if (!req.documents.length) return [];
  const documents = req.documents.slice(0, RERANK_MAX_DOCUMENTS).map((d) => d.slice(0, RERANK_MAX_DOC_CHARS));
  const topN = Math.min(documents.length, Math.max(1, req.topN ?? documents.length));
  const standard = JSON.stringify({ model: req.model, query: req.query, documents, top_n: topN, return_documents: false });
  const common = { json: true, raw: true, timeoutMs: req.timeoutMs ?? RERANK_TIMEOUT_MS, signal: req.signal, what: "重排序" } as const;
  const urls = rerankEndpoints(cfg.baseUrl);
  let last: { status: number; body: string } | null = null;
  for (const url of urls) {
    let res = await capabilityFetch(cfg, url, { ...common, body: standard });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      // TEI 的请求体字段是 texts：校验失败时换成 TEI 格式重试一次
      if ((res.status === 400 || res.status === 422) && /texts/i.test(body)) {
        res = await capabilityFetch(cfg, url, { ...common, body: JSON.stringify({ query: req.query, texts: documents, raw_scores: false, return_text: false }) });
        if (!res.ok) {
          last = { status: res.status, body: await res.text().catch(() => "") };
          continue;
        }
      } else {
        last = { status: res.status, body };
        if (res.status === 404 || res.status === 405) continue;
        break;
      }
    }
    const json = await res.json().catch(() => null);
    return parseRerankResponse(json, documents.length).slice(0, topN);
  }
  throw capabilityHttpError(cfg, "重排序", last?.status ?? 404, last?.body ?? "");
}
