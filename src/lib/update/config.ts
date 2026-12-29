import "server-only";
import { hostname } from "node:os";
import { parseUrlBounded } from "@/lib/url/bounded";
import { parseImageRef, type ImageRef, type RegistryCredentials } from "./registry";
import type { ImageVersion, UpdateSource } from "./shared";

type Env = Record<string, string | undefined>;

const HOUR = 3_600_000;
const text = (v: string | undefined) => v?.trim() || null;

/** 当前镜像的构建信息，由 Dockerfile 的 build arg 写入；没传 build arg 时是占位默认值，视为未知 */
export function runningImage(env: Env = process.env): ImageVersion & { id: string } {
  const known = (v: string | undefined) => (text(v) === "unknown" ? null : text(v));
  const builtAt = known(env.OA_IMAGE_BUILT_AT);
  const image = {
    version: known(env.OA_IMAGE_VERSION),
    commit: known(env.OA_IMAGE_COMMIT)?.toLowerCase() ?? null,
    builtAt: builtAt && Date.parse(builtAt) > 0 ? builtAt : null,
  };
  // 容器的主机名默认是容器 id，重建后必然不同，用来判断「还是不是同一个容器」
  return { ...image, id: [image.commit, image.builtAt, hostname()].join("|") };
}

export type SourceConfig = { source: UpdateSource; ref: ImageRef; credentials: RegistryCredentials | null };

/** 按优先级排列的可用源；地址只来自环境变量，请求参数改不了它。skipped 说明优先源为什么没用上 */
export function updateSources(env: Env = process.env): { sources: SourceConfig[]; skipped: string[] } {
  const sources: SourceConfig[] = [];
  const skipped: string[] = [];
  for (const source of ["GHCR", "Forgejo"] as const) {
    const prefix = `OA_UPDATE_${source.toUpperCase()}`;
    const image = text(env[`${prefix}_IMAGE`]);
    if (!image) continue;
    const ref = parseImageRef(image);
    const token = text(env[`${prefix}_TOKEN`]);
    if (!ref) skipped.push(`${source}：镜像地址格式不正确`);
    // GHCR 上是私有包，没有令牌必然 401，不必发请求
    else if (source === "GHCR" && !token) skipped.push("GHCR：未配置只读令牌");
    else sources.push({ source, ref, credentials: token ? { username: text(env[`${prefix}_USER`]) ?? "oa", token } : null });
  }
  return { sources, skipped };
}

/** 更新器地址与令牌，缺任何一个都视为未接入 */
export function updaterConfig(env: Env = process.env): { endpoint: string; token: string } | null {
  const token = text(env.OA_UPDATER_TOKEN);
  const url = parseUrlBounded(text(env.OA_UPDATER_URL) ?? "");
  if (!token || !url || !/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  return { endpoint: `${url.origin}${url.pathname.replace(/\/+$/, "")}/v1/update?async=true`, token };
}

/** 后台检查的间隔，0 为不检查。默认只在带提交号的生产镜像里开启，开发、测试和桌面端不会自动访问外网 */
export function updateCheckIntervalMs(env: Env = process.env): number {
  const raw = text(env.OA_UPDATE_CHECK_INTERVAL_HOURS);
  const hours = Number(raw);
  if (raw !== null && Number.isFinite(hours) && hours >= 0) return hours === 0 ? 0 : Math.max(hours, 1) * HOUR;
  return env.NODE_ENV === "production" && runningImage(env).commit ? 6 * HOUR : 0;
}
