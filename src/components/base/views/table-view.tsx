"use client";

import { useEffect, useMemo, useRef, useState, type DragEvent, type KeyboardEvent, type MouseEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  Eraser,
  ExternalLink,
  EyeOff,
  Filter,
  GripVertical,
  Link2,
  Lock,
  MoreHorizontal,
  PanelRightOpen,
  Pencil,
  Plus,
  Trash2,
} from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import { ActionDropdownMenu, toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { cn } from "@/lib/utils";
import {
  AGGREGATE_FUNCTION_LABEL,
  DATABASE_LIMITS,
  type AggregateFunction,
  type PersonOption,
  type PropertyValue,
  type TargetDatabaseSummary,
} from "@/lib/docs/database/types";
import type { FieldDefinition, RowDTO, RowPosition, TableRef, ViewDefinition } from "@/lib/base/core/types";
import { BaseCell, FieldTypeIcon } from "../cells/base-cell";
import { buildDatabaseRowMenuItems } from "@/components/docs/database/db-menu-helpers";
import {
  aggregateFieldColumn,
  aggregatesForField,
  fieldCellText,
  fieldColumns,
  toEngineField,
} from "../lib/engine-bridge";
import { buildFieldMenuItems } from "../lib/field-rules";
import { isInPlace, reorderBlocker, stepPosition } from "../lib/row-ops";
import { useDragEndFallback } from "../lib/use-drag-end-fallback";
import { isNearWindowEnd, shouldVirtualize, VIRTUAL_ROW_HEIGHT } from "../lib/virtual-window";
import { useVirtualRows } from "../lib/use-virtual-rows";

const COL_MENU_ICONS = {
  edit: <Pencil />,
  sortAsc: <ArrowUp />,
  sortDesc: <ArrowDown />,
  filter: <Filter />,
  copy: <Copy />,
  hide: <EyeOff />,
  delete: <Trash2 />,
};

const ROW_MENU_ICONS = {
  openDrawer: <PanelRightOpen />,
  openTab: <ExternalLink />,
  copyLink: <Link2 />,
  copyCell: <Copy />,
  clearCell: <Eraser />,
  moveUp: <ArrowUp />,
  moveDown: <ArrowDown />,
  duplicate: <Copy />,
  createBelow: <Plus />,
  delete: <Trash2 />,
};

/** 没有 rowHref 的表不提供整页打开 / 复制链接 */
function stripRowLinkItems(items: ActionMenuItem[]): ActionMenuItem[] {
  return items.filter((i) => !("key" in i && (i.key === "open-page" || i.key === "copy-link")));
}

// 吸顶表头与吸底两行的显式高度（仅窗口化模式生效）；chromeHeight 由它们推导
const TABLE_HEADER_HEIGHT = 36;
const TABLE_NEW_ROW_HEIGHT = 28;
const TABLE_SUMMARY_HEIGHT = 28;

export function TableView({
  table,
  properties,
  view,
  rows,
  members,
  relatedDatabases,
  canWrite,
  canManage,
  canTweakView = false,
  compact = false,
  selectedIds,
  rowHref,
  total,
  hasMore = false,
  loadingMore = false,
  loading = false,
  onLoadMore,
  onToggleSelect,
  onToggleSelectAll,
  onOpenRow,
  onCreateRow,
  onCreateRowAfter,
  onDuplicateRows,
  onDeleteRows,
  onUpdateTitle,
  onUpdateProperty,
  onUpdateRelation,
  onMoveRow,
  reorderHint = null,
  onAddProperty,
  onEditProperty,
  onDeleteProperty,
  onHideProperty,
  onSortProperty,
  onFilterProperty,
  onResizeColumn,
  onChangeAggregate,
  onRowChanged,
}: {
  table: TableRef;
  properties: FieldDefinition[];
  view: ViewDefinition;
  rows: RowDTO[];
  members: PersonOption[];
  relatedDatabases: Record<string, TargetDatabaseSummary>;
  canWrite: boolean;
  canManage: boolean;
  /** 成员可调整视图（排序 / 筛选 / 隐藏列）但不能改表结构 */
  canTweakView?: boolean;
  compact?: boolean;
  selectedIds: ReadonlySet<string>;
  rowHref?: (row: RowDTO) => string | null;
  /** 服务端分页时的总行数与加载更多 */
  total?: number;
  hasMore?: boolean;
  loadingMore?: boolean;
  /** 当前条件的结果还没回来：没有行时不能说「暂无匹配」 */
  loading?: boolean;
  onLoadMore?: () => void;
  onToggleSelect: (rowId: string) => void;
  onToggleSelectAll: () => void;
  onOpenRow: (rowId: string) => void;
  /** 不给就没有新建入口，下同 */
  onCreateRow?: () => void;
  onCreateRowAfter?: (afterRowId: string) => void;
  onDuplicateRows?: (rowIds: string[]) => void;
  onDeleteRows: (rowIds: string[]) => void;
  onUpdateTitle: (rowId: string, title: string) => void;
  onUpdateProperty: (rowId: string, propertyId: string, value: PropertyValue | null) => void;
  onUpdateRelation: (rowId: string, propertyId: string, add: string[], remove: string[]) => void;
  /** 手动调整顺序；不给就没有拖拽手柄。能不能排、失败提示由上层处理 */
  onMoveRow?: (rowId: string, position: RowPosition) => void;
  /** 当前不能手动排序的原因（视图有排序）：手柄显示为禁用 */
  reorderHint?: string | null;
  onAddProperty: () => void;
  onEditProperty: (prop: FieldDefinition) => void;
  onDeleteProperty: (propId: string) => void;
  onHideProperty: (propId: string) => void;
  onSortProperty: (propId: string, dir: "asc" | "desc") => void;
  onFilterProperty: (prop: FieldDefinition) => void;
  onResizeColumn: (propId: string, width: number) => void;
  onChangeAggregate: (propId: string, fn: AggregateFunction | null) => void;
  onRowChanged?: (rowId: string) => void;
}) {
  const columns = fieldColumns(properties, view);
  const membersById = useMemo(() => new Map(members.map((m) => [m.id, m])), [members]);
  // 拖拽状态放在表格上：窗口化会卸载滚出去的源行，行上的状态和 dragend 都会丢
  const [dragRowId, setDragRowId] = useState<string | null>(null);
  const [dropAt, setDropAt] = useState<RowPosition | null>(null);
  const endDrag = () => {
    setDragRowId(null);
    setDropAt(null);
  };
  useDragEndFallback(dragRowId !== null, endDrag);
  const [resizingWidth, setResizingWidth] = useState<Record<string, number>>({});
  const [sheetRow, setSheetRow] = useState<RowDTO | null>(null);
  const canReorder = canWrite && !!onMoveRow && !reorderHint;
  const allSelected = rows.length > 0 && rows.every((r) => selectedIds.has(r.id));

  // 固定行高窗口化：行数不超阈值时整表渲染，DOM 与之前完全一致
  const virtual = shouldVirtualize(rows.length);
  const { containerRef, onScroll, window: win } = useVirtualRows({
    count: rows.length,
    enabled: virtual,
    rowHeight: VIRTUAL_ROW_HEIGHT,
    chromeHeight: TABLE_HEADER_HEIGHT + TABLE_SUMMARY_HEIGHT + (canWrite && onCreateRow ? TABLE_NEW_ROW_HEIGHT : 0),
  });
  const renderedRows = virtual ? rows.slice(win.start, win.end) : rows;

  // 滚动接近已加载末尾时自动加载下一页
  useEffect(() => {
    if (virtual && hasMore && !loadingMore && onLoadMore && isNearWindowEnd(win, rows.length)) {
      onLoadMore();
    }
  }, [virtual, hasMore, loadingMore, onLoadMore, win, rows.length]);

  const getWidth = (col: FieldDefinition) =>
    resizingWidth[col.id] ?? view.widths[col.id] ?? (col.type === "title" ? 240 : DATABASE_LIMITS.columnWidthDefault);

  const startResize = (e: MouseEvent, col: FieldDefinition) => {
    e.preventDefault();
    e.stopPropagation();
    const startX = e.clientX;
    const startW = getWidth(col);
    let latestW = startW;

    const onMove = (ev: globalThis.MouseEvent) => {
      latestW = Math.max(
        DATABASE_LIMITS.columnWidthMin,
        Math.min(DATABASE_LIMITS.columnWidthMax, Math.round(startW + ev.clientX - startX)),
      );
      setResizingWidth((prev) => ({ ...prev, [col.id]: latestW }));
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      setResizingWidth((prev) => {
        const next = { ...prev };
        delete next[col.id];
        return next;
      });
      if (latestW !== startW) onResizeColumn(col.id, latestW);
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  const dragRow = dragRowId ? rows.find((r) => r.id === dragRowId) : undefined;
  /** 指针在行的上半 / 下半：排到这一行前面 / 后面 */
  const dropPosition = (e: DragEvent<HTMLElement>, anchorId: string): RowPosition => {
    const rect = e.currentTarget.getBoundingClientRect();
    return { anchorId, place: e.clientY < rect.top + rect.height / 2 ? "before" : "after" };
  };
  const handleRowDragOver = (e: DragEvent<HTMLElement>, row: RowDTO) => {
    if (!canReorder || !dragRow) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const at = dropPosition(e, row.id);
    // 原位和不能排的行不画指示线；后者仍可放下，由上层说明原因
    const next = isInPlace(rows, dragRow.id, at) || reorderBlocker(dragRow, row) ? null : at;
    if (next?.anchorId !== dropAt?.anchorId || next?.place !== dropAt?.place) setDropAt(next);
  };
  const handleRowDrop = (e: DragEvent<HTMLElement>, row: RowDTO) => {
    if (!canReorder || !dragRow) return;
    e.preventDefault();
    const at = dropPosition(e, row.id);
    endDrag();
    if (row.id !== dragRow.id && !isInPlace(rows, dragRow.id, at)) onMoveRow?.(dragRow.id, at);
  };

  // 键盘移动后行的 DOM 会换位置并丢掉焦点：换位后把焦点还给手柄，才能连续按
  const refocusHandle = useRef<string | null>(null);
  useEffect(() => {
    if (!refocusHandle.current) return;
    const handle = containerRef.current?.querySelector<HTMLElement>(`[data-db-row-handle="${CSS.escape(refocusHandle.current)}"]`);
    refocusHandle.current = null;
    handle?.focus();
  }, [rows, containerRef]);
  const moveBy = (rowId: string, direction: -1 | 1) => {
    const at = stepPosition(rows, rowId, direction);
    if (at) onMoveRow?.(rowId, at);
    return !!at;
  };
  const handleHandleKey = (e: KeyboardEvent, rowId: string) => {
    if (!e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
    e.preventDefault();
    if (canReorder && moveBy(rowId, e.key === "ArrowUp" ? -1 : 1)) refocusHandle.current = rowId;
  };

  const getColMenuItems = (col: FieldDefinition) =>
    buildFieldMenuItems(
      col,
      { canManage, canTweakView },
      {
        onEdit: () => onEditProperty(col),
        onSortAsc: () => onSortProperty(col.id, "asc"),
        onSortDesc: () => onSortProperty(col.id, "desc"),
        onFilter: () => onFilterProperty(col),
        onHide: () => onHideProperty(col.id),
        onDelete: () => onDeleteProperty(col.id),
        onCopyName: () => {
          void copyWithToast(col.name, "已复制列名");
        },
      },
      COL_MENU_ICONS,
    );

  /** 列菜单除「复制列名」外还有别的操作时才显示下拉触发器与列宽手柄 */
  const hasColActions = (col: FieldDefinition) =>
    getColMenuItems(col).some((i) => "key" in i && i.key !== "copy-col-name" && !i.hidden);

  const rowCanWrite = (row: RowDTO) => canWrite && (row.perms?.canEdit ?? true);
  const rowCanDelete = (row: RowDTO) => canWrite && (row.perms?.canDelete ?? true);

  const getRowMenuItems = (row: RowDTO, col?: FieldDefinition) => {
    const href = rowHref?.(row) ?? null;
    const items = buildDatabaseRowMenuItems(
      {
        row,
        canWrite: rowCanWrite(row),
        selectedIds,
        cell: col ? { col: toEngineField(col), formattedText: fieldCellText(row, col, membersById) } : null,
        reorder: canReorder && rowCanWrite(row) ? { up: !!stepPosition(rows, row.id, -1), down: !!stepPosition(rows, row.id, 1) } : null,
      },
      {
        onOpenDrawer: () => onOpenRow(row.id),
        onOpenNewTab: () => href && window.open(href, "_blank", "noopener,noreferrer"),
        onCopyLink: () => {
          if (href) void copyWithToast(`${location.origin}${href}`, "记录链接已复制");
        },
        onCopyCellText: (text) => {
          void copyWithToast(text, "已复制单元格文本");
        },
        onClearCell: col ? () => onUpdateProperty(row.id, col.id, null) : undefined,
        onMoveBy: (direction) => void moveBy(row.id, direction),
        onDuplicateRows: onDuplicateRows && rowCanWrite(row) ? onDuplicateRows : undefined,
        onCreateBelow: rowCanWrite(row) && onCreateRowAfter ? () => onCreateRowAfter(row.id) : undefined,
        onDeleteRows: rowCanDelete(row) ? onDeleteRows : undefined,
      },
      ROW_MENU_ICONS,
    );
    return rowHref ? items : stripRowLinkItems(items);
  };

  const colSpanAll = columns.length + (canWrite ? 2 : 0);
  const loadedHint = total != null && total > rows.length ? `已加载 ${rows.length} / 共 ${total}` : null;

  return (
    <div
      ref={containerRef}
      onScroll={virtual ? onScroll : undefined}
      data-db-virtual={virtual ? "true" : undefined}
      style={virtual ? { maxHeight: compact ? 480 : "calc(100vh - 220px)", minHeight: 240 } : undefined}
      className={
        virtual
          ? "overflow-auto rounded-[10px] border border-line bg-canvas [overflow-anchor:none]"
          : "overflow-x-auto rounded-[10px] border border-line bg-canvas"
      }
    >
      <table className="w-max min-w-full border-collapse text-left text-[13px]">
        <thead>
          <tr className="border-b border-line bg-panel-soft text-ink-3">
            {canWrite && (
              <th
                className={cn(
                  "w-12 border-r border-line px-2 text-center",
                  virtual
                    ? "sticky top-0 z-20 h-9 bg-panel-soft py-0 shadow-[inset_0_-1px_0_0_var(--color-line)]"
                    : "py-2",
                )}
              >
                <input
                  type="checkbox"
                  checked={allSelected}
                  onChange={onToggleSelectAll}
                  aria-label="全选"
                  className="size-3.5 cursor-pointer rounded accent-brand transition-transform duration-fast active:scale-90"
                />
              </th>
            )}
            {columns.map((col) => {
              const w = getWidth(col);
              const buildColItems = () => getColMenuItems(col);
              const colActions = hasColActions(col);
              return (
                <ContextMenuArea
                  key={col.id}
                  asChild
                  getItems={buildColItems}
                  options={{ contentClassName: "w-44" }}
                >
                  <th
                    data-db-col={col.id}
                    style={{ width: w, minWidth: w }}
                    className={cn(
                      "group/th relative select-none border-r border-line px-2.5 text-[12px] font-medium text-ink-3",
                      virtual
                        ? "sticky top-0 z-20 h-9 bg-panel-soft py-0 shadow-[inset_0_-1px_0_0_var(--color-line)]"
                        : "py-2",
                    )}
                  >
                    <div className="flex items-center justify-between gap-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <FieldTypeIcon type={col.type} fieldId={col.id} className="size-3.5 shrink-0 text-ink-4" />
                        <span className="truncate text-ink-2">{col.name}</span>
                        {col.system && (
                          <Lock className="size-3 shrink-0 text-ink-4" data-db-col-lock={col.id} aria-label="系统字段" />
                        )}
                      </div>
                      {colActions && (
                        <ActionDropdownMenu
                          items={buildColItems}
                          contentClassName="w-44"
                          preventCloseAutoFocus
                          trigger={
                            <button
                              type="button"
                              aria-label={`列操作：${col.name}`}
                              data-db-col-more={col.id}
                              className="flex size-5 shrink-0 items-center justify-center rounded text-ink-3 opacity-0 hover:bg-active hover:text-ink group-hover/th:opacity-100 data-[state=open]:opacity-100"
                            >
                              <MoreHorizontal className="size-3.5" />
                            </button>
                          }
                        />
                      )}
                    </div>
                    {colActions && (
                      <div
                        onMouseDown={(e) => startResize(e, col)}
                        className="absolute inset-y-0 right-0 w-1.5 cursor-col-resize hover:bg-accent/40"
                      />
                    )}
                  </th>
                </ContextMenuArea>
              );
            })}
            {canManage && (
              <th
                className={cn(
                  "w-24 px-2",
                  virtual
                    ? "sticky top-0 z-20 h-9 bg-panel-soft py-0 shadow-[inset_0_-1px_0_0_var(--color-line)]"
                    : "py-1.5",
                )}
              >
                <button
                  type="button"
                  onClick={onAddProperty}
                  className="inline-flex items-center gap-1 rounded px-2 py-1 text-xs font-normal text-ink-3 hover:bg-hover hover:text-ink"
                >
                  <Plus className="size-3.5" />
                  添加列
                </button>
              </th>
            )}
          </tr>
        </thead>
        <tbody className="divide-y divide-line">
          {rows.length === 0 ? (
            <tr>
              <td colSpan={colSpanAll} className="px-4 py-8 text-center text-xs text-ink-3">
                {loading ? "正在加载…" : "暂无匹配的记录"}
              </td>
            </tr>
          ) : (
            <>
              {virtual && win.padTop > 0 && (
                <tr aria-hidden data-db-spacer="top" style={{ height: win.padTop }}>
                  <td colSpan={colSpanAll} className="p-0" />
                </tr>
              )}
              {renderedRows.map((row) => (
                <ContextMenuArea
                  key={row.id}
                  asChild
                  getItems={() => getRowMenuItems(row)}
                  options={{ selectionPolicy: "include-copy", contentClassName: "w-52" }}
                >
                  <tr
                    data-db-row={row.id}
                    style={virtual ? { height: VIRTUAL_ROW_HEIGHT } : undefined}
                    data-db-drop={dropAt?.anchorId === row.id ? dropAt.place : undefined}
                    onDragOver={(e) => handleRowDragOver(e, row)}
                    onDrop={(e) => handleRowDrop(e, row)}
                    className={cn(
                      "oa-row-hover group/tr",
                      selectedIds.has(row.id) && "bg-accent-soft/75",
                      dragRowId === row.id && "opacity-45",
                      // 内阴影不占高度：固定行高的窗口化不会被指示线撑开
                      dropAt?.anchorId === row.id &&
                        (dropAt.place === "before" ? "[&>td]:shadow-[inset_0_2px_0_0_var(--color-ink)]" : "[&>td]:shadow-[inset_0_-2px_0_0_var(--color-ink)]"),
                    )}
                  >
                    {canWrite && (
                      <td
                        className={cn(
                          "border-r border-line px-1.5 text-center align-middle",
                          virtual ? "h-[42px] py-0" : "py-1.5",
                        )}
                      >
                        <div className={cn("flex items-center justify-center gap-0.5", virtual && "h-[40px]")}>
                          {onMoveRow && rowCanWrite(row) && (
                            <span
                              role="button"
                              tabIndex={0}
                              data-db-row-handle={row.id}
                              draggable={canReorder}
                              aria-disabled={!canReorder || undefined}
                              aria-label={`调整顺序：${row.title || "无标题"}`}
                              aria-keyshortcuts="Alt+ArrowUp Alt+ArrowDown"
                              title={reorderHint ?? "拖动调整顺序，或按 Alt+↑ / Alt+↓"}
                              onKeyDown={(e) => handleHandleKey(e, row.id)}
                              onDragStart={(e) => {
                                e.dataTransfer.setData("text/plain", row.title || row.id);
                                e.dataTransfer.effectAllowed = "move";
                                const tr = e.currentTarget.closest("tr");
                                if (tr) {
                                  const rect = tr.getBoundingClientRect();
                                  e.dataTransfer.setDragImage(tr, e.clientX - rect.left, e.clientY - rect.top);
                                }
                                setDragRowId(row.id);
                              }}
                              onDragEnd={endDrag}
                              className={cn(
                                "shrink-0 rounded-[3px] text-ink-4 opacity-0 focus-visible:opacity-100 group-hover/tr:opacity-100 max-md:hidden",
                                canReorder ? "cursor-grab active:cursor-grabbing" : "cursor-not-allowed text-ink-4/60",
                              )}
                            >
                              <GripVertical className="size-3.5" />
                            </span>
                          )}
                          <input
                            type="checkbox"
                            checked={selectedIds.has(row.id)}
                            onChange={() => onToggleSelect(row.id)}
                            className="size-3.5 cursor-pointer rounded accent-brand transition-transform duration-fast active:scale-90"
                            aria-label="选择行"
                          />
                        </div>
                      </td>
                    )}
                    {columns.map((col) => {
                      const w = getWidth(col);
                      const cellNode = (
                        <BaseCell
                          row={row}
                          def={col}
                          table={table}
                          members={members}
                          relatedDatabases={relatedDatabases}
                          canWrite={rowCanWrite(row)}
                          onUpdateTitle={(title) => onUpdateTitle(row.id, title)}
                          onUpdateProperty={(propId, val) => onUpdateProperty(row.id, propId, val)}
                          onUpdateRelation={(propId, add, rem) => onUpdateRelation(row.id, propId, add, rem)}
                          onOpenRow={onOpenRow}
                          onRowChanged={() => onRowChanged?.(row.id)}
                        />
                      );
                      return (
                        <ContextMenuArea
                          key={col.id}
                          asChild
                          getItems={() => getRowMenuItems(row, col)}
                          options={{ selectionPolicy: "include-copy", contentClassName: "w-52" }}
                        >
                          <td
                            data-db-cell={`${row.id}:${col.id}`}
                            style={{ width: w, maxWidth: w }}
                            className={cn(
                              "border-r border-line px-2.5 align-middle",
                              virtual ? "h-[42px] py-0" : "py-2",
                            )}
                          >
                            {col.type === "title" ? (
                              <div className={cn("flex items-center gap-1", virtual && "h-[40px] overflow-hidden")}>
                                <div className="min-w-0 flex-1 overflow-hidden">
                                  {virtual ? <div className="max-h-7 overflow-hidden">{cellNode}</div> : cellNode}
                                </div>
                                <button
                                  type="button"
                                  aria-label="更多记录操作"
                                  data-db-row-more={row.id}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSheetRow(row);
                                  }}
                                  className={cn(
                                    "flex size-7 shrink-0 items-center justify-center rounded text-ink-3 active:bg-active md:hidden",
                                    !virtual && "-my-1",
                                  )}
                                >
                                  <MoreHorizontal className="size-4" />
                                </button>
                              </div>
                            ) : virtual ? (
                              <div className="flex h-[40px] items-center overflow-hidden">
                                <div className="min-w-0 max-h-7 w-full overflow-hidden">{cellNode}</div>
                              </div>
                            ) : (
                              cellNode
                            )}
                          </td>
                        </ContextMenuArea>
                      );
                    })}
                    {canWrite && <td className={virtual ? "h-[42px] p-0" : undefined} />}
                  </tr>
                </ContextMenuArea>
              ))}
              {virtual && win.padBottom > 0 && (
                <tr aria-hidden data-db-spacer="bottom" style={{ height: win.padBottom }}>
                  <td colSpan={colSpanAll} className="p-0" />
                </tr>
              )}
            </>
          )}
        </tbody>
        <tfoot>
          {canWrite && onCreateRow && (
            <tr className="border-t border-line/80">
              <td
                colSpan={columns.length + 2}
                className={virtual ? "sticky bottom-7 z-10 h-7 bg-canvas p-0 shadow-[inset_0_1px_0_0_var(--color-line)]" : "p-0"}
              >
                <button
                  type="button"
                  onClick={onCreateRow}
                  className={cn(
                    "flex w-full items-center gap-1.5 px-3 py-2 text-left text-xs text-ink-3 hover:bg-hover/60 hover:text-ink",
                    virtual && "h-7 py-0",
                  )}
                >
                  <Plus className="size-3.5" />
                  新建记录
                </button>
              </td>
            </tr>
          )}
          <tr className="border-t border-line bg-panel-soft text-[11.5px] text-ink-3">
            {canWrite && (
              <td
                className={
                  virtual
                    ? "sticky bottom-0 z-10 h-7 border-r border-line bg-panel-soft px-2 py-0 text-center align-middle"
                    : "border-r border-line px-2 py-1.5 text-center"
                }
              >
                统计
                {loadedHint && <span className="ml-1 font-mono tabular-nums text-ink-4">{loadedHint}</span>}
              </td>
            )}
            {columns.map((col) => {
              const fn = view.aggregates?.[col.id] ?? (col.type === "title" ? "count" : undefined);
              // 服务端分页时标题列的总数展示服务端 total，其余统计基于已加载行
              const val = fn
                ? fn === "count" && col.type === "title" && total != null
                  ? total
                  : aggregateFieldColumn(rows, col, fn)
                : null;
              const allowed = aggregatesForField(col);
              return (
                <td
                  key={col.id}
                  className={
                    virtual
                      ? "sticky bottom-0 z-10 h-7 border-r border-line/60 bg-panel-soft px-2.5 py-0 align-middle"
                      : "border-r border-line/60 px-2.5 py-1"
                  }
                >
                  <div className="flex items-center justify-between gap-1">
                    {canWrite ? (
                      <select
                        value={fn ?? ""}
                        onChange={(e) =>
                          onChangeAggregate(
                            col.id,
                            e.target.value ? (e.target.value as AggregateFunction) : null,
                          )
                        }
                        className="bg-transparent text-[11px] text-ink-3 outline-none hover:text-ink"
                      >
                        <option value="">统计…</option>
                        {allowed.map((a) => (
                          <option key={a} value={a}>
                            {AGGREGATE_FUNCTION_LABEL[a]}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span>{fn ? AGGREGATE_FUNCTION_LABEL[fn] : ""}</span>
                    )}
                    {fn && (
                      <span className="font-mono font-medium text-ink">
                        {val === null ? "—" : typeof val === "number" ? val.toLocaleString("zh-CN") : val}
                      </span>
                    )}
                  </div>
                </td>
              );
            })}
            {canWrite && <td className={virtual ? "sticky bottom-0 z-10 bg-sidebar" : undefined} />}
          </tr>
        </tfoot>
      </table>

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

      <ActionSheet
        open={!!sheetRow}
        onOpenChange={(o) => !o && setSheetRow(null)}
        title={sheetRow?.title || "记录操作"}
        actions={sheetRow ? toSheetActions(getRowMenuItems(sheetRow), () => setSheetRow(null)).actions : []}
      />
    </div>
  );
}
