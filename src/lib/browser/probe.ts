/**
 * 极轻量服务端网页元数据与防嵌策略探针。
 */
import "server-only";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { allowedHostPatterns, isAllowedHost, type ResolveHost } from "@/lib/im/webhook-crypto";
import { parseUrlBounded } from "@/lib/url/bounded";
import type { WebProbeResult, WebResourceKind } from "./types";
import { canonicalizeTabUrl, fallbackTitleFromUrl, parseHttpUrl } from "./url";

export type { WebProbeResult, WebResourceKind };

export const PROBE_TIMEOUT_MS = 5_000;
export const PROBE_MAX_BYTES = 192 * 1024; // 192KB 流式读取上限
export const PROBE_MAX_REDIRECTS = 5;
export const PROBE_SNIPPET_MAX_CHARS = 1_500;
export const PROBE_CACHE_MAX = 128;
/** 网页里的 favicon 链接超过这么长就当作无效（站点自己的 /favicon.ico 兜底） */
const FAVICON_URL_MAX_CHARS = 2048;
export const PROBE_CACHE_TTL_MS = 15 * 60 * 1000;

export class BrowserProbeError extends Error {
  status: number;
  code: string;
  constructor(message: string, status = 400, code = "invalid_url") {
    super(message);
    this.name = "BrowserProbeError";
    this.status = status;
    this.code = code;
  }
}

// ── SSRF 防护（严格拦截回环与云元数据，默认放行局域网私有网段以便访问飞牛 NAS 内网服务） ──

export function isBrowserProbePrivateLanAllowed(envVal: string | undefined = process.env.WEBHOOK_ALLOW_PRIVATE_NETWORK): boolean {
  return envVal?.trim().toLowerCase() !== "false";
}

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
}

function ipv4ToInt(ip: string): number {
  return ip.split(".").reduce((n, p) => (n << 8) + Number(p), 0) >>> 0;
}

function inV4Range(ip: string, base: string, bits: number): boolean {
  const mask = bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0;
  return (ipv4ToInt(ip) & mask) === (ipv4ToInt(base) & mask);
}

function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf("%");
  if (zone >= 0) s = s.slice(0, zone);
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    const n = ipv4ToInt(v4[1]);
    s = s.slice(0, -v4[1].length) + `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
  }
  const [head, tail] = s.split("::");
  const h = head ? head.split(":") : [];
  const t = tail !== undefined ? (tail ? tail.split(":") : []) : null;
  const groups = t === null ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  if (groups.length !== 8) return null;
  const nums = groups.map((g) => parseInt(g || "0", 16));
  return nums.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff) ? null : nums;
}

function embeddedV4(g: number[]): string | null {
  if (!g.slice(0, 5).every((x) => x === 0) || (g[5] !== 0xffff && g[5] !== 0)) return null;
  return `${g[6] >> 8}.${g[6] & 0xff}.${g[7] >> 8}.${g[7] & 0xff}`;
}

function asV4(ip: string): string | null {
  const kind = isIP(ip);
  if (kind === 4) return ip;
  if (kind !== 6) return null;
  const g = expandV6(ip);
  return g ? embeddedV4(g) : null;
}

const ALWAYS_BLOCKED_HOSTS = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata",
  "metadata.google.internal",
  "metadata.goog",
  "instance-data",
]);

const CLOUD_METADATA_V4 = new Set(["169.254.169.254", "100.100.100.200", "169.254.170.2"]);
const CLOUD_METADATA_V6 = "fd00:ec2:0:0:0:0:0:254";

/** 始终拦截的回环、未指定、云元数据、链路本地与保留组播地址（不可通过私网开关放行） */
export function isAlwaysBlockedIp(ip: string): boolean {
  const clean = normalizeHost(ip);
  const v4 = asV4(clean);
  if (v4) {
    if (CLOUD_METADATA_V4.has(v4)) return true;
    if (inV4Range(v4, "127.0.0.0", 8)) return true; // 回环
    if (inV4Range(v4, "0.0.0.0", 8)) return true; // 未指定 0.0.0.0/8
    if (inV4Range(v4, "169.254.0.0", 16)) return true; // 链路本地 / 云元数据段
    if (inV4Range(v4, "224.0.0.0", 4)) return true; // 组播
    if (inV4Range(v4, "240.0.0.0", 4)) return true; // 保留
    return false;
  }
  if (isIP(clean) !== 6) return true;
  const g = expandV6(clean);
  if (!g) return true;
  if (g.every((x) => x === 0)) return true; // ::
  if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1
  if (g.map((x) => x.toString(16)).join(":") === CLOUD_METADATA_V6) return true; // AWS IMDS IPv6
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 组播
  return false;
}

/** 私有局域网 IP（10/8、172.16/12、192.168/16、fc00::/7、CGNAT 100.64/10 与代理 FakeIP 198.18/15） */
export function isPrivateLanIp(ip: string): boolean {
  const clean = normalizeHost(ip);
  const v4 = asV4(clean);
  if (v4) {
    return (
      inV4Range(v4, "10.0.0.0", 8) ||
      inV4Range(v4, "172.16.0.0", 12) ||
      inV4Range(v4, "192.168.0.0", 16) ||
      inV4Range(v4, "100.64.0.0", 10) ||
      inV4Range(v4, "198.18.0.0", 15)
    );
  }
  if (isIP(clean) === 6) {
    const g = expandV6(clean);
    if (!g) return true;
    return (g[0] & 0xfe00) === 0xfc00; // fc00::/7 ULA
  }
  return false;
}

function isAlwaysBlockedHostname(host: string): boolean {
  const h = normalizeHost(host);
  return ALWAYS_BLOCKED_HOSTS.has(h) || h.endsWith(".localhost") || h.endsWith(".localhost.localdomain");
}

function isPrivateLanHostname(host: string): boolean {
  const h = normalizeHost(host);
  return h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".internal") || h.endsWith(".home");
}

export type ProbeSecurityOptions = {
  allowPrivateLan?: boolean;
  allowedHosts?: string[];
  resolve?: ResolveHost;
};

const defaultResolve: ResolveHost = (host) => lookup(host, { all: true, verbatim: true });

/** 校验单跳 URL（含协议、字面量地址与 DNS 解析后的全部 IP） */
export async function assertProbeUrlAllowed(raw: string, opts: ProbeSecurityOptions = {}): Promise<URL> {
  const parsed = parseHttpUrl(raw);
  if (!parsed) {
    throw new BrowserProbeError("仅支持有效的 http 或 https 网页地址", 400, "invalid_url");
  }
  const allowPrivateLan = opts.allowPrivateLan ?? isBrowserProbePrivateLanAllowed();
  const allowedHosts = opts.allowedHosts ?? allowedHostPatterns();
  const host = normalizeHost(parsed.hostname);

  if (isAlwaysBlockedHostname(host)) {
    throw new BrowserProbeError(`出于安全限制，不允许探测本机回环或云元数据地址（${host}）`, 403, "ssrf_blocked");
  }

  if (isIP(host)) {
    if (isAlwaysBlockedIp(host)) {
      throw new BrowserProbeError(`出于安全限制，不允许探测本机回环或云元数据地址（${host}）`, 403, "ssrf_blocked");
    }
    if (!allowPrivateLan && isPrivateLanIp(host) && !isAllowedHost(host, allowedHosts)) {
      throw new BrowserProbeError(`当前策略禁止探测私有局域网地址（${host}）`, 403, "private_lan_blocked");
    }
    return parsed;
  }

  if (!allowPrivateLan && isPrivateLanHostname(host) && !isAllowedHost(host, allowedHosts)) {
    throw new BrowserProbeError(`当前策略禁止探测私有局域网主机（${host}）`, 403, "private_lan_blocked");
  }

  let addrs: { address: string }[];
  try {
    addrs = await (opts.resolve ?? defaultResolve)(host);
  } catch {
    // 交给外层作为不可达处理
    throw new BrowserProbeError(`域名 ${host} DNS 解析失败`, 502, "dns_failed");
  }

  if (!addrs.length) {
    throw new BrowserProbeError(`域名 ${host} 未解析到有效地址`, 502, "dns_failed");
  }

  for (const a of addrs) {
    if (isAlwaysBlockedIp(a.address)) {
      throw new BrowserProbeError(`域名 ${host} 解析到受限地址（${a.address}），已拦截`, 403, "ssrf_blocked");
    }
    if (!allowPrivateLan && isPrivateLanIp(a.address) && !isAllowedHost(host, allowedHosts)) {
      throw new BrowserProbeError(`域名 ${host} 解析到私有局域网地址（${a.address}），当前策略已拦截`, 403, "private_lan_blocked");
    }
  }

  return parsed;
}

// ── 防嵌入策略解析（X-Frame-Options / CSP frame-ancestors / Mixed Content / Attachment） ──

function defaultPort(protocol: string): string {
  return protocol === "https:" ? "443" : protocol === "http:" ? "80" : "";
}

function matchCspSource(expr: string, viewer: URL | null, target: URL, viewerProtocol: string | null): boolean {
  const token = expr.trim().toLowerCase();
  if (!token || token === "'none'") return false;
  if (token === "*") return true;
  if (token === "'self'") {
    return viewer ? viewer.origin === target.origin : false;
  }
  if (token === "http:" || token === "https:") {
    const proto = viewer?.protocol ?? viewerProtocol;
    if (!proto) return false;
    return token === proto;
  }

  // 主机 / 来源模式，如 https://*.example.com:8443、*.example.com、example.com
  const schemeMatch = /^(https?):\/\/(.+)$/i.exec(token);
  const expectedScheme = schemeMatch ? `${schemeMatch[1].toLowerCase()}:` : null;
  const rest = (schemeMatch ? schemeMatch[2] : token).split("/", 1)[0] ?? "";
  if (!rest) return false;

  if (!viewer) return false;
  if (expectedScheme && viewer.protocol !== expectedScheme) return false;

  let expectedHost = rest;
  let expectedPort: string | null = null;
  const colonIdx = rest.lastIndexOf(":");
  if (colonIdx > -1 && !rest.endsWith("]")) {
    expectedHost = rest.slice(0, colonIdx);
    expectedPort = rest.slice(colonIdx + 1);
  }
  const actualHost = viewer.hostname.toLowerCase();
  const actualPort = viewer.port || defaultPort(viewer.protocol);

  let hostOk = false;
  if (expectedHost === "*") {
    hostOk = true;
  } else if (expectedHost.startsWith("*.")) {
    const suffix = expectedHost.slice(1); // ".example.com"
    hostOk = actualHost.endsWith(suffix) && actualHost.length > suffix.length;
  } else {
    hostOk = actualHost === expectedHost;
  }
  if (!hostOk) return false;

  if (expectedPort && expectedPort !== "*") {
    return actualPort === expectedPort;
  }
  return true;
}

export function evaluateEmbeddability(params: {
  finalUrl: URL;
  xFrameOptions?: string | null;
  csp?: string | null;
  contentDisposition?: string | null;
  viewerOrigin?: string | null;
  viewerProtocol?: string | null;
}): { embeddableInIframe: boolean; blockReason: string | null; blockDetail: string | null } {
  const viewer = params.viewerOrigin ? parseHttpUrl(params.viewerOrigin) : null;
  const viewerProtocol = (viewer?.protocol ?? params.viewerProtocol ?? null)?.toLowerCase() ?? null;

  // 1. Mixed Content：HTTPS OA 页中浏览器强制拦截 HTTP iframe
  if (viewerProtocol === "https:" && params.finalUrl.protocol === "http:") {
    return {
      embeddableInIframe: false,
      blockReason: "mixed-content",
      blockDetail: "当前 OA 通过 HTTPS 访问，浏览器不允许在页面内嵌入 HTTP 网页。",
    };
  }

  // 2. 附件下载响应不适合在 iframe 中展示
  if (params.contentDisposition && /^\s*attachment\b/i.test(params.contentDisposition)) {
    return {
      embeddableInIframe: false,
      blockReason: "content-disposition: attachment",
      blockDetail: "该地址返回的是下载文件，建议直接在系统浏览器中打开或下载。",
    };
  }

  // 3. CSP frame-ancestors（存在时优先于 X-Frame-Options）
  if (params.csp && params.csp.trim()) {
    // 多个 CSP 响应头会被 Fetch API 用逗号拼接，每个策略都必须放行
    const policies = params.csp.split(",");
    let sawFrameAncestors = false;
    for (const policy of policies) {
      const directives = policy.split(";");
      for (const dir of directives) {
        const trimmed = dir.trim();
        if (!/^frame-ancestors(?:\s|$)/i.test(trimmed)) continue;
        sawFrameAncestors = true;
        const values = trimmed.slice("frame-ancestors".length).trim().split(/\s+/).filter(Boolean);
        const allowed = values.length > 0 && !values.some((v) => v.toLowerCase() === "'none'") && values.some((v) => matchCspSource(v, viewer, params.finalUrl, viewerProtocol));
        if (!allowed) {
          const expr = values.join(" ") || "'none'";
          return {
            embeddableInIframe: false,
            blockReason: `csp: frame-ancestors ${expr}`,
            blockDetail: `目标站点通过安全策略（CSP frame-ancestors ${expr}）禁止在网页 iframe 中嵌入。`,
          };
        }
      }
    }
    if (sawFrameAncestors) {
      return { embeddableInIframe: true, blockReason: null, blockDetail: null };
    }
  }

  // 4. X-Frame-Options
  if (params.xFrameOptions && params.xFrameOptions.trim()) {
    const tokens = params.xFrameOptions
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const rawToken of tokens) {
      const upper = rawToken.toUpperCase();
      if (upper === "DENY") {
        return {
          embeddableInIframe: false,
          blockReason: "x-frame-options: DENY",
          blockDetail: "目标站点设置了 X-Frame-Options: DENY，禁止在网页 iframe 中嵌入。",
        };
      }
      if (upper === "SAMEORIGIN") {
        if (!viewer || viewer.origin !== params.finalUrl.origin) {
          return {
            embeddableInIframe: false,
            blockReason: "x-frame-options: SAMEORIGIN",
            blockDetail: "目标站点仅允许同源页面嵌入（X-Frame-Options: SAMEORIGIN）。",
          };
        }
      }
      if (upper.startsWith("ALLOW-FROM")) {
        const allowTarget = rawToken.slice("ALLOW-FROM".length).trim();
        const allowUrl = parseHttpUrl(allowTarget);
        if (!viewer || !allowUrl || viewer.origin !== allowUrl.origin) {
          return {
            embeddableInIframe: false,
            blockReason: "x-frame-options: ALLOW-FROM",
            blockDetail: "目标站点仅允许指定来源嵌入（X-Frame-Options: ALLOW-FROM）。",
          };
        }
      }
    }
  }

  return { embeddableInIframe: true, blockReason: null, blockDetail: null };
}

// ── 轻量 HTML 元数据与纯文本摘录提取（零 DOM 依赖、零 Chromium） ──

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  middot: "·",
  laquo: "«",
  raquo: "»",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (full, body: string) => {
    if (body[0] === "#") {
      const code = body[1]?.toLowerCase() === "x" ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff) {
        try {
          return String.fromCodePoint(code);
        } catch {
          return full;
        }
      }
      return full;
    }
    return NAMED_ENTITIES[body.toLowerCase()] ?? full;
  });
}

function parseTagAttrs(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*(?:=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  // 跳过开头的 <tagname
  const body = tag.replace(/^<[a-zA-Z0-9:-]+\s*/, "").replace(/\/?>$/, "");
  let m: RegExpExecArray | null;
  while ((m = re.exec(body)) !== null) {
    const k = m[1].toLowerCase();
    const v = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[k] = decodeHtmlEntities(v).trim();
  }
  return attrs;
}

function resolveFavicon(href: string | undefined, baseUrl: URL): string | null {
  if (!href) return null;
  const trimmed = href.trim();
  if (!trimmed || /^javascript:/i.test(trimmed)) return null;
  if (/^data:image\/(?:png|jpeg|jpg|gif|webp|x-icon|vnd\.microsoft\.icon|svg\+xml);base64,/i.test(trimmed)) {
    return trimmed.length <= 8192 ? trimmed : null;
  }
  const resolved = parseUrlBounded(trimmed, baseUrl, { maxChars: FAVICON_URL_MAX_CHARS });
  if (!resolved || (resolved.protocol !== "http:" && resolved.protocol !== "https:")) return null;
  return resolved.toString();
}

export function extractHtmlMetadata(
  html: string,
  baseUrl: URL,
): { title: string; faviconUrl: string | null; description: string | null; textSnippet: string | null } {
  // 提取 <title>
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  let title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, " ").trim() : "";

  let ogTitle = "";
  let description: string | null = null;
  let ogDescription: string | null = null;

  // 提取 <meta>
  const metaRe = /<meta\b[^>]*>/gi;
  let m: RegExpExecArray | null;
  while ((m = metaRe.exec(html)) !== null) {
    const attrs = parseTagAttrs(m[0]);
    const name = (attrs.name ?? "").toLowerCase();
    const prop = (attrs.property ?? "").toLowerCase();
    const content = attrs.content?.replace(/\s+/g, " ").trim();
    if (!content) continue;
    if (!ogTitle && (prop === "og:title" || name === "twitter:title")) ogTitle = content;
    if (!description && name === "description") description = content.slice(0, 360);
    if (!ogDescription && (prop === "og:description" || name === "twitter:description")) ogDescription = content.slice(0, 360);
  }
  if (!title) title = ogTitle;
  if (!title) title = fallbackTitleFromUrl(baseUrl.toString());
  if (title.length > 160) title = `${title.slice(0, 159)}…`;
  description = description ?? ogDescription;

  // 提取 <link rel="*icon*">
  let primaryIcon: string | null = null;
  let fallbackIcon: string | null = null;
  const linkRe = /<link\b[^>]*>/gi;
  while ((m = linkRe.exec(html)) !== null) {
    const attrs = parseTagAttrs(m[0]);
    const rel = (attrs.rel ?? "").toLowerCase().split(/\s+/);
    if (!attrs.href) continue;
    if (rel.includes("icon")) {
      primaryIcon = resolveFavicon(attrs.href, baseUrl);
      if (primaryIcon) break;
    } else if (!fallbackIcon && rel.some((r) => r.includes("apple-touch-icon") || r === "mask-icon")) {
      fallbackIcon = resolveFavicon(attrs.href, baseUrl);
    }
  }
  const faviconUrl = primaryIcon ?? fallbackIcon ?? `${baseUrl.origin}/favicon.ico`;

  // 提取纯文本正文摘录（≤ 1500 字）
  const bodyMatch = /<body\b[^>]*>([\s\S]*?)(?:<\/body>|$)/i.exec(html);
  let body = bodyMatch ? bodyMatch[1] : html.replace(/<head\b[^>]*>[\s\S]*?<\/head>/gi, " ");
  body = body
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|noscript|svg|template|iframe|canvas)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/?(?:p|div|section|article|main|header|footer|aside|li|ul|ol|h[1-6]|tr|br|hr|blockquote|pre)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const cleaned = decodeHtmlEntities(body)
    .replace(/[ \t\r\f\v]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  let textSnippet: string | null = cleaned || null;
  if (textSnippet && textSnippet.length > PROBE_SNIPPET_MAX_CHARS) {
    textSnippet = `${textSnippet.slice(0, PROBE_SNIPPET_MAX_CHARS - 1).trimEnd()}…`;
  }

  return { title, faviconUrl, description, textSnippet };
}

function sniffCharset(contentType: string | null, bytes: Uint8Array): string {
  if (contentType) {
    const m = /charset\s*=\s*"?([a-zA-Z0-9._-]+)"?/i.exec(contentType);
    if (m) return m[1].toLowerCase();
  }
  // 从前 2KB ASCII 中嗅探 <meta charset="...">
  const headSlice = bytes.subarray(0, Math.min(bytes.length, 2048));
  let ascii = "";
  for (let i = 0; i < headSlice.length; i++) ascii += String.fromCharCode(headSlice[i]);
  const metaCharset = /<meta\b[^>]*charset\s*=\s*["']?([a-zA-Z0-9._-]+)["']?/i.exec(ascii);
  return metaCharset ? metaCharset[1].toLowerCase() : "utf-8";
}

function decodeBytes(bytes: Uint8Array, contentType: string | null): string {
  const charset = sniffCharset(contentType, bytes);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

async function readStreamWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done || !value) break;
      const remain = maxBytes - total;
      if (value.byteLength >= remain) {
        chunks.push(value.subarray(0, remain));
        total += remain;
        // 达到上限立即主动中断响应流，避免大文件占满内存或带宽
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } catch {
    await reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

function classifyResourceKind(contentType: string | null): WebResourceKind {
  const ct = (contentType ?? "").split(";", 1)[0].trim().toLowerCase();
  if (!ct || ct === "text/html" || ct === "application/xhtml+xml") return "html";
  if (ct === "application/pdf") return "pdf";
  if (ct.startsWith("image/")) return "image";
  if (ct.startsWith("text/") || ct === "application/json" || ct.endsWith("+json") || ct === "application/xml") return "text";
  return "other";
}

// ── 有界内存 LRU 缓存（最多 128 条，TTL 15 分钟） ──

type CacheEntry = { expiresAt: number; result: WebProbeResult };
const probeCache = new Map<string, CacheEntry>();

export function clearProbeCache(): void {
  probeCache.clear();
}

export function getProbeCacheSize(): number {
  return probeCache.size;
}

function cacheGet(key: string, now: number): WebProbeResult | null {
  const entry = probeCache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    probeCache.delete(key);
    return null;
  }
  // 命中后重新插入到尾部维护 LRU 顺序
  probeCache.delete(key);
  probeCache.set(key, entry);
  return { ...entry.result, cached: true };
}

function cacheSet(key: string, result: WebProbeResult, now: number): void {
  if (probeCache.has(key)) probeCache.delete(key);
  while (probeCache.size >= PROBE_CACHE_MAX) {
    const oldest = probeCache.keys().next().value;
    if (oldest === undefined) break;
    probeCache.delete(oldest);
  }
  probeCache.set(key, { expiresAt: now + PROBE_CACHE_TTL_MS, result });
}

// ── 探测主流程 ──

export type ProbeOptions = ProbeSecurityOptions & {
  viewerOrigin?: string | null;
  viewerProtocol?: string | null;
  refresh?: boolean;
  timeoutMs?: number;
  maxBytes?: number;
  now?: () => number;
  fetchImpl?: typeof fetch;
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export async function probeWebPage(rawUrl: string, opts: ProbeOptions = {}): Promise<WebProbeResult> {
  const nowFn = opts.now ?? Date.now;
  const now = nowFn();
  const parsedInitial = parseHttpUrl(rawUrl);
  if (!parsedInitial) {
    throw new BrowserProbeError("仅支持有效的 http 或 https 网页地址", 400, "invalid_url");
  }
  const normalizedUrl = canonicalizeTabUrl(parsedInitial.toString());
  const viewerScope = (opts.viewerOrigin ? parseHttpUrl(opts.viewerOrigin)?.origin : null) ?? opts.viewerProtocol ?? "";
  const cacheKey = `${viewerScope}|${normalizedUrl}`;

  if (!opts.refresh) {
    const hit = cacheGet(cacheKey, now);
    if (hit) return hit;
  }

  // 第一跳必须通过 SSRF 校验（在任何网络请求之前）
  let currentUrl = await assertProbeUrlAllowed(normalizedUrl, opts);

  const timeoutMs = opts.timeoutMs ?? PROBE_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? PROBE_MAX_BYTES;
  const fetchFn = opts.fetchImpl ?? fetch;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);

  let response: Response | null = null;
  try {
    for (let hop = 0; hop <= PROBE_MAX_REDIRECTS; hop++) {
      if (hop > 0) {
        currentUrl = await assertProbeUrlAllowed(currentUrl.toString(), opts);
      }
      response = await fetchFn(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: ctrl.signal,
        headers: {
          "user-agent": "Mozilla/5.0 (compatible; OA-BrowserProbe/1.0)",
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
      });
      if (REDIRECT_STATUSES.has(response.status)) {
        const loc = response.headers.get("location");
        // 主动释放重定向响应体
        await response.body?.cancel().catch(() => {});
        if (!loc) break;
        const nextUrl = parseUrlBounded(loc, currentUrl);
        if (!nextUrl) throw new BrowserProbeError("目标网页返回了无效的重定向地址", 400, "invalid_redirect");
        if (hop === PROBE_MAX_REDIRECTS) {
          throw new BrowserProbeError("重定向次数过多", 502, "too_many_redirects");
        }
        currentUrl = nextUrl;
        continue;
      }
      break;
    }
  } catch (err) {
    clearTimeout(timer);
    if (err instanceof BrowserProbeError) {
      // 安全拦截直接向上抛出 400/403；DNS 解析失败等网络问题优雅降级为不可达结果
      if (err.status < 500) throw err;
    }
    const viewerEval = evaluateEmbeddability({
      finalUrl: currentUrl,
      viewerOrigin: opts.viewerOrigin,
      viewerProtocol: opts.viewerProtocol,
    });
    const isMixed = !viewerEval.embeddableInIframe && viewerEval.blockReason === "mixed-content";
    return {
      ok: false,
      url: normalizedUrl,
      finalUrl: currentUrl.toString(),
      hostname: currentUrl.hostname.toLowerCase(),
      title: fallbackTitleFromUrl(currentUrl.toString()),
      faviconUrl: `${currentUrl.origin}/favicon.ico`,
      description: null,
      textSnippet: null,
      contentType: null,
      resourceKind: "other",
      status: null,
      embeddableInIframe: false,
      blockReason: isMixed ? "mixed-content" : "unreachable",
      blockDetail: isMixed
        ? viewerEval.blockDetail
        : "服务端暂未能连接到该网页（可能超时、仅限你本机网络访问，或目标站点屏蔽了服务端请求）。",
      probedAt: nowFn(),
    };
  }

  try {
    if (!response) {
      throw new Error("no response");
    }
    const contentType = response.headers.get("content-type");
    const resourceKind = classifyResourceKind(contentType);
    const embed = evaluateEmbeddability({
      finalUrl: currentUrl,
      xFrameOptions: response.headers.get("x-frame-options"),
      csp: response.headers.get("content-security-policy"),
      contentDisposition: response.headers.get("content-disposition"),
      viewerOrigin: opts.viewerOrigin,
      viewerProtocol: opts.viewerProtocol,
    });

    let title = fallbackTitleFromUrl(currentUrl.toString());
    let faviconUrl: string | null = `${currentUrl.origin}/favicon.ico`;
    let description: string | null = null;
    let textSnippet: string | null = null;

    if (resourceKind === "html") {
      const bytes = await readStreamWithLimit(response, maxBytes);
      const html = decodeBytes(bytes, contentType);
      const meta = extractHtmlMetadata(html, currentUrl);
      title = meta.title;
      faviconUrl = meta.faviconUrl;
      description = meta.description;
      textSnippet = meta.textSnippet;
    } else if (resourceKind === "text") {
      const bytes = await readStreamWithLimit(response, Math.min(maxBytes, 32 * 1024));
      const text = decodeBytes(bytes, contentType).trim();
      textSnippet = text.length > PROBE_SNIPPET_MAX_CHARS ? `${text.slice(0, PROBE_SNIPPET_MAX_CHARS - 1)}…` : text || null;
      description = contentType?.split(";", 1)[0] ?? "文本内容";
    } else {
      // 图片 / PDF / 二进制文件不拉取主体，立即取消流节省 NAS 带宽和内存
      await response.body?.cancel().catch(() => {});
      description = resourceKind === "pdf" ? "PDF 文档" : resourceKind === "image" ? "图片资源" : contentType?.split(";", 1)[0] ?? null;
    }

    const result: WebProbeResult = {
      ok: response.status >= 200 && response.status < 400,
      url: normalizedUrl,
      finalUrl: currentUrl.toString(),
      hostname: currentUrl.hostname.toLowerCase(),
      title,
      faviconUrl,
      description,
      textSnippet,
      contentType,
      resourceKind,
      status: response.status,
      embeddableInIframe: embed.embeddableInIframe,
      blockReason: embed.blockReason,
      blockDetail: embed.blockDetail,
      probedAt: nowFn(),
    };

    if (response.status < 500) {
      cacheSet(cacheKey, result, nowFn());
    }
    return result;
  } finally {
    clearTimeout(timer);
  }
}
