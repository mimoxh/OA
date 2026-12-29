"use client";

import { Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAiStudio } from "./studio-provider";

/** 顶栏的 AI Studio 入口（桌面 34px 键帽微浮雕按钮 + ⌘J 快捷键，手机只显示图标）；没有 ai:use 权限时不显示 */
export function AiStudioToggle({ className }: { className?: string }) {
  const studio = useAiStudio();
  if (!studio?.enabled) return null;
  return (
    <button
      type="button"
      onClick={studio.toggle}
      aria-pressed={studio.open}
      aria-label="AI Studio"
      title="AI Studio（⌘/Ctrl + J）"
      className={cn(
        "inline-flex h-[34px] shrink-0 items-center gap-1.5 rounded-[8px] px-2.5 text-[14px] font-medium max-md:size-9 max-md:justify-center max-md:border-transparent max-md:bg-transparent max-md:px-0 max-md:shadow-none",
        studio.open
          ? "oa-btn-frosted"
          : "oa-btn-keycap text-ink-2 hover:text-ink",
        className,
      )}
      data-ai-studio-toggle
    >
      <Sparkles className={cn("size-3.5 max-md:size-5", "text-ink")} />
      <span className="max-md:hidden @max-2xl/topbar:hidden group-data-compact/topbar:hidden">AI Studio</span>
      <kbd
        className={cn(
          "rounded-[5px] px-1.5 py-px font-mono text-[11px] leading-4 tabular-nums max-md:hidden @max-2xl/topbar:hidden group-data-compact/topbar:hidden",
          studio.open ? "bg-hover text-ink-2" : "border border-line bg-sunken text-ink-3",
        )}
      >
        ⌘J
      </kbd>
    </button>
  );
}
