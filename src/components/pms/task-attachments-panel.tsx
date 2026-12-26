"use client";

/**
 * 任务详情「附件与关联资料」区块（<TaskAttachmentsPanel />）：
 * - 位于「描述」下方、「交付物」上方；
 * - 右上角「+ 添加资料」唤起三页签统一选择器（本地上传 / OA 云文档 / 聊天文件）；
 * - 整个区块支持直接拖拽本地文件上传及聚焦粘贴上传；
 * - 图片组：自适应缩略图网格，点击打开多图切换灯箱；
 * - 文档与云文档组：UPLOAD / IM_FILE 点击打开 FilePreviewDialog 页内预览；DOC 渲染实时权限水合的 DocLinkChip，点击打开 DocPeekPanel；
 * - 严格遵守隐私铁律：仅当服务端返回 sourceMessageHref（即查看者本人也在原聊天会话中）时才显示「定位原聊天」按钮。
 */
import { useMemo, useState, type ClipboardEvent, type DragEvent } from "react";
import Link from "next/link";
import { Download, ExternalLink, Eye, FileText, Loader2, Lock, MessageSquare, Paperclip, Plus, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button, IconButton } from "@/components/ui/button";
import { DocKindIcon, DocPeekPanel } from "@/components/docs/doc-peek-panel";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { FilePreviewDialog, filePreviewMode, type PreviewFile } from "@/components/file-preview/file-preview-dialog";
import { UPLOAD_MAX_BYTES, uploadFormatOf } from "@/lib/docs/upload-formats";
import { formatBytes } from "@/lib/file-preview/kinds";
import type { TaskAttachmentDTO } from "@/lib/pms/task-attachment-types";
import { cn } from "@/lib/utils";
import { TaskAttachmentPickerDialog } from "./task-attachment-picker";
import { TaskImageLightbox, type LightboxImage } from "./task-image-lightbox";

export function TaskAttachmentsPanel({
  taskId,
  initialAttachments,
  canEdit,
  onChanged,
}: {
  taskId: string;
  initialAttachments: TaskAttachmentDTO[];
  canEdit: boolean;
  onChanged?: () => void;
}) {
  const [items, setItems] = useState<TaskAttachmentDTO[]>(initialAttachments);
  const [syncedInitial, setSyncedInitial] = useState(initialAttachments);
  if (initialAttachments !== syncedInitial) {
    setSyncedInitial(initialAttachments);
    setItems(initialAttachments);
  }
  const [pickerOpen, setPickerOpen] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [previewFile, setPreviewFile] = useState<PreviewFile | null>(null);
  const [peekDocId, setPeekDocId] = useState<string | null>(null);

  const reload = async () => {
    try {
      const res = await fetch(`/api/pms/tasks/${encodeURIComponent(taskId)}/attachments`, { cache: "no-store" });
      const data = (await res.json().catch(() => null)) as { attachments?: TaskAttachmentDTO[] } | null;
      if (res.ok && data?.attachments) setItems(data.attachments);
    } catch {}
  };

  const imageItems = useMemo(() => items.filter((it) => it.kind !== "DOC" && it.isImage && !it.unavailable && !!it.url), [items]);
  const docAndFileItems = useMemo(() => items.filter((it) => it.kind === "DOC" || !it.isImage || it.unavailable || !it.url), [items]);

  const lightboxImages = useMemo<LightboxImage[]>(
    () => imageItems.map((it) => ({ src: it.url!, alt: it.fileName, downloadHref: it.downloadUrl ?? undefined })),
    [imageItems],
  );

  const existingDocIds = useMemo(() => items.filter((it) => it.kind === "DOC" && it.docId).map((it) => it.docId!), [items]);

  const uploadDroppedFiles = async (fileList: File[]) => {
    if (!canEdit || uploading || !fileList.length) return;
    const valid: File[] = [];
    for (const f of fileList) {
      if (f.size === 0) {
        toast.error(`「${f.name}」是空文件`);
        continue;
      }
      if (f.size > UPLOAD_MAX_BYTES) {
        toast.error(`「${f.name}」超过 50MB 限制`);
        continue;
      }
      if (!uploadFormatOf(f.name)) {
        toast.error(`不支持上传「${f.name}」这种格式`);
        continue;
      }
      valid.push(f);
    }
    if (!valid.length) return;

    setUploading(true);
    try {
      const fd = new FormData();
      fd.set("scope", "ATTACHMENT");
      for (const f of valid.slice(0, 20)) fd.append("files", f, f.name);
      const res = await fetch(`/api/pms/tasks/${encodeURIComponent(taskId)}/attachments`, { method: "POST", body: fd });
      const body = (await res.json().catch(() => null)) as { attachments?: TaskAttachmentDTO[]; error?: string } | null;
      if (!res.ok) {
        toast.error(body?.error ?? `上传失败（${res.status}）`);
        return;
      }
      if (body?.attachments?.length) {
        setItems((prev) => [...prev, ...body.attachments!]);
        toast.success(`已上传 ${body.attachments.length} 个文件`);
        onChanged?.();
      }
    } catch {
      toast.error("网络错误，上传失败");
    } finally {
      setUploading(false);
    }
  };

  const handleDrop = (e: DragEvent<HTMLDivElement>) => {
    if (!canEdit || !e.dataTransfer?.files?.length) return;
    e.preventDefault();
    e.stopPropagation();
    setDragOver(false);
    void uploadDroppedFiles(Array.from(e.dataTransfer.files));
  };

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    if (!canEdit) return;
    const files = Array.from(e.clipboardData?.files ?? []);
    if (!files.length) return;
    e.preventDefault();
    void uploadDroppedFiles(files);
  };

  const handleDelete = async (att: TaskAttachmentDTO) => {
    if (!canEdit || deletingId) return;
    setDeletingId(att.id);
    try {
      const res = await fetch(`/api/pms/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(att.id)}`, {
        method: "DELETE",
      });
      const body = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        toast.error(body?.error ?? `移除失败（${res.status}）`);
        return;
      }
      setItems((prev) => prev.filter((x) => x.id !== att.id));
      toast.success(att.kind === "UPLOAD" ? "附件已删除" : "已取消关联");
      onChanged?.();
    } catch {
      toast.error("网络错误，移除失败");
    } finally {
      setDeletingId(null);
    }
  };

  const openFilePreview = (att: TaskAttachmentDTO) => {
    if (!att.url || !att.downloadUrl) return;
    if (filePreviewMode({ fileName: att.fileName, mimeType: att.mimeType, size: att.size }) === "download") {
      const a = document.createElement("a");
      a.href = att.downloadUrl;
      a.download = att.fileName;
      a.click();
      return;
    }
    setPreviewFile({
      url: att.url,
      downloadHref: att.downloadUrl,
      fileName: att.fileName,
      mimeType: att.mimeType,
      size: att.size,
    });
  };

  return (
    <div
      tabIndex={canEdit ? 0 : undefined}
      onPaste={handlePaste}
      onDragOver={(e) => {
        if (!canEdit || !Array.from(e.dataTransfer?.types ?? []).includes("Files")) return;
        e.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={handleDrop}
      data-task-attachments-panel={taskId}
      className={cn(
        "relative min-w-0 rounded-lg border transition-colors focus:outline-none",
        dragOver ? "border-dashed border-accent bg-accent/5 p-3" : "border-transparent",
      )}
    >
      {/* 区块标题栏 */}
      <div className="mb-2 flex items-center justify-between gap-2">
        <h3 className="flex items-center gap-1.5 text-xs font-medium text-ink-2">
          <Paperclip className="size-3.5 text-ink-3" />
          <span>附件与关联资料{items.length > 0 ? `（${items.length}）` : ""}</span>
          {uploading && <Loader2 className="size-3 animate-spin text-accent" />}
        </h3>
        {canEdit && (
          <Button
            size="xs"
            variant="default"
            disabled={uploading}
            onClick={() => setPickerOpen(true)}
            data-task-add-attachment
          >
            <Plus className="size-3.5" />
            添加资料
          </Button>
        )}
      </div>

      {/* 拖拽提示 */}
      {dragOver && (
        <div className="mb-2 flex items-center justify-center gap-1.5 rounded-md bg-accent/10 py-2 text-xs font-medium text-accent">
          <Upload className="size-3.5" />
          松开鼠标即可上传到此任务
        </div>
      )}

      {/* 空状态 */}
      {items.length === 0 ? (
        <div
          className={cn(
            "rounded-lg border border-dashed border-line px-3 py-3 text-xs text-ink-3",
            canEdit && "cursor-pointer hover:border-accent/50 hover:bg-hover/40",
          )}
          onClick={() => canEdit && setPickerOpen(true)}
        >
          {canEdit ? "暂无附件或关联资料，点击「+ 添加资料」上传本地文件、关联云文档或聊天文件，也可直接拖拽文件到此" : "暂无附件或关联资料"}
        </div>
      ) : (
        <div className="space-y-3">
          {/* 图片缩略图网格 */}
          {imageItems.length > 0 && (
            <div className="grid grid-cols-3 gap-2 sm:grid-cols-4" data-task-attachments-images>
              {imageItems.map((att, idx) => (
                <div
                  key={att.id}
                  data-task-attachment-id={att.id}
                  data-task-attachment-kind={att.kind}
                  className="group relative aspect-[4/3] overflow-hidden rounded-lg border border-line bg-sidebar"
                >
                  <button
                    type="button"
                    onClick={() => setLightboxIndex(idx)}
                    className="block size-full overflow-hidden focus:outline-none"
                    title={`预览图片：${att.fileName}`}
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img
                      src={att.url!}
                      alt={att.fileName}
                      loading="lazy"
                      className="size-full object-cover transition-transform duration-fast group-hover:scale-105"
                    />
                  </button>
                  <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/60 via-black/25 to-transparent px-1.5 pb-1 pt-4">
                    <div className="truncate text-[11px] text-white" title={att.fileName}>
                      {att.fileName}
                    </div>
                  </div>
                  <div className="absolute right-1 top-1 flex items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 pointer-coarse:opacity-100">
                    {att.sourceMessageHref && (
                      <Link
                        href={att.sourceMessageHref}
                        title="定位原聊天消息"
                        aria-label="定位原聊天消息"
                        className="flex size-6 items-center justify-center rounded bg-black/55 text-white hover:bg-black/80"
                      >
                        <MessageSquare className="size-3" />
                      </Link>
                    )}
                    {att.downloadUrl && (
                      <a
                        href={att.downloadUrl}
                        download={att.fileName}
                        title="下载原图"
                        aria-label="下载原图"
                        className="flex size-6 items-center justify-center rounded bg-black/55 text-white hover:bg-black/80"
                      >
                        <Download className="size-3" />
                      </a>
                    )}
                    {canEdit && (
                      <button
                        type="button"
                        disabled={deletingId === att.id}
                        aria-label={`移除 ${att.fileName}`}
                        title={att.kind === "UPLOAD" ? "删除图片" : "取消关联"}
                        onClick={() => void handleDelete(att)}
                        className="flex size-6 items-center justify-center rounded bg-black/55 text-white hover:bg-danger"
                      >
                        <Trash2 className="size-3" />
                      </button>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}

          {/* 文档与云文档卡片列表 */}
          {docAndFileItems.length > 0 && (
            <ul className="space-y-1.5" data-task-attachments-list>
              {docAndFileItems.map((att) => {
                if (att.kind === "DOC") {
                  const ok = att.doc?.status === "ok" ? att.doc : null;
                  const forbidden = att.doc?.status === "forbidden";
                  const notFound = !ok && !forbidden;
                  return (
                    <li
                      key={att.id}
                      data-task-attachment-id={att.id}
                      data-task-attachment-kind="DOC"
                      className="group flex min-w-0 items-center gap-2.5 rounded-lg border border-line bg-canvas px-2.5 py-2 transition-colors duration-instant hover:border-accent/40 hover:bg-sidebar/40"
                    >
                      <button
                        type="button"
                        disabled={!ok || !att.docId}
                        onClick={() => ok && att.docId && setPeekDocId(att.docId)}
                        className={cn("flex min-w-0 flex-1 items-center gap-2.5 text-left", (!ok || !att.docId) && "cursor-default")}
                        data-task-doc-card={att.docId ?? undefined}
                      >
                        <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-sidebar">
                          {ok ? (
                            <DocKindIcon doc={ok} className="size-4" />
                          ) : forbidden ? (
                            <Lock className="size-4 text-ink-3" />
                          ) : (
                            <FileText className="size-4 text-ink-3" />
                          )}
                        </span>
                        <span className="min-w-0 flex-1">
                          <span className="flex items-center gap-1.5">
                            <span
                              className={cn(
                                "truncate text-[13px] font-medium",
                                ok ? "text-ink" : "text-ink-3",
                                notFound && "line-through",
                              )}
                            >
                              {ok ? ok.title : forbidden ? "无权限访问的文档" : "文档已删除"}
                            </span>
                            <span className="shrink-0 rounded bg-accent-soft px-1.5 py-px text-[10px] font-medium text-accent">
                              云文档
                            </span>
                          </span>
                          <span className="mt-0.5 block truncate text-[11px] text-ink-3">
                            {ok ? ok.spaceName : forbidden ? "你无权访问该云文档所在空间" : "该云文档已被删除或移入回收站"}
                          </span>
                        </span>
                      </button>

                      <div className="flex shrink-0 items-center gap-0.5">
                        {ok && att.docId && (
                          <>
                            <IconButton
                              aria-label="页内快速预览"
                              title="页内快速预览"
                              onClick={() => setPeekDocId(att.docId!)}
                            >
                              <Eye className="size-3.5" />
                            </IconButton>
                            <a
                              href={`/docs/${att.docId}`}
                              target="_blank"
                              rel="noopener noreferrer"
                              title="在新标签页打开"
                              aria-label="在新标签页打开"
                              className="flex size-7 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
                            >
                              <ExternalLink className="size-3.5" />
                            </a>
                          </>
                        )}
                        {canEdit && (
                          <IconButton
                            aria-label="取消关联云文档"
                            title="取消关联"
                            disabled={deletingId === att.id}
                            onClick={() => void handleDelete(att)}
                            className="text-ink-3 hover:text-danger"
                          >
                            <Trash2 className="size-3.5" />
                          </IconButton>
                        )}
                      </div>
                    </li>
                  );
                }

                // UPLOAD 或 IM_FILE 非图片文件（或已失效文件）
                return (
                  <li
                    key={att.id}
                    data-task-attachment-id={att.id}
                    data-task-attachment-kind={att.kind}
                    className="group flex min-w-0 items-center gap-2.5 rounded-lg border border-line bg-canvas px-2.5 py-2 transition-colors duration-instant hover:border-accent/40 hover:bg-sidebar/40"
                  >
                    <button
                      type="button"
                      disabled={att.unavailable || !att.url}
                      onClick={() => openFilePreview(att)}
                      className={cn("flex min-w-0 flex-1 items-center gap-2.5 text-left", att.unavailable && "cursor-default opacity-60")}
                      data-task-file-card={att.id}
                    >
                      <span className="flex size-8 shrink-0 items-center justify-center rounded-md bg-sidebar text-accent">
                        <FileKindIcon fileName={att.fileName} mimeType={att.mimeType} className="size-4" />
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate text-[13px] font-medium text-ink" title={att.fileName}>
                            {att.fileName}
                          </span>
                          <span className="shrink-0 rounded bg-sidebar px-1.5 py-px text-[10px] text-ink-2">
                            {att.kind === "IM_FILE" ? "聊天文件" : "本地上传"}
                          </span>
                        </span>
                        <span className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px] text-ink-3">
                          {att.size > 0 && <span className="tabular-nums">{formatBytes(att.size)}</span>}
                          {att.recalled ? <span>原消息已撤回，文件不可再查看</span> : att.unavailable ? <span className="text-danger">原文件已不可用</span> : <span>点击在线预览</span>}
                        </span>
                      </span>
                    </button>

                    <div className="flex shrink-0 items-center gap-0.5">
                      {att.sourceMessageHref && (
                        <Link
                          href={att.sourceMessageHref}
                          title="定位原聊天消息"
                          aria-label="定位原聊天消息"
                          className="flex size-7 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
                        >
                          <MessageSquare className="size-3.5" />
                        </Link>
                      )}
                      {!att.unavailable && att.url && (
                        <IconButton aria-label="在线预览" title="在线预览" onClick={() => openFilePreview(att)}>
                          <Eye className="size-3.5" />
                        </IconButton>
                      )}
                      {!att.unavailable && att.downloadUrl && (
                        <a
                          href={att.downloadUrl}
                          download={att.fileName}
                          title="下载原文件"
                          aria-label="下载原文件"
                          className="flex size-7 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
                        >
                          <Download className="size-3.5" />
                        </a>
                      )}
                      {canEdit && (
                        <IconButton
                          aria-label={`移除 ${att.fileName}`}
                          title={att.kind === "UPLOAD" ? "删除附件" : "取消关联"}
                          disabled={deletingId === att.id}
                          onClick={() => void handleDelete(att)}
                          className="text-ink-3 hover:text-danger"
                        >
                          <Trash2 className="size-3.5" />
                        </IconButton>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}

      {/* 三页签资料选择弹窗 */}
      <TaskAttachmentPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        taskId={taskId}
        existingDocIds={existingDocIds}
        onAttached={() => {
          void reload();
          onChanged?.();
        }}
      />

      {/* 多图切换灯箱 */}
      <TaskImageLightbox
        open={lightboxIndex !== null}
        onOpenChange={(v) => !v && setLightboxIndex(null)}
        images={lightboxImages}
        initialIndex={lightboxIndex ?? 0}
      />

      {/* 非图片文件在线预览 */}
      {previewFile && <FilePreviewDialog open onOpenChange={(v) => !v && setPreviewFile(null)} file={previewFile} />}

      {/* 云文档右侧快速预览抽屉 */}
      <DocPeekPanel docId={peekDocId} open={!!peekDocId} onOpenChange={(v) => !v && setPeekDocId(null)} />
    </div>
  );
}
