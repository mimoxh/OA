"use client";

import { Dialog as D } from "radix-ui";
import { X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;
export const DialogClose = D.Close;

const NESTED_OVERLAY_SELECTOR =
  "[data-task-attachment-picker], [data-task-image-lightbox], [data-doc-peek], [data-file-preview]";

export function DialogContent({
  title,
  description,
  children,
  footer,
  className,
  size = "md",
  onEscapeKeyDown,
}: {
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  size?: "sm" | "md" | "lg" | "xl";
  onEscapeKeyDown?: ComponentProps<typeof D.Content>["onEscapeKeyDown"];
}) {
  const w = { sm: "max-w-sm", md: "max-w-lg", lg: "max-w-2xl", xl: "max-w-4xl" }[size];
  const guardNested = (e: { target: EventTarget | null; preventDefault: () => void }) => {
    const el = e.target instanceof HTMLElement ? e.target : null;
    if (el?.closest(NESTED_OVERLAY_SELECTOR) || document.querySelector(NESTED_OVERLAY_SELECTOR)) {
      e.preventDefault();
    }
  };
  return (
    <D.Portal>
      <D.Overlay className="oa-overlay fixed inset-0 z-50 bg-[#0f172a]/28" />
      <D.Content
        onEscapeKeyDown={(e) => {
          if (document.querySelector(NESTED_OVERLAY_SELECTOR)) {
            e.preventDefault();
            return;
          }
          onEscapeKeyDown?.(e);
        }}
        onPointerDownOutside={guardNested}
        onInteractOutside={guardNested}
        className={cn(
          "oa-pop-panel fixed left-1/2 top-[11vh] z-50 flex max-h-[min(78vh,calc(100dvh-2rem))] w-[calc(100vw-2rem)] -translate-x-1/2 flex-col rounded-[12px] border border-line bg-white shadow-pop focus:outline-none",
          w,
          className,
        )}
      >
        <div className={cn("flex min-h-0 items-start justify-between gap-4 px-5 pt-4 pb-2.5", children != null && "shrink-0 max-h-[39vh]")}>
          <div className="min-h-0 min-w-0 flex-1 self-stretch overflow-y-auto">
            <D.Title className="text-[16px] font-semibold tracking-[-0.015em] text-ink [overflow-wrap:anywhere]">{title}</D.Title>
            {description ? (
              <D.Description className="mt-1 text-[13.5px] text-ink-3 [overflow-wrap:anywhere]">{description}</D.Description>
            ) : (
              <D.Description className="sr-only">{typeof title === "string" ? title : "对话框"}</D.Description>
            )}
          </div>
          <D.Close
            className="oa-btn-ghost flex size-7 shrink-0 items-center justify-center rounded-[7px] text-ink-3"
            aria-label="关闭"
          >
            <X className="size-4" />
          </D.Close>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-2">{children}</div>
        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line bg-panel-soft/60 px-5 py-3 rounded-b-[12px] max-md:[&>button]:h-10 max-md:[&>button]:px-4">
            {footer}
          </div>
        )}
      </D.Content>
    </D.Portal>
  );
}
