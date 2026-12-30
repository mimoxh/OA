"use client";

import { useEffect, useId, useRef, type KeyboardEvent } from "react";
import Link from "next/link";
import { ExternalLink, Trash2 } from "lucide-react";
import type {
  PersonOption,
  PropertyValue,
  TargetDatabaseSummary,
} from "@/lib/docs/database/types";
import type { FieldDefinition, RowDTO, TableRef } from "@/lib/base/core/types";
import { activeFields } from "@/components/base/lib/engine-bridge";
import { BaseCell, FieldTypeIcon } from "@/components/base/cells/base-cell";
import { useBackHandler } from "@/components/mobile/back-stack";

/** 记录抽屉：改动随填随存，点遮罩或按 Esc 关闭；手机上顶部露出一条遮罩 */
export function RowDrawer({
  row,
  properties,
  members,
  relatedDatabases,
  table,
  canWrite,
  rowHref,
  onClose,
  onUpdateTitle,
  onUpdateProperty,
  onUpdateRelation,
  onDeleteRow,
  onRowChanged,
}: {
  row: RowDTO | null;
  properties: FieldDefinition[];
  members: PersonOption[];
  relatedDatabases: Record<string, TargetDatabaseSummary>;
  /** BaseCell 需要的表引用；云文档场景为 { tableKind: "doc", tableRef: 数据库 id } */
  table: TableRef;
  canWrite: boolean;
  /** 行整页链接；缺省时隐藏两个文档链接（非云文档的行没有整页文档） */
  rowHref?: string | null;
  onClose: () => void;
  onUpdateTitle: (rowId: string, title: string) => void;
  onUpdateProperty: (rowId: string, propertyId: string, value: PropertyValue | null) => void;
  onUpdateRelation: (rowId: string, propertyId: string, add: string[], remove: string[]) => void;
  onDeleteRow: (rowId: string) => void;
  onRowChanged?: (rowId: string) => void;
}) {
  const drawer = useRef<HTMLElement>(null);
  const titleId = useId();
  const rowId = row?.id;
  useBackHandler(!!rowId, onClose);
  useEffect(() => {
    if (rowId) drawer.current?.focus({ preventScroll: true });
  }, [rowId]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    const target = e.target as HTMLElement;
    if (e.key !== "Escape" || e.defaultPrevented || e.nativeEvent.isComposing || !e.currentTarget.contains(target)) return;
    // 正在编辑时，第一次 Esc 只结束编辑（失焦即保存），再按一次才关闭
    if (target.matches("input, textarea, select, [contenteditable='true']")) e.currentTarget.focus({ preventScroll: true });
    else onClose();
  };

  if (!row) return null;
  const fields = activeFields(properties).filter((p) => p.type !== "title");
  const href = rowHref === undefined ? `/docs/${row.id}` : rowHref;

  return (
    <div className="fixed inset-x-0 bottom-0 top-app z-50 flex justify-end max-md:top-0">
      <div className="fixed inset-0 bg-black/20" onClick={onClose} />
      <aside
        ref={drawer}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        className="oa-drawer-right relative z-10 flex h-full w-full max-w-lg flex-col border-l border-line shadow-2xl focus:outline-none max-md:mt-[calc(var(--sat)+3.5rem)] max-md:h-auto max-md:rounded-t-[var(--radius)] max-md:border-l-0 max-md:border-t max-md:pb-[var(--sab)]"
      >
        <h2 id={titleId} className="sr-only">
          {row.title || "无标题"}
        </h2>
        <div className="flex h-12 shrink-0 items-center justify-between border-b border-line px-4">
          {href ? (
            <Link
              href={href}
              className="inline-flex items-center gap-1.5 rounded-md border border-line bg-canvas px-2.5 py-1 text-xs font-medium text-ink-2 hover:bg-hover hover:text-ink"
            >
              <ExternalLink className="size-3.5" />
              打开完整行文档
            </Link>
          ) : (
            <span />
          )}
          <div className="flex items-center gap-1">
            {canWrite && (row.perms?.canDelete ?? true) && (
              <button
                type="button"
                onClick={() => {
                  onDeleteRow(row.id);
                  onClose();
                }}
                className="flex size-7 items-center justify-center rounded text-ink-3 hover:bg-tag-red hover:text-danger"
                title="移到回收站"
              >
                <Trash2 className="size-4" />
              </button>
            )}
          </div>
        </div>

        <div className="flex-1 overflow-y-auto px-6 py-5">
          <input
            key={row.id}
            defaultValue={row.title}
            disabled={!canWrite || row.perms?.canEdit === false}
            placeholder="无标题"
            onBlur={(e) => {
              const v = e.target.value.trim();
              if (v !== row.title) onUpdateTitle(row.id, v);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") e.currentTarget.blur();
            }}
            className="w-full bg-transparent text-2xl font-bold text-ink outline-none placeholder:text-ink-3"
          />

          <div className="mt-5 divide-y divide-line/60 border-y border-line/80">
            {fields.map((def) => (
              <div key={def.id} className="grid grid-cols-[130px_1fr] items-center gap-3 py-2">
                <div className="flex items-center gap-1.5 text-xs text-ink-3">
                  <FieldTypeIcon type={def.type} className="size-3.5 shrink-0" />
                  <span className="truncate">{def.name}</span>
                </div>
                <div className="min-w-0">
                  <BaseCell
                    row={row}
                    def={def}
                    table={table}
                    members={members}
                    relatedDatabases={relatedDatabases}
                    canWrite={canWrite && (row.perms?.canEdit ?? true)}
                    variant="detail"
                    onUpdateProperty={(propId, val) => onUpdateProperty(row.id, propId, val)}
                    onUpdateRelation={(propId, add, rem) => onUpdateRelation(row.id, propId, add, rem)}
                    onRowChanged={() => onRowChanged?.(row.id)}
                  />
                </div>
              </div>
            ))}
          </div>

          {href && (
            <div className="mt-6 rounded-lg border border-dashed border-line-strong bg-sidebar/40 p-4 text-xs text-ink-2">
              <p className="font-medium text-ink">完整文档正文与协作</p>
              <p className="mt-1 text-ink-3">
                每一条多维表格记录都是独立的协作文档，支持富文本正文、附件、评论与双向链接。
              </p>
              <Link
                href={href}
                className="mt-2.5 inline-flex items-center gap-1 font-medium text-accent hover:underline"
              >
                前往编辑正文、评论与反链
                <ExternalLink className="size-3" />
              </Link>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
