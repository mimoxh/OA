"use client";

import "./editor.css";
import { useCallback, useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { useRouter } from "next/navigation";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import type { Range } from "@tiptap/core";
import { CellSelection } from "@tiptap/pm/tables";
import { Placeholder } from "@tiptap/extensions";
import Collaboration from "@tiptap/extension-collaboration";
import CollaborationCaret from "@tiptap/extension-collaboration-caret";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import type * as Y from "yjs";
import {
  ArrowDown,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  Combine,
  Heading,
  Minus,
  Trash2,
} from "lucide-react";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { COLLAB_FIELD, createSchemaExtensions } from "@/lib/docs/schema";
import { SlashCommand, buildSlashItems, mentionSuggestion, type MentionItem } from "./suggestion";
import { WikiLinkSuggestion } from "./wikilink-suggestion";
import { BubbleToolbar, TableToolbar } from "./toolbars";
import { InlineAiPanel, type InlineAiRequest } from "./inline-ai";
import { FileAttachmentView } from "./file-attachment";
import { DatabaseViewExtension } from "./database-view-node";
import { WhiteboardViewExtension } from "./whiteboard-view-node";
import {
  buildEditorTableMenuItems,
  classifyEditorContextTarget,
  runEditorTableCommand,
} from "./editor-menu-helpers";

const TABLE_MENU_ICONS = {
  addRowBefore: <ArrowUp />,
  addRowAfter: <ArrowDown />,
  addColumnBefore: <ArrowLeft />,
  addColumnAfter: <ArrowRight />,
  mergeOrSplit: <Combine />,
  toggleHeaderRow: <Heading />,
  deleteRow: <Minus />,
  deleteColumn: <Minus />,
  deleteTable: <Trash2 />,
};

export type EditorCallbacks = {
  onCommentClick: (id: string) => void;
  onAddComment: (sel: { from: number; to: number; quote: string }) => void;
  onLinkPage: (range: Range) => void;
  onCreateDatabase: (range: Range) => void;
  onLinkDatabase: (range: Range) => void;
  onEmbedWhiteboard: (range: Range) => void;
  onImage: (range: Range) => void;
  onFile: (range: Range) => void;
  onFiles: (files: File[], pos: number | null) => void;
  onMention: (userId: string) => void;
  onQuickCreatePage: (title: string) => Promise<{ id: string; title: string } | null>;
};

/** 处理编辑器内链接点击：站内文档链接直接跳转，外链需 Ctrl/⌘ + 点击（只读时直接打开） */
export function useLinkClick() {
  const router = useRouter();
  return (event: MouseEvent, editable: boolean) => {
    const a = (event.target as HTMLElement).closest("a[href]");
    if (!a) return false;
    const href = a.getAttribute("href") ?? "";
    if (href.startsWith("/api/")) {
      event.preventDefault();
      window.open(href, "_blank", "noopener,noreferrer");
      return true;
    }
    if (href.startsWith("/")) {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) window.open(href, "_blank");
      else router.push(href);
      return true;
    }
    if (event.ctrlKey || event.metaKey || !editable) {
      event.preventDefault();
      window.open(href, "_blank", "noopener,noreferrer");
      return true;
    }
    return false;
  };
}

export function CollabEditor({
  docId,
  provider,
  ydoc,
  user,
  editable,
  members,
  callbacks,
  onReady,
}: {
  docId: string;
  provider: HocuspocusProvider;
  ydoc: Y.Doc;
  user: { id: string; name: string; color: string };
  editable: boolean;
  members: MentionItem[];
  callbacks: EditorCallbacks;
  onReady: (editor: Editor | null) => void;
}) {
  const cb = useRef(callbacks);
  const [aiReq, setAiReq] = useState<InlineAiRequest | null>(null);
  const closeAi = useCallback(() => setAiReq(null), []);
  const linkClick = useLinkClick();
  const linkRef = useRef(linkClick);
  useEffect(() => {
    cb.current = callbacks;
    linkRef.current = linkClick;
  });

  const editor = useEditor(
    {
      immediatelyRender: false,
      editable,
      extensions: [
        ...createSchemaExtensions({
          mention: { suggestion: mentionSuggestion(() => members, (id) => callbacks.onMention(id)) },
        }).map((e) =>
          e.name === "fileAttachment"
            ? FileAttachmentView
            : e.name === "databaseView"
              ? DatabaseViewExtension
              : e.name === "whiteboardView"
                ? WhiteboardViewExtension
                : e,
        ),
        Placeholder.configure({
          placeholder: ({ node }) => (node.type.name === "heading" ? `标题 ${node.attrs.level}` : "输入 / 唤出命令，[[ 链接页面，@ 提及成员"),
        }),
        Collaboration.configure({ document: ydoc, field: COLLAB_FIELD }),
        CollaborationCaret.configure({ provider, user: { id: user.id, name: user.name, color: user.color } }),
        SlashCommand.configure({
          items: () =>
            buildSlashItems({
              onImage: (r) => callbacks.onImage(r),
              onFile: (r) => callbacks.onFile(r),
              onLinkPage: (r) => callbacks.onLinkPage(r),
              onCreateDatabase: (r) => callbacks.onCreateDatabase(r),
              onLinkDatabase: (r) => callbacks.onLinkDatabase(r),
              onEmbedWhiteboard: (r) => callbacks.onEmbedWhiteboard(r),
            }),
        }),
        WikiLinkSuggestion.configure({
          docId,
          onQuickCreate: (title) => callbacks.onQuickCreatePage(title),
        }),
      ],
      editorProps: {
        attributes: { class: "doc-prose", spellcheck: "false" },
        handleClick: (view, _pos, event) => {
          const c = (event.target as HTMLElement).closest("[data-comment-id]");
          if (c) cb.current.onCommentClick(c.getAttribute("data-comment-id")!);
          return linkRef.current(event, view.editable);
        },
        handlePaste: (view, event) => {
          const files = [...(event.clipboardData?.files ?? [])];
          if (!files.length || !view.editable) return false;
          event.preventDefault();
          cb.current.onFiles(files, null);
          return true;
        },
        handleDrop: (view, event) => {
          const files = [...(event.dataTransfer?.files ?? [])];
          if (!files.length || !view.editable) return false;
          event.preventDefault();
          const pos = view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos ?? null;
          cb.current.onFiles(files, pos);
          return true;
        },
      },
    },
    [provider, ydoc],
  );

  useEffect(() => {
    if (editor && editor.isEditable !== editable) editor.setEditable(editable);
  }, [editor, editable]);

  useEffect(() => {
    onReady(editor);
    return () => onReady(null);
  }, [editor, onReady]);

  const handleEditorContextMenu = useCallback(
    (event: ReactMouseEvent<HTMLDivElement>) => {
      if (!editor || !editable || event.shiftKey) return;
      const domSel = typeof window !== "undefined" ? window.getSelection() : null;
      const hasDomSelection = !!domSel && !domSel.isCollapsed;
      const hasPmTextSelection =
        !editor.state.selection.empty && !(editor.state.selection instanceof CellSelection);
      if (hasDomSelection || hasPmTextSelection) return;
      if (
        shouldBypassContextMenu(event, {
          disabled: !editable,
          allowInsideEditable: true,
          selectionPolicy: "native",
        })
      ) {
        return;
      }

      const target =
        event.target instanceof HTMLElement
          ? event.target
          : ((event.target as Node | null)?.parentElement ?? null);
      const kind = classifyEditorContextTarget({
        editable,
        shiftKey: event.shiftKey,
        hasTextSelection: hasDomSelection || hasPmTextSelection,
        target,
      });
      // 普通段落等非定向节点：直接返回，100% 放行原生右键菜单
      if (kind !== "table-cell") return;

      // 将光标定位至右击的单元格（保留多格 CellSelection 以便合并单元格）
      if (!(editor.state.selection instanceof CellSelection)) {
        const coords = editor.view.posAtCoords({ left: event.clientX, top: event.clientY });
        if (coords) {
          editor.commands.setTextSelection(coords.pos);
        } else {
          const cellEl = target?.closest("td, th");
          if (cellEl) {
            try {
              const pos = editor.view.posAtDOM(cellEl, 0);
              editor.commands.setTextSelection(pos);
            } catch {}
          }
        }
      }

      const items = buildEditorTableMenuItems(
        (cmd) => {
          runEditorTableCommand(editor, cmd);
        },
        TABLE_MENU_ICONS,
      );
      const opened = openGlobalContextMenu({
        x: event.clientX,
        y: event.clientY,
        items,
        contentClassName: "w-48",
        preventCloseAutoFocus: true,
      });
      if (opened) {
        event.preventDefault();
        event.stopPropagation();
      }
    },
    [editor, editable],
  );

  if (!editor) return null;
  return (
    <>
      <div onContextMenu={handleEditorContextMenu}>
        <EditorContent editor={editor} />
      </div>
      <BubbleToolbar editor={editor} onComment={(sel) => cb.current.onAddComment(sel)} onAi={(sel) => setAiReq({ ...sel, key: Date.now() })} />
      {editable && <TableToolbar editor={editor} />}
      {aiReq && <InlineAiPanel key={aiReq.key} editor={editor} docId={docId} request={aiReq} editable={editable} onClose={closeAi} />}
    </>
  );
}
