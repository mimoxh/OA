/** 外部重复日程在一段时间内的展开。只读显示用；认不出的规则只给出首次，并标记 partial */
import { endOfDay, format as formatDate } from "date-fns";
import { instantOf, parseTime, parseTimeValue, parseVevent, propOf, utcText, veventsOf, type IcsComponent, type IcsTime, type ParsedVevent } from "./ics";
import type { WallTime } from "./timezone";

export const MAX_OCCURRENCES = 400;
const MAX_PERIODS = 50_000;
/** 粗判多留的两天里最多会多出的次数 */
const WINDOW_SLACK = 10;
const DAY = 86_400_000;
const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

type Rule = {
  freq: "DAILY" | "WEEKLY" | "MONTHLY" | "YEARLY";
  interval: number;
  count: number | null;
  until: IcsTime | null;
  byDay: { day: number; nth: number }[];
  byMonthDay: number[];
  byMonth: number[];
  bySetPos: number[];
  weekStart: number;
};

const numbers = (raw: string, max: number): number[] | null => {
  const list = raw.split(",").map(Number);
  return list.every((n) => Number.isInteger(n) && n !== 0 && Math.abs(n) <= max) ? list : null;
};

function parseRule(raw: string, cal: IcsComponent): Rule | null {
  const r: Rule = { freq: "DAILY", interval: 1, count: null, until: null, byDay: [], byMonthDay: [], byMonth: [], bySetPos: [], weekStart: 1 };
  let freq = "";
  for (const part of raw.toUpperCase().split(";")) {
    if (!part) continue;
    const [key, value = ""] = part.split("=");
    const list = (max: number) => numbers(value, max);
    if (key === "FREQ") freq = value;
    else if (key === "INTERVAL") r.interval = Number(value);
    else if (key === "COUNT") r.count = Number(value);
    else if (key === "UNTIL") {
      r.until = parseTimeValue(value, {}, cal);
      if (!r.until) return null;
    } else if (key === "WKST") r.weekStart = WEEKDAYS.indexOf(value);
    else if (key === "BYDAY") {
      for (const d of value.split(",")) {
        const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/.exec(d);
        if (!m) return null;
        r.byDay.push({ day: WEEKDAYS.indexOf(m[2]), nth: Number(m[1] ?? 0) });
      }
    } else if (key === "BYMONTHDAY") {
      const v = list(31);
      if (!v) return null;
      r.byMonthDay = v;
    } else if (key === "BYMONTH") {
      const v = list(12);
      if (!v || v.some((n) => n < 0)) return null;
      r.byMonth = v;
    } else if (key === "BYSETPOS") {
      const v = list(366);
      if (!v) return null;
      r.bySetPos = v;
    } else return null;
  }
  if (freq !== "DAILY" && freq !== "WEEKLY" && freq !== "MONTHLY" && freq !== "YEARLY") return null;
  r.freq = freq;
  const ok = Number.isInteger(r.interval) && r.interval >= 1 && (r.count === null || (Number.isInteger(r.count) && r.count >= 1)) && r.weekStart >= 0;
  // 这些组合含义复杂且少见，宁可标为部分支持也不算错
  const odd = (freq === "YEARLY" && r.byDay.length > 0 && !r.byMonth.length) || (freq === "WEEKLY" && r.byMonthDay.length > 0) || ((freq === "DAILY" || freq === "WEEKLY") && r.byDay.some((d) => d.nth));
  return ok && !odd ? r : null;
}

const daysIn = (y: number, m: number) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/** 某个月里符合 BYDAY / BYMONTHDAY 的日期 */
function monthDays(r: Rule, y: number, m: number, fallback: number): number[] {
  const total = daysIn(y, m);
  let days: number[] | null = r.byMonthDay.length ? r.byMonthDay.map((d) => (d < 0 ? total + d + 1 : d)).filter((d) => d >= 1 && d <= total) : null;
  if (r.byDay.length) {
    const first = new Date(Date.UTC(y, m, 1)).getUTCDay();
    const hit = new Set<number>();
    for (const { day, nth } of r.byDay) {
      const all: number[] = [];
      for (let d = 1 + ((day - first + 7) % 7); d <= total; d += 7) all.push(d);
      for (const d of nth ? [nth > 0 ? all[nth - 1] : all[all.length + nth]] : all) if (d) hit.add(d);
    }
    days = days ? days.filter((d) => hit.has(d)) : [...hit];
  }
  return (days ?? (fallback <= total ? [fallback] : [])).sort((a, b) => a - b);
}

/** 一个周期内的候选日期（墙上时间的当天零点），升序 */
function candidates(r: Rule, start: Date, n: number): number[] {
  const y = start.getUTCFullYear();
  const m = start.getUTCMonth();
  const base = Date.UTC(y, m, start.getUTCDate());
  const step = n * r.interval;
  const monthOk = (t: number) => !r.byMonth.length || r.byMonth.includes(new Date(t).getUTCMonth() + 1);
  const dayOk = (t: number) => !r.byDay.length || r.byDay.some((d) => d.day === new Date(t).getUTCDay());
  let out: number[];
  if (r.freq === "DAILY") {
    const t = base + step * DAY;
    const d = new Date(t);
    const md = !r.byMonthDay.length || r.byMonthDay.some((x) => (x < 0 ? daysIn(d.getUTCFullYear(), d.getUTCMonth()) + x + 1 : x) === d.getUTCDate());
    out = md && monthOk(t) && dayOk(t) ? [t] : [];
  } else if (r.freq === "WEEKLY") {
    const weekday = new Date(base).getUTCDay();
    const week = base - ((weekday - r.weekStart + 7) % 7) * DAY + step * 7 * DAY;
    const days = r.byDay.length ? r.byDay.map((d) => d.day) : [weekday];
    out = [...new Set(days)].map((d) => week + ((d - r.weekStart + 7) % 7) * DAY).filter(monthOk).sort((a, b) => a - b);
  } else {
    const months = r.freq === "MONTHLY" ? [m + step] : (r.byMonth.length ? [...r.byMonth].sort((a, b) => a - b).map((x) => x - 1) : [m]);
    const year = r.freq === "YEARLY" ? y + step : y;
    out = months.flatMap((mm) => {
      const first = new Date(Date.UTC(year, mm, 1));
      const [yy, mon] = [first.getUTCFullYear(), first.getUTCMonth()];
      if (r.freq === "MONTHLY" && !monthOk(first.getTime())) return [];
      return monthDays(r, yy, mon, start.getUTCDate()).map((d) => Date.UTC(yy, mon, d));
    });
  }
  if (!r.bySetPos.length) return out;
  const picked = r.bySetPos.map((p) => (p > 0 ? out[p - 1] : out[out.length + p])).filter((t) => t !== undefined);
  return [...new Set(picked)].sort((a, b) => a - b);
}

export type Occurrence = Omit<ParsedVevent, "attendees"> & { recurrenceId: string };
export type Expansion = { occurrences: Occurrence[]; partial: boolean };

/** 某一次的稳定标识：原定时间，不随改期和展开窗口变化 */
const keyText = (slot: number, allDay: boolean) => (allDay ? formatDate(new Date(slot), "yyyyMMdd") : utcText(new Date(slot)));

/** 展开一个资源里的全部日程；非重复的原样返回一条（recurrenceId 为空串） */
export function expandResource(cal: IcsComponent, window: { start: Date; end: Date }): Expansion {
  const all = veventsOf(cal);
  const masterC = all.find((c) => !propOf(c, "RECURRENCE-ID"));
  const overrides = all.filter((c) => propOf(c, "RECURRENCE-ID"));
  const inWindow = (e: { startAt: Date; endAt: Date }) => e.startAt <= window.end && e.endAt >= window.start;
  if (!masterC) {
    // 只被邀请参加其中几次时，对方只给出这几次
    const list = overrides.map((c) => parseVevent(c, cal)).filter((e) => e.status !== "CANCELLED");
    return { occurrences: list.filter(inWindow).slice(0, MAX_OCCURRENCES), partial: false };
  }
  const master = parseVevent(masterC, cal);
  if (!master.recurring && !overrides.length) return { occurrences: [{ ...master, recurrenceId: "" }], partial: false };

  const startProp = propOf(masterC, "DTSTART")!;
  const start = parseTime(startProp, cal)!;
  const startDate = new Date(start.wall);
  const clock = start.wall - Date.UTC(startDate.getUTCFullYear(), startDate.getUTCMonth(), startDate.getUTCDate());
  const duration = master.endAt.getTime() - master.startAt.getTime();
  const spanDays = Math.round((endOfDay(master.endAt).getTime() - master.startAt.getTime()) / DAY);

  const times = (name: string) =>
    masterC.props
      .filter((p) => p.name === name)
      .flatMap((p) => p.value.split(",").map((v) => parseTimeValue(v.split("/")[0], p.params, cal)))
      .filter((t): t is IcsTime => !!t);
  // EXDATE、RECURRENCE-ID 可能写成另一个时区，按时刻比较；全天按日期比较
  const sameSlot = (t: IcsTime) => instantOf(t.allDay === start.allDay ? t : { ...t, allDay: start.allDay }).getTime();
  const excluded = new Set(times("EXDATE").map(sameSlot));
  const moved = new Map<number, ParsedVevent>();
  for (const c of overrides) {
    const t = parseTime(propOf(c, "RECURRENCE-ID")!, cal);
    if (t) moved.set(sameSlot(t), parseVevent(c, cal));
  }

  const walls = new Set<WallTime>();
  let partial = false;
  const rule = master.rrule ? parseRule(master.rrule, cal) : null;
  const unsupported = !!master.rrule && !rule;
  if (rule) {
    const untilMs = rule.until ? (rule.until.allDay && !start.allDay ? rule.until.wall + DAY - 1 : null) : null;
    const pastUntil = (w: WallTime) => {
      if (!rule.until) return false;
      return untilMs !== null ? w > untilMs : start.allDay ? w > rule.until.wall : instantOf(start, w) > instantOf(rule.until);
    };
    // 窗口用墙上时间粗判，多留两天，最后再按时刻精确过滤
    const limit = window.end.getTime() + 2 * DAY;
    let seen = 0;
    let n = 0;
    loop: for (; n < MAX_PERIODS; n++) {
      const list = candidates(rule, startDate, n);
      for (const day of list) {
        const w = day + clock;
        if (w < start.wall) continue;
        if (pastUntil(w) || w > limit) break loop;
        seen++;
        if (w + duration >= window.start.getTime() - 2 * DAY) walls.add(w);
        if (rule.count && seen >= rule.count) break loop;
        if (walls.size > MAX_OCCURRENCES + WINDOW_SLACK) break loop;
      }
      // 没有候选的周期（如 2 月 30 日）也要能结束
      if (!list.length && start.wall + n * rule.interval * DAY * (rule.freq === "DAILY" ? 1 : rule.freq === "WEEKLY" ? 7 : rule.freq === "MONTHLY" ? 28 : 365) > limit) break;
    }
    if (n >= MAX_PERIODS || walls.size > MAX_OCCURRENCES + WINDOW_SLACK) partial = true;
  } else {
    walls.add(start.wall);
    partial = unsupported;
  }
  if (!unsupported) for (const t of times("RDATE")) walls.add(t.wall);

  const out: Occurrence[] = [];
  for (const w of [...walls].sort((a, b) => a - b)) {
    const startAt = instantOf(start, w);
    const slot = startAt.getTime();
    if (excluded.has(slot)) continue;
    const key = keyText(slot, start.allDay);
    const change = moved.get(slot);
    if (change) {
      moved.delete(slot);
      if (change.status !== "CANCELLED") out.push({ ...change, rrule: master.rrule, recurring: true, recurrenceId: key });
      continue;
    }
    const endAt = master.allDay ? endOfDay(instantOf(start, w + (spanDays - 1) * DAY)) : new Date(slot + duration);
    out.push({ ...master, startAt, endAt, recurrenceId: key });
  }
  // 从窗口外改期进来的那几次
  for (const [slot, change] of moved) {
    if (change.status !== "CANCELLED") out.push({ ...change, rrule: master.rrule, recurring: true, recurrenceId: keyText(slot, start.allDay) });
  }
  const hit = out.filter(inWindow);
  return { occurrences: hit.slice(0, MAX_OCCURRENCES), partial: partial || hit.length > MAX_OCCURRENCES };
}
