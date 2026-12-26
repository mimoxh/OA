"use client";

import { useState, type MouseEvent, type ReactNode } from "react";
import { Copy, Download, ExternalLink, Eye, FileText, Link2, Lock, Pencil, Plus, Trash2 } from "lucide-react";
import { DocPickerPopover } from "@/components/base/doc-picker";
import { DocKindIcon, DocPeekPanel, docKindLabel, useDocSummary } from "@/components/docs/doc-peek-panel";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { docHref, parseLinkValue, splitDocLinks } from "@/lib/base/core/doc-link";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import type { BaseCellProps } from "./types";

export type DocLinkCellValue = string | null;
export type DocLinkCellProps = BaseCellProps<DocLinkCellValue>;

/** 正文里的链接胶囊（云文档、任务附件）共用的外形 */
export const LINK_CHIP = "inline-flex max-w-full min-w-0 items-center gap-1 rounded-md border px-1.5 py-px align-middle text-[13px] leading-5";

const absoluteUrl = (href: string) => (typeof window !== "undefined" ? `${window.location.origin}${href}` : href);

export type DocLinkChipProps = {
  docId: string;
  /** 只读：右键菜单里不出现「修改 / 清除」 */
  readOnly?: boolean;
  /** 自定义「页内预览」的打开方式；不传时由胶囊自己挂载快速预览抽屉 */
  onPeekDoc?: (docId: string) => void;
  onEdit?: () => void;
  onClear?: () => void;
  className?: string;
};

/**
 * 云文档智能链接胶囊：按当前查看者的权限显示格式图标与实时标题；
 * 没有权限时只显示「无权限访问的文档」，文档已删除时显示「文档已删除」，都不带文档信息。
 * 左键打开页内快速预览（Ctrl / ⌘ / Shift / 中键仍按普通链接在新标签页打开），右键出菜单。
 */
export function DocLinkChip({ docId, readOnly = true, onPeekDoc, onEdit, onClear, className }: DocLinkChipProps) {
  const summary = useDocSummary(docId);
  const [peekOpen, setPeekOpen] = useState(false);
  const href = docHref(docId);
  const ok = summary.status === "ok" ? summary : null;
  const denied = summary.status === "forbidden" || summary.status === "not_found";

  const peek = () => {
    if (onPeekDoc) onPeekDoc(docId);
    else setPeekOpen(true);
  };

  const getItems = (): ActionMenuItem[] => {
    const editItems: ActionMenuItem[] =
      readOnly || (!onEdit && !onClear)
        ? []
        : [
            { kind: "separator", key: "sep-edit" },
            { key: "edit", label: "修改单元格", icon: <Pencil />, hidden: !onEdit, onSelect: onEdit },
            { key: "clear", label: "清除单元格", icon: <Trash2 />, danger: true, hidden: !onClear, onSelect: onClear },
          ];
    return [
      { key: "peek", label: "页内快速预览", icon: <Eye />, hidden: denied, onSelect: peek },
      { key: "open", label: "在新标签页打开", icon: <ExternalLink />, hidden: denied, href, external: true },
      { key: "download", label: "下载原文件", icon: <Download />, hidden: !(ok?.kind === "file" && ok.fileMeta), href: ok?.fileMeta?.downloadUrl, external: true },
      { key: "copy", label: "复制文档链接", icon: <Copy />, onSelect: () => void copyWithToast(absoluteUrl(href), "已复制文档链接") },
      ...editItems,
    ];
  };

  const stop = (e: MouseEvent) => e.stopPropagation();
  let chip: ReactNode;
  if (summary.status === "forbidden") {
    chip = (
      <span className={cn(LINK_CHIP, "cursor-default border-line bg-hover text-ink-3", className)} data-doc-chip="forbidden" title="这篇文档在你无权访问的空间里" onClick={stop}>
        <Lock className="size-3.5 shrink-0" />
        <span className="truncate">无权限访问的文档</span>
      </span>
    );
  } else if (summary.status === "not_found") {
    chip = (
      <span className={cn(LINK_CHIP, "cursor-default border-line bg-hover/60 text-ink-3", className)} data-doc-chip="not_found" title="文档已被移入回收站或不存在" onClick={stop}>
        <FileText className="size-3.5 shrink-0 opacity-70" />
        <span className="truncate line-through decoration-ink-3/60">文档已删除</span>
      </span>
    );
  } else {
    chip = (
      <a
        href={href}
        data-doc-chip={summary.status}
        data-doc-id={docId}
        title={ok ? `${ok.title}（${docKindLabel(ok)} · ${ok.spaceName}）` : undefined}
        className={cn(LINK_CHIP, "border-line bg-canvas text-ink hover:border-accent/40 hover:bg-accent/5", className)}
        onClick={(e) => {
          e.stopPropagation();
          if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          peek();
        }}
        onDoubleClick={stop}
      >
        {ok ? <DocKindIcon doc={ok} className="size-3.5" /> : <FileText className="size-3.5 shrink-0 text-ink-3" />}
        <span className={cn("truncate", !ok && "text-ink-3")}>{ok ? ok.title : summary.status === "loading" ? "加载中…" : "云文档"}</span>
      </a>
    );
  }

  return (
    <>
      <ContextMenuArea asChild getItems={getItems} options={{ selectionPolicy: "ignore" }}>
        {chip}
      </ContextMenuArea>
      {!onPeekDoc && peekOpen && <DocPeekPanel docId={docId} open={peekOpen} onOpenChange={setPeekOpen} />}
    </>
  );
}

/** 把含站内文档链接（/docs/<id>）的纯文本渲染成「文字 + 智能胶囊」；其余文字原样显示 */
export function TextWithDocLinks({ text, onPeekDoc, className }: { text: string | null | undefined; onPeekDoc?: (docId: string) => void; className?: string }) {
  const segments = splitDocLinks(text);
  if (!segments.length) return null;
  return (
    <span className={cn("whitespace-pre-wrap break-words", className)}>
      {segments.map((s, i) => (s.type === "doc" ? <DocLinkChip key={i} docId={s.docId} onPeekDoc={onPeekDoc} className="mx-0.5" /> : <span key={i}>{s.text}</span>))}
    </span>
  );
}

/**
 * 链接单元格：站内云文档链接渲染成智能胶囊，普通网址渲染成外链，不安全的地址只当文字。
 * 可编辑时点「添加 / 修改」或双击唤起二合一选择器（搜索云文档或填写网址）。
 */
export function DocLinkCell({ value, editable, onChange, variant, onPeekDoc }: DocLinkCellProps & { onPeekDoc?: (docId: string) => void }) {
  const [picking, setPicking] = useState(false);
  const link = parseLinkValue(value);
  const canEdit = editable && !!onChange;

  if (link.kind === "empty" && !canEdit) return null;

  const openPicker = () => setPicking(true);
  let body: ReactNode;
  if (link.kind === "empty") {
    body = (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          openPicker();
        }}
        className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[13px] text-ink-3 hover:bg-hover hover:text-ink"
        data-doc-link-add
      >
        <Plus className="size-3.5" />
        添加文档或链接
      </button>
    );
  } else if (link.kind === "doc") {
    body = <DocLinkChip docId={link.docId} readOnly={!canEdit} onPeekDoc={onPeekDoc} onEdit={openPicker} onClear={() => void onChange?.("")} />;
  } else if (link.kind === "url") {
    body = (
      <a
        href={link.href}
        className="inline-flex min-w-0 max-w-full items-center gap-1 text-sm text-accent hover:underline"
        onClick={(e) => e.stopPropagation()}
        {...(link.external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      >
        {link.external ? <ExternalLink className="size-3.5 shrink-0" /> : <Link2 className="size-3.5 shrink-0" />}
        <span className="truncate">{link.href}</span>
      </a>
    );
  } else {
    body = <span className="truncate text-sm">{link.text}</span>;
  }

  if (!canEdit) return body;

  return (
    <DocPickerPopover open={picking} onOpenChange={setPicking} value={value} onChange={(next) => void onChange?.(next)}>
      <span
        className={cn("group/doclink inline-flex min-w-0 max-w-full items-center gap-1", variant === "detail" && "flex-wrap")}
        onDoubleClick={(e) => {
          e.stopPropagation();
          openPicker();
        }}
        data-doc-link-cell
      >
        {body}
        {link.kind !== "empty" && (
          <button
            type="button"
            aria-label="修改链接"
            title="修改链接"
            onClick={(e) => {
              e.stopPropagation();
              openPicker();
            }}
            className="inline-flex size-5 shrink-0 items-center justify-center rounded text-ink-3 opacity-0 hover:bg-hover hover:text-ink focus-visible:opacity-100 group-hover/doclink:opacity-100 max-md:opacity-100"
            data-doc-link-edit
          >
            <Pencil className="size-3" />
          </button>
        )}
      </span>
    </DocPickerPopover>
  );
}

export default DocLinkCell;
