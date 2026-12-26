"use client";

import type { MouseEvent as ReactMouseEvent } from "react";
import Link from "next/link";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { ExternalLink, Link2, Palette, Trash2, X } from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import { IconButton } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { WhiteboardViewNode } from "@/lib/docs/schema";
import { isWhiteboardDocumentId } from "@/lib/docs/whiteboard/content";
import { WhiteboardWorkspace } from "../whiteboard/whiteboard-workspace";
import { buildEditorEmbedMenuItems } from "./editor-menu-helpers";

function WhiteboardViewBlock({ node, editor, deleteNode }: NodeViewProps) {
  const boardId: unknown = node.attrs.boardId;
  if (!isWhiteboardDocumentId(boardId)) {
    return <NodeViewWrapper className="my-4 rounded-md border border-line p-4 text-sm text-ink-3">
      白板引用无效
    </NodeViewWrapper>;
  }

  const handleEmbedContextMenu = (e: ReactMouseEvent<HTMLDivElement>) => {
    if (!editor.isEditable || e.shiftKey) return;
    const sel = typeof window !== "undefined" ? window.getSelection() : null;
    if (sel && !sel.isCollapsed) return;
    if (shouldBypassContextMenu(e, { allowInsideEditable: false, selectionPolicy: "native" })) return;
    const items = buildEditorEmbedMenuItems(
      { kind: "whiteboard-view", editable: editor.isEditable },
      {
        onOpenPrimary: () => window.open(`/docs/${boardId}`, "_blank", "noopener,noreferrer"),
        onCopyLink: () => {
          void copyWithToast(`${location.origin}/docs/${boardId}`, "链接已复制");
        },
        onDelete: () => deleteNode(),
      },
      { primary: <ExternalLink />, copyLink: <Link2 />, delete: <Trash2 /> },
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
      className="not-prose my-4 rounded-xl border border-line bg-canvas p-3"
      contentEditable={false}
      data-type="whiteboard-view"
      onContextMenu={handleEmbedContextMenu}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 pb-2 text-xs text-ink-2">
        <span className="inline-flex items-center gap-1.5 font-medium"><Palette className="size-4 text-accent" />白板</span>
        <div className="flex items-center gap-2">
          <Link href={`/docs/${boardId}`} prefetch={false} className="flex items-center gap-1 hover:text-accent">
            打开白板 <ExternalLink className="size-3.5" />
          </Link>
          {editor.isEditable && (
            <IconButton title="移除嵌入白板" aria-label="移除嵌入白板" onClick={deleteNode}><X className="size-4" /></IconButton>
          )}
        </div>
      </div>
      <WhiteboardWorkspace boardId={boardId} compact readOnly={!editor.isEditable} />
    </NodeViewWrapper>
  );
}

export const WhiteboardViewExtension = WhiteboardViewNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(WhiteboardViewBlock, { stopEvent: () => true });
  },
});
