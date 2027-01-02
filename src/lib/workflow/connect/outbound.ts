/**
 * 工作流访问外部地址的唯一出口，HTTP 节点与 MCP 共用（不依赖 next/*）。
 *
 * 每次请求只解析一次 DNS，全部结果逐个校验后，连接固定到这些已校验的地址，所以解析结果随后再变也不会连到别处；
 * 证书与 SNI 仍按原主机名校验。不复用连接，不跟随重定向，不解压响应。
 * 是否放行内网只看连接自己的设置，不读 Webhook 的 WEBHOOK_* 环境变量；云元数据与链路本地地址始终拦截。
 * 错误信息只含协议和主机，不带 cause，可以直接展示或写日志。
 */
import "server-only";
import { lookup } from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import { isFakeIp, isLinkLocalAddress, isMetadataAddress, isMetadataHost, isPrivateAddress, isPrivateHostname, type ResolveHost } from "@/lib/im/webhook-crypto";
import { parseUrlBounded } from "@/lib/url/bounded";

export const OUTBOUND_MAX_BODY_BYTES = 2 * 1024 * 1024;
export const OUTBOUND_MAX_HEADER_BYTES = 16 * 1024;
export const OUTBOUND_TIMEOUT_MS = 30_000;

const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
/** 只有日历同步能用的 WebDAV 方法，工作流的 HTTP 节点不开放 */
const WEBDAV_METHODS = new Set(["PROPFIND", "REPORT"]);
/** 这些状态码的 Response 不能带响应体 */
const NULL_BODY_STATUS = new Set([204, 205, 304]);
/** 由本模块决定的请求头，调用方传入的值会被丢弃 */
const CONTROLLED_HEADERS = new Set(["host", "connection", "keep-alive", "content-length", "transfer-encoding", "te", "trailer", "upgrade", "expect", "accept-encoding"]);

export function isControlledHeader(name: string): boolean {
  const n = name.toLowerCase();
  return CONTROLLED_HEADERS.has(n) || n.startsWith("proxy-");
}

export type OutboundErrorCode =
  | "invalid_url"
  | "invalid_request"
  | "address_blocked"
  | "dns_failed"
  | "tls_failed"
  | "connection_failed"
  | "redirect_blocked"
  | "headers_too_large"
  | "response_too_large"
  | "unsupported_response"
  | "timeout";

export class WorkflowOutboundError extends Error {
  /** 连接已建立，请求可能已被对方收到。为 false 时一定没有发出 */
  requestSent = false;

  constructor(
    readonly code: OutboundErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "WorkflowOutboundError";
  }
}

export type OutboundOptions = {
  /** 放行内网、环回与保留地址，默认不放行 */
  allowPrivateNetwork?: boolean;
  /** 从解析 DNS 到读完响应体的总时限，最长 30 秒 */
  timeoutMs?: number;
  /** 额外信任的 CA 证书（PEM） */
  ca?: string;
  /** 代替系统 DNS；结果同样要通过校验 */
  resolve?: ResolveHost;
  /** 允许 PROPFIND 与 REPORT，并把重定向响应交给调用方判断，仍不自动跟随 */
  webdav?: boolean;
  /** 放行代理软件的 FakeIP 网段（198.18.0.0/15）。只能用于代码里写死的公网主机，不能用于用户填写的地址 */
  allowFakeIp?: boolean;
};

const targetOf = (url: URL) => `${url.protocol}//${url.host}`;
/** 去掉 IPv6 的方括号与末尾的点 */
export const hostOf = (url: URL) => url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");

function assertAddress(ip: string, target: string, allowPrivate: boolean, allowFakeIp = false): void {
  if (isMetadataAddress(ip) || isLinkLocalAddress(ip)) throw new WorkflowOutboundError("address_blocked", `${target} 指向云元数据或链路本地地址，已拦截（该限制不可放行）`);
  if (!allowPrivate && isPrivateAddress(ip) && !(allowFakeIp && isFakeIp(ip))) throw new WorkflowOutboundError("address_blocked", `${target} 指向内网、环回或保留地址，已拦截。如果是可信的内网服务，请管理员在连接中允许访问内网`);
}

/** 不查 DNS 的主机校验，外部数据库也用它；target 只用于报错 */
export function assertOutboundHost(host: string, target: string, allowPrivate: boolean): void {
  if (isIP(host)) assertAddress(host, target, allowPrivate);
  else if (isMetadataHost(host)) throw new WorkflowOutboundError("address_blocked", `${target} 指向云元数据或链路本地地址，已拦截（该限制不可放行）`);
  else if (!allowPrivate && isPrivateHostname(host)) throw new WorkflowOutboundError("address_blocked", `${target} 是内网主机名，已拦截。如果是可信的内网服务，请管理员在连接中允许访问内网`);
}

/** 不查 DNS 的校验：协议、账号密码、主机名与字面量 IP。保存连接时用，请求前会再查一次 */
export function assertOutboundUrl(raw: string, allowPrivate: boolean): URL {
  const url = parseUrlBounded(raw.trim());
  if (!url || !url.hostname) throw new WorkflowOutboundError("invalid_url", "地址格式不正确，例如 https://api.example.com");
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new WorkflowOutboundError("invalid_url", "地址仅支持 http 或 https");
  if (url.username || url.password) throw new WorkflowOutboundError("invalid_url", "地址不能包含账号密码，请使用连接的认证方式");
  assertOutboundHost(hostOf(url), targetOf(url), allowPrivate);
  return url;
}

type Address = { address: string; family: number };

const systemResolve: ResolveHost = (host) => lookup(host, { all: true, verbatim: true });

/** 解析一次并校验全部结果；host 须先经过 assertOutboundHost。连接必须固定到返回的地址，见 pinnedLookup */
export async function resolveOutboundHost(host: string, target: string, options: Pick<OutboundOptions, "allowPrivateNetwork" | "resolve" | "allowFakeIp">): Promise<Address[]> {
  if (isIP(host)) return [{ address: host, family: isIP(host) }];
  let found: Address[];
  try {
    found = await (options.resolve ?? systemResolve)(host);
  } catch (e) {
    throw new WorkflowOutboundError("dns_failed", `${target} 域名解析失败${errorCode(e)}`);
  }
  if (!found.length) throw new WorkflowOutboundError("dns_failed", `${target} 域名没有解析到任何地址`);
  for (const { address } of found) assertAddress(address, target, !!options.allowPrivateNetwork, options.allowFakeIp);
  return found.map(({ address }) => ({ address, family: isIP(address) }));
}

/** 代替系统 DNS 的 lookup，只给出已校验的地址 */
export const pinnedLookup =
  (addresses: Address[]): LookupFunction =>
  (_host, opts, callback) =>
    opts.all ? callback(null, addresses) : callback(null, addresses[0].address, addresses[0].family);

/** 只取错误码，原始错误信息可能含请求内容 */
export function errorCode(e: unknown): string {
  const code = (e as NodeJS.ErrnoException | null)?.code;
  return typeof code === "string" && /^[A-Z0-9_]{1,64}$/.test(code) ? `（${code}）` : "";
}

export const TLS_ERROR = /^(ERR_TLS|ERR_SSL|EPROTO|CERT_|SELF_SIGNED|DEPTH_ZERO|UNABLE_TO_|INVALID_CA|INVALID_PURPOSE|HOSTNAME_MISMATCH|PATH_LENGTH|CRL_)/;

function connectionError(e: unknown, target: string): WorkflowOutboundError {
  const code = (e as NodeJS.ErrnoException | null)?.code ?? "";
  if (code === "HPE_HEADER_OVERFLOW") return new WorkflowOutboundError("headers_too_large", `${target} 的响应头超过 ${OUTBOUND_MAX_HEADER_BYTES / 1024} KB，已中断`);
  if (TLS_ERROR.test(code)) return new WorkflowOutboundError("tls_failed", `${target} 的 TLS 证书校验或握手失败${errorCode(e)}`);
  return new WorkflowOutboundError("connection_failed", `连接 ${target} 失败${errorCode(e)}`);
}

type PreparedRequest = { method: string; headers: Record<string, string>; body: Uint8Array | null; signal: AbortSignal | null };

/** 借标准 Request 解析 init 的各种写法。用占位地址，避免平台的报错带出真实地址 */
async function prepareRequest(input: string | URL | Request, init: RequestInit, webdav = false): Promise<PreparedRequest> {
  const source = input instanceof Request ? input : null;
  const method = (init.method ?? source?.method ?? "GET").toUpperCase();
  if (!METHODS.has(method) && !(webdav && WEBDAV_METHODS.has(method))) throw new WorkflowOutboundError("invalid_request", "不支持的请求方法");
  const signal = init.signal === undefined ? (source?.signal ?? null) : init.signal;
  signal?.throwIfAborted();
  try {
    const request = new Request(source ?? "http://placeholder.invalid/", { method, headers: init.headers, body: init.body, duplex: "half" } as RequestInit);
    const headers = Object.fromEntries([...request.headers].filter(([name]) => !isControlledHeader(name)));
    const body = request.body ? new Uint8Array(await request.arrayBuffer()) : null;
    return { method, headers, body, signal };
  } catch {
    throw new WorkflowOutboundError("invalid_request", "请求头或请求体不合法");
  }
}

function responseHeaders(res: http.IncomingMessage): Headers {
  const headers = new Headers();
  for (let i = 0; i < res.rawHeaders.length; i += 2) {
    try {
      headers.append(res.rawHeaders[i], res.rawHeaders[i + 1]);
    } catch {
      // 不合规的响应头丢弃，不影响其余内容
    }
  }
  return headers;
}

/** 响应头阶段的检查，返回不应继续读取的原因 */
function rejectResponse(res: http.IncomingMessage, method: string, target: string, webdav = false): WorkflowOutboundError | null {
  const status = res.statusCode ?? 0;
  if (status >= 300 && status < 400 && !webdav) return new WorkflowOutboundError("redirect_blocked", `${target} 返回了重定向（${status}），工作流不跟随重定向，请直接填写最终地址`);
  if (status < 200 || status > 599) return new WorkflowOutboundError("unsupported_response", `${target} 返回了无法识别的状态码`);
  if (method === "HEAD") return null;
  const encoding = res.headers["content-encoding"]?.trim().toLowerCase();
  if (encoding && encoding !== "identity") return new WorkflowOutboundError("unsupported_response", `${target} 返回了压缩内容，工作流只接受未压缩的响应`);
  if (Number(res.headers["content-length"]) > OUTBOUND_MAX_BODY_BYTES) return bodyTooLarge(target);
  return null;
}

const bodyTooLarge = (target: string) => new WorkflowOutboundError("response_too_large", `${target} 的响应超过 ${OUTBOUND_MAX_BODY_BYTES / 1024 / 1024} MB，已中断`);

/**
 * 与全局 fetch 相同的调用方式，第三个参数是出站设置。拿到响应头就返回，响应体边到边读。
 * init.signal 中断时按 fetch 的约定抛出 signal.reason，其余失败都抛 WorkflowOutboundError。
 */
export async function workflowSafeFetch(input: string | URL | Request, init: RequestInit = {}, options: OutboundOptions = {}): Promise<Response> {
  const timeoutMs = options.timeoutMs ?? OUTBOUND_TIMEOUT_MS;
  if (!(timeoutMs > 0 && timeoutMs <= OUTBOUND_TIMEOUT_MS)) throw new WorkflowOutboundError("invalid_request", `超时时间须在 ${OUTBOUND_TIMEOUT_MS / 1000} 秒以内`);
  const url = assertOutboundUrl(input instanceof Request ? input.url : String(input), !!options.allowPrivateNetwork);
  const target = targetOf(url);
  const request = await prepareRequest(input, init, options.webdav);
  request.signal?.throwIfAborted();

  return new Promise<Response>((resolve, reject) => {
    let outgoing: http.ClientRequest | null = null;
    let stream: ReadableStreamDefaultController<Uint8Array> | null = null;
    let settled = false;
    let connected = false;

    // 所有结束路径都经过 settle，只有第一次生效；之后到达的事件一律忽略
    const settle = (): boolean => {
      if (settled) return false;
      settled = true;
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      return true;
    };
    const fail = (error: unknown) => {
      if (!settle()) return;
      if (error instanceof WorkflowOutboundError) error.requestSent = connected;
      if (stream) stream.error(error);
      else reject(error);
      outgoing?.destroy();
    };
    const onAbort = () => fail(request.signal?.reason);
    const timer = setTimeout(() => fail(new WorkflowOutboundError("timeout", `请求 ${target} 超时`)), timeoutMs);
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const onResponse = (res: http.IncomingMessage) => {
      res.on("error", (e) => fail(connectionError(e, target)));
      if (settled) return void res.destroy();
      const rejected = rejectResponse(res, request.method, target, options.webdav);
      if (rejected) return fail(rejected);

      const status = res.statusCode ?? 0;
      const init = { status, headers: responseHeaders(res) };
      if (request.method === "HEAD" || NULL_BODY_STATUS.has(status)) {
        settle();
        resolve(new Response(null, init));
        outgoing?.destroy();
        return;
      }

      let received = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            stream = controller;
            res.on("data", (chunk: Buffer) => {
              if (settled) return;
              received += chunk.byteLength;
              if (received > OUTBOUND_MAX_BODY_BYTES) return fail(bodyTooLarge(target));
              controller.enqueue(new Uint8Array(chunk));
              if ((controller.desiredSize ?? 0) <= 0) res.pause();
            });
            res.on("end", () => {
              if (settle()) controller.close();
            });
            res.on("close", () => fail(connectionError(null, target)));
          },
          pull: () => void res.resume(),
          cancel() {
            settle();
            outgoing?.destroy();
          },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: 64 * 1024 }),
      );
      resolve(new Response(body, init));
    };

    resolveOutboundHost(hostOf(url), target, options)
      .then((addresses) => {
        if (settled) return;
        const host = hostOf(url);
        const common: http.RequestOptions = {
          host,
          port: url.port || undefined,
          path: url.pathname + url.search,
          method: request.method,
          // 请求体已整个在内存里，写明长度，不用分块传输
          headers: { ...request.headers, host: url.host, "accept-encoding": "identity", connection: "close", ...(request.body && { "content-length": request.body.byteLength }) },
          agent: false,
          lookup: pinnedLookup(addresses),
          maxHeaderSize: OUTBOUND_MAX_HEADER_BYTES,
        };
        outgoing =
          url.protocol === "https:"
            ? // SNI 不允许填 IP；此时证书按 host 校验
              https.request({ ...common, servername: isIP(host) ? "" : host, rejectUnauthorized: true, ca: options.ca })
            : http.request(common);
        outgoing.on("socket", (socket) => socket.once(url.protocol === "https:" ? "secureConnect" : "connect", () => (connected = true)));
        outgoing.on("response", onResponse);
        outgoing.on("error", (e) => fail(connectionError(e, target)));
        outgoing.on("close", () => {
          if (!stream) fail(connectionError(null, target));
        });
        outgoing.end(request.body ?? undefined);
      })
      .catch((e: unknown) => fail(e instanceof WorkflowOutboundError ? e : connectionError(e, target)));
  });
}

/** 绑定出站设置，得到可以直接传给 MCP SDK 传输层的 fetch */
export function createWorkflowFetch(options: OutboundOptions): (input: string | URL | Request, init?: RequestInit) => Promise<Response> {
  return (input, init) => workflowSafeFetch(input, init, options);
}

export type OutboundRequest = { url: string; method?: string; headers?: Record<string, string>; body?: string | Uint8Array<ArrayBuffer>; signal?: AbortSignal };
export type OutboundResponse = { status: number; headers: Headers; body: Uint8Array };

/** 发出请求并读完响应体（最多 2 MB） */
export async function workflowOutboundRequest({ url, ...init }: OutboundRequest, options: OutboundOptions = {}): Promise<OutboundResponse> {
  const res = await workflowSafeFetch(url, init, options);
  return { status: res.status, headers: res.headers, body: new Uint8Array(await res.arrayBuffer()) };
}
