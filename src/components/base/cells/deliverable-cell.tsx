"use client";

/**
 * 交付物单元格：紧凑模式为「格式徽标 + 文件名 · 第n版」的胶囊，点击文件名预览最新版、点击版本徽标 / 末尾按钮打开交付物面板；
 * detail 模式直接内联渲染整个交付物面板。所有点击都 stopPropagation，避免触发行选择。
 */
import { useState } from "react";
import { FileUp, History } from "lucide-react";
import { FormatBadge } from "@/components/docs/upload-dialog";
import { FilePreviewDialog, filePreviewMode, type PreviewFile } from "@/components/file-preview/file-preview-dialog";
import type { DeliverableSummary } from "@/lib/base/core/types";
import { uploadFormatOf, type UploadFamily } from "@/lib/docs/upload-formats";
import { cn } from "@/lib/utils";
import { DeliverablePanel, DeliverablePanelDialog } from "../deliverable-panel";
import type { BaseCellProps } from "./types";

export type DeliverableCellValue = DeliverableSummary | null;
export type DeliverableCellProps = BaseCellProps<DeliverableCellValue>;

function badgeOf(fileName: string, ext: string) {
  return uploadFormatOf(fileName)?.badge ?? ext.toUpperCase().slice(0, 5);
}

export function DeliverableCell({ table, field, row, value, editable, variant, onChange }: DeliverableCellProps) {
  const [panelOpen, setPanelOpen] = useState(false);
  const [preview, setPreview] = useState<PreviewFile | null>(null);

  const openLatest = (v: DeliverableSummary) => {
    const url = `/api/base/deliverables/${v.latestVersionId}/file`;
    const downloadHref = `${url}?download=1`;
    if (filePreviewMode({ fileName: v.fileName, mimeType: v.mediaType, size: v.size }) === "download") {
      const a = document.createElement("a");
      a.href = downloadHref;
      a.download = v.fileName;
      a.click();
      return;
    }
    setPreview({ url, downloadHref, fileName: v.fileName, mimeType: v.mediaType, size: v.size });
  };

  const panel = (
    <DeliverablePanelDialog
      open={panelOpen}
      onOpenChange={setPanelOpen}
      title={`${field.name} · 交付物`}
      table={table}
      rowId={row.id}
      fieldId={field.id}
      editable={editable}
      summary={value}
      onChanged={(summary) => void onChange?.(summary)}
    />
  );

  if (variant === "detail") {
    return (
      <div className="min-w-0" onClick={(e) => e.stopPropagation()}>
        <DeliverablePanel table={table} rowId={row.id} fieldId={field.id} editable={editable} summary={value} onChanged={(summary) => void onChange?.(summary)} />
      </div>
    );
  }

  if (!value) {
    if (!editable) return <span className="text-sm text-ink-3">—</span>;
    return (
      <>
        <button
          type="button"
          className="inline-flex max-w-full items-center gap-1 rounded px-1 py-0.5 text-[13px] text-ink-3 hover:bg-hover hover:text-ink"
          onClick={(e) => {
            e.stopPropagation();
            setPanelOpen(true);
          }}
        >
          <FileUp className="size-3.5 shrink-0" />
          提交交付物
        </button>
        {panel}
      </>
    );
  }

  return (
    <span className="inline-flex max-w-full min-w-0 items-center gap-1.5 text-sm" onClick={(e) => e.stopPropagation()}>
      <FormatBadge family={value.family as UploadFamily} label={badgeOf(value.fileName, value.ext)} />
      <button type="button" className="min-w-0 truncate text-ink hover:text-accent hover:underline" title={value.fileName} onClick={() => openLatest(value)}>
        {value.fileName}
      </button>
      <button
        type="button"
        data-deliverable-version={value.version}
        className="inline-flex h-[18px] shrink-0 items-center rounded border border-accent/30 bg-accent-soft px-1 font-mono text-[10px] font-semibold tabular-nums text-accent hover:border-accent"
        title={`最新为${value.versionLabel}，点击查看全部版本`}
        onClick={() => setPanelOpen(true)}
      >
        {value.versionLabel}
      </button>
      {value.totalVersions > 1 && (
        <span className="shrink-0 font-mono text-[10px] tabular-nums text-ink-3" title={`共 ${value.totalVersions} 版`}>
          ×{value.totalVersions}
        </span>
      )}
      <button
        type="button"
        className={cn("shrink-0 rounded p-0.5 text-ink-3 hover:bg-hover hover:text-ink")}
        title="版本历史"
        onClick={() => setPanelOpen(true)}
      >
        <History className="size-3.5" />
      </button>
      {panel}
      {preview && <FilePreviewDialog open onOpenChange={(v) => !v && setPreview(null)} file={preview} />}
    </span>
  );
}
