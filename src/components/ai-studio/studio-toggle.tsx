"use client";

import { Sparkles } from "lucide-react";
import { cn } from "@/lib/utils";
import { useAiStudio } from "./studio-provider";

/** 顶栏的 AI Studio 入口（桌面显示文字，手机只显示图标）；没有 ai:use 权限时不显示 */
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
        "inline-flex h-8 shrink-0 items-center gap-1 rounded-md border px-2 text-[13px] font-medium transition-colors max-md:size-9 max-md:justify-center max-md:border-transparent max-md:px-0",
        studio.open ? "border-accent/40 bg-accent-soft text-accent-hover" : "border-line bg-white text-ink-2 hover:bg-hover hover:text-ink",
        className,
      )}
      data-ai-studio-toggle
    >
      <Sparkles className="size-3.5 text-accent max-md:size-5" />
      <span className="max-md:hidden">AI Studio</span>
    </button>
  );
}
