/**
 * 甘特图、日历里拖动改日期：把「拖了几天」换算成要写的字段值。
 * 全部按 YYYY-MM-DD 的日历日计算（date-cells），不经过时刻，时区和夏令时不会让日期偏移。
 */
import { addDays, diffDays, formatDateCell, parseDateCell } from "@/lib/docs/database/date-cells";
import type { PropertyValue } from "@/lib/docs/database/types";
import type { FieldDefinition, RowDTO } from "@/lib/base/core/types";
import { fieldCellValue } from "./engine-bridge";
import { ganttRowRange } from "./gantt-layout";

export type GanttDragMode = "move" | "start" | "end";
export type DatePatch = Record<string, PropertyValue>;

/** 日期列可以直接改：创建 / 更新 / 完成时间由系统写 */
export function canDragDate(field: FieldDefinition): boolean {
  return field.type === "date" && field.system?.lock !== "full";
}

const cellOf = (row: RowDTO, field: FieldDefinition) => parseDateCell(fieldCellValue(row, field));

function shifted(row: RowDTO, field: FieldDefinition, days: number): DatePatch {
  const cell = cellOf(row, field);
  return cell ? { [field.id]: formatDateCell(addDays(cell.start, days), cell.end && addDays(cell.end, days)) } : {};
}

/** 指针横移的像素 → 天数，按日网格四舍五入 */
export function pointerDays(dx: number, dayWidth: number): number {
  return Math.round(dx / dayWidth) || 0;
}

/** 任务条能怎么拖。起止颠倒的脏数据不能拖：条形显示的两端和字段对不上 */
export function ganttDragModes(row: RowDTO, startField: FieldDefinition, endField: FieldDefinition | null): Record<GanttDragMode, boolean> {
  const start = cellOf(row, startField);
  const end = endField && cellOf(row, endField);
  if (!start || !canDragDate(startField) || (end && end.start < start.start)) return { move: false, start: false, end: false };
  const endEditable = !!endField && canDragDate(endField);
  // 没设结束列时右边缘写成区间单元格；系统日期列只存一天，存不了区间
  return { move: !end || endEditable, start: true, end: endField ? endEditable : !startField.system };
}

/** 拖动任务条要写的字段；没有变化为 null。边缘最多拉到同一天，保证开始不晚于截止 */
export function ganttDrag(row: RowDTO, startField: FieldDefinition, endField: FieldDefinition | null, mode: GanttDragMode, days: number): DatePatch | null {
  const start = cellOf(row, startField);
  const range = ganttRowRange(row, startField, endField);
  if (!days || !start || !range || !ganttDragModes(row, startField, endField)[mode]) return null;
  if (mode === "move") return { ...shifted(row, startField, days), ...(endField ? shifted(row, endField, days) : {}) };
  if (mode === "start") {
    const limit = start.end ?? range.end;
    const moved = addDays(start.start, days);
    const next = moved > limit ? limit : moved;
    return next === start.start ? null : { [startField.id]: formatDateCell(next, start.end) };
  }
  const moved = addDays(range.end, days);
  const next = moved < start.start ? start.start : moved;
  if (next === range.end) return null;
  return endField ? { [endField.id]: next } : { [startField.id]: formatDateCell(start.start, next) };
}

/** 开始 / 结束成对的系统日期列（任务 startDate–dueDate，项目 startDate–endDate） */
function partnerOf(fields: readonly FieldDefinition[], field: FieldDefinition): FieldDefinition | null {
  const keys = field.system?.key === "startDate" ? ["dueDate", "endDate"] : field.system?.key === "dueDate" || field.system?.key === "endDate" ? ["startDate"] : [];
  return fields.find((f) => !f.deletedAt && f.system && keys.includes(f.system.key) && canDragDate(f)) ?? null;
}

/** 日历里从 fromDay 拖到 toDay 要写的字段：展示的日期列与成对的另一端移动同样的天数，保持跨度；不能拖或没变化为 null */
export function calendarDrag(row: RowDTO, fields: readonly FieldDefinition[], dateField: FieldDefinition, fromDay: string, toDay: string): DatePatch | null {
  const days = diffDays(toDay, fromDay);
  if (!days || !canDragDate(dateField) || !cellOf(row, dateField)) return null;
  const partner = partnerOf(fields, dateField);
  return { ...shifted(row, dateField, days), ...(partner ? shifted(row, partner, days) : {}) };
}
