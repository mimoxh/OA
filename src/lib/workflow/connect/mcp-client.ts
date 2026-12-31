/**
 * MCP 客户端：握手、列出工具、调用工具（不依赖 next/*，不读写数据库；登记与鉴权告警见 mcp-servers.ts）。
 * 与 Hermes 接入 OA 用的 /api/ai/mcp 无关。
 *
 * - SDK 只在用到时动态加载，所有请求都走 outbound.ts，凭据在发出前才加上，SDK 接触不到。
 * - 每次操作新建会话，用完或失败都关闭；先试 Streamable HTTP，对方不支持再用旧版 SSE。
 * - 对方返回的名称、描述、错误与结果都不可信：限长、去掉凭据，只作为数据返回，不得拼进系统提示词。
 */
import "server-only";
import { createHash } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parseUrlBounded } from "@/lib/url/bounded";
import { utf8Bytes } from "../core/schema";
import type { McpTransportKind } from "./mcp-shared";
import { WorkflowOutboundError, assertOutboundUrl, createWorkflowFetch, type OutboundErrorCode, type OutboundOptions } from "./outbound";

/** 一次操作的总时限。旧版 SSE 的长连接也受 outbound.ts 的 30 秒限制，再长没有意义 */
const TIMEOUT_MS = 30_000;
/** 每种传输方式建立连接并完成握手的时限 */
const CONNECT_TIMEOUT_MS = 10_000;
const END_SESSION_TIMEOUT_MS = 1_000;
const MAX_TOOLS = 200;
const MAX_PAGES = 20;
const MAX_NAME = 200;
const MAX_DESCRIPTION = 1_000;
const MAX_MESSAGE = 300;
const MAX_SCHEMA_BYTES = 32 * 1024;
const MAX_SCHEMA_DEPTH = 32;
/** 两项合计要小于节点输出的 64 KB 上限 */
const MAX_TEXT_BYTES = 32 * 1024;
const MAX_STRUCTURED_BYTES = 24 * 1024;

export type McpTarget = {
  url: string;
  allowPrivateNetwork: boolean;
  /** 含明文凭据，只在发请求时加上 */
  headers: Record<string, string>;
  /** 对方可能回显的凭据，从返回内容与错误里去掉 */
  secrets: readonly string[];
};

export type McpOptions = { signal?: AbortSignal; timeoutMs?: number; connectTimeoutMs?: number; outbound?: Pick<OutboundOptions, "resolve" | "ca"> };

export type McpToolInfo = { name: string; description: string | null; inputSchema: Record<string, unknown>; schemaHash: string; /** 对方自称只读，不可信，只用于展示 */ readOnlyHint: boolean };
export type McpHandshake = {
  protocolVersion: string;
  transport: McpTransportKind;
  tools: McpToolInfo[];
  /** 名称或定义不合格、重名而略过的工具数 */
  skipped: number;
  /** false：工具太多，没有列完 */
  complete: boolean;
};
export type McpCall = {
  name: string;
  args: Record<string, unknown>;
  /** 登记的定义，与对方现在的不一致就不调用 */
  schemaHash: string;
  /** 有副作用：取消运行时不打断已发出的调用，没等到结果要报告「结果不明」 */
  write: boolean;
};
export type McpCallOutput = { text: string; structured: unknown; truncated: boolean };

export type McpErrorCode = "auth_failed" | "timeout" | "aborted" | "schema_changed" | "tool_missing" | "tool_error" | "failed";

/** message 已脱敏，可以直接展示或保存 */
export class WorkflowMcpError extends Error {
  constructor(
    readonly code: McpErrorCode,
    message: string,
    /** 有副作用的调用已经发出，但不知道对方是否执行 */
    readonly outcomeUnknown = false,
  ) {
    super(message);
    this.name = "WorkflowMcpError";
  }
}

// ───────────── 不可信内容 ─────────────

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

const redact = (text: string, secrets: readonly string[]): string => secrets.reduce((t, s) => (s ? t.replaceAll(s, "••••") : t), text);

function redactDeep(value: unknown, secrets: readonly string[]): unknown {
  if (typeof value === "string") return redact(value, secrets);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, secrets));
  if (isRecord(value)) return Object.fromEntries(Object.entries(value).map(([k, v]) => [redact(k, secrets), redactDeep(v, secrets)]));
  return value;
}

/** 单行展示用：去掉控制字符与改变文字方向的不可见字符 */
function plainLine(text: string, max: number, secrets: readonly string[]): string {
  const line = redact(text, secrets).replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

function clip(text: string, maxBytes: number): string {
  let out = text;
  for (let size = utf8Bytes(JSON.stringify(out)); size > maxBytes; size = utf8Bytes(JSON.stringify(out))) out = out.slice(0, Math.floor((out.length * maxBytes) / size) - 1);
  // 不留半个代理对
  return out.length < text.length ? out.replace(/[\ud800-\udbff]$/, "") : out;
}

function tooDeep(value: unknown, depth = 0): boolean {
  return typeof value === "object" && value !== null && (depth >= MAX_SCHEMA_DEPTH || Object.values(value).some((v) => tooDeep(v, depth + 1)));
}

const sortKeys = (v: unknown): unknown => (Array.isArray(v) ? v.map(sortKeys) : isRecord(v) ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sortKeys(v[k])])) : v);

/** 参数定义的哈希，与键的顺序无关。其余任何改动都算变化，由管理员重新确认 */
export function toolSchemaHash(inputSchema: unknown): string {
  return createHash("sha256").update(JSON.stringify(sortKeys(inputSchema))).digest("hex");
}

/** 名称是调用时的标识，不能截短或改写，不合格的整个略过 */
function readTool(tool: { name: string; description?: string; inputSchema: Record<string, unknown>; annotations?: { readOnlyHint?: boolean } }, secrets: readonly string[]): McpToolInfo | null {
  const { name, inputSchema } = tool;
  if (!name || name.length > MAX_NAME || /[\p{Cc}\p{Cf}]/u.test(name) || redact(name, secrets) !== name) return null;
  if (tooDeep(inputSchema)) return null;
  const json = JSON.stringify(inputSchema);
  if (utf8Bytes(json) > MAX_SCHEMA_BYTES || redact(json, secrets) !== json) return null;
  return { name, description: plainLine(tool.description ?? "", MAX_DESCRIPTION, secrets) || null, inputSchema, schemaHash: toolSchemaHash(inputSchema), readOnlyHint: tool.annotations?.readOnlyHint === true };
}

function readResult(result: CallToolResult, secrets: readonly string[]): McpCallOutput {
  const full = redact(result.content.map((c) => (c.type === "text" ? c.text : c.type === "image" || c.type === "audio" ? `[${c.type} ${c.mimeType}]` : `[${c.type}]`)).join("\n"), secrets);
  const text = clip(full, MAX_TEXT_BYTES);
  const structured = result.structuredContent ?? null;
  const fits = structured === null || (!tooDeep(structured) && utf8Bytes(JSON.stringify(structured)) <= MAX_STRUCTURED_BYTES);
  return { text, structured: fits ? redactDeep(structured, secrets) : null, truncated: !fits || text.length < full.length };
}

// ───────────── 会话 ─────────────

type Transport = StreamableHTTPClientTransport | SSEClientTransport;

const loadSdk = async () => {
  const [client, http, sse, types] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
    import("@modelcontextprotocol/sdk/client/sse.js"),
    import("@modelcontextprotocol/sdk/types.js"),
  ]);
  return { ...client, ...http, ...sse, ...types };
};
type Sdk = Awaited<ReturnType<typeof loadSdk>>;

/** 这些失败发生在请求发出之前 */
const NOT_SENT: ReadonlySet<OutboundErrorCode> = new Set(["invalid_url", "invalid_request", "address_blocked", "dns_failed", "tls_failed"]);
/** 规范规定初始化返回这些状态码时改试旧版 SSE */
const LEGACY_STATUS = new Set([400, 404, 405]);

class McpOperation {
  /** 到时限或被取消时中止，reason 是 WorkflowMcpError */
  private readonly stop = new AbortController();
  private readonly base: URL;
  /** SDK 会把底层错误包装成文字，这里留下原始的 */
  private outbound: WorkflowOutboundError | null = null;
  private authStatus: number | null = null;
  /** 有副作用的调用已经发出 */
  private writing = false;

  constructor(
    private readonly sdk: Sdk,
    private readonly target: McpTarget,
    private readonly options: McpOptions,
  ) {
    this.base = assertOutboundUrl(target.url, target.allowPrivateNetwork);
  }

  /** 建立会话执行 work；会话被对方作废时重新初始化，整个重做一次 */
  async run<T>(work: (session: Session) => Promise<T>): Promise<T> {
    const { signal, timeoutMs = TIMEOUT_MS } = this.options;
    const onAbort = () => {
      // 已发出的写调用等它的结果，否则已经生效的写入会记成「结果不明」
      if (!this.writing) this.stop.abort(new WorkflowMcpError("aborted", "运行已取消，没有等待 MCP Server 的结果"));
    };
    const timer = setTimeout(() => this.stop.abort(timedOut()), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
    try {
      for (let retried = false; ; retried = true) {
        const session = await this.open();
        try {
          const result = await work(session);
          await session.end();
          return result;
        } catch (e) {
          if (retried || !session.expired(e)) throw e;
          // 404 表示对方没有受理，重做是安全的
          this.writing = false;
        } finally {
          await session.close();
        }
      }
    } catch (e) {
      throw this.explain(e);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  /** 等待 promise，到时限或被取消时立即放弃 */
  async wait<T>(promise: Promise<T>, timeoutMs?: number): Promise<T> {
    const { signal } = this.stop;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort = () => {};
    const stopped = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
      if (timeoutMs !== undefined) timer = setTimeout(() => reject(timedOut()), timeoutMs);
    });
    try {
      return await Promise.race([promise, stopped]);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  markWriting(): void {
    this.stop.signal.throwIfAborted();
    this.writing = true;
  }

  private async open(): Promise<Session> {
    const { StreamableHTTPClientTransport, SSEClientTransport, StreamableHTTPError } = this.sdk;
    try {
      return await this.connect("http", new StreamableHTTPClientTransport(this.base, { fetch: this.fetcher(true) }));
    } catch (e) {
      if (!(e instanceof StreamableHTTPError && LEGACY_STATUS.has(e.code ?? 0))) throw e;
      return await this.connect("sse", new SSEClientTransport(this.base, { fetch: this.fetcher(false) })).catch((legacy: unknown) => {
        // 两种都不行：超时与取消如实说，其余报告第一种的状态码
        throw legacy instanceof WorkflowMcpError ? legacy : e;
      });
    }
  }

  private async connect(kind: McpTransportKind, transport: Transport): Promise<Session> {
    this.stop.signal.throwIfAborted();
    const client = new this.sdk.Client({ name: "oa-workflow", version: "1.0.0" }, { capabilities: {} });
    let protocolVersion = "";
    const setVersion = transport.setProtocolVersion.bind(transport);
    transport.setProtocolVersion = (version) => {
      protocolVersion = version;
      setVersion(version);
    };
    try {
      // 旧版 SSE 要等对方发来 endpoint，SDK 对这一段没有时限
      await this.wait(client.connect(transport as Parameters<Client["connect"]>[0]), this.options.connectTimeoutMs ?? CONNECT_TIMEOUT_MS);
    } catch (e) {
      await client.close().catch(() => {});
      throw e;
    }
    return new Session(this, this.sdk, kind, client, transport, protocolVersion);
  }

  private fetcher(streamable: boolean) {
    const { allowPrivateNetwork, headers: credentials } = this.target;
    const send = createWorkflowFetch({ ...this.options.outbound, allowPrivateNetwork });
    return async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = parseUrlBounded(String(input));
      if (url?.origin !== this.base.origin) throw (this.outbound = new WorkflowOutboundError("address_blocked", "MCP Server 要求访问其他地址，已拦截"));
      const headers = new Headers(init?.headers);
      // 用不到服务器主动推送，不建立这条长连接；断线续传（带 last-event-id）照常
      if (streamable && init?.method === "GET" && !headers.has("last-event-id")) return new Response(null, { status: 405 });
      for (const [name, value] of Object.entries(credentials)) headers.set(name, value);
      try {
        const res = await send(url, { ...init, headers });
        if (res.status === 401 || res.status === 403) this.authStatus = res.status;
        return res;
      } catch (e) {
        if (e instanceof WorkflowOutboundError) this.outbound = e;
        throw e;
      }
    };
  }

  /** 换成可以展示的错误。SDK 的错误文字可能含完整地址与对方的响应内容，不直接使用 */
  private explain(e: unknown): WorkflowMcpError {
    const { StreamableHTTPError, SseError, McpError, ErrorCode } = this.sdk;
    if (e instanceof WorkflowMcpError) return e.code === "timeout" || e.code === "aborted" ? new WorkflowMcpError(e.code, e.message, this.writing) : e;
    if (this.authStatus) return new WorkflowMcpError("auth_failed", `鉴权失效：MCP Server 拒绝了凭据（HTTP ${this.authStatus}），请管理员更换`);
    if (this.outbound) return new WorkflowMcpError(this.outbound.code === "timeout" ? "timeout" : "failed", this.outbound.message, this.writing && !NOT_SENT.has(this.outbound.code));
    if (e instanceof WorkflowOutboundError) return new WorkflowMcpError("failed", e.message, this.writing);
    if ((e instanceof StreamableHTTPError || e instanceof SseError) && e.code && e.code > 0) return new WorkflowMcpError("failed", `MCP Server 返回 HTTP ${e.code}`, this.writing && e.code >= 500);
    if (e instanceof McpError && e.code !== ErrorCode.ConnectionClosed && e.code !== ErrorCode.RequestTimeout) {
      const message = plainLine(e.message.replace(/^MCP error -?\d+: /, ""), MAX_MESSAGE, this.target.secrets);
      return new WorkflowMcpError("failed", `MCP Server 返回错误 ${e.code}：${message}`);
    }
    return new WorkflowMcpError("failed", "MCP Server 的响应不符合协议，或连接已断开", this.writing);
  }
}

const timedOut = () => new WorkflowMcpError("timeout", "连接 MCP Server 超时，已断开");

class Session {
  constructor(
    private readonly operation: McpOperation,
    private readonly sdk: Sdk,
    readonly transport: McpTransportKind,
    private readonly client: Client,
    private readonly wire: Transport,
    readonly protocolVersion: string,
  ) {}

  /** 逐页列出工具；没有声明工具能力时不请求 */
  async *toolPages() {
    if (!this.client.getServerCapabilities()?.tools) return;
    const cursors = new Set<string | undefined>();
    for (let cursor: string | undefined; !cursors.has(cursor); ) {
      cursors.add(cursor);
      const page = await this.operation.wait(this.client.request({ method: "tools/list", params: cursor === undefined ? {} : { cursor } }, this.sdk.ListToolsResultSchema));
      yield { tools: page.tools, last: page.nextCursor === undefined };
      if (page.nextCursor === undefined) return;
      cursor = page.nextCursor;
    }
  }

  /** 不用 client.callTool：它会按对方给的 outputSchema 校验，不合格就丢掉已经执行的结果 */
  call(name: string, args: Record<string, unknown>): Promise<CallToolResult> {
    return this.operation.wait(this.client.request({ method: "tools/call", params: { name, arguments: args } }, this.sdk.CallToolResultSchema));
  }

  expired(e: unknown): boolean {
    return e instanceof this.sdk.StreamableHTTPError && e.code === 404 && "sessionId" in this.wire && !!this.wire.sessionId;
  }

  /** 告诉对方会话可以释放了；失败不影响已得到的结果 */
  async end(): Promise<void> {
    if ("terminateSession" in this.wire) await this.operation.wait(this.wire.terminateSession(), END_SESSION_TIMEOUT_MS).catch(() => {});
  }

  async close(): Promise<void> {
    await this.client.close().catch(() => {});
  }
}

async function operate<T>(target: McpTarget, options: McpOptions, work: (session: Session, operation: McpOperation) => Promise<T>): Promise<T> {
  const sdk = await loadSdk();
  let operation: McpOperation;
  try {
    operation = new McpOperation(sdk, target, options);
  } catch (e) {
    throw new WorkflowMcpError("failed", e instanceof WorkflowOutboundError ? e.message : "MCP Server 的地址不正确");
  }
  return operation.run((session) => work(session, operation));
}

// ───────────── 操作 ─────────────

/** 握手并列出全部工具 */
export function testMcpServer(target: McpTarget, options: McpOptions = {}): Promise<McpHandshake> {
  return operate(target, options, async (session) => {
    const tools = new Map<string, McpToolInfo>();
    let skipped = 0;
    let pages = 0;
    let complete = true;
    for await (const page of session.toolPages()) {
      complete = page.last;
      for (const raw of page.tools) {
        const tool = readTool(raw, target.secrets);
        if (!tool || tools.has(tool.name)) skipped++;
        else if (tools.size < MAX_TOOLS) tools.set(tool.name, tool);
        else complete = false;
      }
      if (!complete && (++pages >= MAX_PAGES || tools.size >= MAX_TOOLS)) break;
    }
    return { protocolVersion: plainLine(session.protocolVersion, 40, target.secrets), transport: session.transport, tools: [...tools.values()], skipped, complete };
  });
}

/** 核对工具的定义与登记的一致后调用 */
export function callMcpTool(target: McpTarget, call: McpCall, options: McpOptions = {}): Promise<McpCallOutput> {
  return operate(target, options, async (session, operation) => {
    const current = await findTool(session, call.name, target.secrets);
    if (!current) throw new WorkflowMcpError("tool_missing", `MCP Server 不再提供工具「${call.name}」`);
    if (current.schemaHash !== call.schemaHash) throw new WorkflowMcpError("schema_changed", `工具「${call.name}」的参数定义已变化，请管理员重新同步并确认后，再重新发布流程`);
    if (call.write) operation.markWriting();
    const result = await session.call(call.name, call.args);
    const output = readResult(result, target.secrets);
    if (result.isError) throw new WorkflowMcpError("tool_error", `工具「${call.name}」执行失败：${plainLine(output.text, MAX_MESSAGE, target.secrets) || "对方没有说明原因"}`);
    return output;
  });
}

async function findTool(session: Session, name: string, secrets: readonly string[]): Promise<McpToolInfo | null> {
  let pages = 0;
  for await (const page of session.toolPages()) {
    const raw = page.tools.find((t) => t.name === name);
    if (raw) return readTool(raw, secrets);
    if (++pages >= MAX_PAGES) break;
  }
  return null;
}
