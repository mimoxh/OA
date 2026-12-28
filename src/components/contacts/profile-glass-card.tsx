import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * 盖在个性化背景上的资料卡片。整个仓库只有这个文件可以用毛玻璃（见 docs/OA_DESIGN_SYSTEM.md「毛玻璃唯一例外」）：
 * 背景是用户自己传的图，明暗不可控，半透明白底 + 模糊保证深图、浅图、花图上的文字都读得清。
 * 卡片里的次要文字整体加深一级，对比度在最暗的背景上也够。没有背景时就是干净的白底，不画卡片。
 */
export function ProfileGlassCard({ glass, children }: { glass: boolean; children: ReactNode }) {
  return (
    <div
      data-profile-card={glass ? "glass" : "plain"}
      className={cn(
        glass &&
          "rounded-[16px] border border-canvas/60 bg-canvas/80 p-5 shadow-pop backdrop-blur-xl [--color-ink-3:var(--ink-2)] [--color-ink-4:var(--ink-3)] @xl:p-7",
      )}
    >
      {children}
    </div>
  );
}
