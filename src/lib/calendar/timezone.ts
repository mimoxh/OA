/** 墙上时间与绝对时刻的换算，用 ICU 时区数据（Node 自带），不依赖系统 tzdata */

/** 墙上时间：用 UTC 字段存放年月日时分秒，本身不代表某个时刻 */
export type WallTime = number;

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(zone: string): Intl.DateTimeFormat {
  let f = formatters.get(zone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
    formatters.set(zone, f);
  }
  return f;
}

export function isIanaZone(zone: string): boolean {
  try {
    formatter(zone);
    return true;
  } catch {
    return false;
  }
}

/** Outlook 与部分国内服务写的 Windows 时区名 */
const WINDOWS_ZONES: Readonly<Record<string, string>> = {
  "China Standard Time": "Asia/Shanghai",
  "Taipei Standard Time": "Asia/Taipei",
  "Singapore Standard Time": "Asia/Singapore",
  "Tokyo Standard Time": "Asia/Tokyo",
  "Korea Standard Time": "Asia/Seoul",
  "India Standard Time": "Asia/Kolkata",
  "SE Asia Standard Time": "Asia/Bangkok",
  "Arabian Standard Time": "Asia/Dubai",
  "AUS Eastern Standard Time": "Australia/Sydney",
  "GMT Standard Time": "Europe/London",
  "W. Europe Standard Time": "Europe/Berlin",
  "Central Europe Standard Time": "Europe/Budapest",
  "Romance Standard Time": "Europe/Paris",
  "Russian Standard Time": "Europe/Moscow",
  "Eastern Standard Time": "America/New_York",
  "Central Standard Time": "America/Chicago",
  "Mountain Standard Time": "America/Denver",
  "Pacific Standard Time": "America/Los_Angeles",
  UTC: "UTC",
};

/** TZID 转 IANA 时区名；认不出返回 null */
export function resolveZone(tzid: string): string | null {
  const id = tzid.trim();
  if (!id || id.length > 128) return null;
  if (WINDOWS_ZONES[id]) return WINDOWS_ZONES[id];
  if (isIanaZone(id)) return id;
  // Evolution、Lotus 等会在前面加自己的前缀，如 /freeassociation.sourceforge.net/Asia/Shanghai
  const tail = /([A-Za-z_]+\/[A-Za-z_+\-0-9]+(?:\/[A-Za-z_]+)?)$/.exec(id)?.[1];
  return tail && isIanaZone(tail) ? tail : null;
}

/** 时刻在某时区的墙上时间 */
export function toWall(instant: Date, zone: string): WallTime {
  const p: Record<string, number> = {};
  for (const { type, value } of formatter(zone).formatToParts(instant)) if (type !== "literal") p[type] = Number(value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
}

/** 墙上时间在某时区对应的时刻。夏令时跳过的时间按跳之前的偏移算，重复的取第一次 */
export function fromWall(wall: WallTime, zone: string): Date {
  const offsetAt = (t: number) => toWall(new Date(t), zone) - Math.floor(t / 1000) * 1000;
  const before = wall - offsetAt(wall - 86_400_000);
  if (toWall(new Date(before), zone) === wall) return new Date(before);
  const after = wall - offsetAt(wall + 86_400_000);
  return new Date(toWall(new Date(after), zone) === wall ? after : before);
}
