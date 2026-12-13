/**
 * Git 远端地址解析纯函数：识别 forgejo / github / gitlab / other 并生成安全的 Web 浏览地址。
 * 自动剥离 URL 中可能内嵌的账号密码与敏感查询参数，绝不生成 javascript:/data: 等不安全链接。
 */
import { redactSecrets } from "./redact";
import { parseRemoteLocation } from "./v3/canonical-remote";
import { classifyIpHost, IPV6_ZONE_ID_SOURCE, isNonPublicIpLiteralStrict, parseIpv6Literal } from "./v3/ip-literal";

export type GitProvider = "forgejo" | "github" | "gitlab" | "other";

export type ParsedGitRemote = {
  name: string;
  url: string;
  provider: GitProvider;
  webUrl: string | null;
};

const SENSITIVE_QUERY_KEY_RE = /^(?:token|access_token|private_token|auth_token|api_key|apikey|secret|client_secret|password|sig|signature|auth)$/i;

function stripGitSuffix(pathname: string): string {
  return pathname.replace(/\/+$/, "").replace(/\.git$/i, "");
}

function isPrivateOrLanHost(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  return (
    h === "localhost" ||
    h.endsWith(".local") ||
    h.endsWith(".lan") ||
    /^127\./.test(h) ||
    /^10\./.test(h) ||
    /^192\.168\./.test(h) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h)
  );
}

export function inferGitProvider(host: string, remoteName = ""): GitProvider {
  const h = host.toLowerCase();
  const r = remoteName.toLowerCase();
  if (h === "github.com" || h.endsWith(".github.com")) return "github";
  if (h === "gitlab.com" || h.includes("gitlab")) return "gitlab";
  if (h.includes("forgejo") || h.includes("gitea") || r.includes("forgejo") || r.includes("gitea")) return "forgejo";
  if (isPrivateOrLanHost(h)) return "forgejo";
  return "other";
}

function sanitizeHttpUrl(raw: string): { host: string; cleanUrl: string; webUrl: string } | null {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return null;
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname) return null;
  const hostPort = u.port ? `${u.hostname}:${u.port}` : u.hostname;
  const cleanPath = stripGitSuffix(u.pathname);
  const webUrl = redactSecrets(`${u.protocol}//${hostPort}${cleanPath}`);
  const cleanUrl = redactSecrets(`${u.protocol}//${hostPort}${u.pathname}`);
  return { host: u.hostname, cleanUrl, webUrl };
}

/** 规范化仓库主页 Web URL：仅允许 http/https，强制剥离 userinfo、查询串与片段并执行脱敏 */
export function sanitizeRepoWebUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const parsed = sanitizeHttpUrl(url.trim());
  return parsed ? parsed.webUrl : null;
}

/** 解析单个 Git 远端地址（支持 https://、http://、ssh:// 与 SCP 风格 git@host:org/repo.git） */
export function parseGitRemote(name: string, rawUrl: string): ParsedGitRemote {
  const remoteName = name.trim() || "origin";
  const trimmed = rawUrl.trim();
  if (!trimmed) return { name: remoteName, url: "", provider: "other", webUrl: null };

  // 1. HTTP / HTTPS
  if (/^https?:\/\//i.test(trimmed)) {
    const parsed = sanitizeHttpUrl(trimmed);
    if (!parsed) return { name: remoteName, url: "", provider: "other", webUrl: null };
    return {
      name: remoteName,
      url: parsed.cleanUrl,
      provider: inferGitProvider(parsed.host, remoteName),
      webUrl: parsed.webUrl,
    };
  }

  // 2. ssh://[user@]host[:port]/org/repo(.git)
  if (/^ssh:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed);
      if (u.hostname) {
        const provider = inferGitProvider(u.hostname, remoteName);
        const cleanPath = stripGitSuffix(u.pathname);
        const scheme = isPrivateOrLanHost(u.hostname) ? "http" : "https";
        const webUrl = cleanPath && cleanPath !== "/" ? redactSecrets(`${scheme}://${u.hostname}${cleanPath}`) : null;
        return {
          name: remoteName,
          url: redactSecrets(`ssh://${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname}`),
          provider,
          webUrl,
        };
      }
    } catch {
      // fall through
    }
  }

  // 3. SCP 风格：[user@]host:org/repo(.git)
  const scp = /^(?:[^@\s/:]+@)?([A-Za-z0-9.-]+):([^\s]+)$/.exec(trimmed);
  if (scp) {
    const host = scp[1];
    const repoPath = "/" + stripGitSuffix(scp[2].replace(/^\/+/, ""));
    const provider = inferGitProvider(host, remoteName);
    const scheme = isPrivateOrLanHost(host) ? "http" : "https";
    return {
      name: remoteName,
      url: redactSecrets(`${host}:${scp[2]}`),
      provider,
      webUrl: repoPath.length > 1 ? redactSecrets(`${scheme}://${host}${repoPath}`) : null,
    };
  }

  return { name: remoteName, url: redactSecrets(trimmed).slice(0, 300), provider: "other", webUrl: null };
}

/** 校验并净化可点击外链（仅 http/https；剥离 userinfo 与敏感查询参数并执行脱敏） */
export function safeExternalWebUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.username = "";
    u.password = "";
    for (const key of [...u.searchParams.keys()]) {
      if (SENSITIVE_QUERY_KEY_RE.test(key)) {
        u.searchParams.delete(key);
      }
    }
    if (u.hash && redactSecrets(u.hash) !== u.hash) {
      u.hash = "";
    }
    return redactSecrets(u.toString());
  } catch {
    return null;
  }
}

/** 内网主机名后缀：host 等于后缀或以「.后缀」结尾即内网（isInternalHost 与文本脱敏共用这一个清单）。 */
const INTERNAL_NAME_SUFFIXES = ["localhost", "local", "lan", "internal", "intranet", "home.arpa", "corp", "home", "private", "localdomain"] as const;

/** host[:port] / [v6]:port / 裸 IPv6 的主机部分；两个及以上冒号即按裸 IPv6 整体保留。 */
export function hostOfHostPort(input: string): string {
  const value = input.trim();
  if (value.startsWith("[")) {
    const end = value.indexOf("]");
    return end === -1 ? value.slice(1) : value.slice(1, end);
  }
  if ((value.match(/:/g) ?? []).length >= 2) return value;
  return value.replace(/:\d+$/, "");
}

const PLAIN_ASCII_HOST_RE = /^[\x00-\x24\x26-\x7f]*$/;
const NOT_A_BARE_HOST_RE = /[\s/\\?#@:[\]]/;

/**
 * 域名的 WHATWG ASCII 形式（百分号解码 + IDNA / UTS #46：全角字母数字、全角点 ． ｡ 。、大小写与兼容字符归一，非 ASCII 标签转 punycode），
 * 与 `new URL()` 解析 http(s) 地址得到的 hostname 是同一个结果，所以裸域名、SCP 主机、远端 key 与 URL 的分类口径一致。
 * 纯 ASCII 且不含 % 的输入原样返回；IPv6 字面量、带端口 / userinfo 的输入以及没有合法 ASCII 形式的域名返回 null，调用方按原始拼写分类。
 */
export function hostToAscii(host: string): string | null {
  if (PLAIN_ASCII_HOST_RE.test(host)) return host;
  if (NOT_A_BARE_HOST_RE.test(host)) return null;
  try {
    return new URL(`http://${host}/`).hostname || null;
  } catch {
    return null;
  }
}

/**
 * 内网 / 局域网 / 回环 / 链路本地 / CGNAT 主机（RFC1918、.local/.lan/.internal/.corp 等、IPv6 ULA 与内嵌 IPv4）。
 * 域名一律先取 WHATWG ASCII 形式再分类：lab.home.ａｒｐａ 即 lab.home.arpa（内网），svc.home.arpa．例子.com 是公网域名。
 */
export function isInternalHost(host: string): boolean {
  let h = hostOfHostPort(host.trim().toLowerCase()).replace(/\.$/, "");
  h = h.replace(/^\[/, "").replace(/\]$/, "");
  h = (hostToAscii(h) ?? h).replace(/\.$/, "");
  const ip = classifyIpHost(h);
  if (ip !== "not_ip") return ip === "non_public";
  return (
    INTERNAL_NAME_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`)) ||
    // 没有点的单段主机名（如 git-server、nas、文件服务器）只可能在内网解析
    (h !== "" && !h.includes("."))
  );
}

// ── 普通成员（非 orca:admin）投影：绝不输出内网 host / IP / 内网仓库 URL ──

export const INTERNAL_HOST_PLACEHOLDER = "内网地址";
export const INTERNAL_GIT_LABEL = "内网 Git";

// 单趟脱敏按整 token 分类，五个互斥形状依次尝试：URL / SCP 远端 / 方括号 IPv6 / 无括号 IPv6 / 域名或 IPv4。
// 主正则只认 URL / SCP 的头部（scheme:// 、user@host:），token 的结尾由 tokenEnd 从头部之后按位置向前扫一遍得出：
// URL 先取完整 authority（到第一个 / ? # \ 为止，其中 IDNA 的全角字母数字、－ ＿ 与全角点 ． ｡ 属于主机名，不算正文标点），之后的路径 / 查询串
// 与 SCP 的路径一直延伸到空白或中文 / 全角标点；只有 token 前紧邻一个开定界符（ ( [ { < " ' ` ）时，才在与之配对的闭定界符处结束。
// 域名 token 是以 . ． ｡ 连接的完整标签序列（中文句号 。 是句末标点，不连接标签），标签是连续的字母 / 数字 / 组合记号 / - / _ 及其全角写法 － ＿
// （Unicode 感知，ASCII 与非 ASCII、全角与半角混排仍是同一个标签），整体取 IDNA ASCII 形式交给 isInternalHost 分类，绝不匹配其内部子串；
// 标签中途若开始一个 URL / SCP 远端（见https://…），域名 token 在那里结束。
// 无括号 IPv6 的候选连同紧跟其后的完整 %zone 一起匹配；zone 只用 ip-literal 的 IPV6_ZONE_ID_SOURCE 这一套语法，地址连同 %zone 整段分类。
// 正则一律经 new RegExp 构造：命名分组、后行断言与 \p{…} 超出 tsconfig ES2017 的字面量语法检查。
const TOKEN_STOP = String.raw`\s\u2018\u2019\u201c\u201d\u3000-\u303f\uff00-\uffef`;
const IDNA_DOTS = String.raw`\uFF0E\uFF61`;
const FULLWIDTH_HYPHENS = String.raw`\uFF0D\uFF3F`;
// 拼进字符类时放在最后（以字面量 - 收尾）
const LABEL_CLASS = String.raw`\p{L}\p{N}\p{M}_${FULLWIDTH_HYPHENS}-`;
const LABEL_CHAR = `[${LABEL_CLASS}]`;
const URL_HEAD = String.raw`\b[a-z][a-z0-9+.-]{0,31}:\/\/`;
const SCP_HEAD = String.raw`(?<![a-z0-9_.@-])[a-z0-9_.-]{1,64}@(?:\[[0-9a-f:.]+(?:%${IPV6_ZONE_ID_SOURCE})?\]|[.${IDNA_DOTS}${LABEL_CLASS}]{1,253}):`;
const TOKEN_BREAK = `(?!${URL_HEAD}|${SCP_HEAD})`;
const HOST_TOKEN_SOURCE = String.raw`${LABEL_CHAR}(?:${TOKEN_BREAK}${LABEL_CHAR})*(?:[.${IDNA_DOTS}]${TOKEN_BREAK}${LABEL_CHAR}(?:${TOKEN_BREAK}${LABEL_CHAR})*)*`;
const REDACTION_RE = new RegExp(
  [
    `(?<url>${URL_HEAD})`,
    `(?<scp>${SCP_HEAD})`,
    String.raw`(?<bracket>\[(?<bracketAddr>[0-9a-f:.]+(?:%${IPV6_ZONE_ID_SOURCE})?)\](?::\d{1,5})?)`,
    // 前缀是同一 token 里排在地址之前的部分（mirror-、地址、lab.home.arpa-），以 - / _（含全角写法）或非 ASCII 字符收尾；
    // 地址之后要么是完整的 %zone，要么不能再接标签字符（否则只是更长 token 的一段）
    String.raw`(?<v6>(?<![.${IDNA_DOTS}\[${LABEL_CLASS}])(?<v6Prefix>(?:[.${IDNA_DOTS}${LABEL_CLASS}]*(?:[-_${FULLWIDTH_HYPHENS}]|(?![\x00-\x7f])[\p{L}\p{N}\p{M}]))?)(?<v6Addr>(?:[0-9a-f]{0,4}:){2,8}[0-9a-f]{0,4}(?:(?:\.\d{1,3}){3})?)(?:(?<v6Zone>%${IPV6_ZONE_ID_SOURCE})|(?![a-z0-9_:]|\.[a-z0-9_])))`,
    `(?<host>${HOST_TOKEN_SOURCE})`,
  ].join("|"),
  "giu",
);
const HOST_AT_RE = new RegExp(HOST_TOKEN_SOURCE, "yiu");
const PORT_AT_RE = new RegExp(String.raw`:\d{1,5}(?![\p{L}\p{N}_])`, "yu");
const DOTTED_QUAD_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const QUAD_TAIL_RE = /^(.*?)(\d{1,3}(?:\.\d{1,3}){3})$/;
const LITERAL_BOUNDARY_RE = /(?:[-_]|[^\x00-\x7f])$/;
const ASCII_ONLY_RE = /^[\x00-\x7f]*$/;
const IDNA_DOT_RE = /[\uFF0E\uFF61]/g;
const LABEL_DOT_END_RE = /[.\uFF0E\uFF61]$/;
const TOKEN_CLOSER: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}", "<": ">", '"': '"', "'": "'", "\x60": "\x60" };
/** authority 在这些字符处结束（WHATWG 对 http(s) 把 \ 当作 /）。 */
const AUTHORITY_END = "/?#\\";
/** token 末尾不属于它的句末标点（全角点只可能出现在 authority 末尾）。 */
const TRAILING_PUNCTUATION = ".,;:!?\uFF0E\uFF61";

type TokenRuns = { authority: RegExp; rest: RegExp };

/** 从给定位置起连续属于 token 的字符（sticky，线性）：不含空白 / 中文与全角标点，也不含需要逐个判定配对的定界符。 */
function tokenRuns(delimiters: string): TokenRuns {
  const excluded = [...delimiters].map((ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`).join("");
  const plain = (extra: string) => `[^${TOKEN_STOP}${excluded}${extra}]`;
  return {
    authority: new RegExp(String.raw`(?:${plain(String.raw`/?#\\`)}|[${IDNA_DOTS}${FULLWIDTH_HYPHENS}]|(?=[\uff00-\uffef])[\p{L}\p{N}])*`, "yu"),
    rest: new RegExp(`${plain("")}*`, "yu"),
  };
}

const PLAIN_TOKEN_RUNS = tokenRuns("");
const DELIMITED_TOKEN_RUNS: Readonly<Record<string, TokenRuns>> = Object.fromEntries(
  Object.entries(TOKEN_CLOSER).map(([opener, closer]) => [opener, tokenRuns(opener === closer ? opener : opener + closer)]),
);

/**
 * URL 的 host 判定：只看 WHATWG 解析出的 hostname（IP 字面量已归一化，分类只依赖数值，与原始写法无关）；
 * 解析失败按 internal（fail-closed，带 %zone 的方括号 IPv6 即属此类），没有 host 为 none。
 */
function urlHostVerdict(raw: string): "public" | "internal" | "none" {
  let host: string;
  try {
    host = new URL(raw).hostname;
  } catch {
    return "internal";
  }
  if (!host) return "none";
  return isInternalHost(host) ? "internal" : "public";
}

/** URL 的主机是否是内网地址（解析失败视为不安全）。 */
export function isInternalWebUrl(url: string | null | undefined): boolean {
  return !!url && urlHostVerdict(url.trim()) === "internal";
}

/** 成员可点击外链：内网仓库 / PR 地址一律不下发。 */
export function memberSafeWebUrl(url: string | null | undefined): string | null {
  const safe = safeExternalWebUrl(url);
  return safe && !isInternalWebUrl(safe) ? safe : null;
}

/** 远端地址的 host（parseRemoteLocation 同一口径）；本地路径 / 残缺输入为 null。 */
export function remoteUrlHost(raw: string | null | undefined): string | null {
  return parseRemoteLocation(raw)?.host ?? null;
}

/** 远端地址是否非公网：host 解析不出来（ fail-closed ）或解析出的 host 是内网。 */
export function isNonPublicRemoteUrl(raw: string | null | undefined): boolean {
  const host = remoteUrlHost(raw);
  return !host || isInternalHost(host);
}

/**
 * URL / SCP token 的结尾（input 里的下标）：从头部之后的 from 起向前扫一遍，每个字符只看一次。authority 为真时（URL）先走完 authority 再走路径。
 * opener 是 token 前紧邻的字符：它是开定界符（Markdown 的 `](url)`、`(url)`、`<url>`、`"url"`）时，
 * token 在与之配对、且没有在 token 内被同一种开定界符配上的闭定界符处结束（`(https://en.wikipedia.org/wiki/Foo_(bar))` 停在最后一个括号）；
 * 没有前导定界符时 token 内的任何括号 / 引号都属于 token 本身（`?note=ok)&tag=x`）。最后去掉句末标点。
 */
function tokenEnd(input: string, from: number, opener: string | undefined, authority: boolean): number {
  const closer = opener === undefined ? undefined : TOKEN_CLOSER[opener];
  const runs = closer === undefined ? PLAIN_TOKEN_RUNS : DELIMITED_TOKEN_RUNS[opener as string];
  let end = from;
  let depth = 0;
  let inAuthority = authority;
  for (;;) {
    const run = inAuthority ? runs.authority : runs.rest;
    run.lastIndex = end;
    run.exec(input);
    end = Math.max(end, run.lastIndex);
    const ch = input[end];
    if (ch === undefined) break;
    if (closer !== undefined && ch === closer) {
      if (depth === 0) break;
      depth -= 1;
      end += 1;
    } else if (closer !== undefined && ch === opener) {
      depth += 1;
      end += 1;
    } else if (inAuthority && AUTHORITY_END.includes(ch)) {
      inAuthority = false;
    } else break;
  }
  while (end > from && TRAILING_PUNCTUATION.includes(input[end - 1])) end -= 1;
  return end;
}

/** 全角 / 兼容写法折成半角：全角点 ． ｡ -> . ，其余按 NFKC（１０ -> 10、ａ -> a、－ -> -）。 */
function foldHostText(text: string): string {
  return ASCII_ONLY_RE.test(text) ? text : text.replace(IDNA_DOT_RE, ".").normalize("NFKC");
}

/** 域名 / IPv4 整 token（不含端口）的脱敏结果；不需要脱敏时为 null。 */
function redactHostToken(token: string, known: ReadonlySet<string>): string | null {
  if (known.has(token.toLowerCase())) return INTERNAL_HOST_PLACEHOLDER;
  // 先折成半角，数字结尾的 token 才与半角写法走同一套字面量规则：１０.０.０.１ 即 10.0.0.1，１０.５ 仍是小数
  const folded = foldHostText(token);
  const lower = folded.toLowerCase();
  if (DOTTED_QUAD_RE.test(folded)) return isNonPublicIpLiteralStrict(folded) ? INTERNAL_HOST_PLACEHOLDER : null;
  if (classifyIpHost(lower) !== "not_ip") {
    // 末段是数字的 token 不可能是域名（版本号 / 小数 / 日期原样保留）；只认排在 - / _ / 非 ASCII 字符之后收尾的完整点分四段：
    // mirror-10.0.0.1、10.0.0.1-10.0.0.9、地址是10.0.0.1
    const tail = folded.length <= 255 ? QUAD_TAIL_RE.exec(folded) : null;
    if (!tail || !LITERAL_BOUNDARY_RE.test(tail[1])) return null;
    // 没被替换的部分保留原拼写：四段数字对应原 token 里折叠后与之相等的最短后缀
    let cut = folded === token ? tail[1].length : -1;
    for (let k = token.length - 1; cut < 0 && k >= 0 && token.length - k <= tail[2].length; k -= 1) {
      if (foldHostText(token.slice(k)) === tail[2]) cut = k;
    }
    const rawPrefix = cut < 0 ? tail[1] : token.slice(0, cut);
    const prefix = redactLiteralPrefix(rawPrefix, known);
    const quad = isNonPublicIpLiteralStrict(tail[2]) ? INTERNAL_HOST_PLACEHOLDER : null;
    return prefix === rawPrefix && quad === null ? null : `${prefix}${quad ?? (cut < 0 ? tail[2] : token.slice(cut))}`;
  }
  if (lower === "localhost") return INTERNAL_HOST_PLACEHOLDER;
  // 单段名字只有在已知主机清单里才会命中
  if (!lower.includes(".") && !known.size) return null;
  // 域名按 IDNA ASCII 形式整体分类，与 URL 里同一主机经 WHATWG 归一化后的结论一致；没有合法 ASCII 形式的按折叠后的拼写分类
  const ascii = hostToAscii(lower) ?? lower;
  if (known.has(ascii)) return INTERNAL_HOST_PLACEHOLDER;
  return ascii.includes(".") && isInternalHost(ascii) ? INTERNAL_HOST_PLACEHOLDER : null;
}

/** 同一 token 里排在 IP 字面量之前的那一段（mirror-、地址是、lab.home.arpa-）：去掉收尾的 - / _（含全角写法）后按域名 token 脱敏。 */
function redactLiteralPrefix(prefix: string, known: ReadonlySet<string>): string {
  const sep = /[-_\uFF0D\uFF3F]$/.test(prefix) ? prefix.slice(-1) : "";
  const head = prefix.slice(0, prefix.length - sep.length);
  if (!head || LABEL_DOT_END_RE.test(head)) return prefix;
  return `${redactHostToken(head, known) ?? head}${sep}`;
}

const NO_KNOWN_HOST_SET: ReadonlySet<string> = new Set<string>();
const knownHostSets = new WeakMap<readonly string[], ReadonlySet<string>>();

function knownHostSet(hosts: readonly string[]): ReadonlySet<string> {
  if (!hosts.length) return NO_KNOWN_HOST_SET;
  let set = knownHostSets.get(hosts);
  if (!set) {
    // 每个主机同时登记原始拼写与 IDNA ASCII 形式：远端写成 punycode / 百分号编码、正文写成 Unicode（或反过来）时仍按同一主机命中
    set = new Set(
      hosts
        .map((h) => h.trim().toLowerCase().replace(/^\[|\]$/g, ""))
        .flatMap((h) => [h, hostToAscii(h) ?? h])
        .filter(Boolean),
    );
    knownHostSets.set(hosts, set);
  }
  return set;
}

function redactText(input: string, known: ReadonlySet<string>): string {
  if (!input) return input;
  // 域名 / IPv4 token：紧跟在 . 之后的（.env.local）不动；脱敏时连同 :port 一起吞掉
  const hostAt = (index: number, matched?: string): { text: string; consumed: number } => {
    let token = matched;
    if (token === undefined) {
      HOST_AT_RE.lastIndex = index;
      token = HOST_AT_RE.exec(input)?.[0];
    }
    if (!token) return { text: input[index], consumed: 1 };
    const redacted = input[index - 1] === "." ? null : redactHostToken(token, known);
    if (redacted === null) return { text: token, consumed: token.length };
    let consumed = token.length;
    if (redacted.endsWith(INTERNAL_HOST_PLACEHOLDER)) {
      PORT_AT_RE.lastIndex = index + consumed;
      consumed += PORT_AT_RE.exec(input)?.[0].length ?? 0;
    }
    return { text: redacted, consumed };
  };
  let out = "";
  let last = 0;
  REDACTION_RE.lastIndex = 0;
  for (let m = REDACTION_RE.exec(input); m; m = REDACTION_RE.exec(input)) {
    const g = m.groups ?? {};
    let text = m[0];
    let consumed = m[0].length;
    if (g.url !== undefined) {
      const end = tokenEnd(input, m.index + m[0].length, input[m.index - 1], true);
      consumed = end - m.index;
      text = input.slice(m.index, end);
      // 完整 URL 交给 WHATWG 解析：公网 URL 成原子 token 原样保留；host 缺失或解析异常一律按内网遮蔽
      if (urlHostVerdict(text) !== "public") text = `[${INTERNAL_HOST_PLACEHOLDER}]`;
    } else if (g.scp !== undefined) {
      const end = tokenEnd(input, m.index + m[0].length, input[m.index - 1], false);
      if (end === m.index + m[0].length) {
        // 没有路径就不是 SCP 远端：只放过 user@，主机留给后面的规则
        consumed = m[0].indexOf("@") + 1;
        text = m[0].slice(0, consumed);
      } else {
        consumed = end - m.index;
        text = input.slice(m.index, end);
        const host = remoteUrlHost(text);
        if (host && isInternalHost(host)) text = `[${INTERNAL_HOST_PLACEHOLDER}]`;
      }
    } else if (g.bracket !== undefined) {
      // 紧跟在标识符 / 闭括号之后的 [::2]、[::] 是切片语法，不是地址
      const slice = /[\w\])]/.test(input[m.index - 1] ?? "") && /^::[0-9a-f]{0,4}$/i.test(g.bracketAddr);
      if (!slice && (isNonPublicIpLiteralStrict(g.bracketAddr) || known.has(g.bracketAddr.toLowerCase()))) text = `[${INTERNAL_HOST_PLACEHOLDER}]`;
    } else if (g.v6 !== undefined) {
      let addr = g.v6Addr;
      let zone = g.v6Zone ?? "";
      let trailing = "";
      // 「地址 fe80::1: 不通」的尾随冒号不属于字面量，其后的内容也就不是它的 zone
      if (addr.endsWith(":") && !addr.endsWith("::") && !parseIpv6Literal(addr)) {
        addr = addr.slice(0, -1);
        zone = "";
        trailing = ":";
      }
      // 候选连同完整的 %zone 整段交给 parseIpv6Literal：zone 的每个合法字符（含 . ）都属于字面量，绝不按句末标点裁掉，带 zone 即非公网。
      // 文本语法例外只留给既无十六进制位又无 zone 的裸 ::（作用域运算符）；时间戳 12:34:56、MAC 解析不成地址，退回按域名 token 处理
      const literal = addr + zone;
      if ((zone !== "" || /[0-9a-f]/i.test(addr)) && parseIpv6Literal(literal)) {
        const internal = isNonPublicIpLiteralStrict(literal) || known.has(literal.toLowerCase());
        text = `${redactLiteralPrefix(g.v6Prefix, known)}${internal ? INTERNAL_HOST_PLACEHOLDER : literal}${trailing}`;
        consumed = g.v6Prefix.length + literal.length + trailing.length;
      } else {
        ({ text, consumed } = hostAt(m.index));
      }
    } else {
      ({ text, consumed } = hostAt(m.index, m[0]));
    }
    out += input.slice(last, m.index) + text;
    last = m.index + Math.max(consumed, 1);
    REDACTION_RE.lastIndex = last;
  }
  return out + input.slice(last);
}

/** 把任意文本里的内网 URL / IP（含无括号 IPv6）/ SCP 远端 / 内网主机名替换为占位符（公网地址与站内相对路由不受影响）。单趟完成且幂等。 */
export function redactInternalHosts(input: string): string {
  return redactText(input, NO_KNOWN_HOST_SET);
}

/**
 * 在内网地址脱敏之上，再把检出租用的已知内网主机名（含单段 nas 这类不进通用域名规则的）按整 token 替换为占位符：
 * 可吞掉 :port，只在整个域名 token 等于该主机时命中（nas 命中，nasa / nas-repo / nas.example.com 不命中）。
 */
export function redactKnownHosts(input: string, hosts: readonly string[]): string {
  return redactText(input, knownHostSet(hosts));
}

/** 递归净化成员 DTO：*Url 字段若指向内网直接置 null，其余字符串遮蔽内网 host / IP；
 * 宿主桥节点 / Orca installationId 等内部身份字段对非所有者整体移除。 */
const INTERNAL_IDENTITY_KEYS = new Set(["hostNodeId", "nodeId", "installationId"]);

const NO_KNOWN_HOSTS: readonly string[] = [];

function stripHostsDeep<T>(value: T, hosts: readonly string[], key?: string): T {
  if (typeof value === "string") {
    if (key && /url$/i.test(key) && /^[a-z][a-z0-9+.-]*:\/\//i.test(value.trim())) return (isInternalWebUrl(value) ? null : value) as T;
    return (hosts.length ? redactKnownHosts(value, hosts) : redactInternalHosts(value)) as T;
  }
  if (Array.isArray(value)) return value.map((v) => stripHostsDeep(v, hosts, key)) as T;
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([k]) => !INTERNAL_IDENTITY_KEYS.has(k))
        .map(([k, v]) => [k, stripHostsDeep(v, hosts, k)]),
    ) as T;
  }
  return value;
}

export function stripInternalHostsDeep<T>(value: T, key?: string): T {
  return stripHostsDeep(value, NO_KNOWN_HOSTS, key);
}

/** stripInternalHostsDeep 之上再按检出已知内网主机清单脱敏每个字符串（如 linkedPr / linkedIssue 这类自由 JSON）。 */
export function stripKnownHostsDeep<T>(value: T, hosts: readonly string[]): T {
  return stripHostsDeep(value, hosts);
}

/** 远端主机 -> 成员可见的平台标识：GitHub / GitLab / 内网 Git / 公网主机名。 */
export function memberRemoteHostLabel(host: string | null | undefined): string | null {
  const h = (host ?? "").trim().toLowerCase();
  if (!h) return null;
  if (host?.trim() === INTERNAL_HOST_PLACEHOLDER) return INTERNAL_GIT_LABEL;
  if (h === "github.com" || h.endsWith(".github.com")) return "GitHub";
  if (isInternalHost(h)) return INTERNAL_GIT_LABEL;
  if (h === "gitlab.com" || h.includes("gitlab")) return "GitLab";
  return h;
}

/**
 * canonical remote key 的成员投影：内网主机的 key 换成 `git:内网地址/<仓库短名>`（不带主机、端口与 owner 路径）；
 * GitHub / 公网主机的 key 以及不是远端的 key（folder / local-git / split 等）原样返回。幂等。
 */
export function memberSafeRemoteKey(key: string): string {
  // canonical 远端 key 必有 `<host>/<path>`；`git:<installationId>:<repoId>` 这类本地归并 key 没有斜杠，不在此列
  const m = /^git:([^/]+)\/(.+)$/i.exec(key.trim());
  if (!m) return key;
  const host = hostOfHostPort(m[1]);
  if (!isInternalHost(host)) return key;
  const short = m[2].split("/").filter(Boolean).pop();
  return short ? `git:${INTERNAL_HOST_PLACEHOLDER}/${short}` : `git:${INTERNAL_HOST_PLACEHOLDER}`;
}

/** canonical remote key（github:owner/repo、git:host/owner/repo）-> 成员可见的脱敏仓库简称。 */
export function memberRemoteKeyLabel(key: string | null | undefined): string | null {
  const raw = (key ?? "").trim();
  if (!raw) return null;
  if (/^github:/i.test(raw)) return `GitHub ${raw.slice("github:".length)}`;
  const body = raw.replace(/^git:/i, "");
  const slash = body.indexOf("/");
  const host = hostOfHostPort(slash === -1 ? body : body.slice(0, slash));
  const repoPath = slash === -1 ? "" : body.slice(slash + 1);
  const label = memberRemoteHostLabel(host) ?? INTERNAL_GIT_LABEL;
  if (label === INTERNAL_GIT_LABEL) {
    // 内网仓库只保留仓库短名，不带 owner 路径与主机
    const short = repoPath.split("/").filter(Boolean).pop();
    return short ? `${INTERNAL_GIT_LABEL} · ${short}` : INTERNAL_GIT_LABEL;
  }
  return repoPath ? `${label} ${repoPath}` : label;
}
