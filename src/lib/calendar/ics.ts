/**
 * iCalendar（RFC 5545）的解析与输出。内容来自手机和外部邮箱，按不可信文本处理：
 * 读入限制大小与嵌套；输出统一转义，值里的换行和控制字符不可能变成新的一行。
 */
import { addDays, endOfDay, startOfDay } from "date-fns";
import { IMPORTED_TEXT_MAX } from "./shared";
import { fromWall, resolveZone, toWall, type WallTime } from "./timezone";

export const MAX_ICS_BYTES = 256 * 1024;
const MAX_DEPTH = 8;
const MAX_LINES = 20_000;
const PRODID = "-//OA Suite//Calendar//ZH";

export type IcsProp = { name: string; params: Record<string, string>; value: string };
export type IcsComponent = { name: string; props: IcsProp[]; children: IcsComponent[] };

export class IcsError extends Error {}

// ───────────── 文本层 ─────────────

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

export function escapeText(s: string): string {
  return s.replace(CONTROL_RE, "").replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r\n|\r|\n|\u2028|\u2029/g, "\\n");
}

export function unescapeText(s: string): string {
  return s.replace(/\\([\\;,nN])/g, (_, c: string) => (c === "n" || c === "N" ? "\n" : c)).replace(CONTROL_RE, "");
}

/** 参数值：含 : ; , 时加引号；引号、换行不能出现在参数里，直接去掉 */
function paramValue(v: string): string {
  const clean = v.replace(/[\u0000-\u001f\u007f"\u2028\u2029]/g, " ").trim();
  return /[:;,]/.test(clean) ? `"${clean}"` : clean;
}

/** 每行最多 75 字节，不切开一个 UTF-8 字符 */
function foldLine(line: string): string {
  if (Buffer.byteLength(line) <= 75) return line;
  const out: string[] = [];
  let cur = "";
  let size = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch);
    if (size + n > (out.length ? 74 : 75)) {
      out.push(cur);
      cur = "";
      size = 0;
    }
    cur += ch;
    size += n;
  }
  out.push(cur);
  return out.join("\r\n ");
}

export function serializeComponent(c: IcsComponent): string {
  const lines: string[] = [];
  const visit = (x: IcsComponent) => {
    lines.push(`BEGIN:${x.name}`);
    for (const p of x.props) {
      const params = Object.entries(p.params).map(([k, v]) => `;${k}=${paramValue(v)}`).join("");
      // 正常的值已经转义过；这里兜底，原样保留的外部属性也不能带出换行
      lines.push(foldLine(`${p.name}${params}:${p.value.replace(/[\r\n]+/g, " ")}`));
    }
    x.children.forEach(visit);
    lines.push(`END:${x.name}`);
  };
  visit(c);
  return lines.join("\r\n") + "\r\n";
}

function parseLine(line: string): IcsProp | null {
  let i = 0;
  while (i < line.length && line[i] !== ";" && line[i] !== ":") i++;
  const name = line.slice(0, i).toUpperCase();
  if (!/^[A-Z0-9-]+$/.test(name)) return null;
  const params: Record<string, string> = {};
  while (line[i] === ";") {
    const eq = line.indexOf("=", i);
    if (eq < 0) return null;
    const key = line.slice(i + 1, eq).toUpperCase();
    let j = eq + 1;
    let value = "";
    // 参数可以有多个值（逗号分隔），合成一个字符串即可
    for (;;) {
      if (line[j] === '"') {
        const end = line.indexOf('"', j + 1);
        if (end < 0) return null;
        value += line.slice(j + 1, end);
        j = end + 1;
      } else {
        const from = j;
        while (j < line.length && !";:,".includes(line[j])) j++;
        value += line.slice(from, j);
      }
      if (line[j] !== ",") break;
      value += ",";
      j++;
    }
    if (/^[A-Z0-9-]+$/.test(key)) params[key] = value;
    i = j;
  }
  return line[i] === ":" ? { name, params, value: line.slice(i + 1) } : null;
}

export function parseIcs(text: string, maxBytes = MAX_ICS_BYTES): IcsComponent {
  if (Buffer.byteLength(text) > maxBytes) throw new IcsError("日历内容过大");
  const lines = text.replace(/^\ufeff/, "").replace(/\r\n|\r/g, "\n").replace(/\n[ \t]/g, "").split("\n");
  if (lines.length > MAX_LINES) throw new IcsError("日历内容过大");
  const stack: IcsComponent[] = [];
  let root: IcsComponent | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    const p = parseLine(line);
    if (!p) continue;
    const kind = p.value.trim().toUpperCase();
    if (p.name === "BEGIN") {
      if (root) throw new IcsError("日历内容格式不正确");
      if (stack.length >= MAX_DEPTH) throw new IcsError("日历内容嵌套过深");
      const c: IcsComponent = { name: kind, props: [], children: [] };
      stack.at(-1)?.children.push(c);
      stack.push(c);
    } else if (p.name === "END") {
      const c = stack.pop();
      if (!c || c.name !== kind) throw new IcsError("日历内容格式不正确");
      if (!stack.length) root = c;
    } else {
      stack.at(-1)?.props.push(p);
    }
  }
  if (!root || stack.length || root.name !== "VCALENDAR") throw new IcsError("日历内容格式不正确");
  return root;
}

export const propOf = (c: IcsComponent, name: string) => c.props.find((p) => p.name === name);
const textOf = (c: IcsComponent, name: string) => {
  const p = propOf(c, name);
  return p ? unescapeText(p.value).trim() : "";
};

// ───────────── 时间 ─────────────

/** 一个时间值：全天只有日期；定时有墙上时间与时区（zone 为 null 表示按服务器时区解释的浮动时间） */
export type IcsTime = { allDay: boolean; wall: WallTime; zone: string | null; offsetMs?: number };

const serverZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone;

/** VTIMEZONE 里没有夏令时的固定偏移；认不出 TZID 时用 */
function fixedOffset(cal: IcsComponent, tzid: string): number | undefined {
  const tz = cal.children.find((c) => c.name === "VTIMEZONE" && propOf(c, "TZID")?.value === tzid);
  const m = /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(tz?.children.map((c) => c.name === "STANDARD" && propOf(c, "TZOFFSETTO")?.value).find(Boolean) || "");
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 3600 + Number(m[3]) * 60 + Number(m[4] ?? 0)) * 1000 : undefined;
}

export function parseTime(p: IcsProp, cal: IcsComponent): IcsTime | null {
  return parseTimeValue(p.value, p.params, cal);
}

export function parseTimeValue(raw: string, params: Record<string, string>, cal: IcsComponent): IcsTime | null {
  const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/.exec(raw.trim());
  if (!m) return null;
  const [y, mo, d, h, mi, s] = [m[1], m[2], m[3], m[4] ?? "0", m[5] ?? "0", m[6] ?? "0"].map(Number);
  const wall = Date.UTC(y, mo - 1, d, h, mi, Math.min(s, 59));
  const check = new Date(wall);
  if (y < 1900 || check.getUTCMonth() !== mo - 1 || check.getUTCDate() !== d || h > 23 || mi > 59) return null;
  if (!m[4]) return { allDay: true, wall, zone: null };
  if (m[7]) return { allDay: false, wall, zone: "UTC" };
  const tzid = params.TZID;
  if (!tzid) return { allDay: false, wall, zone: null };
  const zone = resolveZone(tzid);
  return zone ? { allDay: false, wall, zone } : { allDay: false, wall, zone: null, offsetMs: fixedOffset(cal, tzid) };
}

/** 墙上时间换成时刻；全天取服务器时区当天零点，和 OA 里存的一致 */
export function instantOf(t: IcsTime, wall: WallTime = t.wall): Date {
  const w = new Date(wall);
  if (t.allDay) return new Date(w.getUTCFullYear(), w.getUTCMonth(), w.getUTCDate());
  if (t.offsetMs !== undefined) return new Date(wall - t.offsetMs);
  return fromWall(wall, t.zone ?? serverZone());
}

function parseDuration(raw: string): { days: number; ms: number } | null {
  const m = /^([+-])?P(?:(\d{1,4})W)?(?:(\d{1,5})D)?(?:T(?:(\d{1,5})H)?(?:(\d{1,6})M)?(?:(\d{1,7})S)?)?$/.exec(raw.trim());
  if (!m || m[1] === "-") return null;
  const n = (i: number) => Number(m[i] ?? 0);
  return { days: n(2) * 7 + n(3), ms: (n(4) * 3600 + n(5) * 60 + n(6)) * 1000 };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");
const wallText = (w: WallTime) => {
  const d = new Date(w);
  return `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
};
export const utcText = (d: Date) => `${wallText(Math.floor(d.getTime() / 1000) * 1000)}Z`;
const dateText = (d: Date) => `${pad(d.getFullYear(), 4)}${pad(d.getMonth() + 1)}${pad(d.getDate())}`;

function timeProp(name: string, at: Date, allDay: boolean, zone?: { tzid: string; iana: string } | null): IcsProp {
  if (allDay) return { name, params: { VALUE: "DATE" }, value: dateText(at) };
  if (zone) return { name, params: { TZID: zone.tzid }, value: wallText(toWall(at, zone.iana)) };
  return { name, params: {}, value: utcText(at) };
}

// ───────────── 日程 ─────────────

export type EventStatus = "CONFIRMED" | "TENTATIVE" | "CANCELLED";

/** 一个 VEVENT 里 OA 认识的内容 */
export type ParsedVevent = {
  uid: string;
  title: string;
  description: string | null;
  location: string | null;
  startAt: Date;
  endAt: Date;
  allDay: boolean;
  status: EventStatus;
  timeZone: string | null;
  /** LAST-MODIFIED，没有时取 DTSTAMP（没有 METHOD 时两者同义）；都没有为 null */
  modifiedAt: Date | null;
  rrule: string | null;
  recurring: boolean;
  recurrenceId: string;
  attendees: { email: string; partstat: string }[];
};

const clip = (s: string, n: number) => ([...s].length > n ? [...s].slice(0, n).join("") : s);
/** 外部内容的长度上限：比 OA 表单宽，写回时不会截断用户原有的文字 */
export const IMPORT_LIMITS = IMPORTED_TEXT_MAX;
export const UNTITLED = "（无标题）";

export function parseVevent(ev: IcsComponent, cal: IcsComponent): ParsedVevent {
  const startProp = propOf(ev, "DTSTART");
  const start = startProp && parseTime(startProp, cal);
  if (!start) throw new IcsError("日程缺少开始时间");
  const startAt = instantOf(start);
  const endProp = propOf(ev, "DTEND");
  const end = endProp && parseTime(endProp, cal);
  const duration = parseDuration(propOf(ev, "DURATION")?.value ?? "");
  let endAt: Date;
  if (start.allDay) {
    // DTEND 不含当天；缺省为一天
    const exclusive = end ? instantOf({ ...end, allDay: true }) : addDays(startAt, duration?.days || 1);
    endAt = endOfDay(addDays(exclusive, -1));
    if (endAt < startAt) endAt = endOfDay(startAt);
  } else {
    endAt = end ? instantOf(end) : duration ? new Date(instantOf(start, start.wall + duration.days * 86_400_000).getTime() + duration.ms) : startAt;
    if (endAt < startAt) endAt = startAt;
  }
  const modified = ["LAST-MODIFIED", "DTSTAMP"].map((n) => propOf(ev, n)).map((p) => p && parseTime(p, cal)).find((t) => t && !t.allDay);
  const status = (propOf(ev, "STATUS")?.value ?? "").trim().toUpperCase();
  const rid = propOf(ev, "RECURRENCE-ID");
  return {
    uid: clip(textOf(ev, "UID"), 400),
    title: clip(textOf(ev, "SUMMARY").replace(/\s*\n\s*/g, " "), IMPORT_LIMITS.title) || UNTITLED,
    description: clip(textOf(ev, "DESCRIPTION"), IMPORT_LIMITS.description) || null,
    location: clip(textOf(ev, "LOCATION").replace(/\s*\n\s*/g, " "), IMPORT_LIMITS.location) || null,
    startAt,
    endAt,
    allDay: start.allDay,
    status: status === "TENTATIVE" || status === "CANCELLED" ? status : "CONFIRMED",
    timeZone: start.zone && start.zone !== "UTC" ? start.zone : null,
    modifiedAt: modified ? instantOf(modified) : null,
    rrule: clip(propOf(ev, "RRULE")?.value.trim() ?? "", 500) || null,
    recurring: ev.props.some((p) => p.name === "RRULE" || p.name === "RDATE"),
    recurrenceId: rid ? rid.value.trim() : "",
    attendees: ev.props
      .filter((p) => p.name === "ATTENDEE")
      .map((p) => ({ email: p.value.trim().replace(/^mailto:/i, "").toLowerCase(), partstat: (p.params.PARTSTAT ?? "").toUpperCase() })),
  };
}

export const veventsOf = (cal: IcsComponent) => cal.children.filter((c) => c.name === "VEVENT");

export type IcsPerson = { name: string; email: string };
export type OutgoingEvent = {
  uid: string;
  title: string;
  description: string | null;
  location: string | null;
  startAt: Date;
  endAt: Date;
  allDay: boolean;
  status: string;
  syncVersion: number;
  createdAt: Date;
  updatedAt: Date;
  /** 只在用户打开「带出参会人」时给出 */
  people?: { organizer: IcsPerson; attendees: (IcsPerson & { status: string })[] } | null;
};

const PARTSTAT: Record<string, string> = { accepted: "ACCEPTED", tentative: "TENTATIVE", declined: "DECLINED", pending: "NEEDS-ACTION" };
const text = (name: string, value: string | null): IcsProp[] => (value ? [{ name, params: {}, value: escapeText(value) }] : []);
/** 邮箱不是转义值，去掉可能破坏结构的字符 */
const mailto = (email: string) => `mailto:${email.replace(/[\s\u0000-\u001f";,]/g, "")}`;

const endValue = (e: Pick<OutgoingEvent, "endAt" | "allDay">) => (e.allDay ? addDays(startOfDay(e.endAt), 1) : e.endAt);

export function veventOf(e: OutgoingEvent): IcsComponent {
  return {
    name: "VEVENT",
    children: [],
    props: [
      ...text("UID", e.uid),
      { name: "DTSTAMP", params: {}, value: utcText(e.updatedAt) },
      { name: "CREATED", params: {}, value: utcText(e.createdAt) },
      { name: "LAST-MODIFIED", params: {}, value: utcText(e.updatedAt) },
      { name: "SEQUENCE", params: {}, value: String(Math.max(0, e.syncVersion - 1)) },
      timeProp("DTSTART", e.startAt, e.allDay),
      timeProp("DTEND", endValue(e), e.allDay),
      ...text("SUMMARY", e.title),
      ...text("LOCATION", e.location),
      ...text("DESCRIPTION", e.description),
      { name: "STATUS", params: {}, value: e.status === "TENTATIVE" || e.status === "CANCELLED" ? e.status : "CONFIRMED" },
      ...(e.people
        ? [
            { name: "ORGANIZER", params: { CN: e.people.organizer.name }, value: mailto(e.people.organizer.email) },
            ...e.people.attendees.map((a) => ({ name: "ATTENDEE", params: { CN: a.name, PARTSTAT: PARTSTAT[a.status] ?? "NEEDS-ACTION" }, value: mailto(a.email) })),
          ]
        : []),
    ],
  };
}

export function buildCalendar(events: OutgoingEvent[], name?: string): string {
  return serializeComponent({
    name: "VCALENDAR",
    props: [
      { name: "VERSION", params: {}, value: "2.0" },
      { name: "PRODID", params: {}, value: PRODID },
      { name: "CALSCALE", params: {}, value: "GREGORIAN" },
      ...(name ? [{ name: "X-WR-CALNAME", params: {}, value: escapeText(name) }] : []),
    ],
    children: events.map(veventOf),
  });
}

/**
 * 写回外部日历：在对方原文上只改 OA 认识且确实变了的属性，提醒、参会人、自定义属性原样保留。
 * 原来的时间带时区时继续用那个时区。
 */
export function patchCalendar(remote: string, e: OutgoingEvent, maxBytes?: number): string {
  const cal = parseIcs(remote, maxBytes);
  const ev = veventsOf(cal)[0];
  if (!ev) throw new IcsError("日历内容里没有日程");
  const before = parseVevent(ev, cal);
  const set = (name: string, next: IcsProp | null) => {
    const at = ev.props.findIndex((p) => p.name === name);
    if (at < 0) {
      if (next) ev.props.push(next);
    } else if (next) ev.props[at] = next;
    else ev.props.splice(at, 1);
  };
  const setText = (name: string, prev: string | null, value: string | null) => {
    if (prev !== value) set(name, text(name, value)[0] ?? null);
  };
  setText("SUMMARY", before.title, e.title);
  setText("DESCRIPTION", before.description, e.description);
  setText("LOCATION", before.location, e.location);
  if (before.allDay !== e.allDay || before.startAt.getTime() !== e.startAt.getTime() || before.endAt.getTime() !== e.endAt.getTime()) {
    const tzid = propOf(ev, "DTSTART")?.params.TZID;
    const iana = tzid ? resolveZone(tzid) : null;
    const zone = tzid && iana ? { tzid, iana } : null;
    set("DTSTART", timeProp("DTSTART", e.startAt, e.allDay, zone));
    set("DURATION", null);
    set("DTEND", timeProp("DTEND", endValue(e), e.allDay, zone));
  }
  if (before.status !== e.status) set("STATUS", { name: "STATUS", params: {}, value: e.status });
  set("DTSTAMP", { name: "DTSTAMP", params: {}, value: utcText(e.updatedAt) });
  set("LAST-MODIFIED", { name: "LAST-MODIFIED", params: {}, value: utcText(e.updatedAt) });
  const seq = Number(propOf(ev, "SEQUENCE")?.value);
  set("SEQUENCE", { name: "SEQUENCE", params: {}, value: String((Number.isInteger(seq) && seq >= 0 ? seq : 0) + 1) });
  return serializeComponent(cal);
}
