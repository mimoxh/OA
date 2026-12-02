import { HERMES_DEFAULT_MODEL, HERMES_DEFAULT_PORT, type AiProviderKind } from "./shared";
import { aiEndpoint, assertAiUrlAllowed, type AiEndpointPath } from "./url";

/** 发起请求所需的模型服务配置（apiKey 为已解密的明文，只在内存中使用） */
export type AiEndpointConfig = {
  kind: AiProviderKind | string;
  baseUrl: string;
  apiKey: string | null;
  allowPrivateNetwork: boolean;
};

export type AiToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export type AiChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: AiToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export type AiToolSpec = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

export type AiChatResult = {
  content: string;
  toolCalls: AiToolCall[];
  finishReason: string | null;
  /** 服务端是否以 SSE 流式返回（否则为 JSON 回退） */
  streamed: boolean;
};

export class AiServiceError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly code: string | null = null,
  ) {
    super(message);
    this.name = "AiServiceError";
  }
}

const TEST_TIMEOUT_MS = 10_000;
export const CHAT_TIMEOUT_MS = 180_000;

const isHermes = (kind: string) => kind === "HERMES";

function errCode(e: unknown): string | null {
  const err = e as { code?: string; cause?: { code?: string; errors?: { code?: string }[] }; name?: string };
  return err?.cause?.code ?? err?.cause?.errors?.[0]?.code ?? err?.code ?? (err?.name === "TimeoutError" ? "ETIMEDOUT" : null);
}

/** 把网络错误 / HTTP 状态翻译为可操作的中文提示（不含 API Key） */
export function diagnoseAiError(kind: string, e: unknown, status: number | null = null, body = ""): string {
  const hermes = isHermes(kind);
  const who = hermes ? "Hermes" : "模型服务";
  if (status !== null) {
    if (status === 401 || status === 403) {
      return hermes
        ? `Hermes 拒绝了请求（${status}）：API Key 不正确或缺失。请填写与 Hermes 配置中 API_SERVER_KEY 相同的值；若 Hermes 未设置 API_SERVER_KEY 则留空`
        : `模型服务拒绝了请求（${status}）：API Key 无效或没有该模型的权限`;
    }
    if (status === 404) {
      return `${who}接口不存在（404）：请填写服务根地址，例如 ${hermes ? `http://服务器IP:${HERMES_DEFAULT_PORT}` : "https://api.example.com"}（无需带 /v1）${
        hermes ? "，并确认 Hermes 已设置 API_SERVER_ENABLED=true" : ""
      }`;
    }
    if (status === 429) return `${who}限流（429），请稍后重试`;
    const snippet = body.replace(/\s+/g, " ").trim().slice(0, 200);
    return `${who}返回 HTTP ${status}${snippet ? `：${snippet}` : ""}`;
  }
  const code = errCode(e);
  if (code === "ECONNREFUSED") {
    return hermes
      ? `无法连接到 Hermes（连接被拒绝）。请确认 Hermes Agent 已启动并开启 API Server：设置 API_SERVER_ENABLED=true，默认端口 ${HERMES_DEFAULT_PORT}；1Panel 部署时需映射 / 放行 ${HERMES_DEFAULT_PORT} 端口，OA 在容器内时不要填 127.0.0.1，改用宿主机内网 IP 或同一容器网络中的服务名`
      : "无法连接到模型服务（连接被拒绝），请检查地址与端口";
  }
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return `${who}域名无法解析，请检查服务地址`;
  if (code === "ETIMEDOUT" || code === "UND_ERR_CONNECT_TIMEOUT" || code === "UND_ERR_HEADERS_TIMEOUT") {
    return `连接${who}超时，请检查网络、防火墙或安全组${hermes ? `是否放行 ${HERMES_DEFAULT_PORT} 端口` : ""}`;
  }
  if (code === "ECONNRESET" || code === "UND_ERR_SOCKET") return `${who}连接被中断，请稍后重试`;
  if (code && /CERT|SSL|TLS/i.test(code)) return `${who} HTTPS 证书校验失败（${code}）`;
  const msg = e instanceof Error ? e.message : String(e);
  return `${who}请求失败：${msg}`;
}

type FetchOpts = { method?: string; body?: unknown; timeoutMs: number; signal?: AbortSignal; headers?: Record<string, string> };

async function aiFetch(cfg: AiEndpointConfig, path: AiEndpointPath, opts: FetchOpts): Promise<Response> {
  const url = aiEndpoint(cfg.baseUrl, path);
  await assertAiUrlAllowed(url, { allowPrivate: cfg.allowPrivateNetwork });
  const headers: Record<string, string> = { Accept: "application/json, text/event-stream", ...(opts.headers ?? {}) };
  if (cfg.apiKey) headers.Authorization = `Bearer ${cfg.apiKey}`;
  if (opts.body !== undefined) headers["Content-Type"] = "application/json";
  const timeout = AbortSignal.timeout(opts.timeoutMs);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? "GET",
      headers,
      body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
      signal,
      // 不跟随重定向：防止被 30x 引到元数据 / 内网地址
      redirect: "manual",
      cache: "no-store",
    });
  } catch (e) {
    if (opts.signal?.aborted) throw e;
    throw new AiServiceError(diagnoseAiError(cfg.kind, e), null, errCode(e));
  }
  if (res.status >= 300 && res.status < 400) {
    throw new AiServiceError(`模型服务返回重定向（${res.status}），出于安全原因不跟随，请直接填写最终地址`, res.status);
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new AiServiceError(diagnoseAiError(cfg.kind, null, res.status, body), res.status);
  }
  return res;
}

export async function listAiModels(cfg: AiEndpointConfig, timeoutMs = TEST_TIMEOUT_MS): Promise<string[]> {
  const res = await aiFetch(cfg, "/v1/models", { timeoutMs });
  const json = (await res.json().catch(() => null)) as { data?: { id?: unknown }[] } | null;
  const ids = (json?.data ?? []).map((m) => m?.id).filter((x): x is string => typeof x === "string" && !!x.trim());
  return [...new Set(ids)];
}

export type AiConnectionResult = {
  ok: boolean;
  message: string;
  models: string[];
  latencyMs: number;
  /** Hermes /health 探测结果；null 表示未探测或不可用 */
  health: string | null;
};

/** 测试连接：Hermes 先探测 /health（可选），再拉取 /v1/models；OpenAI 兼容直接拉取模型列表 */
export async function testAiConnection(cfg: AiEndpointConfig): Promise<AiConnectionResult> {
  const started = Date.now();
  let health: string | null = null;
  if (isHermes(cfg.kind)) {
    try {
      const res = await aiFetch(cfg, "/health", { timeoutMs: TEST_TIMEOUT_MS });
      const body = (await res.json().catch(() => null)) as { status?: unknown } | null;
      health = typeof body?.status === "string" ? body.status : "ok";
    } catch (e) {
      // /health 不存在不影响后续探测；连不上则直接报告
      if (e instanceof AiServiceError && e.status === null) {
        return { ok: false, message: e.message, models: [], latencyMs: Date.now() - started, health: null };
      }
    }
  }
  try {
    let models = await listAiModels(cfg);
    if (!models.length && isHermes(cfg.kind)) models = [HERMES_DEFAULT_MODEL];
    const who = isHermes(cfg.kind) ? "Hermes" : "模型服务";
    return {
      ok: true,
      message: `连接成功：${who}可用，发现 ${models.length} 个模型${health ? `（health: ${health}）` : ""}`,
      models,
      latencyMs: Date.now() - started,
      health,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, message, models: [], latencyMs: Date.now() - started, health };
  }
}

type DeltaToolCall = { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } };

function mergeToolDeltas(acc: AiToolCall[], deltas: DeltaToolCall[] | undefined) {
  for (const d of deltas ?? []) {
    const i = typeof d.index === "number" ? d.index : acc.length;
    const cur = (acc[i] ??= { id: "", type: "function", function: { name: "", arguments: "" } });
    if (d.id) cur.id = d.id;
    if (d.function?.name) cur.function.name += d.function.name;
    if (d.function?.arguments) cur.function.arguments += d.function.arguments;
  }
}

function finalizeToolCalls(list: AiToolCall[]): AiToolCall[] {
  return list.filter(Boolean).filter((c) => c.function.name).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
}

export type ChatRequest = {
  model: string;
  messages: AiChatMessage[];
  tools?: AiToolSpec[];
  temperature?: number | null;
  /** 额外请求头（如 Hermes 会话头） */
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  onDelta?: (text: string) => void;
  /** Hermes API Server 的自定义 SSE 事件 `hermes.tool.progress`（工具开始 / 结束） */
  onToolProgress?: (p: HermesToolProgress) => void;
};

export type HermesToolProgress = { tool: string; emoji: string | null; label: string | null; toolCallId: string | null; status: string | null };

function parseToolProgress(data: string): HermesToolProgress | null {
  try {
    const v = JSON.parse(data) as Record<string, unknown>;
    const str = (x: unknown) => (typeof x === "string" && x ? x : null);
    const tool = str(v.tool) ?? str(v.name);
    if (!tool) return null;
    return { tool, emoji: str(v.emoji), label: str(v.label) ?? str(v.preview), toolCallId: str(v.toolCallId) ?? str(v.tool_call_id), status: str(v.status) };
  } catch {
    return null;
  }
}

/**
 * 调用 /v1/chat/completions：请求 SSE 流式返回，服务端不支持流式（返回 JSON）时自动回退。
 * 中途被 signal 取消时抛出 AbortError，调用方保留已收到的内容。
 */
export async function streamChatCompletion(cfg: AiEndpointConfig, req: ChatRequest): Promise<AiChatResult> {
  const body: Record<string, unknown> = { model: req.model, messages: req.messages, stream: true };
  if (req.tools?.length) body.tools = req.tools;
  if (typeof req.temperature === "number") body.temperature = req.temperature;
  const res = await aiFetch(cfg, "/v1/chat/completions", {
    method: "POST",
    body,
    headers: req.headers,
    signal: req.signal,
    timeoutMs: req.timeoutMs ?? CHAT_TIMEOUT_MS,
  });
  const type = res.headers.get("content-type") ?? "";
  if (!type.includes("text/event-stream") || !res.body) {
    const json = (await res.json().catch(() => null)) as {
      choices?: { message?: { content?: string | null; tool_calls?: AiToolCall[] }; finish_reason?: string | null }[];
      error?: { message?: string };
    } | null;
    if (!json?.choices?.length) throw new AiServiceError(json?.error?.message ? `模型服务返回错误：${json.error.message}` : "模型服务返回了无法识别的内容");
    const choice = json.choices[0];
    const content = choice.message?.content ?? "";
    if (content) req.onDelta?.(content);
    return { content, toolCalls: finalizeToolCalls(choice.message?.tool_calls ?? []), finishReason: choice.finish_reason ?? null, streamed: false };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";
  let finishReason: string | null = null;
  const toolCalls: AiToolCall[] = [];
  let done = false;
  const handleEvent = (raw: string) => {
    const lines = raw.split(/\r?\n/);
    const event = lines.find((l) => l.startsWith("event:"))?.slice(6).trim() ?? "";
    const data = lines
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data) return;
    // Hermes 的自定义事件不是 chat.completion.chunk，不能按增量解析
    if (event.startsWith("hermes.")) {
      if (event === "hermes.tool.progress") {
        const p = parseToolProgress(data);
        if (p) req.onToolProgress?.(p);
      }
      return;
    }
    if (data === "[DONE]") {
      done = true;
      return;
    }
    let chunk: {
      choices?: { delta?: { content?: string | null; tool_calls?: DeltaToolCall[] }; finish_reason?: string | null }[];
      error?: { message?: string };
    };
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk.error?.message) throw new AiServiceError(`模型服务返回错误：${chunk.error.message}`);
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta?.content;
    if (delta) {
      content += delta;
      req.onDelta?.(delta);
    }
    mergeToolDeltas(toolCalls, choice.delta?.tool_calls);
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };
  try {
    while (!done) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while (!done && (idx = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const sep = buffer.slice(idx).match(/^\r?\n\r?\n/)![0].length;
        handleEvent(buffer.slice(0, idx));
        buffer = buffer.slice(idx + sep);
      }
    }
    if (!done && buffer.trim()) handleEvent(buffer);
  } finally {
    reader.cancel().catch(() => undefined);
  }
  return { content, toolCalls: finalizeToolCalls(toolCalls), finishReason, streamed: true };
}
