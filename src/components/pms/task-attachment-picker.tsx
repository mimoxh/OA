"use client";

/**
 * 统一三页签任务资料选择弹窗（<TaskAttachmentPickerDialog />）：
 * ① 本地上传（多文件拖拽 / 点选 / 粘贴，先选后确认；预检与逐个上传同附件面板共用 task-upload-client）
 * ② OA 云文档（多选搜索 + 直接粘贴 /docs/<id> 链接，实时格式图标）
 * ③ 聊天文件（跨会话按会话、类型[全部/图片/文件]、文件名搜索多选，带缩略图与分页加载）
 *
 * 支持两种模式：
 * - taskId 非空：确认时直接提交到 POST /api/pms/tasks/[taskId]/attachments，并回调 onAttached；
 * - taskId 为空（新建任务弹窗草稿态）：确认时回调 onDraftPick 返回所选的本地文件 / 云文档 / 聊天文件。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type ClipboardEvent } from "react";
import { Dialog as D } from "radix-ui";
import { format } from "date-fns";
import {
  Check,
  FileText,
  FileUp,
  Image as ImageIcon,
  Link2,
  Loader2,
  MessageSquare,
  Search,
  Trash2,
  Upload,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DocKindIcon, useDocSummary } from "@/components/docs/doc-peek-panel";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { parseDocLinkId } from "@/lib/base/core/doc-link";
import { extractClipboardFiles } from "@/lib/clipboard";
import { UPLOAD_ACCEPT } from "@/lib/docs/upload-formats";
import { formatBytes } from "@/lib/file-preview/kinds";
import {
  isInlineDisplayImageMime,
  type ImFileConversationOption,
  type ImFileSearchItem,
  type TaskAttachmentDTO,
} from "@/lib/pms/task-attachment-types";
import { blockUnsavedClose } from "@/components/ui/dialog";
import { MAX_FILES_PER_BATCH, rejectedUploadsText, TaskUploadError, uploadTaskFileWithProgress, validateTaskUploadFiles } from "@/lib/pms/task-upload-client";
import { cn } from "@/lib/utils";
import { TaskFileDropZone } from "./task-file-drop-zone";
import { TaskUploadProgress } from "./task-upload-queue-list";
import { notifyRenamedUpload } from "./use-task-upload-queue";

export interface DraftDocPick {
  docId: string;
  title?: string;
}

export interface DraftImFilePick {
  attachmentId: string;
  conversationId: string;
  messageId?: string | null;
  fileName: string;
  mimeType: string;
  size: number;
  isImage: boolean;
  previewUrl: string;
}

export interface DraftMediaPick {
  files: File[];
  docs: DraftDocPick[];
  imFiles: DraftImFilePick[];
}

type TabKey = "upload" | "doc" | "im";

type DocHit = { id: string; title: string; icon: string; space: string; kind?: string };

function DocSearchRow({
  hit,
  checked,
  disabled,
  onToggle,
}: {
  hit: DocHit;
  checked: boolean;
  disabled: boolean;
  onToggle: () => void;
}) {
  const summary = useDocSummary(hit.id);
  const title = summary.status === "ok" ? summary.title : hit.title;
  return (
    <button
      type="button"
      disabled={disabled}
      data-picker-doc-hit={hit.id}
      onClick={onToggle}
      className={cn(
        "flex w-full items-center gap-2.5 rounded-md px-2.5 py-2 text-left transition-colors duration-instant",
        disabled ? "cursor-not-allowed opacity-55" : checked ? "bg-accent-soft/70" : "hover:bg-hover",
      )}
    >
      <span
        className={cn(
          "flex size-4 shrink-0 items-center justify-center rounded border",
          checked || disabled ? "border-accent bg-accent text-white" : "border-line-strong bg-canvas",
        )}
      >
        {(checked || disabled) && <Check className="size-3 stroke-[2.5]" />}
      </span>
      <span className="flex size-5 shrink-0 items-center justify-center">
        {summary.status === "ok" ? <DocKindIcon doc={summary} className="size-4" /> : <span className="text-[15px] leading-none">{hit.icon}</span>}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium text-ink">{title}</span>
        <span className="block truncate text-[11px] text-ink-3">{hit.space}</span>
      </span>
      {disabled && <span className="shrink-0 rounded bg-sidebar px-1.5 py-0.5 text-[11px] text-ink-3">已关联</span>}
    </button>
  );
}

export function TaskAttachmentPickerDialog(props: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** 传入 taskId 为实时提交模式；不传为草稿选材模式（供新建任务弹窗使用） */
  taskId?: string | null;
  initialTab?: TabKey;
  existingDocIds?: readonly string[];
  existingImAttachmentIds?: readonly string[];
  /** 还能选几个本地文件（草稿里已有的占名额） */
  maxFiles?: number;
  onAttached?: (created: TaskAttachmentDTO[]) => void;
  onDraftPick?: (pick: DraftMediaPick) => void;
}) {
  return (
    <D.Root open={props.open} onOpenChange={props.onOpenChange}>
      {props.open && <PickerDialogBody {...props} />}
    </D.Root>
  );
}

function PickerDialogBody({
  open,
  onOpenChange,
  taskId,
  initialTab = "upload",
  existingDocIds = [],
  existingImAttachmentIds = [],
  maxFiles = MAX_FILES_PER_BATCH,
  onAttached,
  onDraftPick,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  taskId?: string | null;
  initialTab?: TabKey;
  existingDocIds?: readonly string[];
  existingImAttachmentIds?: readonly string[];
  maxFiles?: number;
  onAttached?: (created: TaskAttachmentDTO[]) => void;
  onDraftPick?: (pick: DraftMediaPick) => void;
}) {
  const [tab, setTab] = useState<TabKey>(initialTab);
  const [submitting, setSubmitting] = useState(false);

  // ① 本地上传状态
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [progress, setProgress] = useState<{ index: number; total: number; percent: number; name: string } | null>(null);
  const currentUpload = useRef<{ abort: () => void } | null>(null);
  useEffect(() => () => currentUpload.current?.abort(), []);

  // ② OA 云文档状态
  const [docQ, setDocQ] = useState("");
  const [docHits, setDocHits] = useState<DocHit[] | null>(null);
  const [docFailed, setDocFailed] = useState(false);
  const [pickedDocs, setPickedDocs] = useState<Map<string, string>>(new Map());

  // ③ 聊天文件状态
  const [imQ, setImQ] = useState("");
  const [imKind, setImKind] = useState<"all" | "image" | "file">("all");
  const [imConvId, setImConvId] = useState("");
  const [imItems, setImItems] = useState<ImFileSearchItem[] | null>(null);
  const [imConvs, setImConvs] = useState<ImFileConversationOption[]>([]);
  const [imNextCursor, setImNextCursor] = useState<string | null>(null);
  const [imLoadingMore, setImLoadingMore] = useState(false);
  const [pickedIm, setPickedIm] = useState<Map<string, ImFileSearchItem>>(new Map());

  const existingDocSet = useMemo(() => new Set(existingDocIds), [existingDocIds]);
  const existingImSet = useMemo(() => new Set(existingImAttachmentIds), [existingImAttachmentIds]);

  // ── 本地文件选择 ──
  const addLocalFiles = (incoming: File[]) => {
    if (submitting) return;
    const { accepted, rejected } = validateTaskUploadFiles(incoming, { scope: "ATTACHMENT", maxFiles: maxFiles - files.length });
    setUploadError(rejectedUploadsText(rejected));
    if (accepted.length) setFiles((prev) => [...prev, ...accepted]);
  };

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    if (tab !== "upload") return;
    const pasted = extractClipboardFiles(e.clipboardData);
    if (pasted.length) {
      e.preventDefault();
      addLocalFiles(pasted);
    }
  };

  // ── OA 云文档搜索 ──
  const pastedDocId = useMemo(() => parseDocLinkId(docQ.trim()), [docQ]);

  useEffect(() => {
    if (!open || tab !== "doc" || pastedDocId) return;
    const ctrl = new AbortController();
    const timer = setTimeout(
      () => {
        const sp = new URLSearchParams({ q: docQ.trim(), excludeRow: "1" });
        fetch(`/api/docs/search?${sp}`, { signal: ctrl.signal })
          .then(async (r) => {
            const data = (await r.json().catch(() => null)) as { results?: DocHit[] } | null;
            setDocHits((data?.results ?? []).filter((d) => d.kind !== "row"));
            setDocFailed(!r.ok);
          })
          .catch((e: unknown) => {
            if (e instanceof DOMException && e.name === "AbortError") return;
            setDocHits([]);
            setDocFailed(true);
          });
      },
      docQ.trim() ? 200 : 0,
    );
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, tab, docQ, pastedDocId]);

  const toggleDoc = (docId: string, title?: string) => {
    if (existingDocSet.has(docId)) return;
    setPickedDocs((prev) => {
      const next = new Map(prev);
      if (next.has(docId)) next.delete(docId);
      else next.set(docId, title || "云文档");
      return next;
    });
  };

  // ── 聊天文件搜索 ──
  const fetchImFiles = useCallback(
    async (cursor?: string | null, signal?: AbortSignal) => {
      const sp = new URLSearchParams();
      if (imQ.trim()) sp.set("q", imQ.trim());
      if (imKind !== "all") sp.set("kind", imKind);
      if (imConvId) sp.set("conversationId", imConvId);
      if (cursor) sp.set("cursor", cursor);
      sp.set("limit", "24");
      const res = await fetch(`/api/im/files?${sp}`, { signal, cache: "no-store" });
      if (!res.ok) throw new Error(`加载失败（${res.status}）`);
      return (await res.json()) as {
        items: ImFileSearchItem[];
        nextCursor: string | null;
        conversations: ImFileConversationOption[];
      };
    },
    [imQ, imKind, imConvId],
  );

  useEffect(() => {
    if (!open || tab !== "im") return;
    const ctrl = new AbortController();
    const timer = setTimeout(
      () => {
        setImItems(null);
        fetchImFiles(null, ctrl.signal)
          .then((d) => {
            setImItems(d.items ?? []);
            setImNextCursor(d.nextCursor ?? null);
            if (d.conversations?.length) setImConvs(d.conversations);
          })
          .catch((e: unknown) => {
            if (e instanceof DOMException && e.name === "AbortError") return;
            setImItems([]);
            setImNextCursor(null);
          });
      },
      imQ.trim() ? 200 : 0,
    );
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, tab, imQ, imKind, imConvId, fetchImFiles]);

  const loadMoreIm = async () => {
    if (!imNextCursor || imLoadingMore) return;
    setImLoadingMore(true);
    try {
      const d = await fetchImFiles(imNextCursor);
      setImItems((prev) => [...(prev ?? []), ...(d.items ?? [])]);
      setImNextCursor(d.nextCursor ?? null);
    } catch {
      toast.error("加载更多失败");
    } finally {
      setImLoadingMore(false);
    }
  };

  const toggleImFile = (item: ImFileSearchItem) => {
    if (existingImSet.has(item.attachmentId)) return;
    setPickedIm((prev) => {
      const next = new Map(prev);
      if (next.has(item.attachmentId)) next.delete(item.attachmentId);
      else next.set(item.attachmentId, item);
      return next;
    });
  };

  const totalPicked = files.length + pickedDocs.size + pickedIm.size;

  // ── 确认提交 ──
  const confirm = async () => {
    if (!totalPicked || submitting) return;

    if (!taskId) {
      onDraftPick?.({
        files,
        docs: [...pickedDocs.entries()].map(([docId, title]) => ({ docId, title })),
        imFiles: [...pickedIm.values()].map((it) => ({
          attachmentId: it.attachmentId,
          conversationId: it.conversationId,
          messageId: it.messageId,
          fileName: it.fileName,
          mimeType: it.mimeType,
          size: it.size,
          isImage: isInlineDisplayImageMime(it.mimeType),
          previewUrl: it.url,
        })),
      });
      onOpenChange(false);
      return;
    }

    setSubmitting(true);
    const createdAll: TaskAttachmentDTO[] = [];
    try {
      // 逐个上传：传完一个就从待传列表移走，中途失败或取消时剩下的留着，再点一次接着传
      for (const [index, file] of files.entries()) {
        setProgress({ index: index + 1, total: files.length, percent: 0, name: file.name });
        const handle = uploadTaskFileWithProgress({
          mode: "direct",
          taskId,
          file,
          scope: "ATTACHMENT",
          onProgress: (percent) => setProgress((prev) => prev && { ...prev, percent }),
        });
        currentUpload.current = handle;
        const attachment = await handle.promise;
        createdAll.push(attachment);
        notifyRenamedUpload(file.name, attachment.fileName);
        setFiles((prev) => prev.filter((f) => f !== file));
      }

      const docIds = [...pickedDocs.keys()];
      const imReq = [...pickedIm.values()].map((it) => ({
        attachmentId: it.attachmentId,
        conversationId: it.conversationId,
        messageId: it.messageId,
      }));

      if (docIds.length > 0 || imReq.length > 0) {
        const res = await fetch(`/api/pms/tasks/${encodeURIComponent(taskId)}/attachments`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ docIds, imItems: imReq }),
        });
        const body = (await res.json().catch(() => null)) as { attachments?: TaskAttachmentDTO[]; error?: string } | null;
        if (!res.ok) {
          toast.error(body?.error ?? `关联资料失败（${res.status}）`);
          return;
        }
        if (body?.attachments) createdAll.push(...body.attachments);
      }

      toast.success(`已添加 ${createdAll.length || totalPicked} 项资料`);
      onOpenChange(false);
    } catch (e) {
      if (!(e instanceof TaskUploadError)) toast.error("网络错误，添加资料失败");
      else if (e.code !== "canceled") toast.error(e.message);
    } finally {
      // 中途失败时，已经传上去的也要出现在任务里
      if (createdAll.length) onAttached?.(createdAll);
      currentUpload.current = null;
      setProgress(null);
      setSubmitting(false);
    }
  };

  /** 已经选了资料：点遮罩和 Esc 不关闭 */
  const guardPicked = (e: { preventDefault: () => void }) => {
    if (totalPicked) blockUnsavedClose(e);
  };

  return (
      <D.Portal>
        <D.Overlay className="oa-overlay fixed inset-0 z-[58] bg-black/30" />
        <D.Content aria-modal="true"
          aria-describedby={undefined}
          data-task-attachment-picker
          onOpenAutoFocus={(e) => e.preventDefault()}
          onPaste={handlePaste}
          onPointerDownOutside={guardPicked}
          onEscapeKeyDown={guardPicked}
          className="oa-pop-panel fixed left-1/2 top-[8vh] z-[58] flex max-h-[84vh] w-[min(640px,calc(100vw-1.5rem))] -translate-x-1/2 flex-col overflow-hidden rounded-xl shadow-pop focus:outline-none"
        >
          {/* 标题栏 */}
          <div className="border-b border-line px-4 py-3">
            <D.Title className="text-[15px] font-semibold text-ink">添加附件与关联资料</D.Title>
          </div>

          {/* 三页签切换 */}
          <div className="flex shrink-0 items-center gap-1 border-b border-line bg-sidebar/50 px-4 pt-2" role="tablist">
            {(
              [
                { key: "upload", label: "本地上传", icon: <Upload className="size-3.5" />, count: files.length },
                { key: "doc", label: "OA 云文档", icon: <FileText className="size-3.5" />, count: pickedDocs.size },
                { key: "im", label: "聊天文件", icon: <MessageSquare className="size-3.5" />, count: pickedIm.size },
              ] as const
            ).map((t) => {
              const active = tab === t.key;
              return (
                <button
                  key={t.key}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  data-picker-tab={t.key}
                  onClick={() => setTab(t.key)}
                  className={cn(
                    "relative inline-flex items-center gap-1.5 rounded-t-md px-3 py-2 text-xs font-medium transition-colors",
                    active ? "bg-canvas text-accent shadow-2xs" : "text-ink-2 hover:text-ink",
                  )}
                >
                  {t.icon}
                  <span>{t.label}</span>
                  {t.count > 0 && (
                    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] text-white">
                      {t.count}
                    </span>
                  )}
                  {active && <span className="absolute inset-x-0 bottom-0 h-0.5 bg-accent" />}
                </button>
              );
            })}
          </div>

          {/* 内容区 */}
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {/* Tab 1: 本地上传 */}
            {tab === "upload" && (
              <div className="space-y-3" data-picker-panel="upload">
                <TaskFileDropZone
                  onFiles={addLocalFiles}
                  onClick={() => fileInputRef.current?.click()}
                  role="button"
                  tabIndex={0}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      fileInputRef.current?.click();
                    }
                  }}
                  className="flex cursor-pointer flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-line-strong bg-sidebar/40 px-4 py-7 text-center transition-colors duration-instant hover:border-accent/60 hover:bg-hover/40"
                >
                  <FileUp className="size-7 text-ink-3" />
                  <div className="text-sm font-medium text-ink">点击选择文件、拖拽到此处，或直接 Ctrl/Cmd+V 粘贴</div>
                  <div className="text-xs text-ink-3">支持图片、PDF、Office 文档、Markdown、代码、压缩包与音视频（单文件 ≤ 50MB）</div>
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple
                    accept={UPLOAD_ACCEPT}
                    className="hidden"
                    data-picker-file-input
                    onChange={(e) => {
                      const picked = Array.from(e.target.files ?? []);
                      e.target.value = "";
                      if (picked.length) addLocalFiles(picked);
                    }}
                  />
                </TaskFileDropZone>

                {uploadError && <div className="rounded-md bg-danger/10 px-3 py-2 text-xs text-danger">{uploadError}</div>}

                {files.length > 0 && (
                  <ul className="divide-y divide-line rounded-lg border border-line">
                    {files.map((f, idx) => (
                      <li key={`${f.name}-${f.size}-${idx}`} className="flex items-center gap-2.5 px-3 py-2">
                        <FileKindIcon fileName={f.name} mimeType={f.type} className="size-4 shrink-0 text-accent" />
                        <span className="min-w-0 flex-1 truncate text-[13px] text-ink" title={f.name}>
                          {f.name}
                        </span>
                        <span className="shrink-0 font-mono text-xs tabular-nums text-ink-3">{formatBytes(f.size)}</span>
                        <button
                          type="button"
                          disabled={submitting}
                          aria-label={`移除 ${f.name}`}
                          onClick={() => setFiles((prev) => prev.filter((_, i) => i !== idx))}
                          className="rounded p-1 text-ink-3 hover:bg-hover hover:text-danger"
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            )}

            {/* Tab 2: OA 云文档 */}
            {tab === "doc" && (
              <div className="space-y-3" data-picker-panel="doc">
                <div className="relative">
                  <Search className="pointer-events-none absolute left-2.5 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
                  <input
                    value={docQ}
                    onChange={(e) => setDocQ(e.target.value)}
                    placeholder="搜索云文档标题/正文，或粘贴 /docs/<id> 链接…"
                    data-picker-doc-search
                    className="h-9 w-full rounded-md border border-line-strong bg-canvas pl-8 pr-3 text-sm text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none focus:ring-[3px] focus:ring-accent/15"
                  />
                </div>

                {pastedDocId ? (
                  <button
                    type="button"
                    data-picker-doc-pasted={pastedDocId}
                    disabled={existingDocSet.has(pastedDocId)}
                    onClick={() => toggleDoc(pastedDocId, `云文档 ${pastedDocId}`)}
                    className={cn(
                      "flex w-full items-center gap-2.5 rounded-md border border-line px-3 py-2.5 text-left transition-colors duration-instant",
                      pickedDocs.has(pastedDocId) ? "border-accent bg-accent-soft/60" : "hover:bg-hover",
                    )}
                  >
                    <Link2 className="size-4 shrink-0 text-accent" />
                    <span className="min-w-0 flex-1 truncate text-sm text-ink">
                      {existingDocSet.has(pastedDocId) ? "该云文档已关联到此任务" : `勾选关联云文档（${pastedDocId}）`}
                    </span>
                    {pickedDocs.has(pastedDocId) && <Check className="size-4 shrink-0 text-accent" />}
                  </button>
                ) : (
                  <div className="max-h-[340px] space-y-0.5 overflow-y-auto rounded-lg border border-line p-1.5">
                    {!docQ.trim() && (docHits?.length ?? 0) > 0 && (
                      <div className="px-2.5 py-1 text-[11px] font-medium text-ink-3">最近更新的云文档</div>
                    )}
                    {docHits === null && (
                      <div className="flex items-center justify-center gap-2 py-8 text-xs text-ink-3">
                        <Loader2 className="size-4 animate-spin" />
                        加载中…
                      </div>
                    )}
                    {docHits?.length === 0 && (
                      <div className="py-8 text-center text-xs text-ink-3">
                        {docFailed ? "无法检索云文档（没有文档权限或网络异常）" : docQ.trim() ? "没有找到匹配的云文档" : "还没有可访问的云文档"}
                      </div>
                    )}
                    {(docHits ?? []).map((h) => (
                      <DocSearchRow
                        key={h.id}
                        hit={h}
                        checked={pickedDocs.has(h.id)}
                        disabled={existingDocSet.has(h.id)}
                        onToggle={() => toggleDoc(h.id, h.title)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Tab 3: 聊天文件 */}
            {tab === "im" && (
              <div className="space-y-3" data-picker-panel="im">
                <div className="flex flex-wrap items-center gap-2">
                  <div className="relative min-w-[160px] flex-1">
                    <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
                    <input
                      value={imQ}
                      onChange={(e) => setImQ(e.target.value)}
                      placeholder="按文件名搜索聊天文件…"
                      data-picker-im-search
                      className="h-8 w-full rounded-md border border-line-strong bg-canvas pl-8 pr-2.5 text-xs text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
                    />
                  </div>
                  <select
                    value={imConvId}
                    onChange={(e) => setImConvId(e.target.value)}
                    aria-label="按会话筛选"
                    data-picker-im-conv
                    className="h-8 max-w-[180px] rounded-md border border-line-strong bg-canvas px-2 text-xs text-ink focus:border-accent focus:outline-none"
                  >
                    <option value="">全部会话</option>
                    {imConvs.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.type === "GROUP" ? `群聊：${c.name}` : c.name}
                      </option>
                    ))}
                  </select>
                  <div className="inline-flex shrink-0 items-center rounded-md border border-line bg-sidebar p-0.5 text-xs">
                    {(
                      [
                        { k: "all", label: "全部" },
                        { k: "image", label: "图片" },
                        { k: "file", label: "文件" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.k}
                        type="button"
                        data-picker-im-kind={opt.k}
                        onClick={() => setImKind(opt.k)}
                        className={cn(
                          "rounded px-2 py-0.5 font-medium transition-colors",
                          imKind === opt.k ? "bg-canvas text-accent shadow-2xs" : "text-ink-2 hover:text-ink",
                        )}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="max-h-[340px] space-y-1 overflow-y-auto rounded-lg border border-line p-1.5">
                  {imItems === null && (
                    <div className="flex items-center justify-center gap-2 py-8 text-xs text-ink-3">
                      <Loader2 className="size-4 animate-spin" />
                      加载聊天文件…
                    </div>
                  )}
                  {imItems?.length === 0 && <div className="py-8 text-center text-xs text-ink-3">没有找到符合条件的聊天图片或文件</div>}
                  {(imItems ?? []).map((item) => {
                    const already = existingImSet.has(item.attachmentId);
                    const checked = pickedIm.has(item.attachmentId);
                    return (
                      <button
                        key={`${item.messageId}-${item.attachmentId}`}
                        type="button"
                        disabled={already}
                        data-picker-im-hit={item.attachmentId}
                        onClick={() => toggleImFile(item)}
                        className={cn(
                          "flex w-full items-center gap-2.5 rounded-md px-2 py-2 text-left transition-colors duration-instant",
                          already ? "cursor-not-allowed opacity-55" : checked ? "bg-accent-soft/70" : "hover:bg-hover",
                        )}
                      >
                        <span
                          className={cn(
                            "flex size-4 shrink-0 items-center justify-center rounded border",
                            checked || already ? "border-accent bg-accent text-white" : "border-line-strong bg-canvas",
                          )}
                        >
                          {(checked || already) && <Check className="size-3 stroke-[2.5]" />}
                        </span>
                        {item.kind === "image" ? (
                          <span className="flex size-10 shrink-0 items-center justify-center overflow-hidden rounded border border-line bg-sidebar">
                            {/* eslint-disable-next-line @next/next/no-img-element */}
                            <img src={item.url} alt={item.fileName} loading="lazy" className="size-full object-cover" />
                          </span>
                        ) : (
                          <span className="flex size-10 shrink-0 items-center justify-center rounded border border-line bg-accent-soft/50 text-accent">
                            <FileKindIcon fileName={item.fileName} mimeType={item.mimeType} className="size-5" />
                          </span>
                        )}
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span className="truncate text-[13px] font-medium text-ink" title={item.fileName}>
                              {item.fileName}
                            </span>
                            {item.kind === "image" && <ImageIcon className="size-3 shrink-0 text-ink-3" />}
                          </span>
                          <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-ink-3">
                            <span>{formatBytes(item.size)}</span>
                            <span className="max-w-[140px] truncate rounded bg-sidebar px-1 py-px text-ink-2">{item.conversationName}</span>
                            <span className="truncate">{item.senderName}</span>
                            <span className="tabular-nums">{format(new Date(item.sentAt), "MM-dd HH:mm")}</span>
                          </span>
                        </span>
                        {already && <span className="shrink-0 rounded bg-sidebar px-1.5 py-0.5 text-[11px] text-ink-3">已关联</span>}
                      </button>
                    );
                  })}
                  {imNextCursor && (
                    <div className="pt-1 text-center">
                      <Button size="xs" variant="ghost" loading={imLoadingMore} onClick={() => void loadMoreIm()}>
                        加载更多
                      </Button>
                    </div>
                  )}
                </div>
                <p className="text-[11px] text-ink-3">关联后，任务参与人可按任务可见权预览和下载文件本身，不会暴露原会话名称与聊天记录。</p>
              </div>
            )}
          </div>

          {progress && (
            <div className="border-t border-line px-4 py-2" data-picker-progress>
              <div className="mb-1.5 flex min-w-0 items-center gap-2 text-xs text-ink-2">
                <span className="shrink-0">
                  正在上传 <span className="font-mono tabular-nums">{progress.index}/{progress.total}</span>
                </span>
                <span className="min-w-0 flex-1 truncate text-ink" title={progress.name}>
                  {progress.name}
                </span>
                <span className="shrink-0 font-mono tabular-nums">{progress.percent}%</span>
              </div>
              <TaskUploadProgress percent={progress.percent} label={`${progress.name} 上传进度`} />
            </div>
          )}

          {/* 底部栏 */}
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-line px-4 py-3">
            <div className="text-xs text-ink-2">
              {totalPicked > 0 ? (
                <span>
                  已选 <span className="font-semibold text-ink">{totalPicked}</span> 项
                  <span className="ml-1.5 text-ink-3">
                    {[
                      files.length ? `${files.length} 个本地文件` : "",
                      pickedDocs.size ? `${pickedDocs.size} 篇云文档` : "",
                      pickedIm.size ? `${pickedIm.size} 个聊天文件` : "",
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </span>
              ) : (
                <span className="text-ink-3">可跨页签多选后一并添加</span>
              )}
            </div>
            <div className="flex items-center gap-2">
              <Button size="sm" onClick={() => onOpenChange(false)}>
                取消
              </Button>
              <Button size="sm" variant="primary" loading={submitting} disabled={!totalPicked} onClick={() => void confirm()} data-picker-confirm>
                {taskId ? "添加所选资料" : "确定"}
              </Button>
            </div>
          </div>
        </D.Content>
      </D.Portal>
  );
}
