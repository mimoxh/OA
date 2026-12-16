/** Orca v3 Git 远端 canonical key 归一化（纯函数，不依赖数据库或 next/*）。 */
import { IPV6_ZONE_ID_SOURCE } from "./ip-literal";
import { parseUrlBounded } from "@/lib/url/bounded";

export type SetupRemoteInput = {
  orcaProjectId?: string | null;
  remotes: { name: string; url: string }[];
  upstreamUrl?: string | null;
};

export type SetupRemoteFacts = {
  remoteKeys: string[];
  primaryKey: string | null;
  isFork: boolean;
  forkOfKey: string | null;
  pushRemoteName: string | null;
  pushRemoteKey: string | null;
};

/** SCP 风格的方括号 IPv6 主机，可带 %zone（zone 语法只在 ip-literal 定义一处），host 整段保留 zone 交给分类。 */
const SCP_BRACKET_IPV6_RE = new RegExp(String.raw`^(?:[^@\s]+@)?\[([0-9a-fA-F:.]+(?:%${IPV6_ZONE_ID_SOURCE})?)\]:(\S+)$`);

function trimRepoPath(path: string): string {
  let out = path.replace(/[?#].*$/, "").replace(/\/+$/, "");
  out = out.replace(/\.git$/i, "");
  return out.replace(/^\/+/, "");
}

function keyFrom(host: string, path: string): string | null {
  const cleanHost = host.trim().toLowerCase();
  const cleanPath = trimRepoPath(path).toLowerCase();
  if (!cleanHost || !cleanPath) return null;
  const parts = cleanPath.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  if (cleanHost === "github.com" || cleanHost === "www.github.com" || cleanHost === "ssh.github.com") {
    return `github:${parts.slice(0, 2).join("/")}`;
  }
  return `git:${cleanHost}/${parts.join("/")}`;
}

/**
 * 远端地址的 host / path 解析（canonical key 推导与内网分类共用这一个入口）：
 * 支持 http(s)/ssh/git scheme（host 取 URL.hostname，去端口与 userinfo）与 SCP 风格 [user@]host:path
 * （含单段主机 nas:repo 与方括号 IPv6 git@[fd00::1]:team/repo.git）；
 * 返回小写、无方括号、无端口、无 userinfo 的 host；本地路径、file://、Windows 盘符、UNC 与残缺输入返回 null。
 */
export function parseRemoteLocation(raw: string | null | undefined): { host: string; path: string } | null {
  const input = raw?.trim();
  if (!input) return null;
  if (/^(?:\.{1,2}\/|~\/|\/)/.test(input)) return null;
  if (/^[a-zA-Z]:[\\/]/.test(input) || input.startsWith("\\\\") || input.startsWith("//")) return null;
  if (/^file:\/\//i.test(input)) return null;

  if (/^(?:https?|ssh|git):\/\//i.test(input)) {
    const url = parseUrlBounded(input);
    if (!url?.hostname) return null;
    return { host: url.hostname.replace(/^\[|\]$/g, "").toLowerCase(), path: url.pathname };
  }

  // scp 风格：[user@]host:owner/repo.git；方括号 IPv6 先走专用分支，单个字母 host 按 Windows 盘符处理
  const scpV6 = SCP_BRACKET_IPV6_RE.exec(input);
  if (scpV6) return { host: scpV6[1].toLowerCase(), path: scpV6[2] };
  const scp = /^(?:[^@\s]+@)?([^:\/\s]+):(\S+)$/.exec(input);
  if (!scp) return null;
  if (/^[a-zA-Z]$/.test(scp[1])) return null;
  return { host: scp[1].toLowerCase(), path: scp[2] };
}

/** 把 https/ssh/git/scp 风格远端归一为 github:<owner>/<repo> 或 git:<host>/<path>；本地路径与残缺输入返回 null。 */
export function canonicalRemoteKey(raw: string | null | undefined): string | null {
  const loc = parseRemoteLocation(raw);
  if (!loc) return null;
  // IPv6 host 在 key 里保持历史上的方括号写法（key 参与项目归并，不能漂移）
  const keyHost = loc.host.includes(":") ? `[${loc.host}]` : loc.host;
  return keyFrom(keyHost, loc.path);
}

/** Orca native projectId 归一化；repo:<uuid> 不是远端身份，返回 null。 */
export function normalizeProjectKey(k: string | null | undefined): string | null {
  const input = k?.trim();
  if (!input || /^repo:/i.test(input)) return null;
  if (/^github:[^/]+\/[^/]+/i.test(input) || /^git:[^/]+\/.+/i.test(input)) return input.toLowerCase();
  return null;
}

/** 从 Setup 的 remote 列表推导 canonical remote 身份、fork 上游与安全 push 远端。 */
export function describeSetupRemotes(input: SetupRemoteInput): SetupRemoteFacts {
  const remotes = [...(input.remotes ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  const keyByName = new Map<string, string>();
  const keys = new Set<string>();
  for (const remote of remotes) {
    const key = canonicalRemoteKey(remote.url);
    if (!key) continue;
    keyByName.set(remote.name, key);
    keys.add(key);
  }
  const remoteKeys = [...keys].sort();

  const upstreamRemote = remotes.find((r) => r.name === "upstream");
  const upstreamKey = canonicalRemoteKey(input.upstreamUrl) ?? (upstreamRemote ? canonicalRemoteKey(upstreamRemote.url) : null);
  if (upstreamKey) {
    if (!keys.has(upstreamKey)) remoteKeys.push(upstreamKey);
    remoteKeys.sort();
    const pushRemote =
      remotes.find((r) => r.name === "origin" && keyByName.get(r.name) !== upstreamKey) ??
      remotes.find((r) => r.name !== "upstream" && keyByName.has(r.name) && keyByName.get(r.name) !== upstreamKey);
    return {
      remoteKeys,
      primaryKey: upstreamKey,
      isFork: true,
      forkOfKey: upstreamKey,
      pushRemoteName: pushRemote?.name ?? null,
      pushRemoteKey: pushRemote ? (keyByName.get(pushRemote.name) ?? null) : null,
    };
  }

  const nativeKey = normalizeProjectKey(input.orcaProjectId);
  const originKey = keyByName.get("origin") ?? null;
  const primaryKey = nativeKey && remoteKeys.includes(nativeKey) ? nativeKey : (originKey ?? remoteKeys[0] ?? null);
  const pushRemote = remotes.find((r) => r.name === "origin") ?? remotes.find((r) => keyByName.get(r.name) === primaryKey);
  return {
    remoteKeys,
    primaryKey,
    isFork: false,
    forkOfKey: null,
    pushRemoteName: pushRemote?.name ?? null,
    pushRemoteKey: pushRemote ? (keyByName.get(pushRemote.name) ?? null) : primaryKey,
  };
}
