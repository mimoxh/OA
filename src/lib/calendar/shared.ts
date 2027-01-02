/** 前后端共用：服务商、默认值与界面数据。不含任何服务端代码 */
import type { TagColor } from "@/lib/labels";

export type AccountProvider = "QQ" | "NETEASE_163" | "NETEASE_126" | "CALDAV";
export type SourceKind = "OA" | "PHONE" | AccountProvider;

type ProviderInfo = { label: string; short: string; color: TagColor; server: string | null; emailSuffix: string | null; secretLabel: string; guide: string };

export const PROVIDERS: Readonly<Record<AccountProvider, ProviderInfo>> = {
  QQ: {
    label: "QQ 邮箱",
    short: "QQ",
    color: "orange",
    server: "https://dav.qq.com/",
    emailSuffix: "@qq.com",
    secretLabel: "授权码",
    guide: "QQ 邮箱网页版 → 设置 → 账号，开启 CardDAV/CalDAV 服务并生成授权码。不是 QQ 密码。",
  },
  NETEASE_163: {
    label: "网易 163",
    short: "163",
    color: "red",
    server: "https://caldav.163.com/",
    emailSuffix: "@163.com",
    secretLabel: "授权码",
    guide: "163 邮箱网页版 → 设置 → POP3/SMTP/IMAP，开启服务并新增授权码。不是邮箱登录密码。",
  },
  NETEASE_126: {
    label: "网易 126",
    short: "126",
    color: "pink",
    server: "https://caldav.126.com/",
    emailSuffix: "@126.com",
    secretLabel: "授权码",
    guide: "126 邮箱网页版 → 设置 → POP3/SMTP/IMAP，开启服务并新增授权码。不是邮箱登录密码。",
  },
  CALDAV: { label: "CalDAV", short: "CalDAV", color: "purple", server: null, emailSuffix: null, secretLabel: "应用密码", guide: "适用于支持 CalDAV 的日历服务。建议用单独的应用密码，不要用登录密码。" },
};

export const PROVIDER_KEYS = Object.keys(PROVIDERS) as AccountProvider[];
export const isProvider = (v: string): v is AccountProvider => Object.hasOwn(PROVIDERS, v);

/** 二期服务商：授权要回调地址。没有公网 HTTPS 域名时，由 OA 桌面端在本机 127.0.0.1 接收回调（PKCE） */
export const UPCOMING_PROVIDERS = ["Google 日历", "Outlook / Microsoft 365", "飞书", "钉钉"] as const;

export const SOURCE_OA = { label: "OA 日程", color: "blue" } as const;
export const SOURCE_PHONE = { label: "手机", color: "green" } as const;

export type CalendarSource = { id: string; kind: SourceKind; label: string; short: string; color: TagColor };
export type WritebackState = "pending" | "failed" | null;

/** 外部日程的文字上限比 OA 表单宽，编辑时不能截断原有内容 */
export const IMPORTED_TEXT_MAX = { title: 500, location: 500, description: 8000 } as const;
/** 句子里的来源名：与中文相接的一侧是英文或数字时留一个空格 */
export const sourceInText = (s: Pick<CalendarSource, "label">, end = false) => `${/^\w/.test(s.label) ? " " : ""}${s.label}${!end && /\w$/.test(s.label) ? " " : ""}`;

export const DEFAULT_PREFERENCE = { shareAttendees: false, onlyMineOrAccepted: true } as const;
export type SyncPreference = { shareAttendees: boolean; onlyMineOrAccepted: boolean };

/** 同步错误码的固定中文说明。对方返回的原文不展示也不保存 */
export const SYNC_ERRORS: Readonly<Record<string, string>> = {
  AUTH: "授权码被拒绝，已暂停；更新授权码后恢复",
  SECRET: "保存的授权码无法解密，请重新填写",
  BLOCKED: "地址指向内网或保留地址，已拦截",
  TLS: "对方的安全证书有问题",
  NETWORK: "连不上对方服务器，会自动重试",
  RATE_LIMIT: "对方要求降低频率，会稍后重试",
  NOT_FOUND: "没有找到日历",
  CONFLICT: "对方的内容刚被改过，会重新读取",
  DENIED: "对方不允许修改这条日程",
  INVALID: "对方返回的内容无法识别",
  INTERNAL: "同步中断，会自动重试",
};
export const syncErrorText = (code: string | null) => (code ? (SYNC_ERRORS[code] ?? SYNC_ERRORS.INTERNAL) : "");

export const FIELD_LABELS: Readonly<Record<string, string>> = { title: "标题", description: "描述", location: "地点", startAt: "开始时间", endAt: "结束时间", allDay: "全天", status: "状态", deleted: "删除" };

export type DeviceItem = { id: string; kind: "CALDAV" | "ICS"; label: string; hint: string; lastUsedAt: string | null; lastClient: string | null; createdAt: string };
export type AccountItem = { id: string; provider: AccountProvider; username: string; secretHint: string | null; calendarName: string | null; mirror: boolean; status: string; error: string | null; lastSyncAt: string | null; serverUrl: string | null };
export type SyncLogItem = {
  id: string;
  kind: "SYNC" | "CONFLICT";
  result: string;
  source: string;
  title: string | null;
  text: string;
  at: string;
};
export type SyncOverview = { username: string; devices: DeviceItem[]; accounts: AccountItem[]; preference: SyncPreference; exposedCount: number; sample: { title: string; when: string; location: string | null; attendees: string[] } | null };

export const DEVICE_LABEL_MAX = 40;
