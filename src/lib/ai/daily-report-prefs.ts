/** 工作台智能日报的「收起」偏好：存在 Cookie 里，服务端首屏渲染就能拿到，避免展开 / 收起闪烁 */
export const DAILY_REPORT_COLLAPSED_COOKIE = "oa_daily_report_collapsed";

const ONE_YEAR = 60 * 60 * 24 * 365;

export const isDailyReportCollapsed = (value: string | null | undefined) => value === "1";

/** 从 `document.cookie` 形式的字符串里读取收起状态 */
export function readDailyReportCollapsed(cookieHeader: string | null | undefined): boolean {
  if (!cookieHeader) return false;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === DAILY_REPORT_COLLAPSED_COOKIE) return isDailyReportCollapsed(part.slice(eq + 1).trim());
  }
  return false;
}

/** 写入 `document.cookie` 的字符串；展开时直接删除 Cookie */
export function dailyReportCollapsedCookie(collapsed: boolean): string {
  const base = `${DAILY_REPORT_COLLAPSED_COOKIE}=${collapsed ? "1" : ""}; Path=/; SameSite=Lax`;
  return collapsed ? `${base}; Max-Age=${ONE_YEAR}` : `${base}; Max-Age=0`;
}

/**
 * 工作台原有的「待办」区（审批、任务、日程）与智能日报内容重复：
 * 日报展开时隐藏，日报收起或工作台没有日报时显示。
 */
export const showLegacyTodos = ({ hasDailyReport, collapsed }: { hasDailyReport: boolean; collapsed: boolean }) => !hasDailyReport || collapsed;
