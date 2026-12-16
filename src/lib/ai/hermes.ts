/**
 * Hermes 连接与 profile 的纯函数（客户端 / 服务端共用，不依赖数据库与 node 内置模块）：
 * - 一条「Hermes 连接」= 一个 Hermes API Server 根地址；
 * - 其下可以有多个 profile：默认 profile（name = "default"）走根路径，其他 profile 走 `/p/<name>/`，
 *   每个 profile 有自己的 API_SERVER_KEY、记忆、人设与技能；也可以覆盖为独立地址（旧式每 profile 一个端口）。
 * Hermes API Server 的每个接口都镜像在 `/p/{profile}{path}`：未提供 / 未配置的 profile 返回 404
 * `{"error":"Unknown or unconfigured profile","code":"profile_unknown"}`，缺少该 profile 的 Key 返回 401。
 */
import { HERMES_DEFAULT_MODEL } from "./shared";
import { parseUrlBounded } from "@/lib/url/bounded";

export const HERMES_DEFAULT_PROFILE = "default";
/** `/p/hermes/` 在 Hermes 中别名到默认 profile（除非真的有同名 profile），所以这个名字不能给其他 profile 用 */
export const HERMES_RESERVED_PROFILE_ALIASES = new Set(["hermes"]);
export const HERMES_DEFAULT_DASHBOARD_PORT = 9119;

/** Hermes 侧 profile 名：小写字母 / 数字开头，可含 - 与 _，最长 40 */
export const HERMES_PROFILE_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function normalizeHermesProfileName(raw: string): string {
  return raw.trim().toLowerCase();
}

export function isDefaultHermesProfile(name: string): boolean {
  return normalizeHermesProfileName(name) === HERMES_DEFAULT_PROFILE;
}

/** 校验用户输入的 profile 名：返回规范化后的名字，非法时抛出可读错误 */
export function validateHermesProfileName(raw: string): string {
  const name = normalizeHermesProfileName(raw);
  if (!name) throw new Error("请填写 profile 名称");
  if (!HERMES_PROFILE_NAME_RE.test(name)) throw new Error("profile 名称只能用 1–40 位小写字母、数字、- 或 _，且以字母或数字开头");
  if (HERMES_RESERVED_PROFILE_ALIASES.has(name)) throw new Error(`「${name}」是 Hermes 默认 profile 的别名，请换一个名称`);
  return name;
}

/** profile 的地址前缀：默认 profile 直接用连接地址，其余拼接 /p/<name> */
export function hermesProfilePrefix(name: string): string {
  return isDefaultHermesProfile(name) ? "" : `/p/${normalizeHermesProfileName(name)}`;
}

/** profile 的实际请求根地址（baseUrlOverride 优先，用于旧式「每 profile 一个端口」的部署） */
export function hermesProfileBaseUrl(connectionBaseUrl: string, profile: { name: string; baseUrlOverride?: string | null }): string {
  const override = profile.baseUrlOverride?.trim();
  if (override) return override.replace(/\/+$/, "");
  return connectionBaseUrl.replace(/\/+$/, "") + hermesProfilePrefix(profile.name);
}

/** profile 的模型 id：即 /v1/models 返回的名字，默认 hermes-agent */
export function hermesProfileModel(profile: { modelName?: string | null } | null | undefined): string {
  return profile?.modelName?.trim() || HERMES_DEFAULT_MODEL;
}

/** 该 profile 的 Hermes 环境变量目录：默认 profile 是 ~/.hermes/，其他是 ~/.hermes/profiles/<name>/ */
export function hermesProfileConfigDir(name: string): string {
  return isDefaultHermesProfile(name) ? "~/.hermes/" : `~/.hermes/profiles/${normalizeHermesProfileName(name)}/`;
}

/** Dashboard 地址推导：默认与 API Server 同主机、9119 端口（Hermes Dashboard 默认端口） */
export function defaultHermesDashboardUrl(baseUrl: string): string | null {
  const u = parseUrlBounded(baseUrl);
  if (!u) return null;
  if (u.port === String(HERMES_DEFAULT_DASHBOARD_PORT)) return `${u.protocol}//${u.host}`;
  return `${u.protocol}//${u.hostname}:${HERMES_DEFAULT_DASHBOARD_PORT}`;
}

/**
 * 会话头：同一 profile × 同一会话 × 同一机器人 × 同一上下文代次共享一个 Hermes session。
 * profile 必须在 key 里：不同 profile 各自保存记忆，同一会话在不同 profile 下不能串。
 */
export function hermesSessionKey(profileName: string, conversationId: string, botUserId: string, epoch: number): string {
  return `oa:${normalizeHermesProfileName(profileName)}:${conversationId}:${botUserId}:e${epoch}`.slice(0, 256);
}

export function hermesSessionHeaders(profileName: string, conversationId: string, botUserId: string, epoch: number): Record<string, string> {
  const key = hermesSessionKey(profileName, conversationId, botUserId, epoch);
  return { "X-Hermes-Session-Key": key, "X-Hermes-Session-Id": key };
}

