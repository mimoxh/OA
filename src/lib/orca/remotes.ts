/**
 * Git 远端地址解析纯函数：识别 forgejo / github / gitlab / other 并生成安全的 Web 浏览地址。
 * 自动剥离 URL 中可能内嵌的账号密码，绝不生成 javascript:/data: 等不安全链接。
 */

export type GitProvider = "forgejo" | "github" | "gitlab" | "other";

export type ParsedGitRemote = {
  name: string;
  url: string;
  provider: GitProvider;
  webUrl: string | null;
};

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
  const webUrl = `${u.protocol}//${hostPort}${cleanPath}`;
  const cleanUrl = `${u.protocol}//${hostPort}${u.pathname}`;
  return { host: u.hostname, cleanUrl, webUrl };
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
        const webUrl = cleanPath && cleanPath !== "/" ? `${scheme}://${u.hostname}${cleanPath}` : null;
        return {
          name: remoteName,
          url: `ssh://${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname}`,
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
      url: `${host}:${scp[2]}`,
      provider,
      webUrl: repoPath.length > 1 ? `${scheme}://${host}${repoPath}` : null,
    };
  }

  return { name: remoteName, url: trimmed.slice(0, 300), provider: "other", webUrl: null };
}

/** 校验 Web URL 是否允许作为可点击外链（仅 http/https） */
export function safeExternalWebUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    const u = new URL(url.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}
