/**
 * 语音识别 / 嵌入 / 重排序接口共用的请求封装：与对话请求相同的出站安全策略（DNS 校验、内网放行开关、
 * 云元数据与链路本地地址始终拦截、不跟随重定向），鉴权统一使用 OpenAI 风格的 Bearer。
 */
import { AiServiceError, diagnoseAiError, type AiEndpointConfig } from "./client";
import { assertAiUrlAllowed, normalizeAiBaseUrl } from "./url";
import type { ResolveHost } from "@/lib/im/webhook-crypto";
import { parseUrlBounded } from "@/lib/url/bounded";

export type CapabilityPath = "audio/transcriptions" | "chat/completions" | "embeddings" | "rerank";

/** 标准友好的客户端 User-Agent，避免部分 API 网关安全策略拦截 Node 默认的 `node` UA */
export const CAPABILITY_USER_AGENT = "OA-Suite/1.0";

/**
 * 拼接能力接口地址：根地址已经以版本段结尾（Cohere `/v2`、智谱 `/api/paas/v4` 等）时直接拼接，否则补 `/v1`。
 * 用户粘贴的 `…/v1` 会先被 normalizeAiBaseUrl 去掉，因此不会拼出 `/v1/v1/rerank`。
 */
export function capabilityEndpoint(baseUrl: string, path: CapabilityPath): string {
  const base = normalizeAiBaseUrl(baseUrl);
  return /\/v\d+$/i.test(parseUrlBounded(base)?.pathname ?? "") ? `${base}/${path}` : `${base}/v1/${path}`;
}

export type CapabilityFetchOpts = {
  body: BodyInit;
  /** body 是 JSON 字符串时设置 Content-Type；multipart 由 fetch 自动带 boundary */
  json?: boolean;
  /** 附加请求头 */
  headers?: Record<string, string>;
  timeoutMs: number;
  signal?: AbortSignal;
  /** true：4xx / 5xx 不抛异常（需要根据状态码决定是否换一种请求格式重试） */
  raw?: boolean;
  /** 用于错误提示，例如「语音识别」 */
  what: string;
  /** 可选自定义 DNS 解析（供离线单测验证域名校验） */
  resolve?: ResolveHost;
  /** 可选自定义 fetch（供离线单测拦截请求） */
  fetchImpl?: typeof fetch;
};

function errorCode(e: unknown): string | null {
  const err = e as { code?: string; cause?: { code?: string }; name?: string };
  return err?.cause?.code ?? err?.code ?? (err?.name === "TimeoutError" ? "ETIMEDOUT" : null);
}

/** 从上游错误响应体（JSON / 纯文本 / HTML 页面）提取单行可读摘要，过滤 HTML 标签 */
export function extractUpstreamErrorSummary(body: string, maxLen = 200): string {
  const raw = body.trim();
  if (!raw) return "";
  let text = "";
  try {
    const v = JSON.parse(raw) as {
      error?: { message?: unknown; msg?: unknown; detail?: unknown } | string;
      message?: unknown;
      msg?: unknown;
      detail?: unknown;
      err_msg?: unknown;
    };
    const err = v?.error;
    const candidate =
      typeof err === "string"
        ? err
        : (err?.message ?? err?.msg ?? err?.detail ?? v?.message ?? v?.msg ?? v?.detail ?? v?.err_msg);
    if (typeof candidate === "string" && candidate.trim()) text = candidate;
  } catch {}
  if (!text) text = raw;
  return text
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLen);
}

export function capabilityHttpError(cfg: AiEndpointConfig, what: string, status: number, body: string): AiServiceError {
  const summary = extractUpstreamErrorSummary(body);
  if (status === 404) {
    const base = `${what}接口不存在（404）：请确认服务地址（例如 https://api.siliconflow.cn/v1，末尾的 /v1 可写可不写）、该服务是否支持${what}接口，以及模型名称是否正确`;
    return new AiServiceError(summary && !/^(?:404\s*)?not\s+found$/i.test(summary) ? `${base}（${summary}）` : base, 404);
  }
  const base = diagnoseAiError(cfg.kind, null, status, summary);
  if (summary && !base.includes(summary)) {
    return new AiServiceError(`${base}（${summary}）`, status);
  }
  return new AiServiceError(base, status);
}

export async function capabilityFetch(cfg: AiEndpointConfig, url: string, opts: CapabilityFetchOpts): Promise<Response> {
  await assertAiUrlAllowed(url, { allowPrivate: cfg.allowPrivateNetwork, resolve: opts.resolve });
  const headers: Record<string, string> = {
    Accept: "application/json, text/plain",
    "User-Agent": CAPABILITY_USER_AGENT,
    ...(opts.headers ?? {}),
  };
  if (opts.json) headers["Content-Type"] = "application/json";
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  const doFetch = opts.fetchImpl ?? fetch;
  let res: Response;
  try {
    res = await doFetch(url, { method: "POST", headers, body: opts.body, signal, redirect: "manual", cache: "no-store" });
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    throw new AiServiceError(diagnoseAiError(cfg.kind, e).replace(/^模型服务/, `${opts.what}服务`), null, errorCode(e));
  }
  if (res.status >= 300 && res.status < 400) {
    throw new AiServiceError(`${opts.what}服务返回重定向（${res.status}），出于安全原因不跟随，请直接填写最终地址`, res.status);
  }
  if (!res.ok && !opts.raw) {
    const body = await res.text().catch(() => "");
    throw capabilityHttpError(cfg, opts.what, res.status, body);
  }
  return res;
}
