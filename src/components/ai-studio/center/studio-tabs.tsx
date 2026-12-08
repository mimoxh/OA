"use client";

import Link from "next/link";
import { useCallback, useLayoutEffect, useRef, useState } from "react";
import { Bot, History, Inbox, ShieldCheck, type LucideIcon } from "lucide-react";
import { STUDIO_TABS, type StudioTab } from "@/lib/ai/studio/center-shared";
import { cn } from "@/lib/utils";

const TAB_ICON: Record<StudioTab, LucideIcon> = {
  inbox: Inbox,
  agents: Bot,
  activity: History,
  trust: ShieldCheck,
};

/** 四个面板的过冲弹簧切换条（?tab=，切换时清空面板内筛选；手机上用短标签，窄屏横向滑动） */
export function StudioTabs({ current, pending }: { current: StudioTab; pending: number }) {
  const navRef = useRef<HTMLElement>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);

  const measure = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const el = nav.querySelector<HTMLElement>(`[data-studio-tab="${current}"]`);
    if (!el) {
      setIndicator(null);
      return;
    }
    setIndicator({ left: el.offsetLeft, width: el.offsetWidth });
  }, [current]);

  useLayoutEffect(() => {
    measure();
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [measure, pending]);

  return (
    <nav
      ref={navRef}
      className="relative mt-7 flex min-w-0 items-center gap-1 overflow-x-auto border-b border-line [scrollbar-width:none] max-md:mt-4"
      aria-label="AI 协作中心面板"
      data-studio-tabs
    >
      {indicator && (
        <span
          aria-hidden
          className="oa-spring-indicator pointer-events-none absolute bottom-0 left-0 h-[2px] rounded-full bg-ink transition-[transform,width] duration-[360ms] ease-[var(--ease-expressive)] motion-reduce:transition-none"
          style={{ width: indicator.width, transform: `translateX(${indicator.left}px)` }}
        />
      )}
      {STUDIO_TABS.map((t) => {
        const active = t.key === current;
        const Icon = TAB_ICON[t.key];
        return (
          <Link
            key={t.key}
            href={t.key === "inbox" ? "/studio" : `/studio?tab=${t.key}`}
            aria-current={active ? "page" : undefined}
            className={cn(
              "relative -mb-px flex h-10 shrink-0 items-center gap-1.5 whitespace-nowrap px-2.5 text-[14px] transition-colors duration-[70ms]",
              active ? "font-semibold text-ink" : "text-ink-3 hover:text-ink",
            )}
            data-studio-tab={t.key}
          >
            <Icon className="size-3.5 shrink-0" aria-hidden />
            <span className="max-md:hidden">{t.label}</span>
            <span className="md:hidden">{t.short}</span>
            {t.key === "inbox" && pending > 0 && (
              <span
                className={cn(
                  "rounded-full px-1.5 py-px font-mono text-[11px] tabular-nums",
                  active ? "oa-obsidian-badge" : "bg-sunken text-ink-3",
                )}
                data-studio-tab-count
              >
                {pending > 99 ? "99+" : pending}
              </span>
            )}
          </Link>
        );
      })}
    </nav>
  );
}
