/** IP 字面量解析与非公网分类（纯函数，WHATWG IPv4 口径 + 完整 IPv6 展开）。 */

function parseIpv4Part(part: string): number | null {
  if (/^0[xX]/.test(part)) {
    const digits = part.slice(2);
    if (digits === "") return 0;
    return /^[0-9a-fA-F]+$/.test(digits) ? parseInt(digits, 16) : null;
  }
  if (/^0[0-9]+$/.test(part)) {
    if (!/^[0-7]+$/.test(part)) return null;
    return parseInt(part, 8);
  }
  if (!/^\d+$/.test(part)) return null;
  return Number(part);
}

/** WHATWG IPv4：1-4 段，十进制 / 0x 十六进制 / 前导 0 八进制；最后一段补足剩余字节。 */
export function parseIpv4Literal(input: string): number[] | null {
  if (!input) return null;
  let parts = input.split(".");
  if (parts.length > 1 && parts[parts.length - 1] === "") parts = parts.slice(0, -1);
  if (parts.length < 1 || parts.length > 4 || parts.some((p) => p === "")) return null;
  const values: number[] = [];
  for (const part of parts) {
    const value = parseIpv4Part(part);
    if (value === null) return null;
    values.push(value);
  }
  for (let i = 0; i < values.length - 1; i += 1) {
    if (values[i] > 255) return null;
  }
  const lastLimit = 256 ** (5 - values.length);
  const last = values[values.length - 1];
  if (last >= lastLimit) return null;
  const bytes = [0, 0, 0, 0];
  for (let i = 0; i < values.length - 1; i += 1) bytes[i] = Number(values[i]);
  let rest = last;
  for (let i = 3; i >= values.length - 1; i -= 1) {
    bytes[i] = rest % 256;
    rest = Math.floor(rest / 256);
  }
  return bytes;
}

const DOTTED_QUAD_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** IPv6 里的 IPv4 尾段（WHATWG 口径）：恰好四段十进制，每段 0-255 且不带前导 0。 */
function parseEmbeddedIpv4(input: string): number[] | null {
  const parts = input.split(".");
  if (parts.length !== 4) return null;
  const out: number[] = [];
  for (const part of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
    const value = Number(part);
    if (value > 255) return null;
    out.push(value);
  }
  return out;
}

function parseIpv6Side(input: string, allowIpv4Tail: boolean): number[] | null {
  if (!input) return [];
  const pieces = input.split(":");
  if (pieces.some((p) => p === "")) return null;
  const groups: number[] = [];
  for (let i = 0; i < pieces.length; i += 1) {
    const piece = pieces[i];
    if (piece.includes(".")) {
      if (!allowIpv4Tail || i !== pieces.length - 1) return null;
      const v4 = parseEmbeddedIpv4(piece);
      if (!v4) return null;
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      continue;
    }
    if (!/^[0-9a-fA-F]{1,4}$/.test(piece)) return null;
    groups.push(parseInt(piece, 16));
  }
  return groups;
}

/** 不带 zone 的 IPv6 地址 -> 16 字节：至多一个 `::`（必须压缩至少一组），可带 IPv4 尾段。 */
function parseIpv6Address(input: string): number[] | null {
  if (!input) return null;
  const sides = input.split("::");
  if (sides.length > 2) return null;
  const compressed = sides.length === 2;
  const left = parseIpv6Side(sides[0], !compressed);
  const right = compressed ? parseIpv6Side(sides[1], sides[1] !== "") : [];
  if (!left || !right) return null;
  const explicit = [...left, ...right];
  if (compressed) {
    const missing = 8 - explicit.length;
    if (missing < 1) return null;
    const groups = [...left, ...Array(missing).fill(0), ...right];
    return groups.flatMap((g) => [(g >> 8) & 255, g & 255]);
  }
  if (explicit.length !== 8) return null;
  return explicit.flatMap((g) => [(g >> 8) & 255, g & 255]);
}

/**
 * scoped IPv6 的 zone id（`%` 之后的部分，RFC 4007 / RFC 6874）：接口名字符 `[A-Za-z0-9._~-]` 或 `%XX` 百分号编码，至少一个；
 * `fe80::1%eth0` 与 URL 写法 `fe80::1%25eth0` 同属这一语法。全仓只有这一处定义，文本扫描与远端解析的正则都由它拼出。
 */
export const IPV6_ZONE_ID_SOURCE = String.raw`(?:[A-Za-z0-9._~-]|%[0-9A-Fa-f]{2})+`;
const IPV6_ZONE_ID_RE = new RegExp(`^${IPV6_ZONE_ID_SOURCE}$`);

/** 解析后的 IPv6 字面量：128 位数值 + 是否带 `%zone` 作用域。分类只看这两项，与原始拼写无关。 */
export type Ipv6Literal = { bytes: number[]; scoped: boolean };

/** 完整 IPv6 字面量（不带方括号，可带 `%zone`）；地址或 zone 任一不合法即 null。 */
export function parseIpv6Literal(input: string): Ipv6Literal | null {
  const percent = input.indexOf("%");
  if (percent !== -1 && !IPV6_ZONE_ID_RE.test(input.slice(percent + 1))) return null;
  const bytes = parseIpv6Address(percent === -1 ? input : input.slice(0, percent));
  return bytes ? { bytes, scoped: percent !== -1 } : null;
}

/** RFC1918 / 回环 / 链路本地 / CGNAT / IETF 协议段 / 基准测试段 / 多播与保留段；文档示例段（192.0.2 等）仍按公网处理。 */
export function isNonPublicIpv4(bytes: readonly number[]): boolean {
  const [a, b, c] = bytes;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && c === 0)
    || (a === 198 && (b === 18 || b === 19));
}

const zeroRange = (bytes: readonly number[], start: number, end: number) => bytes.slice(start, end).every((b) => b === 0);
const embeddedV4NonPublic = (bytes: readonly number[], start: number) => isNonPublicIpv4(bytes.slice(start, start + 4));

/**
 * IPv6 非公网，只由 128 位数值与是否带 zone 决定（同一地址的任何写法、经 WHATWG URL 归一化前后结论一致）：
 * 带 `%zone` 的地址只在本机链路上有意义，一律非公网；其余按数值：未指定 / 回环 / ULA / 链路本地 / site-local / 多播 /
 * 本地用途 NAT64（RFC 8215 64:ff9b:1::/48 整段）/ discard 与 dummy 前缀 / 基准测试 / ORCHID / SRv6 SID，
 * 以及各类内嵌 IPv4（mapped、compatible、SIIT、NAT64、6to4、Teredo、ISATAP）按内嵌地址分类。
 * 文档示例段（2001:db8::/32、3fff::/20）与 IPv4 文档段同一口径，仍按公网处理。
 */
export function isNonPublicIpv6(literal: Ipv6Literal): boolean {
  if (literal.scoped) return true;
  const { bytes } = literal;
  if (bytes.every((b) => b === 0)) return true;
  if (zeroRange(bytes, 0, 15) && bytes[15] === 1) return true;
  if ((bytes[0] & 0xfe) === 0xfc) return true;
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0x80) return true;
  if (bytes[0] === 0xfe && (bytes[1] & 0xc0) === 0xc0) return true;
  if (bytes[0] === 0xff) return true;
  // IPv4-mapped ::ffff:0:0/96
  if (zeroRange(bytes, 0, 10) && bytes[10] === 0xff && bytes[11] === 0xff) return embeddedV4NonPublic(bytes, 12);
  // IPv4-compatible ::/96
  if (zeroRange(bytes, 0, 12)) return embeddedV4NonPublic(bytes, 12);
  // SIIT ::ffff:0:0:0/96
  if (zeroRange(bytes, 0, 8) && bytes[8] === 0xff && bytes[9] === 0xff && bytes[10] === 0 && bytes[11] === 0) return embeddedV4NonPublic(bytes, 12);
  const hextet = (i: number) => (bytes[i * 2] << 8) | bytes[i * 2 + 1];
  const [h0, h1, h2, h3] = [hextet(0), hextet(1), hextet(2), hextet(3)];
  if (h0 === 0x0064 && h1 === 0xff9b) {
    // RFC 8215 本地用途 NAT64 64:ff9b:1::/48：整段只在本地网络内有意义
    if (h2 === 0x0001) return true;
    // 公用 NAT64 64:ff9b::/96 按内嵌 IPv4 分类
    if (zeroRange(bytes, 4, 12)) return embeddedV4NonPublic(bytes, 12);
  }
  // discard-only 100::/64（RFC 6666）与 dummy 100:0:0:1::/64（RFC 9780）
  if (h0 === 0x0100 && h1 === 0 && h2 === 0 && (h3 === 0 || h3 === 1)) return true;
  if (h0 === 0x2001) {
    // Teredo 2001::/32：服务器 IPv4 在字节 4-7，客户端 IPv4 取反后在字节 12-15
    if (h1 === 0) return embeddedV4NonPublic(bytes, 4) || isNonPublicIpv4(bytes.slice(12, 16).map((b) => b ^ 0xff));
    // 基准测试 2001:2::/48（RFC 5180）与已废弃的 ORCHID 2001:10::/28（RFC 4843）
    if ((h1 === 0x0002 && h2 === 0) || (h1 & 0xfff0) === 0x0010) return true;
  }
  // 6to4 2002::/16，内嵌 IPv4 在字节 2-5
  if (h0 === 0x2002) return embeddedV4NonPublic(bytes, 2);
  // SRv6 SID 5f00::/16（RFC 9602）
  if (h0 === 0x5f00) return true;
  // ISATAP 接口标识 ::0:5efe:a.b.c.d / ::200:5efe:a.b.c.d
  if ((bytes[8] & 0xfd) === 0 && bytes[9] === 0 && bytes[10] === 0x5e && bytes[11] === 0xfe) return embeddedV4NonPublic(bytes, 12);
  return false;
}

/** host（小写、不带方括号）是否按 IP 字面量处理；主机名里绝不会有冒号，IPv6 解析失败按非公网 fail-closed。IPv4 只按 WHATWG 解析出的 32 位数值分类。 */
export function classifyIpHost(host: string): "public" | "non_public" | "not_ip" {
  const input = host.trim().toLowerCase();
  if (input.includes(":")) {
    const literal = parseIpv6Literal(input);
    return !literal || isNonPublicIpv6(literal) ? "non_public" : "public";
  }
  const withoutDot = input.endsWith(".") ? input.slice(0, -1) : input;
  const labels = withoutDot.split(".");
  const last = labels[labels.length - 1] ?? "";
  if (!/^\d+$/.test(last) && !/^0x[0-9a-f]*$/i.test(last)) return "not_ip";
  const parsed = parseIpv4Literal(withoutDot);
  return !parsed || isNonPublicIpv4(parsed) ? "non_public" : "public";
}

/** 自由文本中的严格 IP 字面量（四段点分数字或完整 IPv6，可带 `%zone`）是否非公网，与 classifyIpHost 同一数值口径；不是合法字面量一律 false。 */
export function isNonPublicIpLiteralStrict(text: string): boolean {
  if (text.includes(":")) {
    const literal = parseIpv6Literal(text);
    return !!literal && isNonPublicIpv6(literal);
  }
  const v4 = DOTTED_QUAD_RE.test(text) ? parseIpv4Literal(text) : null;
  return !!v4 && isNonPublicIpv4(v4);
}
