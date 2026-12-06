"use client";

import { Dialog as D } from "radix-ui";
import { lazy, Suspense, useEffect, useMemo, useState, useSyncExternalStore, type ComponentType, type ReactNode } from "react";
import { Download, ExternalLink, FileText, Lock, PenTool, Rows3, Table2, Trash2, X } from "lucide-react";
import { FileKindIcon } from "@/components/file-preview/file-kind-icon";
import { PreviewError, PreviewLoading } from "@/components/file-preview/preview-states";
import type { PreviewBodyProps } from "@/components/file-preview/types";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { buttonClass } from "@/components/ui/button";
import type { DocPeekFileMeta, DocPeekResult, DocPeekSummary, DocPeekSummaryResult } from "@/lib/docs/peek";
import { decidePreview, formatBytes, isDarkPreview, resolvePreview, type PreviewKind } from "@/lib/file-preview/kinds";
import { cn } from "@/lib/utils";

// 正文渲染器（Tiptap）与各格式的预览组件都按需加载：只有打开抽屉时才下载，不拖慢表格首屏
const StaticDoc = lazy(() => import("@/components/docs/editor/static-doc").then((m) => ({ default: m.StaticDoc })));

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

// ───────────── 文档摘要：按 docId 去重的内存缓存 ─────────────

export type DocSummaryState = DocPeekSummaryResult | { status: "loading" } | { status: "error" };

const LOADING: DocSummaryState = { status: "loading" };
const FAILED: DocSummaryState = { status: "error" };
/** 摘要的保鲜时间：过期后下次用到时在后台重新取（改名、移入回收站、权限变化随之更新） */
const SUMMARY_TTL = 30_000;

type SummaryEntry = { value: DocSummaryState; at: number; pending: boolean };
const summaries = new Map<string, SummaryEntry>();
const listeners = new Set<() => void>();

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
};

function setSummary(docId: string, value: DocSummaryState) {
  summaries.set(docId, { value, at: Date.now(), pending: false });
  for (const fn of listeners) fn();
}

function toSummary(data: DocPeekResult | null, httpStatus: number): DocSummaryState {
  if (httpStatus === 403 || data?.status === "forbidden") return { status: "forbidden" };
  if (httpStatus === 404 || data?.status === "not_found") return { status: "not_found" };
  if (data?.status !== "ok") return FAILED;
  const { status, id, title, icon, kind, spaceName, updatedAt, fileMeta } = data;
  return { status, id, title, icon, kind, spaceName, updatedAt, ...(fileMeta ? { fileMeta } : {}) };
}

/** 同一个 docId 同时只发一个请求；表格多行引用同一篇文档时共用结果 */
function ensureSummary(docId: string, force = false) {
  const cur = summaries.get(docId);
  if (cur?.pending) return;
  if (cur && !force && Date.now() - cur.at < SUMMARY_TTL) return;
  summaries.set(docId, { value: cur?.value ?? LOADING, at: cur?.at ?? 0, pending: true });
  fetch(`/api/docs/${encodeURIComponent(docId)}/peek?summary=1`, { cache: "no-store" })
    .then(async (res) => setSummary(docId, toSummary((await res.json().catch(() => null)) as DocPeekResult | null, res.status)))
    .catch(() => setSummary(docId, cur && cur.value.status !== "loading" ? cur.value : FAILED));
}

/** 重新取某篇文档的摘要（不传 docId 时全部重取） */
export function refreshDocSummary(docId?: string) {
  for (const id of docId ? [docId] : [...summaries.keys()]) ensureSummary(id, true);
}

/** 按当前查看者权限取文档的实时摘要（标题、类型、文件格式）；无权限 / 已删除时不含任何文档信息 */
export function useDocSummary(docId: string | null | undefined): DocSummaryState {
  const state = useSyncExternalStore(
    subscribe,
    () => (docId ? (summaries.get(docId)?.value ?? LOADING) : LOADING),
    () => LOADING,
  );
  useEffect(() => {
    if (docId) ensureSummary(docId);
  }, [docId]);
  return state;
}

// ───────────── 类型 / 格式图标 ─────────────

const FILE_TONE: Partial<Record<PreviewKind, string>> = {
  pdf: "text-[#e5484d]",
  docx: "text-[#3b82f6]",
  sheet: "text-[#16a34a]",
  pptx: "text-[#f97316]",
  markdown: "text-[#6366f1]",
  image: "text-[#0ea5e9]",
  svg: "text-[#0ea5e9]",
  video: "text-[#8b5cf6]",
  audio: "text-[#8b5cf6]",
  zip: "text-[#a16207]",
};

/** 文件格式名（PDF / Word / Excel / PPT / Markdown / 图片…），用于提示文字 */
export function docKindLabel(doc: Pick<DocPeekSummary, "kind" | "fileMeta">): string {
  if (doc.kind === "file") return doc.fileMeta ? resolvePreview({ fileName: doc.fileMeta.fileName, mimeType: doc.fileMeta.mimeType }).label : "文件";
  return doc.kind === "database" ? "多维表格" : doc.kind === "whiteboard" ? "白板" : doc.kind === "row" ? "表格记录" : "在线文档";
}

/** 文档的专属图标：上传文件按格式区分，在线文档 / 多维表格 / 白板各有图标；在线文档设置了 emoji 图标时用 emoji */
export function DocKindIcon({ doc, className }: { doc: Pick<DocPeekSummary, "kind" | "icon" | "fileMeta">; className?: string }) {
  const size = cn("size-4 shrink-0", className);
  if (doc.kind === "file") {
    if (!doc.fileMeta) return <FileText className={cn(size, "text-ink-3")} data-doc-icon="file" />;
    const info = resolvePreview({ fileName: doc.fileMeta.fileName, mimeType: doc.fileMeta.mimeType });
    const word = info.kind === "unsupported" && doc.fileMeta.fileExt === "doc";
    return (
      <FileKindIcon
        fileName={doc.fileMeta.fileName}
        mimeType={doc.fileMeta.mimeType}
        className={cn(size, word ? FILE_TONE.docx : (FILE_TONE[info.kind] ?? "text-ink-3"))}
        data-doc-icon={doc.fileMeta.fileExt || info.kind}
      />
    );
  }
  if (doc.kind === "database") return <Table2 className={cn(size, "text-[#7c3aed]")} data-doc-icon="database" />;
  if (doc.kind === "whiteboard") return <PenTool className={cn(size, "text-[#db2777]")} data-doc-icon="whiteboard" />;
  if (doc.icon)
    return (
      <span className={cn("inline-flex shrink-0 items-center justify-center text-[0.95em] leading-none", className)} data-doc-icon="emoji">
        {doc.icon}
      </span>
    );
  if (doc.kind === "row") return <Rows3 className={cn(size, "text-[#7c3aed]")} data-doc-icon="row" />;
  return <FileText className={cn(size, "text-accent")} data-doc-icon="page" />;
}

// ───────────── 快速预览抽屉 ─────────────

type PeekState = DocPeekResult | { status: "loading" } | { status: "error" };

function formatTime(iso: string) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

/**
 * 文档快速预览抽屉：从右侧滑出，不离开当前页面查看在线文档正文、上传文件（PDF / Word / Excel / PPT / Markdown / 图片等）
 * 或多维表格 / 白板的摘要。数据按当前查看者权限从 /api/docs/[id]/peek 取。
 */
export function DocPeekPanel({ docId, open, onOpenChange }: { docId: string | null; open: boolean; onOpenChange: (open: boolean) => void }) {
  return (
    <D.Root open={open && !!docId} onOpenChange={onOpenChange}>
      {open && docId && <PeekContent key={docId} docId={docId} />}
    </D.Root>
  );
}

function PeekContent({ docId }: { docId: string }) {
  const mobile = useIsMobileLayout();
  const [state, setState] = useState<PeekState>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    fetch(`/api/docs/${encodeURIComponent(docId)}/peek`, { cache: "no-store", signal: ctrl.signal })
      .then(async (res) => {
        const data = (await res.json().catch(() => null)) as DocPeekResult | null;
        const summary = toSummary(data, res.status);
        if (summary.status !== "error") setSummary(docId, summary);
        setState(summary.status === "ok" && data?.status === "ok" ? data : summary.status === "ok" ? { status: "error" } : (summary as PeekState));
      })
      .catch((e: unknown) => {
        if (!(e instanceof DOMException && e.name === "AbortError")) setState({ status: "error" });
      });
    return () => ctrl.abort();
  }, [docId, attempt]);

  const href = `/docs/${docId}`;
  const doc = state.status === "ok" ? state : null;
  const fileMeta = doc?.fileMeta;
  const title = doc ? doc.title : state.status === "forbidden" ? "无权限访问的文档" : state.status === "not_found" ? "文档已删除" : "文档预览";
  const iconBtn = "inline-flex size-8 shrink-0 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink";

  return (
    <D.Portal>
      <D.Overlay className="fixed inset-0 z-[55] bg-black/20 animate-fade-in" />
      <D.Content
        aria-describedby={undefined}
        data-doc-peek={docId}
        data-doc-peek-status={state.status}
        onOpenAutoFocus={(e) => e.preventDefault()}
        className="fixed inset-y-0 right-0 z-[55] flex w-[min(640px,100vw)] max-w-full flex-col overflow-hidden border-l border-line bg-white shadow-pop transition-transform duration-200 ease-out starting:translate-x-full focus:outline-none max-md:w-screen max-md:border-l-0"
      >
        <header className="flex h-12 shrink-0 items-center gap-2 border-b border-line pl-4 pr-2 max-md:mt-[var(--sat)]">
          {doc ? (
            <DocKindIcon doc={doc} className="size-[18px]" />
          ) : state.status === "forbidden" ? (
            <Lock className="size-4 shrink-0 text-ink-3" />
          ) : state.status === "not_found" ? (
            <Trash2 className="size-4 shrink-0 text-ink-3" />
          ) : (
            <FileText className="size-4 shrink-0 text-ink-3" />
          )}
          <div className="min-w-0 flex-1">
            <D.Title className="truncate text-[14px] font-medium text-ink">{title}</D.Title>
            {doc && (
              <div className="truncate text-[11px] text-ink-3">
                {[docKindLabel(doc), doc.spaceName, fileMeta?.size ? formatBytes(fileMeta.size) : "", `更新于 ${formatTime(doc.updatedAt)}`].filter(Boolean).join(" · ")}
              </div>
            )}
          </div>
          {doc && (
            <a href={href} target="_blank" rel="noopener noreferrer" className={iconBtn} aria-label="在新标签页打开完整页" title="在新标签页打开完整页" data-doc-peek-open>
              <ExternalLink className="size-4" />
            </a>
          )}
          {doc?.kind === "file" && fileMeta && (
            <a href={fileMeta.downloadUrl} download={fileMeta.fileName} className={iconBtn} aria-label="下载原文件" title="下载原文件" data-doc-peek-download>
              <Download className="size-4" />
            </a>
          )}
          <D.Close className={iconBtn} aria-label="关闭">
            <X className="size-5" />
          </D.Close>
        </header>

        <div className="relative flex min-h-0 flex-1 flex-col max-md:mb-[var(--sab)]" data-doc-peek-body>
          {state.status === "loading" && <PreviewLoading dark={false} label="正在加载文档…" />}
          {state.status === "forbidden" && <PeekMessage icon={<Lock className="size-6" />} title="无权限访问的文档" detail="这篇文档在你无权访问的空间里，可以联系空间所有者申请加入。" />}
          {state.status === "not_found" && <PeekMessage icon={<Trash2 className="size-6" />} title="文档已删除" detail="这篇文档已被移入回收站或不存在。" />}
          {state.status === "error" && (
            <PeekMessage icon={<FileText className="size-6" />} title="加载失败" detail="网络异常或服务暂时不可用。">
              <button
                type="button"
                className={buttonClass("default", "sm")}
                onClick={() => {
                  setState({ status: "loading" });
                  setAttempt((n) => n + 1);
                }}
              >
                重试
              </button>
            </PeekMessage>
          )}
          {doc && (doc.kind === "page" || doc.kind === "row") && (
            <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden" data-doc-peek-content>
              <div className="mx-auto max-w-[820px] px-6 py-5 max-md:px-4">
                <h1 className="mb-3 break-words text-[22px] font-semibold leading-snug text-ink">
                  {doc.icon ? `${doc.icon} ` : ""}
                  {doc.title}
                </h1>
                <Suspense fallback={<div className="py-10 text-center text-sm text-ink-3">正在加载正文…</div>}>
                  <StaticDoc content={doc.content ?? { type: "doc", content: [] }} />
                </Suspense>
              </div>
            </div>
          )}
          {doc && doc.kind === "file" && (fileMeta ? <FilePeek file={fileMeta} mobile={mobile} /> : <PeekMessage icon={<FileText className="size-6" />} title="原文件信息缺失" detail="可以打开完整页查看。" />)}
          {doc && (doc.kind === "database" || doc.kind === "whiteboard") && (
            <div className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto p-6">
              <div className="w-full max-w-sm rounded-xl border border-line bg-sidebar p-6 text-center" data-doc-peek-card={doc.kind}>
                <div className="mx-auto flex size-12 items-center justify-center rounded-xl bg-white shadow-card">
                  <DocKindIcon doc={doc} className="size-6" />
                </div>
                <div className="mt-3 break-words text-[15px] font-medium text-ink">{doc.title}</div>
                <dl className="mt-3 space-y-1 text-[13px] text-ink-2">
                  <div className="flex justify-center gap-2">
                    <dt className="text-ink-3">所在空间</dt>
                    <dd className="min-w-0 truncate">{doc.spaceName}</dd>
                  </div>
                  <div className="flex justify-center gap-2">
                    <dt className="text-ink-3">最近更新</dt>
                    <dd>{formatTime(doc.updatedAt)}</dd>
                  </div>
                </dl>
                <a href={href} className={buttonClass("primary", "md", "mt-5 w-full")} data-doc-peek-primary>
                  {doc.kind === "database" ? "打开完整多维表格" : "打开完整白板"}
                </a>
              </div>
            </div>
          )}
        </div>
      </D.Content>
    </D.Portal>
  );
}

function PeekMessage({ icon, title, detail, children }: { icon: ReactNode; title: string; detail: string; children?: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
      <div className="text-ink-3">{icon}</div>
      <div className="text-[15px] font-medium text-ink">{title}</div>
      <div className="max-w-xs text-[13px] text-ink-3">{detail}</div>
      {children && <div className="mt-2">{children}</div>}
    </div>
  );
}

function FilePeek({ file, mobile }: { file: DocPeekFileMeta; mobile: boolean }) {
  const decision = useMemo(() => decidePreview({ fileName: file.fileName, mimeType: file.mimeType, size: file.size }), [file.fileName, file.mimeType, file.size]);
  const kind = decision.info.kind;
  const dark = isDarkPreview(kind);
  const Body = decision.mode === "preview" ? BODIES[kind] : undefined;
  return (
    <div className={cn("relative min-h-0 flex-1 overflow-hidden", dark ? "bg-[#2b2b2e]" : "bg-[#f3f3f1]")} data-file-preview={kind}>
      {Body ? (
        <Suspense fallback={<PreviewLoading dark={dark} label="正在加载预览组件…" />}>
          <Body key={file.previewUrl} src={file.previewUrl} fileName={file.fileName} size={file.size || undefined} info={decision.info} downloadHref={file.downloadUrl} fullscreen={mobile} dark={dark} />
        </Suspense>
      ) : (
        <PreviewError
          failure={decision.mode === "fallback" ? decision.reason : { title: "暂不支持在线预览该类型文件", detail: "可以下载原文件后用其他应用打开。" }}
          downloadHref={file.downloadUrl}
          fileName={file.fileName}
          dark={dark}
        />
      )}
    </div>
  );
}
