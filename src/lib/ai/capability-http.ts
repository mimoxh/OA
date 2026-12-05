/**
 * 语音识别 / 嵌入 / 重排序接口共用的请求封装：与对话请求相同的出站安全策略（DNS 校验、内网放行开关、
 * 云元数据与链路本地地址始终拦截、不跟随重定向），鉴权统一使用 OpenAI 风格的 Bearer。
 */
import { AiServiceError, diagnoseAiError, type AiEndpointConfig } from "./client";
import { assertAiUrlAllowed, normalizeAiBaseUrl } from "./url";

export type CapabilityPath = "audio/transcriptions" | "embeddings" | "rerank";

/**
 * 拼接能力接口地址：根地址已经以版本段结尾（Cohere `/v2`、智谱 `/api/paas/v4` 等）时直接拼接，否则补 `/v1`。
 * 用户粘贴的 `…/v1` 会先被 normalizeAiBaseUrl 去掉，因此不会拼出 `/v1/v1/rerank`。
 */
export function capabilityEndpoint(baseUrl: string, path: CapabilityPath): string {
  const base = normalizeAiBaseUrl(baseUrl);
  return /\/v\d+$/i.test(new URL(base).pathname) ? `${base}/${path}` : `${base}/v1/${path}`;
}

type CapabilityFetchOpts = {
  body: BodyInit;
  /** body 是 JSON 字符串时设置 Content-Type；multipart 由 fetch 自动带 boundary */
  json?: boolean;
  timeoutMs: number;
  signal?: AbortSignal;
  /** true：4xx / 5xx 不抛异常（需要根据状态码决定是否换一种请求格式重试） */
  raw?: boolean;
  /** 用于错误提示，例如「语音识别」 */
  what: string;
};

function errorCode(e: unknown): string | null {
  const err = e as { code?: string; cause?: { code?: string }; name?: string };
  return err?.cause?.code ?? err?.code ?? (err?.name === "TimeoutError" ? "ETIMEDOUT" : null);
}

export function capabilityHttpError(cfg: AiEndpointConfig, what: string, status: number, body: string): AiServiceError {
  if (status === 404) {
    return new AiServiceError(`${what}接口不存在（404）：请确认服务地址（例如 https://api.siliconflow.cn/v1，末尾的 /v1 可写可不写）、该服务是否支持${what}接口，以及模型名称是否正确`, 404);
  }
  return new AiServiceError(diagnoseAiError(cfg.kind, null, status, body), status);
}

export async function capabilityFetch(cfg: AiEndpointConfig, url: string, opts: CapabilityFetchOpts): Promise<Response> {
  await assertAiUrlAllowed(url, { allowPrivate: cfg.allowPrivateNetwork });
  const headers: Record<string, string> = { Accept: "application/json, text/plain" };
  if (opts.json) headers["Content-Type"] = "application/json";
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, { method: "POST", headers, body: opts.body, signal, redirect: "manual", cache: "no-store" });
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
