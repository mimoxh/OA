"use client";

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { useCallback, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";

export type TabItem = { href: string; label: ReactNode; count?: number; exact?: boolean };

/** 基于路由的弹簧分段 Tab 导航（过冲弹簧指示条，移动端横向滚动不换行） */
export function TabsNav({ items, className }: { items: TabItem[]; className?: string }) {
  const pathname = usePathname();
  const search = useSearchParams();
  const current = pathname + (search.toString() ? `?${search.toString()}` : "");
  const navRef = useRef<HTMLDivElement>(null);
  const [indicator, setIndicator] = useState<{ left: number; width: number } | null>(null);

  const isActive = (item: TabItem) => {
    if (item.href.includes("?")) return current === item.href;
    if (item.exact) return pathname === item.href && !search.toString();
    return pathname === item.href || pathname.startsWith(item.href + "/");
  };

  const activeIdx = items.findIndex(isActive);

  const measure = useCallback(() => {
    const nav = navRef.current;
    if (!nav || activeIdx < 0) {
      setIndicator(null);
      return;
    }
    const target = nav.querySelector<HTMLElement>(`[data-tab-index="${activeIdx}"]`);
    if (!target) {
      setIndicator(null);
      return;
    }
    setIndicator({ left: target.offsetLeft, width: target.offsetWidth });
  }, [activeIdx]);

  useLayoutEffect(() => {
    measure();
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(nav);
    return () => ro.disconnect();
  }, [measure, items.length]);

  return (
    <div
      ref={navRef}
      className={cn(
        "relative flex items-center gap-1 border-b border-line max-md:overflow-x-auto max-md:[scrollbar-width:none]",
        className,
      )}
    >
      {indicator && (
        <span
          aria-hidden
          className="oa-spring-indicator pointer-events-none absolute bottom-0 left-0 h-[2px] rounded-full bg-ink transition-[transform,width] duration-[360ms] ease-[var(--ease-expressive)] motion-reduce:transition-none"
          style={{ width: indicator.width, transform: `translateX(${indicator.left}px)` }}
        />
      )}
      {items.map((item, idx) => {
        const active = idx === activeIdx;
        return (
          <Link
            key={item.href}
            href={item.href}
            data-tab-index={idx}
            className={cn(
              "relative -mb-px flex h-10 items-center gap-1.5 px-2.5 text-[14px] transition-colors duration-[70ms] max-md:h-9 max-md:shrink-0 max-md:whitespace-nowrap",
              active ? "font-medium text-ink" : "text-ink-3 hover:text-ink",
            )}
          >
            {item.label}
            {item.count !== undefined && (
              <span
                className={cn(
                  "rounded-full px-1.5 py-px font-mono text-[11px] tabular-nums",
                  active ? "bg-brand text-white" : "bg-sunken text-ink-3",
                )}
              >
                {item.count}
              </span>
            )}
          </Link>
        );
      })}
    </div>
  );
}

/** 过冲弹簧分段控制器（用于视图切换、筛选分段等） */
export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  className,
  ariaLabel,
}: {
  options: { value: T; label: ReactNode; icon?: ReactNode; count?: number }[];
  value: T;
  onChange: (value: T) => void;
  className?: string;
  ariaLabel?: string;
}) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [pill, setPill] = useState<{ left: number; width: number } | null>(null);

  const measure = useCallback(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;
    const active = wrap.querySelector<HTMLElement>('[data-seg-active="1"]');
    if (!active) {
      setPill(null);
      return;
    }
    setPill({ left: active.offsetLeft, width: active.offsetWidth });
  }, []);

  useLayoutEffect(() => {
    measure();
    const wrap = wrapRef.current;
    if (!wrap || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(wrap);
    return () => ro.disconnect();
  }, [measure, value, options.length]);

  return (
    <div
      ref={wrapRef}
      role="tablist"
      aria-label={ariaLabel}
      className={cn("relative inline-flex w-max items-center gap-0.5 rounded-[8px] border border-line bg-sunken p-0.5", className)}
    >
      {pill && (
        <span
          aria-hidden
          className="oa-spring-indicator pointer-events-none absolute inset-y-0.5 left-0 rounded-[6px] border border-line bg-white shadow-[var(--keycap-rim),var(--keycap-shadow)] transition-[transform,width] duration-[360ms] ease-[var(--ease-expressive)] motion-reduce:transition-none"
          style={{ width: pill.width, transform: `translateX(${pill.left}px)` }}
        />
      )}
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            data-seg-active={active ? "1" : "0"}
            onClick={() => onChange(opt.value)}
            className={cn(
              "relative z-10 inline-flex h-7 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-[6px] px-2.5 text-[13px] font-medium transition-colors duration-[70ms]",
              active ? "text-ink" : "text-ink-3 hover:text-ink",
            )}
          >
            {opt.icon}
            <span>{opt.label}</span>
            {opt.count !== undefined && (
              <span className="font-mono text-[11px] tabular-nums text-ink-3">{opt.count}</span>
            )}
          </button>
        );
      })}
    </div>
  );
}
