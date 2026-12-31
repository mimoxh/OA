"use client";

import { useRef, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";

const INDENT = "  ";
const LINE_HEIGHT = 20;
const PADDING = 8;

/** 用 text 替换 [from, to)，之后选中 [start, end) */
export type CodeEdit = { from: number; to: number; text: string; start: number; end: number };

/** 按键对应的改动；返回 null 时按浏览器默认处理 */
export function codeKeyEdit(value: string, start: number, end: number, { key, shiftKey }: { key: string; shiftKey: boolean }): CodeEdit | null {
  const lineStart = value.lastIndexOf("\n", start - 1) + 1;
  if (key === "Enter" && !shiftKey) {
    const indent = /^[ \t]*/.exec(value.slice(lineStart, start))![0] + (/[{([]$/.test(value.slice(0, start)) ? INDENT : "");
    if (!indent) return null;
    const at = start + 1 + indent.length;
    return { from: start, to: end, text: `\n${indent}`, start: at, end: at };
  }
  if (key !== "Tab") return null;
  if (!shiftKey && start === end) return { from: start, to: end, text: INDENT, start: start + INDENT.length, end: start + INDENT.length };

  // 选区止于行首时，那一行没有选中内容
  const last = end > start && value[end - 1] === "\n" ? end - 1 : end;
  const newline = value.indexOf("\n", last);
  const to = newline < 0 ? value.length : newline;
  const lines = value.slice(lineStart, to).split("\n");
  const next = lines.map((l) => (shiftKey ? l.replace(/^(\t| {1,2})/, "") : l && INDENT + l));
  const text = next.join("\n");
  if (text === value.slice(lineStart, to)) return null;
  const total = text.length - (to - lineStart);
  const first = shiftKey ? next[0].length - lines[0].length : 0;
  const from = Math.max(lineStart, start + first);
  return { from: lineStart, to, text, start: from, end: Math.max(from, end + total) };
}

/** 走浏览器的输入，撤销记录才不会丢；不支持时直接改值 */
function applyEdit(el: HTMLTextAreaElement, edit: CodeEdit, onChange: (value: string) => void) {
  el.setSelectionRange(edit.from, edit.to);
  const typed = edit.text ? document.execCommand("insertText", false, edit.text) : document.execCommand("delete");
  if (!typed) {
    el.setRangeText(edit.text, edit.from, edit.to);
    onChange(el.value);
  }
  el.setSelectionRange(edit.start, edit.end);
}

export type CodeEditorProps = {
  value: string;
  onChange: (value: string) => void;
  id?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
  invalid?: boolean;
  readOnly?: boolean;
  placeholder?: string;
  maxLength?: number;
  /** 高度随内容增长的范围，按行计 */
  minRows?: number;
  maxRows?: number;
  className?: string;
};

/** 带行号的等宽代码框，JS 与 SQL 节点共用。Tab 缩进；按 Esc 后再按 Tab 可以移出焦点 */
export function CodeEditor({ value, onChange, invalid, minRows = 6, maxRows = 18, className, ...props }: CodeEditorProps) {
  const gutter = useRef<HTMLPreElement>(null);
  const leaving = useRef(false);
  const lines = value.split("\n").length;
  const rows = Math.min(maxRows, Math.max(minRows, lines));

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    const leave = leaving.current;
    if (e.key !== "Shift") leaving.current = e.key === "Escape";
    if (props.readOnly || e.nativeEvent.isComposing || e.ctrlKey || e.metaKey || e.altKey || (e.key === "Tab" && leave)) return;
    const el = e.currentTarget;
    const edit = codeKeyEdit(el.value, el.selectionStart, el.selectionEnd, e);
    if (!edit) {
      // 没有可减少的缩进时也不移走焦点
      if (e.key === "Tab") e.preventDefault();
      return;
    }
    e.preventDefault();
    applyEdit(el, edit, onChange);
  };

  return (
    <div
      className={cn(
        "flex min-w-0 overflow-hidden rounded-[7px] border border-line-strong bg-canvas font-mono text-[13px] tabular-nums transition-[border-color,box-shadow] duration-fast focus-within:border-ink focus-within:ring-[3px] focus-within:ring-ink/8",
        invalid && "border-danger",
        className,
      )}
      style={{ height: rows * LINE_HEIGHT + PADDING * 2 + 2, lineHeight: `${LINE_HEIGHT}px` }}
    >
      <div aria-hidden="true" className="min-w-9 shrink-0 overflow-hidden border-r border-line bg-panel-soft px-2 text-right text-ink-3 select-none">
        <pre ref={gutter} className="font-mono" style={{ paddingBlock: PADDING }}>
          {Array.from({ length: lines }, (_, i) => i + 1).join("\n")}
        </pre>
      </div>
      <textarea
        {...props}
        value={value}
        aria-invalid={invalid || undefined}
        wrap="off"
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        className="min-w-0 flex-1 resize-none overflow-auto bg-transparent px-2.5 text-ink outline-none placeholder:text-ink-4"
        style={{ paddingBlock: PADDING, tabSize: INDENT.length }}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => (leaving.current = false)}
        onScroll={(e) => {
          // 用位移而不是滚动：代码框有横向滚动条时能滚得比行号更远
          if (gutter.current) gutter.current.style.transform = `translateY(${-e.currentTarget.scrollTop}px)`;
        }}
      />
    </div>
  );
}
