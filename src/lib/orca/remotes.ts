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
// U+FEFF 在 JS 里算 \s，在主机名里却是 IDNA 忽略的格式字符
const NOT_A_BARE_HOST_RE = /(?!\uFEFF)\s|[/\\?#@:[\]]/;

/**
 * 主机名超过这么多 UTF-16 单元就不交给 URL 解析器（合法 DNS 名称的 ASCII 形式最多 253 字节，余量留给全角与 IDNA 忽略字符）：
 * Linux x64 的 Node 上 WHATWG URL 的 IDNA 转换随非 ASCII 标签数平方增长，超长主机名会同步卡住事件循环。
 * 超长的裸主机名按可见拼写分类，主机部分超长的 URL 视为无法解析，按内网处理（fail-closed）。
 */
const MAX_PARSED_HOST_UNITS = 1024;
const tooLongToParse = (host: string) => host.length > MAX_PARSED_HOST_UNITS;

/**
 * 域名的 WHATWG ASCII 形式（百分号解码 + IDNA / UTS #46：全角字母数字、全角点 ． ｡ 。、大小写与兼容字符归一，非 ASCII 标签转 punycode），
 * 与 `new URL()` 解析 http(s) 地址得到的 hostname 是同一个结果，所以裸域名、SCP 主机、远端 key 与 URL 的分类口径一致。
 * 纯 ASCII 且不含 % 的输入原样返回；IPv6 字面量、带端口 / userinfo 的输入以及没有合法 ASCII 形式的域名返回 null，调用方按原始拼写分类。
 */
export function hostToAscii(host: string): string | null {
  if (PLAIN_ASCII_HOST_RE.test(host)) return host;
  if (NOT_A_BARE_HOST_RE.test(host) || tooLongToParse(host)) return null;
  try {
    return new URL(`http://${host}/`).hostname || null;
  } catch {
    return null;
  }
}

const ASCII_ONLY_RE = /^[\x00-\x7f]*$/;
/** UTS #46 的四个标签分隔符里非 ASCII 的三个：。 ． ｡ */
const IDNA_DOT_RE = /[\u3002\uFF0E\uFF61]/g;
/**
 * IDNA 忽略、肉眼也看不见的码点（字符类片段）。标签字符、。 之后的前瞻与可见拼写的剥离都只用这一个定义，三处不会各认各的：
 * 格式字符 \p{Cf}（软连字符 U+00AD、零宽字符、BOM、方向标记等），加上 Default_Ignorable_Code_Point 里不属于 \p{Cf} 的码点——
 * U+034F、U+115F / U+1160、U+17B4 / U+17B5、U+180B–U+180D、U+180F、U+3164、U+FE00–U+FE0F、U+FFA0 与补充平面的变体选择符 U+E0100–U+E01EF 等。
 * UTS #46 映射为「忽略」的码点全部在这个集合里。
 */
const IDNA_IGNORED_CHAR_SOURCE = String.raw`\p{Cf}\p{Default_Ignorable_Code_Point}`;
// 经 new RegExp 构造：\p{…} 超出 tsconfig ES2017 的字面量语法检查
const INVISIBLE_RE = new RegExp(`[${IDNA_IGNORED_CHAR_SOURCE}]`, "gu");

/**
 * 可见拼写：IDNA 点 。 ． ｡ 折成 . ，其余按 NFKC 折成半角（１０ -> 10、ａ -> a、－ -> -），
 * 并去掉 IDNA 忽略字符（IDNA_IGNORED_CHAR_SOURCE：软连字符 U+00AD、零宽字符、BOM、方向标记、U+034F、变体选择符等）。
 */
function foldHostText(text: string): string {
  return ASCII_ONLY_RE.test(text) ? text : text.replace(IDNA_DOT_RE, ".").normalize("NFKC").replace(INVISIBLE_RE, "");
}

/**
 * 小写主机的 WHATWG ASCII 形式（IDNA 自己会忽略软连字符、零宽空格、BOM、U+034F 等）；因为夹了 IDNA 不接受的不可见字符
 * （零宽连字符、方向标记等）而没有合法形式的，按去掉 IDNA 忽略字符后的可见拼写再取一次——看起来是同一个主机，结论也相同。
 */
function asciiHostForm(lower: string): string | null {
  const ascii = hostToAscii(lower);
  if (ascii !== null || ASCII_ONLY_RE.test(lower)) return ascii;
  const visible = lower.replace(INVISIBLE_RE, "");
  return visible === lower ? null : hostToAscii(visible);
}

/**
 * 没有合法 ASCII 形式的小写主机的可见拼写。ssh / git URL 的 opaque host 里非 ASCII 字符是百分号编码的，先解码再折叠，
 * 其中的 IDNA 点（含尾部的根点 ． ｡ 。）才与直接写出来的是同一个结论。
 */
function visibleHostName(lower: string): string {
  const visible = foldHostText(lower).toLowerCase();
  if (!lower.includes("%")) return visible;
  try {
    const decoded = foldHostText(decodeURIComponent(lower)).toLowerCase();
    // 解码后只剩点（其余都是 IDNA 忽略字符）的不是主机名，仍按原文
    return /[^.]/.test(decoded) ? decoded : visible;
  } catch {
    // 不是合法的百分号编码
    return visible;
  }
}

/**
 * 主机的分类 / 比对规范形（isInternalHost、已知主机清单与文本整 token 比对共用）：小写、去方括号，
 * 域名取 WHATWG ASCII 形式（没有合法形式时取可见拼写）并去掉尾部的 DNS 根点：nas. / ｎａｓ． 即 nas，lab.home.arpa. 即 lab.home.arpa。
 * IPv6 字面量原样返回（zone 里的点属于字面量）。
 */
export function canonicalHostName(host: string): string {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (h.includes(":")) return h;
  return (asciiHostForm(h) ?? visibleHostName(h)).replace(/\.+$/, "");
}

/**
 * 内网 / 局域网 / 回环 / 链路本地 / CGNAT 主机（RFC1918、.local/.lan/.internal/.corp 等、IPv6 ULA 与内嵌 IPv4）。
 * 域名一律先取 WHATWG ASCII 形式再分类：lab.home.ａｒｐａ 即 lab.home.arpa（内网），svc.home.arpa．例子.com 是公网域名。
 */
export function isInternalHost(host: string): boolean {
  const h = canonicalHostName(hostOfHostPort(host.trim().toLowerCase()).replace(/\.$/, ""));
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
// URL 先取完整 authority（到第一个 / ? # \ 为止，其中 IDNA 的全角字母数字、－ ＿、全角点 ． ｡ 与 IDNA 忽略字符属于主机名，不算正文标点），
// 之后的路径 / 查询串与 SCP 的路径一直延伸到空白或中文 / 全角标点；只有 token 前紧邻一个开定界符（ ( [ { < " ' ` ）时，才在与之配对的闭定界符处结束。
// 域名 token 是以 . ． ｡ 。 连接的完整标签序列，标签是连续的字母 / 数字 / 组合记号 / IDNA 忽略字符（IDNA_IGNORED_CHAR_SOURCE）/ - / _
// 及其全角写法 － ＿（Unicode 感知，ASCII 与非 ASCII、全角与半角混排仍是同一个标签），整体取 IDNA ASCII 形式交给 isInternalHost 分类，绝不匹配其内部子串；
// 标签中途若开始一个 URL / SCP 远端（见https://…），域名 token 在那里结束。
// 。 既是 IDNA 的标签分隔符又是中文句号，分不清时一律按句号读（fail-closed：宁可多遮一个写法罕见的公网域名，也不让中文正文里的内网主机透出）。
// 它后面紧跟（可隔着 IDNA 忽略字符）ASCII / 全角 ASCII 字母数字（docs。home。arpa、svc.home.arpa。example.com），或后面的标签之后还有
// . ． ｡ 这样明确的域名点（svc.home.arpa。例子.com）时连接标签，否则是句号（lab.home.arpa。下一句）。后面的标签之后又是一个 。 的不算：
// 裸文本里的 svc.home.arpa。例子。com 与「lab.home.arpa。已完成。CI 通过」是同一个形状，第一个 。 按句号读，前面的内网主机照常脱敏。
// 。 之后只剩一个标签（lab.home.arpa。CI 已通过、https://lab.home.arpa。CI 已通过）同样有歧义，见 redactHostToken 与 redactText 的 URL 分支。
// 。 连出的候选若没有合法的主机形式（10.0.0.1。2 分钟），。 退回句号，各段各自分类。
// URL 的 authority 里多三种没有歧义的情形（readAuthorityDots）：标签之后就是路径或 :端口；标签与 / ? # \ : 之间的 。 是 DNS 根点
// （https://docs.home.arpa。/x）；主机后面明确跟着路径或端口时，其中一连串 。 都连接标签（https://svc.home.arpa。例子。com/org/r/pull/1）。
// SCP 主机的最后一个标签与 : 之间的 。 同样是根点（git@docs.home.arpa。:org/r.git）。
// 无括号 IPv6 的候选连同紧跟其后的完整 %zone 一起匹配；zone 只用 ip-literal 的 IPV6_ZONE_ID_SOURCE 这一套语法，地址连同 %zone 整段分类。
// 正则一律经 new RegExp 构造：命名分组、后行断言与 \p{…} 超出 tsconfig ES2017 的字面量语法检查。
const TOKEN_STOP = String.raw`\s\u2018\u2019\u201c\u201d\u3000-\u303f\uff00-\uffef`;
const IDNA_DOTS = String.raw`\uFF0E\uFF61`;
const FULLWIDTH_HYPHENS = String.raw`\uFF0D\uFF3F`;
// 拼进字符类时放在最后（以字面量 - 收尾）
const LABEL_CLASS = String.raw`\p{L}\p{N}\p{M}${IDNA_IGNORED_CHAR_SOURCE}_${FULLWIDTH_HYPHENS}-`;
const LABEL_CHAR = `[${LABEL_CLASS}]`;
const ASCII_ALNUM = String.raw`A-Za-z0-9\uFF10-\uFF19\uFF21-\uFF3A\uFF41-\uFF5A`;
/** 。 之后紧跟（可隔着 IDNA 忽略字符）ASCII 字母数字或其全角写法。 */
const ASCII_LABEL_AHEAD = String.raw`[${IDNA_IGNORED_CHAR_SOURCE}]*[${ASCII_ALNUM}]`;
/** 连接标签的 。（SCP 主机与无括号 IPv6 的前缀用）。 */
const IDEOGRAPHIC_DOT = String.raw`\u3002(?=${ASCII_LABEL_AHEAD}|${LABEL_CHAR}+[.${IDNA_DOTS}]${LABEL_CHAR})`;
const URL_HEAD = String.raw`\b[a-z][a-z0-9+.-]{0,31}:\/\/`;
/** 紧跟在一个标签之后（中间可以隔着 IDNA 忽略字符）：DNS 根点的位置。 */
const AFTER_LABEL = String.raw`(?<=(?![${IDNA_IGNORED_CHAR_SOURCE}])${LABEL_CHAR}[${IDNA_IGNORED_CHAR_SOURCE}]*)`;
// 主机的最后一个标签与 : 之间可以有一个 。 根点
const SCP_HEAD = String.raw`(?<![a-z0-9_.@-])[a-z0-9_.-]{1,64}@(?:\[[0-9a-f:.]+(?:%${IPV6_ZONE_ID_SOURCE})?\]|(?:[.${IDNA_DOTS}${LABEL_CLASS}]|${IDEOGRAPHIC_DOT}){1,253}(?:${AFTER_LABEL}\u3002)?):`;
const TOKEN_BREAK = `(?!${URL_HEAD}|${SCP_HEAD})`;
const LABEL = `${LABEL_CHAR}(?:${TOKEN_BREAK}${LABEL_CHAR})*`;
// 域名 token 里的 。 按真正会被匹配的标签判断（标签在 URL / SCP 头部之前结束）
const HOST_DOT = String.raw`(?:[.${IDNA_DOTS}]|\u3002(?=${ASCII_LABEL_AHEAD}|${LABEL}[.${IDNA_DOTS}]${TOKEN_BREAK}${LABEL_CHAR}))`;
const HOST_TOKEN_SOURCE = `${LABEL}(?:${HOST_DOT}${TOKEN_BREAK}${LABEL})*`;
const REDACTION_RE = new RegExp(
  [
    `(?<url>${URL_HEAD})`,
    `(?<scp>${SCP_HEAD})`,
    String.raw`(?<bracket>\[(?<bracketAddr>[0-9a-f:.]+(?:%${IPV6_ZONE_ID_SOURCE})?)\](?::\d{1,5})?)`,
    // 前缀是同一 token 里排在地址之前的部分（mirror-、地址、lab.home.arpa-），以 - / _（含全角写法）、。 或非 ASCII 字符收尾；
    // 地址之后要么是完整的 %zone，要么不能再接标签字符（否则只是更长 token 的一段）
    String.raw`(?<v6>(?<![.${IDNA_DOTS}\[${LABEL_CLASS}])(?<v6Prefix>(?:(?:[.${IDNA_DOTS}${LABEL_CLASS}]|${IDEOGRAPHIC_DOT})*(?:[-_${FULLWIDTH_HYPHENS}\u3002]|(?![\x00-\x7f])[\p{L}\p{N}\p{M}${IDNA_IGNORED_CHAR_SOURCE}]))?)(?<v6Addr>(?:[0-9a-f]{0,4}:){2,8}[0-9a-f]{0,4}(?:(?:\.\d{1,3}){3})?)(?:(?<v6Zone>%${IPV6_ZONE_ID_SOURCE})|(?![a-z0-9_:]|\.[a-z0-9_])))`,
    `(?<host>${HOST_TOKEN_SOURCE})`,
  ].join("|"),
  "giu",
);
const HOST_AT_RE = new RegExp(HOST_TOKEN_SOURCE, "yiu");
const PORT_AT_RE = new RegExp(String.raw`:\d{1,5}(?![\p{L}\p{N}_])`, "yu");
const DOTTED_QUAD_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const QUAD_TAIL_RE = /^(.*?)(\d{1,3}(?:\.\d{1,3}){3})$/;
const LITERAL_BOUNDARY_RE = /(?:[-_]|[^\x00-\x7f])$/;
const LABEL_DOT_RE = /[.\u3002\uFF0E\uFF61]/;
const LABEL_DOT_END_RE = /[.\u3002\uFF0E\uFF61]$/;
const SINGLE_LABEL_RE = new RegExp(`^${LABEL_CHAR}+$`, "u");
const TOKEN_CLOSER: Readonly<Record<string, string>> = { "(": ")", "[": "]", "{": "}", "<": ">", '"': '"', "'": "'", "\x60": "\x60" };
/** authority 在这些字符处结束（WHATWG 对 http(s) 把 \ 当作 /）。 */
const AUTHORITY_END = "/?#\\";
const HARD_DOTS = ".\uFF0E\uFF61";
/** authority 里标签与这些字符之间的 。 是 DNS 根点。 */
const AUTHORITY_ROOT_END = "/?#\\:";
/** token 末尾不属于它的句末标点（全角点与 。 只可能出现在 authority 末尾）。 */
const TRAILING_PUNCTUATION = ".,;:!?\u3002\uFF0E\uFF61";

const ASCII_LABEL_AT_RE = new RegExp(ASCII_LABEL_AHEAD, "yu");
/** 结束在这里的标签整个是 ASCII（含全角写法、- _ 与 IDNA 忽略字符）：com。/、arpa。/ 的 。 之前。 */
const ASCII_LABEL_BEFORE_AT_RE = new RegExp(String.raw`(?<=(?<!${LABEL_CHAR})[${ASCII_ALNUM}${IDNA_IGNORED_CHAR_SOURCE}_${FULLWIDTH_HYPHENS}-]+)`, "yu");
const LABEL_RUN_AT_RE = new RegExp(`${LABEL_CHAR}*`, "yu");
/** 一个标签之后以 . ． ｡ 连着的其余标签，末尾可以带一个根点。 */
const DOTTED_LABELS_AT_RE = new RegExp(`(?:[.${IDNA_DOTS}]${LABEL_CHAR}+)*[.${IDNA_DOTS}]?`, "yu");
const AFTER_LABEL_AT_RE = new RegExp(AFTER_LABEL, "yu");
/** 主机之后明确是 URL 的其余部分：路径或 :端口（? 与 # 不算：「可以吗?」「问题#12」是正文）。 */
const URL_REST_AT_RE = /\/|:\d/y;
/** joins：在 authority 里连接标签的 。 的下标；roots：其中的 DNS 根点。 */
type AuthorityDots = { joins: ReadonlySet<number>; roots: ReadonlySet<number> };
const NO_AUTHORITY_DOTS: AuthorityDots = { joins: new Set<number>(), roots: new Set<number>() };

/** sticky 正则从 index 起匹配到的结尾下标；不匹配时为 -1。 */
function matchEndAt(re: RegExp, text: string, index: number): number {
  re.lastIndex = index;
  return re.test(text) ? re.lastIndex : -1;
}

/**
 * 。 在 URL authority 里的读法（文本里每个 。 都按「它在 authority 里」定一次，tokenEnd 只查走到的那些）。
 * 与裸域名相同的两种：。 后面紧跟（可隔着 IDNA 忽略字符）ASCII / 全角 ASCII 字母数字，或后面的标签之后是 . ． ｡ 再接标签。
 * authority 里多出来的三种，主机后面都明确跟着 URL 的其余部分，没有句号的读法：
 * 后面的标签之后就是路径或 :端口（https://svc.home.arpa。io/x）；
 * 标签（其后可以隔着 IDNA 忽略字符）与 / ? # \ : 之间的 。 是 DNS 根点（https://docs.home.arpa。/x）；
 * 一连串 。：。 紧跟在标签之后，后面的标签（连同以 . ． ｡ 接着的其余标签）之后或者就是路径 / :端口，或者又是一个同样成立的 。
 * （https://svc.home.arpa。例子。com/org/r/pull/1）。
 * 这一串的收尾也可以是 。 根点：后面是 :端口 时与 . ． ｡ 根点相同（https://svc.home.arpa。例子。com。:8443/org/r）；后面是路径时只在根点收尾的标签整个是 ASCII
 * 时算（com。/org/r、arpa。/team/r）——中文标签收尾的 https://lab.home.arpa。已完成。/etc/hosts 是正文，与 https://svc.home.arpa。例子。公司。/org/r 同形，仍按句号读。
 * 没有路径 / 端口收尾的一串 。 不算（fail-closed）：https://lab.home.arpa。已完成。CI 通过 与 https://svc.home.arpa。例子。com 的第一个 。 仍是句号。
 * 从右往左一趟：一个 。 只看它后面那一段标签和这段之后的那个字符，后者是 。 时沿用已经得出的结论，每段只扫一次（线性，链长不限）。
 */
function readAuthorityDots(input: string): AuthorityDots {
  let at = input.lastIndexOf("\u3002");
  if (at === -1) return NO_AUTHORITY_DOTS;
  const joins = new Set<number>();
  const roots = new Set<number>();
  // 一连串 。 里已经成立的那些：排在它前面、与它只隔着标签的 。 沿用它的结论
  const chained = new Set<number>();
  for (; at !== -1; at = at === 0 ? -1 : input.lastIndexOf("\u3002", at - 1)) {
    // 根点与一连串 。 只在 。 紧跟着一个标签时成立：authority 开头、@ 或方括号 IPv6 之后的 。 不算
    const afterLabel = matchEndAt(AFTER_LABEL_AT_RE, input, at) !== -1;
    const labelEnd = matchEndAt(LABEL_RUN_AT_RE, input, at + 1);
    const labelNext = input[labelEnd] ?? "";
    if (labelEnd === at + 1) {
      // 后面没有标签：后面是 authority 的结尾或端口时是根点
      if (afterLabel && labelNext && AUTHORITY_ROOT_END.includes(labelNext)) {
        joins.add(at);
        roots.add(at);
        // 根点之后明确是 URL 的其余部分时，排在它前面的那串 。 沿用这个结论（与 . ． ｡ 根点相同）：:端口 没有句号的读法；
        // 路径只在根点收尾的标签整个是 ASCII 时算（com。/org/r），「。已完成。/etc/hosts 已更新」是正文，仍按句号读（fail-closed）
        if (labelNext === "/" ? matchEndAt(ASCII_LABEL_BEFORE_AT_RE, input, at) !== -1 : matchEndAt(URL_REST_AT_RE, input, at + 1) !== -1) chained.add(at);
      }
      continue;
    }
    const end = matchEndAt(DOTTED_LABELS_AT_RE, input, labelEnd);
    if (afterLabel && (input[end] === "\u3002" ? chained.has(end) : matchEndAt(URL_REST_AT_RE, input, end) !== -1)) chained.add(at);
    if (
      chained.has(at) ||
      matchEndAt(URL_REST_AT_RE, input, labelEnd) !== -1 ||
      matchEndAt(ASCII_LABEL_AT_RE, input, at + 1) !== -1 ||
      (labelNext !== "" && HARD_DOTS.includes(labelNext) && matchEndAt(LABEL_RUN_AT_RE, input, labelEnd + 1) > labelEnd + 1)
    ) {
      joins.add(at);
    }
  }
  return { joins, roots };
}

type TokenRuns = { authority: RegExp; rest: RegExp };

/** 从给定位置起连续属于 token 的字符（sticky，线性）：不含空白 / 中文与全角标点，也不含需要逐个判定配对的定界符。 */
function tokenRuns(delimiters: string): TokenRuns {
  const excluded = [...delimiters].map((ch) => `\\u{${ch.codePointAt(0)!.toString(16)}}`).join("");
  const plain = (extra: string) => `[^${TOKEN_STOP}${excluded}${extra}]`;
  return {
    // IDNA 忽略字符（U+FEFF 在 JS 里算 \s，U+FFA0 落在全角标点的区间里）在 authority 里属于主机名，U+FEFF 在路径里是普通字符，都不结束 token。
    // authority 里的 。 不在这里：它连不连接标签由 readAuthorityDots 定，tokenEnd 逐个查
    authority: new RegExp(String.raw`(?:${plain(String.raw`/?#\\`)}|[${IDNA_DOTS}${FULLWIDTH_HYPHENS}${IDNA_IGNORED_CHAR_SOURCE}]|(?=[\uff00-\uffef])[\p{L}\p{N}])*`, "yu"),
    rest: new RegExp(String.raw`(?:${plain("")}|\uFEFF)*`, "yu"),
  };
}

const PLAIN_TOKEN_RUNS = tokenRuns("");
const DELIMITED_TOKEN_RUNS: Readonly<Record<string, TokenRuns>> = Object.fromEntries(
  Object.entries(TOKEN_CLOSER).map(([opener, closer]) => [opener, tokenRuns(opener === closer ? opener : opener + closer)]),
);

const SPECIAL_URL_SCHEMES = new Set(["http", "https", "ws", "wss", "ftp", "file"]);

/**
 * URL 文本里主机部分的原文（去掉 userinfo 与端口），起止位置按 WHATWG URL 解析器的规则找：
 * 1. 去掉首尾的 C0 控制字符与空格，删掉任意位置的 tab、CR、LF；
 * 2. scheme 是字母开头、由字母数字与 + - . 组成、以 : 结尾的前缀；
 * 3. 特殊 scheme（http、https、ws、wss、ftp、file）之后跳过任意个 / 与 \（一个都没有也一样），authority 到 / \ ? # 为止；
 *    其他 scheme 只有紧跟 // 时才有 authority，到 / ? # 为止；
 * 4. 主机在 authority 最后一个 @ 之后，末尾的 :端口（数字）不算。
 * 没有 scheme 或没有 authority 时为空串。
 */
function urlHostPart(raw: string): string {
  let start = 0;
  let end = raw.length;
  while (start < end && raw.charCodeAt(start) <= 0x20) start++;
  while (end > start && raw.charCodeAt(end - 1) <= 0x20) end--;
  const url = raw.slice(start, end).replace(/[\t\n\r]/g, "");
  const scheme = /^[A-Za-z][A-Za-z0-9+.-]*:/.exec(url);
  if (!scheme) return "";
  const special = SPECIAL_URL_SCHEMES.has(scheme[0].slice(0, -1).toLowerCase());
  let rest = url.slice(scheme[0].length);
  if (special) rest = rest.replace(/^[/\\]+/, "");
  else if (rest.startsWith("//")) rest = rest.slice(2);
  else return "";
  const authority = rest.split(special ? /[/\\?#]/ : /[/?#]/, 1)[0];
  const host = authority.slice(authority.lastIndexOf("@") + 1);
  const colon = host.lastIndexOf(":");
  return colon !== -1 && !host.startsWith("[") && /^\d*$/.test(host.slice(colon + 1)) ? host.slice(0, colon) : host;
}

function urlHostname(raw: string): string | null {
  if (tooLongToParse(urlHostPart(raw))) return null;
  try {
    return new URL(raw).hostname;
  } catch {
    return null;
  }
}

/**
 * URL 的 host 判定：只看 WHATWG 解析出的 hostname（IP 字面量已归一化，分类只依赖数值，与原始写法无关）；
 * 解析失败为 invalid（调用方一律按内网处理，fail-closed，带 %zone 的方括号 IPv6 即属此类），没有 host 为 none。
 */
function urlHostVerdict(raw: string): "public" | "internal" | "none" | "invalid" {
  const host = urlHostname(raw);
  if (host === null) return "invalid";
  if (!host) return "none";
  return isInternalHost(host) ? "internal" : "public";
}

/** URL 的主机是否是内网地址（解析失败视为不安全）。 */
export function isInternalWebUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const verdict = urlHostVerdict(url.trim());
  return verdict === "internal" || verdict === "invalid";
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
 * joins 是 readAuthorityDots 给出的、在 authority 里连接标签的 。 的下标（SCP 远端只有路径，用不到）。
 */
function tokenEnd(input: string, from: number, opener: string | undefined, authority: boolean, joins: ReadonlySet<number> = NO_AUTHORITY_DOTS.joins): number {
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
    } else if (inAuthority && ch === "\u3002" && joins.has(end)) {
      end += 1;
    } else if (inAuthority && AUTHORITY_END.includes(ch)) {
      inAuthority = false;
    } else break;
  }
  while (end > from && TRAILING_PUNCTUATION.includes(input[end - 1])) end -= 1;
  return end;
}

/** token 里折叠后等于 tail 的最短后缀的起点（按码点从后往前数，线性）；原拼写对不上时为 -1。 */
function rawSuffixStart(token: string, tail: string): number {
  const chars = Array.from(token);
  let start = token.length;
  let need = tail.length;
  for (let i = chars.length - 1; i >= 0 && need > 0; i -= 1) {
    start -= chars[i].length;
    need -= foldHostText(chars[i]).length;
  }
  return need === 0 && foldHostText(token.slice(start)) === tail ? start : -1;
}

/**
 * 域名 / IPv4 整 token（不含端口）的脱敏结果；不需要脱敏时为 null。
 * 整体按 。 是域名点的读法分类；整体不必脱敏、而最后一个 。 之后只剩一个标签时（lab.home.arpa。CI 已通过、已完成。nas）分不清它是域名点还是句号，
 * 只要句号读法下有一段需要脱敏就按句号处理（fail-closed）：先看最后一个 。 之前的整段（docs。home。arpa。CI），再看 。 分出的每一段。
 * 。 之后是多段域名的（svc.home.arpa。example.com）没有歧义，只按整体分类。
 */
function redactHostToken(token: string, known: ReadonlySet<string>): string | null {
  const whole = redactWholeHostToken(token, known);
  const dot = token.lastIndexOf("\u3002");
  if (whole !== null || dot === -1) return whole;
  const tail = token.slice(dot + 1);
  if (LABEL_DOT_RE.test(tail)) return null;
  const head = redactWholeHostToken(token.slice(0, dot), known);
  if (head !== null) return `${head}\u3002${redactWholeHostToken(tail, known) ?? tail}`;
  return redactIdeographicParts(token, known);
}

/** 。 按句号读：分出的各段各自分类；没有一段需要脱敏时为 null。 */
function redactIdeographicParts(token: string, known: ReadonlySet<string>): string | null {
  const parts = token.split("\u3002");
  const redacted = parts.map((part) => (part ? redactWholeHostToken(part, known) : null));
  return redacted.some((r) => r !== null) ? parts.map((part, i) => redacted[i] ?? part).join("\u3002") : null;
}

function redactWholeHostToken(token: string, known: ReadonlySet<string>): string | null {
  const raw = token.toLowerCase();
  if (known.has(raw)) return INTERNAL_HOST_PLACEHOLDER;
  // 。 连出的候选没有合法的主机形式（10.0.0.1。2 分钟、lab.home.arpa。2 个）：。 退回句号
  if (token.includes("\u3002") && asciiHostForm(raw) === null) return redactIdeographicParts(token, known);
  // 先折成可见的半角拼写，数字结尾的 token 才与半角写法走同一套字面量规则：１０.０.０.１ 即 10.0.0.1，１０.５ 仍是小数
  const folded = foldHostText(token);
  const lower = folded.toLowerCase();
  if (DOTTED_QUAD_RE.test(folded)) return isNonPublicIpLiteralStrict(folded) ? INTERNAL_HOST_PLACEHOLDER : null;
  if (classifyIpHost(lower) !== "not_ip") {
    // 末段是数字的 token 不可能是域名（版本号 / 小数 / 日期原样保留）；只认排在 - / _ / 非 ASCII 字符之后收尾的完整点分四段：
    // mirror-10.0.0.1、10.0.0.1-10.0.0.9、地址是10.0.0.1
    const tail = folded.length <= 255 ? QUAD_TAIL_RE.exec(folded) : null;
    if (!tail || !LITERAL_BOUNDARY_RE.test(tail[1])) return null;
    // 没被替换的部分保留原拼写：四段数字对应原 token 里折叠后与之相等的最短后缀
    const cut = folded === token ? tail[1].length : rawSuffixStart(token, tail[2]);
    const rawPrefix = cut < 0 ? tail[1] : token.slice(0, cut);
    const prefix = redactLiteralPrefix(rawPrefix, known);
    const quad = isNonPublicIpLiteralStrict(tail[2]) ? INTERNAL_HOST_PLACEHOLDER : null;
    return prefix === rawPrefix && quad === null ? null : `${prefix}${quad ?? (cut < 0 ? tail[2] : token.slice(cut))}`;
  }
  if (lower === "localhost") return INTERNAL_HOST_PLACEHOLDER;
  // 单段名字只有在已知主机清单里才会命中
  if (!lower.includes(".") && !known.size) return null;
  // 域名按规范形整体分类（canonicalHostName：IDNA ASCII 形式，与 URL 里同一主机经 WHATWG 归一化后的结论一致；没有合法 ASCII 形式的取可见拼写）。
  // 规范形不带尾部的 DNS 根点（已知主机清单同样去掉），所以归一成 nas. 的写法（标签后面只剩一个软连字符标签）仍按 nas 命中
  const canonical = canonicalHostName(token);
  if (known.has(canonical)) return INTERNAL_HOST_PLACEHOLDER;
  return canonical.includes(".") && isInternalHost(canonical) ? INTERNAL_HOST_PLACEHOLDER : null;
}

/** 同一 token 里排在 IP 字面量之前的那一段（mirror-、地址是、lab.home.arpa-）：去掉收尾的 - / _（含全角写法）或 。 后按域名 token 脱敏。 */
function redactLiteralPrefix(prefix: string, known: ReadonlySet<string>): string {
  const sep = /[-_\uFF0D\uFF3F\u3002]$/.test(prefix) ? prefix.slice(-1) : "";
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
    // 每个主机同时登记原始拼写与规范形（IDNA ASCII 形式、不带尾部 DNS 根点）：远端写成 punycode / 百分号编码 / 带根点的 nas.、
    // 正文写成 Unicode / 不带根点的 nas（或反过来）时仍按同一主机命中
    set = new Set(
      hosts
        .map((h) => h.trim().toLowerCase().replace(/^\[|\]$/g, ""))
        .flatMap((h) => [h, canonicalHostName(h)])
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
  // 遇到第一个 URL 才定 。 在 authority 里的读法
  let authorityDots: AuthorityDots | undefined;
  let out = "";
  let last = 0;
  REDACTION_RE.lastIndex = 0;
  for (let m = REDACTION_RE.exec(input); m; m = REDACTION_RE.exec(input)) {
    const g = m.groups ?? {};
    let text = m[0];
    let consumed = m[0].length;
    if (g.url !== undefined) {
      authorityDots ??= readAuthorityDots(input);
      const end = tokenEnd(input, m.index + m[0].length, input[m.index - 1], true, authorityDots.joins);
      consumed = end - m.index;
      text = input.slice(m.index, end);
      // 完整 URL 交给 WHATWG 解析：公网 URL 成原子 token 原样保留；host 缺失或解析异常一律按内网遮蔽
      let verdict = urlHostVerdict(text);
      // 。 只会在 authority 里被接进 token；连出的 authority 解析不成合法 URL 时 。 退回句号，URL 在第一个 。 之前结束，其后的正文留给后面的规则。
      // 两种情形不在 。 处结束、整个 token 一起遮蔽：根点后面是路径 / 端口，没有句号读法；只因夹了 IDNA 不接受的不可见字符才解析失败的
      // （https://docs.example。<U+115F>internal/x 去掉它之后能解析），毛病不在 。 上，与不带 。 的同类 URL 一样整条按内网处理
      let stop = -1;
      if (verdict === "invalid" && text.includes("\u3002", m[0].length)) {
        const visible = text.replace(INVISIBLE_RE, "");
        if (visible === text || urlHostVerdict(visible) === "invalid") {
          stop = text.indexOf("\u3002", m[0].length);
          while (stop !== -1 && authorityDots.roots.has(m.index + stop)) stop = text.indexOf("\u3002", stop + 1);
        }
      }
      if (verdict === "public") {
        // 公网 URL 以「。+ 单个标签」收尾（https://lab.home.arpa。CI 已通过）时与域名 token 同一条 fail-closed 规则：
        // 句号读法下最后一个 。 之前的主机或之后的标签需要脱敏，就在那里结束；否则 。 分出的某一段需要脱敏，就在第一个 。 处结束，
        // 其余留给域名 token 的规则。后面带路径 / 端口或多段域名的没有歧义
        const dot = text.lastIndexOf("\u3002");
        const tail = dot >= m[0].length ? text.slice(dot + 1) : "";
        if (SINGLE_LABEL_RE.test(tail)) {
          const headHost = urlHostname(text.slice(0, dot));
          if ((headHost && redactWholeHostToken(headHost, known) !== null) || redactWholeHostToken(tail, known) !== null) stop = dot;
          else if (redactIdeographicParts(text.slice(m[0].length, dot).replace(/^.*@/, ""), known) !== null) stop = text.indexOf("\u3002", m[0].length);
        }
      }
      if (stop !== -1) {
        consumed = stop;
        text = text.slice(0, stop);
        verdict = urlHostVerdict(text);
      }
      if (verdict !== "public") text = `[${INTERNAL_HOST_PLACEHOLDER}]`;
    } else if (g.scp !== undefined) {
      const end = tokenEnd(input, m.index + m[0].length, input[m.index - 1], false);
      if (end === m.index + m[0].length) {
        // 没有路径就不是 SCP 远端：@ 之前的部分按域名 token 处理（lab.home.arpa@x: 照常脱敏），@ 之后留给后面的规则
        ({ text, consumed } = hostAt(m.index));
      } else {
        consumed = end - m.index;
        text = input.slice(m.index, end);
        // U+FEFF 在 JS 里算 \s（parseRemoteLocation 因此解析不出主机），在主机名里只是 IDNA 忽略的格式字符
        const host = remoteUrlHost(text.includes("\uFEFF") ? text.replace(/\uFEFF/g, "") : text);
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
