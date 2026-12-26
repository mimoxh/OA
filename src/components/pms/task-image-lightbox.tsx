"use client";

/**
 * 任务图片灯箱预览：支持多图左右切换、桌面滚轮/按钮缩放与拖拽、移动端双指缩放（复用 ImageViewer），
 * 顶部带文件名、序号与下载原图；标记 data-task-image-lightbox，确保在 TaskDrawer 内打开不误关底层抽屉。
 */
import { useEffect, useState } from "react";
import { Dialog as D } from "radix-ui";
import { ChevronLeft, ChevronRight, Download, RotateCcw, X, ZoomIn, ZoomOut } from "lucide-react";
import { ImageViewer } from "@/components/mobile/image-viewer";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { cn } from "@/lib/utils";

export interface LightboxImage {
  src: string;
  alt: string;
  downloadHref?: string;
}

const MIN_SCALE = 0.5;
const MAX_SCALE = 4;

export function TaskImageLightbox({
  open,
  onOpenChange,
  images,
  initialIndex = 0,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  images: readonly LightboxImage[];
  initialIndex?: number;
}) {
  if (!open || !images.length) return null;
  const safeIdx = Math.max(0, Math.min(initialIndex, images.length - 1));
  return <LightboxInner key={`${safeIdx}-${images.length}`} open onOpenChange={onOpenChange} images={images} initialIndex={safeIdx} />;
}

function LightboxInner({
  open,
  onOpenChange,
  images,
  initialIndex,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  images: readonly LightboxImage[];
  initialIndex: number;
}) {
  const mobile = useIsMobileLayout();
  const [index, setIndex] = useState(initialIndex);
  const [scale, setScale] = useState(1);

  const current = images[index] ?? images[0];
  const hasMultiple = images.length > 1;

  const goPrev = () => {
    setIndex((i) => (i - 1 + images.length) % images.length);
    setScale(1);
  };
  const goNext = () => {
    setIndex((i) => (i + 1) % images.length);
    setScale(1);
  };

  useEffect(() => {
    if (!open || !hasMultiple || mobile) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowLeft") {
        e.preventDefault();
        setIndex((i) => (i - 1 + images.length) % images.length);
        setScale(1);
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        setIndex((i) => (i + 1) % images.length);
        setScale(1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, hasMultiple, mobile, images.length]);

  if (!open || !current) return null;

  const downloadHref = current.downloadHref ?? (current.src.startsWith("blob:") ? current.src : `${current.src}${current.src.includes("?") ? "&" : "?"}download=1`);

  if (mobile) {
    return (
      <div data-task-image-lightbox>
        <ImageViewer
          open={open}
          onOpenChange={onOpenChange}
          src={current.src}
          alt={hasMultiple ? `${current.alt} (${index + 1}/${images.length})` : current.alt}
          downloadHref={downloadHref}
          downloadName={current.alt || "image"}
          downloadLabel="下载原图"
        />
      </div>
    );
  }

  return (
    <D.Root open={open} onOpenChange={onOpenChange}>
      <D.Portal>
        <D.Overlay className="oa-overlay fixed inset-0 z-[65] bg-black/75" />
        <D.Content
          aria-describedby={undefined}
          data-task-image-lightbox
          onOpenAutoFocus={(e) => e.preventDefault()}
          className="oa-overlay fixed inset-0 z-[65] flex flex-col focus:outline-none"
        >
          <div className="flex h-12 shrink-0 items-center justify-between gap-3 bg-dock/90 px-4 text-white">
            <div className="flex min-w-0 items-center gap-2">
              <D.Title className="truncate text-sm font-medium text-white/90">{current.alt || "图片预览"}</D.Title>
              {hasMultiple && (
                <span className="shrink-0 rounded bg-dock-fg/10 px-1.5 py-0.5 text-xs tabular-nums text-white/70">
                  {index + 1} / {images.length}
                </span>
              )}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                aria-label="缩小"
                title="缩小"
                onClick={() => setScale((s) => Math.max(MIN_SCALE, +(s - 0.25).toFixed(2)))}
                className="rounded-md p-1.5 text-white/80 hover:bg-dock-fg/10 hover:text-white"
              >
                <ZoomOut className="size-4" />
              </button>
              <span className="w-11 text-center text-xs tabular-nums text-white/75">{Math.round(scale * 100)}%</span>
              <button
                type="button"
                aria-label="放大"
                title="放大"
                onClick={() => setScale((s) => Math.min(MAX_SCALE, +(s + 0.25).toFixed(2)))}
                className="rounded-md p-1.5 text-white/80 hover:bg-dock-fg/10 hover:text-white"
              >
                <ZoomIn className="size-4" />
              </button>
              {scale !== 1 && (
                <button
                  type="button"
                  aria-label="重置缩放"
                  title="重置缩放"
                  onClick={() => setScale(1)}
                  className="rounded-md p-1.5 text-white/80 hover:bg-dock-fg/10 hover:text-white"
                >
                  <RotateCcw className="size-3.5" />
                </button>
              )}
              <a
                href={downloadHref}
                download={current.alt || "image"}
                className="ml-2 inline-flex h-7 items-center gap-1 rounded-full bg-dock-fg/15 px-3 text-xs text-white hover:bg-dock-fg/25"
              >
                <Download className="size-3.5" />
                下载
              </a>
              <D.Close className="ml-1 rounded-md p-1.5 text-white/80 hover:bg-dock-fg/10 hover:text-white" aria-label="关闭">
                <X className="size-5" />
              </D.Close>
            </div>
          </div>

          <div
            className="relative flex min-h-0 flex-1 items-center justify-center overflow-auto p-6"
            onClick={(e) => {
              if (e.target === e.currentTarget) onOpenChange(false);
            }}
            onWheel={(e) => {
              e.preventDefault();
              const delta = e.deltaY < 0 ? 0.15 : -0.15;
              setScale((s) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, +(s + delta).toFixed(2))));
            }}
          >
            {hasMultiple && (
              <button
                type="button"
                aria-label="上一张"
                onClick={goPrev}
                className="fixed left-4 top-1/2 z-10 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/75"
              >
                <ChevronLeft className="size-6" />
              </button>
            )}
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={current.src}
              alt={current.alt}
              className={cn("max-h-[82vh] max-w-[88vw] select-none rounded object-contain transition-transform duration-instant")}
              style={{ transform: `scale(${scale})` }}
              draggable={false}
            />
            {hasMultiple && (
              <button
                type="button"
                aria-label="下一张"
                onClick={goNext}
                className="fixed right-4 top-1/2 z-10 flex size-10 -translate-y-1/2 items-center justify-center rounded-full bg-black/50 text-white hover:bg-black/75"
              >
                <ChevronRight className="size-6" />
              </button>
            )}
          </div>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
