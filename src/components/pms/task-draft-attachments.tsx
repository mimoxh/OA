"use client";

/**
 * 新建任务弹窗内的紧凑「附件与关联资料」挂载条 + 创建后自动提交本地文件 / 内联图片 / 关联资料的工具函数。
 * 供 TaskQuickFields（/pms/tasks、/pms/my-tasks 新建弹窗与 IM 转为任务弹窗）及项目页 TaskDialog 共用。
 */
import { useState } from "react";
import { FileText, Paperclip, Plus, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DocKindIcon, useDocSummary } from "@/components/docs/doc-peek-panel";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { formatBytes } from "@/lib/file-preview/kinds";
import type { TaskAttachmentDTO } from "@/lib/pms/task-attachment-types";
import { replaceInlineBlobUrls } from "@/lib/pms/task-rich";
import { updateTask } from "@/app/(app)/pms/actions";
import {
  TaskAttachmentPickerDialog,
  type DraftDocPick,
  type DraftImFilePick,
  type DraftMediaPick,
} from "./task-attachment-picker";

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
    files: [...current.files, ...pick.files].slice(0, 20),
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
      <span className="shrink-0 rounded bg-white/80 px-1 text-[10px] text-accent">云文档</span>
      {!disabled && (
        <button type="button" aria-label={`移除 ${label}`} onClick={onRemove} className="rounded p-0.5 text-ink-3 hover:bg-white hover:text-danger">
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

  return (
    <div className="space-y-2 rounded-md border border-line bg-sidebar/40 px-3 py-2" data-task-draft-attachments>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-ink-2">
          <Paperclip className="size-3.5 text-ink-3" />
          附件与关联资料{total > 0 ? `（${total}）` : ""}
        </span>
        <Button size="xs" variant="default" disabled={disabled} onClick={() => setPickerOpen(true)} data-draft-add-attachment>
          <Plus className="size-3.5" />
          添加资料
        </Button>
      </div>

      {total > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          {value.files.map((f, idx) => (
            <span
              key={`file-${f.name}-${f.size}-${idx}`}
              data-draft-file={f.name}
              className="inline-flex max-w-[220px] items-center gap-1.5 rounded-md border border-line bg-white px-2 py-1 text-xs text-ink"
            >
              <FileKindIcon fileName={f.name} mimeType={f.type} className="size-3.5 shrink-0 text-accent" />
              <span className="truncate" title={f.name}>
                {f.name}
              </span>
              <span className="shrink-0 text-[10px] text-ink-3">{formatBytes(f.size)}</span>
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
              className="inline-flex max-w-[240px] items-center gap-1.5 rounded-md border border-line bg-white px-2 py-1 text-xs text-ink"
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
        <div className="text-[11px] text-ink-3">支持添加本地图片/文档、关联 OA 云文档或聊天文件</div>
      )}

      <TaskAttachmentPickerDialog
        open={pickerOpen}
        onOpenChange={setPickerOpen}
        existingDocIds={value.docs.map((d) => d.docId)}
        existingImAttachmentIds={value.imFiles.map((f) => f.attachmentId)}
        onDraftPick={(pick) => onChange(mergeDraftAttachments(value, pick))}
      />
    </div>
  );
}

/**
 * 新建任务成功后统一落库：
 * 1) 上传描述中引用的临时 blob: 内联图片（scope="INLINE"），把描述里的临时地址替换为正式地址并写回；
 * 2) 上传本地预选附件（scope="ATTACHMENT"）；
 * 3) 若未由服务端原子写入（skipDocAndIm=false），关联预选云文档与聊天文件。
 */
export async function commitTaskDraftMedia(args: {
  taskId: string;
  description: string;
  draft: DraftAttachments;
  inlineImages: readonly PendingInlineImage[];
  skipDocAndIm?: boolean;
}): Promise<void> {
  const { taskId, description, draft, inlineImages, skipDocAndIm = false } = args;
  const errors: string[] = [];

  try {
    // 1. 内联图片替换
    const referencedInline = inlineImages.filter((it) => description.includes(it.blobUrl));
    if (referencedInline.length > 0) {
      const replacements = new Map<string, string>();
      for (const item of referencedInline) {
        const fd = new FormData();
        fd.set("scope", "INLINE");
        fd.append("files", item.file, item.file.name || "image.png");
        const res = await fetch(`/api/pms/tasks/${encodeURIComponent(taskId)}/attachments`, { method: "POST", body: fd });
        const body = (await res.json().catch(() => null)) as { attachment?: TaskAttachmentDTO; attachments?: TaskAttachmentDTO[]; error?: string } | null;
        const att = body?.attachment ?? body?.attachments?.[0];
        if (res.ok && att?.url) {
          replacements.set(item.blobUrl, att.url);
        } else {
          errors.push(body?.error ?? `内联图片「${item.file.name}」上传失败`);
        }
      }
      if (replacements.size > 0) {
        const nextDesc = replaceInlineBlobUrls(description, replacements);
        if (nextDesc !== description) {
          const r = await updateTask(taskId, { description: nextDesc });
          if (!r.ok) errors.push(r.error);
        }
      }
    }

    // 2. 本地附件上传
    if (draft.files.length > 0) {
      const fd = new FormData();
      fd.set("scope", "ATTACHMENT");
      for (const f of draft.files) fd.append("files", f, f.name);
      const res = await fetch(`/api/pms/tasks/${encodeURIComponent(taskId)}/attachments`, { method: "POST", body: fd });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        errors.push(body?.error ?? "部分本地附件上传失败");
      }
    }

    // 3. 云文档与聊天文件关联（非 IM 原子建任务路径）
    if (!skipDocAndIm && (draft.docs.length > 0 || draft.imFiles.length > 0)) {
      const res = await fetch(`/api/pms/tasks/${encodeURIComponent(taskId)}/attachments`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          docIds: draft.docs.map((d) => d.docId),
          imItems: draft.imFiles.map((f) => ({
            attachmentId: f.attachmentId,
            conversationId: f.conversationId,
            messageId: f.messageId ?? null,
          })),
        }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        errors.push(body?.error ?? "部分关联资料添加失败");
      }
    }
  } finally {
    for (const it of inlineImages) {
      try {
        URL.revokeObjectURL(it.blobUrl);
      } catch {}
    }
  }

  if (errors.length) {
    toast.error(errors[0]);
  }
}
