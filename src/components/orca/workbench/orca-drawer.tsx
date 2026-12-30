"use client";

import type { ReactNode } from "react";
import { Dialog as D } from "radix-ui";
import { focusDialog, MOBILE_DRAWER_GAP } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";

/** Orca 工作台右侧抽屉（Radix Dialog；.oa-drawer-right 155ms 进出）：点遮罩或按 Esc 关闭。 */
export function OrcaDrawer({
  open,
  onClose,
  title,
  children,
  width = "min(560px, 100vw)",
}: {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  children: ReactNode;
  width?: string;
}) {
  return (
    <D.Root open={open} onOpenChange={(v) => !v && onClose()}>
      <D.Portal>
        <D.Overlay className="oa-overlay fixed inset-0 z-40 bg-ink/20" />
        <D.Content aria-modal="true"
          onOpenAutoFocus={focusDialog}
          className={cn(
            "oa-drawer-right fixed bottom-0 right-0 top-app z-40 flex flex-col border-l border-line shadow-pop focus:outline-none",
            "max-md:w-full max-md:pb-[var(--sab)]",
            MOBILE_DRAWER_GAP,
          )}
          style={{ width }}
        >
          <div className="border-b border-line px-4 py-3">
            <D.Title className="truncate text-[14.5px] font-semibold tracking-[-0.01em] text-ink">{title ?? "详情"}</D.Title>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
