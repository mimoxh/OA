/** 按指定时区读写日期。不读取本机时区 */

/** 流程的时区；没写时区偏移的日期文本也按它理解 */
export const DEFAULT_TIME_ZONE = "Asia/Shanghai";
export const DEFAULT_DATE_FORMAT = "YYYY-MM-DD HH:mm";

const formatters = new Map<string, Intl.DateTimeFormat>();
function formatterOf(zone: string): Intl.DateTimeFormat | null {
  const cached = formatters.get(zone);
  if (cached) return cached;
  // 空串会被当成没给而落到本机时区
  if (!zone) return null;
  try {
    const f = new Intl.DateTimeFormat("en-US", { timeZone: zone, calendar: "gregory", numberingSystem: "latn", hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
    if (formatters.size >= 50) formatters.clear();
    formatters.set(zone, f);
    return f;
  } catch {
    return null;
  }
}
export const isTimeZone = (zone: string) => formatterOf(zone) !== null;

type Parts = Record<"year" | "month" | "day" | "hour" | "minute" | "second", number>;
function partsIn(ms: number, zone: string): Parts {
  const parts = Object.fromEntries(formatterOf(zone)!.formatToParts(ms).map((p) => [p.type, Number(p.value)]));
  return parts as Parts;
}

/** 该时区的钟面时间换算成时间戳 */
function fromWallClock(wall: number, zone: string): number {
  const offsetAt = (ms: number) => {
    const p = partsIn(ms, zone);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  };
  // 第二次用换算后的时刻取偏移，处理夏令时切换前后
  return wall - offsetAt(wall - offsetAt(wall));
}

const DATE_TEXT = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})?)?$/;
/** 支持的年份，两头留出时区换算的余量 */
const MIN_MS = Date.UTC(1000, 0, 2);
const MAX_MS = Date.UTC(9999, 11, 30);

/** 日期文本或毫秒时间戳 → 时间戳；认不出或超出范围为 null */
export function parseDate(value: string | number): number | null {
  if (typeof value === "number") return value >= MIN_MS && value <= MAX_MS ? value : null;
  const m = DATE_TEXT.exec(value.trim());
  if (!m) return null;
  const [year, month, day, hour, minute, second] = m.slice(1, 7).map((x) => Number(x ?? 0));
  if (hour > 23 || minute > 59 || second > 59) return null;
  const wall = Date.UTC(year, month - 1, day, hour, minute, second, Number((m[7] ?? "").padEnd(3, "0").slice(0, 3)));
  const back = new Date(wall);
  // 2 月 30 日之类会进位
  if (back.getUTCMonth() !== month - 1 || back.getUTCDate() !== day || !(wall >= MIN_MS && wall <= MAX_MS)) return null;
  const zone = m[8];
  if (!zone) return fromWallClock(wall, DEFAULT_TIME_ZONE);
  if (zone === "Z") return wall;
  const [hours, minutes] = [Number(zone.slice(1, 3)), Number(zone.slice(-2))];
  if (hours > 14 || minutes > 59) return null;
  return wall - (zone[0] === "-" ? -1 : 1) * (hours * 60 + minutes) * 60_000;
}

/** 格式里有不支持的字母时返回那个字母 */
export function formatDate(ms: number, format: string, zone: string): { text: string } | { unknown: string } {
  const p = partsIn(ms, zone);
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const tokens: Record<string, string> = { YYYY: pad(p.year, 4), MM: pad(p.month), M: String(p.month), DD: pad(p.day), D: String(p.day), HH: pad(p.hour), H: String(p.hour), mm: pad(p.minute), m: String(p.minute), ss: pad(p.second), s: String(p.second), T: "T" };
  let unknown = "";
  const text = format.replace(/YYYY|MM?|DD?|HH?|mm?|ss?|[A-Za-z]/g, (t) => {
    if (!(t in tokens)) unknown ||= t;
    return tokens[t] ?? "";
  });
  return unknown ? { unknown } : { text };
}
