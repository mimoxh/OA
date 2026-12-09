"use client";

import type { ReactNode } from "react";
import { Dialog as D } from "radix-ui";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

/** Orca 工作台右侧抽屉（Radix Dialog；.oa-drawer-right 155ms 进出；无 backdrop blur）。 */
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
        <D.Content
          className={cn(
            "oa-drawer-right fixed bottom-0 right-0 top-app z-40 flex flex-col border-l border-line bg-canvas shadow-pop focus:outline-none",
            "max-md:top-0 max-md:w-full max-md:border-l-0 max-md:shadow-none",
          )}
          style={{ width }}
        >
          <div className="flex items-center justify-between gap-3 border-b border-line px-4 py-3">
            <D.Title className="min-w-0 flex-1 truncate text-[14.5px] font-semibold tracking-[-0.01em] text-ink">{title ?? "详情"}</D.Title>
            <D.Close asChild>
              <button type="button" className="oa-row-hover rounded-[6px] p-1 text-ink-3 hover:text-ink" aria-label="关闭">
                <X className="size-4" strokeWidth={1.75} />
              </button>
            </D.Close>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">{children}</div>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
