"use client";

import { useEffect, useMemo, useState, type DragEvent } from "react";
import { ChevronLeft, ChevronRight, Copy, ExternalLink, Link2, PanelRightOpen, Plus, Trash2 } from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";
import { addDays, dateCellRange, localDay } from "@/lib/docs/database/date-cells";
import type { PropertyValue } from "@/lib/docs/database/types";
import type { FieldDefinition, RowDTO, ViewDefinition } from "@/lib/base/core/types";
import { calendarDrag, canDragDate, type DatePatch } from "../lib/date-drag";
import { effectiveFieldType, fieldCellValue, isCalendarField } from "../lib/engine-bridge";
import { useDragClickGuard } from "../lib/use-drag-click-guard";
import { useDragEndFallback } from "../lib/use-drag-end-fallback";
import { buildCalendarDayMenuItems, buildDatabaseRowMenuItems } from "@/components/docs/database/db-menu-helpers";

const WEEKDAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];

const EVENT_MENU_ICONS = {
  openDrawer: <PanelRightOpen />,
  openTab: <ExternalLink />,
  copyLink: <Link2 />,
  duplicate: <Copy />,
  createBelow: <Plus />,
  delete: <Trash2 />,
};

interface CalendarItem {
  row: RowDTO;
  start: string;
  end: string;
}

export function CalendarView({
  properties,
  view,
  rows,
  canWrite,
  rowHref,
  onRangeChange,
  onOpenRow,
  onCreateRowWithProps,
  onDuplicateRows,
  onDeleteRows,
  onChangeDates,
}: {
  properties: FieldDefinition[];
  view: ViewDefinition;
  rows: RowDTO[];
  canWrite: boolean;
  rowHref?: (row: RowDTO) => string | null;
  /** 服务端分页模式下，日历把当前 6 周网格的可见范围报给上层查询 */
  onRangeChange?: (startDay: string, endDay: string) => void;
  onOpenRow: (rowId: string) => void;
  /** 不给就没有新建入口 */
  onCreateRowWithProps?: (initialProps: Record<string, PropertyValue | null>) => void;
  onDuplicateRows?: (rowIds: string[]) => void;
  onDeleteRows: (rowIds: string[]) => void;
  /** 拖到另一天：不给就不能拖 */
  onChangeDates?: (rowId: string, properties: DatePatch) => void;
}) {
  const today = useMemo(() => localDay(new Date()), []);
  const [cursor, setCursor] = useState(() => ({
    year: Number(today.slice(0, 4)),
    month: Number(today.slice(5, 7)) - 1,
  }));

  const [drag, setDrag] = useState<{ row: RowDTO; fromDay: string } | null>(null);
  const [overDay, setOverDay] = useState<string | null>(null);
  const endDrag = () => {
    setDrag(null);
    setOverDay(null);
  };
  useDragEndFallback(drag !== null, endDrag);
  const clickGuard = useDragClickGuard();

  const dateDef =
    properties.find((p) => p.id === view.datePropertyId && isCalendarField(p)) ??
    properties.find((p) => isCalendarField(p));

  const weeks = useMemo(() => {
    const first = new Date(Date.UTC(cursor.year, cursor.month, 1));
    const firstDayStr = `${cursor.year}-${String(cursor.month + 1).padStart(2, "0")}-01`;
    const dow = (first.getUTCDay() + 6) % 7; // Monday = 0
    const gridStart = addDays(firstDayStr, -dow);
    const out: string[][] = [];
    for (let w = 0; w < 6; w++) {
      const week: string[] = [];
      for (let d = 0; d < 7; d++) {
        week.push(addDays(gridStart, w * 7 + d));
      }
      // Drop 6th week if completely in next month
      if (w === 5 && Number(week[0].slice(5, 7)) - 1 !== cursor.month) break;
      out.push(week);
    }
    return out;
  }, [cursor.year, cursor.month]);

  useEffect(() => {
    if (!onRangeChange || weeks.length === 0) return;
    onRangeChange(weeks[0][0], weeks[weeks.length - 1][6]);
  }, [onRangeChange, weeks]);

  const items: CalendarItem[] = useMemo(() => {
    if (!dateDef) return [];
    const eff = effectiveFieldType(dateDef);
    const out: CalendarItem[] = [];
    for (const row of rows) {
      const val = fieldCellValue(row, dateDef);
      if (val === undefined) continue;
      if (eff === "created_time" || eff === "updated_time") {
        const d = new Date(String(val));
        if (!Number.isNaN(d.getTime())) {
          const day = localDay(d);
          out.push({ row, start: day, end: day });
        }
      } else {
        const range = dateCellRange(val);
        if (range) out.push({ row, start: range.start, end: range.end });
      }
    }
    return out.sort((a, b) => a.start.localeCompare(b.start) || b.end.localeCompare(a.end));
  }, [rows, dateDef]);

  if (!dateDef) {
    return (
      <div className="rounded-lg border border-dashed border-line-strong bg-sidebar/40 p-8 text-center text-xs text-ink-3">
        日历视图需要至少一个「日期 / 创建时间 / 更新时间」字段，请先添加日期字段。
      </div>
    );
  }

  const canCreateOnDay = canWrite && !!onCreateRowWithProps && dateDef.type === "date";
  const canDrag = (row: RowDTO) => canWrite && !!onChangeDates && (row.perms?.canEdit ?? true) && canDragDate(dateDef);
  /** 指针所在的日期：排期条盖在日期格上面，按整周的宽度换算才准 */
  const dayAt = (e: DragEvent<HTMLElement>, week: string[]) => {
    const rect = (e.currentTarget.closest("[data-calendar-week]") ?? e.currentTarget).getBoundingClientRect();
    return week[Math.min(6, Math.max(0, Math.floor(((e.clientX - rect.left) / rect.width) * 7)))];
  };
  const shiftMonth = (delta: number) => {
    const dt = new Date(Date.UTC(cursor.year, cursor.month + delta, 1));
    setCursor({ year: dt.getUTCFullYear(), month: dt.getUTCMonth() });
  };

  const getEventMenuItems = (row: RowDTO, day: string) => {
    const href = rowHref?.(row) ?? null;
    const items = buildDatabaseRowMenuItems(
      {
        row,
        canWrite,
        createBelowLabel: "在此日新建记录",
      },
      {
        onOpenDrawer: () => onOpenRow(row.id),
        onOpenNewTab: () => href && window.open(href, "_blank", "noopener,noreferrer"),
        onCopyLink: () => {
          if (href) void copyWithToast(`${location.origin}${href}`, "记录链接已复制");
        },
        onDuplicateRows,
        onCreateBelow: canCreateOnDay ? () => onCreateRowWithProps({ [dateDef.id]: day }) : undefined,
        onDeleteRows,
      },
      EVENT_MENU_ICONS,
    );
    return rowHref ? items : items.filter((i) => !("key" in i && (i.key === "open-page" || i.key === "copy-link")));
  };

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-canvas">
      <div className="flex items-center justify-between border-b border-line bg-sidebar/60 px-3 py-2">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold text-ink">
            {cursor.year} 年 {cursor.month + 1} 月
          </span>
          <span className="text-xs text-ink-3">按「{dateDef.name}」展示</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => shiftMonth(-1)}
            className="flex size-7 items-center justify-center rounded border border-line bg-canvas text-ink-2 hover:bg-hover"
            aria-label="上个月"
          >
            <ChevronLeft className="size-4" />
          </button>
          <button
            type="button"
            onClick={() => setCursor({ year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)) - 1 })}
            className="h-7 rounded border border-line bg-canvas px-2.5 text-xs text-ink-2 hover:bg-hover"
          >
            今天
          </button>
          <button
            type="button"
            onClick={() => shiftMonth(1)}
            className="flex size-7 items-center justify-center rounded border border-line bg-canvas text-ink-2 hover:bg-hover"
            aria-label="下个月"
          >
            <ChevronRight className="size-4" />
          </button>
        </div>
      </div>

      <div className="grid grid-cols-7 border-b border-line bg-sidebar/30 text-center text-[11px] font-medium text-ink-3">
        {WEEKDAYS.map((w) => (
          <div key={w} className="border-r border-line/60 py-1.5 last:border-r-0">
            {w}
          </div>
        ))}
      </div>

      <div className="divide-y divide-line">
        {weeks.map((week, wIdx) => {
          const weekStart = week[0];
          const weekEnd = week[6];
          // Pack spanning items into horizontal lanes for this week
          const weekItems = items.filter((it) => it.start <= weekEnd && it.end >= weekStart);
          const lanes: { item: CalendarItem; colStart: number; colSpan: number }[][] = [];
          for (const item of weekItems) {
            const clippedStart = item.start < weekStart ? weekStart : item.start;
            const clippedEnd = item.end > weekEnd ? weekEnd : item.end;
            const colStart = week.indexOf(clippedStart);
            const colEnd = week.indexOf(clippedEnd);
            if (colStart < 0 || colEnd < 0) continue;
            const colSpan = colEnd - colStart + 1;

            let placed = false;
            for (const lane of lanes) {
              const conflict = lane.some(
                (seg) => !(colStart + colSpan <= seg.colStart || seg.colStart + seg.colSpan <= colStart),
              );
              if (!conflict) {
                lane.push({ item, colStart, colSpan });
                placed = true;
                break;
              }
            }
            if (!placed) lanes.push([{ item, colStart, colSpan }]);
          }

          return (
            <div
              key={wIdx}
              data-calendar-week={weekStart}
              className="relative min-h-[110px]"
              onDragOver={(e) => {
                if (!drag) return;
                e.preventDefault();
                e.dataTransfer.dropEffect = "move";
                setOverDay(dayAt(e, week));
              }}
              onDrop={(e) => {
                if (!drag) return;
                e.preventDefault();
                const patch = calendarDrag(drag.row, properties, dateDef, drag.fromDay, dayAt(e, week));
                endDrag();
                if (patch) onChangeDates?.(drag.row.id, patch);
              }}
            >
              {/* Day cells background */}
              <div className="grid grid-cols-7">
                {week.map((day) => {
                  const inMonth = Number(day.slice(5, 7)) - 1 === cursor.month;
                  const isToday = day === today;
                  return (
                    <ContextMenuArea
                      key={day}
                      asChild
                      options={{ disabled: !canCreateOnDay, contentClassName: "w-44" }}
                      getItems={() =>
                        buildCalendarDayMenuItems(
                          day,
                          { canCreateOnDay },
                          { onCreateOnDay: (d) => onCreateRowWithProps?.({ [dateDef.id]: d }) },
                          { create: <Plus /> },
                        )
                      }
                    >
                      <div
                        data-calendar-day={day}
                        className={cn(
                          "group/day min-h-[110px] border-r border-line/60 p-1.5 last:border-r-0",
                          !inMonth && "bg-sidebar/30",
                          overDay === day && "bg-active",
                        )}
                      >
                        <div className="flex items-center justify-between">
                          <span
                            className={cn(
                              "flex size-6 items-center justify-center rounded-full text-xs",
                              isToday
                                ? "bg-accent font-semibold text-white"
                                : inMonth
                                  ? "text-ink"
                                  : "text-ink-3",
                            )}
                          >
                            {Number(day.slice(8, 10))}
                          </span>
                          {canCreateOnDay && (
                            <button
                              type="button"
                              onClick={() => onCreateRowWithProps({ [dateDef.id]: day })}
                              className="flex size-5 items-center justify-center rounded text-ink-3 opacity-0 hover:bg-hover hover:text-ink group-hover/day:opacity-100"
                              title={`在 ${day} 新建记录`}
                            >
                              <Plus className="size-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                    </ContextMenuArea>
                  );
                })}
              </div>

              {/* Spanning bars overlay */}
              {lanes.length > 0 && (
                <div className="pointer-events-none absolute inset-x-0 top-8 space-y-1 px-1">
                  {lanes.slice(0, 4).map((lane, lIdx) => (
                    <div key={lIdx} className="grid grid-cols-7 gap-1">
                      {lane.map((seg) => {
                        const isSpan = seg.item.start !== seg.item.end;
                        return (
                          <ContextMenuArea
                            key={`${seg.item.row.id}:${seg.colStart}`}
                            asChild
                            getItems={() => getEventMenuItems(seg.item.row, seg.item.start)}
                            options={{ selectionPolicy: "include-copy", contentClassName: "w-52" }}
                          >
                            <button
                              type="button"
                              data-calendar-event={seg.item.row.id}
                              style={{ gridColumn: `${seg.colStart + 1} / span ${seg.colSpan}` }}
                              draggable={canDrag(seg.item.row)}
                              onDragStart={(e) => {
                                e.dataTransfer.setData("text/plain", seg.item.row.title || seg.item.row.id);
                                e.dataTransfer.effectAllowed = "move";
                                // 从多日任务的中间抓起时按抓住的那一天算偏移
                                setDrag({ row: seg.item.row, fromDay: dayAt(e, week) });
                              }}
                              onDragEnd={() => {
                                clickGuard.dragged();
                                endDrag();
                              }}
                              onClick={() => !clickGuard.blocked() && onOpenRow(seg.item.row.id)}
                              className={cn(
                                drag?.row.id === seg.item.row.id && "opacity-45",
                                "pointer-events-auto flex h-5 items-center gap-1 truncate rounded px-1.5 text-left text-[11px] font-medium transition-colors",
                                isSpan
                                  ? "bg-accent text-white hover:opacity-90"
                                  : "border border-line bg-canvas text-ink shadow-2xs hover:border-accent",
                              )}
                              title={`${seg.item.row.title || "无标题"} (${seg.item.start}${isSpan ? ` → ${seg.item.end}` : ""})`}
                            >
                              {seg.item.row.icon && <span className="shrink-0">{seg.item.row.icon}</span>}
                              <span className="truncate">{seg.item.row.title || "无标题"}</span>
                            </button>
                          </ContextMenuArea>
                        );
                      })}
                    </div>
                  ))}
                  {lanes.length > 4 && (
                    <div className="px-1 text-[10px] text-ink-3">另有 {lanes.length - 4} 行排期…</div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
