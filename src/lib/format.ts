import { format, formatDistanceToNowStrict, isValid } from "date-fns";
import { zhCN } from "date-fns/locale";

type DateLike = Date | string | number | null | undefined;

function toDate(d: DateLike): Date | null {
  if (d === null || d === undefined || d === "") return null;
  const v = d instanceof Date ? d : new Date(d);
  return isValid(v) ? v : null;
}

export function formatMoney(n: number | null | undefined, opts: { symbol?: boolean } = {}) {
  const v = Number(n ?? 0);
  const s = v.toLocaleString("zh-CN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return opts.symbol === false ? s : `¥${s}`;
}

export function formatNumber(n: number | null | undefined, digits = 0) {
  return Number(n ?? 0).toLocaleString("zh-CN", { maximumFractionDigits: digits });
}

export function formatDate(d: DateLike, pattern = "yyyy-MM-dd") {
  const v = toDate(d);
  return v ? format(v, pattern, { locale: zhCN }) : "—";
}

export function formatDateTime(d: DateLike) {
  return formatDate(d, "yyyy-MM-dd HH:mm");
}

export function formatRelative(d: DateLike) {
  const v = toDate(d);
  if (!v) return "—";
  if (Math.abs(Date.now() - v.getTime()) < 60_000) return "刚刚";
  return formatDistanceToNowStrict(v, { addSuffix: true, locale: zhCN });
}

/** 日程的时间段：全天只写日期，同一天只写一次日期 */
export function formatEventTime(start: Date, end: Date, allDay: boolean) {
  if (allDay) {
    const s = format(start, "M月d日");
    const e = format(end, "M月d日");
    return s === e ? `${s} 全天` : `${s} - ${e} 全天`;
  }
  const sameDay = format(start, "yyyy-MM-dd") === format(end, "yyyy-MM-dd");
  return `${format(start, "M月d日 HH:mm")} - ${format(end, sameDay ? "HH:mm" : "M月d日 HH:mm")}`;
}

/** 供 <input type="date"> 使用 */
export function toDateInput(d: DateLike) {
  const v = toDate(d);
  return v ? format(v, "yyyy-MM-dd") : "";
}

/** 解析表单中的日期字符串，空值返回 null */
export function parseDateInput(s: FormDataEntryValue | string | null | undefined): Date | null {
  if (typeof s !== "string" || !s.trim()) return null;
  const v = new Date(s);
  return isValid(v) ? v : null;
}

/**
 * 同 parseDateInput，但保证「yyyy-MM-dd」存下后按本机时区读回仍是这一天：
 * 纯日期会被当作 UTC 零点，在 UTC 以西的机器上读回来是前一天，这时改用本地零点。东八区的结果不变。
 */
export function parseDayInput(s: string | null | undefined): Date | null {
  const v = parseDateInput(s);
  if (!v || !/^\d{4}-\d{2}-\d{2}$/.test(s!.trim()) || toDateInput(v) === s!.trim()) return v;
  return new Date(`${s!.trim()}T00:00:00`);
}
