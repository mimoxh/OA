"use client";

/**
 * 新建任务弹窗内的紧凑「附件与关联资料」挂载条 + 提交前把本地文件 / 内联图片暂存为令牌、随 createTask 原子挂接的工具函数。
 * 供 TaskQuickFields（/pms/tasks、/pms/my-tasks 新建弹窗与 IM 转为任务弹窗）及项目页 TaskDialog 共用。
 */
import { useState } from "react";
import { FileText, Paperclip, Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { DocKindIcon, useDocSummary } from "@/components/docs/doc-peek-panel";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { formatBytes } from "@/lib/file-preview/kinds";
import type { StagedTaskMediaInput, StagedTaskUploadDTO } from "@/lib/pms/task-staged-media-shared";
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

/** 释放编辑器为待上传内联图片生成的临时 blob: 地址 */
export function revokeInlineImages(items: readonly PendingInlineImage[]): void {
  for (const it of items) {
    try {
      URL.revokeObjectURL(it.blobUrl);
    } catch {}
  }
}

async function stageFiles(scope: "ATTACHMENT" | "INLINE", files: readonly { file: File; name: string }[]): Promise<{ ok: true; uploads: StagedTaskUploadDTO[] } | { ok: false; error: string }> {
  const fd = new FormData();
  fd.set("scope", scope);
  for (const f of files) fd.append("files", f.file, f.name);
  try {
    const res = await fetch("/api/pms/tasks/staged-uploads", { method: "POST", body: fd });
    const body = (await res.json().catch(() => null)) as { uploads?: StagedTaskUploadDTO[]; error?: string } | null;
    if (!res.ok || !body?.uploads || body.uploads.length !== files.length) return { ok: false, error: body?.error ?? "附件上传失败" };
    return { ok: true, uploads: body.uploads };
  } catch {
    return { ok: false, error: "附件上传失败，请检查网络后重试" };
  }
}

/**
 * 新建任务提交前统一暂存：描述中仍引用着的临时 blob: 内联图片（scope=INLINE）与本地预选附件（scope=ATTACHMENT）
 * 先上传为只对本人有效的暂存令牌，任一上传失败即返回错误——调用方不得创建任务（0 孤儿任务、0 派单）。
 * 全部成功后返回 createTask 的 media：令牌 + 内联占位，以及预选云文档 / 聊天文件 id（includeDocAndIm=false 时由调用方另行传入），
 * 由服务端在创建任务的同一事务里挂接并改写描述中的图片地址，之后才入队 Orca 首轮接手指令。
 */
export async function stageTaskDraftMedia(args: {
  description: string;
  draft: DraftAttachments;
  inlineImages: readonly PendingInlineImage[];
  includeDocAndIm?: boolean;
}): Promise<{ ok: true; media: StagedTaskMediaInput | undefined } | { ok: false; error: string }> {
  const { description, draft, inlineImages, includeDocAndIm = true } = args;
  const referencedInline = inlineImages.filter((it) => description.includes(it.blobUrl));
  const media: StagedTaskMediaInput = {};
  if (referencedInline.length > 0) {
    const r = await stageFiles("INLINE", referencedInline.map((it) => ({ file: it.file, name: it.file.name || "image.png" })));
    if (!r.ok) return { ok: false, error: `内联图片上传失败，任务未创建：${r.error}` };
    media.inlineImages = referencedInline.map((it, i) => ({ token: r.uploads[i].token, placeholder: it.blobUrl }));
  }
  if (draft.files.length > 0) {
    const r = await stageFiles("ATTACHMENT", draft.files.map((f) => ({ file: f, name: f.name })));
    if (!r.ok) return { ok: false, error: `附件上传失败，任务未创建：${r.error}` };
    media.attachmentTokens = r.uploads.map((u) => u.token);
  }
  if (includeDocAndIm && draft.docs.length > 0) media.docIds = draft.docs.map((d) => d.docId);
  if (includeDocAndIm && draft.imFiles.length > 0) {
    media.imItems = draft.imFiles.map((f) => ({ attachmentId: f.attachmentId, conversationId: f.conversationId, messageId: f.messageId ?? null }));
  }
  return { ok: true, media: Object.keys(media).length ? media : undefined };
}
