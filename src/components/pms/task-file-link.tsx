"use client";

import { isValidElement, useState, type ReactNode } from "react";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { FilePreviewDialog, filePreviewMode } from "@/components/file-preview/file-preview-dialog";
import { LINK_CHIP } from "@/components/ui/link-chip";
import { cn } from "@/lib/utils";

/** 链接文字的纯文本：解析时可能被拆成几段，或因为文件名里的星号带上强调 */
const plainText = (node: ReactNode): string =>
  typeof node === "string" ? node : Array.isArray(node) ? node.map(plainText).join("") : isValidElement<{ children?: ReactNode }>(node) ? plainText(node.props.children) : "";

/**
 * 任务附件的链接（评论、聊天消息、AI 回执卡）：显示成文件卡，左键在页内预览，不能预览的格式直接下载；
 * Ctrl / ⌘ / Shift 点击仍按普通链接在新标签页打开。href 是 taskAttachmentFileUrl 给出的地址，链接文字是文件名。
 */
export function TaskFileLink({ href, className, children }: { href: string; className?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const fileName = plainText(children);
  // 只写了网址、没写文件名：看不出格式，交给浏览器打开
  if (!fileName || /^(?:https?:|\/)/i.test(fileName)) {
    return (
      <a href={href} target="_blank" rel="noopener noreferrer" className={className}>
        {children}
      </a>
    );
  }
  const downloadHref = `${href}?download=1`;
  const downloadOnly = filePreviewMode({ fileName }) === "download";
  return (
    <>
      <a
        href={downloadOnly ? downloadHref : href}
        download={downloadOnly ? fileName : undefined}
        title={fileName}
        data-task-file-link={fileName}
        className={cn(LINK_CHIP, "mx-0.5 border-line bg-canvas text-ink hover:border-accent/40 hover:bg-accent/5")}
        onClick={(e) => {
          e.stopPropagation();
          if (downloadOnly || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
          e.preventDefault();
          setOpen(true);
        }}
      >
        <FileKindIcon fileName={fileName} className="size-3.5 shrink-0 text-ink-3" />
        <span className="truncate">{fileName}</span>
      </a>
      {open && <FilePreviewDialog open onOpenChange={setOpen} file={{ url: href, downloadHref, fileName }} />}
    </>
  );
}
