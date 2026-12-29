"use client";

import { useEffect, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import Mention from "@tiptap/extension-mention";
import {
  Check,
  CheckCheck,
  Copy,
  Download,
  Ellipsis,
  Eye,
  Lock,
  MessageSquareReply,
  MessageSquareText,
  Pencil,
  SmilePlus,
  Undo2,
} from "lucide-react";
import { toast } from "sonner";
import { copyText, copyWithToast, showCopyFallback } from "@/lib/clipboard";
import { Avatar } from "@/components/ui/avatar";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { ActionDropdownMenu, toSheetActions } from "@/components/ui/action-menu";
import { useContextMenuProps } from "@/components/ui/context-menu";
import { EMOJI_GROUPS } from "@/lib/docs/constants";
import { formatFileSize } from "@/lib/im/biz-meta";
import type { Card, ConversationDTO, FileContent, ImageContent, MessageDTO, UserLite } from "@/lib/im/types";
import { cn } from "@/lib/utils";
import { markdownPreview } from "@/lib/ai/shared";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { useAction } from "@/components/ui/use-action";
import { recallMessageAction } from "@/app/(app)/messages/actions";
import { stopAiGenerationAction } from "@/app/(app)/messages/ai-actions";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { displayName, editMsg, toggleReactionAction, useRemarks, type GroupMember } from "./store";
import { ConvAvatar } from "./conversation-list";
import { MessageContent } from "./content-render";
import { CardView } from "./card-view";
import { BUBBLE_MAX_WIDTH } from "./card-width";
import { RefPreviewCard } from "./ref-preview";
import { convTime } from "./time";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { ImageViewer } from "@/components/mobile/image-viewer";
import { FilePreviewDialog, filePreviewMode } from "@/components/file-preview/file-preview-dialog";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { useLongPress } from "@/components/mobile/use-long-press";
import { buildMessageMenuItems, IM_MESSAGE_EDIT_MS, IM_MESSAGE_RECALL_MS, IM_QUICK_EMOJIS } from "./im-menu-items";
import { useQuickTask } from "./quick-task-dialog";
import { canConvertMessage } from "./quick-task-model";

const RECALL_MS = IM_MESSAGE_RECALL_MS;
const EDIT_MS = IM_MESSAGE_EDIT_MS;
const QUICK_EMOJIS = IM_QUICK_EMOJIS;

function scrollToMsg(id: string) {
  document.getElementById(`msg-${id}`)?.scrollIntoView({ block: "center", behavior: "smooth" });
}

function downloadUrl(url: string, filename: string) {
  const a = document.createElement("a");
  a.href = `${url}?download=1`;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
}

function ImageMessage({
  img,
  open: controlledOpen,
  onOpenChange,
}: {
  img: ImageContent;
  open?: boolean;
  onOpenChange?: (v: boolean) => void;
}) {
  const [innerOpen, setInnerOpen] = useState(false);
  const open = controlledOpen ?? innerOpen;
  const setOpen = (v: boolean) => {
    setInnerOpen(v);
    onOpenChange?.(v);
  };
  const mobile = useIsMobileLayout();
  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="block overflow-hidden rounded-lg border border-line bg-canvas transition-opacity hover:opacity-95"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img
          src={img.url}
          alt={img.filename}
          loading="lazy"
          className="max-h-[280px] max-w-[320px] object-contain max-md:max-h-[240px] max-md:max-w-[60vw]"
        />
      </button>
      {mobile ? (
        <ImageViewer
          open={open}
          onOpenChange={setOpen}
          src={img.url}
          alt={img.filename}
          downloadHref={`${img.url}?download=1`}
          downloadName={img.filename}
          downloadLabel={`下载原图（${formatFileSize(img.size)}）`}
        />
      ) : (
        <Dialog open={open} onOpenChange={setOpen}>
          <DialogContent
            size="lg"
            title={img.filename}
            footer={
              <a
                href={`${img.url}?download=1`}
                download={img.filename}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-accent px-3 text-[13px] font-medium text-white hover:bg-accent-hover"
              >
                <Download className="size-3.5" />
                下载原图（{formatFileSize(img.size)}）
              </a>
            }
          >
            <div className="flex max-h-[70vh] items-center justify-center overflow-auto rounded-md bg-sidebar p-2">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={img.url} alt={img.filename} className="max-h-[65vh] max-w-full object-contain" />
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}

function FileMessage({
  file,
  previewOpen,
  onPreviewOpenChange,
}: {
  file: FileContent;
  previewOpen?: boolean;
  onPreviewOpenChange?: (v: boolean) => void;
}) {
  const [innerPreview, setInnerPreview] = useState(false);
  const preview = previewOpen ?? innerPreview;
  const setPreview = (v: boolean) => {
    setInnerPreview(v);
    onPreviewOpenChange?.(v);
  };
  // 能预览的文件（PDF、Office、表格、文本、图片、音视频、ZIP）点开页内预览，顶栏可下载；
  // 旧版 Office、超大文件打开后说明原因并提供下载；未知类型仍直接下载
  const mode = filePreviewMode({ fileName: file.filename, mimeType: file.mimeType, size: file.size });
  const open = mode !== "download";
  const body = (
    <>
      <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-accent-soft text-accent">
        <FileKindIcon fileName={file.filename} mimeType={file.mimeType} className="size-5" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13.5px] font-medium text-ink">{file.filename}</span>
        <span className="mt-0.5 block text-xs text-ink-3">
          {formatFileSize(file.size)}
          {mode === "preview" && " · 点击预览"}
        </span>
      </span>
      {mode === "preview" ? <Eye className="size-4 shrink-0 text-ink-3" /> : <Download className="size-4 shrink-0 text-ink-3" />}
    </>
  );
  // 手机上 75vw 比气泡列宽（88% − 头像列）大，窄屏时会盖住右侧自己的头像，所以改为跟随气泡宽度
  const cls =
    "flex w-[280px] max-w-[75vw] items-center gap-3 rounded-lg border border-line bg-canvas p-3 text-left shadow-card transition-shadow hover:shadow-pop max-md:max-w-full";
  if (!open) {
    return (
      <a href={`${file.url}?download=1`} download={file.filename} className={cls} data-file-message="download">
        {body}
      </a>
    );
  }
  return (
    <>
      <button type="button" onClick={() => setPreview(true)} className={cls} data-file-message={mode}>
        {body}
      </button>
      {preview && (
        <FilePreviewDialog
          open
          onOpenChange={setPreview}
          file={{ url: file.url, fileName: file.filename, mimeType: file.mimeType, size: file.size, downloadHref: `${file.url}?download=1` }}
        />
      )}
    </>
  );
}

function ReactionPicker({
  align,
  onSelect,
}: {
  align: "start" | "end";
  onSelect: (emoji: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [expanded, setExpanded] = useState(false);

  const pick = (emoji: string) => {
    onSelect(emoji);
    setOpen(false);
    setExpanded(false);
  };

  return (
    <Popover
      open={open}
      onOpenChange={(v) => {
        setOpen(v);
        if (!v) setExpanded(false);
      }}
    >
      <PopoverTrigger asChild>
        <button type="button" className="rounded p-1 text-ink-2 hover:bg-hover" title="表情回应" aria-label="表情回应">
          <SmilePlus className="size-3.5" />
        </button>
      </PopoverTrigger>
      <PopoverContent align={align} className={cn("p-1.5", expanded ? "w-[320px]" : "w-auto")}>
        <div className="flex items-center gap-0.5">
          {QUICK_EMOJIS.map((emoji) => (
            <button
              key={emoji}
              type="button"
              onClick={() => pick(emoji)}
              className="flex size-7 items-center justify-center rounded text-base transition-transform hover:scale-110 hover:bg-hover"
            >
              {emoji}
            </button>
          ))}
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            className="ml-0.5 rounded px-1.5 py-1 text-[11px] text-ink-2 hover:bg-hover"
          >
            {expanded ? "收起" : "更多"}
          </button>
        </div>
        {expanded && (
          <div className="mt-1.5 max-h-[220px] overflow-y-auto border-t border-line pt-1.5">
            {EMOJI_GROUPS.map((g) => (
              <div key={g.label} className="mb-1.5">
                <div className="px-1 pb-0.5 text-[11px] font-medium text-ink-3">{g.label}</div>
                <div className="grid grid-cols-9 gap-0.5">
                  {g.items.map((e) => (
                    <button
                      key={e}
                      type="button"
                      onClick={() => pick(e)}
                      className="flex size-7 items-center justify-center rounded text-lg hover:bg-hover"
                    >
                      {e}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function InlineMessageEditor({
  initialContent,
  onSave,
  onCancel,
}: {
  initialContent: unknown;
  onSave: (doc: unknown) => Promise<void>;
  onCancel: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [empty, setEmpty] = useState(false);
  const handlersRef = useRef<{ save: () => void; cancel: () => void }>({ save: () => {}, cancel: onCancel });

  const editor = useEditor({
    immediatelyRender: false,
    content: (initialContent as never) ?? "",
    extensions: [
      StarterKit.configure({
        undoRedo: {},
        hardBreak: {},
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
      Mention.configure({ HTMLAttributes: { class: "doc-mention" } }),
    ],
    editorProps: {
      attributes: {
        class: "min-w-[200px] max-w-[440px] rounded-md border border-accent bg-canvas px-2.5 py-1.5 text-[14px] leading-relaxed text-ink outline-none",
        spellcheck: "false",
      },
      handleKeyDown: (view, event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          handlersRef.current.cancel();
          return true;
        }
        if (event.key === "Enter" && !event.shiftKey && !event.isComposing && !view.composing && event.keyCode !== 229) {
          event.preventDefault();
          handlersRef.current.save();
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor: ed }) => setEmpty(ed.isEmpty),
  });

  useEffect(() => {
    editor?.commands.focus("end");
  }, [editor]);

  const submit = async () => {
    if (!editor || editor.isDestroyed || editor.isEmpty || saving) return;
    setSaving(true);
    try {
      await onSave(JSON.parse(JSON.stringify(editor.getJSON())));
    } finally {
      setSaving(false);
    }
  };

  useEffect(() => {
    handlersRef.current = { save: () => void submit(), cancel: onCancel };
  });

  return (
    <div className="flex flex-col gap-1.5">
      <EditorContent editor={editor} />
      <div className="flex items-center justify-end gap-1.5">
        <span className="mr-auto text-[11px] text-ink-3">Esc 取消 · Enter 保存</span>
        <button
          type="button"
          onClick={onCancel}
          disabled={saving}
          className="rounded px-2 py-0.5 text-xs text-ink-2 hover:bg-hover"
        >
          取消
        </button>
        <button
          type="button"
          onClick={() => void submit()}
          disabled={empty || saving}
          className="rounded bg-accent px-2.5 py-0.5 text-xs font-medium text-white hover:bg-accent-hover disabled:opacity-50"
        >
          {saving ? "保存中…" : "保存"}
        </button>
      </div>
    </div>
  );
}

type ReceiptData = {
  read: UserLite[];
  unread: UserLite[];
};

function GroupReceiptStatus({
  conv,
  msg,
  meId,
  members,
  open: controlledOpen,
  onOpenChange,
}: {
  conv: ConversationDTO;
  msg: MessageDTO;
  meId: string;
  members?: GroupMember[];
  open?: boolean;
  onOpenChange?: (v: boolean) => void;
}) {
  const [innerOpen, setInnerOpen] = useState(false);
  const open = controlledOpen ?? innerOpen;
  const setOpen = (v: boolean) => {
    setInnerOpen(v);
    onOpenChange?.(v);
  };
  const [loading, setLoading] = useState(false);
  const [data, setData] = useState<ReceiptData | null>(null);
  const remarks = useRemarks();

  const others = (members ?? []).filter((m) => m.id !== meId);
  const totalOthers = others.length > 0 ? others.length : Math.max(0, conv.memberCount - 1);
  // v5 Phase 3：私密支线消息的已读看各人在该支线上的已读位置（按消息 id 取，只列支线受众），不能用公开 lastReadSeq 推算
  const branch = !!msg.orcaBranch;
  const receiptUrl = `/api/im/conversations/${conv.id}/receipts?seq=${msg.seq}${branch ? `&messageId=${encodeURIComponent(msg.id)}` : ""}`;

  useEffect(() => {
    if ((!open && !branch) || totalOthers <= 0) return;
    let alive = true;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setLoading(true);
    void fetch(receiptUrl, { cache: "no-store" })
      .then((res) => (res.ok ? (res.json() as Promise<ReceiptData>) : null))
      .then((json) => {
        if (alive && json) setData(json);
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [open, branch, totalOthers, receiptUrl]);

  const total = branch ? (data ? data.read.length + data.unread.length : 0) : totalOthers;
  if (total <= 0) return null;

  const readCount = branch ? (data?.read.length ?? 0) : others.filter((m) => (m.lastReadSeq ?? 0) >= msg.seq).length;
  const label = readCount >= total ? "全部已读" : readCount > 0 ? `${readCount}人已读` : "未读";

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        className="mt-0.5 inline-flex items-center gap-0.5 text-[11px] text-ink-3 hover:text-accent"
      >
        {readCount >= total ? <CheckCheck className="size-3 text-accent" /> : <Check className="size-3" />}
        <span>{label}</span>
      </button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent title="消息已读详情" size="sm">
          {loading && !data ? (
            <div className="flex h-24 items-center justify-center">
              <span className="size-5 animate-spin rounded-full border-2 border-line-strong border-t-accent" />
            </div>
          ) : data ? (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="mb-2 text-xs font-medium text-ink-2">已读（{data.read.length}）</div>
                <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
                  {data.read.length === 0 ? (
                    <div className="text-xs text-ink-3">暂无</div>
                  ) : (
                    data.read.map((u) => (
                      <div key={u.id} className="flex items-center gap-2 text-[13px] text-ink">
                        <Avatar name={displayName(remarks, u.id, u.name)} color={u.avatarColor} size={22} />
                        <span className="truncate">{displayName(remarks, u.id, u.name)}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
              <div className="border-l border-line pl-3">
                <div className="mb-2 text-xs font-medium text-ink-2">未读（{data.unread.length}）</div>
                <div className="flex max-h-60 flex-col gap-1.5 overflow-y-auto">
                  {data.unread.length === 0 ? (
                    <div className="text-xs text-ink-3">全部已读</div>
                  ) : (
                    data.unread.map((u) => (
                      <div key={u.id} className="flex items-center gap-2 text-[13px] text-ink-2">
                        <Avatar name={displayName(remarks, u.id, u.name)} color={u.avatarColor} size={22} />
                        <span className="truncate">{displayName(remarks, u.id, u.name)}</span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          ) : (
            <div className="py-4 text-center text-xs text-ink-3">加载失败</div>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

function EmojiPickerDialog({
  open,
  onOpenChange,
  onSelect,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  onSelect: (emoji: string) => void;
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent title="选择表情回应" size="sm">
        <div className="max-h-[300px] overflow-y-auto pr-1">
          {EMOJI_GROUPS.map((g) => (
            <div key={g.label} className="mb-2.5">
              <div className="px-1 pb-1 text-xs font-medium text-ink-3">{g.label}</div>
              <div className="grid grid-cols-8 gap-1">
                {g.items.map((e) => (
                  <button
                    key={e}
                    type="button"
                    onClick={() => {
                      onSelect(e);
                      onOpenChange(false);
                    }}
                    className="flex size-8 items-center justify-center rounded-md text-xl hover:bg-hover"
                  >
                    {e}
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function MessageItem({
  msg,
  conv,
  me,
  grouped,
  onReply,
  inThread = false,
  members,
  onOpenThread,
  highlighted = false,
}: {
  msg: MessageDTO;
  conv: ConversationDTO;
  me: UserLite;
  /** 与上一条同发送者且间隔 <5min：不重复头像/姓名 */
  grouped: boolean;
  onReply?: (msg: MessageDTO) => void;
  inThread?: boolean;
  members?: GroupMember[];
  onOpenThread?: (msg: MessageDTO) => void;
  highlighted?: boolean;
}) {
  const { run } = useAction();
  const studio = useAiStudio();
  const quickTask = useQuickTask();
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);
  const [emojiDialogOpen, setEmojiDialogOpen] = useState(false);
  const [mediaPreviewOpen, setMediaPreviewOpen] = useState(false);
  const [receiptOpen, setReceiptOpen] = useState(false);
  const longPress = useLongPress(() => setSheetOpen(true));
  const remarks = useRemarks();
  const senderName = msg.sender ? displayName(remarks, msg.sender.id, msg.sender.name) : null;

  const isSystemOrRecalled = msg.type === "SYSTEM" || msg.recalled;
  const mine = msg.sender?.id === me.id;
  const isCard = msg.type === "CARD";
  const isImage = msg.type === "IMAGE";
  const isFile = msg.type === "FILE";
  const frameless = !editing && (isCard || isImage || isFile);
  const card = isCard ? (msg.content as Card | null) : null;
  const img = isImage ? (msg.content as ImageContent | null) : null;
  const file = isFile ? (msg.content as FileContent | null) : null;
  const canRecall = mine && (msg.type === "TEXT" || isImage || isFile);
  const canEdit = mine && msg.type === "TEXT";
  const canThread = !inThread && conv.type !== "BOT" && !!onOpenThread;
  const attachment = img ?? file;
  const canPreviewFile = file ? filePreviewMode({ fileName: file.filename, mimeType: file.mimeType, size: file.size }) !== "download" : false;
  const otherMembersCount = (members ?? []).filter((m) => m.id !== me.id).length;
  const totalGroupOthers = otherMembersCount > 0 ? otherMembersCount : Math.max(0, conv.memberCount - 1);
  const showGroupReceipt = mine && !inThread && conv.type === "GROUP" && totalGroupOthers > 0;

  const copy = () => {
    void copyText(msg.text).then((ok) => {
      if (!ok) {
        toast.error("当前连接不允许写入剪贴板，请长按文字手动复制");
        showCopyFallback(msg.text, "消息");
        return;
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };
  const startEdit = () => {
    if (Date.now() - new Date(msg.createdAt).getTime() >= EDIT_MS) {
      toast.error("发送超过 24 小时，无法编辑");
      return;
    }
    setEditing(true);
  };
  const recall = () => {
    if (Date.now() - new Date(msg.createdAt).getTime() >= RECALL_MS) {
      toast.error("发送超过 2 分钟，无法撤回");
      return;
    }
    void run(() => recallMessageAction(msg.id), { refresh: false });
  };
  const stopAi = () => {
    void run(() => stopAiGenerationAction({ conversationId: conv.id, botUserId: msg.sender?.id }), {
      refresh: false,
      success: "已停止生成",
    });
  };

  const buildMenu = (selectionText = "", codeBlockText: string | null = null) =>
    buildMessageMenuItems({
      msg,
      conv,
      meId: me.id,
      inThread,
      canReply: Boolean(onReply),
      canOpenThread: Boolean(onOpenThread),
      showGroupReceipt,
      studioEnabled: Boolean(studio?.enabled),
      selectionText,
      codeBlockText,
      canPreviewFile,
      onReact: (emoji) => void toggleReactionAction(conv.id, msg.id, emoji),
      onOpenMoreEmojis: () => setEmojiDialogOpen(true),
      onReply: onReply ? () => onReply(msg) : undefined,
      onOpenThread: onOpenThread ? () => onOpenThread(msg) : undefined,
      onCopySelection: (sel) => void copyWithToast(sel, "已复制选中文字", { label: "选中文字" }),
      onCopyFull: copy,
      onCopyCode: (code) => void copyWithToast(code, "已复制代码块", { label: "代码块" }),
      onCopyLink: () => {
        const path = `/messages/${conv.id}?seq=${msg.seq}`;
        const url = typeof window !== "undefined" ? `${window.location.origin}${path}` : path;
        void copyWithToast(url, "已复制消息链接", { label: "消息链接" });
      },
      onPreviewAttachment: attachment ? () => setMediaPreviewOpen(true) : undefined,
      onDownloadAttachment: attachment ? () => downloadUrl(attachment.url, attachment.filename) : undefined,
      onOpenGroupReceipt: showGroupReceipt ? () => setReceiptOpen(true) : undefined,
      onStopAi: stopAi,
      onSendToStudio: studio?.enabled ? (prompt) => studio.run(prompt) : undefined,
      // 私密支线消息不能转成任务（任务卡片会公开到群里）
      onConvertToTask: quickTask && canConvertMessage(msg) && !msg.orcaBranch ? () => quickTask.open({ message: msg }) : undefined,
      onEdit: canEdit ? startEdit : undefined,
      onRecall: canRecall ? recall : undefined,
    });

  const contextMenu = useContextMenuProps(
    (ctx) => buildMenu(ctx.selectionText, ctx.codeBlockText),
    { disabled: editing || isSystemOrRecalled, selectionPolicy: "include-copy" },
  );

  if (msg.type === "SYSTEM") {
    return (
      <div className="px-4 py-1 text-center text-xs text-ink-3" id={`msg-${msg.id}`} data-seq={msg.seq}>
        {msg.text}
      </div>
    );
  }
  if (msg.recalled) {
    return (
      <div className="px-4 py-1 text-center text-xs text-ink-3" id={`msg-${msg.id}`} data-seq={msg.seq}>
        {msg.sender?.id === me.id ? "你" : (senderName ?? "对方")} 撤回了一条消息
      </div>
    );
  }

  const sheetData = sheetOpen ? toSheetActions(buildMenu(), () => setSheetOpen(false)) : null;

  const bubble = (
    <div
      {...(editing ? {} : longPress)}
      onContextMenu={(e) => {
        if (editing) return;
        longPress.onContextMenu(e);
        contextMenu.onContextMenu(e);
      }}
      data-msg-bubble={msg.id}
      className={cn(
        // 外层列宽由内容决定，气泡上的百分比上限会循环缩小导致短文本也折行，所以百分比限宽放在行容器上
        "group/bubble relative w-fit rounded-[12px] px-3.5 py-2.5 text-[14.5px] leading-relaxed pointer-coarse:select-none pointer-coarse:[-webkit-touch-callout:none]",
        BUBBLE_MAX_WIDTH,
        inThread && "max-w-[270px]",
        mine ? "rounded-tr-[4px] bg-[var(--surface-sunken)] text-ink" : "rounded-tl-[4px] border border-line bg-canvas text-ink",
        frameless && "border-none bg-transparent p-0",
      )}
    >
      {/* 回复引用 */}
      {msg.replyTo && !editing && (
        <button
          onClick={() => scrollToMsg(msg.replyTo!.id)}
          className={cn(
            "mb-1 block w-full border-l-2 pl-2 text-left text-xs",
            mine ? "border-accent/50 text-ink-2" : "border-line-strong text-ink-3",
            frameless && "rounded-md bg-canvas p-2",
          )}
        >
          <span className="font-medium">{msg.replyTo.senderName ? displayName(remarks, msg.replyTo.senderId, msg.replyTo.senderName) : "消息"}：</span>
          {msg.replyTo.recalled ? "消息已撤回" : markdownPreview(msg.replyTo.text).slice(0, 80)}
        </button>
      )}
      {editing ? (
        <InlineMessageEditor
          initialContent={msg.content}
          onCancel={() => setEditing(false)}
          onSave={async (doc) => {
            const ok = await editMsg(conv.id, msg.id, doc);
            if (ok) setEditing(false);
          }}
        />
      ) : isCard ? (
        card ? (
          <CardView messageId={msg.id} card={card} meId={me.id} />
        ) : (
          <div className="rounded-md bg-panel-soft p-3 text-xs text-ink-3">卡片内容不可用</div>
        )
      ) : isImage ? (
        img ? (
          <ImageMessage img={img} open={mediaPreviewOpen} onOpenChange={setMediaPreviewOpen} />
        ) : (
          <div className="rounded-md bg-panel-soft p-3 text-xs text-ink-3">图片不可用</div>
        )
      ) : isFile ? (
        file ? (
          <FileMessage file={file} previewOpen={mediaPreviewOpen} onPreviewOpenChange={setMediaPreviewOpen} />
        ) : (
          <div className="rounded-md bg-panel-soft p-3 text-xs text-ink-3">文件不可用</div>
        )
      ) : (
        <MessageContent content={msg.content} meId={me.id} />
      )}
      {!editing && msg.editedAt && (
        <div className="mt-0.5 text-right text-[10px] leading-none text-ink-3">已编辑</div>
      )}
      {!editing && msg.orcaBranch && (
        <div
          className={cn("mt-0.5 flex items-center gap-1 text-[10px] leading-none text-ink-3", mine ? "justify-end" : "justify-start")}
          title="私密支线：只有你和该 Orca Bot 的被授权人能看到，群里其他人看不到"
          data-orca-branch
        >
          <Lock className="size-2.5" />
          仅授权可见
        </div>
      )}
      {!editing && msg.links?.map((r) => <RefPreviewCard key={`${r.type}:${r.id}`} r={r} mine={mine} />)}

      {/* 悬浮工具条 */}
      {!editing && (
        <div
          className={cn(
            "absolute -top-3.5 z-10 hidden items-center gap-0.5 rounded-md border border-line bg-canvas p-0.5 shadow-card group-hover/bubble:flex",
            moreMenuOpen && "flex",
            mine ? "right-0" : "left-0",
          )}
        >
          <ReactionPicker
            align={mine ? "end" : "start"}
            onSelect={(emoji) => void toggleReactionAction(conv.id, msg.id, emoji)}
          />
          {onReply && !inThread && (
            <button onClick={() => onReply(msg)} className="rounded p-1 text-ink-2 hover:bg-hover" title="引用回复">
              <MessageSquareReply className="size-3.5" />
            </button>
          )}
          {canThread && (
            <button onClick={() => onOpenThread(msg)} className="rounded p-1 text-ink-2 hover:bg-hover" title="话题回复">
              <MessageSquareText className="size-3.5" />
            </button>
          )}
          {canEdit && (
            <button
              onClick={startEdit}
              className="rounded p-1 text-ink-2 hover:bg-hover"
              title="编辑"
            >
              <Pencil className="size-3.5" />
            </button>
          )}
          {!isImage && !isFile && (
            <button onClick={copy} className="rounded p-1 text-ink-2 hover:bg-hover" title="复制">
              {copied ? <Check className="size-3.5 text-tag-green-ink" /> : <Copy className="size-3.5" />}
            </button>
          )}
          {attachment && (
            <button onClick={() => downloadUrl(attachment.url, attachment.filename)} className="rounded p-1 text-ink-2 hover:bg-hover" title="下载">
              <Download className="size-3.5" />
            </button>
          )}
          {canRecall && (
            <button
              onClick={recall}
              className="rounded p-1 text-ink-2 hover:bg-hover"
              title="撤回"
            >
              <Undo2 className="size-3.5" />
            </button>
          )}
          <ActionDropdownMenu
            items={() => buildMenu()}
            open={moreMenuOpen}
            onOpenChange={setMoreMenuOpen}
            align={mine ? "end" : "start"}
            trigger={
              <button type="button" className="rounded p-1 text-ink-2 hover:bg-hover" title="更多操作" aria-label="更多消息操作">
                <Ellipsis className="size-3.5" />
              </button>
            }
          />
        </div>
      )}
    </div>
  );

  const isBotMsg = !msg.sender && conv.type === "BOT";
  const showDirectReceipt = mine && !inThread && conv.type === "DIRECT";
  const directRead = (conv.peerLastReadSeq ?? 0) >= msg.seq;

  return (
    <div
      id={`msg-${msg.id}`}
      data-seq={msg.seq}
      className={cn(
        "flex px-4 md:px-5 transition-colors duration-medium pointer-coarse:select-none",
        inThread && "px-3 md:px-3",
        mine ? "justify-end" : "justify-start",
        grouped ? "pt-0.5" : "pt-3",
        highlighted && "bg-accent-soft/60 py-1.5",
      )}
    >
      <div
        className={cn(
          // 75% 指气泡占消息区的比例，再加上头像列（w-8 + gap-2）
          "flex max-w-full gap-2 max-md:max-w-[88%]",
          !inThread && "md:max-w-[calc(75%+2.5rem)]",
          mine && "flex-row-reverse",
        )}
      >
        {/* 头像占位保持对齐 */}
        <div className="w-8 shrink-0">
          {!grouped &&
            (isBotMsg ? (
              <ConvAvatar conv={conv} size={32} />
            ) : (
              <Avatar name={senderName ?? conv.name} color={msg.sender?.avatarColor ?? conv.avatarColor} size={32} />
            ))}
        </div>
        <div className={cn("min-w-0", mine && "flex flex-col items-end")}>
          {!grouped && !mine && (conv.type === "GROUP" || inThread) && (
            <div className="mb-0.5 truncate px-0.5 text-xs text-ink-3" data-sender-name>
              {senderName ?? "系统"}
            </div>
          )}
          {bubble}

          {/* 表情回应列表 */}
          {msg.reactions.length > 0 && (
            <div className={cn("mt-1 flex flex-wrap gap-1", mine && "justify-end")}>
              {msg.reactions.map((r) => {
                const reactedByMe = r.users.some((u) => u.id === me.id);
                return (
                  <button
                    key={r.emoji}
                    type="button"
                    onClick={() => void toggleReactionAction(conv.id, msg.id, r.emoji)}
                    title={r.users.map((u) => displayName(remarks, u.id, u.name)).join("、")}
                    className={cn(
                      "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs transition-colors duration-instant",
                      reactedByMe
                        ? "border-accent/50 bg-accent-soft text-accent"
                        : "border-line bg-canvas text-ink-2 hover:bg-hover",
                    )}
                  >
                    <span>{r.emoji}</span>
                    <span className="font-medium">{r.users.length}</span>
                  </button>
                );
              })}
            </div>
          )}

          {/* 话题摘要条 */}
          {!inThread && msg.threadCount > 0 && onOpenThread && (
            <button
              type="button"
              onClick={() => onOpenThread(msg)}
              className="mt-1 inline-flex items-center gap-1.5 rounded-md border border-line bg-canvas px-2 py-1 text-xs text-accent transition-colors hover:border-accent/40 hover:bg-accent-soft/40"
            >
              {msg.threadParticipants && msg.threadParticipants.length > 0 && (
                <span className="flex -space-x-1">
                  {msg.threadParticipants.slice(0, 3).map((u) => (
                    <Avatar key={u.id} name={displayName(remarks, u.id, u.name)} color={u.avatarColor} size={16} />
                  ))}
                </span>
              )}
              <span className="font-medium">{msg.threadCount} 条回复</span>
              {msg.threadLastAt && <span className="text-[11px] text-ink-3">{convTime(msg.threadLastAt)}</span>}
            </button>
          )}

          {/* 已读回执 */}
          {showDirectReceipt && (
            <div className="mt-0.5 flex items-center gap-0.5 text-[11px] text-ink-3">
              {directRead ? (
                <>
                  <CheckCheck className="size-3 text-accent" />
                  <span>已读</span>
                </>
              ) : (
                <>
                  <Check className="size-3" />
                  <span>未读</span>
                </>
              )}
            </div>
          )}
          {showGroupReceipt && (
            <GroupReceiptStatus
              conv={conv}
              msg={msg}
              meId={me.id}
              members={members}
              open={receiptOpen}
              onOpenChange={setReceiptOpen}
            />
          )}
        </div>
      </div>
      <ActionSheet
        open={sheetOpen}
        onOpenChange={setSheetOpen}
        title="消息操作"
        actions={sheetData?.actions ?? []}
        header={sheetData?.header}
      />
      <EmojiPickerDialog
        open={emojiDialogOpen}
        onOpenChange={setEmojiDialogOpen}
        onSelect={(emoji) => void toggleReactionAction(conv.id, msg.id, emoji)}
      />
    </div>
  );
}

/** 发送中的乐观气泡 / 失败气泡 */
export function PendingItem({
  text,
  failed,
  onRetry,
  onDiscard,
}: {
  text: string;
  failed: boolean;
  onRetry: () => void;
  onDiscard: () => void;
}) {
  return (
    <div className="flex justify-end px-4 pt-0.5 md:px-5">
      <div className="flex max-w-[75%] items-center gap-1.5 max-md:max-w-[88%]">
        {failed ? (
          <>
            <button onClick={onRetry} className="text-xs text-danger hover:underline">
              发送失败，点击重试
            </button>
            <button onClick={onDiscard} className="text-xs text-ink-3 hover:underline">
              删除
            </button>
          </>
        ) : (
          <span className="size-3.5 animate-spin rounded-full border-2 border-line-strong border-t-accent" />
        )}
        <div className={cn("w-fit min-w-0 rounded-[12px] rounded-tr-[4px] bg-[var(--surface-sunken)] px-3.5 py-2.5 text-[14.5px] leading-relaxed text-ink opacity-70", BUBBLE_MAX_WIDTH)}>
          <SimpleMarkdown source={text} compact />
        </div>
      </div>
    </div>
  );
}
