"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import { Loader2, RefreshCw } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { TagColorName } from "@/lib/orca/v3/ui-shared";
import { navFromServerHref, useOrcaNav } from "./use-orca-nav";

export function Mono({ children, className, ...rest }: { children: ReactNode; className?: string } & Record<string, unknown>) {
  return <span className={cn("font-mono tabular-nums", className)} {...rest}>{children}</span>;
}

export function StateDot({ color, className }: { color: TagColorName; className?: string }) {
  return <Dot color={color as never} className={className} />;
}

/** 跨对象链接：位于 /orca 页面内时走 pushState 导航，跨页面路径走 next/link。 */
export function OrcaLink({ href, className, children, ...rest }: { href: string; className?: string; children: ReactNode } & Record<string, unknown>) {
  const { go } = useOrcaNav();
  const internal = navFromServerHref(href);
  if (internal) {
    return (
      <Link
        href={href}
        className={className}
        onClick={(e) => {
          if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return;
          if (typeof window !== "undefined" && window.location.pathname === "/orca") {
            e.preventDefault();
            go(internal);
          }
        }}
        {...rest}
      >
        {children}
      </Link>
    );
  }
  return (
    <Link href={href} className={className} {...rest}>
      {children}
    </Link>
  );
}

export function ErrorRow({ error, onRetry }: { error: string; onRetry: () => void }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-[7px] border border-line bg-panel-soft px-3 py-2 text-[12.5px] text-ink-3">
      <span className="min-w-0 truncate">加载失败：{error}</span>
      <Button size="xs" variant="ghost" onClick={onRetry}>
        <RefreshCw className="size-3" />
        重试
      </Button>
    </div>
  );
}

export function LoadingRow({ label = "正在加载…" }: { label?: string }) {
  return (
    <div className="flex items-center gap-2 py-8 text-[13px] text-ink-3">
      <Loader2 className="size-4 animate-spin" />
      {label}
    </div>
  );
}

export function Hairline() {
  return <div className="h-px w-full bg-line" />;
}

export function Chip({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex max-w-full items-center gap-1 rounded-[6px] border border-line bg-panel-soft px-2 py-0.5 text-[11.5px] text-ink-2", className)}>
      {children}
    </span>
  );
}

/** 区块标题（quiet）。 */
export function SectionTitle({ children, right }: { children: ReactNode; right?: ReactNode }) {
  return (
    <div className="mb-3 flex items-center justify-between gap-3">
      <h2 className="text-[13.5px] font-semibold tracking-[-0.01em] text-ink">{children}</h2>
      {right}
    </div>
  );
}
