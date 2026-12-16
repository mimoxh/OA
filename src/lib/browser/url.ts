/**
 * 内置网页浏览器共享 URL、书签编码与外链分流纯函数（客户端 / 服务端 / 单元测试共用，不依赖 React 或 next/*）。
 */
import { parseUrlBounded } from "@/lib/url/bounded";

export const RAIL_WEB_PREFIX = "web:";
export const RAIL_WEB_V1_PREFIX = "web:v1:";
export const RAIL_WEB_PIN_MAX = 24;
export const RAIL_WEB_PIN_KEY_MAX_LEN = 1600;
export const BROWSER_URL_MAX_LEN = 2048;

export type RailWebPin = {
  key: string;
  url: string;
  canonicalUrl: string;
  title: string;
  faviconUrl: string | null;
};

const FORBIDDEN_SCHEME_RE = /^(?:javascript|data|file|vbscript|blob|about|mailto|tel|sms|chrome|edge|tauri|ipc):/i;
const HAS_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:/;
const IPV4_HOST_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?::\d{1,5})?(?:[/?#].*)?$/;
const HOST_PORT_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)*:\d{1,5}(?:[/?#].*)?$/;
const DOMAIN_RE = /^[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+\.[a-zA-Z]{2,24}(?::\d{1,5})?(?:[/?#].*)?$/;
const TWO_LABEL_DOMAIN_RE = /^[a-zA-Z0-9-]+\.[a-zA-Z]{2,24}(?::\d{1,5})?(?:[/?#].*)?$/;
const PRIVATE_SUFFIX_RE = /\.(?:local|lan|internal|home|corp|intranet)$/i;

function isValidIpv4Host(raw: string): boolean {
  const m = IPV4_HOST_RE.exec(raw);
  if (!m) return false;
  for (let i = 1; i <= 4; i++) {
    const n = Number(m[i]);
    if (!Number.isInteger(n) || n < 0 || n > 255) return false;
  }
  return true;
}

/** 校验并规范化绝对 http(s) URL；非法协议、含账号密码或超长均返回 null */
export function parseHttpUrl(raw: string | null | undefined): URL | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  const u = trimmed ? parseUrlBounded(trimmed, undefined, { maxChars: BROWSER_URL_MAX_LEN }) : null;
  if (!u) return null;
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname) return null;
  if (u.username || u.password) return null;
  return u;
}

/**
 * 规范化用户在地址栏 / Cmd+K 中输入的网址：
 * - 已有 http:// / https:// 直接校验
 * - 局域网 IP、host:port、.local/.lan 默认补全 http://
 * - 普通公网域名默认补全 https://
 */
export function normalizeUserUrlInput(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > BROWSER_URL_MAX_LEN) return null;
  if (/\s/.test(trimmed)) return null;
  if (FORBIDDEN_SCHEME_RE.test(trimmed)) return null;

  let candidate = trimmed;
  if (!/^https?:\/\//i.test(candidate)) {
    if (HAS_SCHEME_RE.test(candidate) && !HOST_PORT_RE.test(candidate) && !isValidIpv4Host(candidate)) {
      return null;
    }
    const useHttp =
      isValidIpv4Host(candidate) ||
      HOST_PORT_RE.test(candidate) ||
      PRIVATE_SUFFIX_RE.test(candidate.split(/[/?#:]/, 1)[0] ?? "");
    candidate = `${useHttp ? "http://" : "https://"}${candidate}`;
  }

  const parsed = parseHttpUrl(candidate);
  if (!parsed) return null;
  // 排除没有点号且未指定端口的孤立单词（避免把普通中文/英文词误判为网址）
  const host = parsed.hostname;
  const hasExplicitScheme = /^https?:\/\//i.test(trimmed);
  if (!hasExplicitScheme && !host.includes(".") && !parsed.port && host !== "localhost") {
    return null;
  }
  return parsed.toString();
}

/**
 * 判断 Cmd+K 输入是否明显像网页地址（用于展示「在内置浏览器中打开」候选项，避免误伤普通搜索词或站内路径）。
 */
export function looksLikeWebUrlInput(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > BROWSER_URL_MAX_LEN || /\s/.test(trimmed)) return null;
  if (trimmed.startsWith("/")) return null;
  if (/^https?:\/\//i.test(trimmed)) return normalizeUserUrlInput(trimmed);
  if (isValidIpv4Host(trimmed)) return normalizeUserUrlInput(trimmed);
  if (HOST_PORT_RE.test(trimmed)) return normalizeUserUrlInput(trimmed);
  if (DOMAIN_RE.test(trimmed) || TWO_LABEL_DOMAIN_RE.test(trimmed)) {
    // 排除像 v1.2 / 3.14 之类版本号或小数
    const hostPart = trimmed.split(/[/?#:]/, 1)[0] ?? "";
    const lastSeg = hostPart.split(".").pop() ?? "";
    if (!/^[a-zA-Z]{2,24}$/.test(lastSeg)) return null;
    if (/^v?\d+\.\d+$/i.test(hostPart)) return null;
    return normalizeUserUrlInput(trimmed);
  }
  return null;
}

/**
 * 归一化用于同 URL 标签去重：统一小写协议和主机、移除默认端口、统一根路径斜杠。
 */
export function canonicalizeTabUrl(raw: string): string {
  const u = parseHttpUrl(raw);
  if (!u) return raw.trim();
  // URL 对象已规范化协议、主机大小写和默认端口（80 / 443）
  // 去掉末尾空 hash（#）以减少无意义重复
  const str = u.toString();
  return str.endsWith("#") && !raw.trim().endsWith("#") ? str.slice(0, -1) : str;
}

export function extractHostname(raw: string): string {
  const u = parseHttpUrl(raw);
  if (u) return u.hostname.toLowerCase();
  return raw.replace(/^https?:\/\//i, "").split(/[/?#:]/, 1)[0]?.toLowerCase() || raw;
}

export function extractHostWithPort(raw: string): string {
  const u = parseHttpUrl(raw);
  if (u) return u.host.toLowerCase();
  return extractHostname(raw);
}

export function fallbackTitleFromUrl(raw: string): string {
  const u = parseHttpUrl(raw);
  if (!u) return raw.slice(0, 60) || "网页";
  const seg = u.pathname.split("/").filter(Boolean).pop();
  if (seg && seg.length <= 40) {
    try {
      const decoded = decodeURIComponent(seg);
      if (decoded && !/^\d+$/.test(decoded)) return `${u.host} / ${decoded}`;
    } catch {}
  }
  return u.host;
}

/** 按主机名生成稳定的徽标颜色（Favicon 缺失或加载失败时回退） */
const BADGE_PALETTE = [
  "#2383e2",
  "#448361",
  "#9065b0",
  "#e16b16",
  "#d44c8a",
  "#337ea9",
  "#cb912f",
  "#37352f",
] as const;

export function domainBadgeStyle(rawUrl: string): { letter: string; bg: string } {
  const host = extractHostname(rawUrl).replace(/^www\./, "");
  const letter = (host[0] ?? "W").toUpperCase();
  let hash = 0;
  for (let i = 0; i < host.length; i++) {
    hash = (hash * 31 + host.charCodeAt(i)) >>> 0;
  }
  return { letter, bg: BADGE_PALETTE[hash % BADGE_PALETTE.length] };
}

// ── 外链点击分流判定（全站委托 + 单元测试共用） ──

export type LinkClickInput = {
  href: string | null | undefined;
  currentOrigin: string;
  alwaysExternalDomains?: readonly string[];
  button?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  defaultPrevented?: boolean;
  download?: boolean;
  externalOnly?: boolean;
};

export type LinkClickDecision =
  | { action: "open-in-browser"; url: string; hostname: string }
  | { action: "open-external"; url: string; hostname: string }
  | { action: "passthrough" };

export function classifyLinkClick(input: LinkClickInput): LinkClickDecision {
  if (input.defaultPrevented) return { action: "passthrough" };
  if (input.button !== undefined && input.button !== 0) return { action: "passthrough" };
  if (input.metaKey || input.ctrlKey || input.shiftKey || input.altKey) return { action: "passthrough" };
  if (input.download || input.externalOnly) return { action: "passthrough" };
  const raw = input.href?.trim();
  if (!raw || raw.startsWith("#")) return { action: "passthrough" };
  if (FORBIDDEN_SCHEME_RE.test(raw)) return { action: "passthrough" };

  let parsed: URL;
  try {
    parsed = new URL(raw, input.currentOrigin);
  } catch {
    return { action: "passthrough" };
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { action: "passthrough" };
  }
  if (parsed.username || parsed.password) {
    return { action: "passthrough" };
  }

  // 指向当前 OA 同源的站内链接绝不套娃进内置浏览器（包括 /api/ 下载导出路由）
  let oaOrigin = input.currentOrigin;
  try {
    oaOrigin = new URL(input.currentOrigin).origin;
  } catch {}
  if (parsed.origin === oaOrigin) {
    return { action: "passthrough" };
  }

  const url = parsed.toString();
  const hostname = parsed.hostname.toLowerCase();
  const alwaysExternal = input.alwaysExternalDomains ?? [];
  if (alwaysExternal.some((d) => d.trim().toLowerCase() === hostname)) {
    return { action: "open-external", url, hostname };
  }
  return { action: "open-in-browser", url, hostname };
}

/** 判断一个 href 是否为可交给内置浏览器处理的外部 http(s) 链接（用于右键菜单注入） */
export function resolveExternalWebHref(href: string | null | undefined, currentOrigin: string): string | null {
  const decision = classifyLinkClick({ href, currentOrigin });
  return decision.action === "passthrough" ? null : decision.url;
}

// ── User.railPins 零 SQL 迁移网页书签编解码（跨客户端/服务端 UTF-8 base64url） ──

function encodeBase64UrlUtf8(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function decodeBase64UrlUtf8(encoded: string): string | null {
  if (!/^[A-Za-z0-9_-]+$/.test(encoded)) return null;
  try {
    const padded = encoded.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (encoded.length % 4)) % 4);
    const binary = atob(padded);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function encodeRailWebPin(input: { url: string; title?: string | null; faviconUrl?: string | null }): string | null {
  const parsed = parseHttpUrl(input.url);
  if (!parsed) return null;
  const u = parsed.toString();
  if (u.length > 1024) return null;
  const payload: { u: string; t?: string; f?: string } = { u };
  const t = input.title?.trim().slice(0, 80);
  if (t) payload.t = t;
  const fav = parseHttpUrl(input.faviconUrl);
  if (fav && fav.toString().length <= 400) payload.f = fav.toString();
  const key = `${RAIL_WEB_V1_PREFIX}${encodeBase64UrlUtf8(JSON.stringify(payload))}`;
  if (key.length > RAIL_WEB_PIN_KEY_MAX_LEN) {
    // 过长时省略 favicon 再试
    delete payload.f;
    const compact = `${RAIL_WEB_V1_PREFIX}${encodeBase64UrlUtf8(JSON.stringify(payload))}`;
    return compact.length <= RAIL_WEB_PIN_KEY_MAX_LEN ? compact : null;
  }
  return key;
}

export function decodeRailWebPin(key: unknown): RailWebPin | null {
  if (typeof key !== "string" || !key.startsWith(RAIL_WEB_PREFIX) || key.length > RAIL_WEB_PIN_KEY_MAX_LEN) {
    return null;
  }
  if (key.startsWith(RAIL_WEB_V1_PREFIX)) {
    const raw = decodeBase64UrlUtf8(key.slice(RAIL_WEB_V1_PREFIX.length));
    if (!raw) return null;
    try {
      const obj = JSON.parse(raw) as { u?: unknown; t?: unknown; f?: unknown };
      if (typeof obj.u !== "string") return null;
      const parsed = parseHttpUrl(obj.u);
      if (!parsed) return null;
      const url = parsed.toString();
      const title = typeof obj.t === "string" && obj.t.trim() ? obj.t.trim().slice(0, 80) : fallbackTitleFromUrl(url);
      const fav = typeof obj.f === "string" ? parseHttpUrl(obj.f)?.toString() ?? null : null;
      return { key, url, canonicalUrl: canonicalizeTabUrl(url), title, faviconUrl: fav };
    } catch {
      return null;
    }
  }
  // 兼容简洁格式 web:https://...
  const direct = parseHttpUrl(key.slice(RAIL_WEB_PREFIX.length));
  if (!direct) return null;
  const url = direct.toString();
  return {
    key,
    url,
    canonicalUrl: canonicalizeTabUrl(url),
    title: fallbackTitleFromUrl(url),
    faviconUrl: null,
  };
}

export function isRailWebPinKey(key: unknown): key is string {
  return decodeRailWebPin(key) !== null;
}

export function extractPinnedWebBookmarks(railPins: readonly string[]): RailWebPin[] {
  const seen = new Set<string>();
  const out: RailWebPin[] = [];
  for (const key of railPins) {
    const pin = decodeRailWebPin(key);
    if (!pin || seen.has(pin.canonicalUrl)) continue;
    seen.add(pin.canonicalUrl);
    out.push(pin);
  }
  return out;
}

/** 构造发送给 AI Studio 的网页总结提示词（控制在安全长度内） */
export function buildWebSummaryPrompt(input: {
  title?: string | null;
  url: string;
  description?: string | null;
  textSnippet?: string | null;
}): string {
  const title = input.title?.trim() || fallbackTitleFromUrl(input.url);
  const parts = [
    "请帮我总结以下网页的核心要点，并列出值得关注的行动项或关键信息：",
    `标题：${title}`,
    `网址：${input.url}`,
  ];
  const desc = input.description?.trim();
  if (desc) parts.push(`简介：${desc.slice(0, 300)}`);
  const snippet = input.textSnippet?.trim();
  if (snippet) {
    parts.push(`网页正文节选：\n${snippet.slice(0, 1500)}`);
  } else {
    parts.push("（注：当前未能抓取到该网页正文摘录，请结合标题、链接或询问我需要补充的内容进行分析。）");
  }
  return parts.join("\n");
}
