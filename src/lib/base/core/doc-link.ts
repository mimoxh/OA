/**
 * 链接字段的值解析：区分站内云文档智能链接（/docs/<id>）与普通网址。
 * 纯函数，客户端与服务端共用，不依赖 next/* 与数据库。
 */
import { safeHref } from "@/lib/simple-markdown";
import { isInternalDocPath, isInternalSitePath } from "./fields";
import { parseUrlBounded } from "@/lib/url/bounded";

/** /docs/ 下不是文档 id 的保留路径 */
export const DOC_RESERVED_SLUGS: readonly string[] = ["trash", "graph", "new", "spaces", "templates"];

const DOC_PATH_RE = /^\/docs\/([\w-]+)\/?(?:[?#].*)?$/;
const ABSOLUTE_RE = /^(https?:\/\/[^/?#\\\s]+)(\/[^\s]*)?$/i;
const DOC_ID_MAX = 64;

export type LinkOrigin = string | null | undefined;

/** 当前页面的源（浏览器里是 location.origin，服务端渲染与测试里没有） */
export function currentOrigin(): string | null {
  return typeof window !== "undefined" && window.location?.origin ? window.location.origin : null;
}

function sameOrigin(a: string, b: string): boolean {
  return a.replace(/\/+$/, "").toLowerCase() === b.replace(/\/+$/, "").toLowerCase();
}

function docIdOfPath(path: string): string | null {
  const m = DOC_PATH_RE.exec(path);
  const id = m?.[1];
  if (!id || id.length > DOC_ID_MAX || DOC_RESERVED_SLUGS.includes(id.toLowerCase())) return null;
  return id;
}

/**
 * 从链接里取出站内文档 id：认相对路径 /docs/<id>（可带查询串或锚点）与同源的绝对地址。
 * 其他站点的 /docs/<id>、保留路径（/docs/trash 等）与更深的子路径都不算。
 */
export function parseDocLinkId(input: string | null | undefined, origin: LinkOrigin = currentOrigin()): string | null {
  const raw = input?.trim();
  if (!raw) return null;
  if (raw.startsWith("/")) return docIdOfPath(raw);
  const abs = ABSOLUTE_RE.exec(raw);
  if (!abs || !origin || !sameOrigin(abs[1], origin)) return null;
  return docIdOfPath(abs[2] ?? "/");
}

export function docHref(docId: string): string {
  return `/docs/${docId}`;
}

export type ParsedLink =
  | { kind: "empty" }
  /** 站内云文档智能链接 */
  | { kind: "doc"; docId: string; href: string }
  /** 普通链接：站外网址、邮件 / 电话，或站内其他页面 */
  | { kind: "url"; href: string; external: boolean }
  /** 不是安全的链接地址，只按文字显示 */
  | { kind: "text"; text: string };

/** 解析链接字段里存的值 */
export function parseLinkValue(value: string | null | undefined, origin: LinkOrigin = currentOrigin()): ParsedLink {
  const text = value?.trim();
  if (!text) return { kind: "empty" };
  const docId = parseDocLinkId(text, origin);
  if (docId) return { kind: "doc", docId, href: docHref(docId) };
  const href = safeHref(text);
  if (!href) return { kind: "text", text };
  return { kind: "url", href, external: !href.startsWith("/") };
}

const BARE_HOST_RE = /^(?:localhost|(?:[a-z0-9-]+\.)+[a-z0-9-]{2,}|\d{1,3}(?:\.\d{1,3}){3})(?::\d{1,5})?(?:[/?#]\S*)?$/i;

/**
 * 把用户输入或粘贴的内容规范成可以存进链接字段的值：
 * 站内文档链接（含同源绝对地址）→ /docs/<id>；缺协议的域名补 https://；不是合理网址时返回 null。空输入返回 ""（清除）。
 */
export function normalizeLinkInput(input: string | null | undefined, origin: LinkOrigin = currentOrigin()): string | null {
  const raw = input?.trim() ?? "";
  if (!raw) return "";
  const docId = parseDocLinkId(raw, origin);
  if (docId) return docHref(docId);
  if (/^https?:\/\//i.test(raw)) {
    if (!safeHref(raw)) return null;
    return parseUrlBounded(raw)?.hostname ? raw : null;
  }
  if (/^(?:mailto|tel):./i.test(raw)) return safeHref(raw);
  // 站内路径只收云文档与已知站内页面（/pms/tasks/<id> 等），与网址字段的服务端校验 normalizeUrlValue 同一口径
  if (raw.startsWith("/")) return isInternalDocPath(raw) || isInternalSitePath(raw) ? safeHref(raw) : null;
  if (BARE_HOST_RE.test(raw)) return safeHref(`https://${raw}`);
  return null;
}

export type DocLinkSegment = { type: "text"; text: string } | { type: "doc"; docId: string; href: string; raw: string };

const TEXT_LINK_RE = /(https?:\/\/[^\s/?#\\]+)?\/docs\/([\w-]+)\/?(?:[?#][\w\-.~%!$&'*+,;=:@/?#[\]]*)?/gi;
const WORD_CHAR_RE = /[A-Za-z0-9_]/;

/**
 * 把一段文字按其中的站内文档链接切开，供文本列只读态把 /docs/<id> 渲染成智能胶囊。
 * 链接前面紧挨着字母、数字或 . : / - 时不算（如 example.com/docs/abc、其他站点的地址）。
 */
export function splitDocLinks(text: string | null | undefined, origin: LinkOrigin = currentOrigin()): DocLinkSegment[] {
  const src = text ?? "";
  if (!src) return [];
  const out: DocLinkSegment[] = [];
  let last = 0;
  const pushText = (end: number) => {
    if (end > last) out.push({ type: "text", text: src.slice(last, end) });
  };
  TEXT_LINK_RE.lastIndex = 0;
  for (let m = TEXT_LINK_RE.exec(src); m; m = TEXT_LINK_RE.exec(src)) {
    let raw = m[0];
    // 句尾标点不算链接的一部分
    const trimmed = raw.replace(/[.,;:!?'*]+$/, "");
    if (trimmed.length !== raw.length) {
      raw = trimmed;
      TEXT_LINK_RE.lastIndex = m.index + raw.length;
    }
    const prev = m.index > 0 ? src[m.index - 1] : "";
    const next = src[m.index + raw.length] ?? "";
    if (prev && (WORD_CHAR_RE.test(prev) || ".:/-@".includes(prev))) continue;
    if (next && (WORD_CHAR_RE.test(next) || next === "/" || next === "-")) continue;
    const docId = parseDocLinkId(raw, origin);
    if (!docId) continue;
    pushText(m.index);
    out.push({ type: "doc", docId, href: docHref(docId), raw });
    last = m.index + raw.length;
  }
  pushText(src.length);
  return out;
}
