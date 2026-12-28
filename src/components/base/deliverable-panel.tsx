"use client";

/**
 * 交付物面板：最新版本高亮卡片（预览 / 下载 / 提交下一版）+ 历史版本时间线（预览 / 下载 / 撤回）+ 拖拽上传提交区。
 * 任务详情抽屉可以直接内联嵌入（DeliverablePanel），也可以用 DeliverablePanelDialog 弹窗打开。
 */
import { useCallback, useEffect, useRef, useState, type DragEvent } from "react";
import { format } from "date-fns";
import { ChevronDown, ChevronRight, Download, Eye, FileUp, Loader2, RotateCcw, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button, buttonClass } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { FilePreviewDialog, filePreviewMode, type PreviewFile } from "@/components/file-preview/file-preview-dialog";
import { FormatBadge, hasDraggedFiles } from "@/components/docs/upload-dialog";
import type { DeliverableSummary, TableRef } from "@/lib/base/core/types";
import { formatBytes } from "@/lib/file-preview/kinds";
import { UPLOAD_ACCEPT, UPLOAD_MAX_BYTES, uploadFormatOf, type UploadFamily } from "@/lib/docs/upload-formats";
import { cn } from "@/lib/utils";

export type DeliverableVersionItem = {
  id: string;
  version: number;
  versionLabel: string;
  isLatest: boolean;
  fileName: string;
  ext: string;
  family: string;
  mediaType: string;
  size: number;
  note: string | null;
  textStatus: string;
  createdById: string;
  createdByName: string;
  createdAt: string;
};

type ListResponse = { versions: DeliverableVersionItem[]; canEdit: boolean; nextVersionLabel: string };

const fileUrl = (id: string) => `/api/base/deliverables/${id}/file`;

function badgeOf(v: Pick<DeliverableVersionItem, "fileName" | "ext">) {
  return uploadFormatOf(v.fileName)?.badge ?? v.ext.toUpperCase().slice(0, 5);
}

/** 历史版本折叠条的标题（history 按版本号倒序）：只有一个历史版本时不写成「第一版 ~ 第一版」 */
export function deliverableHistoryLabel(history: readonly Pick<DeliverableVersionItem, "versionLabel">[]): string {
  if (!history.length) return "";
  if (history.length === 1) return `历史版本（${history[0].versionLabel}）`;
  return `历史版本（${history[history.length - 1].versionLabel} ~ ${history[0].versionLabel}）`;
}

export function DeliverablePanel({
  table,
  rowId,
  fieldId,
  editable,
  focusVersionId,
  autoPreview = false,
  onChanged,
  className,
}: {
  table: TableRef;
  rowId: string;
  fieldId: string;
  editable: boolean;
  summary?: DeliverableSummary | null;
  focusVersionId?: string | null;
  /** 打开时自动定位到 focusVersionId 并在线预览（任务链接 ?deliverable=<版本 id>）；只能下载的格式只定位不自动下载 */
  autoPreview?: boolean;
  onChanged?: (summary: DeliverableSummary | null) => void;
  className?: string;
}) {
  const [data, setData] = useState<ListResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [preview, setPreview] = useState<PreviewFile | null>(null);
  const [submitOpen, setSubmitOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState<boolean | null>(null);
  const [confirmWithdraw, setConfirmWithdraw] = useState(false);
  const [withdrawing, setWithdrawing] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const sp = new URLSearchParams({ tableKind: table.tableKind, tableRef: table.tableRef, rowId, fieldId });
      const res = await fetch(`/api/base/deliverables?${sp}`);
      const body = (await res.json().catch(() => null)) as (ListResponse & { error?: string }) | null;
      if (!res.ok || !body?.versions) {
        setError(body?.error ?? `加载失败（${res.status}）`);
        setData(null);
      } else {
        setData(body);
      }
    } catch {
      setError("网络错误，加载失败");
    } finally {
      setLoading(false);
    }
  }, [table.tableKind, table.tableRef, rowId, fieldId]);

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void load();
  }, [load]);

  // 深链定位：版本列表到达后滚动到该版本，能预览的格式直接打开在线预览（只做一次）
  const autoOpened = useRef(false);
  useEffect(() => {
    if (!autoPreview || autoOpened.current || !focusVersionId || !data) return;
    const v = data.versions.find((x) => x.id === focusVersionId);
    if (!v) return;
    autoOpened.current = true;
    document.querySelector(`[data-deliverable-version="${v.id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
    if (filePreviewMode({ fileName: v.fileName, mimeType: v.mediaType, size: v.size }) === "download") return;
    const url = fileUrl(v.id);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPreview({ url, downloadHref: `${url}?download=1`, fileName: v.fileName, mimeType: v.mediaType, size: v.size });
  }, [autoPreview, focusVersionId, data]);

  const versions = data?.versions ?? [];
  const latest = versions.find((v) => v.isLatest) ?? null;
  const history = versions.filter((v) => !v.isLatest);
  const canSubmit = editable && (data?.canEdit ?? false);

  const openFile = (v: DeliverableVersionItem) => {
    const url = fileUrl(v.id);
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

  const withdraw = async () => {
    if (!latest || withdrawing) return;
    setWithdrawing(true);
    try {
      const res = await fetch(`/api/base/deliverables/${latest.id}`, { method: "DELETE" });
      const body = (await res.json().catch(() => null)) as { summary?: DeliverableSummary | null; error?: string } | null;
      if (!res.ok) {
        toast.error(body?.error ?? `撤回失败（${res.status}）`);
        return;
      }
      toast.success(`已撤回${latest.versionLabel}`);
      setConfirmWithdraw(false);
      onChanged?.(body?.summary ?? null);
      await load();
    } catch {
      toast.error("网络错误，撤回失败");
    } finally {
      setWithdrawing(false);
    }
  };

  const uploaded = async (item: DeliverableVersionItem, s: DeliverableSummary | null) => {
    toast.success(`已提交${item.versionLabel}`);
    setSubmitOpen(false);
    onChanged?.(s);
    await load();
  };

  // 历史版本默认折叠；focusVersionId 指向历史版本时展开
  const focusInHistory = !!focusVersionId && history.some((v) => v.id === focusVersionId);
  const expanded = historyOpen ?? focusInHistory;
  const historyLabel = deliverableHistoryLabel(history);

  return (
    <div className={cn("min-w-0 space-y-3", className)}>
      {loading && (
        <div className="flex items-center gap-2 py-4 text-[13px] text-ink-3">
          <Loader2 className="size-3.5 animate-spin" />
          加载交付物…
        </div>
      )}
      {!loading && error && (
        <div className="flex flex-wrap items-center gap-2 py-2 text-[13px] text-danger">
          {error}
          <Button size="xs" variant="ghost" onClick={() => void load()}>
            重试
          </Button>
        </div>
      )}

      {!loading && !error && latest && (
        <div
          data-deliverable-version={latest.id}
          className={cn(
            "min-w-0 rounded-[10px] border border-line-strong bg-panel-soft/75 p-3.5",
            latest.id === focusVersionId && "ring-2 ring-ink/25",
          )}
        >
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="oa-obsidian-badge inline-flex h-5 shrink-0 items-center rounded-[5px] px-1.5 text-[11px] font-medium">
              {latest.versionLabel} · 最新
            </span>
            <FormatBadge family={latest.family as UploadFamily} label={badgeOf(latest)} />
            <span className="min-w-0 truncate text-[14px] font-medium text-ink" title={latest.fileName}>
              {latest.fileName}
            </span>
          </div>
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-3">
            <span className="font-mono tabular-nums">{formatBytes(latest.size)}</span>
            <span>{latest.createdByName}</span>
            <span className="font-mono tabular-nums">{format(new Date(latest.createdAt), "yyyy-MM-dd HH:mm")}</span>
          </div>
          {latest.note && <div className="mt-1.5 whitespace-pre-wrap break-words text-[13px] text-ink-2">{latest.note}</div>}
          <div className="mt-2.5 flex flex-wrap items-center gap-2">
            <Button size="xs" variant="default" onClick={() => openFile(latest)}>
              <Eye className="size-3.5" />
              在线预览
            </Button>
            <a href={`${fileUrl(latest.id)}?download=1`} download={latest.fileName} className={buttonClass("default", "xs")}>
              <Download className="size-3.5" />
              下载原文件
            </a>
            {canSubmit && !submitOpen && (
              <Button size="xs" variant="primary" onClick={() => setSubmitOpen(true)}>
                <Upload className="size-3.5" />
                提交{data?.nextVersionLabel ?? "下一版"}
              </Button>
            )}
            {canSubmit && !confirmWithdraw && (
              <Button size="xs" variant="ghost" className="text-danger" onClick={() => setConfirmWithdraw(true)}>
                <RotateCcw className="size-3.5" />
                撤回
              </Button>
            )}
            {canSubmit && confirmWithdraw && (
              <span className="inline-flex flex-wrap items-center gap-1.5 text-xs text-danger">
                确认撤回{latest.versionLabel}？
                <Button size="xs" variant="danger" loading={withdrawing} onClick={() => void withdraw()}>
                  确认撤回
                </Button>
                <Button size="xs" variant="ghost" disabled={withdrawing} onClick={() => setConfirmWithdraw(false)}>
                  取消
                </Button>
              </span>
            )}
          </div>
        </div>
      )}

      {!loading && !error && history.length > 0 && (
        <div className="min-w-0">
          <button type="button" className="flex items-center gap-1 text-xs font-medium text-ink-2 hover:text-ink" onClick={() => setHistoryOpen(!expanded)}>
            {expanded ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />}
            {historyLabel}
          </button>
          {expanded && (
            <ol className="relative mt-2.5 ml-1.5 space-y-3 border-l border-line pl-4">
              {history.map((v) => (
                <li key={v.id} className="relative min-w-0" data-deliverable-version={v.id} data-focus={v.id === focusVersionId ? "" : undefined}>
                  <span
                    aria-hidden
                    className={cn(
                      "absolute -left-[20.5px] top-1.5 size-2 rounded-full border bg-canvas",
                      v.id === focusVersionId ? "border-ink bg-ink" : "border-line-strong",
                    )}
                  />
                  <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                    <span
                      className={cn(
                        "inline-flex h-[18px] shrink-0 items-center rounded-[4px] border px-1.5 font-mono text-[10.5px] font-medium tabular-nums",
                        v.id === focusVersionId ? "border-ink bg-sunken text-ink" : "border-line bg-panel-soft text-ink-3",
                      )}
                    >
                      {v.versionLabel}
                    </span>
                    <FormatBadge family={v.family as UploadFamily} label={badgeOf(v)} />
                    <span className="min-w-0 truncate text-[13.5px] font-medium text-ink" title={v.fileName}>
                      {v.fileName}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-xs text-ink-3">
                    <span className="font-mono tabular-nums">{formatBytes(v.size)}</span>
                    <span>{v.createdByName}</span>
                    <span className="font-mono tabular-nums">{format(new Date(v.createdAt), "yyyy-MM-dd HH:mm")}</span>
                    <button type="button" className="font-medium text-ink-2 hover:text-ink hover:underline" onClick={() => openFile(v)}>
                      在线预览
                    </button>
                    <a href={`${fileUrl(v.id)}?download=1`} download={v.fileName} className="font-medium text-ink-2 hover:text-ink hover:underline">
                      下载
                    </a>
                  </div>
                  {v.note && <div className="mt-0.5 whitespace-pre-wrap break-words text-xs text-ink-3">{v.note}</div>}
                </li>
              ))}
            </ol>
          )}
        </div>
      )}

      {!loading && !error && (submitOpen || !latest) && canSubmit && (
        <SubmitArea table={table} rowId={rowId} fieldId={fieldId} nextVersionLabel={data?.nextVersionLabel ?? "第一版"} onDone={uploaded} onCancel={latest ? () => setSubmitOpen(false) : null} />
      )}
      {!loading && !error && !latest && !canSubmit && <div className="py-2 text-[13px] text-ink-3">还没有交付物{editable ? "" : "，你没有提交权限"}</div>}

      {preview && <FilePreviewDialog open onOpenChange={(v) => !v && setPreview(null)} file={preview} />}
    </div>
  );
}

function SubmitArea({
  table,
  rowId,
  fieldId,
  nextVersionLabel,
  onDone,
  onCancel,
}: {
  table: TableRef;
  rowId: string;
  fieldId: string;
  nextVersionLabel: string;
  onDone: (item: DeliverableVersionItem, summary: DeliverableSummary | null) => void;
  onCancel: (() => void) | null;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [note, setNote] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [over, setOver] = useState(false);
  const busy = progress !== null;

  const pick = (f: File | null | undefined) => {
    if (!f) return;
    const formatInfo = uploadFormatOf(f.name);
    if (!formatInfo) {
      setFile(null);
      setFileError(`不支持上传「${f.name}」这种格式`);
      return;
    }
    if (f.size > UPLOAD_MAX_BYTES) {
      setFile(null);
      setFileError(`「${f.name}」超过 50MB 大小限制`);
      return;
    }
    if (f.size === 0) {
      setFile(null);
      setFileError(`「${f.name}」是空文件`);
      return;
    }
    setFile(f);
    setFileError(null);
  };

  const submit = () => {
    if (!file || busy) return;
    const form = new FormData();
    form.set("file", file);
    form.set("tableKind", table.tableKind);
    form.set("tableRef", table.tableRef);
    form.set("rowId", rowId);
    form.set("fieldId", fieldId);
    if (note.trim()) form.set("note", note.trim());
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/base/deliverables");
    xhr.responseType = "json";
    setProgress(0);
    xhr.upload.onprogress = (e) => e.lengthComputable && setProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      setProgress(null);
      const body = xhr.response as { version?: DeliverableVersionItem; summary?: DeliverableSummary; error?: string } | null;
      if (xhr.status >= 200 && xhr.status < 300 && body?.version) {
        onDone(body.version, body.summary ?? null);
      } else {
        toast.error(body?.error ?? `提交失败（${xhr.status}）`);
      }
    };
    xhr.onerror = () => {
      setProgress(null);
      toast.error("网络错误，提交失败");
    };
    xhr.send(form);
  };

  const onDrop = (e: DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    setOver(false);
    if (!busy) pick(e.dataTransfer.files[0]);
  };

  return (
    <div className="min-w-0 rounded-lg border border-dashed border-line-strong p-3" onDragOver={(e) => hasDraggedFiles(e) && (e.preventDefault(), setOver(true))} onDragLeave={() => setOver(false)} onDrop={onDrop}>
      <div className={cn("flex min-w-0 flex-wrap items-center gap-2 rounded-md px-2 py-3 text-[13px]", over ? "bg-accent/10" : "bg-hover/60")}>
        <FileUp className="size-4 shrink-0 text-ink-3" />
        {file ? (
          <span className="min-w-0 truncate text-ink" title={file.name}>
            {file.name}
            <span className="ml-1.5 text-xs text-ink-3">{formatBytes(file.size)}</span>
          </span>
        ) : (
          <span className="text-ink-3">拖拽文件到这里，或</span>
        )}
        <Button size="xs" variant="default" disabled={busy} onClick={() => inputRef.current?.click()}>
          {file ? "重新选择" : "选择文件"}
        </Button>
        {file && !busy && (
          <Button size="xs" variant="ghost" onClick={() => setFile(null)}>
            移除
          </Button>
        )}
        <input
          ref={inputRef}
          type="file"
          accept={UPLOAD_ACCEPT}
          className="hidden"
          onChange={(e) => {
            pick(e.target.files?.[0]);
            e.target.value = "";
          }}
        />
      </div>
      {fileError && <div className="mt-1.5 text-xs text-danger">{fileError}</div>}
      <textarea
        value={note}
        onChange={(e) => setNote(e.target.value.slice(0, 500))}
        rows={2}
        maxLength={500}
        placeholder="本版修改说明（可选，最多 500 字）"
        className="mt-2 w-full min-w-0 resize-none rounded-md border border-line bg-canvas px-2.5 py-1.5 text-[13px] text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none"
      />
      {progress !== null && (
        <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-hover">
          <div className="h-full rounded-full bg-accent transition-[width,background-color]" style={{ width: `${progress}%` }} />
        </div>
      )}
      <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
        {onCancel && (
          <Button size="xs" variant="ghost" disabled={busy} onClick={onCancel}>
            取消
          </Button>
        )}
        <Button size="xs" variant="primary" disabled={!file || busy} loading={busy} onClick={submit}>
          {busy ? `上传中 ${progress}%` : `提交${nextVersionLabel}`}
        </Button>
      </div>
    </div>
  );
}

type PanelProps = Parameters<typeof DeliverablePanel>[0];

/** 弹窗版交付物面板：表格单元格 / 列表里点开使用 */
export function DeliverablePanelDialog({ open, onOpenChange, title, ...panel }: PanelProps & { open: boolean; onOpenChange: (open: boolean) => void; title?: string }) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent size="lg" title={title ?? "交付物"}>
          <DeliverablePanel {...panel} />
        </DialogContent>
      )}
    </Dialog>
  );
}
