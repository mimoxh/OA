"use client";

import type { DragEventHandler, ReactNode } from "react";
import { RotateCcw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/utils";

/** 左侧导航的「更多」：按钮（trigger）与弹出面板。面板里的入口由导航栏渲染，拖放也由它处理 */
export function RailMore({
  open,
  onOpenChange,
  trigger,
  dragging,
  dropping,
  onDragOver,
  onDrop,
  onReset,
  isDefault,
  empty,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: ReactNode;
  /** 正在拖动某个入口：面板保持打开 */
  dragging: boolean;
  /** 松手就会收进来 */
  dropping: boolean;
  onDragOver: DragEventHandler;
  onDrop: DragEventHandler;
  onReset: () => void;
  isDefault: boolean;
  empty: boolean;
  children: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={(next) => (next || !dragging) && onOpenChange(next)}>
      <PopoverTrigger asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        side="right"
        align="start"
        collisionPadding={8}
        aria-label="更多入口"
        data-rail-more-panel
        className="flex max-h-(--radix-popover-content-available-height) w-60 flex-col p-1.5 max-md:hidden"
        onOpenAutoFocus={(e) => dragging && e.preventDefault()}
        onInteractOutside={(e) => {
          // 面板里的右键菜单渲染在别处，操作它不算离开面板
          if ((e.target as Element | null)?.closest?.("[data-radix-popper-content-wrapper]")) e.preventDefault();
        }}
        onDragOver={onDragOver}
        onDrop={onDrop}
      >
        <div className={cn("min-h-0 flex-1 overflow-y-auto rounded-[9px]", dropping && "bg-active")}>
          {children}
          {empty && <p className="px-2.5 py-4 text-center text-[12.5px] text-ink-3">把不常用的入口拖到这里</p>}
        </div>
        <div className="mt-1.5 flex items-center justify-between gap-2 border-t border-line pl-2.5 pt-1.5">
          <span className="text-[11.5px] leading-snug text-ink-3">拖动或右键调整</span>
          <Button size="sm" variant="ghost" onClick={onReset} disabled={isDefault} data-rail-reset>
            <RotateCcw className="size-3.5" />
            恢复默认
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}
