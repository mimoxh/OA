"use client";

import { useState, type ReactNode } from "react";
import { useEditorState, type Editor } from "@tiptap/react";
import { BubbleMenu } from "@tiptap/react/menus";
import { NodeSelection } from "@tiptap/pm/state";
import { CellSelection } from "@tiptap/pm/tables";
import { Bold, Check, ChevronDown, Code, Highlighter, Italic, Link2, MessageSquarePlus, Sparkles, Strikethrough, Trash2, Underline, Unlink } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { INLINE_AI_ACTIONS, INLINE_AI_MAX_INPUT, type InlineAiAction } from "@/lib/ai/shared";
import { selectionText } from "./inline-ai";
import { EDITOR_TABLE_COMMANDS, runEditorTableCommand } from "./editor-menu-helpers";

function Btn({ active, onClick, title, children, className }: { active?: boolean; onClick: () => void; title: string; children: ReactNode; className?: string }) {
  return (
    <button
      type="button"
      title={title}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onClick}
      className={cn(
        "flex h-7 min-w-7 items-center justify-center gap-1 rounded px-1.5 text-[13px] text-ink-2 transition-colors duration-instant hover:bg-hover hover:text-ink [&>svg]:size-[15px]",
        active && "text-accent hover:text-accent",
        className,
      )}
    >
      {children}
    </button>
  );
}

const Sep = () => <span className="mx-0.5 h-5 w-px bg-line" />;

const BLOCK_TYPES = [
  { key: "p", label: "文本", run: (e: Editor) => e.chain().focus().setParagraph().run() },
  { key: "h1", label: "标题 1", run: (e: Editor) => e.chain().focus().setHeading({ level: 1 }).run() },
  { key: "h2", label: "标题 2", run: (e: Editor) => e.chain().focus().setHeading({ level: 2 }).run() },
  { key: "h3", label: "标题 3", run: (e: Editor) => e.chain().focus().setHeading({ level: 3 }).run() },
  { key: "bullet", label: "无序列表", run: (e: Editor) => e.chain().focus().toggleBulletList().run() },
  { key: "ordered", label: "有序列表", run: (e: Editor) => e.chain().focus().toggleOrderedList().run() },
  { key: "todo", label: "待办列表", run: (e: Editor) => e.chain().focus().toggleTaskList().run() },
  { key: "quote", label: "引用", run: (e: Editor) => e.chain().focus().toggleBlockquote().run() },
  { key: "code", label: "代码块", run: (e: Editor) => e.chain().focus().toggleCodeBlock().run() },
];

export type AiSelection = { action: InlineAiAction; from: number; to: number; text: string };

/** 选中文字时弹出的格式工具栏 */
export function BubbleToolbar({
  editor,
  onComment,
  onAi,
}: {
  editor: Editor;
  onComment: (sel: { from: number; to: number; quote: string }) => void;
  onAi?: (sel: AiSelection) => void;
}) {
  const [mode, setMode] = useState<"main" | "link" | "turn" | "ai">("main");
  const [href, setHref] = useState("");
  const s = useEditorState({
    editor,
    selector: ({ editor: e }) => ({
      editable: e.isEditable,
      bold: e.isActive("bold"),
      italic: e.isActive("italic"),
      underline: e.isActive("underline"),
      strike: e.isActive("strike"),
      code: e.isActive("code"),
      highlight: e.isActive("highlight"),
      link: e.isActive("link"),
      href: (e.getAttributes("link").href as string | undefined) ?? "",
      block: e.isActive("heading", { level: 1 })
        ? "h1"
        : e.isActive("heading", { level: 2 })
          ? "h2"
          : e.isActive("heading", { level: 3 })
            ? "h3"
            : e.isActive("taskList")
              ? "todo"
              : e.isActive("orderedList")
                ? "ordered"
                : e.isActive("bulletList")
                  ? "bullet"
                  : e.isActive("blockquote")
                    ? "quote"
                    : "p",
    }),
  });

  const comment = () => {
    const { from, to } = editor.state.selection;
    onComment({ from, to, quote: editor.state.doc.textBetween(from, to, " ").slice(0, 500) });
  };

  const askAi = (action: InlineAiAction) => {
    const { from, to } = editor.state.selection;
    const text = selectionText(editor, from, to);
    setMode("main");
    if (text.length > INLINE_AI_MAX_INPUT) {
      toast.error(`选中的文字过长，AI 一次最多处理 ${INLINE_AI_MAX_INPUT} 字`);
      return;
    }
    onAi?.({ action, from, to, text });
  };

  const applyLink = () => {
    const url = href.trim();
    const chain = editor.chain().focus().extendMarkRange("link");
    if (!url) chain.unsetLink().run();
    else chain.setLink({ href: /^(https?:|mailto:|\/)/.test(url) ? url : `https://${url}` }).run();
    setMode("main");
  };

  return (
    <BubbleMenu
      editor={editor}
      pluginKey="textBubble"
      options={{ placement: "top", offset: 8, onHide: () => setMode("main") }}
      shouldShow={({ editor: e, state, from, to }) => {
        if (from === to || state.selection instanceof NodeSelection) return false;
        if (e.isActive("codeBlock")) return false;
        return state.doc.textBetween(from, to, " ").trim().length > 0;
      }}
      className="z-40"
    >
      <div className="flex items-center rounded-lg border border-line bg-canvas p-0.5 shadow-pop">
        {mode === "link" ? (
          <div className="flex items-center gap-1 px-1">
            <input
              autoFocus
              value={href}
              onChange={(e) => setHref(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  applyLink();
                }
                if (e.key === "Escape") setMode("main");
              }}
              placeholder="粘贴或输入链接"
              className="h-7 w-56 rounded border border-line-strong px-2 text-[13px] outline-none focus:border-accent"
            />
            <Btn title="确定" onClick={applyLink}>
              <Check />
            </Btn>
            {s.link && (
              <Btn
                title="移除链接"
                onClick={() => {
                  editor.chain().focus().extendMarkRange("link").unsetLink().run();
                  setMode("main");
                }}
              >
                <Unlink />
              </Btn>
            )}
          </div>
        ) : (
          <>
            {onAi && (
              <>
                <div className="relative">
                  <Btn title="AI 助手" active={mode === "ai"} onClick={() => setMode(mode === "ai" ? "main" : "ai")} className="px-2 text-accent hover:text-accent">
                    <Sparkles />
                    AI
                    <ChevronDown className="!size-3" />
                  </Btn>
                  {mode === "ai" && (
                    <div className="absolute left-0 top-full z-50 mt-1 w-32 rounded-md bg-canvas p-1 shadow-pop" data-inline-ai-menu>
                      {INLINE_AI_ACTIONS.map((a) => (
                        <button
                          key={a.key}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => askAi(a.key)}
                          className="flex h-7 w-full items-center rounded px-2 text-left text-[13px] hover:bg-hover pointer-coarse:h-9"
                        >
                          {a.label}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <Sep />
              </>
            )}
            {s.editable && (
              <>
                <div className="relative">
                  <Btn title="转换为" onClick={() => setMode(mode === "turn" ? "main" : "turn")} className="px-2">
                    {BLOCK_TYPES.find((b) => b.key === s.block)?.label ?? "文本"}
                    <ChevronDown className="!size-3" />
                  </Btn>
                  {mode === "turn" && (
                    <div className="absolute left-0 top-full z-50 mt-1 w-36 rounded-md bg-canvas p-1 shadow-pop">
                      {BLOCK_TYPES.map((b) => (
                        <button
                          key={b.key}
                          type="button"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={() => {
                            b.run(editor);
                            setMode("main");
                          }}
                          className={cn("flex h-7 w-full items-center justify-between rounded px-2 text-left text-[13px] hover:bg-hover", s.block === b.key && "text-accent")}
                        >
                          {b.label}
                          {s.block === b.key && <Check className="size-3.5" />}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
                <Sep />
                <Btn title="粗体 Ctrl+B" active={s.bold} onClick={() => editor.chain().focus().toggleBold().run()}>
                  <Bold />
                </Btn>
                <Btn title="斜体 Ctrl+I" active={s.italic} onClick={() => editor.chain().focus().toggleItalic().run()}>
                  <Italic />
                </Btn>
                <Btn title="下划线 Ctrl+U" active={s.underline} onClick={() => editor.chain().focus().toggleUnderline().run()}>
                  <Underline />
                </Btn>
                <Btn title="删除线" active={s.strike} onClick={() => editor.chain().focus().toggleStrike().run()}>
                  <Strikethrough />
                </Btn>
                <Btn title="行内代码" active={s.code} onClick={() => editor.chain().focus().toggleCode().run()}>
                  <Code />
                </Btn>
                <Btn title="高亮" active={s.highlight} onClick={() => editor.chain().focus().toggleHighlight().run()}>
                  <Highlighter />
                </Btn>
                <Btn
                  title="链接"
                  active={s.link}
                  onClick={() => {
                    setHref(s.href);
                    setMode("link");
                  }}
                >
                  <Link2 />
                </Btn>
                <Sep />
              </>
            )}
            <Btn title="评论" onClick={comment} className="px-2">
              <MessageSquarePlus />
              评论
            </Btn>
          </>
        )}
      </div>
    </BubbleMenu>
  );
}

/** 光标位于表格内时显示的表格操作栏（与表格单元格右键菜单同源） */
export function TableToolbar({ editor }: { editor: Editor }) {
  const insertCmds = EDITOR_TABLE_COMMANDS.filter((c) => c.group === "insert");
  const deleteRowColCmds = EDITOR_TABLE_COMMANDS.filter((c) => c.key === "deleteRow" || c.key === "deleteColumn");
  const structureCmds = EDITOR_TABLE_COMMANDS.filter((c) => c.group === "structure");
  const deleteTableCmd = EDITOR_TABLE_COMMANDS.find((c) => c.key === "deleteTable")!;

  return (
    <BubbleMenu
      editor={editor}
      pluginKey="tableBubble"
      options={{ placement: "top-start", offset: 6, flip: false }}
      shouldShow={({ editor: e, state }) => e.isEditable && e.isActive("table") && (state.selection.empty || state.selection instanceof CellSelection)}
      getReferencedVirtualElement={() => {
        const { node } = editor.view.domAtPos(editor.state.selection.from);
        const el = (node.nodeType === 1 ? (node as Element) : node.parentElement)?.closest("table");
        if (!el) return null;
        return { getBoundingClientRect: () => el.getBoundingClientRect(), getClientRects: () => el.getClientRects() };
      }}
      className="z-30"
    >
      <div className="flex items-center rounded-lg border border-line bg-canvas p-0.5 text-[12px] shadow-pop">
        {insertCmds.map((c) => (
          <Btn key={c.key} title={c.title} onClick={() => runEditorTableCommand(editor, c.key)}>
            {c.toolbarLabel}
          </Btn>
        ))}
        <Sep />
        {deleteRowColCmds.map((c) => (
          <Btn key={c.key} title={c.title} onClick={() => runEditorTableCommand(editor, c.key)}>
            {c.toolbarLabel}
          </Btn>
        ))}
        <Sep />
        {structureCmds.map((c) => (
          <Btn key={c.key} title={c.title} onClick={() => runEditorTableCommand(editor, c.key)}>
            {c.toolbarLabel}
          </Btn>
        ))}
        <Btn
          title={deleteTableCmd.title}
          onClick={() => runEditorTableCommand(editor, deleteTableCmd.key)}
          className="text-danger hover:text-danger"
        >
          <Trash2 />
        </Btn>
      </div>
    </BubbleMenu>
  );
}
