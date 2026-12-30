"use client";

import { useEffect, useRef, useState, type DragEvent, type ReactNode } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AlertCircle, CheckCircle2, FileUp, Loader2, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import { Button, IconButton } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { formatBytes } from "@/lib/file-preview/kinds";
import { cn } from "@/lib/utils";
import { FAMILY_INFO, UPLOAD_ACCEPT, UPLOAD_MAX_BYTES, uploadFormatOf, type UploadFamily, type UploadFormat, type UploadMode } from "@/lib/docs/upload-formats";

export type UploadTarget = { spaceId: string; parentId: string | null; label?: string };

type UploadResult = { id: string; kind: "page" | "database" | "file"; title: string; warnings: string[]; textStatus?: string; rows?: number };

type Item = {
  key: string;
  file: File;
  format: UploadFormat | null;
  mode: UploadMode;
  sheets: string[] | null;
  sheet: string;
  status: "ready" | "uploading" | "done" | "error";
  progress: number;
  error?: string;
  result?: UploadResult;
};

let seq = 0;

/** 文件格式徽标（PDF / DOCX / XLSX / PPTX / MD …） */
export function FormatBadge({ family, label, className }: { family: UploadFamily | null | undefined; label: string; className?: string }) {
  const tone = family ? FAMILY_INFO[family].tone : "bg-tag-gray text-ink-2";
  return <span className={cn("inline-flex h-[18px] shrink-0 items-center rounded px-1 text-[10px] font-semibold leading-none tracking-wide", tone, className)}>{label}</span>;
}

export const hasDraggedFiles = (e: DragEvent) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

function itemOf(file: File): Item {
  const format = uploadFormatOf(file.name);
  const error = !format
    ? "不支持该格式"
    : file.size > UPLOAD_MAX_BYTES
      ? "超过 50MB 大小限制"
      : file.size === 0
        ? "文件是空的"
        : undefined;
  return { key: `u${++seq}`, file, format, mode: format?.defaultMode ?? "file", sheets: null, sheet: "", status: error ? "error" : "ready", progress: 0, error };
}

/** 读取表格的工作表名（导入为多维表格时选择工作表）；只解析目录，不展开单元格 */
async function readSheetNames(file: File): Promise<string[]> {
  const xlsx = await import("xlsx");
  const wb = xlsx.read(new Uint8Array(await file.arrayBuffer()), { type: "array", bookSheets: true });
  return wb.SheetNames;
}

function send(item: Item, target: UploadTarget, onProgress: (p: number) => void): Promise<UploadResult> {
  return new Promise((resolve, reject) => {
    const form = new FormData();
    form.set("file", item.file);
    form.set("spaceId", target.spaceId);
    if (target.parentId) form.set("parentId", target.parentId);
    form.set("mode", item.mode);
    if (item.sheet) form.set("sheet", item.sheet);
    const xhr = new XMLHttpRequest();
    xhr.open("POST", "/api/docs/upload");
    xhr.responseType = "json";
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(Math.round((e.loaded / e.total) * 100));
    xhr.onload = () => {
      const body = xhr.response as (UploadResult & { error?: string }) | null;
      if (xhr.status >= 200 && xhr.status < 300 && body?.id) resolve(body);
      else reject(new Error(body?.error ?? `上传失败（${xhr.status}）`));
    };
    xhr.onerror = () => reject(new Error("网络错误，上传失败"));
    xhr.send(form);
  });
}

const RESULT_LABEL: Record<UploadResult["kind"], string> = { page: "已导入为在线文档", database: "已导入为多维表格", file: "已保留原文件" };

export function UploadDialog({
  target,
  open,
  onOpenChange,
  initialFiles,
}: {
  target: UploadTarget;
  open: boolean;
  onOpenChange: (v: boolean) => void;
  initialFiles?: File[] | null;
}) {
  const router = useRouter();
  const inputRef = useRef<HTMLInputElement>(null);
  const [items, setItems] = useState<Item[]>([]);
  const [busy, setBusy] = useState(false);
  const [over, setOver] = useState(false);
  const consumed = useRef<File[] | null>(null);

  const patch = (key: string, p: Partial<Item>) => setItems((list) => list.map((i) => (i.key === key ? { ...i, ...p } : i)));

  const loadSheets = (item: Item) => {
    if (item.format?.family !== "sheet" || item.sheets) return;
    readSheetNames(item.file).then(
      (names) => patch(item.key, { sheets: names, sheet: "" }),
      () => patch(item.key, { sheets: [] }),
    );
  };

  const add = (files: File[]) => {
    if (!files.length) return;
    const next = files.map(itemOf);
    setItems((list) => [...list, ...next]);
    next.filter((i) => i.mode === "import").forEach(loadSheets);
  };

  useEffect(() => {
    if (open && initialFiles?.length && consumed.current !== initialFiles) {
      consumed.current = initialFiles;
      add(initialFiles);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, initialFiles]);

  const close = () => {
    if (busy) return;
    setItems([]);
    onOpenChange(false);
  };

  const ready = items.filter((i) => i.status === "ready");
  const finished = items.some((i) => i.status === "done");

  const submit = async () => {
    if (!ready.length || busy) return;
    setBusy(true);
    const done: UploadResult[] = [];
    let failed = 0;
    for (const item of ready) {
      patch(item.key, { status: "uploading", progress: 0, error: undefined });
      try {
        const result = await send(item, target, (progress) => patch(item.key, { progress }));
        done.push(result);
        patch(item.key, { status: "done", progress: 100, result });
      } catch (e) {
        failed += 1;
        patch(item.key, { status: "error", error: e instanceof Error ? e.message : "上传失败" });
      }
    }
    setBusy(false);
    if (done.length) router.refresh();
    if (done.length && !failed) toast.success(done.length === 1 ? `「${done[0].title}」${RESULT_LABEL[done[0].kind]}` : `已上传 ${done.length} 个文档`);
    else if (failed) toast.error(`${failed} 个文件上传失败`);
    const warnings = done.flatMap((d) => d.warnings ?? []);
    if (warnings.length) toast.warning(warnings[0], { description: warnings.length > 1 ? `另有 ${warnings.length - 1} 条提示` : undefined });
    if (done.length === 1 && !failed && items.length === 1) {
      setItems([]);
      onOpenChange(false);
      router.push(`/docs/${done[0].id}`);
    }
  };

  const onDrop = (e: DragEvent) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    setOver(false);
    if (!busy) add(Array.from(e.dataTransfer.files));
  };

  return (
    <Dialog open={open} onOpenChange={(v) => (v ? onOpenChange(true) : close())}>
      {open && (
        <DialogContent
          size="lg"
          title="上传 / 导入文档"
          description={
            <>
              支持 PDF、Word（.docx / .doc）、Excel、CSV、PPT、Markdown、文本与代码等，单个文件不超过 50MB
              {target.label && (
                <span className="mt-0.5 block truncate text-xs text-ink-3" data-upload-target>
                  上传到：{target.label}
                </span>
              )}
            </>
          }
          footer={
            <>
              <Button variant="ghost" onClick={close} disabled={busy}>
                {finished ? "完成" : "取消"}
              </Button>
              <Button variant="primary" onClick={() => void submit()} disabled={!ready.length || busy} data-upload-submit>
                {busy ? <Loader2 className="size-3.5 animate-spin" /> : <Upload className="size-3.5" />}
                {busy ? "上传中…" : ready.length ? `开始上传（${ready.length}）` : "开始上传"}
              </Button>
            </>
          }
        >
          <div className="space-y-3" data-form-value={ready.length} onDragOver={(e) => hasDraggedFiles(e) && (e.preventDefault(), setOver(true))} onDragLeave={() => setOver(false)} onDrop={onDrop}>
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={busy}
              className={cn(
                "flex w-full flex-col items-center gap-1.5 rounded-lg border border-dashed border-line-strong px-4 py-5 text-sm text-ink-2 transition-colors duration-instant hover:bg-sidebar",
                over && "border-accent bg-accent-soft",
              )}
              data-upload-pick
            >
              <FileUp className="size-5 text-ink-3" />
              点击选择文件，或把文件拖到这里（可多选）
              <span className="text-xs text-ink-3">Markdown / Word / 表格可导入为在线文档或多维表格，也可以保留原文件在线预览</span>
            </button>
            <input
              ref={inputRef}
              type="file"
              multiple
              accept={UPLOAD_ACCEPT}
              hidden
              data-upload-input
              onChange={(e) => {
                add(Array.from(e.target.files ?? []));
                e.target.value = "";
              }}
            />
            {items.length > 0 && (
              <ul className="space-y-1.5" data-upload-list>
                {items.map((item) => (
                  <UploadRow
                    key={item.key}
                    item={item}
                    busy={busy}
                    onMode={(mode) => {
                      patch(item.key, { mode });
                      if (mode === "import") loadSheets(item);
                    }}
                    onSheet={(sheet) => patch(item.key, { sheet })}
                    onRemove={() => setItems((list) => list.filter((i) => i.key !== item.key))}
                    onRetry={() => patch(item.key, { status: "ready", error: undefined, progress: 0 })}
                  />
                ))}
              </ul>
            )}
          </div>
        </DialogContent>
      )}
    </Dialog>
  );
}

function UploadRow({
  item,
  busy,
  onMode,
  onSheet,
  onRemove,
  onRetry,
}: {
  item: Item;
  busy: boolean;
  onMode: (m: UploadMode) => void;
  onSheet: (s: string) => void;
  onRemove: () => void;
  onRetry: () => void;
}) {
  const { format } = item;
  const editable = item.status === "ready" && !busy;
  const importLabel = format?.convert === "database" ? "导入为多维表格" : "导入为在线文档";
  return (
    <li className="rounded-lg border border-line px-2.5 py-2" data-upload-item={item.file.name}>
      <div className="flex min-w-0 items-center gap-2">
        <FormatBadge family={format?.family} label={format?.badge ?? "?"} />
        <span className="min-w-0 flex-1 truncate text-[13px] text-ink" title={item.file.name}>
          {item.file.name}
        </span>
        <span className="shrink-0 text-xs text-ink-3">{formatBytes(item.file.size)}</span>
        {item.status === "done" ? (
          <CheckCircle2 className="size-4 shrink-0 text-tag-green-ink" />
        ) : item.status === "uploading" ? (
          <span className="flex shrink-0 items-center gap-1 text-xs text-ink-3">
            <Loader2 className="size-3.5 animate-spin" />
            {item.progress < 100 ? `${item.progress}%` : "处理中"}
          </span>
        ) : (
          !busy && (
            <IconButton title="移除" aria-label="移除" onClick={onRemove}>
              <Trash2 className="size-3.5" />
            </IconButton>
          )
        )}
      </div>
      {format && item.status !== "done" && (
        <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
          {format.convert ? (
            <div className="inline-flex rounded-md border border-line p-0.5 text-xs" role="radiogroup" aria-label="上传方式">
              <ModeButton active={item.mode === "import"} disabled={!editable} onClick={() => onMode("import")}>
                {importLabel}
              </ModeButton>
              <ModeButton active={item.mode === "file"} disabled={!editable} onClick={() => onMode("file")}>
                保留原文件
              </ModeButton>
            </div>
          ) : (
            <span className="text-xs text-ink-3">保留原文件 · 在线预览，并提取全文用于搜索</span>
          )}
          {item.mode === "import" && format.family === "sheet" && item.sheets && item.sheets.length > 1 && (
            <select
              className="h-7 max-w-full rounded-md border border-line bg-canvas px-1.5 text-xs text-ink-2"
              value={item.sheet}
              disabled={!editable}
              onChange={(e) => onSheet(e.target.value)}
              aria-label="选择工作表"
            >
              <option value="">首个有数据的工作表</option>
              {item.sheets.map((s) => (
                <option key={s} value={s}>
                  {s}
                </option>
              ))}
            </select>
          )}
        </div>
      )}
      {item.status === "uploading" && (
        <div className="mt-1.5 h-1 overflow-hidden rounded bg-hover">
          <div className="h-full bg-accent transition-[width]" style={{ width: `${Math.max(4, item.progress)}%` }} />
        </div>
      )}
      {item.status === "error" && item.error && (
        <div className="mt-1 flex items-start gap-1 text-xs text-danger">
          <AlertCircle className="mt-px size-3.5 shrink-0" />
          <span className="min-w-0 flex-1 break-words">{item.error}</span>
          {format && item.file.size <= UPLOAD_MAX_BYTES && item.file.size > 0 && !busy && (
            <button type="button" className="shrink-0 text-accent hover:underline" onClick={onRetry}>
              重试
            </button>
          )}
        </div>
      )}
      {item.status === "done" && item.result && (
        <div className="mt-1 flex flex-wrap items-center gap-x-2 text-xs text-ink-2">
          <span>
            {RESULT_LABEL[item.result.kind]}
            {item.result.rows !== undefined ? `（${item.result.rows} 行）` : ""}
          </span>
          <Link href={`/docs/${item.result.id}`} className="text-accent hover:underline">
            打开「{item.result.title}」
          </Link>
          {item.result.warnings?.length > 0 && <span className="w-full text-ink-3">{item.result.warnings.join("；")}</span>}
        </div>
      )}
    </li>
  );
}

function ModeButton({ active, disabled, onClick, children }: { active: boolean; disabled: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={active}
      disabled={disabled}
      onClick={onClick}
      className={cn("rounded px-2 py-1 transition-colors duration-instant disabled:cursor-default", active ? "bg-accent text-white" : "text-ink-2 hover:bg-hover disabled:hover:bg-transparent")}
    >
      {children}
    </button>
  );
}

/** 「上传文档」按钮（空间主页 / 文档首页） */
export function UploadDocsButton({ target, variant = "default", className }: { target: UploadTarget; variant?: "primary" | "default" | "ghost" | "subtle"; className?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant={variant} className={className} onClick={() => setOpen(true)} data-upload-open>
        <Upload className="size-3.5" />
        上传文档
      </Button>
      <UploadDialog target={target} open={open} onOpenChange={setOpen} />
    </>
  );
}

/** 拖拽上传区域：把文件拖进来时显示提示，松开后打开上传弹窗 */
export function UploadDropZone({ target, disabled, className, children }: { target: UploadTarget; disabled?: boolean; className?: string; children: ReactNode }) {
  const [over, setOver] = useState(false);
  const [files, setFiles] = useState<File[] | null>(null);
  const depth = useRef(0);
  if (disabled) return <div className={className}>{children}</div>;
  return (
    <div
      className={cn("relative", className)}
      onDragEnter={(e) => {
        if (!hasDraggedFiles(e)) return;
        depth.current += 1;
        setOver(true);
      }}
      onDragOver={(e) => {
        if (!hasDraggedFiles(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(e) => {
        if (!hasDraggedFiles(e)) return;
        depth.current = Math.max(0, depth.current - 1);
        if (!depth.current) setOver(false);
      }}
      onDrop={(e) => {
        if (!hasDraggedFiles(e)) return;
        e.preventDefault();
        depth.current = 0;
        setOver(false);
        const list = Array.from(e.dataTransfer.files);
        if (list.length) setFiles(list);
      }}
      data-upload-dropzone
    >
      {children}
      {over && (
        <div className="pointer-events-none absolute inset-0 z-30 flex items-center justify-center rounded-lg border-2 border-dashed border-accent bg-accent-soft/80">
          <div className="flex items-center gap-2 rounded-lg bg-canvas px-4 py-2 text-sm font-medium text-ink shadow-card">
            <FileUp className="size-4 text-accent" />
            松开即可上传{target.label ? `到「${target.label}」` : ""}
          </div>
        </div>
      )}
      <UploadDialog target={target} open={!!files} onOpenChange={(v) => !v && setFiles(null)} initialFiles={files} />
    </div>
  );
}
