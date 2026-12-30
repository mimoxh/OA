"use client";

import { useEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { ChevronDown, Copy, ExternalLink, Link2, PanelRightOpen, Plus, Trash2 } from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";
import { diffDays, localDay } from "@/lib/docs/database/date-cells";
import type { FieldDefinition, RowDTO, ViewDefinition } from "@/lib/base/core/types";
import { ganttDrag, ganttDragModes, pointerDays, type DatePatch, type GanttDragMode } from "../lib/date-drag";
import { fieldCellValue, isCalendarField } from "../lib/engine-bridge";
import { buildDatabaseRowMenuItems } from "@/components/docs/database/db-menu-helpers";
import { ganttBar, ganttRowRange, ganttTimeline, type GanttRange, type GanttScale } from "../lib/gantt-layout";

const ROW_MENU_ICONS = {
  openDrawer: <PanelRightOpen />,
  openTab: <ExternalLink />,
  copyLink: <Link2 />,
  duplicate: <Copy />,
  createBelow: <Plus />,
  delete: <Trash2 />,
};

const ROW_HEIGHT = 36;
/** 指针移动超过这个距离才算拖动，点一下仍是打开详情 */
const DRAG_THRESHOLD = 4;
const EDGE_WIDTH = 6;

function stripRowLinkItems(items: ReturnType<typeof buildDatabaseRowMenuItems>) {
  return items.filter((i) => !("key" in i && (i.key === "open-page" || i.key === "copy-link")));
}

export function GanttView({
  properties,
  view,
  rows,
  canWrite,
  rowHref,
  total,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onOpenRow,
  onDuplicateRows,
  onDeleteRows,
  onCreateRowAfter,
  onChangeDates,
}: {
  properties: FieldDefinition[];
  view: ViewDefinition;
  rows: RowDTO[];
  canWrite: boolean;
  rowHref?: (row: RowDTO) => string | null;
  total?: number;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onOpenRow: (rowId: string) => void;
  onDuplicateRows?: (rowIds: string[]) => void;
  onDeleteRows: (rowIds: string[]) => void;
  onCreateRowAfter?: (afterRowId: string) => void;
  /** 拖动任务条改日期：不给就不能拖 */
  onChangeDates?: (rowId: string, properties: DatePatch) => void;
}) {
  const today = useMemo(() => localDay(new Date()), []);
  const [scale, setScale] = useState<GanttScale>("day");
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);
  const scroller = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ rowId: string; mode: GanttDragMode; days: number } | null>(null);
  // 按下时的指针位置；moved 留到下一次按下，挡住松手后浏览器补发的 click
  const press = useRef<{ rowId: string; mode: GanttDragMode; x: number } | null>(null);
  const moved = useRef(false);
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      press.current = null;
      setDrag(null);
    };
    window.addEventListener("keydown", cancel);
    return () => window.removeEventListener("keydown", cancel);
  }, [dragging]);

  const startField =
    properties.find((p) => p.id === view.datePropertyId && isCalendarField(p)) ??
    properties.find((p) => isCalendarField(p));
  const endField = properties.find((p) => p.id === view.endDatePropertyId && isCalendarField(p)) ?? null;
  // 状态条颜色：第一个 select 字段
  const statusField = properties.find((p) => p.type === "select");

  const { ranged, unscheduled } = useMemo(() => {
    const rangedList: { row: RowDTO; range: GanttRange }[] = [];
    const unscheduledList: RowDTO[] = [];
    if (startField) {
      for (const row of rows) {
        const range = ganttRowRange(row, startField, endField);
        if (range) rangedList.push({ row, range });
        else unscheduledList.push(row);
      }
    }
    rangedList.sort((a, b) => a.range.start.localeCompare(b.range.start));
    return { ranged: rangedList, unscheduled: unscheduledList };
  }, [rows, startField, endField]);

  const timeline = useMemo(
    () => ganttTimeline(ranged.map((r) => r.range), today, scale),
    [ranged, today, scale],
  );

  if (!startField) {
    return (
      <div className="rounded-lg border border-dashed border-line-strong bg-sidebar/40 p-8 text-center text-xs text-ink-3">
        甘特视图需要至少一个「日期 / 创建时间 / 更新时间」字段，请先添加日期字段。
      </div>
    );
  }

  const statusColor = (row: RowDTO): string | null => {
    if (!statusField) return null;
    const raw = fieldCellValue(row, statusField);
    const opt = statusField.options?.find((o) => o.id === raw || o.name === raw);
    return opt?.color ?? null;
  };

  const getRowMenuItems = (row: RowDTO) => {
    const href = rowHref?.(row) ?? null;
    const items = buildDatabaseRowMenuItems(
      { row, canWrite },
      {
        onOpenDrawer: () => onOpenRow(row.id),
        onOpenNewTab: () => href && window.open(href, "_blank", "noopener,noreferrer"),
        onCopyLink: () => {
          if (href) void copyWithToast(`${location.origin}${href}`, "记录链接已复制");
        },
        onDuplicateRows,
        onCreateBelow:
          canWrite && onCreateRowAfter ? () => onCreateRowAfter(row.id) : undefined,
        onDeleteRows,
      },
      ROW_MENU_ICONS,
    );
    return rowHref ? items : stripRowLinkItems(items);
  };

  const dragModes = (row: RowDTO) =>
    canWrite && onChangeDates && (row.perms?.canEdit ?? true) ? ganttDragModes(row, startField, endField) : { move: false, start: false, end: false };
  // 图表可能边拖边横向滚动：按内容坐标算位移
  const contentX = (e: PointerEvent) => e.clientX + (scroller.current?.scrollLeft ?? 0);
  const startDrag = (e: PointerEvent<HTMLElement>, row: RowDTO) => {
    moved.current = false;
    // 触屏上横划是滚动图表
    if (e.button !== 0 || e.pointerType === "touch") return;
    const edge = (e.target as HTMLElement).closest<HTMLElement>("[data-gantt-edge]")?.dataset.ganttEdge;
    const mode: GanttDragMode = edge === "start" || edge === "end" ? edge : "move";
    if (!dragModes(row)[mode]) return;
    press.current = { rowId: row.id, mode, x: contentX(e) };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const moveDrag = (e: PointerEvent) => {
    const from = press.current;
    if (!from) return;
    const dx = contentX(e) - from.x;
    if (!moved.current && Math.abs(dx) < DRAG_THRESHOLD) return;
    moved.current = true;
    const days = pointerDays(dx, timeline.dayWidth);
    if (drag?.days !== days || drag.rowId !== from.rowId) setDrag({ rowId: from.rowId, mode: from.mode, days });
  };
  const endDrag = (e: PointerEvent, row: RowDTO) => {
    const from = press.current;
    press.current = null;
    setDrag(null);
    if (!from || !moved.current) return;
    const patch = ganttDrag(row, startField, endField, from.mode, pointerDays(contentX(e) - from.x, timeline.dayWidth));
    if (patch) onChangeDates?.(row.id, patch);
  };
  const cancelDrag = () => {
    press.current = null;
    setDrag(null);
  };
  /** 拖动中的预览区间 */
  const previewRange = (row: RowDTO, range: GanttRange): GanttRange => {
    if (drag?.rowId !== row.id) return range;
    const patch = ganttDrag(row, startField, endField, drag.mode, drag.days);
    return (patch && ganttRowRange({ ...row, properties: { ...row.properties, ...patch } }, startField, endField)) ?? range;
  };
  const dragged = drag && ranged.find((r) => r.row.id === drag.rowId);
  const draggedRange = dragged && previewRange(dragged.row, dragged.range);

  const todayLeft = diffDays(today, timeline.start) * timeline.dayWidth;

  return (
    <div className="overflow-hidden rounded-lg border border-line bg-canvas">
      {/* 头部：说明 + 日 / 周切换 */}
      <div className="flex items-center justify-between border-b border-line bg-sidebar/60 px-3 py-2">
        <span className="min-w-0 truncate text-xs text-ink-3">
          {dragged && draggedRange ? (
            <span data-gantt-preview className="text-ink-2">
              {dragged.row.title || "无标题"}{" "}
              <span className="font-mono">
                {draggedRange.start} → {draggedRange.end}
              </span>
            </span>
          ) : (
            <>
              按「{startField.name}」{endField ? ` →「${endField.name}」` : ""} 排期
            </>
          )}
        </span>
        <div className="flex items-center gap-1 rounded-md bg-sunken p-0.5">
          {(["day", "week"] as const).map((s) => (
            <button
              key={s}
              type="button"
              data-gantt-scale={s}
              onClick={() => setScale(s)}
              className={cn(
                "h-6 rounded px-2 text-[11px]",
                scale === s ? "bg-accent font-medium text-white" : "text-ink-2 hover:bg-hover",
              )}
            >
              {s === "day" ? "日" : "周"}
            </button>
          ))}
        </div>
      </div>

      {/* 横向滚动图表：外层 max-w-full，绝不让页面被撑宽 */}
      <div ref={scroller} className="max-w-full overflow-x-auto">
        <div className="flex" style={{ minWidth: "100%", width: "max-content" }}>
          {/* 左侧任务列 */}
          <div className="sticky left-0 z-10 w-[140px] shrink-0 border-r border-line bg-canvas md:w-[260px]">
            <div className="flex h-14 items-end border-b border-line bg-sidebar/50 px-2.5 pb-1.5 text-[11px] font-medium text-ink-3">
              任务（{ranged.length}）
            </div>
            {ranged.map(({ row }) => (
              <ContextMenuArea
                key={row.id}
                asChild
                getItems={() => getRowMenuItems(row)}
                options={{ selectionPolicy: "include-copy", contentClassName: "w-52" }}
              >
                <div
                  data-gantt-row={row.id}
                  style={{ height: ROW_HEIGHT }}
                  className="flex items-center gap-1.5 border-b border-line/60 px-2.5"
                >
                  <button
                    type="button"
                    onClick={() => onOpenRow(row.id)}
                    className="min-w-0 flex-1 truncate text-left text-xs text-ink hover:text-accent hover:underline"
                    title={row.title || "无标题"}
                  >
                    {row.icon && <span className="mr-1">{row.icon}</span>}
                    {row.title || "无标题"}
                  </button>
                  {statusField && (() => {
                    const raw = fieldCellValue(row, statusField);
                    const opt = statusField.options?.find((o) => o.id === raw || o.name === raw);
                    if (!opt) return null;
                    return (
                      <span
                        className="shrink-0 rounded-full px-1.5 py-px text-[10px] font-medium"
                        style={
                          opt.color
                            ? { backgroundColor: `${opt.color}22`, color: opt.color }
                            : { backgroundColor: "var(--color-sidebar)", color: "var(--color-ink-2)" }
                        }
                      >
                        {opt.name}
                      </span>
                    );
                  })()}
                </div>
              </ContextMenuArea>
            ))}
          </div>

          {/* 右侧时间轴 */}
          <div className="relative shrink-0" style={{ width: timeline.width }}>
            {/* 刻度头 */}
            <div className="relative h-14 border-b border-line bg-sidebar/50">
              {timeline.ticks.map((tick) => (
                <div key={tick.day}>
                  <div
                    className="absolute bottom-0 top-1/2 border-l border-line/70"
                    style={{ left: tick.left }}
                  />
                  <span
                    className="absolute bottom-1 text-[10px] text-ink-3"
                    style={{ left: tick.left + 4 }}
                  >
                    {tick.label}
                  </span>
                  {tick.monthStart && (
                    <span
                      className="absolute left-0 top-1 pl-1 text-[10px] font-medium text-ink-2"
                      style={{ left: tick.left + 4 }}
                    >
                      {tick.day.slice(0, 4)}年{Number(tick.day.slice(5, 7))}月
                    </span>
                  )}
                </div>
              ))}
            </div>
            {/* 行区域 */}
            <div className="relative">
              {/* 周分隔线 */}
              {timeline.ticks.map((tick) => (
                <div
                  key={tick.day}
                  className="absolute bottom-0 top-0 border-l border-line/40"
                  style={{ left: tick.left }}
                />
              ))}
              {/* 今天线 */}
              {today >= timeline.start && today <= timeline.end && (
                <div
                  data-gantt-today
                  className="absolute bottom-0 top-0 w-px bg-accent"
                  style={{ left: todayLeft }}
                />
              )}
              {ranged.map(({ row, range: saved }) => {
                const range = previewRange(row, saved);
                const bar = ganttBar(range, timeline);
                const modes = dragModes(row);
                const color = statusColor(row);
                return (
                  <div
                    key={row.id}
                    style={{ height: ROW_HEIGHT }}
                    className="relative border-b border-line/60"
                  >
                    {bar && (
                      <ContextMenuArea
                        asChild
                        getItems={() => getRowMenuItems(row)}
                        options={{ selectionPolicy: "include-copy", contentClassName: "w-52" }}
                      >
                        <button
                          type="button"
                          data-gantt-bar={row.id}
                          onPointerDown={(e) => startDrag(e, row)}
                          onPointerMove={moveDrag}
                          onPointerUp={(e) => endDrag(e, row)}
                          onPointerCancel={cancelDrag}
                          onClick={(e) => {
                            // detail 为 0 是键盘触发，不受上一次拖动影响
                            if (moved.current && e.detail !== 0) return;
                            onOpenRow(row.id);
                          }}
                          style={{
                            left: bar.left,
                            width: bar.width,
                            backgroundColor: color ?? "var(--color-accent)",
                          }}
                          className={cn(
                            "absolute top-1/2 flex h-5 -translate-y-1/2 select-none items-center truncate rounded px-1.5 text-[10px] font-medium text-white hover:opacity-85",
                            modes.move && (drag?.rowId === row.id ? "cursor-grabbing" : "cursor-grab"),
                          )}
                          title={`${row.title || "无标题"} (${range.start}${range.end !== range.start ? ` → ${range.end}` : ""})`}
                        >
                          {(["start", "end"] as const).map(
                            (edge) =>
                              modes[edge] && (
                                <span
                                  key={edge}
                                  aria-hidden
                                  data-gantt-edge={edge}
                                  // 周刻度下一天只有 10px：两边各让出四分之一，中间还抓得住
                                  style={{ width: Math.min(EDGE_WIDTH, bar.width / 4) }}
                                  className={cn("absolute inset-y-0 cursor-ew-resize hover:bg-ink/25 max-md:hidden", edge === "start" ? "left-0" : "right-0")}
                                />
                              ),
                          )}
                          {row.title || "无标题"}
                        </button>
                      </ContextMenuArea>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      </div>

      {hasMore && (
        <div className="border-t border-line/70 px-3 py-1.5 text-center">
          <button
            type="button"
            disabled={loadingMore}
            onClick={onLoadMore}
            className="text-xs text-accent hover:underline disabled:opacity-50"
          >
            加载更多（已加载 {rows.length} / 共 {total ?? rows.length}）
          </button>
        </div>
      )}

      {/* 未排期 */}
      {unscheduled.length > 0 && (
        <div className="border-t border-line">
          <button
            type="button"
            onClick={() => setUnscheduledOpen((v) => !v)}
            className="flex w-full items-center gap-1.5 px-3 py-2 text-xs text-ink-2 hover:bg-hover/50"
          >
            <ChevronDown className={cn("size-3.5 transition-transform", !unscheduledOpen && "-rotate-90")} />
            未排期（{unscheduled.length}）
          </button>
          {unscheduledOpen && (
            <div className="divide-y divide-line/60 border-t border-line/60">
              {unscheduled.map((row) => (
                <ContextMenuArea
                  key={row.id}
                  asChild
                  getItems={() => getRowMenuItems(row)}
                  options={{ selectionPolicy: "include-copy", contentClassName: "w-52" }}
                >
                  <div data-gantt-row={row.id} className="flex items-center px-3 py-1.5">
                    <button
                      type="button"
                      onClick={() => onOpenRow(row.id)}
                      className="min-w-0 flex-1 truncate text-left text-xs text-ink hover:text-accent hover:underline"
                    >
                      {row.icon && <span className="mr-1">{row.icon}</span>}
                      {row.title || "无标题"}
                    </button>
                  </div>
                </ContextMenuArea>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
