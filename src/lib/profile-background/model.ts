// 个性化背景的共享模型：预设清单、上传限制与「库里三列 → 页面用的背景」。客户端与服务端共用。

/** 预设背景；渐变本身是 globals.css 里的 --profile-bg-<key> */
export const PROFILE_BG_PRESETS = [
  { key: "mist", label: "雾银" },
  { key: "dawn", label: "晨曦" },
  { key: "sand", label: "沙丘" },
  { key: "pine", label: "松烟" },
  { key: "dusk", label: "暮蓝" },
  { key: "lilac", label: "藕荷" },
  { key: "graphite", label: "石墨" },
  { key: "midnight", label: "夜航" },
] as const;

export type ProfileBgPreset = (typeof PROFILE_BG_PRESETS)[number]["key"];
export type ProfileBgMime = "image/png" | "image/jpeg";
export type ProfileBackground = { type: "preset"; key: ProfileBgPreset } | { type: "image"; url: string } | null;

export const PROFILE_BG_MAX_BYTES = 100 * 1024 * 1024;
export const PROFILE_BG_ACCEPT = ".png,.jpg,.jpeg,image/png,image/jpeg";
export const PROFILE_BG_TYPE_ERROR = "只支持 PNG 和 JPG 图片";
export const PROFILE_BG_SIZE_ERROR = "图片不能超过 100 MB";

/** 图片文件键只能是服务端生成的 UUID */
export const PROFILE_BG_KEY_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const isProfileBgPreset = (key: unknown): key is ProfileBgPreset => PROFILE_BG_PRESETS.some((p) => p.key === key);
export const isProfileBgMime = (mime: unknown): mime is ProfileBgMime => mime === "image/png" || mime === "image/jpeg";

/** 扩展名对应的图片类型；不是 .png / .jpg / .jpeg 返回 null */
export function profileBgMimeOfName(name: string): ProfileBgMime | null {
  const ext = /[^\\/]\.([a-z]+)$/i.exec(name.trim())?.[1].toLowerCase();
  return ext === "png" ? "image/png" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : null;
}

export type ProfileBgColumns = { id: string; profileBgType: string | null; profileBgValue: string | null; profileBgMime: string | null };

/** 某人的背景；没设置、预设已下架或数据不合法都按默认白底（null）。地址带文件键作版本号，换图后浏览器自动取新图 */
export function profileBackgroundOf(user: ProfileBgColumns): ProfileBackground {
  const { profileBgType: type, profileBgValue: value } = user;
  if (type === "preset" && isProfileBgPreset(value)) return { type, key: value };
  if (type === "image" && value && PROFILE_BG_KEY_RE.test(value) && isProfileBgMime(user.profileBgMime)) {
    return { type, url: `/api/users/${encodeURIComponent(user.id)}/background?v=${value}` };
  }
  return null;
}
