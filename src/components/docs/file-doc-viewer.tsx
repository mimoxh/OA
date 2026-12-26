"use client";

import { lazy, Suspense, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { useRouter } from "next/navigation";
import { Download, FilePlus2, History, Link2, Loader2, MoreHorizontal, RotateCcw, ScanSearch, Star, Trash2, Upload } from "lucide-react";
import { toast } from "sonner";
import type { JSONContent } from "@tiptap/react";
import { Avatar } from "@/components/ui/avatar";
import { Button, IconButton } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/components/ui/menu";
import { TopBar } from "@/components/ui/page";
import { useAction } from "@/components/ui/use-action";
import { FilePreviewDialog } from "@/components/file-preview/file-preview-dialog";
import { PreviewError, PreviewLoading } from "@/components/file-preview/preview-states";
import type { PreviewBodyProps } from "@/components/file-preview/types";
import { ShareToChatButton } from "@/components/im/share-to-chat";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { toggleFavorite, trashDocument, updateDocument } from "@/app/(app)/docs/actions";
import { copyWithToast } from "@/lib/clipboard";
import { decidePreview, formatBytes, isDarkPreview, type PreviewKind } from "@/lib/file-preview/kinds";
import { formatDateTime, formatRelative } from "@/lib/format";
import { TEXT_STATUS_LABEL, UPLOAD_ACCEPT, type FileTextStatus, type UploadFamily } from "@/lib/docs/upload-formats";
import { cn } from "@/lib/utils";
import { StaticDoc } from "./editor/static-doc";
import { emitDocMeta } from "./events";
import { FormatBadge } from "./upload-dialog";

// 与文件预览窗口共用渲染器：打开对应类型时才加载解析库
const BODIES: Partial<Record<PreviewKind, ComponentType<PreviewBodyProps>>> = {
  pdf: lazy(() => import("@/components/file-preview/bodies/pdf-body")),
  docx: lazy(() => import("@/components/file-preview/bodies/docx-body")),
  sheet: lazy(() => import("@/components/file-preview/bodies/sheet-body")),
  pptx: lazy(() => import("@/components/file-preview/bodies/pptx-body")),
  markdown: lazy(() => import("@/components/file-preview/bodies/text-body")),
  json: lazy(() => import("@/components/file-preview/bodies/text-body")),
  text: lazy(() => import("@/components/file-preview/bodies/text-body")),
  image: lazy(() => import("@/components/file-preview/bodies/image-body")),
  svg: lazy(() => import("@/components/file-preview/bodies/image-body")),
  video: lazy(() => import("@/components/file-preview/bodies/media-body")),
  audio: lazy(() => import("@/components/file-preview/bodies/media-body")),
  zip: lazy(() => import("@/components/file-preview/bodies/zip-body")),
};

type Person = { name: string; avatarColor: string } | null;

export type FileDocViewProps = {
  doc: { id: string; title: string; icon: string | null; spaceId: string; spaceName: string; spaceIcon: string; updatedAt: string; updatedBy: Person };
  file: {
    fileName: string;
    ext: string;
    family: UploadFamily;
    mediaType: string;
    size: number;
    version: number;
    uploadedAt: string;
    textStatus: FileTextStatus;
    textChars: number;
    badge: string;
    label: string;
    convert: "page" | "database" | null;
    uploadedBy: Person;
    versions: number;
  };
  reading: JSONContent | null;
  ancestors: { id: string; title: string; icon: string | null }[];
  favorite: boolean;
  canWrite: boolean;
};

type VersionItem = { id: string | null; version: number; fileName: string; size: number; mediaType: string; uploadedAt: string; uploadedBy: Person; current: boolean };

const fileUrl = (id: string, opts: { version?: string | null; v?: number; download?: boolean } = {}) => {
  const q = new URLSearchParams();
  if (opts.version) q.set("version", opts.version);
  if (opts.v) q.set("v", String(opts.v));
  if (opts.download) q.set("download", "1");
  const s = q.toString();
  return `/api/docs/${id}/file${s ? `?${s}` : ""}`;
};

export function FileDocView({ doc, file, reading, ancestors, favorite: initialFavorite, canWrite }: FileDocViewProps) {
  const router = useRouter();
  const { run } = useAction();
  const mobile = useIsMobileLayout();
  const [title, setTitle] = useState(doc.title);
  const [favorite, setFavorite] = useState(initialFavorite);
  const [uploading, setUploading] = useState(false);
  const [versionsOpen, setVersionsOpen] = useState(false);
  const [convertOpen, setConvertOpen] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const icon = doc.icon || "📄";


  const decision = useMemo(() => decidePreview({ fileName: file.fileName, mimeType: file.mediaType, size: file.size }), [file.fileName, file.mediaType, file.size]);
  const kind = decision.info.kind;
  const dark = isDarkPreview(kind);
  const Body = decision.mode === "preview" ? BODIES[kind] : undefined;
  const src = fileUrl(doc.id, { v: file.version });
  const downloadHref = fileUrl(doc.id, { v: file.version, download: true });

  const rename = async () => {
    const t = title.trim();
    if (t === doc.title) return;
    const r = await run(() => updateDocument({ id: doc.id, title: t }), { refresh: false, onSuccess: () => emitDocMeta({ id: doc.id, title: t }) });
    if (!r.ok) setTitle(doc.title);
  };

  const uploadVersion = async (f: File) => {
    setUploading(true);
    try {
      const form = new FormData();
      form.set("file", f);
      const res = await fetch(`/api/docs/${doc.id}/file`, { method: "POST", body: form });
      const data = (await res.json().catch(() => null)) as { version?: number; textStatus?: FileTextStatus; error?: string } | null;
      if (!res.ok || !data?.version) {
        toast.error(data?.error ?? `上传失败（${res.status}）`);
        return;
      }
      toast.success(`已上传新版本 v${data.version}`, { description: data.textStatus ? TEXT_STATUS_LABEL[data.textStatus] : undefined });
      router.refresh();
    } catch {
      toast.error("网络错误，上传失败");
    } finally {
      setUploading(false);
    }
  };

  const crumbs = [
    { label: `${doc.spaceIcon} ${doc.spaceName}`, href: `/docs?space=${doc.spaceId}` },
    ...ancestors.map((a) => ({ label: `${a.icon || "📄"} ${a.title || "无标题"}`, href: `/docs/${a.id}` })),
    { label: `${icon} ${title || "无标题"}` },
  ];
  const convertLabel = file.convert === "database" ? "另存为多维表格" : "另存为在线文档";
  const textHint = TEXT_STATUS_LABEL[file.textStatus];

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-file-doc={file.family}>
      <TopBar
        crumbs={crumbs}
        actions={
          <>
            <IconButton
              title={favorite ? "取消收藏" : "收藏"}
              onClick={() => void run(() => toggleFavorite(doc.id), { refresh: false, onSuccess: (r) => (setFavorite(r.favorite), router.refresh()) })}
            >
              <Star className={cn("size-4", favorite && "fill-tag-yellow-ink/80 text-tag-yellow-ink/80")} />
            </IconButton>
            <IconButton title="复制链接" onClick={() => void copyWithToast(`${location.origin}/docs/${doc.id}`, "链接已复制")}>
              <Link2 className="size-4" />
            </IconButton>
            <ShareToChatButton refType="document" refId={doc.id} title={title || "无标题"} subtitle={doc.spaceName} variant="icon" />
            <IconButton title="版本记录" className="max-md:hidden" onClick={() => setVersionsOpen(true)}>
              <History className="size-4" />
            </IconButton>
            <Menu>
              <MenuTrigger asChild>
                <IconButton title="更多" data-file-more>
                  <MoreHorizontal className="size-4" />
                </IconButton>
              </MenuTrigger>
              <MenuContent align="end" className="w-52">
                <MenuItem icon={<Download />} onSelect={() => window.open(downloadHref, "_blank", "noopener")}>
                  下载原文件
                </MenuItem>
                <MenuItem icon={<History />} onSelect={() => setVersionsOpen(true)}>
                  版本记录（{file.versions + 1}）
                </MenuItem>
                {canWrite && (
                  <>
                    <MenuItem icon={<Upload />} onSelect={() => inputRef.current?.click()}>
                      上传新版本
                    </MenuItem>
                    {file.convert && (
                      <MenuItem icon={<FilePlus2 />} onSelect={() => setConvertOpen(true)}>
                        {convertLabel}
                      </MenuItem>
                    )}
                    <MenuSeparator />
                    <MenuItem
                      icon={<Trash2 />}
                      danger
                      onSelect={() => void run(() => trashDocument(doc.id), { success: "已移到回收站", onSuccess: () => router.push(`/docs?space=${doc.spaceId}`) })}
                    >
                      移到回收站
                    </MenuItem>
                  </>
                )}
              </MenuContent>
            </Menu>
          </>
        }
      />
      <input
        ref={inputRef}
        type="file"
        hidden
        accept={UPLOAD_ACCEPT}
        data-file-version-input
        onChange={(e) => {
          const f = e.target.files?.[0];
          e.target.value = "";
          if (f) void uploadVersion(f);
        }}
      />

      <div className="mx-auto flex w-full max-w-[1500px] min-w-0 flex-1 flex-col px-6 pb-6 pt-5 max-md:px-3 max-md:pt-3">
        <header className="mb-3 flex flex-wrap items-start justify-between gap-x-4 gap-y-2" data-file-header>
          {/* 手机上标题独占一行，操作按钮换到下一行 */}
          <div className="min-w-0 flex-1 max-md:basis-full">
            <div className="flex min-w-0 items-center gap-2">
              <span className="shrink-0 text-[28px] leading-none max-md:text-[22px]" aria-hidden>
                {icon}
              </span>
              {canWrite ? (
                <input
                  className="min-w-0 flex-1 truncate rounded-md border border-transparent bg-transparent px-1.5 py-0.5 text-[22px] font-semibold text-ink outline-none hover:bg-hover focus:border-accent max-md:text-[18px]"
                  aria-label="文件标题"
                  placeholder="无标题"
                  value={title}
                  maxLength={200}
                  onChange={(e) => setTitle(e.target.value)}
                  onBlur={() => void rename()}
                  onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && e.currentTarget.blur()}
                />
              ) : (
                <h1 className="min-w-0 truncate text-[22px] font-semibold text-ink max-md:text-[18px]">{title || "无标题"}</h1>
              )}
              <FormatBadge family={file.family} label={file.badge} className="h-5 px-1.5 text-[11px]" />
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 pl-1 text-xs text-ink-3" data-file-meta>
              <span className="max-w-full truncate max-md:basis-full" title={file.fileName}>
                {file.fileName}
              </span>
              <span>{formatBytes(file.size)}</span>
              {file.uploadedBy && (
                <span className="flex items-center gap-1">
                  <Avatar name={file.uploadedBy.name} color={file.uploadedBy.avatarColor} size={14} />
                  {file.uploadedBy.name} 上传
                </span>
              )}
              <span title={formatDateTime(file.uploadedAt)}>更新于 {formatRelative(file.uploadedAt)}</span>
              <button type="button" className="hover:text-ink hover:underline" onClick={() => setVersionsOpen(true)}>
                版本 v{file.version}
              </button>
              <span className={cn("flex items-center gap-1", file.textStatus === "ok" || file.textStatus === "truncated" ? "text-tag-green-ink/90" : "text-ink-3")} title={textHint}>
                <ScanSearch className="size-3.5" />
                {file.textStatus === "ok" || file.textStatus === "truncated" ? "已提取全文" : "无可搜索文字"}
              </span>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-1.5" data-file-actions>
            <a href={downloadHref} download={file.fileName} className="inline-flex h-7 items-center gap-1.5 rounded-md border border-line-strong bg-canvas px-2.5 text-[13px] font-medium text-ink shadow-card hover:bg-hover" data-file-download>
              <Download className="size-3.5" />
              下载原文件
            </a>
            {canWrite && (
              <Button onClick={() => inputRef.current?.click()} loading={uploading} data-file-upload-version>
                {!uploading && <Upload className="size-3.5" />}
                上传新版本
              </Button>
            )}
            {canWrite && file.convert && (
              <Button variant="primary" onClick={() => setConvertOpen(true)} data-file-convert>
                <FilePlus2 className="size-3.5" />
                {convertLabel}
              </Button>
            )}
          </div>
        </header>

        <div
          className={cn(
            // 固定高度（不用 flex-1：父容器高度由内容决定时 flex-basis 会让高度退化为最小值）
            "relative min-h-[420px] shrink-0 overflow-hidden rounded-lg border border-line",
            mobile ? "h-[calc(100dvh-13.5rem)]" : "h-[calc(100dvh-10.5rem)]",
            dark ? "bg-dock-raised" : "bg-sunken",
          )}
          data-file-preview={reading ? "doc-reading" : kind}
        >
          {reading ? (
            <div className="absolute inset-0 overflow-y-auto bg-canvas">
              <div className="border-b border-line bg-sidebar px-4 py-2 text-xs text-ink-2">
                旧版 Word（.doc）以阅读视图显示服务端提取的正文，排版可能与原文件不同；完整版式请下载原文件查看
                {canWrite && file.convert ? "，或另存为在线文档后编辑。" : "。"}
              </div>
              <div className="mx-auto max-w-[820px] px-6 py-6 max-md:px-4">
                <StaticDoc content={reading} />
              </div>
            </div>
          ) : Body ? (
            <Suspense fallback={<PreviewLoading dark={dark} label="正在加载预览组件…" />}>
              <Body key={src} src={src} fileName={file.fileName} size={file.size} info={decision.info} downloadHref={downloadHref} fullscreen={mobile} dark={dark} />
            </Suspense>
          ) : (
            <PreviewError
              failure={decision.mode === "fallback" ? decision.reason : { title: "暂不支持在线预览该类型文件", detail: "可以下载原文件后用其他应用打开。" }}
              downloadHref={downloadHref}
              fileName={file.fileName}
              dark={dark}
            />
          )}
        </div>
        {file.textStatus !== "ok" && <p className="mt-2 px-1 text-xs text-ink-3">{textHint}</p>}
      </div>

      <VersionsDialog
        open={versionsOpen}
        onOpenChange={setVersionsOpen}
        docId={doc.id}
        canWrite={canWrite}
        onRestored={() => router.refresh()}
      />
      {file.convert && (
        <ConvertDialog
          open={convertOpen}
          onOpenChange={setConvertOpen}
          docId={doc.id}
          target={file.convert}
          sheetFile={file.convert === "database" && file.family === "sheet"}
          onDone={(id) => router.push(`/docs/${id}`)}
        />
      )}
    </div>
  );
}

function VersionsDialog({ open, onOpenChange, docId, canWrite, onRestored }: { open: boolean; onOpenChange: (v: boolean) => void; docId: string; canWrite: boolean; onRestored: () => void }) {
  const [items, setItems] = useState<VersionItem[] | null>(null);
  const [preview, setPreview] = useState<VersionItem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    fetch(`/api/docs/${docId}/file/versions`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d: { versions: VersionItem[] }) => !cancelled && setItems(d.versions))
      .catch(() => !cancelled && setItems([]));
    return () => {
      cancelled = true;
    };
  }, [open, docId]);

  const restore = async (v: VersionItem) => {
    if (!v.id) return;
    setBusy(v.id);
    try {
      const res = await fetch(`/api/docs/${docId}/file/versions`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ versionId: v.id }) });
      const data = (await res.json().catch(() => null)) as { version?: number; error?: string } | null;
      if (!res.ok) {
        toast.error(data?.error ?? "恢复失败");
        return;
      }
      toast.success(`已将 v${v.version} 恢复为当前版本（v${data?.version}）`);
      onOpenChange(false);
      setItems(null);
      onRestored();
    } finally {
      setBusy(null);
    }
  };

  return (
    <>
      <Dialog open={open} onOpenChange={(v) => (onOpenChange(v), !v && setItems(null))}>
        {open && (
          <DialogContent title="版本记录" description="每次「上传新版本」都会保留之前的文件，可以随时预览、下载或恢复" size="lg">
            {!items ? (
              <div className="flex items-center gap-2 py-6 text-sm text-ink-3">
                <Loader2 className="size-4 animate-spin" />
                加载中…
              </div>
            ) : (
              <ul className="divide-y divide-line rounded-lg border border-line" data-file-versions>
                {items.map((v) => (
                  <li key={v.id ?? "current"} className="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2.5" data-file-version={v.version}>
                    <span className={cn("inline-flex h-5 shrink-0 items-center rounded px-1.5 text-[11px] font-semibold", v.current ? "bg-accent text-white" : "bg-hover text-ink-2")}>v{v.version}</span>
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-[13px] text-ink" title={v.fileName}>
                        {v.fileName}
                        {v.current && <span className="ml-1.5 text-xs text-accent">当前版本</span>}
                      </div>
                      <div className="text-xs text-ink-3">
                        {formatBytes(v.size)} · {v.uploadedBy?.name ?? "未知用户"} · {formatDateTime(v.uploadedAt)}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <Button size="xs" variant="ghost" onClick={() => setPreview(v)}>
                        预览
                      </Button>
                      <a className="inline-flex h-6 items-center rounded px-1.5 text-xs text-ink-2 hover:bg-hover hover:text-ink" href={fileUrl(docId, { version: v.id, download: true })} download={v.fileName}>
                        下载
                      </a>
                      {canWrite && !v.current && (
                        <Button size="xs" variant="ghost" loading={busy === v.id} onClick={() => void restore(v)}>
                          {busy !== v.id && <RotateCcw className="size-3" />}
                          恢复
                        </Button>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </DialogContent>
        )}
      </Dialog>
      {preview && (
        <FilePreviewDialog
          open
          onOpenChange={(v) => !v && setPreview(null)}
          file={{
            url: fileUrl(docId, { version: preview.id, v: preview.version }),
            fileName: preview.fileName,
            mimeType: preview.mediaType,
            size: preview.size,
            downloadHref: fileUrl(docId, { version: preview.id, download: true }),
          }}
        />
      )}
    </>
  );
}

function ConvertDialog({
  open,
  onOpenChange,
  docId,
  target,
  sheetFile,
  onDone,
}: {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  docId: string;
  target: "page" | "database";
  sheetFile: boolean;
  onDone: (id: string) => void;
}) {
  const [sheets, setSheets] = useState<{ name: string; rows: number }[] | null>(null);
  const [sheet, setSheet] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open || !sheetFile) return;
    let cancelled = false;
    fetch(`/api/docs/${docId}/file/convert`, { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject()))
      .then((d: { sheets: { name: string; rows: number }[] }) => {
        if (cancelled) return;
        setSheets(d.sheets);
        setSheet(d.sheets.find((s) => s.rows > 0)?.name ?? "");
      })
      .catch(() => !cancelled && setSheets([]));
    return () => {
      cancelled = true;
    };
  }, [open, sheetFile, docId]);

  const submit = async () => {
    setBusy(true);
    try {
      const res = await fetch(`/api/docs/${docId}/file/convert`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sheet: sheet || undefined }) });
      const data = (await res.json().catch(() => null)) as { id?: string; title?: string; warnings?: string[]; error?: string } | null;
      if (!res.ok || !data?.id) {
        toast.error(data?.error ?? "转换失败");
        return;
      }
      toast.success(`已创建「${data.title}」`, { description: data.warnings?.[0] });
      onOpenChange(false);
      onDone(data.id);
    } finally {
      setBusy(false);
    }
  };

  const what = target === "database" ? "多维表格" : "在线文档";
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {open && (
        <DialogContent
          title={`另存为${what}`}
          description={`基于当前版本创建一份可编辑的${what}，放在原文件下方；原文件保持不变。`}
          footer={
            <>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={busy}>
                取消
              </Button>
              <Button variant="primary" onClick={() => void submit()} loading={busy} disabled={sheetFile && !sheets} data-file-convert-submit>
                另存为{what}
              </Button>
            </>
          }
        >
          {sheetFile ? (
            !sheets ? (
              <div className="flex items-center gap-2 py-3 text-sm text-ink-3">
                <Loader2 className="size-4 animate-spin" />
                读取工作表…
              </div>
            ) : (
              <label className="block space-y-1.5 text-[13px] text-ink-2">
                <span>选择要导入的工作表（首行作为字段名，最多导入 2000 行）</span>
                <select className="h-8 w-full rounded-md border border-line bg-canvas px-2 text-sm text-ink" value={sheet} onChange={(e) => setSheet(e.target.value)} data-file-convert-sheet>
                  {sheets.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name}（{s.rows} 行）
                    </option>
                  ))}
                </select>
              </label>
            )
          ) : (
            <p className="py-1 text-[13px] text-ink-2">{target === "database" ? "首行作为字段名，自动识别文本、数字、日期等列类型，最多导入 2000 行。" : "保留标题层级、段落、列表、表格与链接，转换后可多人实时协同编辑。"}</p>
          )}
        </DialogContent>
      )}
    </Dialog>
  );
}
