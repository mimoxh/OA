import "server-only";
/**
 * 只读的 Registry V2 客户端：读取镜像 tag 对应的 linux/amd64 config 里的 OCI 标签。
 * 所有错误都换成固定文案的 RegistryError，不带响应正文、请求头和原始异常，凭据不会进日志。
 */
import { createHash } from "node:crypto";
import { parseUrlBounded } from "@/lib/url/bounded";

export type ImageRef = { origin: string; repository: string; tag: string };
export type RegistryCredentials = { username: string; token: string };
export type RemoteImage = { revision: string | null; version: string | null; created: string | null; digest: string };

const MESSAGES = {
  unauthorized: "没有读取权限，请检查令牌",
  not_found: "找不到镜像",
  unreachable: "无法连接",
  invalid: "返回的内容无法识别",
} as const;

export class RegistryError extends Error {
  constructor(readonly code: keyof typeof MESSAGES) {
    super(MESSAGES[code]);
    this.name = "RegistryError";
  }
}

const REF_RE = /^(?:(https?):\/\/)?([a-z0-9][a-z0-9.-]*(?::\d{1,5})?)\/([a-z0-9]+(?:[._-]+[a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-]+[a-z0-9]+)*)*)(?::(\w[\w.-]{0,127}))?$/;
const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const ACCEPT = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");
const TIMEOUT_MS = 10_000;
const MAX_BODY = 4 * 1024 * 1024;

/** `[http://]主机[:端口]/路径[:tag]`；内网 HTTP 仓库要显式写出 http:// */
export function parseImageRef(raw: string): ImageRef | null {
  const m = raw.length <= 512 ? REF_RE.exec(raw.trim()) : null;
  if (!m) return null;
  const [, scheme = "https", host, repository, tag = "latest"] = m;
  if (!/[.:]/.test(host) && host !== "localhost") return null;
  const url = parseUrlBounded(`${scheme}://${host}`);
  return url ? { origin: url.origin, repository, tag } : null;
}

/** GHCR 的 blob 会跳到 GitHub 的对象存储；其他仓库只允许留在原地址 */
function allowedRedirect(target: URL | null, origin: string): target is URL {
  if (!target) return false;
  if (target.origin === origin) return true;
  return origin === "https://ghcr.io" && target.protocol === "https:" && target.port === "" && target.hostname.endsWith(".githubusercontent.com");
}

type Manifest = {
  manifests?: { digest?: unknown; platform?: { os?: unknown; architecture?: unknown } }[];
  config?: { digest?: unknown; size?: unknown };
};

export async function readRemoteImage(ref: ImageRef, credentials: RegistryCredentials | null, fetchFn: typeof fetch = fetch): Promise<RemoteImage> {
  const base = `${ref.origin}/v2/${ref.repository}`;
  const basic = credentials && `Basic ${Buffer.from(`${credentials.username}:${credentials.token}`).toString("base64")}`;
  let authorization: string | null = null;

  async function send(url: string, headers: Record<string, string>): Promise<Response> {
    try {
      return await fetchFn(url, { headers, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch {
      throw new RegistryError("unreachable");
    }
  }

  async function body(res: Response): Promise<string> {
    if (res.status === 401 || res.status === 403) throw new RegistryError("unauthorized");
    if (res.status === 404) throw new RegistryError("not_found");
    if (res.status >= 500 || res.status === 429) throw new RegistryError("unreachable");
    if (!res.ok || Number(res.headers.get("content-length") ?? 0) > MAX_BODY) throw new RegistryError("invalid");
    try {
      return await res.text();
    } catch {
      throw new RegistryError("unreachable");
    }
  }

  function json<T>(raw: string): T {
    try {
      const v: unknown = JSON.parse(raw);
      if (v && typeof v === "object") return v as T;
    } catch {}
    throw new RegistryError("invalid");
  }

  /** 按 401 质询取得授权。realm 只取路径，主机固定用配置的仓库：质询内容不可信，凭据不能跟着它走 */
  async function authorize(challenge: string): Promise<string> {
    if (/^basic\b/i.test(challenge) && basic) return basic;
    const param = (name: string) => new RegExp(`\\b${name}="([^"]*)"`).exec(challenge)?.[1] ?? "";
    const realm = parseUrlBounded(param("realm"));
    if (!/^bearer\b/i.test(challenge) || !realm) throw new RegistryError("unauthorized");
    const query = new URLSearchParams({ service: param("service"), scope: `repository:${ref.repository}:pull` });
    const res = await send(`${ref.origin}${realm.pathname}?${query}`, basic ? { Authorization: basic } : {});
    const { token, access_token } = json<{ token?: unknown; access_token?: unknown }>(await body(res));
    const bearer = token ?? access_token;
    if (typeof bearer !== "string" || !bearer) throw new RegistryError("unauthorized");
    return `Bearer ${bearer}`;
  }

  async function get(path: string): Promise<Response> {
    const request = () => send(`${base}${path}`, { Accept: ACCEPT, ...(authorization ? { Authorization: authorization } : {}) });
    let res = await request();
    if (res.status === 401 && !authorization) {
      authorization = await authorize(res.headers.get("www-authenticate") ?? "");
      res = await request();
    }
    if (res.status >= 300 && res.status < 400) {
      const target = parseUrlBounded(res.headers.get("location") ?? "", base);
      if (!allowedRedirect(target, ref.origin)) throw new RegistryError("invalid");
      res = await send(target.href, {});
    }
    return res;
  }

  const digestOf = (v: unknown): string => {
    if (typeof v !== "string" || !DIGEST_RE.test(v)) throw new RegistryError("invalid");
    return v;
  };

  const top = await get(`/manifests/${ref.tag}`);
  const raw = await body(top);
  let manifest = json<Manifest>(raw);
  let digest: string;
  if (Array.isArray(manifest.manifests)) {
    // buildx 还会附带 platform 为 unknown/unknown 的 attestation，它每次构建都变，不能参与比较
    digest = digestOf(manifest.manifests.find((m) => m?.platform?.os === "linux" && m.platform.architecture === "amd64")?.digest);
    manifest = json<Manifest>(await body(await get(`/manifests/${digest}`)));
  } else {
    digest = digestOf(top.headers.get("docker-content-digest") ?? `sha256:${createHash("sha256").update(raw).digest("hex")}`);
  }
  if (Number(manifest.config?.size ?? 0) > MAX_BODY) throw new RegistryError("invalid");

  const config = json<{ config?: { Labels?: Record<string, unknown> | null } }>(await body(await get(`/blobs/${digestOf(manifest.config?.digest)}`)));
  const label = (key: string) => {
    const v = config.config?.Labels?.[`org.opencontainers.image.${key}`];
    return typeof v === "string" && v.trim() && v !== "unknown" ? v.trim().slice(0, 128) : null;
  };
  return { revision: label("revision")?.toLowerCase() ?? null, version: label("version"), created: label("created"), digest };
}
