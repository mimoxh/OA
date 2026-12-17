import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  describeSchedule,
  formatZoned,
  isNoPushReply,
  nextRunAfter,
  parseZonedDateTime,
  toZonedInputValue,
  type ScheduleSpec,
} from "@/lib/ai/agent-proactive-shared";
import { composePushText } from "@/lib/bots/push-shared";

const TZ = "Asia/Shanghai";
const spec = (s: Partial<ScheduleSpec>): ScheduleSpec => ({ scheduleKind: "DAILY", runAt: null, timeOfDay: null, weekdays: [], intervalMinutes: null, timezone: TZ, ...s });
const iso = (d: Date | null) => d?.toISOString() ?? null;

describe("主动推送：定时计算（Asia/Shanghai）", () => {
  it("DAILY：按北京时间墙上时间计算，严格晚于 after；跨日、跨月正确", () => {
    const daily = spec({ scheduleKind: "DAILY", timeOfDay: "09:00" });
    assert.equal(iso(nextRunAfter(daily, new Date("2026-05-01T00:30:00Z"))), "2026-05-01T01:00:00.000Z", "08:30 → 当天 09:00");
    assert.equal(iso(nextRunAfter(daily, new Date("2026-05-01T01:00:00Z"))), "2026-05-02T01:00:00.000Z", "正好 09:00 → 第二天");
    assert.equal(iso(nextRunAfter(daily, new Date("2026-05-31T16:30:00Z"))), "2026-06-01T01:00:00.000Z", "UTC 仍是 5/31、北京已是 6/1 00:30 → 6/1 09:00");
    const late = spec({ scheduleKind: "DAILY", timeOfDay: "23:30" });
    assert.equal(iso(nextRunAfter(late, new Date("2026-12-31T15:00:00Z"))), "2026-12-31T15:30:00.000Z", "跨年前夜");
  });

  it("WEEKLY：只在选中的星期触发（1=周一 … 7=周日），未选任何一天时为 null", () => {
    // 2026-05-01 是周五
    const mon = spec({ scheduleKind: "WEEKLY", timeOfDay: "09:00", weekdays: [1] });
    assert.equal(iso(nextRunAfter(mon, new Date("2026-05-01T02:00:00Z"))), "2026-05-04T01:00:00.000Z");
    const workdays = spec({ scheduleKind: "WEEKLY", timeOfDay: "18:00", weekdays: [1, 2, 3, 4, 5] });
    assert.equal(iso(nextRunAfter(workdays, new Date("2026-05-01T09:00:00Z"))), "2026-05-01T10:00:00.000Z", "周五 17:00 → 当天 18:00");
    assert.equal(iso(nextRunAfter(workdays, new Date("2026-05-01T10:00:00Z"))), "2026-05-04T10:00:00.000Z", "周五 18:00 之后跳过周末");
    const sun = spec({ scheduleKind: "WEEKLY", timeOfDay: "08:00", weekdays: [7] });
    assert.equal(iso(nextRunAfter(sun, new Date("2026-05-01T00:00:00Z"))), "2026-05-03T00:00:00.000Z");
    assert.equal(nextRunAfter(spec({ scheduleKind: "WEEKLY", timeOfDay: "08:00", weekdays: [] }), new Date()), null);
  });

  it("INTERVAL：以上一次计划时间为锚点对齐，停机恢复后直接跳到下一个未来时间点，不补发", () => {
    const every30 = spec({ scheduleKind: "INTERVAL", intervalMinutes: 30 });
    const anchor = new Date("2026-05-01T10:00:00Z");
    assert.equal(iso(nextRunAfter(every30, new Date("2026-05-01T10:00:05Z"), anchor)), "2026-05-01T10:30:00.000Z");
    assert.equal(iso(nextRunAfter(every30, new Date("2026-05-01T13:47:00Z"), anchor)), "2026-05-01T14:00:00.000Z", "停机 3 小时后只排下一次");
    assert.equal(iso(nextRunAfter(every30, new Date("2026-05-01T14:00:00Z"), anchor)), "2026-05-01T14:30:00.000Z", "正好落在步长上时取下一个");
    assert.equal(iso(nextRunAfter(every30, new Date("2026-05-01T10:00:00Z"))), "2026-05-01T10:30:00.000Z", "无锚点时从 after 起算");
  });

  it("ONCE：未到时间返回 runAt，已过返回 null", () => {
    const at = new Date("2026-05-01T01:00:00Z");
    const once = spec({ scheduleKind: "ONCE", runAt: at });
    assert.equal(iso(nextRunAfter(once, new Date("2026-05-01T00:00:00Z"))), at.toISOString());
    assert.equal(nextRunAfter(once, at), null);
    assert.equal(nextRunAfter(once, new Date("2026-05-02T00:00:00Z")), null);
  });

  it("其他时区按当时偏移换算（含夏令时切换日）", () => {
    const ny = spec({ scheduleKind: "DAILY", timeOfDay: "09:00", timezone: "America/New_York" });
    assert.equal(iso(nextRunAfter(ny, new Date("2026-03-07T15:00:00Z"))), "2026-03-08T13:00:00.000Z", "3/8 起为 EDT（UTC-4）");
    assert.equal(iso(nextRunAfter(ny, new Date("2026-03-06T15:00:00Z"))), "2026-03-07T14:00:00.000Z", "3/7 仍为 EST（UTC-5）");
  });

  it("北京时间输入解析与展示：YYYY-MM-DD HH:mm / datetime-local / 带时区 ISO；非法日期返回 null", () => {
    assert.equal(iso(parseZonedDateTime("2026-05-01 09:00")), "2026-05-01T01:00:00.000Z");
    assert.equal(iso(parseZonedDateTime("2026-05-01T09:00")), "2026-05-01T01:00:00.000Z");
    assert.equal(iso(parseZonedDateTime("2026-05-01T09:00:00+08:00")), "2026-05-01T01:00:00.000Z");
    assert.equal(parseZonedDateTime("2026-02-30 09:00"), null);
    assert.equal(parseZonedDateTime("2026-05-01 25:00"), null);
    assert.equal(parseZonedDateTime("明天九点"), null);
    assert.equal(formatZoned(new Date("2026-05-01T01:00:00Z")), "2026-05-01 09:00");
    assert.equal(toZonedInputValue("2026-05-01T01:00:00Z"), "2026-05-01T09:00");
    assert.equal(formatZoned(null), "—");
  });

  it("定时描述、NO_PUSH 识别与正文拼接", () => {
    assert.equal(describeSchedule(spec({ scheduleKind: "DAILY", timeOfDay: "09:00" })), "每天 09:00");
    assert.equal(describeSchedule(spec({ scheduleKind: "WEEKLY", timeOfDay: "18:00", weekdays: [1, 2, 3, 4, 5] })), "工作日 18:00");
    assert.equal(describeSchedule(spec({ scheduleKind: "WEEKLY", timeOfDay: "10:00", weekdays: [1, 3] })), "每周一、三 10:00");
    assert.equal(describeSchedule(spec({ scheduleKind: "INTERVAL", intervalMinutes: 120 })), "每 2 小时");
    assert.equal(describeSchedule(spec({ scheduleKind: "INTERVAL", intervalMinutes: 45 })), "每 45 分钟");
    assert.equal(describeSchedule(spec({ scheduleKind: "ONCE", runAt: new Date("2026-05-01T01:00:00Z") as never })), "一次 · 2026-05-01 09:00");
    for (const s of ["NO_PUSH", " no_push ", "`NO_PUSH`", "**NO_PUSH**。"]) assert.ok(isNoPushReply(s), s);
    for (const s of ["", "今天没有 NO_PUSH 的事", "NO_PUSH 以外还有内容"]) assert.ok(!isNoPushReply(s), s);
    assert.equal(composePushText("正文\r\n第二行", "  日报 "), "### 日报\n\n正文\n第二行");
    assert.equal(composePushText("正文", null), "正文");
  });
});
