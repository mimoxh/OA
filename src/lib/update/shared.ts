/** 镜像更新：前后端共用的类型与文案，不含任何密钥 */

export const UPDATE_PAGE = "/settings/update";
export const UPDATE_COMMAND = "bash update-oa.sh";
/** 与 Watchtower /v1/update 的默认上限一致：超过这个时间更新器自己也会放弃 */
export const UPDATE_TIMEOUT_MS = 10 * 60_000;

/** unknown：还没检查过，或两边信息不足以比较 */
export type UpdateState = "latest" | "available" | "unconfigured" | "error" | "updating" | "unknown";
export type UpdateSource = "GHCR" | "Forgejo";
export type ImageVersion = { version: string | null; commit: string | null; builtAt: string | null };

export type UpdateStatus = {
  state: UpdateState;
  updateAvailable: boolean;
  updaterConfigured: boolean;
  current: ImageVersion;
  latest: ImageVersion | null;
  source: UpdateSource | null;
  /** 没有用上优先源的原因 */
  sourceNote: string | null;
  checkedAt: string | null;
  error: string | null;
};

export const shortCommit = (commit: string | null) => commit?.slice(0, 7) ?? null;
