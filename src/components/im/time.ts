import { format, isThisYear, isToday, isYesterday } from "date-fns";
import { zhCN } from "date-fns/locale";

/** 会话列表时间：今天 HH:mm / 昨天 / 今年 M月d日 / yyyy/M/d */
export function convTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  if (isToday(d)) return format(d, "HH:mm");
  if (isYesterday(d)) return "昨天";
  if (isThisYear(d)) return format(d, "M月d日", { locale: zhCN });
  return format(d, "yyyy/M/d");
}
