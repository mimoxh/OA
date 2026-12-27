"use client";

import { Dialog as D } from "radix-ui";
import { X } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/lib/utils";

export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;

/** 不用 DialogTrigger 打开的对话框（例如从菜单项打开）：自己控制开关；这时 Radix 关闭后不送回焦点，要送回就给 onCloseAutoFocus */
export type DialogControl = { open: boolean; onOpenChange: (open: boolean) => void } & Pick<ComponentProps<typeof D.Content>, "onCloseAutoFocus">;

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
  onCloseAutoFocus,
}: {
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  size?: "sm" | "md" | "lg" | "xl";
  onEscapeKeyDown?: ComponentProps<typeof D.Content>["onEscapeKeyDown"];
  onCloseAutoFocus?: DialogControl["onCloseAutoFocus"];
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
      <D.Overlay className="oa-overlay fixed inset-0 z-50 bg-ink/28" />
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
        onCloseAutoFocus={onCloseAutoFocus}
        className={cn(
          "oa-pop-panel fixed left-1/2 top-[11vh] z-50 flex max-h-[min(78vh,calc(100dvh-2rem))] w-[calc(100vw-2rem)] -translate-x-1/2 flex-col rounded-[12px] border border-line bg-canvas shadow-pop focus:outline-none",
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

/** 右侧详情抽屉（配合 Dialog 使用）：桌面最宽 672px，手机占满屏幕并避开安全区；header 下方可放页签，footer 固定在底部 */
export function DrawerContent({ title, description, header, toolbar, footer, children }: { title: string; description: string; header: ReactNode; toolbar?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  return (
    <D.Portal>
      <D.Overlay className="oa-overlay fixed inset-0 z-50 bg-ink/28" />
      <D.Content className="oa-drawer-right fixed bottom-0 right-0 top-app z-50 flex w-full max-w-2xl flex-col border-l border-line bg-canvas shadow-pop focus:outline-none max-md:top-0 max-md:border-l-0 max-md:pb-[var(--sab)] max-md:pt-[var(--sat)]">
        <D.Title className="sr-only">{title}</D.Title>
        <D.Description className="sr-only">{description}</D.Description>
        <div className="flex shrink-0 items-start gap-3 px-5 pb-3 pt-4 max-md:px-4">
          <div className="min-w-0 flex-1">{header}</div>
          <D.Close className="oa-btn-ghost flex size-8 shrink-0 items-center justify-center rounded-[7px] text-ink-3" aria-label="关闭">
            <X className="size-4" />
          </D.Close>
        </div>
        {toolbar && <div className="shrink-0 overflow-x-auto border-b border-line px-5 pb-3 [scrollbar-width:none] max-md:px-4">{toolbar}</div>}
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-4 max-md:px-4">{children}</div>
        {footer && <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-line bg-panel-soft px-5 py-3 max-md:px-3">{footer}</div>}
      </D.Content>
    </D.Portal>
  );
}
