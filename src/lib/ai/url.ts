import "server-only";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { allowedHostPatterns, isMetadataAddress, isPrivateAddress, validateOutboundUrl, type ResolveHost } from "@/lib/im/webhook-crypto";
import { parseUrlBounded, urlHostnameBounded } from "@/lib/url/bounded";

/**
 * 规范化 AI 服务根地址：去掉首尾空白、查询串、末尾的 `/` 与 `/v1`、`/v1beta`（用户常把 `http://host:8642/v1` 整段粘进来）。
 * 返回不带末尾斜杠的根地址，例如 `http://10.0.0.5:8642`。
 */
export function normalizeAiBaseUrl(raw: string): string {
  const url = parseUrlBounded(raw.trim());
  if (!url) throw new Error("服务地址格式不正确，例如 http://192.168.1.10:8642");
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("服务地址仅支持 http 或 https");
  if (url.username || url.password) throw new Error("服务地址不能包含账号密码，请改用 API Key");
  let path = url.pathname.replace(/\/+$/, "");
  for (let m: RegExpExecArray | null; (m = /\/v1(?:beta)?$/i.exec(path)); ) path = path.slice(0, m.index).replace(/\/+$/, "");
  return `${url.protocol}//${url.host}${path}`;
}

/** OpenAI 兼容 / Hermes：/v1/chat/completions、/v1/models；Anthropic：/v1/messages、/v1/models；Gemini：/v1beta/models… */
export type AiEndpointPath = "/v1/chat/completions" | "/v1/models" | "/health" | "/v1/messages" | `/v1beta/models${string}`;

/** 拼接任意接口路径（管理接口如 Dashboard 的 /api/status 不在固定联合类型里） */
export function joinAiUrl(baseUrl: string, path: string): string {
  return normalizeAiBaseUrl(baseUrl) + (path.startsWith("/") ? path : `/${path}`);
}

export function aiEndpoint(baseUrl: string, path: AiEndpointPath): string {
  return joinAiUrl(baseUrl, path);
}

/** 链路本地地址（169.254.0.0/16、fe80::/10，含 IPv4 映射形式）：即使放行内网也一律拦截 */
export function isLinkLocalAddress(ip: string): boolean {
  const kind = isIP(ip);
  if (kind === 4) return ip.startsWith("169.254.");
  if (kind !== 6) return false;
  const hostname = urlHostnameBounded(`http://[${ip.replace(/%.*$/, "")}]`);
  if (hostname === null) return true;
  const canonical = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (/^fe[89ab][0-9a-f]?:/.test(canonical)) return true;
  // ::ffff:169.254.x.x 规范化后为 ::ffff:a9fe:xxxx
  return /^::(ffff:)?a9fe:/.test(canonical);
}

function blockedAlways(ip: string): string | null {
  if (isMetadataAddress(ip)) return "云元数据地址";
  if (isLinkLocalAddress(ip)) return "链路本地地址";
  return null;
}

function rewrap(e: unknown): Error {
  const msg = e instanceof Error ? e.message : String(e);
  return new Error(
    msg
      .replace(/Outbound URL\s*/g, "服务地址")
      .replace(/可设置 WEBHOOK_ALLOW_PRIVATE_NETWORK=true，或/, "可在模型服务中勾选「允许内网地址」，或由管理员"),
  );
}

/** 同步校验（保存配置时）：协议、字面量地址；云元数据与链路本地地址始终拦截 */
export function validateAiUrl(raw: string, opts: { allowPrivate: boolean }): string {
  const base = normalizeAiBaseUrl(raw);
  try {
    validateOutboundUrl(base, { allowPrivate: opts.allowPrivate });
  } catch (e) {
    throw rewrap(e);
  }
  const host = (urlHostnameBounded(base) ?? "").replace(/^\[|\]$/g, "");
  const reason = isIP(host) ? blockedAlways(host) : null;
  if (reason) throw new Error(`服务地址不能指向${reason}（${host}），该限制不可放行`);
  return base;
}

const defaultResolve: ResolveHost = (host) => lookup(host, { all: true, verbatim: true });

/**
 * 发起请求前的完整校验：字面量 + DNS 解析结果。
 * - 云元数据、链路本地地址：始终拦截；
 * - 内网 / 环回 / 保留地址：仅在模型服务勾选「允许内网地址」（Hermes 默认勾选）或主机在 WEBHOOK_ALLOWED_HOSTS 中时放行。
 */
export async function assertAiUrlAllowed(raw: string, opts: { allowPrivate: boolean; resolve?: ResolveHost }): Promise<void> {
  validateAiUrl(raw, opts);
  const host = (urlHostnameBounded(raw) ?? "").replace(/^\[|\]$/g, "");
  if (isIP(host)) return;
  let addrs: { address: string }[];
  try {
    addrs = await (opts.resolve ?? defaultResolve)(host);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? "未知错误";
    throw new Error(`服务地址域名 ${host} DNS 解析失败（${code}），请检查地址是否正确`);
  }
  for (const a of addrs) {
    const reason = blockedAlways(a.address);
    if (reason) throw new Error(`服务地址域名 ${host} 解析到${reason} ${a.address}，已拦截（该限制不可放行）`);
  }
  const trusted = opts.allowPrivate || allowedHostPatterns().some((p) => (p.startsWith("*.") ? host.endsWith(p.slice(1)) : host === p));
  if (trusted) return;
  if (!addrs.length) throw new Error(`服务地址域名 ${host} 未解析到任何地址`);
  const priv = addrs.map((a) => a.address).filter(isPrivateAddress);
  if (priv.length) {
    throw new Error(`服务地址 ${host} 解析到内网地址 ${priv.slice(0, 3).join(", ")}，已拦截。如为可信的内网服务，请在模型服务中勾选「允许内网地址」`);
  }
}
