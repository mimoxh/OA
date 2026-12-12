/**
 * Git 远端地址解析纯函数：识别 forgejo / github / gitlab / other 并生成安全的 Web 浏览地址。
 * 自动剥离 URL 中可能内嵌的账号密码与敏感查询参数，绝不生成 javascript:/data: 等不安全链接。
 */
import { redactSecrets } from "./redact";
import { parseRemoteLocation } from "./v3/canonical-remote";
import { classifyIpHost, isNonPublicIpLiteralStrict } from "./v3/ip-literal";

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

/** 内网 / 局域网 / 回环 / 链路本地 / CGNAT 主机（RFC1918、.local/.lan/.internal/.corp 等、IPv6 ULA 与内嵌 IPv4）。 */
export function isInternalHost(host: string): boolean {
  let h = hostOfHostPort(host.trim().toLowerCase()).replace(/\.$/, "");
  h = h.replace(/^\[/, "").replace(/\]$/, "");
  const ip = classifyIpHost(h);
  if (ip !== "not_ip") return ip === "non_public";
  return (
    INTERNAL_NAME_SUFFIXES.some((s) => h === s || h.endsWith(`.${s}`)) ||
    // 没有点的单段主机名（如 git-server、nas）只可能在内网解析
    (/^[a-z0-9-]+$/.test(h) && !/^\d+$/.test(h))
  );
}

// ── 普通成员（非 orca:admin）投影：绝不输出内网 host / IP / 内网仓库 URL ──

export const INTERNAL_HOST_PLACEHOLDER = "内网地址";
export const INTERNAL_GIT_LABEL = "内网 Git";

const PRIVATE_NAME_SUFFIX = INTERNAL_NAME_SUFFIXES.map((s) => s.replace(/\./g, "\\.")).join("|");
const PRIVATE_NAME = String.raw`(?:localhost|[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*\.(?:${PRIVATE_NAME_SUFFIX}))`;
// 单趟脱敏的六个互斥形状：URL 先整体成 token（公网 URL 内部绝不再被后续规则扫到），再是 SCP / 方括号 IPv6 / 已知主机 / 裸 IPv4 / 内网域名
const URL_TOKEN_SOURCE = String.raw`\b[a-z][a-z0-9+.-]*:\/\/(?:(?:[^\s"'\x60<>()\[\]/?#]*@)?\[[^\s"'\x60<>()\[\]/?#@]*\])?[^\s"'\x60<>)\]]*`;
const SCP_TOKEN_SOURCE = String.raw`(?<![\w.@-])[a-z0-9_.-]+@(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+):[^\s"'\x60<>)\]]+`;
const BRACKET_IPV6_SOURCE = String.raw`(?<![\w\])])\[[0-9a-f:.]+\](?::\d{1,5})?`;
const BARE_QUAD_SOURCE = String.raw`(?<![\w.-])\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?(?![\w-]|\.\d)`;
const BARE_NAME_SOURCE = String.raw`(?<![\w.-])${PRIVATE_NAME}(?::\d{1,5})?(?![a-z0-9_-]|\.[a-z0-9_-])`;

/** URL 的主机是否是内网地址（解析失败视为不安全）。 */
export function isInternalWebUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  try {
    return isInternalHost(new URL(url.trim()).hostname);
  } catch {
    return true;
  }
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

function redactToken(match: string, urlToken?: string, scpToken?: string, bracketV6?: string, knownHost?: string, bareQuad?: string, bareName?: string): string {
  if (urlToken) {
    try {
      const host = new URL(match).hostname;
      // host 缺失或解析异常一律按内网遮蔽；公网 URL 原样保留且成原子 token
      return host && !isInternalHost(host) ? match : `[${INTERNAL_HOST_PLACEHOLDER}]`;
    } catch {
      return `[${INTERNAL_HOST_PLACEHOLDER}]`;
    }
  }
  if (scpToken) {
    const host = remoteUrlHost(match);
    return host && isInternalHost(host) ? `[${INTERNAL_HOST_PLACEHOLDER}]` : match;
  }
  if (bracketV6) {
    const inner = match.slice(1, match.indexOf("]"));
    return isNonPublicIpLiteralStrict(inner) ? `[${INTERNAL_HOST_PLACEHOLDER}]` : match;
  }
  if (knownHost) return INTERNAL_HOST_PLACEHOLDER;
  if (bareQuad) {
    const ip = match.replace(/:\d{1,5}$/, "");
    return isNonPublicIpLiteralStrict(ip) ? INTERNAL_HOST_PLACEHOLDER : match;
  }
  if (bareName) return INTERNAL_HOST_PLACEHOLDER;
  return match;
}

function normalizeKnownHosts(hosts: readonly string[]): string[] {
  return [...new Set(hosts.map((h) => h.trim().toLowerCase()).filter(Boolean))].sort((a, b) => b.length - a.length);
}

function buildRedactionRegex(hosts: readonly string[]): RegExp {
  const known = hosts.length
    ? String.raw`(?<![a-z0-9.-])(?:${hosts.map(escapeRegExpText).join("|")})(?::\d{1,5})?(?![a-z0-9-]|\.[a-z0-9])`
    : String.raw`(?!)`;
  return new RegExp(`(${URL_TOKEN_SOURCE})|(${SCP_TOKEN_SOURCE})|(${BRACKET_IPV6_SOURCE})|(${known})|(${BARE_QUAD_SOURCE})|(${BARE_NAME_SOURCE})`, "gi");
}

const NO_HOSTS_REDACTION_RE = buildRedactionRegex([]);
let lastKnownHostsKey = "";
let lastKnownHostsRegex: RegExp | null = null;

function redactionRegexFor(hosts: readonly string[]): RegExp {
  const unique = normalizeKnownHosts(hosts);
  if (!unique.length) return NO_HOSTS_REDACTION_RE;
  const key = unique.join("\n");
  if (!lastKnownHostsRegex || lastKnownHostsKey !== key) {
    lastKnownHostsKey = key;
    lastKnownHostsRegex = buildRedactionRegex(unique);
  }
  return lastKnownHostsRegex;
}

/** 把任意文本里的内网 URL / IP / SCP 远端 / 内网主机名替换为占位符（公网地址与站内相对路由不受影响）。单趟完成且幂等。 */
export function redactInternalHosts(input: string): string {
  if (!input) return input;
  return input.replace(NO_HOSTS_REDACTION_RE, redactToken);
}

function escapeRegExpText(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 在内网地址脱敏之上，再把检出租用的已知内网主机名（含单段 nas 这类不进通用裸名规则的）按 host 边界替换为占位符：
 * 最长优先、可吞掉 :port、前不能紧跟主机名字符、后不能是主机名延续或域名段（nas 命中，nasa / nas-repo / nas.example.com 不命中）。
 */
export function redactKnownHosts(input: string, hosts: readonly string[]): string {
  if (!input) return input;
  return input.replace(redactionRegexFor(hosts), redactToken);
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
