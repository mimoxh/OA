import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildCalendar, escapeText, IcsError, parseIcs, parseVevent, patchCalendar, veventsOf, type OutgoingEvent } from "@/lib/calendar/ics";
import { expandResource } from "@/lib/calendar/recurrence";
import { fromWall, resolveZone } from "@/lib/calendar/timezone";

const at = (s: string) => new Date(s);
const base: OutgoingEvent = { uid: "u1@oa-suite", title: "评审", description: null, location: null, startAt: at("2027-01-07T10:00:00+08:00"), endAt: at("2027-01-07T11:30:00+08:00"), allDay: false, status: "CONFIRMED", syncVersion: 3, createdAt: at("2027-01-01T00:00:00Z"), updatedAt: at("2027-01-02T03:04:05Z") };
const first = (ics: string) => {
  const cal = parseIcs(ics);
  return parseVevent(veventsOf(cal)[0], cal);
};
const vcal = (body: string, tz = "") => `BEGIN:VCALENDAR\r\nVERSION:2.0\r\n${tz}BEGIN:VEVENT\r\nUID:x\r\n${body}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
const window = { start: at("2027-01-01T00:00:00+08:00"), end: at("2027-01-31T23:59:59+08:00") };
const starts = (ics: string, w = window) => expandResource(parseIcs(ics), w).occurrences.map((o) => o.startAt.toISOString());

describe("iCalendar 输出", () => {
  it("定时日程输出 UTC，读回来时刻不变", () => {
    const ics = buildCalendar([base]);
    assert.match(ics, /\r\nDTSTART:20270107T020000Z\r\nDTEND:20270107T033000Z\r\n/);
    const back = first(ics);
    assert.deepEqual([back.startAt, back.endAt, back.allDay, back.uid, back.modifiedAt], [base.startAt, base.endAt, false, base.uid, base.updatedAt]);
  });

  it("全天日程的 DTEND 是次日，1 天和 3 天往返都不差一天", () => {
    for (const [end, dtend] of [["2027-01-07T23:59:59.999+08:00", "20270108"], ["2027-01-09T23:59:59.999+08:00", "20270110"]]) {
      const e = { ...base, allDay: true, startAt: at("2027-01-07T00:00:00+08:00"), endAt: at(end) };
      const ics = buildCalendar([e]);
      assert.match(ics, new RegExp(`DTSTART;VALUE=DATE:20270107\r\nDTEND;VALUE=DATE:${dtend}`));
      assert.deepEqual([first(ics).startAt, first(ics).endAt, first(ics).allDay], [e.startAt, e.endAt, true]);
    }
  });

  it("标题、地点、参会人里的换行和控制字符不能造出新的一行", () => {
    const evil = "A\r\nEND:VEVENT\r\nBEGIN:VEVENT\nUID:evil\u2028X:1\u0000;,\\";
    const ics = buildCalendar([{ ...base, title: evil, location: evil, description: evil, people: { organizer: { name: `"\r\nATTENDEE:evil`, email: "a@x.test\r\nX-EVIL:1" }, attendees: [{ name: "b;:,", email: "b@x.test", status: "accepted" }] } }]);
    const cal = parseIcs(ics);
    assert.equal(veventsOf(cal).length, 1);
    assert.deepEqual([...new Set(cal.children[0].props.map((p) => p.name))].sort(), ["ATTENDEE", "CREATED", "DESCRIPTION", "DTEND", "DTSTAMP", "DTSTART", "LAST-MODIFIED", "LOCATION", "ORGANIZER", "SEQUENCE", "STATUS", "SUMMARY", "UID"]);
    assert.equal(first(ics).description, "A\nEND:VEVENT\nBEGIN:VEVENT\nUID:evil\nX:1;,\\");
    assert.equal(first(ics).attendees[0].partstat, "ACCEPTED");
  });

  it("每行不超过 75 字节，不切开汉字，展开后与原文一致", () => {
    const title = "很长的中文标题🙂".repeat(30);
    const ics = buildCalendar([{ ...base, title }]);
    for (const line of ics.split("\r\n")) assert.ok(Buffer.byteLength(line) <= 75, line);
    assert.ok(!ics.includes("\ufffd"));
    assert.equal(first(ics).title, title);
  });

  it("取消的日程输出 STATUS:CANCELLED；不带参会人时没有 ORGANIZER、ATTENDEE", () => {
    const ics = buildCalendar([{ ...base, status: "CANCELLED" }]);
    assert.match(ics, /STATUS:CANCELLED/);
    assert.doesNotMatch(ics, /ORGANIZER|ATTENDEE/);
  });
});

describe("iCalendar 读入", () => {
  it("TZID、Windows 时区名、带前缀的时区、浮动时间、固定偏移都换成正确时刻", () => {
    const tz = "BEGIN:VTIMEZONE\r\nTZID:自定义\r\nBEGIN:STANDARD\r\nDTSTART:19700101T000000\r\nTZOFFSETFROM:+0900\r\nTZOFFSETTO:+0900\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\n";
    const cases: [string, string][] = [
      ["DTSTART;TZID=Asia/Shanghai:20270107T100000", "2027-01-07T02:00:00.000Z"],
      ["DTSTART;TZID=\"China Standard Time\":20270107T100000", "2027-01-07T02:00:00.000Z"],
      ["DTSTART;TZID=/freeassociation.sourceforge.net/Asia/Shanghai:20270107T100000", "2027-01-07T02:00:00.000Z"],
      ["DTSTART;TZID=America/New_York:20270707T100000", "2027-07-07T14:00:00.000Z"],
      ["DTSTART:20270107T100000", "2027-01-07T02:00:00.000Z"],
      ["DTSTART:20270107T020000Z", "2027-01-07T02:00:00.000Z"],
      ["DTSTART;TZID=自定义:20270107T110000", "2027-01-07T02:00:00.000Z"],
    ];
    for (const [line, want] of cases) assert.equal(first(vcal(line, tz)).startAt.toISOString(), want, line);
  });

  it("夏令时切换：跳过和重复的时刻都有确定结果", () => {
    assert.equal(fromWall(Date.UTC(2027, 2, 14, 2, 30), "America/New_York").toISOString(), "2027-03-14T07:30:00.000Z");
    assert.equal(fromWall(Date.UTC(2027, 10, 7, 1, 30), "America/New_York").toISOString(), "2027-11-07T05:30:00.000Z");
    assert.equal(resolveZone("Nowhere/Land"), null);
  });

  it("DURATION、缺少 DTEND、结束早于开始都能处理；没有标题时给出占位", () => {
    assert.equal(first(vcal("DTSTART:20270107T020000Z\r\nDURATION:PT1H30M")).endAt.toISOString(), "2027-01-07T03:30:00.000Z");
    assert.equal(first(vcal("DTSTART:20270107T020000Z\r\nDTEND:20270106T020000Z")).endAt.toISOString(), "2027-01-07T02:00:00.000Z");
    const day = first(vcal("DTSTART;VALUE=DATE:20270107"));
    assert.deepEqual([day.startAt, day.endAt, day.title], [at("2027-01-07T00:00:00+08:00"), at("2027-01-07T23:59:59.999+08:00"), "（无标题）"]);
  });

  it("过大、嵌套过深、没有闭合、日期不存在的内容都拒绝", () => {
    assert.throws(() => parseIcs(vcal(`DTSTART:20270107T020000Z\r\nX:${"a".repeat(300_000)}`)), IcsError);
    assert.throws(() => parseIcs("BEGIN:VCALENDAR\n" + "BEGIN:X\n".repeat(20)), IcsError);
    assert.throws(() => parseIcs("BEGIN:VCALENDAR\nBEGIN:VEVENT\nEND:VCALENDAR\n"), IcsError);
    assert.throws(() => first(vcal("DTSTART:20270231T020000Z")), IcsError);
    assert.throws(() => first(vcal("SUMMARY:x")), IcsError);
  });

  it("转义往返", () => assert.equal(escapeText("a;b,c\\d\r\ne"), "a\\;b\\,c\\\\d\\ne"));
});

describe("写回时保留对方内容", () => {
  const remote = vcal("DTSTAMP:20270101T000000Z\r\nDTSTART;TZID=Asia/Shanghai:20270107T100000\r\nDURATION:PT1H\r\nSUMMARY:旧标题\r\nLOCATION:大堂\r\nX-QQ-ID;X-P=\"a:b\":42\r\nATTENDEE;CN=客户:mailto:c@x.test\r\nSEQUENCE:4\r\nBEGIN:VALARM\r\nACTION:DISPLAY\r\nTRIGGER:-PT15M\r\nEND:VALARM");
  const same = { ...base, title: "旧标题", location: "大堂", startAt: at("2027-01-07T10:00:00+08:00"), endAt: at("2027-01-07T11:00:00+08:00") };

  it("只改标题：时间写法、提醒、参会人、自定义属性都不动，SEQUENCE 加一", () => {
    const out = patchCalendar(remote, { ...same, title: "新标题" });
    for (const keep of ["DTSTART;TZID=Asia/Shanghai:20270107T100000", "DURATION:PT1H", 'X-QQ-ID;X-P="a:b":42', "ATTENDEE;CN=客户:mailto:c@x.test", "TRIGGER:-PT15M", "LOCATION:大堂", "SEQUENCE:5", "SUMMARY:新标题"]) assert.ok(out.includes(keep), keep);
  });

  it("改时间：沿用原来的时区，DURATION 换成 DTEND；清空地点会删掉该属性", () => {
    const out = patchCalendar(remote, { ...same, endAt: at("2027-01-07T12:00:00+08:00"), location: null });
    assert.match(out, /DTSTART;TZID=Asia\/Shanghai:20270107T100000/);
    assert.match(out, /DTEND;TZID=Asia\/Shanghai:20270107T120000/);
    assert.doesNotMatch(out, /DURATION|LOCATION/);
  });
});

describe("重复日程展开", () => {
  const rule = (r: string, extra = "") => vcal(`DTSTART;TZID=Asia/Shanghai:20270105T200000\r\nDTEND;TZID=Asia/Shanghai:20270105T210000\r\nRRULE:${r}${extra}`);

  it("每周、间隔、次数、截止时间", () => {
    assert.deepEqual(starts(rule("FREQ=WEEKLY")), ["05", "12", "19", "26"].map((d) => `2027-01-${d}T12:00:00.000Z`));
    assert.deepEqual(starts(rule("FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH")), ["05", "07", "19", "21"].map((d) => `2027-01-${d}T12:00:00.000Z`));
    assert.equal(starts(rule("FREQ=DAILY;COUNT=3")).length, 3);
    assert.deepEqual(starts(rule("FREQ=DAILY;UNTIL=20270107T120000Z")).length, 3);
  });

  it("很久以前开始的规则，COUNT 从第一次数起", () => {
    const ics = vcal("DTSTART:20261231T000000Z\r\nDTEND:20261231T010000Z\r\nRRULE:FREQ=DAILY;COUNT=5");
    assert.deepEqual(starts(ics), ["01", "02", "03", "04"].map((d) => `2027-01-${d}T00:00:00.000Z`));
  });

  it("每月第几个星期几、月末、每年、BYSETPOS", () => {
    const year = { start: at("2027-01-01T00:00:00Z"), end: at("2027-12-31T00:00:00Z") };
    const m = (r: string) => starts(vcal(`DTSTART:20270101T000000Z\r\nDTEND:20270101T010000Z\r\nRRULE:${r}`), year).map((s) => s.slice(5, 10));
    assert.deepEqual(m("FREQ=MONTHLY;BYDAY=-1FR;COUNT=3"), ["01-29", "02-26", "03-26"]);
    assert.deepEqual(m("FREQ=MONTHLY;BYMONTHDAY=-1;COUNT=3"), ["01-31", "02-28", "03-31"]);
    assert.deepEqual(m("FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1;COUNT=2"), ["01-29", "02-26"]);
    assert.deepEqual(m("FREQ=YEARLY;BYMONTH=3,9;BYMONTHDAY=15"), ["03-15", "09-15"]);
    assert.deepEqual(starts(vcal("DTSTART:20270131T000000Z\r\nRRULE:FREQ=MONTHLY;COUNT=3"), year).map((s) => s.slice(5, 10)), ["01-31", "03-31", "05-31"]);
  });

  it("排除、改期、取消其中一次；同一次的标识不变", () => {
    const ics = rule("FREQ=WEEKLY", "\r\nEXDATE;TZID=Asia/Shanghai:20270112T200000").replace("END:VCALENDAR", "BEGIN:VEVENT\r\nUID:x\r\nRECURRENCE-ID:20270119T120000Z\r\nDTSTART:20270120T120000Z\r\nDTEND:20270120T130000Z\r\nSUMMARY:改期\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:x\r\nRECURRENCE-ID;TZID=Asia/Shanghai:20270126T200000\r\nDTSTART:20270126T120000Z\r\nSTATUS:CANCELLED\r\nEND:VEVENT\r\nEND:VCALENDAR");
    const r = expandResource(parseIcs(ics), window);
    assert.deepEqual(r.occurrences.map((o) => [o.recurrenceId, o.startAt.toISOString().slice(0, 10)]), [["20270105T120000Z", "2027-01-05"], ["20270119T120000Z", "2027-01-20"]]);
    const late = expandResource(parseIcs(ics), { start: at("2027-01-20T00:00:00Z"), end: at("2027-01-21T00:00:00Z") });
    assert.deepEqual(late.occurrences.map((o) => o.recurrenceId), ["20270119T120000Z"]);
  });

  it("跨夏令时保持当地时间", () => {
    const ics = vcal("DTSTART;TZID=America/New_York:20270307T090000\r\nDTEND;TZID=America/New_York:20270307T100000\r\nRRULE:FREQ=WEEKLY;COUNT=3");
    assert.deepEqual(starts(ics, { start: at("2027-03-01T00:00:00Z"), end: at("2027-04-01T00:00:00Z") }).map((s) => s.slice(11, 13)), ["14", "13", "13"]);
  });

  it("全天重复保持天数；认不出的规则只给首次并标记 partial", () => {
    const e = expandResource(parseIcs(vcal("DTSTART;VALUE=DATE:20270105\r\nDTEND;VALUE=DATE:20270107\r\nRRULE:FREQ=WEEKLY;COUNT=2")), window).occurrences;
    assert.deepEqual(e.map((o) => [o.startAt, o.endAt]), [["05", "06"], ["12", "13"]].map(([a, b]) => [at(`2027-01-${a}T00:00:00+08:00`), at(`2027-01-${b}T23:59:59.999+08:00`)]));
    const odd = expandResource(parseIcs(rule("FREQ=HOURLY")), window);
    assert.deepEqual([odd.occurrences.length, odd.partial], [1, true]);
  });

  // 跑不完时由测试框架的超时判失败
  it("恶意的长规则能跑完，最多 400 次", { timeout: 60_000 }, () => {
    const many = expandResource(parseIcs(vcal("DTSTART:19000101T000000Z\r\nRRULE:FREQ=DAILY")), { start: at("2020-01-01T00:00:00Z"), end: at("2030-01-01T00:00:00Z") });
    assert.deepEqual([many.occurrences.length, many.partial], [400, true]);
    expandResource(parseIcs(vcal("DTSTART:19000101T000000Z\r\nRRULE:FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=30")), window);
  });
});
