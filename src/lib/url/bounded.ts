// 交给 WHATWG URL 解析器之前的长度上限（前后端共用，不依赖 next/*）：Linux x64 的 Node 上，
// 由很多非 ASCII 标签组成的长主机名，IDNA 转换耗时随长度平方增长，解析期间同步卡住整个进程。
// 主机部分或整个字符串超过上限时返回 null（fail-closed），调用方沿用「解析失败」的分支。

/** 交给 WHATWG URL 解析器的主机部分上限（UTF-16 单元）；合法 DNS 名称的 ASCII 形式最多 253 字节 */
export const MAX_URL_HOST_CHARS = 1024;
/** 整个 URL 字符串的默认上限 */
export const MAX_URL_CHARS = 8192;

const SPECIAL_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:", "ws:", "wss:", "ftp:", "file:"]);
const SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+\-.]*:/;
const TAB_OR_NEWLINE_RE = /[\t\n\r]/g;
const isSlash = (ch: string | undefined) => ch === "/" || ch === "\\";
const endsAuthority = (ch: string) => ch === "/" || ch === "\\" || ch === "?" || ch === "#";

/**
 * 按 WHATWG 的预处理找出主机部分（去掉 userinfo 与端口）：删掉任意位置的 tab / LF / CR，去掉首尾的 C0 控制字符和空格；
 * 特殊 scheme 在 `scheme:` 之后跳过任意个 `/` 或 `\`，没有 scheme、有 base 且以两个 `/` 或 `\` 开头时同样取 authority。
 * 非特殊 scheme（opaque host，不做 IDNA）或没有 authority 时返回空串。只扫描一遍，线性时间。
 */
function hostPart(raw: string, hasBase: boolean): string {
  const s = raw.replace(TAB_OR_NEWLINE_RE, "");
  let start = 0;
  let end = s.length;
  while (start < end && s.charCodeAt(start) <= 0x20) start++;
  while (end > start && s.charCodeAt(end - 1) <= 0x20) end--;
  const text = s.slice(start, end);
  const scheme = SCHEME_RE.exec(text)?.[0];
  let i: number;
  if (scheme) {
    if (!SPECIAL_SCHEMES.has(scheme.toLowerCase())) return "";
    i = scheme.length;
  } else if (hasBase && isSlash(text[0]) && isSlash(text[1])) {
    i = 0;
  } else {
    return "";
  }
  while (i < text.length && isSlash(text[i])) i++;
  let j = i;
  while (j < text.length && !endsAuthority(text[j])) j++;
  const authority = text.slice(i, j);
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  if (host.startsWith("[")) return host;
  const colon = host.indexOf(":");
  return colon === -1 ? host : host.slice(0, colon);
}

const withinLimits = (input: string, hasBase: boolean, maxChars: number) =>
  input.length <= maxChars && hostPart(input, hasBase).length <= MAX_URL_HOST_CHARS;

/**
 * `new URL(input, base)` 加上长度上限：`input`（以及字符串形式的 `base`）超过 `maxChars`（默认 {@link MAX_URL_CHARS}）、
 * 或主机部分超过 {@link MAX_URL_HOST_CHARS} 时返回 null，不交给解析器；`base` 是 URL 对象时视为已经检查过。
 * 其余结果与 `new URL` 一致，抛异常时返回 null。
 */
export function parseUrlBounded(input: string, base?: string | URL, opts?: { maxChars?: number }): URL | null {
  const maxChars = opts?.maxChars ?? MAX_URL_CHARS;
  if (!withinLimits(input, base !== undefined, maxChars)) return null;
  if (typeof base === "string" && !withinLimits(base, false, maxChars)) return null;
  try {
    return new URL(input, base);
  } catch {
    return null;
  }
}

/** {@link parseUrlBounded} 的 hostname；超过上限或无法解析时为 null。 */
export function urlHostnameBounded(input: string, base?: string | URL): string | null {
  return parseUrlBounded(input, base)?.hostname ?? null;
}
