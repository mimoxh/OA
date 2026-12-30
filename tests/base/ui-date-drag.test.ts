// 甘特图与日历拖动改日期的纯函数：整体平移保持跨度、边缘不越过另一端、按日计算不受时区与夏令时影响
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { describe, it } from "node:test";
import { calendarDrag, canDragDate, ganttDrag, ganttDragModes, pointerDays } from "@/components/base/lib/date-drag";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";
import { getTableTemplate } from "@/lib/base/templates";

const FIELDS = getTableTemplate("pms.task")!.fields;
const field = (id: string) => FIELDS.find((f) => f.id === id)!;
const START = field("sys_startDate");
const DUE = field("sys_dueDate");
const task = (start?: string, due?: string) => ({ id: "t", title: "t", properties: { ...(start ? { sys_startDate: start } : {}), ...(due ? { sys_dueDate: due } : {}) } }) as unknown as RowDTO;
const dates = (start: string, due: string) => ({ sys_startDate: start, sys_dueDate: due });

describe("甘特图", () => {
  it("平移：起止一起移动，跨月保持时长", () => {
    assert.deepEqual(ganttDrag(task("2026-01-30", "2026-02-02"), START, DUE, "move", 3), dates("2026-02-02", "2026-02-05"));
    assert.deepEqual(ganttDrag(task("2026-01-05", "2026-01-05"), START, DUE, "move", -7), dates("2025-12-29", "2025-12-29"));
    assert.deepEqual(ganttDrag(task("2026-01-05"), START, DUE, "move", 1), { sys_startDate: "2026-01-06" });
    assert.equal(ganttDrag(task("2026-01-05", "2026-01-06"), START, DUE, "move", 0), null);
  });
  it("边缘：只改一端，最多拉到同一天", () => {
    const t = task("2026-01-05", "2026-01-08");
    assert.deepEqual(ganttDrag(t, START, DUE, "start", -2), { sys_startDate: "2026-01-03" });
    assert.deepEqual(ganttDrag(t, START, DUE, "start", 9), { sys_startDate: "2026-01-08" });
    assert.deepEqual(ganttDrag(t, START, DUE, "end", 2), { sys_dueDate: "2026-01-10" });
    assert.deepEqual(ganttDrag(t, START, DUE, "end", -9), { sys_dueDate: "2026-01-05" });
    assert.equal(ganttDrag(task("2026-01-05", "2026-01-05"), START, DUE, "end", -1), null, "单日任务不能再缩");
    assert.deepEqual(ganttDrag(task("2026-01-05"), START, DUE, "end", 2), { sys_dueDate: "2026-01-07" }, "没有截止日期时拉出一个");
  });
  it("只读日期列不能拖；没设结束列时系统日期列不能拉右边", () => {
    assert.equal(canDragDate(field("sys_completedAt")), false);
    assert.equal(canDragDate(field("sys_createdAt")), false);
    assert.deepEqual(ganttDragModes(task("2026-01-05"), START, null), { move: true, start: true, end: false });
    assert.deepEqual(ganttDragModes(task("2026-01-05"), field("sys_createdAt"), DUE), { move: false, start: false, end: false });
    assert.deepEqual(ganttDragModes(task("2026-01-09", "2026-01-05"), START, DUE), { move: false, start: false, end: false }, "起止颠倒的脏数据到详情里改");
  });
  it("自定义日期列的区间单元格", () => {
    const span = { id: "span", name: "区间", type: "date" } as FieldDefinition;
    const r = { id: "t", properties: { span: "2026-01-05/2026-01-07" } } as unknown as RowDTO;
    assert.deepEqual(ganttDrag(r, span, null, "move", 1), { span: "2026-01-06/2026-01-08" });
    assert.deepEqual(ganttDrag(r, span, null, "end", -5), { span: "2026-01-05" });
    assert.deepEqual(ganttDrag(r, span, null, "start", 1), { span: "2026-01-06/2026-01-07" });
  });
  it("像素按日网格吸附", () => {
    assert.deepEqual([pointerDays(13, 28), pointerDays(15, 28), pointerDays(-43, 28), pointerDays(-10, 28)], [0, 1, -2, 0]);
  });
});

describe("日历", () => {
  it("按截止日期展示：开始日期同步平移；只有截止日期时只改截止日期", () => {
    assert.deepEqual(calendarDrag(task("2026-01-30", "2026-01-31"), FIELDS, DUE, "2026-01-31", "2026-02-02"), dates("2026-02-01", "2026-02-02"));
    assert.deepEqual(calendarDrag(task(undefined, "2026-01-31"), FIELDS, DUE, "2026-01-31", "2026-02-01"), { sys_dueDate: "2026-02-01" });
  });
  it("按开始日期展示：截止日期同步平移；放回原日期或只读日期列返回 null", () => {
    assert.deepEqual(calendarDrag(task("2026-01-05", "2026-01-08"), FIELDS, START, "2026-01-05", "2026-01-04"), dates("2026-01-04", "2026-01-07"));
    assert.equal(calendarDrag(task("2026-01-05"), FIELDS, START, "2026-01-05", "2026-01-05"), null);
    assert.equal(calendarDrag(task("2026-01-05"), FIELDS, field("sys_createdAt"), "2026-01-05", "2026-01-06"), null);
  });
});

// 用户的浏览器可能在任何时区：各开一个子进程，进程里的时区由环境变量决定
const IN_ZONE = `
import { calendarDrag, ganttDrag } from "@/components/base/lib/date-drag";
import { getTableTemplate } from "@/lib/base/templates";
import { parseDayInput, toDateInput } from "@/lib/format";
const fields = getTableTemplate("pms.task").fields;
const [start, due] = ["sys_startDate", "sys_dueDate"].map((id) => fields.find((f) => f.id === id));
const task = (s, d) => ({ id: "t", title: "t", properties: { sys_startDate: s, sys_dueDate: d } });
console.log(JSON.stringify([
  new Date(2026, 6, 1).getTimezoneOffset(),
  ganttDrag(task("2026-03-07", "2026-03-09"), start, due, "move", 1),
  ganttDrag(task("2026-10-24", "2026-11-01"), start, due, "move", 1),
  calendarDrag(task("2026-03-28", "2026-03-29"), fields, due, "2026-03-29", "2026-03-30"),
  ["2026-03-08", "2026-12-29"].map((d) => toDateInput(parseDayInput(d))),
  parseDayInput("2026-12-29").toISOString(),
]));`;

it("上海与夏令时切换日（纽约、伦敦）结果一致，写库再读回仍是同一天", () => {
  for (const [tz, offset, stored] of [
    ["Asia/Shanghai", -480, "2026-12-29T00:00:00.000Z"],
    ["America/New_York", 240, "2026-12-29T05:00:00.000Z"],
    ["Europe/London", -60, "2026-12-29T00:00:00.000Z"],
  ] as const) {
    const out = execFileSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", IN_ZONE], { env: { ...process.env, TZ: tz }, encoding: "utf8" });
    assert.deepEqual(JSON.parse(out), [offset, dates("2026-03-08", "2026-03-10"), dates("2026-10-25", "2026-11-02"), dates("2026-03-29", "2026-03-30"), ["2026-03-08", "2026-12-29"], stored], tz);
  }
});
