"use client";

import { usePathname } from "next/navigation";
import { Search, Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { openCommandPalette } from "@/components/shell/command-palette";
import { useAiStudio } from "./studio-provider";

/** 桌面顶栏全局搜索触发器（⌘K，键帽微浮雕质感，34px 高） */
export function TopBarSearchTrigger({ className }: { className?: string }) {
  const pathname = usePathname();
  // 项目应用的工具栏自带搜索框，顶栏不再放触发器（⌘K 仍可用）
  if (pathname === "/pms" || pathname.startsWith("/pms/")) return null;
  return (
    <button
      type="button"
      onClick={() => openCommandPalette()}
      aria-label="全局搜索"
      title="全局搜索（⌘/Ctrl + K）"
      className={cn(
        "oa-btn-keycap inline-flex h-[34px] shrink-0 items-center gap-2 rounded-[8px] px-2.5 text-[14px] font-medium text-ink-3 max-md:hidden",
        className,
      )}
      data-topbar-search
    >
      <Search className="size-3.5 text-ink-3" />
      <span className="text-ink-2">搜索</span>
      <kbd className="rounded-[5px] border border-line bg-sunken px-1.5 py-px font-mono text-[11px] leading-4 tabular-nums text-ink-3">
        ⌘K
      </kbd>
    </button>
  );
}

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
          ? "oa-btn-obsidian"
          : "oa-btn-keycap text-ink-2 hover:text-ink",
        className,
      )}
      data-ai-studio-toggle
    >
      <Sparkles className={cn("size-3.5 max-md:size-5", studio.open ? "text-white" : "text-ink")} />
      <span className="max-md:hidden">AI Studio</span>
      <kbd
        className={cn(
          "rounded-[5px] px-1.5 py-px font-mono text-[11px] leading-4 tabular-nums max-md:hidden",
          studio.open ? "bg-dock-fg/15 text-white/85" : "border border-line bg-sunken text-ink-3",
        )}
      >
        ⌘J
      </kbd>
    </button>
  );
}
