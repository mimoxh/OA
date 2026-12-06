"use client";

import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { Download, Eye, Link2, Trash2 } from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { FileAttachment } from "@/lib/docs/schema";
import { FilePreviewDialog, filePreviewMode } from "@/components/file-preview/file-preview-dialog";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { buildEditorEmbedMenuItems } from "./editor-menu-helpers";

function formatSize(n: number) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

const actionClass =
  "rounded px-1.5 py-0.5 text-xs text-ink-2 hover:bg-hover hover:text-ink pointer-coarse:px-2.5 pointer-coarse:py-2";

function FileAttachmentCard({ node, editor, deleteNode }: NodeViewProps) {
  const { id, fileName, mediaType, size } = node.attrs as { id: string; fileName: string; mediaType: string; size: number };
  const name = fileName || "附件";
  const url = `/api/docs/attachments/${id}`;
  const downloadHref = `${url}?download=1`;
  // 电脑和手机都在页内预览（手机全屏、电脑居中弹窗），不再依赖浏览器新标签页
  const mode = filePreviewMode({ fileName: name, mimeType: mediaType, size: Number(size) || undefined });
  const [preview, setPreview] = useState(false);

  const handleContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!editor.isEditable || e.shiftKey) return;
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (sel && !sel.isCollapsed) return;
    if (shouldBypassContextMenu(e, { allowInsideEditable: true, selectionPolicy: "native" })) return;
    const items = buildEditorEmbedMenuItems(
      { kind: "file-attachment", editable: editor.isEditable },
      {
        onOpenPrimary: () => window.open(downloadHref, "_blank", "noopener,noreferrer"),
        onCopyLink: () => {
          void copyWithToast(`${location.origin}${url}`, "附件链接已复制");
        },
        onDelete: () => deleteNode(),
      },
      {
        primary: <Download />,
        copyLink: <Link2 />,
        delete: <Trash2 />,
      },
    );
    const opened = openGlobalContextMenu({
      x: e.clientX,
      y: e.clientY,
      items,
      contentClassName: "w-48",
      preventCloseAutoFocus: true,
    });
    if (opened) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  return (
    <NodeViewWrapper
      className="doc-attachment"
      data-type="file-attachment"
      data-file-attachment={id}
      onContextMenu={handleContextMenu}
    >
      <span className="doc-attachment-icon">
        <FileKindIcon fileName={name} mimeType={mediaType} className="size-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-ink">{name}</span>
        <span className="block text-[11px] text-ink-3">{formatSize(Number(size) || 0)}</span>
      </span>
      {mode !== "download" && (
        <button
          type="button"
          className={actionClass}
          data-attachment-preview={mode}
          onClick={(e) => {
            e.stopPropagation();
            setPreview(true);
          }}
        >
          <Eye className="mr-0.5 inline size-3.5" />
          预览
        </button>
      )}
      <a className={actionClass} href={downloadHref} onClick={(e) => e.stopPropagation()}>
        <Download className="mr-0.5 inline size-3.5" />
        下载
      </a>
      {preview && (
        <FilePreviewDialog
          open
          onOpenChange={setPreview}
          file={{ url, fileName: name, mimeType: mediaType, size: Number(size) || undefined, downloadHref }}
        />
      )}
    </NodeViewWrapper>
  );
}

/** fileAttachment 节点的 React 渲染版（仅客户端编辑器使用；schema 本体在 lib/docs/schema） */
export const FileAttachmentView = FileAttachment.extend({
  addNodeView() {
    return ReactNodeViewRenderer(FileAttachmentCard);
  },
});
