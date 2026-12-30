"use client";

import { Dialog as D } from "radix-ui";
import { useCallback, useRef, type ComponentProps, type ReactNode } from "react";
import { toast } from "sonner";
import { trackUnsavedInput, type UnsavedInput } from "@/components/ui/unsaved-input";
import { cn } from "@/lib/utils";

export const Dialog = D.Root;
export const DialogTrigger = D.Trigger;

/** 不用 DialogTrigger 打开的对话框（例如从菜单项打开）：自己控制开关；这时 Radix 关闭后不送回焦点，要送回就给 onCloseAutoFocus */
export type DialogControl = { open: boolean; onOpenChange: (open: boolean) => void } & Pick<ComponentProps<typeof D.Content>, "onCloseAutoFocus">;

const NESTED_OVERLAY_SELECTOR =
  "[data-task-attachment-picker], [data-task-image-lightbox], [data-doc-peek], [data-file-preview]";

/** 连续两次点遮罩 / 按 Esc 算「确认放弃」的间隔 */
const DISCARD_WINDOW_MS = 4000;

type CloseAttempt = { target: EventTarget | null; defaultPrevented: boolean; preventDefault: () => void };

/** 拦下一次误关，并告诉用户怎么放弃 */
export function blockUnsavedClose(event: Pick<CloseAttempt, "preventDefault">, hint = "有未保存的内容，点「取消」可放弃") {
  event.preventDefault();
  toast.info(hint, { id: "dialog-unsaved" });
}

/** 弹窗打开时把焦点放在弹窗本身，不落到第一个输入框或按钮上（手机上会弹出键盘）；写了 autoFocus 的控件不受影响 */
export function focusDialog(event: Event) {
  event.preventDefault();
  (event.currentTarget as HTMLElement | null)?.focus({ preventScroll: true });
}

/**
 * 居中弹窗。没有右上角 ×：点遮罩或按 Esc 关闭。
 * - 管理、查看、配置类：不给 footer，也不放单独的「关闭」按钮；
 * - 表单、确认类：footer 里放「取消」和主按钮。有没保存的改动时，点遮罩和 Esc 只提示、不关闭，由「取消」放弃。
 * unsaved="again"：没有「取消」、但里面有就地保存的设置时用，第一次提示，紧接着再点一次才关闭。
 */
export function DialogContent({
  title,
  description,
  children,
  footer,
  className,
  size = "md",
  unsaved = footer ? "cancel" : "discard",
  onEscapeKeyDown,
  onCloseAutoFocus,
}: {
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  footer?: ReactNode;
  className?: string;
  size?: "sm" | "md" | "lg" | "xl";
  unsaved?: "cancel" | "again" | "discard";
  onEscapeKeyDown?: ComponentProps<typeof D.Content>["onEscapeKeyDown"];
  onCloseAutoFocus?: DialogControl["onCloseAutoFocus"];
}) {
  const w = { sm: "max-w-sm", md: "max-w-lg", lg: "max-w-2xl", xl: "max-w-4xl" }[size];
  const input = useRef<UnsavedInput | null>(null);
  const warnedAt = useRef(0);
  const trackInput = useCallback((node: HTMLDivElement | null) => {
    input.current?.dispose();
    input.current = node && trackUnsavedInput(node);
    warnedAt.current = 0;
  }, []);

  const guardNested = (e: CloseAttempt) => {
    const el = e.target instanceof HTMLElement ? e.target : null;
    if (el?.closest(`${NESTED_OVERLAY_SELECTOR}, [data-sonner-toaster]`) || document.querySelector(NESTED_OVERLAY_SELECTOR)) {
      e.preventDefault();
    }
  };
  const guardUnsaved = (e: CloseAttempt) => {
    if (e.defaultPrevented || unsaved === "discard" || !input.current?.isDirty()) return;
    if (unsaved === "cancel") return blockUnsavedClose(e);
    if (Date.now() - warnedAt.current < DISCARD_WINDOW_MS) return;
    warnedAt.current = Date.now();
    blockUnsavedClose(e, "有未保存的内容，再点一次空白处或再按一次 Esc 放弃");
  };

  return (
    <D.Portal>
      <D.Overlay className="oa-overlay fixed inset-0 z-50 bg-ink/28" />
      <D.Content
        ref={trackInput}
        aria-modal="true"
        onOpenAutoFocus={focusDialog}
        onEscapeKeyDown={(e) => {
          if (document.querySelector(NESTED_OVERLAY_SELECTOR)) {
            e.preventDefault();
            return;
          }
          onEscapeKeyDown?.(e);
          guardUnsaved(e);
        }}
        onPointerDownOutside={(e) => {
          guardNested(e);
          guardUnsaved(e);
        }}
        onInteractOutside={guardNested}
        onCloseAutoFocus={onCloseAutoFocus}
        className={cn(
          "oa-pop-panel fixed left-1/2 top-[11vh] z-50 flex max-h-[min(78vh,calc(100dvh-2rem))] w-[calc(100vw-2rem)] -translate-x-1/2 flex-col overflow-hidden rounded-[12px] border border-line shadow-pop focus:outline-none",
          w,
          className,
        )}
      >
        <div className={cn("flex min-h-0 px-5 pt-4 pb-2.5", children != null && "shrink-0 max-h-[39vh]")}>
          <div className="min-h-0 min-w-0 flex-1 self-stretch overflow-y-auto">
            <D.Title className="text-[16px] font-semibold tracking-[-0.015em] text-ink [overflow-wrap:anywhere]">{title}</D.Title>
            {description ? (
              <D.Description className="mt-1 text-[13.5px] text-ink-3 [overflow-wrap:anywhere]">{description}</D.Description>
            ) : (
              <D.Description className="sr-only">{typeof title === "string" ? title : "对话框"}</D.Description>
            )}
          </div>
        </div>
        <div className={cn("min-h-0 flex-1 overflow-y-auto px-5 pt-2", footer ? "pb-2" : "pb-4")}>{children}</div>
        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line oa-context px-5 py-3 max-md:[&>button]:h-10 max-md:[&>button]:px-4">
            {footer}
          </div>
        )}
      </D.Content>
    </D.Portal>
  );
}

/** 手机上的抽屉不占满屏幕：顶部露出一条遮罩，点它就关闭 */
export const MOBILE_DRAWER_GAP = "max-md:top-[calc(var(--sat)+3.5rem)] max-md:rounded-t-[var(--radius)] max-md:border-l-0 max-md:border-t";

/** 右侧详情抽屉（配合 Dialog 使用）：点遮罩或按 Esc 关闭。桌面最宽 672px，手机从顶部遮罩下方铺到底；header 下方可放页签，footer 固定在底部 */
export function DrawerContent({ title, description, header, toolbar, footer, children }: { title: string; description: string; header: ReactNode; toolbar?: ReactNode; footer?: ReactNode; children: ReactNode }) {
  return (
    <D.Portal>
      <D.Overlay className="oa-overlay fixed inset-0 z-50 bg-ink/28" />
      <D.Content
        aria-modal="true"
        onOpenAutoFocus={focusDialog}
        className={cn("oa-drawer-right fixed bottom-0 right-0 top-app z-50 flex w-full max-w-2xl flex-col border-l border-line shadow-pop focus:outline-none max-md:pb-[var(--sab)]", MOBILE_DRAWER_GAP)}
      >
        <D.Title className="sr-only">{title}</D.Title>
        <D.Description className="sr-only">{description}</D.Description>
        <div className="shrink-0 px-5 pb-3 pt-4 max-md:px-4">{header}</div>
        {toolbar && <div className="shrink-0 overflow-x-auto border-b border-line px-5 pb-3 [scrollbar-width:none] max-md:px-4">{toolbar}</div>}
        <div className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-5 py-4 max-md:px-4">{children}</div>
        {footer && <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-line oa-context px-5 py-3 max-md:px-3">{footer}</div>}
      </D.Content>
    </D.Portal>
  );
}
