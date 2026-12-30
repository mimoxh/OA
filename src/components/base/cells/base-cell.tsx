"use client";

import { useCallback, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import {
  Calendar,
  Check,
  CheckSquare,
  Clock,
  ExternalLink,
  File as FileIcon,
  FileBox,
  FileText,
  FunctionSquare,
  Hash,
  Image as ImageIcon,
  Link2,
  ListChecks,
  MessageSquareText,
  Paperclip,
  Plus,
  Search,
  Sigma,
  SortAsc,
  Tag,
  Type,
  User as UserIcon,
  UserRoundPlus,
} from "lucide-react";
import { keepSoftKeyboardClosed } from "@/components/mobile/use-mobile-layout";
import { Avatar } from "@/components/ui/avatar";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import { displayDateCell, formatDateCell, localDay, parseDateCell } from "@/lib/docs/database/date-cells";
import {
  type OptionColor,
  type PersonOption,
  type PropertyValue,
  type TargetDatabaseSummary,
} from "@/lib/docs/database/types";
import type { FieldDefinition, FieldType, RowDTO, TableRef } from "@/lib/base/core/types";
import { effectiveFieldType, fieldCellValue, fieldLookupTexts } from "../lib/engine-bridge";
import { isMultiPersonField, personIds } from "../lib/field-rules";
import { ChipRemoveButton } from "./chip-remove-button";
import { defaultRelationHref, isNoopChange } from "../lib/relation-picker";
import { useBaseCellHost } from "./cell-host";
import { DeliverableCell } from "./deliverable-cell";
import { DocLinkCell, TextWithDocLinks } from "./doc-link-cell";
import { ServerRelationPicker } from "./relation-picker";
import { baseCellValue } from "./registry";

export function FieldTypeIcon({ type, fieldId, className = "size-3.5" }: { type: FieldType; fieldId?: string; className?: string }) {
  if (fieldId === "sys_attachments") return <Paperclip className={className} />;
  switch (type) {
    case "title":
    case "text":
      return <Type className={className} />;
    case "number":
      return <Hash className={className} />;
    case "select":
      return <Tag className={className} />;
    case "multi_select":
      return <ListChecks className={className} />;
    case "date":
      return <Calendar className={className} />;
    case "checkbox":
      return <CheckSquare className={className} />;
    case "url":
      return <ExternalLink className={className} />;
    case "person":
      return <UserIcon className={className} />;
    case "created_time":
    case "updated_time":
      return <Clock className={className} />;
    case "relation":
      return <Link2 className={className} />;
    case "formula":
      return <FunctionSquare className={className} />;
    case "rollup":
      return <Sigma className={className} />;
    case "lookup":
      return <Search className={className} />;
    case "autonumber":
      return <SortAsc className={className} />;
    case "deliverable":
      return <FileBox className={className} />;
    case "created_by":
      return <UserRoundPlus className={className} />;
    case "im_source":
      return <MessageSquareText className={className} />;
  }
}

const OPTION_DOT_CLASS: Record<OptionColor, string> = {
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

/** 7px 单圆点语义选项标识（告别刺眼糖果色块胶囊） */
export function OptionPill({ name, color, onRemove }: { name: string; color: OptionColor; onRemove?: () => void }) {
  const dotCls = OPTION_DOT_CLASS[color] ?? OPTION_DOT_CLASS.default;
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1.5 text-[12.5px] font-medium leading-tight",
        color === "red" ? "text-tag-red-ink" : "text-ink-2",
        onRemove && "rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5",
      )}
    >
      <span className={cn("size-[7px] shrink-0 rounded-full", dotCls)} aria-hidden />
      <span className="truncate">{name}</span>
      {onRemove && (
        <ChipRemoveButton label={`移除${name}`} onRemove={onRemove} />
      )}
    </span>
  );
}

export interface CellEditorProps {
  row: RowDTO;
  def: FieldDefinition;
  table: TableRef;
  members: PersonOption[];
  relatedDatabases: Record<string, TargetDatabaseSummary>;
  canWrite: boolean;
  compact?: boolean;
  variant?: "cell" | "detail";
  onUpdateTitle?: (title: string) => void;
  onUpdateProperty: (propertyId: string, value: PropertyValue | null) => void;
  onUpdateRelation: (propertyId: string, add: string[], remove: string[]) => void;
  onOpenRow?: (rowId: string) => void;
  onRowChanged?: () => void;
}

export function BaseCell({
  row,
  def,
  table,
  members,
  relatedDatabases,
  canWrite,
  compact,
  variant = "cell",
  onUpdateTitle,
  onUpdateProperty,
  onUpdateRelation,
  onOpenRow,
  onRowChanged,
}: CellEditorProps) {
  const [editing, setEditing] = useState(false);
  const host = useBaseCellHost();
  const titleClickTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const searchTargets = useCallback(
    (q: string) => (host.searchRelationTargets ? host.searchRelationTargets(def, row, q) : Promise.resolve([])),
    [host, def, row],
  );
  const val = fieldCellValue(row, def);

  // 链接字段：展示与编辑都交给 DocLinkCell（云文档智能胶囊 + 右侧快速预览；可编辑时点「添加 / 修改」或双击唤起二合一选择器）
  if (def.type === "url") {
    const value = baseCellValue("url", def, row);
    if (!value && !canWrite) return <span className="text-xs text-ink-3">{compact ? "" : "—"}</span>;
    return (
      <div className="flex min-h-[24px] min-w-0 items-center text-xs">
        <DocLinkCell
          table={table}
          field={def}
          row={row}
          value={value}
          editable={canWrite}
          variant={variant}
          onChange={(next) => {
            const v = next?.trim() || null;
            if (v !== value) onUpdateProperty(def.id, v);
          }}
        />
      </div>
    );
  }

  // 交付物字段：DeliverableCell 按表引用（云文档为 { doc, 数据库 id }，Base 为 { base, "pms.task" }）+ 行 id + 字段 id 定位版本链；
  // 提交 / 撤回版本后回调 onRowChanged，由数据层单行回读最新摘要
  if (def.type === "deliverable") {
    const cell = (
      <DeliverableCell
        table={table}
        field={def}
        row={row}
        value={baseCellValue("deliverable", def, row)}
        editable={canWrite}
        variant={variant}
        onChange={() => onRowChanged?.()}
      />
    );
    // detail（行详情）里直接内联整块交付物面板，不套单行容器
    return variant === "detail" ? cell : <div className="flex min-h-[24px] min-w-0 items-center text-xs">{cell}</div>;
  }

  // Title cell
  if (def.type === "title") {
    if (editing && canWrite && onUpdateTitle) {
      return (
        <InlineTextInput
          initial={row.title}
          placeholder="无标题"
          onCommit={(v) => {
            setEditing(false);
            if (v !== row.title) onUpdateTitle(v);
          }}
          onCancel={() => setEditing(false)}
        />
      );
    }
    // 宿主开启「双击标题打开」时，可编辑行的单击延迟进入编辑，双击则取消编辑、打开行详情
    const dblOpen = !!(host.openRowOnTitleDoubleClick && onOpenRow && canWrite && onUpdateTitle);
    const cancelPendingEdit = () => {
      if (titleClickTimer.current) clearTimeout(titleClickTimer.current);
      titleClickTimer.current = null;
    };
    return (
      <div className="group/title flex min-w-0 items-center gap-1.5">
        <button
          type="button"
          data-row-title={row.id}
          onClick={() => {
            if (!(canWrite && onUpdateTitle)) return onOpenRow?.(row.id);
            if (!dblOpen) return setEditing(true);
            cancelPendingEdit();
            titleClickTimer.current = setTimeout(() => {
              titleClickTimer.current = null;
              setEditing(true);
            }, 220);
          }}
          onDoubleClick={
            dblOpen
              ? (e) => {
                  e.stopPropagation();
                  cancelPendingEdit();
                  onOpenRow!(row.id);
                }
              : undefined
          }
          title={dblOpen ? "单击编辑标题，双击打开详情" : undefined}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          {row.icon && <span className="shrink-0 text-sm leading-none">{row.icon}</span>}
          <span className={cn("truncate text-[13px] font-medium", row.title ? "text-ink" : "text-ink-3")}>
            {row.title || "无标题"}
          </span>
        </button>
        {onOpenRow && (
          <button
            type="button"
            data-row-open={row.id}
            onClick={(e) => {
              e.stopPropagation();
              cancelPendingEdit();
              onOpenRow(row.id);
            }}
            className="shrink-0 rounded border border-line bg-canvas px-1.5 py-0.5 text-[11px] text-ink-2 opacity-0 shadow-xs transition-opacity hover:bg-hover hover:text-ink group-hover/title:opacity-100 focus-visible:opacity-100"
          >
            打开
          </button>
        )}
      </div>
    );
  }

  // Checkbox cell (single click toggle)
  if (def.type === "checkbox") {
    const checked = val === true;
    return (
      <button
        type="button"
        disabled={!canWrite}
        onClick={() => canWrite && onUpdateProperty(def.id, !checked)}
        className={cn(
          "flex size-4 items-center justify-center rounded border transition-colors",
          checked ? "border-accent bg-accent text-white" : "border-line-strong bg-canvas hover:border-accent",
          !canWrite && "cursor-default opacity-70",
        )}
        aria-label={checked ? "取消勾选" : "勾选"}
      >
        {checked && <Check className="size-3 stroke-[2.5]" />}
      </button>
    );
  }

  // Read-only timestamps
  if (def.type === "created_time" || def.type === "updated_time") {
    const d = new Date(String(val ?? ""));
    const label = Number.isNaN(d.getTime()) ? "" : localDay(d);
    return <span className="font-mono text-[12px] tabular-nums text-ink-3">{label}</span>;
  }

  // 自动编号：只读的等宽序号牌
  if (def.type === "autonumber") {
    if (val === undefined) return <span className="text-xs text-ink-3">{compact ? "" : "—"}</span>;
    return (
      <span className="inline-flex items-center font-mono text-[12px] tabular-nums text-ink-3">
        {String(val)}
      </span>
    );
  }

  // 创建人：只读的成员牌
  if (def.type === "created_by") {
    const member = typeof val === "string" ? members.find((m) => m.id === val) : undefined;
    if (!member) return <span className="text-xs text-ink-3">{compact ? "" : "—"}</span>;
    return (
      <span className="inline-flex items-center gap-1.5">
        <Avatar name={member.name} color={member.avatarColor} size={18} />
        <span className="truncate text-xs text-ink">{member.name}</span>
      </span>
    );
  }

  // 查找引用：只读的引用值小牌（core 计算好的 row.lookups，每个引用值一块）
  if (def.type === "lookup") {
    const items = fieldLookupTexts(row, def);
    if (!items.length) return <span className="text-xs text-ink-3">{compact ? "" : "—"}</span>;
    return (
      <span className="flex flex-wrap items-center gap-1">
        {items.map((text, i) => (
          <span key={i} className="inline-flex items-center rounded bg-sidebar px-1.5 py-0.5 text-xs text-ink-2">
            {text}
          </span>
        ))}
      </span>
    );
  }

  // 消息来源：可点击的来源对话入口；宿主可接管渲染（如按查看者解析会话名 / 发送人、非成员不泄露）
  if (def.type === "im_source") {
    if (!row.imSource) return <span className="text-xs text-ink-3">{compact ? "" : ""}</span>;
    if (host.renderImSource) return <>{host.renderImSource(row, variant)}</>;
    return (
      <Link
        href={`/messages/${row.imSource.conversationId}`}
        onClick={(e) => e.stopPropagation()}
        className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 text-xs text-ink-2 transition-colors duration-instant hover:border-line-strong hover:text-ink"
      >
        <MessageSquareText className="size-3 text-ink-3" />
        查看来源对话
      </Link>
    );
  }

  // Read-only computed (formula & rollup)
  if (def.type === "formula" || def.type === "rollup") {
    const eff = effectiveFieldType(def);
    if (val === undefined) return <span className="text-xs text-ink-3">—</span>;
    if (eff === "checkbox") {
      return (
        <span className={cn("inline-flex items-center rounded px-1.5 py-0.5 text-xs", val ? "bg-tag-green text-tag-green-ink" : "bg-tag-gray text-ink-3")}>
          {val ? "是" : "否"}
        </span>
      );
    }
    if (eff === "date") {
      return <span className="font-mono text-[12px] tabular-nums text-ink-2">{displayDateCell(val)}</span>;
    }
    if (eff === "number" && typeof val === "number") {
      return <span className="font-mono text-xs text-ink">{val.toLocaleString("zh-CN", { maximumFractionDigits: 4 })}</span>;
    }
    return <span className="truncate text-xs text-ink">{String(val)}</span>;
  }

  // 任务附件与关联资料摘要列（sys_attachments）：只读徽标，无资料时留空，点击打开任务详情抽屉
  if (def.id === "sys_attachments") {
    const s = row.attachments;
    if (!s || s.total <= 0) return <span className="block min-h-[24px]" data-task-attachments-cell="empty" />;
    const parts = [
      s.images > 0 ? { key: "img", icon: <ImageIcon className="size-3 text-ink-3" />, count: s.images } : null,
      s.files > 0 ? { key: "file", icon: <FileIcon className="size-3 text-ink-3" />, count: s.files } : null,
      s.docs > 0 ? { key: "doc", icon: <FileText className="size-3 text-ink-3" />, count: s.docs } : null,
    ].filter((x): x is NonNullable<typeof x> => x !== null);
    return (
      <button
        type="button"
        data-task-attachments-cell={row.id}
        onClick={(e) => {
          e.stopPropagation();
          onOpenRow?.(row.id);
        }}
        title="点击查看任务附件与关联资料"
        className="inline-flex min-h-[24px] max-w-full items-center gap-1.5 rounded-[6px] border border-line bg-panel-soft px-1.5 py-0.5 text-xs text-ink-2 transition-colors duration-instant hover:border-line-strong hover:bg-hover hover:text-ink"
      >
        {parts.map((p, idx) => (
          <span key={p.key} className="inline-flex shrink-0 items-center gap-1">
            {idx > 0 && <span className="text-ink-4">·</span>}
            {p.icon}
            <span className="font-mono text-[11.5px] tabular-nums">{p.count}</span>
          </span>
        ))}
      </button>
    );
  }

  // Text / Number
  if (def.type === "text" || def.type === "number") {
    if (editing && canWrite) {
      return (
        <InlineTextInput
          initial={val !== undefined ? String(val) : ""}
          type={def.type === "number" ? "number" : "text"}
          onCommit={(raw) => {
            setEditing(false);
            const trimmed = raw.trim();
            if (!trimmed) {
              if (val !== undefined) onUpdateProperty(def.id, null);
              return;
            }
            if (def.type === "number") {
              const n = Number(trimmed);
              if (Number.isFinite(n) && n !== val) onUpdateProperty(def.id, n);
            } else if (trimmed !== val) {
              onUpdateProperty(def.id, trimmed);
            }
          }}
          onCancel={() => setEditing(false)}
        />
      );
    }
    if (def.type === "number" && typeof val === "number") {
      return (
        <button
          type="button"
          disabled={!canWrite}
          onClick={() => canWrite && setEditing(true)}
          className="flex min-h-[24px] w-full items-center justify-end font-mono text-xs text-ink"
        >
          {val.toLocaleString("zh-CN", { maximumFractionDigits: 6 })}
        </button>
      );
    }
    if (def.type === "text" && typeof val === "string") {
      // 文本只读态：其中的站内文档链接（/docs/<id>）渲染成飞书式智能文档胶囊（点胶囊预览，点其余位置进入编辑）
      return (
        <div
          role={canWrite ? "button" : undefined}
          tabIndex={canWrite ? 0 : undefined}
          onClick={() => canWrite && setEditing(true)}
          onKeyDown={(e) => {
            if (canWrite && (e.key === "Enter" || e.key === " ")) {
              e.preventDefault();
              setEditing(true);
            }
          }}
          className={cn("flex min-h-[24px] w-full min-w-0 items-center text-left text-xs text-ink", canWrite && "cursor-text")}
        >
          <TextWithDocLinks text={val} className={variant === "detail" ? undefined : "min-w-0 truncate whitespace-nowrap"} />
        </div>
      );
    }
    return (
      <button
        type="button"
        disabled={!canWrite}
        onClick={() => canWrite && setEditing(true)}
        className={cn("flex min-h-[24px] w-full items-center text-left text-xs", val ? "text-ink" : "text-ink-3")}
      >
        <span className="truncate">{val !== undefined ? String(val) : compact ? "" : "—"}</span>
      </button>
    );
  }

  // Date cell (supports start + optional end date)
  if (def.type === "date") {
    const parsed = parseDateCell(val);
    return (
      <PopoverCell
        open={editing}
        onOpenChange={(v) => canWrite && setEditing(v)}
        trigger={
          <span className={cn("block min-h-[24px] leading-6 font-mono text-[12px] tabular-nums", parsed ? "text-ink-2" : "text-ink-4")}>
            {parsed ? displayDateCell(val) : compact ? "" : "—"}
          </span>
        }
      >
        <DateRangeEditor
          initialStart={parsed?.start ?? ""}
          initialEnd={parsed?.end ?? ""}
          onSave={(next) => {
            setEditing(false);
            onUpdateProperty(def.id, next);
          }}
        />
      </PopoverCell>
    );
  }

  // Select / Multi-Select cell
  if (def.type === "select" || def.type === "multi_select") {
    const options = def.options ?? [];
    const selectedIds = def.type === "select" ? (typeof val === "string" ? [val] : []) : Array.isArray(val) ? val : [];
    const selectedOpts = selectedIds
      .map((id) => options.find((o) => o.id === id))
      .filter((x): x is NonNullable<typeof x> => !!x);

    return (
      <PopoverCell
        open={editing}
        onOpenChange={(v) => canWrite && setEditing(v)}
        trigger={
          <div className="flex min-h-[24px] flex-wrap items-center gap-1">
            {selectedOpts.length > 0 ? (
              selectedOpts.map((o) => <OptionPill key={o.id} name={o.name} color={o.color} />)
            ) : (
              <span className="text-xs text-ink-3">{compact ? "" : "—"}</span>
            )}
          </div>
        }
      >
        <div className="w-52 space-y-1 p-1.5">
          {def.type === "multi_select" && selectedOpts.length > 0 && (
            <div className="mb-1 flex flex-wrap gap-1 border-b border-line pb-1.5" data-selected-chips>
              {selectedOpts.map((o) => (
                <OptionPill
                  key={o.id}
                  name={o.name}
                  color={o.color}
                  onRemove={() => {
                    const next = selectedIds.filter((id) => id !== o.id);
                    onUpdateProperty(def.id, next.length ? next : null);
                  }}
                />
              ))}
            </div>
          )}
          {options.length === 0 && <div className="px-2 py-2 text-xs text-ink-3">暂无选项，请在列菜单中添加</div>}
          {options.map((opt) => {
            const active = selectedIds.includes(opt.id);
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  if (def.type === "select") {
                    onUpdateProperty(def.id, active ? null : opt.id);
                    setEditing(false);
                  } else {
                    const next = active ? selectedIds.filter((id) => id !== opt.id) : [...selectedIds, opt.id];
                    onUpdateProperty(def.id, next.length ? next : null);
                  }
                }}
                className="flex w-full items-center justify-between rounded px-2 py-1 text-left hover:bg-hover"
              >
                <OptionPill name={opt.name} color={opt.color} />
                {active && <Check className="size-3.5 text-accent" />}
              </button>
            );
          })}
          {selectedIds.length > 0 && (
            <button
              type="button"
              onClick={() => {
                onUpdateProperty(def.id, null);
                setEditing(false);
              }}
              className="mt-1 w-full rounded border-t border-line px-2 py-1 text-left text-xs text-ink-3 hover:bg-hover hover:text-ink"
            >
              清空选择
            </button>
          )}
        </div>
      </PopoverCell>
    );
  }

  // Person cell (OA space members)；多人模式写 string[]
  if (def.type === "person") {
    if (isMultiPersonField(def)) {
      return (
        <MultiPersonCell
          editing={editing}
          setEditing={setEditing}
          canWrite={canWrite}
          compact={compact}
          ids={personIds(row.properties[def.id])}
          members={members}
          onChange={(ids) => onUpdateProperty(def.id, ids.length ? ids : null)}
        />
      );
    }
    const member = typeof val === "string" ? members.find((m) => m.id === val) : undefined;
    return (
      <PopoverCell
        open={editing}
        onOpenChange={(v) => canWrite && setEditing(v)}
        trigger={
          <div className="flex min-h-[24px] items-center gap-1.5">
            {member ? (
              <>
                <Avatar name={member.name} color={member.avatarColor} size={18} />
                <span className="truncate text-xs text-ink">{member.name}</span>
              </>
            ) : (
              <span className="text-xs text-ink-3">{compact ? "" : "—"}</span>
            )}
          </div>
        }
      >
        <div className="max-h-60 w-52 overflow-y-auto p-1.5">
          {members.map((m) => {
            const active = val === m.id;
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => {
                  onUpdateProperty(def.id, active ? null : m.id);
                  setEditing(false);
                }}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-hover"
              >
                <Avatar name={m.name} color={m.avatarColor} size={18} />
                <span className="min-w-0 flex-1 truncate text-ink">{m.name}</span>
                {active && <Check className="size-3.5 text-accent" />}
              </button>
            );
          })}
          {member && (
            <button
              type="button"
              onClick={() => {
                onUpdateProperty(def.id, null);
                setEditing(false);
              }}
              className="mt-1 w-full border-t border-line px-2 py-1 text-left text-xs text-ink-3 hover:bg-hover hover:text-ink"
            >
              取消分配
            </button>
          )}
        </div>
      </PopoverCell>
    );
  }

  // Relation cell
  if (def.type === "relation") {
    const cell = row.relations?.[def.id];
    const linked = cell?.items ?? [];
    const targetDb = def.relation ? relatedDatabases[def.relation.databaseId] : undefined;
    const linkedIds = new Set(linked.map((x) => x.id));
    const chipCls = "inline-flex max-w-[160px] items-center gap-1 rounded border border-accent/25 bg-accent-soft/70 px-1.5 py-0.5 text-xs text-accent";
    const emptyLabel = host.relationEmptyLabel?.(def) ?? null;
    // server / base 模式下 relatedTables 为空：改用按需搜索的下拉选择器
    const serverPicker = !targetDb && !!host.searchRelationTargets;

    return (
      <PopoverCell
        open={editing}
        onOpenChange={(v) => canWrite && setEditing(v)}
        trigger={
          <div className="flex min-h-[24px] flex-wrap items-center gap-1">
            {linked.length > 0 ? (
              linked.map((item) => {
                const href = host.relationHref ? host.relationHref(def, item.id) : defaultRelationHref(def, item.id);
                const label = (
                  <>
                    {item.icon && <span className="shrink-0">{item.icon}</span>}
                    <span className="truncate">{item.title || "无标题"}</span>
                  </>
                );
                return href ? (
                  <Link key={item.id} href={href} data-relation-chip={item.id} onClick={(e) => e.stopPropagation()} className={cn(chipCls, "hover:bg-accent-soft")}>
                    {label}
                  </Link>
                ) : (
                  <span key={item.id} data-relation-chip={item.id} className={chipCls}>
                    {label}
                  </span>
                );
              })
            ) : (
              <span className="text-xs text-ink-3">{emptyLabel ?? (compact ? "" : "—")}</span>
            )}
          </div>
        }
      >
        {serverPicker ? (
          <ServerRelationPicker
            field={def}
            linked={linked}
            search={searchTargets}
            emptyLabel={emptyLabel}
            onChange={(change, close) => {
              if (close) setEditing(false);
              if (!isNoopChange(change)) onUpdateRelation(def.id, change.add, change.remove);
            }}
          />
        ) : (
          <RelationPicker
            targetDb={targetDb}
            linkedIds={linkedIds}
            onToggle={(targetRowId, isLinked) => {
              onUpdateRelation(def.id, isLinked ? [] : [targetRowId], isLinked ? [targetRowId] : []);
            }}
          />
        )}
      </PopoverCell>
    );
  }

  return null;
}

/** 多人人员字段：头像 + 姓名牌（可换行），弹出层里搜索、勾选切换、逐个移除 */
function MultiPersonCell({
  editing,
  setEditing,
  canWrite,
  compact,
  ids,
  members,
  onChange,
}: {
  editing: boolean;
  setEditing: (v: boolean) => void;
  canWrite: boolean;
  compact?: boolean;
  ids: string[];
  members: PersonOption[];
  onChange: (ids: string[]) => void;
}) {
  const [q, setQ] = useState("");
  const selected = ids.map((id) => members.find((m) => m.id === id)).filter((x): x is PersonOption => !!x);
  const needle = q.trim().toLowerCase();
  const filtered = members.filter((m) => !needle || m.name.toLowerCase().includes(needle));
  return (
    <PopoverCell
      open={editing}
      onOpenChange={(v) => {
        if (canWrite) {
          setEditing(v);
          if (!v) setQ("");
        }
      }}
      trigger={
        <div className="flex min-h-[24px] flex-wrap items-center gap-1">
          {selected.length > 0 ? (
            selected.map((m) => (
              <span key={m.id} className="inline-flex items-center gap-1 rounded bg-sidebar px-1 py-0.5">
                <Avatar name={m.name} color={m.avatarColor} size={16} />
                <span className="truncate text-xs text-ink">{m.name}</span>
              </span>
            ))
          ) : (
            <span className="text-xs text-ink-3">{compact ? "" : "—"}</span>
          )}
        </div>
      }
    >
      <div className="w-56 p-1.5">
        {selected.length > 0 && (
          <div className="mb-1 flex flex-wrap gap-1 border-b border-line pb-1.5" data-selected-chips>
            {selected.map((m) => (
              <span key={m.id} className="inline-flex max-w-full items-center gap-1 rounded bg-sidebar px-1 py-0.5 text-xs">
                <Avatar name={m.name} color={m.avatarColor} size={14} />
                <span className="min-w-0 truncate text-ink">{m.name}</span>
                <ChipRemoveButton label={`移除${m.name}`} onRemove={() => onChange(ids.filter((id) => id !== m.id))} />
              </span>
            ))}
          </div>
        )}
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索成员..."
          className="mb-1 h-7 w-full rounded border border-line px-2 text-xs outline-none focus:border-accent"
        />
        <div className="max-h-52 overflow-y-auto">
          {filtered.map((m) => {
            const active = ids.includes(m.id);
            return (
              <button
                key={m.id}
                type="button"
                onClick={() => onChange(active ? ids.filter((id) => id !== m.id) : [...ids, m.id])}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-xs hover:bg-hover"
              >
                <Avatar name={m.name} color={m.avatarColor} size={18} />
                <span className="min-w-0 flex-1 truncate text-ink">{m.name}</span>
                {active && <Check className="size-3.5 text-accent" />}
              </button>
            );
          })}
          {filtered.length === 0 && <div className="py-3 text-center text-xs text-ink-3">没有匹配的成员</div>}
        </div>
      </div>
    </PopoverCell>
  );
}

function InlineTextInput({
  initial,
  type = "text",
  placeholder,
  onCommit,
  onCancel,
}: {
  initial: string;
  type?: "text" | "number";
  placeholder?: string;
  onCommit: (v: string) => void;
  onCancel: () => void;
}) {
  const [val, setVal] = useState(initial);
  return (
    <input
      autoFocus
      type={type}
      value={val}
      placeholder={placeholder}
      onChange={(e) => setVal(e.target.value)}
      onBlur={() => onCommit(val)}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          onCommit(val);
        }
        if (e.key === "Escape") {
          e.preventDefault();
          onCancel();
        }
      }}
      className="h-6 w-full rounded border border-accent bg-canvas px-1.5 text-xs text-ink outline-none ring-2 ring-accent/15"
    />
  );
}

/** 单元格的下拉面板挂在页面最外层：不会被表格的滚动区裁掉，下方放不下时向上展开 */
function PopoverCell({
  open,
  onOpenChange,
  trigger,
  children,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  trigger: ReactNode;
  children: ReactNode;
}) {
  const triggerRef = useRef<HTMLDivElement>(null);
  return (
    <div className="relative w-full">
      <div
        ref={triggerRef}
        role="button"
        tabIndex={0}
        onClick={() => onOpenChange(!open)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onOpenChange(!open);
          }
        }}
        className="w-full cursor-pointer rounded px-0.5 hover:bg-hover/60"
      >
        {trigger}
      </div>
      {open && (
        <Popover open onOpenChange={onOpenChange}>
          {/* 点别处只关掉面板，不触发底下的东西 */}
          <div className="fixed inset-0 z-30" onClick={() => onOpenChange(false)} />
          <PopoverAnchor className="pointer-events-none absolute inset-0" />
          <PopoverContent
            className="p-0"
            collisionPadding={8}
            onInteractOutside={(e) => e.preventDefault()}
            onOpenAutoFocus={keepSoftKeyboardClosed}
            onCloseAutoFocus={(e) => {
              e.preventDefault();
              triggerRef.current?.focus({ preventScroll: true });
            }}
          >
            {children}
          </PopoverContent>
        </Popover>
      )}
    </div>
  );
}

function DateRangeEditor({
  initialStart,
  initialEnd,
  onSave,
}: {
  initialStart: string;
  initialEnd: string;
  onSave: (value: string | null) => void;
}) {
  const [start, setStart] = useState(initialStart);
  const [hasEnd, setHasEnd] = useState(Boolean(initialEnd));
  const [end, setEnd] = useState(initialEnd);

  return (
    <div className="w-60 space-y-2 p-2.5 text-xs">
      <div>
        <label className="mb-1 block text-[11px] text-ink-3">开始日期</label>
        <input
          type="date"
          value={start}
          onChange={(e) => setStart(e.target.value)}
          className="h-7 w-full rounded border border-line px-2 text-xs text-ink outline-none focus:border-accent"
        />
      </div>
      <label className="flex items-center gap-1.5 text-ink-2">
        <input
          type="checkbox"
          checked={hasEnd}
          onChange={(e) => {
            setHasEnd(e.target.checked);
            if (!e.target.checked) setEnd("");
          }}
        />
        包含结束日期
      </label>
      {hasEnd && (
        <div>
          <label className="mb-1 block text-[11px] text-ink-3">结束日期</label>
          <input
            type="date"
            value={end}
            onChange={(e) => setEnd(e.target.value)}
            className="h-7 w-full rounded border border-line px-2 text-xs text-ink outline-none focus:border-accent"
          />
        </div>
      )}
      <div className="flex items-center justify-between pt-1">
        <button
          type="button"
          onClick={() => onSave(null)}
          className="rounded px-2 py-1 text-ink-3 hover:bg-hover hover:text-ink"
        >
          清空
        </button>
        <div className="flex gap-1">
          <button
            type="button"
            onClick={() => {
              const t = localDay(new Date());
              setStart(t);
              onSave(hasEnd && end ? formatDateCell(t, end) : t);
            }}
            className="rounded border border-line px-2 py-1 text-ink-2 hover:bg-hover"
          >
            今天
          </button>
          <button
            type="button"
            onClick={() => onSave(start ? formatDateCell(start, hasEnd ? end : null) : null)}
            className="rounded bg-accent px-2.5 py-1 font-medium text-white hover:opacity-90"
          >
            确定
          </button>
        </div>
      </div>
    </div>
  );
}

function RelationPicker({
  targetDb,
  linkedIds,
  onToggle,
}: {
  targetDb?: TargetDatabaseSummary;
  linkedIds: ReadonlySet<string>;
  onToggle: (rowId: string, currentlyLinked: boolean) => void;
}) {
  const [q, setQ] = useState("");
  if (!targetDb) {
    return <div className="w-56 p-3 text-xs text-ink-3">关联的目标表格不可访问或已删除</div>;
  }
  const needle = q.trim().toLowerCase();
  const filtered = targetDb.rows.filter((r) => !needle || (r.title || "无标题").toLowerCase().includes(needle));
  return (
    <div className="w-64 p-2">
      <div className="mb-1.5 flex items-center justify-between text-[11px] text-ink-3">
        <span className="truncate">关联：{targetDb.title || "未命名表格"}</span>
        <span>{linkedIds.size} 已选</span>
      </div>
      <input
        value={q}
        onChange={(e) => setQ(e.target.value)}
        placeholder="搜索记录..."
        className="mb-1.5 h-7 w-full rounded border border-line px-2 text-xs outline-none focus:border-accent"
      />
      <div className="max-h-52 space-y-0.5 overflow-y-auto">
        {filtered.length === 0 ? (
          <div className="py-3 text-center text-xs text-ink-3">没有匹配的记录</div>
        ) : (
          filtered.map((r) => {
            const active = linkedIds.has(r.id);
            return (
              <button
                key={r.id}
                type="button"
                onClick={() => onToggle(r.id, active)}
                className="flex w-full items-center gap-1.5 rounded px-2 py-1 text-left text-xs hover:bg-hover"
              >
                <span className="shrink-0">{r.icon || "📄"}</span>
                <span className="min-w-0 flex-1 truncate text-ink">{r.title || "无标题"}</span>
                {active ? <Check className="size-3.5 text-accent" /> : <Plus className="size-3 text-ink-3" />}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
