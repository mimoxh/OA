"use client";

/**
 * 新建任务弹窗内的紧凑「附件与关联资料」挂载条 + 提交前把本地文件 / 内联图片暂存为令牌、随 createTask 原子挂接的工具函数。
 * 供 TaskQuickFields（/pms/tasks、/pms/my-tasks 新建弹窗与 IM 转为任务弹窗）及项目页 TaskDialog 共用。
 */
import { useState, type ClipboardEvent } from "react";
import { FileText, Paperclip, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DocKindIcon, useDocSummary } from "@/components/docs/doc-peek-panel";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { extractClipboardFiles } from "@/lib/clipboard";
import { formatBytes } from "@/lib/file-preview/kinds";
import { MAX_FILES_PER_BATCH, rejectedUploadsText, validateTaskUploadFiles } from "@/lib/pms/task-upload-client";
import {
  TaskAttachmentPickerDialog,
  type DraftDocPick,
  type DraftImFilePick,
  type DraftMediaPick,
} from "./task-attachment-picker";
import { TaskFileDropZone } from "./task-file-drop-zone";
import { TaskUploadEntries } from "./task-upload-entries";

export interface DraftAttachments {
  files: File[];
  docs: DraftDocPick[];
  imFiles: DraftImFilePick[];
}

export interface PendingInlineImage {
  blobUrl: string;
  file: File;
}

export function emptyDraftAttachments(): DraftAttachments {
  return { files: [], docs: [], imFiles: [] };
}

export function mergeDraftAttachments(current: DraftAttachments, pick: DraftMediaPick): DraftAttachments {
  const existingDocIds = new Set(current.docs.map((d) => d.docId));
  const existingImIds = new Set(current.imFiles.map((f) => f.attachmentId));
  return {
    files: [...current.files, ...pick.files].slice(0, MAX_FILES_PER_BATCH),
    docs: [...current.docs, ...pick.docs.filter((d) => !existingDocIds.has(d.docId))],
    imFiles: [...current.imFiles, ...pick.imFiles.filter((f) => !existingImIds.has(f.attachmentId))],
  };
}

export function draftAttachmentCount(draft: DraftAttachments): number {
  return draft.files.length + draft.docs.length + draft.imFiles.length;
}

function DraftDocChip({ doc, disabled, onRemove }: { doc: DraftDocPick; disabled?: boolean; onRemove: () => void }) {
  const summary = useDocSummary(doc.docId);
  const label = summary.status === "ok" ? summary.title : doc.title || "云文档";
  return (
    <span
      data-draft-doc={doc.docId}
      className="inline-flex max-w-[220px] items-center gap-1.5 rounded-md border border-accent/30 bg-accent-soft/50 px-2 py-1 text-xs text-ink"
    >
      {summary.status === "ok" ? <DocKindIcon doc={summary} className="size-3.5 shrink-0" /> : <FileText className="size-3.5 shrink-0 text-accent" />}
      <span className="truncate" title={label}>
        {label}
      </span>
      <span className="shrink-0 rounded bg-canvas/80 px-1 text-[10px] text-accent">云文档</span>
      {!disabled && (
        <button type="button" aria-label={`移除 ${label}`} onClick={onRemove} className="rounded p-0.5 text-ink-3 hover:bg-canvas hover:text-danger">
          <X className="size-3" />
        </button>
      )}
    </span>
  );
}

export function TaskDraftAttachmentsBar({
  value,
  onChange,
  disabled,
}: {
  value: DraftAttachments;
  onChange: (next: DraftAttachments) => void;
  disabled?: boolean;
}) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const total = draftAttachmentCount(value);
  const maxFiles = MAX_FILES_PER_BATCH - value.files.length;

  /** 草稿只记下文件，提交时才暂存上传（stageTaskDraftMedia） */
  const addFiles = (files: File[]) => {
    if (disabled) return;
    const { accepted, rejected } = validateTaskUploadFiles(files, { scope: "ATTACHMENT", maxFiles });
    const problem = rejectedUploadsText(rejected);
    if (problem) toast.error(problem);
    if (accepted.length) onChange(mergeDraftAttachments(value, { files: accepted, docs: [], imFiles: [] }));
  };

  const handlePaste = (e: ClipboardEvent<HTMLDivElement>) => {
    const files = extractClipboardFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    addFiles(files);
  };

  return (
    <>
      <TaskFileDropZone
        onFiles={addFiles}
        onPaste={handlePaste}
        className="space-y-2 rounded-md border border-line bg-sidebar/40 px-3 py-2"
        data-task-draft-attachments
        data-form-value={total}
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-2">
            <Paperclip className="size-3.5 text-ink-3" />
            <span>附件与关联资料{total > 0 && <span className="font-mono tabular-nums">（{total}）</span>}</span>
          </span>
          <div className="flex flex-wrap items-center gap-1.5">
            <TaskUploadEntries onFiles={addFiles} disabled={disabled} />
            <Button size="xs" disabled={disabled} onClick={() => setPickerOpen(true)} data-draft-add-attachment>
              <Plus className="size-3.5" />
              添加资料
            </Button>
          </div>
        </div>

        {total > 0 ? (
          <div className="flex flex-wrap items-center gap-1.5">
            {value.files.map((f, idx) => (
              <span
                key={`file-${f.name}-${f.size}-${idx}`}
                data-draft-file={f.name}
                className="inline-flex max-w-[220px] items-center gap-1.5 rounded-md border border-line bg-canvas px-2 py-1 text-xs text-ink"
              >
                <FileKindIcon fileName={f.name} mimeType={f.type} className="size-3.5 shrink-0 text-accent" />
                <span className="truncate" title={f.name}>
                  {f.name}
                </span>
                <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-3">{formatBytes(f.size)}</span>
                {!disabled && (
                  <button
                    type="button"
                    aria-label={`移除 ${f.name}`}
                    onClick={() => onChange({ ...value, files: value.files.filter((_, i) => i !== idx) })}
                    className="rounded p-0.5 text-ink-3 hover:bg-hover hover:text-danger"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </span>
            ))}

            {value.docs.map((d) => (
              <DraftDocChip
                key={`doc-${d.docId}`}
                doc={d}
                disabled={disabled}
                onRemove={() => onChange({ ...value, docs: value.docs.filter((x) => x.docId !== d.docId) })}
              />
            ))}

            {value.imFiles.map((it) => (
              <span
                key={`im-${it.attachmentId}`}
                data-draft-im-file={it.attachmentId}
                className="inline-flex max-w-[240px] items-center gap-1.5 rounded-md border border-line bg-canvas px-2 py-1 text-xs text-ink"
              >
                {it.isImage ? (
                  <span className="size-4 shrink-0 overflow-hidden rounded border border-line">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={it.previewUrl} alt={it.fileName} className="size-full object-cover" />
                  </span>
                ) : (
                  <FileKindIcon fileName={it.fileName} mimeType={it.mimeType} className="size-3.5 shrink-0 text-accent" />
                )}
                <span className="truncate" title={it.fileName}>
                  {it.fileName}
                </span>
                <span className="shrink-0 rounded bg-sidebar px-1 text-[10px] text-ink-2">聊天</span>
                {!disabled && (
                  <button
                    type="button"
                    aria-label={`移除 ${it.fileName}`}
                    onClick={() => onChange({ ...value, imFiles: value.imFiles.filter((x) => x.attachmentId !== it.attachmentId) })}
                    className="rounded p-0.5 text-ink-3 hover:bg-hover hover:text-danger"
                  >
                    <X className="size-3" />
                  </button>
                )}
              </span>
            ))}
          </div>
        ) : (
          <div className="text-[11px] text-ink-3">可把文件拖到这里、选择文件或粘贴截图，也可关联 OA 云文档或聊天文件</div>
        )}
      </TaskFileDropZone>

      <TaskAttachmentPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        maxFiles={maxFiles}
        existingDocIds={value.docs.map((d) => d.docId)}
        existingImAttachmentIds={value.imFiles.map((f) => f.attachmentId)}
        onDraftPick={(pick) => onChange(mergeDraftAttachments(value, pick))}
      />
    </>
  );
}

/** 释放编辑器为待上传内联图片生成的临时 blob: 地址 */
export function revokeInlineImages(items: readonly PendingInlineImage[]): void {
  for (const it of items) {
    try {
      URL.revokeObjectURL(it.blobUrl);
    } catch {}
  }
}

/**
 * 提交前暂存：逐件上传（单件一个请求，绝不合批超过 Next proxy 请求体上限），任一失败即撤回已暂存的令牌并中止创建。
 * 实现位于 next-free 的 @/lib/pms/task-staged-upload-client（测试直接导入并注入 fetch）。
 */
export { stageTaskDraftMedia } from "@/lib/pms/task-staged-upload-client";
