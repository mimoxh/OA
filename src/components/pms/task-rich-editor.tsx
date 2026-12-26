"use client";

/**
 * 任务描述与任务评论富文本插图编辑器（<TaskRichEditor />）与渲染器（<TaskRichContent />）：
 * - 存储格式为标准 GFM Markdown，100% 向下兼容历史纯文本与带 @成员 的评论；
 * - 工具栏支持粗体、斜体、无序列表、有序列表、待办勾选框、引用、代码块、链接、插入图片，以及「编辑 / 预览」切换；
 * - 支持剪贴板 Ctrl/Cmd+V 粘贴截图与拖拽图片：已有 taskId 直接上传 scope="INLINE"，新建任务弹窗内先用 blob: 预览并在创建后自动上传替换；
 * - 评论模式完整保留输入 @ 弹出候选成员列表；渲染态自动把 /docs/<id> 转为 DocLinkChip（点击滑出 DocPeekPanel），点击内联图片打开灯箱放大预览。
 */
import { Fragment, useMemo, useRef, useState, type ClipboardEvent, type DragEvent, type ReactNode } from "react";
import {
  Bold,
  CheckSquare,
  Code2,
  Eye,
  ImagePlus,
  Italic,
  Link2,
  List,
  ListOrdered,
  Loader2,
  Pencil,
  Quote,
} from "lucide-react";
import { toast } from "sonner";
import { Avatar } from "@/components/ui/avatar";
import { SimpleMarkdown } from "@/components/oa/markdown";
import { DocLinkChip } from "@/components/base/cells/doc-link-cell";
import { parseDocLinkId } from "@/lib/base/core/doc-link";
import type { UserOption } from "@/lib/members";
import { isInlineDisplayImageMime, type TaskAttachmentDTO } from "@/lib/pms/task-attachment-types";
import {
  applyToolbarCommand,
  extractMarkdownImages,
  insertMarkdownImage,
  splitMentionSegments,
  type ToolbarAction,
} from "@/lib/pms/task-rich";
import { cn } from "@/lib/utils";
import { TaskImageLightbox, type LightboxImage } from "./task-image-lightbox";

const INLINE_IMAGE_ACCEPT = "image/png,image/jpeg,image/webp,image/gif,image/bmp,.png,.jpg,.jpeg,.webp,.gif,.bmp";

function fallbackInlineFileName(): string {
  return `screenshot-${Date.now()}.png`;
}

function readImageDimensions(file: File): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    if (typeof window === "undefined") return resolve(null);
    const url = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve({ width: img.naturalWidth, height: img.naturalHeight });
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve(null);
    };
    img.src = url;
  });
}

// ───────────── 富文本渲染器（描述 / 评论 / 编辑器预览共用） ─────────────

export function TaskRichContent({
  content,
  memberNames = [],
  compact = false,
  className,
  onPeekDoc,
}: {
  content: string;
  memberNames?: readonly string[];
  compact?: boolean;
  className?: string;
  onPeekDoc?: (docId: string) => void;
}) {
  const [lightboxIdx, setLightboxIdx] = useState<number | null>(null);
  const images = useMemo<LightboxImage[]>(
    () => extractMarkdownImages(content).map((it) => ({ src: it.src, alt: it.alt })),
    [content],
  );

  const openImage = (src: string, alt: string) => {
    const idx = images.findIndex((x) => x.src === src);
    setLightboxIdx(idx >= 0 ? idx : 0);
    if (idx < 0 && src) {
      setFallbackImg({ src, alt });
    }
  };
  const [fallbackImg, setFallbackImg] = useState<LightboxImage | null>(null);
  const lightboxImages = images.length > 0 ? images : fallbackImg ? [fallbackImg] : [];

  const renderLink = ({ href, children, key, className: cls }: { href: string; children: ReactNode; key: string; className: string }) => {
    const docId = parseDocLinkId(href);
    if (docId) {
      return <DocLinkChip key={key} docId={docId} onPeekDoc={onPeekDoc} className="mx-0.5" />;
    }
    const external = /^https?:/i.test(href);
    return (
      <a
        key={key}
        href={href}
        className={cls}
        onClick={(e) => e.stopPropagation()}
        {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
      >
        {children}
      </a>
    );
  };

  const renderImage = ({ src, alt, key }: { src: string; alt: string; key: string }) => (
    <button
      key={key}
      type="button"
      data-task-inline-image={src}
      onClick={(e) => {
        e.stopPropagation();
        openImage(src, alt);
      }}
      className="my-1.5 mr-2 inline-block max-w-full overflow-hidden rounded-lg border border-line bg-sidebar/40 align-middle transition hover:border-accent/50 hover:shadow-xs"
      title={`点击放大预览：${alt || "图片"}`}
    >
      {/* eslint-disable-next-line @next/next/no-img-element */}
      <img
        src={src}
        alt={alt || "图片"}
        loading="lazy"
        className={cn("max-w-full object-contain", compact ? "max-h-[200px]" : "max-h-[300px]")}
      />
    </button>
  );

  const renderText = memberNames.length
    ? (seg: string, key: string) => {
        const parts = splitMentionSegments(seg, memberNames);
        if (parts.length === 1 && parts[0].type === "text") return seg;
        return (
          <Fragment key={key}>
            {parts.map((p, idx) =>
              p.type === "mention" ? (
                <span key={idx} className="rounded bg-accent-soft px-1 py-px font-medium text-accent" data-task-mention={p.name}>
                  {p.raw}
                </span>
              ) : (
                <Fragment key={idx}>{p.text}</Fragment>
              ),
            )}
          </Fragment>
        );
      }
    : undefined;

  return (
    <div className={cn("min-w-0 max-w-full", className)} data-task-rich-content>
      <SimpleMarkdown
        source={content}
        compact={compact}
        className={compact ? "text-sm leading-relaxed text-ink" : "text-sm leading-relaxed text-ink"}
        renderLink={renderLink}
        renderImage={renderImage}
        renderText={renderText}
      />
      <TaskImageLightbox
        open={lightboxIdx !== null}
        onOpenChange={(v) => {
          if (!v) {
            setLightboxIdx(null);
            setFallbackImg(null);
          }
        }}
        images={lightboxImages}
        initialIndex={lightboxIdx ?? 0}
      />
    </div>
  );
}

// ───────────── 富文本插图编辑器 ─────────────

const TOOLBAR_ITEMS: Array<{ key: ToolbarAction; label: string; icon: ReactNode; shortcut?: string }> = [
  { key: "bold", label: "粗体", icon: <Bold className="size-3.5" />, shortcut: "Ctrl/⌘+B" },
  { key: "italic", label: "斜体", icon: <Italic className="size-3.5" />, shortcut: "Ctrl/⌘+I" },
  { key: "ul", label: "无序列表", icon: <List className="size-3.5" /> },
  { key: "ol", label: "有序列表", icon: <ListOrdered className="size-3.5" /> },
  { key: "todo", label: "待办清单", icon: <CheckSquare className="size-3.5" /> },
  { key: "quote", label: "引用", icon: <Quote className="size-3.5" /> },
  { key: "code", label: "代码块", icon: <Code2 className="size-3.5" /> },
  { key: "link", label: "插入链接", icon: <Link2 className="size-3.5" /> },
];

export function TaskRichEditor({
  value,
  onChange,
  taskId,
  onStageInlineImage,
  members = [],
  placeholder = "支持 Markdown 排版，可直接粘贴截图或拖入图片…",
  rows = 4,
  maxLength = 50000,
  disabled = false,
  autoFocus = false,
  compact = false,
  onSubmitShortcut,
  onCancel,
  testId,
  className,
}: {
  value: string;
  onChange: (next: string) => void;
  /** 已有任务 ID 时粘贴/插入图片直接上传 scope="INLINE"；新建任务弹窗内传 null/undefined 并提供 onStageInlineImage */
  taskId?: string | null;
  onStageInlineImage?: (file: File) => string;
  /** 传入后支持输入 @ 弹出候选成员列表（任务评论） */
  members?: UserOption[];
  placeholder?: string;
  rows?: number;
  maxLength?: number;
  disabled?: boolean;
  autoFocus?: boolean;
  compact?: boolean;
  onSubmitShortcut?: () => void;
  onCancel?: () => void;
  testId?: string;
  className?: string;
}) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [mode, setMode] = useState<"edit" | "preview">("edit");
  const [uploading, setUploading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [activeMention, setActiveMention] = useState(0);

  const memberNames = useMemo(() => members.map((m) => m.name), [members]);
  const matches = useMemo(
    () => (mention && members.length ? members.filter((m) => m.name.toLowerCase().includes(mention.query.toLowerCase())).slice(0, 6) : []),
    [mention, members],
  );

  const detectMention = (text: string, caret: number) => {
    if (!members.length) return;
    const before = text.slice(0, caret);
    const m = /(^|\s)@([^\s@]{0,20})$/.exec(before);
    if (m) {
      setMention({ start: caret - m[2].length - 1, query: m[2] });
      setActiveMention(0);
    } else {
      setMention(null);
    }
  };

  const pickMention = (u: UserOption) => {
    if (!mention) return;
    const caret = mention.start + 1 + mention.query.length;
    const next = `${value.slice(0, mention.start)}@${u.name} ${value.slice(caret)}`;
    onChange(next);
    setMention(null);
    const pos = mention.start + u.name.length + 2;
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(pos, pos);
    });
  };

  const runToolbar = (action: ToolbarAction) => {
    if (disabled) return;
    if (mode !== "edit") setMode("edit");
    const el = textareaRef.current;
    const start = el?.selectionStart ?? value.length;
    const end = el?.selectionEnd ?? value.length;
    const res = applyToolbarCommand(value, start, end, action);
    onChange(res.value.slice(0, maxLength));
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
      textareaRef.current?.setSelectionRange(res.selStart, res.selEnd);
    });
  };

  const handleImageFiles = async (files: File[]) => {
    if (disabled || uploading) return;
    const valid = files.filter((f) => f.size > 0 && (isInlineDisplayImageMime(f.type) || /\.(png|jpe?g|webp|gif|bmp)$/i.test(f.name)));
    if (!valid.length) {
      toast.error("内联插图仅支持 PNG / JPG / WebP / GIF / BMP 格式图片");
      return;
    }

    let currentText = value;
    let cursor = textareaRef.current?.selectionStart ?? currentText.length;

    if (!taskId) {
      if (!onStageInlineImage) {
        toast.error("暂不支持在此处插入图片");
        return;
      }
      for (const file of valid) {
        const blobUrl = onStageInlineImage(file);
        const inserted = insertMarkdownImage(currentText, cursor, file.name || "截图.png", blobUrl);
        currentText = inserted.value.slice(0, maxLength);
        cursor = Math.min(inserted.cursor, currentText.length);
      }
      onChange(currentText);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(cursor, cursor);
      });
      return;
    }

    setUploading(true);
    try {
      for (const file of valid) {
        const dims = await readImageDimensions(file);
        const fd = new FormData();
        fd.set("scope", "INLINE");
        fd.append("files", file, file.name || fallbackInlineFileName());
        if (dims) {
          fd.set("width", String(dims.width));
          fd.set("height", String(dims.height));
        }
        const res = await fetch(`/api/pms/tasks/${encodeURIComponent(taskId)}/attachments`, {
          method: "POST",
          body: fd,
        });
        const body = (await res.json().catch(() => null)) as { attachment?: TaskAttachmentDTO; attachments?: TaskAttachmentDTO[]; error?: string } | null;
        const att = body?.attachment ?? body?.attachments?.[0];
        if (!res.ok || !att?.url) {
          toast.error(body?.error ?? `图片上传失败（${res.status}）`);
          continue;
        }
        const inserted = insertMarkdownImage(currentText, cursor, att.fileName, att.url);
        currentText = inserted.value.slice(0, maxLength);
        cursor = Math.min(inserted.cursor, currentText.length);
      }
      onChange(currentText);
      requestAnimationFrame(() => {
        textareaRef.current?.focus();
        textareaRef.current?.setSelectionRange(cursor, cursor);
      });
    } catch {
      toast.error("网络错误，图片上传失败");
    } finally {
      setUploading(false);
    }
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imgFiles: File[] = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (imgFiles.length > 0) {
      e.preventDefault();
      void handleImageFiles(imgFiles);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    const files = Array.from(e.dataTransfer?.files ?? []).filter((f) => f.type.startsWith("image/"));
    if (!files.length) return;
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    if (mode !== "edit") setMode("edit");
    void handleImageFiles(files);
  };

  return (
    <div
      data-testid={testId}
      data-task-rich-editor
      onDragOver={(e) => {
        if (Array.from(e.dataTransfer?.types ?? []).includes("Files")) {
          e.preventDefault();
          setDragOver(true);
        }
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      className={cn(
        "relative min-w-0 rounded-md border border-line-strong bg-canvas transition-colors focus-within:border-accent focus-within:ring-[3px] focus-within:ring-accent/15",
        dragOver && "border-accent bg-accent/5 ring-[3px] ring-accent/20",
        disabled && "opacity-70",
        className,
      )}
    >
      {/* 工具栏 */}
      <div className="flex flex-wrap items-center justify-between gap-1 border-b border-line bg-sidebar/60 px-1.5 py-1">
        <div className="flex flex-wrap items-center gap-0.5">
          {TOOLBAR_ITEMS.map((item) => (
            <button
              key={item.key}
              type="button"
              disabled={disabled || uploading}
              title={item.shortcut ? `${item.label}（${item.shortcut}）` : item.label}
              aria-label={item.label}
              data-rich-tool={item.key}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => runToolbar(item.key)}
              className="flex size-6 items-center justify-center rounded text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-40"
            >
              {item.icon}
            </button>
          ))}
          <span className="mx-0.5 h-3.5 w-px bg-line" aria-hidden />
          <button
            type="button"
            disabled={disabled || uploading}
            title="插入图片（也可 Ctrl/Cmd+V 粘贴截图或直接拖入）"
            aria-label="插入图片"
            data-rich-tool="image"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex h-6 items-center gap-1 rounded px-1.5 text-xs text-ink-2 hover:bg-hover hover:text-ink disabled:opacity-40"
          >
            {uploading ? <Loader2 className="size-3.5 animate-spin text-accent" /> : <ImagePlus className="size-3.5" />}
            <span className="max-sm:hidden">{uploading ? "上传中…" : "图片"}</span>
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept={INLINE_IMAGE_ACCEPT}
            multiple
            className="hidden"
            onChange={(e) => {
              const list = Array.from(e.target.files ?? []);
              e.target.value = "";
              if (list.length) void handleImageFiles(list);
            }}
          />
        </div>

        <div className="inline-flex shrink-0 items-center rounded bg-hover/80 p-0.5 text-[11px]">
          <button
            type="button"
            data-rich-mode="edit"
            onClick={() => setMode("edit")}
            className={cn(
              "inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors",
              mode === "edit" ? "bg-canvas text-ink shadow-2xs" : "text-ink-2 hover:text-ink",
            )}
          >
            <Pencil className="size-3" />
            编辑
          </button>
          <button
            type="button"
            data-rich-mode="preview"
            onClick={() => setMode("preview")}
            className={cn(
              "inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium transition-colors",
              mode === "preview" ? "bg-canvas text-ink shadow-2xs" : "text-ink-2 hover:text-ink",
            )}
          >
            <Eye className="size-3" />
            预览
          </button>
        </div>
      </div>

      {/* 编辑区 / 预览区 */}
      {mode === "edit" ? (
        <textarea
          ref={textareaRef}
          autoFocus={autoFocus}
          rows={rows}
          value={value}
          maxLength={maxLength}
          disabled={disabled}
          placeholder={placeholder}
          onPaste={handlePaste}
          onChange={(e) => {
            onChange(e.target.value);
            detectMention(e.target.value, e.target.selectionStart);
          }}
          onKeyDown={(e) => {
            if (mention && matches.length) {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveMention((a) => (a + 1) % matches.length);
                return;
              }
              if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveMention((a) => (a - 1 + matches.length) % matches.length);
                return;
              }
              if (e.key === "Enter" || e.key === "Tab") {
                e.preventDefault();
                pickMention(matches[activeMention]);
                return;
              }
              if (e.key === "Escape") {
                e.preventDefault();
                e.stopPropagation();
                setMention(null);
                return;
              }
            }
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "b") {
              e.preventDefault();
              runToolbar("bold");
              return;
            }
            if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "i") {
              e.preventDefault();
              runToolbar("italic");
              return;
            }
            if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && onSubmitShortcut) {
              e.preventDefault();
              onSubmitShortcut();
              return;
            }
            if (e.key === "Escape" && onCancel) {
              e.preventDefault();
              e.stopPropagation();
              onCancel();
            }
          }}
          className="block w-full resize-y bg-transparent px-2.5 py-2 text-sm leading-relaxed text-ink placeholder:text-ink-3 focus:outline-none"
        />
      ) : (
        <div
          className={cn("min-h-[84px] overflow-x-hidden px-3 py-2", compact && "min-h-[68px]")}
          data-rich-preview-pane
        >
          {value.trim() ? (
            <TaskRichContent content={value} memberNames={memberNames} compact={compact} />
          ) : (
            <div className="py-3 text-center text-xs text-ink-3">暂无内容可预览</div>
          )}
        </div>
      )}

      {/* @成员 提及下拉 */}
      {mode === "edit" && mention && matches.length > 0 && (
        <div className="absolute left-2 top-full z-30 mt-1 w-56 rounded-md border border-line bg-canvas p-1 shadow-pop" data-testid="mention-list">
          {matches.map((u, i) => (
            <button
              key={u.id}
              type="button"
              onMouseDown={(e) => {
                e.preventDefault();
                pickMention(u);
              }}
              className={cn("flex h-7 w-full items-center gap-2 rounded px-2 text-left text-sm", i === activeMention ? "bg-hover" : "hover:bg-hover")}
            >
              <Avatar name={u.name} color={u.avatarColor} size={18} />
              <span className="truncate">{u.name}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
