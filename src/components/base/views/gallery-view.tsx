"use client";

import { useState } from "react";
import { Copy, ExternalLink, FileText, Link2, MoreHorizontal, PanelRightOpen, Plus, Trash2 } from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import { toSheetActions } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { ActionSheet } from "@/components/mobile/action-sheet";
import type {
  PersonOption,
  PropertyValue,
  TargetDatabaseSummary,
} from "@/lib/docs/database/types";
import type { FieldDefinition, RowDTO, TableRef, ViewDefinition } from "@/lib/base/core/types";
import { fieldColumns } from "../lib/engine-bridge";
import { BaseCell } from "../cells/base-cell";
import { buildDatabaseRowMenuItems } from "@/components/docs/database/db-menu-helpers";

const GALLERY_MENU_ICONS = {
  openDrawer: <PanelRightOpen />,
  openTab: <ExternalLink />,
  copyLink: <Link2 />,
  duplicate: <Copy />,
  createBelow: <Plus />,
  delete: <Trash2 />,
};

export function GalleryView({
  table,
  properties,
  view,
  rows,
  members,
  relatedDatabases,
  canWrite,
  rowHref,
  total,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onOpenRow,
  onCreateRow,
  onDuplicateRows,
  onDeleteRows,
  onUpdateProperty,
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
  total?: number;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onOpenRow: (rowId: string) => void;
  /** 不给就没有新建入口 */
  onCreateRow?: () => void;
  onDuplicateRows?: (rowIds: string[]) => void;
  onDeleteRows: (rowIds: string[]) => void;
  onUpdateProperty: (rowId: string, propertyId: string, value: PropertyValue | null) => void;
  onUpdateRelation: (rowId: string, propertyId: string, add: string[], remove: string[]) => void;
  onRowChanged?: (rowId: string) => void;
}) {
  const fields = fieldColumns(properties, view).filter((c) => c.type !== "title");
  const [sheetRow, setSheetRow] = useState<RowDTO | null>(null);

  const getCardMenuItems = (row: RowDTO) => {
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
        onCreateBelow: onCreateRow,
        onDeleteRows,
      },
      GALLERY_MENU_ICONS,
    );
    return rowHref ? items : items.filter((i) => !("key" in i && (i.key === "open-page" || i.key === "copy-link")));
  };

  return (
    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {rows.map((row) => (
        <ContextMenuArea
          key={row.id}
          asChild
          getItems={() => getCardMenuItems(row)}
          options={{ selectionPolicy: "include-copy", contentClassName: "w-52" }}
        >
          <div
            data-gallery-card={row.id}
            onClick={() => onOpenRow(row.id)}
            className="group relative flex cursor-pointer flex-col overflow-hidden rounded-lg border border-line bg-canvas transition-[border-color,box-shadow] hover:border-line-strong hover:shadow-sm"
          >
            <div
              className="flex h-20 items-center justify-center bg-gradient-to-br from-sidebar to-hover/70 text-3xl"
              style={row.cover ? { background: row.cover } : undefined}
            >
              {row.icon || <FileText className="size-7 text-ink-3" strokeWidth={1.5} aria-hidden />}
            </div>
            <div className="flex flex-1 flex-col p-3">
              <div className="flex items-center gap-1">
                <div className="min-w-0 flex-1 truncate text-sm font-semibold text-ink">{row.title || "无标题"}</div>
                <button
                  type="button"
                  aria-label="更多操作"
                  data-gallery-card-more={row.id}
                  onClick={(e) => {
                    e.stopPropagation();
                    setSheetRow(row);
                  }}
                  className="flex size-7 shrink-0 items-center justify-center rounded text-ink-3 active:bg-active md:hidden"
                >
                  <MoreHorizontal className="size-4" />
                </button>
              </div>
              {fields.length > 0 && (
                <div className="mt-2.5 space-y-1.5" onClick={(e) => e.stopPropagation()}>
                  {fields.slice(0, 6).map((f) => (
                    <div key={f.id} className="flex items-center gap-2 text-xs">
                      <span className="w-16 shrink-0 truncate text-[11px] text-ink-3">{f.name}</span>
                      <div className="min-w-0 flex-1">
                        <BaseCell
                          row={row}
                          def={f}
                          table={table}
                          members={members}
                          relatedDatabases={relatedDatabases}
                          canWrite={canWrite && (row.perms?.canEdit ?? true)}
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
          </div>
        </ContextMenuArea>
      ))}
      {canWrite && onCreateRow && (
        <button
          type="button"
          onClick={onCreateRow}
          className="flex min-h-[168px] flex-col items-center justify-center gap-1.5 rounded-lg border border-dashed border-line-strong bg-sidebar/30 text-xs text-ink-3 transition-colors hover:border-accent hover:bg-accent-soft/30 hover:text-accent"
        >
          <Plus className="size-5" />
          新建记录卡片
        </button>
      )}

      {hasMore && (
        <div className="col-span-full text-center">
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
        actions={sheetRow ? toSheetActions(getCardMenuItems(sheetRow), () => setSheetRow(null)).actions : []}
      />
    </div>
  );
}
