"use client";

import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { Extension } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import Mention, { type MentionOptions } from "@tiptap/extension-mention";
import { Placeholder } from "@tiptap/extensions";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ClipboardCheck, CornerUpLeft, Image as ImageIcon, Paperclip, SendHorizontal, Smile, X } from "lucide-react";
import { toast } from "sonner";
import type { ConversationDTO, MessageDTO, UserLite } from "@/lib/im/types";
import { DEFAULT_AVATAR_COLOR } from "@/components/ui/avatar-palette";
import { cn } from "@/lib/utils";
import { mentionSuggestion, type MentionItem } from "@/components/docs/editor/suggestion";
import { EmojiPicker } from "@/components/docs/emoji-picker";
import { sendRealtime } from "@/components/realtime/provider";
import {
  getDraft,
  sendAttachment,
  sendText,
  sendThreadAttachment,
  sendThreadText,
  setDraft,
  displayName,
  useGroupMembers,
  useRemarks,
} from "./store";
import { VoiceInputButton } from "./voice-input-button";
import { useQuickTask } from "./quick-task-dialog";
import { insertTranscript } from "@/lib/ai/voice-insert";
import { markdownPreview } from "@/lib/ai/shared";
import "@/components/docs/editor/editor.css";

const MAX_CHARS = 5000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/**
 * 每个输入框一条最新闭包：编辑器实例在 key 变化前不重建，PM 插件（suggestion/快捷键）
 * 通过此表拿到最新的成员列表与发送函数，避免在渲染期读写 ref。
 */
const liveComposers = new Map<string, { items: () => MentionItem[]; send: () => void; key: (e: KeyboardEvent) => boolean }>();

export type ComposerCommand = { name: string; args: string; description: string };

type DocNode = { type?: string; text?: string; attrs?: { label?: string }; content?: DocNode[] };

/** 与服务端一致的纯文本计数（mention 记为 @label，段落记换行） */
function plainText(doc: DocNode): string {
  const paras = doc.content ?? [];
  return paras
    .map((p) =>
      (p.content ?? [])
        .map((n) => (n.type === "text" ? (n.text ?? "") : n.type === "mention" ? `@${n.attrs?.label ?? ""}` : "\n"))
        .join(""),
    )
    .join("\n");
}

const SendKey = Extension.create<{ onSend: () => void; onKey: (e: KeyboardEvent) => boolean }>({
  name: "imSend",
  addOptions() {
    return { onSend: () => {}, onKey: () => false };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("imSend"),
        props: {
          handleKeyDown: (view, event) => {
            if (!event.isComposing && !view.composing && this.options.onKey(event)) {
              event.preventDefault();
              return true;
            }
            if (event.key !== "Enter" || event.shiftKey || event.isComposing || view.composing || event.keyCode === 229) {
              return false;
            }
            event.preventDefault();
            this.options.onSend();
            return true;
          },
        },
      }),
    ];
  },
});

export function Composer({
  conv,
  me,
  replyTo = null,
  onClearReply,
  threadRootId = null,
  compact = false,
  topBar,
  commands,
  extraMentionItems,
}: {
  conv: ConversationDTO;
  me: UserLite;
  replyTo?: MessageDTO | null;
  onClearReply?: () => void;
  threadRootId?: string | null;
  compact?: boolean;
  /** 显示在圆角输入框正上方的会话级控件条（如 Webhook 运行配置），窄屏放不下时横向滚动 */
  topBar?: ReactNode;
  /** 输入 / 时提示的斜杠命令（如 AI 机器人单聊） */
  commands?: readonly ComposerCommand[];
  /** 附加 @ 联想候选项（如项目群已开启 IM 桥接的 Orca 专职 Bot） */
  extraMentionItems?: readonly MentionItem[];
}) {
  const convId = conv.id;
  const composerKey = threadRootId ? `${convId}:thread:${threadRootId}` : convId;
  const members = useGroupMembers(convId);
  const quickTask = useQuickTask();
  const remarks = useRemarks();
  const [empty, setEmpty] = useState(true);
  const [dragging, setDragging] = useState(false);
  const lastTyping = useRef(0);
  const imageInputRef = useRef<HTMLInputElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [slash, setSlash] = useState<string | null>(null);
  const [slashIndex, setSlashIndex] = useState(0);
  const [slashDismissed, setSlashDismissed] = useState(false);

  const mentionItems = useMemo<MentionItem[]>(() => {
    if (conv.type === "GROUP") {
      const base: MentionItem[] = [
        { id: "all", label: "所有人", color: DEFAULT_AVATAR_COLOR, title: "通知群内所有人" },
        ...(members ?? [])
          .filter((m) => m.id !== me.id)
          // 插入的提及用原名（会被其他成员看到）；候选列表显示并可搜索自己设置的备注
          .map((m) => ({ id: m.id, label: m.name, alias: remarks[m.id] ?? null, color: m.avatarColor, title: null })),
      ];
      if (!extraMentionItems?.length) return base;
      const seen = new Set(base.map((x) => x.id));
      return [...base, ...extraMentionItems.filter((x) => !seen.has(x.id))];
    }
    if (conv.type === "DIRECT" && conv.peerId) {
      return [{ id: conv.peerId, label: conv.name, alias: conv.peerRemark, color: conv.avatarColor, title: null }];
    }
    return [];
  }, [conv.type, conv.peerId, conv.name, conv.peerRemark, conv.avatarColor, members, me.id, remarks, extraMentionItems]);

  const editor = useEditor(
    {
      immediatelyRender: false,
      content: (getDraft(composerKey) as never) ?? "",
      extensions: [
        StarterKit.configure({
          undoRedo: {},
          hardBreak: {},
          dropcursor: {},
          bold: false,
          italic: false,
          strike: false,
          underline: false,
          code: false,
          codeBlock: false,
          blockquote: false,
          bulletList: false,
          orderedList: false,
          listItem: false,
          listKeymap: false,
          heading: false,
          horizontalRule: false,
          link: false,
          gapcursor: false,
          trailingNode: false,
        }),
        Placeholder.configure({
          placeholder: threadRootId
            ? "回复话题…"
            : conv.type === "GROUP"
              ? "输入消息，@ 提及成员，可粘贴或拖入图片/文件"
              : commands?.length
                ? "发消息，输入 / 查看命令"
                : "输入消息，可粘贴或拖入图片/文件",
        }),
        Mention.configure({
          HTMLAttributes: { class: "doc-mention" },
          suggestion: mentionSuggestion(() => liveComposers.get(composerKey)?.items() ?? [], () => {}) as MentionOptions["suggestion"],
        }),
        SendKey.configure({ onSend: () => liveComposers.get(composerKey)?.send(), onKey: (e) => liveComposers.get(composerKey)?.key(e) ?? false }),
      ],
      editorProps: {
        attributes: {
          class: "im-composer px-3 py-2 text-sm leading-relaxed text-ink outline-none max-md:text-[15px]",
          spellcheck: "false",
          enterkeyhint: "send",
        },
      },
      onUpdate: ({ editor: ed }) => {
        setEmpty(ed.isEmpty);
        const m = /^\/([\w-]*)$/.exec(ed.getText());
        setSlash(m ? m[1].toLowerCase() : null);
        setSlashIndex(0);
        if (!m) setSlashDismissed(false);
        if (!threadRootId) {
          const now = Date.now();
          if (now - lastTyping.current > 3000) {
            lastTyping.current = now;
            sendRealtime({ type: "typing", conversationId: convId });
          }
        }
      },
    },
    [composerKey],
  );

  // 草稿：切换会话或话题 / 卸载时保存
  useEffect(() => {
    const ed = editor;
    const key = composerKey;
    return () => {
      if (ed && !ed.isDestroyed) setDraft(key, ed.isEmpty ? null : ed.getJSON());
    };
  }, [editor, composerKey]);

  const sendFiles = (files: FileList | File[]) => {
    const list = Array.from(files);
    if (!list.length) return;
    const replyId = threadRootId ? null : (replyTo?.id ?? null);
    if (replyId) onClearReply?.();
    for (const file of list.slice(0, 5)) {
      if (file.size <= 0) {
        toast.error(`「${file.name}」为空文件`);
        continue;
      }
      const isImg = file.type.startsWith("image/") && file.type !== "image/svg+xml";
      if (isImg && file.size > MAX_IMAGE_BYTES) {
        toast.error(`图片「${file.name}」超过 10 MB 限制`);
        continue;
      }
      if (file.size > MAX_FILE_BYTES) {
        toast.error(`文件「${file.name}」超过 25 MB 限制`);
        continue;
      }
      if (threadRootId) {
        void sendThreadAttachment(convId, threadRootId, file);
      } else {
        void sendAttachment(convId, file, replyId);
      }
    }
  };

  const onPaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const files = Array.from(e.clipboardData?.files ?? []);
    if (!files.length) return;
    e.preventDefault();
    sendFiles(files);
  };

  const onDragOver = (e: DragEvent<HTMLDivElement>) => {
    if (e.dataTransfer?.types?.includes("Files")) {
      e.preventDefault();
      if (!dragging) setDragging(true);
    }
  };

  const onDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!e.dataTransfer?.files?.length) return;
    e.preventDefault();
    setDragging(false);
    sendFiles(e.dataTransfer.files);
  };

  const send = () => {
    const ed = editor;
    if (!ed || ed.isDestroyed || ed.isEmpty) return;
    const json = ed.getJSON();
    const text = plainText(json);
    if (text.length > MAX_CHARS) {
      toast.error(`消息不能超过 ${MAX_CHARS} 字`);
      return;
    }
    const payload = JSON.parse(JSON.stringify(json));
    if (threadRootId) {
      void sendThreadText(convId, threadRootId, payload);
    } else {
      void sendText(convId, payload, replyTo?.id ?? null);
      onClearReply?.();
    }
    ed.commands.clearContent(true);
    setDraft(composerKey, null);
  };

  /** 语音识别结果插在光标处（有选区时插在选区之后），不覆盖草稿 */
  const insertVoiceText = (text: string) => {
    const ed = editor;
    if (!ed || ed.isDestroyed) return;
    const to = ed.state.selection.to;
    const size = ed.state.doc.content.size;
    const before = ed.state.doc.textBetween(Math.max(0, to - 1), to, "\n", " ");
    const after = ed.state.doc.textBetween(to, Math.min(size, to + 1), "\n", " ");
    const r = insertTranscript(before + after, before.length, before.length, text);
    const inserted = r.value.slice(before.length, r.value.length - after.length);
    ed.chain().insertContentAt(to, inserted).focus().run();
  };

  const slashMatches = commands && slash !== null && !slashDismissed ? commands.filter((c) => c.name.startsWith(slash)) : [];
  const activeSlash = slashMatches.length ? Math.min(slashIndex, slashMatches.length - 1) : 0;

  const completeCommand = (c: ComposerCommand) => {
    if (!editor || editor.isDestroyed) return;
    editor.chain().focus().setContent(`/${c.name}${c.args ? " " : ""}`).focus("end").run();
  };

  /** 命令提示打开时接管方向键 / Tab / Enter / Esc；输入已是完整命令名时 Enter 直接发送 */
  const onCommandKey = (e: KeyboardEvent): boolean => {
    if (!slashMatches.length) return false;
    const n = slashMatches.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      setSlashIndex((activeSlash + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
      return true;
    }
    if (e.key === "Escape") {
      setSlashDismissed(true);
      return true;
    }
    const c = slashMatches[activeSlash];
    if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && slash !== c.name)) {
      completeCommand(c);
      return true;
    }
    return false;
  };

  // 每次渲染后刷新最新闭包，供创建期的 PM 插件回调使用
  useEffect(() => {
    liveComposers.set(composerKey, { items: () => mentionItems, send, key: onCommandKey });
    return () => {
      liveComposers.delete(composerKey);
    };
  });

  return (
    <div
      className={cn(
        "shrink-0 border-t border-line oa-context max-md:pb-[calc(var(--sab)+8px)]",
        compact ? "px-2.5 py-2" : "px-3 pb-2.5 pt-2 md:px-5 md:pb-4 md:pt-3",
      )}
      onPaste={onPaste}
      onDragOver={onDragOver}
      onDragLeave={() => setDragging(false)}
      onDrop={onDrop}
    >
      <input
        ref={imageInputRef}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) sendFiles(e.target.files);
          e.target.value = "";
        }}
      />
      <input
        ref={fileInputRef}
        type="file"
        multiple
        className="hidden"
        onChange={(e) => {
          if (e.target.files) sendFiles(e.target.files);
          e.target.value = "";
        }}
      />
      {topBar && (
        // overflow-x 会连带裁剪纵向：留出 py 给胶囊的焦点环
        <div className="-mx-1 -mt-0.5 mb-1 flex min-w-0 items-center overflow-x-auto px-1 py-0.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden" data-composer-top-bar>
          {topBar}
        </div>
      )}
      {!threadRootId && replyTo && (
        <div className="mb-1.5 flex items-center gap-1.5 rounded-md bg-hover px-2.5 py-1.5 text-xs text-ink-2">
          <CornerUpLeft className="size-3.5 shrink-0 text-ink-3" />
          <span className="min-w-0 flex-1 truncate">
            回复 <span className="font-medium">{replyTo.sender ? displayName(remarks, replyTo.sender.id, replyTo.sender.name) : "消息"}</span>：
            {replyTo.recalled ? "消息已撤回" : markdownPreview(replyTo.text).slice(0, 60)}
          </span>
          <button onClick={onClearReply} className="rounded p-0.5 text-ink-3 hover:bg-hover hover:text-ink" aria-label="取消回复">
            <X className="size-3.5" />
          </button>
        </div>
      )}
      <div
        className={cn(
          "relative rounded-lg border transition-colors oa-conic-glow",
          dragging ? "border-ink bg-sunken/50" : "border-line-strong oa-input",
        )}
      >
        {slashMatches.length > 0 && (
          <div
            role="listbox"
            aria-label="命令"
            className="absolute bottom-full left-0 z-20 mb-1.5 w-80 max-w-full overflow-hidden rounded-lg border border-line oa-pop-panel p-1 shadow-card"
            data-command-menu
          >
            {slashMatches.map((c, i) => (
              <button
                key={c.name}
                type="button"
                role="option"
                aria-selected={i === activeSlash}
                onMouseDown={(e) => e.preventDefault()}
                onMouseEnter={() => setSlashIndex(i)}
                onClick={() => completeCommand(c)}
                className={cn("flex w-full min-w-0 items-baseline gap-2 rounded-md px-2 py-1.5 text-left", i === activeSlash ? "bg-hover" : "")}
              >
                <span className="shrink-0 text-[13px] font-medium text-ink">
                  /{c.name}
                  {c.args && <span className="ml-1 font-normal text-ink-3">{c.args}</span>}
                </span>
                <span className="min-w-0 truncate text-xs text-ink-3">{c.description}</span>
              </button>
            ))}
          </div>
        )}
        <div className="max-h-36 overflow-y-auto">
          <EditorContent editor={editor} />
        </div>
        <div className="flex items-center justify-between gap-2 px-2 pb-1.5">
          <div className="flex items-center gap-0.5">
            <EmojiPicker onSelect={(e) => editor?.chain().focus().insertContent(e).run()}>
              <button type="button" className="rounded-md p-1.5 text-ink-2 hover:bg-hover pointer-coarse:p-2" title="表情" aria-label="表情">
                <Smile className="size-4" />
              </button>
            </EmojiPicker>
            <button
              type="button"
              onClick={() => imageInputRef.current?.click()}
              className="rounded-md p-1.5 text-ink-2 hover:bg-hover pointer-coarse:p-2"
              title="发送图片"
              aria-label="发送图片"
            >
              <ImageIcon className="size-4" />
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="rounded-md p-1.5 text-ink-2 hover:bg-hover pointer-coarse:p-2"
              title="发送文件"
              aria-label="发送文件"
            >
              <Paperclip className="size-4" />
            </button>
            {quickTask && (
              <button
                type="button"
                onClick={() => quickTask.open({ threadRootId })}
                className="rounded-md p-1.5 text-ink-2 hover:bg-hover pointer-coarse:p-2"
                title="新建任务"
                aria-label="新建任务"
                data-composer-new-task
              >
                <ClipboardCheck className="size-4" />
              </button>
            )}
            <VoiceInputButton onText={insertVoiceText} />
          </div>
          <button
            type="button"
            onClick={() => send()}
            disabled={empty}
            className={cn(
              "oa-send-btn flex h-[30px] shrink-0 items-center gap-1.5 rounded-[7px] px-3 text-[13px] font-medium transition-[opacity,transform] duration-fast",
              empty ? "bg-sunken text-ink-4" : "oa-btn-frosted",
            )}
          >
            <SendHorizontal className="oa-send-icon size-3.5" />
            发送
          </button>
        </div>
      </div>
      {!compact && (
        <div className="mt-1 text-[11px] text-ink-3 max-md:hidden">Enter 发送，Shift+Enter 换行；支持拖拽或粘贴发送图片/文件</div>
      )}
    </div>
  );
}
