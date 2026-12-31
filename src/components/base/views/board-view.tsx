"use client";

import { useState, type DragEvent } from "react";
import {
  ArrowDown,
  ArrowUp,
  Copy,
  ExternalLink,
  FolderInput,
  Link2,
  MoreHorizontal,
  PanelRightOpen,
  Plus,
  Trash2,
} from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import { toSheetActions, type ActionMenuItem } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { updateSpotlightCoords } from "@/components/ui/spotlight";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { cn } from "@/lib/utils";
import {
  OPTION_COLOR_STYLE,
  type OptionColor,
  type PersonOption,
  type PropertyValue,
  type TargetDatabaseSummary,
} from "@/lib/docs/database/types";
import type { FieldDefinition, GroupPage, RowDTO, RowPosition, TableRef, ViewDefinition } from "@/lib/base/core/types";
import { BaseCell } from "../cells/base-cell";
import { buildDatabaseRowMenuItems } from "@/components/docs/database/db-menu-helpers";
import { fieldCellValue, fieldColumns, groupMoveValueFor, groupRowsBy, isGroupableField } from "../lib/engine-bridge";
import { isInPlace, reorderBlocker, stepPosition } from "../lib/row-ops";
import { useDragClickGuard } from "../lib/use-drag-click-guard";
import { useDragEndFallback } from "../lib/use-drag-end-fallback";

const CARD_MENU_ICONS = {
  openDrawer: <PanelRightOpen />,
  openTab: <ExternalLink />,
  copyLink: <Link2 />,
  moveGroup: <FolderInput />,
  moveUp: <ArrowUp />,
  moveDown: <ArrowDown />,
  duplicate: <Copy />,
  createBelow: <Plus />,
  delete: <Trash2 />,
};

function stripRowLinkItems(items: ActionMenuItem[]): ActionMenuItem[] {
  return items.filter((i) => !("key" in i && (i.key === "open-page" || i.key === "copy-link")));
}

export function BoardView({
  table,
  properties,
  view,
  rows,
  members,
  relatedDatabases,
  canWrite,
  rowHref,
  serverGroups,
  onLoadMoreGroup,
  onOpenRow,
  onCreateRowWithProps,
  onDuplicateRows,
  onDeleteRows,
  onUpdateProperty,
  onMoveRow,
  onUpdateRelation,
  onRowChanged,
}: {
  table: TableRef;
  properties: FieldDefinition[];
  view: ViewDefinition;
  rows: RowDTO[];
  members: PersonOption[];
  relatedDatabases: Record<string, TargetDatabaseSummary>;
  canWrite: boolean;
  rowHref?: (row: RowDTO) => string | null;
  /** 服务端分组模式：列结构、总数与逐组加载更多由服务端分页给出 */
  serverGroups?: GroupPage[];
  onLoadMoreGroup?: (key: string | null) => void;
  onOpenRow: (rowId: string) => void;
  /** 不给就没有新建入口 */
  onCreateRowWithProps?: (initialProps: Record<string, PropertyValue | null>) => void;
  onDuplicateRows?: (rowIds: string[]) => void;
  onDeleteRows: (rowIds: string[]) => void;
  onUpdateProperty: (rowId: string, propertyId: string, value: PropertyValue | null) => void;
  /** 排到某张卡片前 / 后，跨列时同时改分组字段；不给就只能跨列改分组。不能排序时由上层提示，并照常改分组 */
  onMoveRow?: (rowId: string, position: RowPosition, properties?: Record<string, PropertyValue | null>) => void;
  onUpdateRelation: (rowId: string, propertyId: string, add: string[], remove: string[]) => void;
  onRowChanged?: (rowId: string) => void;
}) {
  const [dragInfo, setDragInfo] = useState<{ rowId: string; fromKey: string | null } | null>(null);
  const [over, setOver] = useState<{ key: string | null; at: RowPosition | null } | null>(null);
  const endDrag = () => {
    setDragInfo(null);
    setOver(null);
  };
  useDragEndFallback(dragInfo !== null, endDrag);
  const clickGuard = useDragClickGuard();
  const [sheetState, setSheetState] = useState<{ row: RowDTO; groupKey: string | null } | null>(null);

  const groupDef =
    properties.find((p) => p.id === view.groupPropertyId && isGroupableField(p)) ??
    properties.find((p) => isGroupableField(p));

  if (!groupDef) {
    return (
      <div className="rounded-lg border border-dashed border-line-strong bg-sidebar/40 p-8 text-center text-xs text-ink-3">
        看板视图需要至少一个「单选 / 多选 / 人员 / 复选框」字段作为分组依据，请先添加字段。
      </div>
    );
  }

  const localGroups = groupRowsBy(rows, groupDef, members);
  // 服务端模式：列顺序 / 标签 / 总数用服务端分组，行仍按分组字段值归入各列
  const groups = serverGroups
    ? serverGroups.map((g) => {
        const local = localGroups.find((x) => x.key === g.key);
        return { key: g.key, label: g.label, color: local?.color, rows: local?.rows ?? [], total: g.total, nextCursor: g.nextCursor };
      })
    : localGroups.map((g) => ({ ...g, total: g.rows.length, nextCursor: null as string | null }));
  const groupOptions = groups.map((g) => ({ key: g.key, label: g.label }));
  const cardFields = fieldColumns(properties, view).filter((c) => c.type !== "title" && c.id !== groupDef.id);

  const rowCanWrite = (row: RowDTO) => canWrite && (row.perms?.canEdit ?? true);

  const moveRowToGroup = (row: RowDTO, fromKey: string | null, toKey: string | null) => {
    if (!rowCanWrite(row) || fromKey === toKey) return;
    const nextVal = groupMoveValueFor(groupDef, fieldCellValue(row, groupDef), fromKey, toKey);
    onUpdateProperty(row.id, groupDef.id, nextVal);
  };

  /** 列内的落点：指针上方最后一张卡片之后，或第一张卡片之前；空列（或只剩被拖的卡片）为 null */
  const dropPosition = (e: DragEvent<HTMLElement>, dragId: string): RowPosition | null => {
    let anchorId: string | null = null;
    for (const card of e.currentTarget.querySelectorAll<HTMLElement>("[data-board-card]")) {
      const id = card.dataset.boardCard!;
      if (id === dragId) continue;
      const rect = card.getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) return { anchorId: id, place: "before" };
      anchorId = id;
    }
    return anchorId ? { anchorId, place: "after" } : null;
  };

  const handleDragOver = (e: DragEvent<HTMLElement>, key: string | null, groupRows: RowDTO[]) => {
    const row = dragInfo && rows.find((r) => r.id === dragInfo.rowId);
    if (!row) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const at = onMoveRow && view.sorts.length === 0 ? dropPosition(e, row.id) : null;
    const anchor = at && groupRows.find((r) => r.id === at.anchorId);
    const line = at && anchor && !reorderBlocker(row, anchor) && !isInPlace(groupRows, row.id, at) ? at : null;
    if (over?.key !== key || over.at?.anchorId !== line?.anchorId || over.at?.place !== line?.place) setOver({ key, at: line });
  };

  const handleDrop = (e: DragEvent<HTMLElement>, toKey: string | null, groupRows: RowDTO[]) => {
    e.preventDefault();
    const row = dragInfo && rows.find((r) => r.id === dragInfo.rowId);
    const fromKey = dragInfo?.fromKey ?? null;
    endDrag();
    if (!row || !rowCanWrite(row)) return;
    const at = onMoveRow ? dropPosition(e, row.id) : null;
    if (!at) return moveRowToGroup(row, fromKey, toKey);
    if (fromKey !== toKey) onMoveRow!(row.id, at, { [groupDef.id]: groupMoveValueFor(groupDef, fieldCellValue(row, groupDef), fromKey, toKey) });
    else if (!isInPlace(groupRows, row.id, at)) onMoveRow!(row.id, at);
  };

  const initialPropsForGroup = (key: string | null): Record<string, PropertyValue | null> => {
    if (key === null) return {};
    if (groupDef.type === "checkbox") return { [groupDef.id]: key === "true" };
    if (groupDef.type === "multi_select") return { [groupDef.id]: [key] };
    return { [groupDef.id]: key };
  };

  const getCardMenuItems = (row: RowDTO, groupKey: string | null) => {
    const href = rowHref?.(row) ?? null;
    const siblings = groups.find((g) => g.key === groupKey)?.rows ?? [];
    const step = (direction: -1 | 1) => stepPosition(siblings, row.id, direction);
    const items = buildDatabaseRowMenuItems(
      {
        row,
        canWrite: rowCanWrite(row),
        boardGroups: {
          currentKey: groupKey,
          options: groupOptions,
        },
        reorder: onMoveRow && view.sorts.length === 0 ? { up: !!step(-1), down: !!step(1) } : null,
      },
      {
        onOpenDrawer: () => onOpenRow(row.id),
        onOpenNewTab: () => href && window.open(href, "_blank", "noopener,noreferrer"),
        onCopyLink: () => {
          if (href) void copyWithToast(`${location.origin}${href}`, "记录链接已复制");
        },
        onMoveToGroup: (toKey) => moveRowToGroup(row, groupKey, toKey),
        onMoveBy: (direction) => {
          const at = step(direction);
          if (at) onMoveRow?.(row.id, at);
        },
        onDuplicateRows: onDuplicateRows && rowCanWrite(row) ? onDuplicateRows : undefined,
        onCreateBelow: rowCanWrite(row) && onCreateRowWithProps ? () => onCreateRowWithProps(initialPropsForGroup(groupKey)) : undefined,
        onDeleteRows: row.perms?.canDelete ?? true ? onDeleteRows : undefined,
      },
      CARD_MENU_ICONS,
    );
    return rowHref ? items : stripRowLinkItems(items);
  };

  const BOARD_DOT: Record<string, string> = {
    default: "bg-[var(--dot-gray)]",
    gray: "bg-[var(--dot-gray)]",
    brown: "bg-dot-brown",
    orange: "bg-[var(--dot-amber)]",
    yellow: "bg-[var(--dot-amber)]",
    green: "bg-[var(--dot-teal)]",
    blue: "bg-[var(--dot-blue)]",
    purple: "bg-[var(--dot-violet)]",
    pink: "bg-dot-pink",
    red: "bg-[var(--dot-red)]",
  };

  return (
    <div className="grid auto-cols-[minmax(288px,1fr)] grid-flow-col items-start gap-4 overflow-x-auto pb-4">
      {groups.map((g) => {
        const colKey = g.key ?? "__null";
        const isOver = over !== null && over.key === g.key;
        const dotColor = g.color ? (BOARD_DOT[g.color] ?? OPTION_COLOR_STYLE[g.color as OptionColor]?.dot ?? "bg-[var(--dot-gray)]") : "bg-[var(--dot-gray)]";
        return (
          <div
            key={colKey}
            data-board-col={colKey}
            onDragOver={(e) => handleDragOver(e, g.key, g.rows)}
            onDragLeave={(e) => {
              if (isOver && !e.currentTarget.contains(e.relatedTarget as Node | null)) setOver(null);
            }}
            onDrop={(e) => handleDrop(e, g.key, g.rows)}
            className={cn(
              "flex flex-col rounded-[10px] p-1.5 transition-colors duration-fast",
              isOver ? "bg-accent-soft/70 ring-1 ring-ink/20" : "bg-panel-soft/75",
            )}
          >
            <div className="mb-2.5 flex items-center justify-between px-1.5 pt-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className={cn("size-[7px] shrink-0 rounded-full", dotColor)} />
                <span className="truncate text-[13.5px] font-semibold text-ink">{g.label}</span>
                <span className="rounded-full bg-sunken px-1.5 py-0.5 font-mono text-[11px] leading-none tabular-nums text-ink-3">
                  {serverGroups ? g.total : g.rows.length}
                </span>
              </div>
              {canWrite && onCreateRowWithProps && (
                <button
                  type="button"
                  onClick={() => onCreateRowWithProps(initialPropsForGroup(g.key))}
                  className="oa-btn-ghost flex size-6 items-center justify-center rounded-[6px] text-ink-3"
                  title="在此列新建记录"
                >
                  <Plus className="size-3.5" />
                </button>
              )}
            </div>

            <div className="space-y-2">
              {g.rows.map((row) => (
                <ContextMenuArea
                  key={`${colKey}:${row.id}`}
                  asChild
                  getItems={() => getCardMenuItems(row, g.key)}
                  options={{ selectionPolicy: "include-copy", contentClassName: "w-52" }}
                >
                  <div
                    data-board-card={row.id}
                    data-board-drop={isOver && over.at?.anchorId === row.id ? over.at.place : undefined}
                    draggable={rowCanWrite(row)}
                    onPointerMove={updateSpotlightCoords}
                    onDragStart={(e) => {
                      e.dataTransfer.setData("text/plain", row.title || row.id);
                      e.dataTransfer.effectAllowed = "move";
                      setDragInfo({ rowId: row.id, fromKey: g.key });
                    }}
                    onDragEnd={() => {
                      clickGuard.dragged();
                      endDrag();
                    }}
                    onClick={() => !clickGuard.blocked() && onOpenRow(row.id)}
                    className={cn(
                      "oa-spotlight cursor-pointer rounded-[9px] border border-line bg-canvas p-3",
                      dragInfo?.rowId === row.id && "opacity-45",
                      isOver &&
                        over.at?.anchorId === row.id &&
                        (over.at.place === "before" ? "shadow-[inset_0_2px_0_0_var(--color-ink)]" : "shadow-[inset_0_-2px_0_0_var(--color-ink)]"),
                    )}
                  >
                    <div className="flex items-center gap-1.5 text-[14px] font-medium leading-snug text-ink">
                      {row.icon && <span>{row.icon}</span>}
                      <span className="min-w-0 flex-1 truncate">{row.title || "无标题"}</span>
                      <button
                        type="button"
                        aria-label="更多操作"
                        data-board-card-more={row.id}
                        onClick={(e) => {
                          e.stopPropagation();
                          setSheetState({ row, groupKey: g.key });
                        }}
                        className="flex size-7 shrink-0 items-center justify-center rounded text-ink-3 active:bg-active md:hidden"
                      >
                        <MoreHorizontal className="size-4" />
                      </button>
                    </div>
                    {cardFields.length > 0 && (
                      <div className="mt-2.5 space-y-1.5 border-t border-line/70 pt-2" onClick={(e) => e.stopPropagation()}>
                        {cardFields.slice(0, 5).map((f) => (
                          <div key={f.id} className="flex items-center gap-2 text-[12px]">
                            <span className="w-16 shrink-0 truncate text-ink-4">{f.name}</span>
                            <div className="min-w-0 flex-1">
                              <BaseCell
                                row={row}
                                def={f}
                                table={table}
                                members={members}
                                relatedDatabases={relatedDatabases}
                                canWrite={rowCanWrite(row)}
                                compact
                                onUpdateProperty={(propId, val) => onUpdateProperty(row.id, propId, val)}
                                onUpdateRelation={(propId, add, rem) => onUpdateRelation(row.id, propId, add, rem)}
                                onRowChanged={() => onRowChanged?.(row.id)}
                              />
                            </div>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </ContextMenuArea>
              ))}
            </div>

            {serverGroups && g.nextCursor && onLoadMoreGroup && (
              <button
                type="button"
                onClick={() => onLoadMoreGroup(g.key)}
                className="mt-1.5 rounded-md px-2 py-1 text-left text-xs text-accent hover:bg-hover"
              >
                加载更多（已加载 {g.rows.length} / 共 {g.total}）
              </button>
            )}

            {canWrite && onCreateRowWithProps && (
              <button
                type="button"
                onClick={() => onCreateRowWithProps(initialPropsForGroup(g.key))}
                className="mt-2 flex items-center gap-1 rounded-md px-2 py-1.5 text-xs text-ink-3 hover:bg-hover hover:text-ink"
              >
                <Plus className="size-3.5" />
                新建
              </button>
            )}
          </div>
        );
      })}

      <ActionSheet
        open={!!sheetState}
        onOpenChange={(o) => !o && setSheetState(null)}
        title={sheetState?.row.title || "记录操作"}
        actions={
          sheetState
            ? toSheetActions(getCardMenuItems(sheetState.row, sheetState.groupKey), () => setSheetState(null)).actions
            : []
        }
      />
    </div>
  );
}
