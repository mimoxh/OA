import { maxTokensProblem, modelLimits, openAiMaxTokensKey } from "./model-limits";
import { AI_PROVIDER_DEFAULT_BASE_URL, HERMES_DEFAULT_MODEL, HERMES_DEFAULT_PORT, type AiProviderKind } from "./shared";
import { assertAiUrlAllowed, joinAiUrl, type AiEndpointPath } from "./url";

/**
 * 模型服务客户端：OpenAI 兼容（含 Hermes API Server）、Anthropic Messages、Google Gemini（generateContent）。
 * 运行时统一使用 OpenAI 风格的消息与工具调用结构（AiChatMessage / AiToolCall），各协议在这里双向转换。
 */

/** 发起请求所需的模型服务配置（apiKey 为已解密的明文，只在内存中使用） */
export type AiEndpointConfig = {
  kind: AiProviderKind | string;
  baseUrl: string;
  apiKey: string | null;
  allowPrivateNetwork: boolean;
};

/** thoughtSignature：Gemini 思考模型的函数调用签名，下一轮必须原样带回 */
export type AiToolCall = { id: string; type: "function"; function: { name: string; arguments: string }; thoughtSignature?: string };

export type AiChatMessage =
  | { role: "system" | "user"; content: string }
  | { role: "assistant"; content: string | null; tool_calls?: AiToolCall[] }
  | { role: "tool"; content: string; tool_call_id: string };

export type AiToolSpec = {
  type: "function";
  function: { name: string; description: string; parameters: Record<string, unknown> };
};

/** 服务返回的 token 用量；没返回的一项为 null，不估算 */
export type AiUsage = { inputTokens: number | null; outputTokens: number | null };

export type AiChatResult = {
  content: string;
  toolCalls: AiToolCall[];
  /** 统一为 OpenAI 的取值：stop / length / tool_calls / content_filter */
  finishReason: string | null;
  /** 服务端是否以 SSE 流式返回（否则为 JSON 回退） */
  streamed: boolean;
  /** 服务没有返回用量时不存在（多数 OpenAI 兼容服务流式返回时不带用量） */
  usage?: AiUsage;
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
export const ANTHROPIC_VERSION = "2023-06-01";
/** Anthropic 必须带 max_tokens，请求没有指定时用它 */
const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096;

const isHermes = (kind: string) => kind === "HERMES";

const SERVICE_NAME: Record<string, string> = { HERMES: "Hermes", ANTHROPIC: "Anthropic", GEMINI: "Gemini" };
const serviceName = (kind: string) => SERVICE_NAME[kind] ?? "模型服务";

function errCode(e: unknown): string | null {
  const err = e as { code?: string; cause?: { code?: string; errors?: { code?: string }[] }; name?: string };
  return err?.cause?.code ?? err?.cause?.errors?.[0]?.code ?? err?.code ?? (err?.name === "TimeoutError" ? "ETIMEDOUT" : null);
}

/** 从各家的错误响应体里取出可读的错误信息 */
function errorBodyMessage(body: string): string {
  try {
    const v = JSON.parse(body) as { error?: { message?: unknown } | string; message?: unknown };
    const m = typeof v.error === "string" ? v.error : (v.error?.message ?? v.message);
    if (typeof m === "string" && m.trim()) return m.trim();
  } catch {}
  return body;
}

/** 把网络错误 / HTTP 状态翻译为可操作的中文提示（不含 API Key） */
export function diagnoseAiError(kind: string, e: unknown, status: number | null = null, body = ""): string {
  const hermes = isHermes(kind);
  const who = serviceName(kind);
  if (status !== null) {
    // Gemini 的 Key 无效返回 400 API_KEY_INVALID
    const badGeminiKey = kind === "GEMINI" && status === 400 && /API_KEY_INVALID|API key not valid/i.test(body);
    if (status === 401 || status === 403 || badGeminiKey) {
      if (hermes) {
        return `Hermes 拒绝了请求（${status}）：API Key 不正确或缺失。请填写与 Hermes 配置中 API_SERVER_KEY 相同的值；若 Hermes 未设置 API_SERVER_KEY 则留空`;
      }
      return `${who}拒绝了请求（${status}）：API Key 无效或没有该模型的权限`;
    }
    if (status === 404) {
      const example = hermes ? `http://服务器IP:${HERMES_DEFAULT_PORT}` : (AI_PROVIDER_DEFAULT_BASE_URL[kind as keyof typeof AI_PROVIDER_DEFAULT_BASE_URL] ?? "https://api.example.com");
      const model = kind === "ANTHROPIC" || kind === "GEMINI" ? "；也可能是模型名称不存在" : "";
      return `${who}接口不存在（404）：请填写服务根地址，例如 ${example}（无需带 /v1）${hermes ? "，并确认 Hermes 已设置 API_SERVER_ENABLED=true" : ""}${model}`;
    }
    if (status === 429) return `${who}限流（429），请稍后重试`;
    if (status === 529 || status === 503) return `${who}暂时过载（${status}），请稍后重试`;
    const snippet = errorBodyMessage(body).replace(/\s+/g, " ").trim().slice(0, 200);
    return `${who}返回 HTTP ${status}${snippet ? `：${snippet}` : ""}`;
  }
  const code = errCode(e);
  if (code === "ECONNREFUSED") {
    return hermes
      ? `无法连接到 Hermes（连接被拒绝）。请确认 Hermes Agent 已启动并开启 API Server：设置 API_SERVER_ENABLED=true，默认端口 ${HERMES_DEFAULT_PORT}；1Panel 部署时需映射 / 放行 ${HERMES_DEFAULT_PORT} 端口，OA 在容器内时不要填 127.0.0.1，改用宿主机内网 IP 或同一容器网络中的服务名`
      : `无法连接到${who}（连接被拒绝），请检查地址与端口`;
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

type FetchOpts = {
  method?: string;
  body?: unknown;
  timeoutMs: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
  /** true：不把 4xx / 5xx 当成异常抛出（探测 profile 是否存在、是否缺 Key 时需要状态码） */
  raw?: boolean;
};

/** 各协议的鉴权头：OpenAI 兼容用 Bearer，Anthropic 用 x-api-key + anthropic-version，Gemini 用 x-goog-api-key */
function authHeaders(cfg: AiEndpointConfig): Record<string, string> {
  if (cfg.kind === "ANTHROPIC") return { "anthropic-version": ANTHROPIC_VERSION, ...(cfg.apiKey ? { "x-api-key": cfg.apiKey } : {}) };
  if (cfg.kind === "GEMINI") return cfg.apiKey ? { "x-goog-api-key": cfg.apiKey } : {};
  return cfg.apiKey ? { Authorization: `Bearer ${cfg.apiKey}` } : {};
}

async function aiFetch(cfg: AiEndpointConfig, path: AiEndpointPath | string, opts: FetchOpts): Promise<Response> {
  const url = joinAiUrl(cfg.baseUrl, path);
  await assertAiUrlAllowed(url, { allowPrivate: cfg.allowPrivateNetwork });
  const headers: Record<string, string> = { Accept: "application/json, text/event-stream", ...(opts.headers ?? {}), ...authHeaders(cfg) };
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
    if (opts.raw) return res;
    const body = await res.text().catch(() => "");
    throw new AiServiceError(diagnoseAiError(cfg.kind, null, res.status, body), res.status);
  }
  return res;
}

/** 探测结果：不抛异常，保留 HTTP 状态码（401 = 该 profile 需要自己的 Key，404 = profile 未被网关服务） */
export type ServiceProbe = { ok: boolean; status: number | null; json: unknown; error: string | null };

export async function probeServiceJson(cfg: AiEndpointConfig, path: string, timeoutMs = TEST_TIMEOUT_MS): Promise<ServiceProbe> {
  try {
    const res = await aiFetch(cfg, path, { timeoutMs, raw: true });
    const text = await res.text().catch(() => "");
    let json: unknown = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}
    return { ok: res.ok, status: res.status, json, error: res.ok ? null : diagnoseAiError(cfg.kind, null, res.status, text) };
  } catch (e) {
    return { ok: false, status: null, json: null, error: e instanceof Error ? e.message : String(e) };
  }
}

const uniq = (ids: unknown[]) => [...new Set(ids.filter((x): x is string => typeof x === "string" && !!x.trim()))];

export async function listAiModels(cfg: AiEndpointConfig, timeoutMs = TEST_TIMEOUT_MS): Promise<string[]> {
  if (cfg.kind === "GEMINI") {
    const res = await aiFetch(cfg, "/v1beta/models?pageSize=1000", { timeoutMs });
    const json = (await res.json().catch(() => null)) as { models?: { name?: unknown; supportedGenerationMethods?: unknown }[] } | null;
    // 只保留可用于对话的模型（排除 embedding 等）；名称去掉 models/ 前缀
    return uniq(
      (json?.models ?? [])
        .filter((m) => !Array.isArray(m?.supportedGenerationMethods) || m.supportedGenerationMethods.includes("generateContent"))
        .map((m) => (typeof m?.name === "string" ? m.name.replace(/^models\//, "") : null)),
    );
  }
  const res = await aiFetch(cfg, "/v1/models", { timeoutMs });
  const json = (await res.json().catch(() => null)) as { data?: { id?: unknown }[] } | null;
  return uniq((json?.data ?? []).map((m) => m?.id));
}

export type AiConnectionResult = {
  ok: boolean;
  message: string;
  models: string[];
  latencyMs: number;
  /** Hermes /health 探测结果；null 表示未探测或不可用 */
  health: string | null;
};

/** 测试连接：Hermes 先探测 /health（可选），再拉取模型列表；其他协议直接拉取模型列表（同时验证 API Key） */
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
    return {
      ok: true,
      message: `连接成功：${serviceName(cfg.kind)}可用，发现 ${models.length} 个模型${health ? `（health: ${health}）` : ""}`,
      models,
      latencyMs: Date.now() - started,
      health,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return { ok: false, message, models: [], latencyMs: Date.now() - started, health };
  }
}

export type ChatRequest = {
  model: string;
  messages: AiChatMessage[];
  tools?: AiToolSpec[];
  /** 不接受自定义温度的模型（model-limits.ts）会忽略它 */
  temperature?: number | null;
  /** 输出上限；不填时 Anthropic 为 4096，其他服务用自己的默认值。超过模型已知的上限时不发请求，直接报错 */
  maxTokens?: number;
  /** 额外请求头（如 Hermes 会话头） */
  headers?: Record<string, string>;
  signal?: AbortSignal;
  timeoutMs?: number;
  onDelta?: (text: string) => void;
  /** 流式返回途中服务报告的用量，可能多次、以最后一次为准；请求中断时靠它得到已知的部分 */
  onUsage?: (usage: AiUsage) => void;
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

/** 逐个读取 SSE 事件；handle 返回 true 时停止读取。结束（或中途取消）时释放连接 */
async function readSse(body: ReadableStream<Uint8Array>, handle: (event: string, data: string) => boolean | void): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let done = false;
  const dispatch = (raw: string) => {
    const lines = raw.split(/\r?\n/);
    const event = lines.find((l) => l.startsWith("event:"))?.slice(6).trim() ?? "";
    const data = lines
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (data && handle(event, data)) done = true;
  };
  try {
    while (!done) {
      const { value, done: end } = await reader.read();
      if (end) break;
      buffer += decoder.decode(value, { stream: true });
      let idx: number;
      while (!done && (idx = buffer.search(/\r?\n\r?\n/)) >= 0) {
        const sep = buffer.slice(idx).match(/^\r?\n\r?\n/)![0].length;
        dispatch(buffer.slice(0, idx));
        buffer = buffer.slice(idx + sep);
      }
    }
    if (!done && buffer.trim()) dispatch(buffer);
  } finally {
    reader.cancel().catch(() => undefined);
  }
}

const isSse = (res: Response) => (res.headers.get("content-type") ?? "").includes("text/event-stream") && !!res.body;

function finalizeToolCalls(list: AiToolCall[]): AiToolCall[] {
  return list.filter(Boolean).filter((c) => c.function.name).map((c, i) => ({ ...c, id: c.id || `call_${i}` }));
}

const tokenCount = (v: unknown) => (typeof v === "number" && Number.isInteger(v) && v >= 0 ? v : null);

/** 展开进结果；两项都没有时不产生 usage 字段 */
function usageField(input: unknown, output: unknown): Pick<AiChatResult, "usage"> {
  const usage = { inputTokens: tokenCount(input), outputTokens: tokenCount(output) };
  return usage.inputTokens === null && usage.outputTokens === null ? {} : { usage };
}

/** 模型服务按协议分发；中途被 signal 取消时抛出 AbortError，调用方保留已收到的内容 */
export async function streamChatCompletion(cfg: AiEndpointConfig, req: ChatRequest): Promise<AiChatResult> {
  const problem = req.maxTokens === undefined ? null : maxTokensProblem(req.model, req.maxTokens);
  if (problem) throw new AiServiceError(problem);
  if (cfg.kind === "ANTHROPIC") return streamAnthropic(cfg, req);
  if (cfg.kind === "GEMINI") return streamGemini(cfg, req);
  return streamOpenAi(cfg, req);
}

/** 实际要发送的温度；没设置或模型不接受时为 null */
const temperatureOf = (req: ChatRequest) => (typeof req.temperature === "number" && modelLimits(req.model).temperature ? req.temperature : null);

// ── OpenAI 兼容（含 Hermes） ──

type OpenAiUsage = { prompt_tokens?: unknown; completion_tokens?: unknown };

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

/** /v1/chat/completions：请求 SSE 流式返回，服务端不支持流式（返回 JSON）时自动回退 */
async function streamOpenAi(cfg: AiEndpointConfig, req: ChatRequest): Promise<AiChatResult> {
  const body: Record<string, unknown> = { model: req.model, messages: req.messages.map(stripProviderMeta), stream: true };
  if (req.tools?.length) body.tools = req.tools;
  const temperature = temperatureOf(req);
  if (temperature !== null) body.temperature = temperature;
  if (req.maxTokens !== undefined) body[openAiMaxTokensKey(req.model)] = req.maxTokens;
  const res = await aiFetch(cfg, "/v1/chat/completions", {
    method: "POST",
    body,
    headers: req.headers,
    signal: req.signal,
    timeoutMs: req.timeoutMs ?? CHAT_TIMEOUT_MS,
  });
  if (!isSse(res)) {
    const json = (await res.json().catch(() => null)) as {
      choices?: { message?: { content?: string | null; tool_calls?: AiToolCall[] }; finish_reason?: string | null }[];
      usage?: OpenAiUsage | null;
      error?: { message?: string };
    } | null;
    if (!json?.choices?.length) throw new AiServiceError(json?.error?.message ? `模型服务返回错误：${json.error.message}` : "模型服务返回了无法识别的内容");
    const choice = json.choices[0];
    const content = choice.message?.content ?? "";
    if (content) req.onDelta?.(content);
    return { content, toolCalls: finalizeToolCalls(choice.message?.tool_calls ?? []), finishReason: choice.finish_reason ?? null, streamed: false, ...usageField(json.usage?.prompt_tokens, json.usage?.completion_tokens) };
  }

  let content = "";
  let finishReason: string | null = null;
  let usage: OpenAiUsage | null = null;
  const toolCalls: AiToolCall[] = [];
  await readSse(res.body!, (event, data) => {
    // Hermes 的自定义事件不是 chat.completion.chunk，不能按增量解析
    if (event.startsWith("hermes.")) {
      if (event === "hermes.tool.progress") {
        const p = parseToolProgress(data);
        if (p) req.onToolProgress?.(p);
      }
      return;
    }
    if (data === "[DONE]") return true;
    let chunk: {
      choices?: { delta?: { content?: string | null; tool_calls?: DeltaToolCall[] }; finish_reason?: string | null }[];
      usage?: OpenAiUsage | null;
      error?: { message?: string };
    };
    try {
      chunk = JSON.parse(data);
    } catch {
      return;
    }
    if (chunk.error?.message) throw new AiServiceError(`模型服务返回错误：${chunk.error.message}`);
    // 用量通常在最后一个 choices 为空的片段里
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    const delta = choice.delta?.content;
    if (delta) {
      content += delta;
      req.onDelta?.(delta);
    }
    mergeToolDeltas(toolCalls, choice.delta?.tool_calls);
    if (choice.finish_reason) finishReason = choice.finish_reason;
  });
  const { prompt_tokens, completion_tokens } = (usage ?? {}) as OpenAiUsage;
  return { content, toolCalls: finalizeToolCalls(toolCalls), finishReason, streamed: true, ...usageField(prompt_tokens, completion_tokens) };
}

/** thoughtSignature 只对 Gemini 有意义，不发给其他协议 */
function stripProviderMeta(m: AiChatMessage): AiChatMessage {
  if (m.role !== "assistant" || !m.tool_calls?.some((c) => c.thoughtSignature)) return m;
  return { ...m, tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: c.type, function: c.function })) };
}

function parseArgs(json: string): Record<string, unknown> {
  try {
    const v = json.trim() ? JSON.parse(json) : {};
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const systemText = (messages: AiChatMessage[]) =>
  messages
    .filter((m) => m.role === "system")
    .map((m) => m.content as string)
    .filter((s) => s.trim())
    .join("\n\n");

// ── Anthropic Messages API ──

type AnthropicBlock =
  | { type: "text"; text: string }
  | { type: "tool_use"; id: string; name: string; input: Record<string, unknown> }
  | { type: "tool_result"; tool_use_id: string; content: string; is_error?: boolean };
type AnthropicMessage = { role: "user" | "assistant"; content: AnthropicBlock[] };

/** OpenAI 风格消息 → Anthropic：system 单独传；工具结果作为 user 消息里的 tool_result 块；相邻同角色消息合并 */
export function toAnthropicMessages(messages: AiChatMessage[]): { system: string; messages: AnthropicMessage[] } {
  const out: AnthropicMessage[] = [];
  const add = (role: AnthropicMessage["role"], blocks: AnthropicBlock[]) => {
    if (!blocks.length) return;
    const last = out.at(-1);
    if (last && last.role === role) last.content.push(...blocks);
    else out.push({ role, content: blocks });
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") add("user", m.content ? [{ type: "text", text: m.content }] : []);
    else if (m.role === "tool") add("user", [{ type: "tool_result", tool_use_id: m.tool_call_id, content: m.content }]);
    else if (m.role === "assistant") {
      const blocks: AnthropicBlock[] = m.content ? [{ type: "text", text: m.content }] : [];
      for (const c of m.tool_calls ?? []) blocks.push({ type: "tool_use", id: c.id, name: c.function.name, input: parseArgs(c.function.arguments) });
      add("assistant", blocks);
    }
  }
  // 对话必须以 user 开头：截断的历史里开头的机器人回复丢弃
  while (out.length && out[0].role !== "user") out.shift();
  return { system: systemText(messages), messages: out };
}

const ANTHROPIC_STOP: Record<string, string> = { end_turn: "stop", stop_sequence: "stop", max_tokens: "length", tool_use: "tool_calls", refusal: "content_filter" };
const mapAnthropicStop = (r: unknown) => (typeof r === "string" ? (ANTHROPIC_STOP[r] ?? r) : null);

type AnthropicUsage = { input_tokens?: unknown; cache_creation_input_tokens?: unknown; cache_read_input_tokens?: unknown; output_tokens?: unknown };

/** input_tokens 不含缓存命中与写入的部分，要加回来 */
function anthropicInput(u: AnthropicUsage | null | undefined): number | null {
  const input = tokenCount(u?.input_tokens);
  return input === null ? null : input + (tokenCount(u?.cache_creation_input_tokens) ?? 0) + (tokenCount(u?.cache_read_input_tokens) ?? 0);
}

async function streamAnthropic(cfg: AiEndpointConfig, req: ChatRequest): Promise<AiChatResult> {
  const { system, messages } = toAnthropicMessages(req.messages);
  const body: Record<string, unknown> = { model: req.model, max_tokens: req.maxTokens ?? ANTHROPIC_DEFAULT_MAX_TOKENS, messages, stream: true };
  if (system) body.system = system;
  if (req.tools?.length) body.tools = req.tools.map((t) => ({ name: t.function.name, description: t.function.description, input_schema: t.function.parameters }));
  // Anthropic 的温度范围是 0–1
  const temperature = temperatureOf(req);
  if (temperature !== null) body.temperature = Math.min(1, Math.max(0, temperature));
  const res = await aiFetch(cfg, "/v1/messages", { method: "POST", body, headers: req.headers, signal: req.signal, timeoutMs: req.timeoutMs ?? CHAT_TIMEOUT_MS });

  if (!isSse(res)) {
    const json = (await res.json().catch(() => null)) as { content?: AnthropicBlock[]; stop_reason?: string; usage?: AnthropicUsage; error?: { message?: string } } | null;
    if (!json?.content) throw new AiServiceError(json?.error?.message ? `Anthropic 返回错误：${json.error.message}` : "Anthropic 返回了无法识别的内容");
    const content = json.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("");
    if (content) req.onDelta?.(content);
    const toolCalls = json.content.flatMap((b) =>
      b.type === "tool_use" ? [{ id: b.id, type: "function" as const, function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) } }] : [],
    );
    return { content, toolCalls: finalizeToolCalls(toolCalls), finishReason: mapAnthropicStop(json.stop_reason), streamed: false, ...usageField(anthropicInput(json.usage), json.usage?.output_tokens) };
  }

  let content = "";
  let finishReason: string | null = null;
  let inputTokens: number | null = null;
  let outputTokens: unknown;
  // 按 content block 的 index 累积 tool_use 的 input_json_delta
  const blocks = new Map<number, AiToolCall>();
  await readSse(res.body!, (_event, data) => {
    let ev: {
      type?: string;
      index?: number;
      content_block?: { type?: string; id?: string; name?: string; text?: string };
      delta?: { type?: string; text?: string; partial_json?: string; stop_reason?: string };
      message?: { usage?: AnthropicUsage };
      usage?: AnthropicUsage;
      error?: { type?: string; message?: string };
    };
    try {
      ev = JSON.parse(data);
    } catch {
      return;
    }
    switch (ev.type) {
      case "message_start":
        // 这里的 output_tokens 只是开头的占位值，总量以 message_delta 为准
        inputTokens = anthropicInput(ev.message?.usage);
        if (inputTokens !== null) req.onUsage?.({ inputTokens, outputTokens: null });
        return;
      case "content_block_start":
        if (ev.content_block?.type === "tool_use" && typeof ev.index === "number") {
          blocks.set(ev.index, { id: ev.content_block.id ?? "", type: "function", function: { name: ev.content_block.name ?? "", arguments: "" } });
        } else if (ev.content_block?.type === "text" && ev.content_block.text) {
          content += ev.content_block.text;
          req.onDelta?.(ev.content_block.text);
        }
        return;
      case "content_block_delta":
        if (ev.delta?.type === "text_delta" && ev.delta.text) {
          content += ev.delta.text;
          req.onDelta?.(ev.delta.text);
        } else if (ev.delta?.type === "input_json_delta" && typeof ev.index === "number") {
          const b = blocks.get(ev.index);
          if (b) b.function.arguments += ev.delta.partial_json ?? "";
        }
        return;
      case "message_delta":
        if (ev.delta?.stop_reason) finishReason = mapAnthropicStop(ev.delta.stop_reason);
        inputTokens = anthropicInput(ev.usage) ?? inputTokens;
        outputTokens = ev.usage?.output_tokens ?? outputTokens;
        return;
      case "message_stop":
        return true;
      case "error":
        throw new AiServiceError(`Anthropic 返回错误：${ev.error?.message ?? ev.error?.type ?? "未知错误"}`, null, ev.error?.type ?? null);
    }
  });
  const toolCalls = [...blocks.entries()].sort((a, b) => a[0] - b[0]).map(([, c]) => c);
  return { content, toolCalls: finalizeToolCalls(toolCalls), finishReason, streamed: true, ...usageField(inputTokens, outputTokens) };
}

// ── Google Gemini（generateContent / streamGenerateContent） ──

type GeminiPart = {
  text?: string;
  thought?: boolean;
  thoughtSignature?: string;
  functionCall?: { id?: string; name: string; args?: Record<string, unknown> };
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
};
type GeminiContent = { role: "user" | "model"; parts: GeminiPart[] };

const GEMINI_SCHEMA_KEYS = new Set(["type", "format", "description", "nullable", "enum", "items", "properties", "required", "minimum", "maximum", "minItems", "maxItems"]);

/**
 * JSON Schema → Gemini Schema（OpenAPI 子集）：去掉不支持的字段（如 additionalProperties）；
 * Gemini 不接受没有 properties 的 object，这类参数改为 JSON 字符串（工具层会解析）。
 */
export function toGeminiSchema(schema: unknown): Record<string, unknown> {
  if (!schema || typeof schema !== "object") return { type: "STRING" };
  const s = schema as Record<string, unknown>;
  if (s.type === "object" && (!s.properties || !Object.keys(s.properties as object).length)) {
    return { type: "STRING", description: `${typeof s.description === "string" ? s.description + "；" : ""}以 JSON 对象字符串填写` };
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (!GEMINI_SCHEMA_KEYS.has(k)) continue;
    if (k === "type" && typeof v === "string") out.type = v.toUpperCase();
    else if (k === "properties" && v && typeof v === "object") out.properties = Object.fromEntries(Object.entries(v).map(([pk, pv]) => [pk, toGeminiSchema(pv)]));
    else if (k === "items") out.items = toGeminiSchema(v);
    else out[k] = v;
  }
  return out;
}

function toolResponseObject(content: string): Record<string, unknown> {
  try {
    const v = JSON.parse(content);
    if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
    return { result: v };
  } catch {
    return { result: content };
  }
}

/** Gemini 没给 functionCall.id 时由 OA 生成的占位 id：不回传给 Gemini */
const GEMINI_LOCAL_ID = "oa_call_";
const geminiCallId = (id: string) => (id && !id.startsWith(GEMINI_LOCAL_ID) ? { id } : {});

/** OpenAI 风格消息 → Gemini contents：assistant → model；工具结果是 user 角色的 functionResponse（按调用 id 找回函数名） */
export function toGeminiContents(messages: AiChatMessage[]): { system: string; contents: GeminiContent[] } {
  const out: GeminiContent[] = [];
  const names = new Map<string, string>();
  const add = (role: GeminiContent["role"], parts: GeminiPart[]) => {
    if (!parts.length) return;
    const last = out.at(-1);
    if (last && last.role === role) last.parts.push(...parts);
    else out.push({ role, parts });
  };
  for (const m of messages) {
    if (m.role === "system") continue;
    if (m.role === "user") add("user", m.content ? [{ text: m.content }] : []);
    else if (m.role === "tool") {
      add("user", [{ functionResponse: { ...geminiCallId(m.tool_call_id), name: names.get(m.tool_call_id) ?? "tool", response: toolResponseObject(m.content) } }]);
    } else if (m.role === "assistant") {
      const parts: GeminiPart[] = m.content ? [{ text: m.content }] : [];
      for (const c of m.tool_calls ?? []) {
        names.set(c.id, c.function.name);
        parts.push({
          functionCall: { ...geminiCallId(c.id), name: c.function.name, args: parseArgs(c.function.arguments) },
          ...(c.thoughtSignature ? { thoughtSignature: c.thoughtSignature } : {}),
        });
      }
      add("model", parts);
    }
  }
  while (out.length && out[0].role !== "user") out.shift();
  return { system: systemText(messages), contents: out };
}

type GeminiResponse = {
  candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: { promptTokenCount?: unknown; candidatesTokenCount?: unknown; thoughtsTokenCount?: unknown };
  error?: { message?: string; status?: string };
};

const GEMINI_STOP: Record<string, string> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  SPII: "content_filter",
};

const geminiModelPath = (model: string) => encodeURIComponent(model.replace(/^models\//, ""));

async function streamGemini(cfg: AiEndpointConfig, req: ChatRequest): Promise<AiChatResult> {
  const { system, contents } = toGeminiContents(req.messages);
  const body: Record<string, unknown> = { contents };
  if (system) body.systemInstruction = { parts: [{ text: system }] };
  if (req.tools?.length) {
    body.tools = [{ functionDeclarations: req.tools.map((t) => ({ name: t.function.name, description: t.function.description, parameters: toGeminiSchema(t.function.parameters) })) }];
  }
  const temperature = temperatureOf(req);
  if (temperature !== null || req.maxTokens !== undefined) {
    body.generationConfig = { ...(temperature !== null ? { temperature } : {}), ...(req.maxTokens !== undefined ? { maxOutputTokens: req.maxTokens } : {}) };
  }
  const res = await aiFetch(cfg, `/v1beta/models/${geminiModelPath(req.model)}:streamGenerateContent?alt=sse`, {
    method: "POST",
    body,
    headers: req.headers,
    signal: req.signal,
    timeoutMs: req.timeoutMs ?? CHAT_TIMEOUT_MS,
  });

  let content = "";
  let finishReason: string | null = null;
  const toolCalls: AiToolCall[] = [];
  let usage: GeminiResponse["usageMetadata"];
  const handle = (chunk: GeminiResponse) => {
    // 每个片段带的是到目前为止的累计值
    usage = chunk.usageMetadata ?? usage;
    if (chunk.error?.message) throw new AiServiceError(`Gemini 返回错误：${chunk.error.message}`, null, chunk.error.status ?? null);
    if (chunk.promptFeedback?.blockReason) throw new AiServiceError(`Gemini 拒绝了该请求（${chunk.promptFeedback.blockReason}）`, null, "content_filter");
    const cand = chunk.candidates?.[0];
    for (const part of cand?.content?.parts ?? []) {
      if (part.functionCall?.name) {
        toolCalls.push({
          id: part.functionCall.id || `${GEMINI_LOCAL_ID}${toolCalls.length}`,
          type: "function",
          function: { name: part.functionCall.name, arguments: JSON.stringify(part.functionCall.args ?? {}) },
          ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
        });
      } else if (part.text && !part.thought) {
        content += part.text;
        req.onDelta?.(part.text);
      }
    }
    if (cand?.finishReason) finishReason = GEMINI_STOP[cand.finishReason] ?? cand.finishReason.toLowerCase();
  };

  let streamed = true;
  if (isSse(res)) {
    await readSse(res.body!, (_event, data) => {
      let chunk: GeminiResponse;
      try {
        chunk = JSON.parse(data);
      } catch {
        return;
      }
      handle(chunk);
    });
  } else {
    // 不带 alt=sse 的网关会返回 JSON 数组（或单个对象）
    streamed = false;
    const json = (await res.json().catch(() => null)) as GeminiResponse | GeminiResponse[] | null;
    if (!json) throw new AiServiceError("Gemini 返回了无法识别的内容");
    for (const chunk of Array.isArray(json) ? json : [json]) handle(chunk);
  }
  if (toolCalls.length && (finishReason === "stop" || !finishReason)) finishReason = "tool_calls";
  // candidatesTokenCount 不含思考部分
  const candidates = tokenCount(usage?.candidatesTokenCount);
  const output = candidates === null ? null : candidates + (tokenCount(usage?.thoughtsTokenCount) ?? 0);
  return { content, toolCalls: finalizeToolCalls(toolCalls), finishReason, streamed, ...usageField(usage?.promptTokenCount, output) };
}
