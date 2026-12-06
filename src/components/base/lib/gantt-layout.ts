/**
 * 甘特视图的时间轴与条形几何计算：纯函数，不依赖 React / DOM。
 */
import { addDays, dateCellRange, diffDays } from "@/lib/docs/database/date-cells";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";
import { fieldCellValue } from "./engine-bridge";

export type GanttScale = "day" | "week";

export const GANTT_DAY_WIDTH: Record<GanttScale, number> = { day: 28, week: 10 };
/** 渲染范围上限：最长约两年，超出部分裁掉 */
export const GANTT_MAX_DAYS = 366 * 2;

export interface GanttRange {
  start: string;
  end: string;
}

/** 一行的甘特区间：开始字段的日期区间，向右延伸到结束字段的区间末尾；颠倒时交换 */
export function ganttRowRange(
  row: RowDTO,
  startField: FieldDefinition,
  endField?: FieldDefinition | null,
): GanttRange | null {
  const startVal = fieldCellValue(row, startField);
  const startRange = dateCellRange(startVal);
  if (!startRange) return null;
  let end = startRange.end;
  if (endField) {
    const endRange = dateCellRange(fieldCellValue(row, endField));
    // 结束字段向右延伸；比开始还早时交给下面的颠倒交换处理
    if (endRange && endRange.end > end) end = endRange.end;
    else if (endRange && endRange.end < startRange.start) return { start: endRange.end, end: startRange.start };
  }
  if (end < startRange.start) return { start: end, end: startRange.start };
  return { start: startRange.start, end };
}

export interface GanttTick {
  /** 刻度起始日 */
  day: string;
  /** 距离时间轴起点的像素 */
  left: number;
  /** 刻度标签（周：M/d；月：yyyy年M月） */
  label: string;
  /** 是否月份起点（用于月刻度行） */
  monthStart: boolean;
}

export interface GanttTimeline {
  start: string;
  end: string;
  days: number;
  dayWidth: number;
  width: number;
  ticks: GanttTick[];
}

const weekStartOf = (day: string): string => {
  const [y, m, d] = day.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const dow = (dt.getUTCDay() + 6) % 7; // 周一 = 0
  return addDays(day, -dow);
};

/**
 * 由所有行的区间推出时间轴：覆盖全部区间与今天，周对齐，前后各留缓冲，长度封顶。
 */
export function ganttTimeline(ranges: readonly GanttRange[], today: string, scale: GanttScale): GanttTimeline {
  const dayWidth = GANTT_DAY_WIDTH[scale];
  let min = today;
  let max = today;
  for (const r of ranges) {
    if (r.start < min) min = r.start;
    if (r.end > max) max = r.end;
  }
  let start = weekStartOf(addDays(min, -3));
  let end = addDays(weekStartOf(addDays(max, 3)), 6);
  // 范围封顶：优先保住今天所在的区段
  if (diffDays(end, start) + 1 > GANTT_MAX_DAYS) {
    if (diffDays(today, start) > GANTT_MAX_DAYS) {
      start = weekStartOf(today);
    }
    end = addDays(start, GANTT_MAX_DAYS - 1);
  }
  const days = diffDays(end, start) + 1;
  const ticks: GanttTick[] = [];
  for (let d = 0; d < days; d += 7) {
    const day = addDays(start, d);
    const [y, m] = day.split("-").map(Number);
    ticks.push({
      day,
      left: d * dayWidth,
      label: `${m}/${Number(day.slice(8, 10))}`,
      monthStart: Number(day.slice(8, 10)) <= 7,
    });
    void y;
  }
  return { start, end, days, dayWidth, width: days * dayWidth, ticks };
}

/** 条形在时间轴上的位置；超出渲染范围的区间会被裁到边缘，完全在外则返回 null */
export function ganttBar(range: GanttRange, timeline: GanttTimeline): { left: number; width: number } | null {
  if (range.end < timeline.start || range.start > timeline.end) return null;
  const start = range.start < timeline.start ? timeline.start : range.start;
  const end = range.end > timeline.end ? timeline.end : range.end;
  const left = diffDays(start, timeline.start) * timeline.dayWidth;
  const width = (diffDays(end, start) + 1) * timeline.dayWidth;
  return { left, width: Math.max(timeline.dayWidth, width) };
}
