/**
 * 内置 AI 助手（OpenAI 兼容 / Anthropic / Gemini）主动发消息：客户端 / 服务端共用的常量、视图类型与定时计算（不依赖数据库）。
 * Hermes 助手走 MCP 主动推送（见 ./hermes-push），不使用这里的配置。
 */
import {
  PUSH_CONTENT_MAX,
  PUSH_DEDUP_KEY_MAX,
  PUSH_DEDUP_WINDOW_MS,
  PUSH_DEFAULT_RATE_PER_HOUR,
  PUSH_DEFAULT_RATE_PER_MINUTE,
  PUSH_MAX_RATE_PER_HOUR,
  PUSH_MAX_RATE_PER_MINUTE,
  PUSH_MAX_TARGETS,
  PUSH_TITLE_MAX,
  type PushTargetKind,
  type PushTargetView,
} from "./hermes-push-shared";

export {
  PUSH_CONTENT_MAX as PROACTIVE_CONTENT_MAX,
  PUSH_DEDUP_KEY_MAX as PROACTIVE_DEDUP_KEY_MAX,
  PUSH_DEDUP_WINDOW_MS as PROACTIVE_DEDUP_WINDOW_MS,
  PUSH_DEFAULT_RATE_PER_HOUR as PROACTIVE_DEFAULT_RATE_PER_HOUR,
  PUSH_DEFAULT_RATE_PER_MINUTE as PROACTIVE_DEFAULT_RATE_PER_MINUTE,
  PUSH_MAX_RATE_PER_HOUR as PROACTIVE_MAX_RATE_PER_HOUR,
  PUSH_MAX_RATE_PER_MINUTE as PROACTIVE_MAX_RATE_PER_MINUTE,
  PUSH_MAX_TARGETS as PROACTIVE_MAX_TARGETS,
  PUSH_TITLE_MAX as PROACTIVE_TITLE_MAX,
};
export { composePushText as composeProactiveText, pushTargetDisplay as proactiveTargetDisplay } from "./hermes-push-shared";

export type ProactiveTargetKind = PushTargetKind;
export type ProactiveTargetView = PushTargetView;

export const PROACTIVE_SCHEDULE_KINDS = ["ONCE", "DAILY", "WEEKLY", "INTERVAL"] as const;
export type ProactiveScheduleKind = (typeof PROACTIVE_SCHEDULE_KINDS)[number];
export const PROACTIVE_SCHEDULE_LABELS: Record<ProactiveScheduleKind, string> = { ONCE: "一次", DAILY: "每天", WEEKLY: "每周", INTERVAL: "间隔" };

/** SELF：任务所有人与助手的私聊（个人提醒）；DM / GROUP：必须在白名单内 */
export const PROACTIVE_TASK_TARGETS = ["SELF", "DM", "GROUP"] as const;
export type ProactiveTaskTarget = (typeof PROACTIVE_TASK_TARGETS)[number];

export const PROACTIVE_TASK_MODES = ["PROMPT", "TEXT"] as const;
export type ProactiveTaskMode = (typeof PROACTIVE_TASK_MODES)[number];
export const PROACTIVE_MODE_LABELS: Record<ProactiveTaskMode, string> = { PROMPT: "让助手生成", TEXT: "固定文本" };

export const PROACTIVE_RUN_STATUSES = ["SENT", "SKIPPED", "FAILED", "DENIED", "MISSED"] as const;
export type ProactiveRunStatus = (typeof PROACTIVE_RUN_STATUSES)[number];
export const PROACTIVE_STATUS_META: Record<ProactiveRunStatus, { label: string; color: "green" | "gray" | "red" | "orange" }> = {
  SENT: { label: "已发送", color: "green" },
  SKIPPED: { label: "无内容跳过", color: "gray" },
  FAILED: { label: "失败", color: "red" },
  DENIED: { label: "已拒绝", color: "red" },
  MISSED: { label: "已错过", color: "orange" },
};

export const PROACTIVE_DEFAULT_TIMEZONE = "Asia/Shanghai";
export const PROACTIVE_MIN_INTERVAL_MINUTES = 5;
export const PROACTIVE_MAX_INTERVAL_MINUTES = 7 * 24 * 60;
/** 每位成员同时启用的个人提醒（发到与自己的私聊）上限，跨所有助手合计 */
export const PROACTIVE_PERSONAL_TASK_LIMIT = 20;
/** 每个助手的共享任务（发到白名单目标）上限 */
export const PROACTIVE_SHARED_TASK_LIMIT = 50;
export const PROACTIVE_NAME_MAX = 60;
export const PROACTIVE_PROMPT_MAX = 4000;
/** 单次生成（含工具调用）的总超时 */
export const PROACTIVE_RUN_TIMEOUT_MS = 60_000;
/** 调度器轮询间隔 */
export const PROACTIVE_POLL_MS = 15_000;
/** 抢占锁时长：超过即视为执行进程已退出，可被重新抢占 */
export const PROACTIVE_LOCK_MS = 2 * 60_000;
/** 超过该时长仍未执行的计划（如服务停机）记为「已错过」并顺延到下一次，不补发积压 */
export const PROACTIVE_MISS_GRACE_MS = 15 * 60_000;
/** 定时任务执行中助手创建的跟进提醒：每次执行最多 1 条、至少 N 分钟后、跟进链最深 3 层（跟进的跟进…） */
export const PROACTIVE_FOLLOWUP_PER_RUN = 1;
export const PROACTIVE_FOLLOWUP_MIN_DELAY_MINUTES = 5;
export const PROACTIVE_FOLLOWUP_MAX_DEPTH = 3;
/** 生成型任务：模型只回复该标记时不发送 */
export const PROACTIVE_NO_PUSH = "NO_PUSH";

export function isNoPushReply(text: string): boolean {
  return /^[`*\s]*NO_PUSH[`*\s。.!！]*$/i.test(text.trim());
}

export const WEEKDAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"] as const;

export type ProactiveTaskView = {
  id: string;
  agentId: string;
  name: string;
  enabled: boolean;
  scheduleKind: ProactiveScheduleKind;
  /** ONCE：触发时间（ISO） */
  runAt: string | null;
  timeOfDay: string | null;
  weekdays: number[];
  intervalMinutes: number | null;
  timezone: string;
  scheduleText: string;
  targetKind: ProactiveTaskTarget;
  targetRefId: string | null;
  targetLabel: string;
  mode: ProactiveTaskMode;
  prompt: string;
  title: string | null;
  skipIfEmpty: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  lastStatus: ProactiveRunStatus | null;
  lastError: string | null;
  lastConversationId: string | null;
  runCount: number;
  ownerName: string;
  mine: boolean;
  /** 个人提醒（发到所有人与助手的私聊），仅所有人本人可见 */
  personal: boolean;
  editable: boolean;
  /** 定时任务执行中由助手创建的跟进提醒 */
  followUp: boolean;
  /** 目标不在白名单，由所有人在聊天中确认卡片授权（只有所有人本人可修改） */
  ownerConfirmed: boolean;
};

export type ProactiveUserOption = { id: string; name: string; isSelf: boolean };
export type ProactiveGroupOption = { id: string; name: string; memberCount: number };

export type ProactiveConfigView = {
  agentId: string;
  agentName: string;
  botUserId: string;
  avatarColor: string;
  visibility: string;
  agentEnabled: boolean;
  /** 可修改开关 / 白名单 / 共享任务：共享助手需 settings:ai，私有助手仅创建者 */
  manageable: boolean;
  /** 可给自己建个人提醒 */
  canUseReminders: boolean;
  enabled: boolean;
  allowPersonalReminders: boolean;
  ratePerMinute: number;
  ratePerHour: number;
  targets: ProactiveTargetView[];
  userOptions: ProactiveUserOption[];
  groupOptions: ProactiveGroupOption[];
  /** 私有助手只能发给创建者本人 / 创建者所在的群 */
  selfOnlyDm: boolean;
  tasks: ProactiveTaskView[];
  personalTaskLimit: number;
  myActivePersonalTasks: number;
  timezone: string;
  updatedAt: string | null;
};

export type ProactiveSummary = { enabled: boolean; taskCount: number };

// ── 时区与定时计算（Intl，无第三方依赖；Asia/Shanghai 无夏令时，其他时区按当时偏移换算） ──

const dtfCache = new Map<string, Intl.DateTimeFormat>();
function dtf(tz: string): Intl.DateTimeFormat {
  let f = dtfCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    dtfCache.set(tz, f);
  }
  return f;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    dtf(tz);
    return true;
  } catch {
    return false;
  }
}

export type ZonedParts = { year: number; month: number; day: number; hour: number; minute: number; second: number; weekday: number };

/** 某时刻在指定时区的日期时间；weekday：1=周一 … 7=周日 */
export function zonedParts(date: Date, tz: string): ZonedParts {
  const p: Record<string, number> = {};
  for (const x of dtf(tz).formatToParts(date)) if (x.type !== "literal") p[x.type] = Number(x.value);
  const wd = new Date(Date.UTC(p.year, p.month - 1, p.day)).getUTCDay();
  return { year: p.year, month: p.month, day: p.day, hour: p.hour % 24, minute: p.minute, second: p.second, weekday: wd === 0 ? 7 : wd };
}

function offsetMs(date: Date, tz: string): number {
  const p = zonedParts(date, tz);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(date.getTime() / 1000) * 1000;
}

/** 指定时区的墙上时间 → UTC 时刻（月 / 日越界会自动进位） */
export function zonedToUtc(year: number, month: number, day: number, hour: number, minute: number, tz: string): Date {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = offsetMs(new Date(guess), tz);
  let t = guess - first;
  const second = offsetMs(new Date(t), tz);
  if (second !== first) t = guess - second;
  return new Date(t);
}

const pad = (n: number) => String(n).padStart(2, "0");

/** 「2026-05-01 09:00」 */
export function formatZoned(date: Date | string | null | undefined, tz = PROACTIVE_DEFAULT_TIMEZONE): string {
  if (!date) return "—";
  const d = typeof date === "string" ? new Date(date) : date;
  if (Number.isNaN(d.getTime())) return "—";
  const p = zonedParts(d, tz);
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const LOCAL_DT_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::\d{2})?$/;

export function parseTimeOfDay(s: string | null | undefined): { hour: number; minute: number } | null {
  const m = TIME_RE.exec((s ?? "").trim());
  return m ? { hour: Number(m[1]), minute: Number(m[2]) } : null;
}

/** 解析「YYYY-MM-DD HH:mm」（按 tz 的墙上时间）或带时区的 ISO 8601 */
export function parseZonedDateTime(raw: string, tz = PROACTIVE_DEFAULT_TIMEZONE): Date | null {
  const s = raw.trim();
  const m = LOCAL_DT_RE.exec(s);
  if (m) {
    const [y, mo, d, h, mi] = m.slice(1).map(Number);
    if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) return null;
    const out = zonedToUtc(y, mo, d, h, mi, tz);
    const back = zonedParts(out, tz);
    return back.day === d && back.month === mo ? out : null;
  }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? null : d;
  }
  return null;
}

/** 本地日期输入框用：「2026-05-01T09:00」 */
export function toZonedInputValue(date: Date | string | null | undefined, tz = PROACTIVE_DEFAULT_TIMEZONE): string {
  const s = formatZoned(date, tz);
  return s === "—" ? "" : s.replace(" ", "T");
}

export type ScheduleSpec = {
  scheduleKind: ProactiveScheduleKind | string;
  runAt: Date | null;
  timeOfDay: string | null;
  weekdays: readonly number[];
  intervalMinutes: number | null;
  timezone: string;
};

/**
 * 下一次触发时间（严格晚于 after）：ONCE 返回 runAt（已过则 null）；
 * DAILY / WEEKLY 按时区墙上时间计算；INTERVAL 以 anchor（上一次计划时间，缺省为 after）为基准按固定步长对齐，
 * 停机后恢复时直接跳到下一个未来的时间点，不补发中间错过的次数。
 */
export function nextRunAfter(spec: ScheduleSpec, after: Date, anchor?: Date | null): Date | null {
  const tz = spec.timezone || PROACTIVE_DEFAULT_TIMEZONE;
  switch (spec.scheduleKind) {
    case "ONCE":
      return spec.runAt && spec.runAt.getTime() > after.getTime() ? spec.runAt : null;
    case "INTERVAL": {
      const minutes = spec.intervalMinutes ?? 0;
      if (minutes < 1) return null;
      const step = minutes * 60_000;
      const base = (anchor ?? after).getTime();
      let t = base + step;
      if (t <= after.getTime()) t = base + (Math.floor((after.getTime() - base) / step) + 1) * step;
      return new Date(t);
    }
    case "DAILY":
    case "WEEKLY": {
      const time = parseTimeOfDay(spec.timeOfDay);
      if (!time) return null;
      const days = spec.scheduleKind === "WEEKLY" ? new Set(spec.weekdays) : null;
      if (days && !days.size) return null;
      const p = zonedParts(after, tz);
      for (let i = 0; i <= 8; i++) {
        const local = new Date(Date.UTC(p.year, p.month - 1, p.day + i));
        const wd = local.getUTCDay() || 7;
        if (days && !days.has(wd)) continue;
        const at = zonedToUtc(local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate(), time.hour, time.minute, tz);
        if (at.getTime() > after.getTime()) return at;
      }
      return null;
    }
  }
  return null;
}

export function weekdaysText(days: readonly number[]): string {
  const sorted = [...new Set(days)].filter((d) => d >= 1 && d <= 7).sort((a, b) => a - b);
  if (sorted.length === 7) return "每天";
  if (sorted.join() === "1,2,3,4,5") return "工作日";
  if (sorted.join() === "6,7") return "周末";
  return `每周${sorted.map((d) => WEEKDAY_LABELS[d - 1]).join("、")}`;
}

export function describeSchedule(spec: Omit<ScheduleSpec, "runAt"> & { runAt: Date | string | null }): string {
  const tz = spec.timezone || PROACTIVE_DEFAULT_TIMEZONE;
  const zone = tz === PROACTIVE_DEFAULT_TIMEZONE ? "" : `（${tz}）`;
  switch (spec.scheduleKind) {
    case "ONCE":
      return `一次 · ${formatZoned(spec.runAt, tz)}${zone}`;
    case "DAILY":
      return `每天 ${spec.timeOfDay ?? "—"}${zone}`;
    case "WEEKLY":
      return `${weekdaysText(spec.weekdays)} ${spec.timeOfDay ?? "—"}${zone}`;
    case "INTERVAL": {
      const m = spec.intervalMinutes ?? 0;
      return m % 60 === 0 ? `每 ${m / 60} 小时` : `每 ${m} 分钟`;
    }
  }
  return String(spec.scheduleKind);
}

export function parseWeekdays(json: string | null | undefined): number[] {
  try {
    const v = JSON.parse(json ?? "[]") as unknown;
    return Array.isArray(v) ? [...new Set(v.map(Number).filter((d) => Number.isInteger(d) && d >= 1 && d <= 7))].sort((a, b) => a - b) : [];
  } catch {
    return [];
  }
}
