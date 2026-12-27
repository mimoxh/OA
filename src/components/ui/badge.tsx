import type { ReactNode } from "react";
import type { StatusMeta, TagColor } from "@/lib/labels";
import { cn } from "@/lib/utils";

/** 7px 语义微圆点色彩映射（曜石冷银体系：告别高饱和糖果底块胶囊） */
const DOT_COLOR: Record<TagColor, string> = {
  gray: "bg-[var(--dot-gray)]",
  brown: "bg-dot-brown",
  orange: "bg-[var(--dot-amber)]",
  yellow: "bg-[var(--dot-amber)]",
  green: "bg-[var(--dot-teal)]",
  blue: "bg-[var(--dot-blue)]",
  purple: "bg-[var(--dot-violet)]",
  pink: "bg-dot-pink",
  red: "bg-[var(--dot-red)]",
};

const TEXT_TONE: Record<TagColor, string> = {
  gray: "text-ink-2",
  brown: "text-ink-2",
  orange: "text-ink-2",
  yellow: "text-ink-2",
  green: "text-ink-2",
  blue: "text-ink-2",
  purple: "text-ink-2",
  pink: "text-ink-2",
  red: "text-tag-red-ink",
};

export function Badge({
  color = "gray",
  children,
  className,
  dot = true,
}: {
  color?: TagColor;
  children?: ReactNode;
  className?: string;
  dot?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex items-center gap-1.5 whitespace-nowrap text-[12.5px] font-medium leading-none",
        TEXT_TONE[color],
        className,
      )}
    >
      {dot && <span className={cn("inline-block size-[7px] shrink-0 rounded-full", DOT_COLOR[color])} aria-hidden />}
      <span className="inline-flex items-center">{children}</span>
    </span>
  );
}

/** 根据状态字典渲染 7px 单圆点语义徽标：<StatusBadge map={SALES_STATUS} value={order.status} /> */
export function StatusBadge<T extends string>({ map, value, className }: { map: Record<T, StatusMeta>; value: T; className?: string }) {
  const m = map[value] ?? { label: value, color: "gray" as TagColor };
  return (
    <Badge color={m.color} className={className}>
      {m.label}
    </Badge>
  );
}

export function Dot({ color = "gray", className }: { color?: TagColor; className?: string }) {
  return <span className={cn("inline-block size-[7px] shrink-0 rounded-full", DOT_COLOR[color], className)} aria-hidden />;
}
