// 甘特时间轴：行区间提取（单日期 / 区间 / 结束字段 / 颠倒交换）、周对齐时间轴、两种刻度的条形几何
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ganttBar, ganttRowRange, ganttTimeline, GANTT_DAY_WIDTH } from "@/components/base/lib/gantt-layout";
import { diffDays } from "@/lib/docs/database/date-cells";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";

const field = (id: string, type: FieldDefinition["type"] = "date"): FieldDefinition => ({ id, name: id, type });
const row = (properties: Record<string, unknown>): RowDTO =>
  ({
    id: "r1",
    title: "行",
    icon: null,
    cover: null,
    sortOrder: 0,
    properties: properties as RowDTO["properties"],
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    relations: {},
    computed: {},
  }) as RowDTO;

const START = field("start");
const END = field("end");

describe("ganttRowRange", () => {
  it("单个日期：起止同日", () => {
    assert.deepEqual(ganttRowRange(row({ start: "2026-03-10" }), START), { start: "2026-03-10", end: "2026-03-10" });
  });

  it("日期区间单元格：用自身区间", () => {
    const r = ganttRowRange(row({ start: "2026-03-10/2026-03-15" }), START);
    assert.equal(r?.start, "2026-03-10");
    assert.equal(r?.end, "2026-03-15");
  });

  it("结束字段向右延伸区间；比开始早则交换", () => {
    const extended = ganttRowRange(row({ start: "2026-03-10", end: "2026-03-20" }), START, END);
    assert.equal(extended?.end, "2026-03-20");
    const reversed = ganttRowRange(row({ start: "2026-03-20", end: "2026-03-10" }), START, END);
    assert.equal(reversed?.start, "2026-03-10");
    assert.equal(reversed?.end, "2026-03-20");
  });

  it("没有开始日期的行返回 null（进未排期）", () => {
    assert.equal(ganttRowRange(row({}), START, END), null);
    assert.equal(ganttRowRange(row({ end: "2026-03-20" }), START, END), null);
  });
});

describe("ganttTimeline", () => {
  const today = "2026-03-12";

  it("覆盖全部区间与今天，周对齐（周一开始）", () => {
    const tl = ganttTimeline([{ start: "2026-03-01", end: "2026-03-30" }], today, "day");
    assert.ok(tl.start <= "2026-03-01");
    assert.ok(tl.end >= "2026-03-30");
    assert.ok(tl.start <= today && tl.end >= today);
    // 周对齐：起点必须是周一
    const [y, m, d] = tl.start.split("-").map(Number);
    assert.equal(new Date(Date.UTC(y, m - 1, d)).getUTCDay(), 1);
    assert.equal(tl.days, diffDays(tl.end, tl.start) + 1);
    assert.equal(tl.width, tl.days * tl.dayWidth);
    // 刻度间距 7 天
    for (let i = 1; i < tl.ticks.length; i++) {
      assert.equal(diffDays(tl.ticks[i].day, tl.ticks[i - 1].day), 7);
    }
  });

  it("空区间：只覆盖今天附近", () => {
    const tl = ganttTimeline([], today, "week");
    assert.ok(tl.start <= today && tl.end >= today);
    assert.equal(tl.dayWidth, GANTT_DAY_WIDTH.week);
  });

  it("两种刻度的日宽", () => {
    assert.equal(ganttTimeline([], today, "day").dayWidth, 28);
    assert.equal(ganttTimeline([], today, "week").dayWidth, 10);
  });
});

describe("ganttBar", () => {
  const today = "2026-03-12";
  const tl = ganttTimeline([{ start: "2026-03-01", end: "2026-03-30" }], today, "day");

  it("几何位置：left 按天数 × 日宽，width 含首尾两天", () => {
    const bar = ganttBar({ start: tl.start, end: tl.start }, tl);
    assert.equal(bar?.left, 0);
    assert.equal(bar?.width, tl.dayWidth);
    const two = ganttBar({ start: tl.start, end: tl.ticks[0] ? tl.start : tl.start }, tl);
    assert.ok(two);
    const span = ganttBar({ start: "2026-03-10", end: "2026-03-12" }, tl);
    assert.ok(span);
    assert.equal(span.width, 3 * tl.dayWidth);
    assert.equal(span.left, diffDays("2026-03-10", tl.start) * tl.dayWidth);
  });

  it("完全在时间轴外返回 null；部分重叠被裁剪", () => {
    assert.equal(ganttBar({ start: "2020-01-01", end: "2020-01-05" }, tl), null);
    const clipped = ganttBar({ start: "2020-01-01", end: tl.start }, tl);
    assert.equal(clipped?.left, 0);
    assert.equal(clipped?.width, tl.dayWidth);
  });
});
