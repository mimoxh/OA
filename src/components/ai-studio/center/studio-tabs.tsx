import Link from "next/link";
import { STUDIO_TABS, type StudioTab } from "@/lib/ai/studio/center-shared";
import { cn } from "@/lib/utils";

/** 四个面板的切换（?tab=，切换时清空面板内筛选）；手机上用短标签，窄屏仍可横向滑动 */
export function StudioTabs({ current, pending }: { current: StudioTab; pending: number }) {
  return (
    <nav className="mt-6 flex min-w-0 items-center gap-1 overflow-x-auto border-b border-line [scrollbar-width:none] max-md:mt-4" aria-label="AI 协作中心面板" data-studio-tabs>
      {STUDIO_TABS.map((t) => {
        const active = t.key === current;
        return (
          <Link
            key={t.key}
            href={t.key === "inbox" ? "/studio" : `/studio?tab=${t.key}`}
            aria-current={active ? "page" : undefined}
            className={cn(
              "relative -mb-px flex h-9 shrink-0 items-center gap-1.5 whitespace-nowrap px-2 text-sm transition-colors",
              active ? "text-ink after:absolute after:inset-x-1 after:bottom-0 after:h-0.5 after:rounded-full after:bg-ink" : "text-ink-2 hover:text-ink",
            )}
            data-studio-tab={t.key}
          >
            <span aria-hidden>{t.emoji}</span>
            <span className="max-md:hidden">{t.label}</span>
            <span className="md:hidden">{t.short}</span>
            {t.key === "inbox" && pending > 0 && (
              <span className={cn("rounded px-1 text-[11px] tabular-nums", active ? "bg-ink text-white" : "bg-hover text-ink-2")} data-studio-tab-count>
                {pending > 99 ? "99+" : pending}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
