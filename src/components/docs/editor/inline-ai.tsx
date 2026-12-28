"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import Link from "next/link";
import type { Editor } from "@tiptap/react";
import { botSettingsHref } from "@/lib/bots/settings-shared";
import type { JSONNode } from "@/lib/docs/content";
import { toast } from "sonner";
import { ArrowDownToLine, Copy, Loader2, RefreshCw, Replace, Settings, Sparkles, Square, X } from "lucide-react";
import { markdownToDoc } from "@/lib/docs/markdown";
import { inlineAiLabel, type InlineAiAction } from "@/lib/ai/shared";
import { copyWithToast } from "@/lib/clipboard";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { useAiStream } from "@/components/ai/use-ai-stream";
import { AgentSelect, useAssistAgents } from "@/components/ai/agent-select";
import { cn } from "@/lib/utils";

export type InlineAiRequest = { action: InlineAiAction; from: number; to: number; text: string; key: number };

/** 选区文本的提取方式：BubbleToolbar 打开面板与替换前的校验必须一致 */
export const selectionText = (editor: Editor, from: number, to: number) => editor.state.doc.textBetween(from, to, "\n");

/** AI 结果（Markdown）→ 可插入编辑器的节点；单段落时只取行内内容，替换后不打断原段落 */
function toNodes(md: string, inline: boolean): JSONNode[] {
  let blocks: JSONNode[];
  try {
    const r = markdownToDoc(md);
    blocks = r.json.content ?? [];
    // markdownToDoc 会把开头的一级标题当作文档标题取走，这里放回去
    if (r.title && /^\s*#\s/.test(md)) blocks.unshift({ type: "heading", attrs: { level: 1 }, content: [{ type: "text", text: r.title }] });
  } catch {
    blocks = md.split("\n").map((line) => ({ type: "paragraph", ...(line ? { content: [{ type: "text", text: line }] } : {}) }));
  }
  blocks = blocks.filter((b) => !(b.type === "paragraph" && !b.content?.length));
  if (inline && blocks.length === 1 && blocks[0].type === "paragraph") return blocks[0].content ?? [];
  return blocks;
}

const PANEL_W = 520;
const MOBILE_BP = 640;

type Pos = { mobile: true } | { mobile: false; left: number; width: number; top?: number; bottom?: number };

function computePos(editor: Editor, from: number, to: number): Pos {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  if (vw < MOBILE_BP) return { mobile: true };
  const size = editor.state.doc.content.size;
  const a = editor.view.coordsAtPos(Math.min(from, size));
  const b = editor.view.coordsAtPos(Math.min(to, size));
  const width = Math.min(PANEL_W, vw - 16);
  const left = Math.max(8, Math.min(a.left, vw - width - 8));
  // 选区下方放不下时贴在选区上方
  return vh - b.bottom > 300 ? { mobile: false, left, width, top: b.bottom + 8 } : { mobile: false, left, width, bottom: Math.max(8, vh - a.top + 8) };
}

export function InlineAiPanel({ editor, docId, request, editable, onClose }: { editor: Editor; docId: string; request: InlineAiRequest; editable: boolean; onClose: () => void }) {
  const ai = useAiStream();
  const { agents, agentId, setAgentId } = useAssistAgents();
  const [pos, setPos] = useState<Pos | null>(null);
  const label = inlineAiLabel(request.action);
  const { start } = ai;

  const run = (id: string | null) => start("/api/ai/inline", { docId, action: request.action, text: request.text, agentId: id });
  const runRef = useRef(run);
  useEffect(() => {
    runRef.current = run;
  });

  useEffect(() => {
    runRef.current(agentId);
    // 只在打开（或换一段选区）时自动生成；切换助手由用户手动触发
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request.key]);

  useLayoutEffect(() => {
    const update = () => setPos(computePos(editor, request.from, request.to));
    update();
    window.addEventListener("resize", update);
    window.addEventListener("scroll", update, true);
    return () => {
      window.removeEventListener("resize", update);
      window.removeEventListener("scroll", update, true);
    };
  }, [editor, request.from, request.to]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const streaming = ai.status === "streaming";
  const output = ai.text.trim();
  const ready = !streaming && !!output;

  const unchanged = () => {
    const size = editor.state.doc.content.size;
    return request.to <= size && selectionText(editor, request.from, request.to) === request.text;
  };

  const replace = () => {
    if (!unchanged()) {
      toast.error("选中的内容已被修改，请重新选择后再替换，或改为插入到下方");
      return;
    }
    editor.chain().focus().insertContentAt({ from: request.from, to: request.to }, toNodes(output, true)).run();
    toast.success("已替换选中内容");
    onClose();
  };

  const insertBelow = () => {
    const size = editor.state.doc.content.size;
    const $to = editor.state.doc.resolve(Math.min(request.to, size));
    const at = $to.depth > 0 ? $to.after(1) : $to.pos;
    editor.chain().focus().insertContentAt(at, toNodes(output, false)).run();
    toast.success("已插入到下方");
    onClose();
  };

  const guide =
    ai.code === "no_permission" ? (
      <p className="text-[13px] text-ink-2">{ai.error}</p>
    ) : ai.code === "no_agent" ? (
      <div className="space-y-2 text-[13px] text-ink-2">
        <p>{ai.error}</p>
        <Link href={botSettingsHref({ kind: "ai" })} className="inline-flex h-7 items-center gap-1 rounded-md border border-line-strong px-2.5 text-xs text-ink hover:bg-hover">
          <Settings className="size-3.5" />
          前往我的机器人
        </Link>
      </div>
    ) : null;

  if (!pos) return null;
  return (
    <div
      role="dialog"
      aria-label={`AI ${label}`}
      data-inline-ai
      onMouseDown={(e) => e.stopPropagation()}
      className={cn("oa-pop-panel fixed z-50 flex max-h-[min(60vh,480px)] flex-col overflow-hidden rounded-lg border border-line shadow-pop", pos.mobile && "inset-x-2 bottom-2")}
      style={pos.mobile ? undefined : { left: pos.left, width: pos.width, top: pos.top, bottom: pos.bottom }}
    >
      <div className="flex items-center gap-2 border-b border-line px-3 py-2">
        <Sparkles className="size-4 shrink-0 text-accent" />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">AI {label}</span>
        <AgentSelect agents={agents} value={agentId} onChange={setAgentId} disabled={streaming} />
        <button type="button" onClick={onClose} title="关闭（Esc）" className="flex size-7 shrink-0 items-center justify-center rounded text-ink-3 hover:bg-hover hover:text-ink">
          <X className="size-4" />
        </button>
      </div>
      <div className="min-h-[72px] flex-1 overflow-y-auto px-3 py-2.5 text-[14px] leading-relaxed text-ink" aria-live="polite">
        {guide ??
          (ai.status === "error" && !output ? (
            <p className="text-[13px] text-danger">{ai.error}</p>
          ) : output ? (
            <>
              <SimpleMarkdown source={ai.text} streaming={streaming} compact className="text-[14px] leading-relaxed" />
              {ai.status === "stopped" && <p className="mt-1 text-xs text-ink-3">已停止生成</p>}
              {ai.status === "error" && <p className="mt-1 text-xs text-danger">{ai.error}</p>}
            </>
          ) : (
            <span className="flex items-center gap-1.5 text-[13px] text-ink-3">
              <Loader2 className="size-3.5 animate-spin" />
              正在{label}…
            </span>
          ))}
      </div>
      {!guide && (
        <div className="flex flex-wrap items-center gap-1.5 border-t border-line px-3 py-2">
          {streaming ? (
            <PanelBtn onClick={ai.stop} icon={<Square className="size-3 fill-current" />}>
              停止生成
            </PanelBtn>
          ) : (
            <>
              {ready && editable && (
                <>
                  <PanelBtn primary onClick={replace} icon={<Replace className="size-3.5" />}>
                    替换选中内容
                  </PanelBtn>
                  <PanelBtn onClick={insertBelow} icon={<ArrowDownToLine className="size-3.5" />}>
                    插入到下方
                  </PanelBtn>
                </>
              )}
              {ready && (
                <PanelBtn onClick={() => copyWithToast(output)} icon={<Copy className="size-3.5" />}>
                  复制
                </PanelBtn>
              )}
              <PanelBtn onClick={() => run(agentId)} icon={<RefreshCw className="size-3.5" />}>
                {ai.status === "error" && !output ? "重试" : "重新生成"}
              </PanelBtn>
              <span className="flex-1" />
              <PanelBtn onClick={onClose}>放弃</PanelBtn>
            </>
          )}
        </div>
      )}
    </div>
  );
}

function PanelBtn({ onClick, icon, children, primary }: { onClick: () => void; icon?: ReactNode; children: ReactNode; primary?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex h-7 shrink-0 items-center gap-1 rounded-md px-2.5 text-xs pointer-coarse:h-9",
        primary ? "bg-accent font-medium text-white hover:bg-accent-hover" : "border border-line-strong text-ink hover:bg-hover",
      )}
    >
      {icon}
      {children}
    </button>
  );
}
