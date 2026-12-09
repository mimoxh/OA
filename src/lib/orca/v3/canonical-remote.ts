/** Orca v3 Git 远端 canonical key 归一化（纯函数，不依赖数据库或 next/*）。 */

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

/** 把 https/ssh/git/scp 风格远端归一为 github:<owner>/<repo> 或 git:<host>/<path>；本地路径与残缺输入返回 null。 */
export function canonicalRemoteKey(raw: string | null | undefined): string | null {
  const input = raw?.trim();
  if (!input) return null;
  if (/^(?:\.{1,2}\/|~\/|\/)/.test(input)) return null;
  if (/^[a-zA-Z]:[\\/]/.test(input) || input.startsWith("\\\\") || input.startsWith("//")) return null;
  if (/^file:\/\//i.test(input)) return null;

  const scheme = /^(https?|ssh|git):\/\//i.exec(input)?.[1]?.toLowerCase() ?? null;
  if (scheme) {
    try {
      const url = new URL(input);
      if (!url.hostname) return null;
      return keyFrom(url.hostname, url.pathname);
    } catch {
      return null;
    }
  }

  // scp 风格：[user@]host:owner/repo.git。单个字母 host 按 Windows 盘符处理。
  const scp = /^(?:[^@\s]+@)?([^:\/\s]+):(\S+)$/.exec(input);
  if (!scp) return null;
  if (/^[a-zA-Z]$/.test(scp[1])) return null;
  return keyFrom(scp[1], scp[2]);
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
