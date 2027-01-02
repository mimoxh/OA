export type IcsFields = { uid: string; title?: string; start?: string; end?: string; modified?: string | null; extra?: string[] };
/** 一条 UTC 日程；modified 为 null 时不带任何修改时间 */
export const ics = ({ uid, title = "标题", start = "20270110T020000Z", end = "20270110T030000Z", modified = "20270101T000000Z", extra = [] }: IcsFields) =>
  ["BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//test//EN", "BEGIN:VEVENT", `UID:${uid}`, `DTSTART:${start}`, `DTEND:${end}`, `SUMMARY:${title}`, ...(modified ? [`DTSTAMP:${modified}`, `LAST-MODIFIED:${modified}`] : []), ...extra, "END:VEVENT", "END:VCALENDAR", ""].join("\r\n");

export const stampOf = (d: Date) => d.toISOString().replace(/[-:]|\.\d{3}/g, "");
