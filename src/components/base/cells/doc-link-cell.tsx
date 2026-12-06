"use client";

import { safeHref } from "@/lib/simple-markdown";
import type { BaseCellProps } from "./types";

export type DocLinkCellValue = string | null;
export type DocLinkCellProps = BaseCellProps<DocLinkCellValue>;

/** 链接单元格的占位实现：只把安全的地址渲染成普通链接 */
export function DocLinkCell({ value }: DocLinkCellProps) {
  const text = value?.trim();
  if (!text) return null;
  const href = safeHref(text);
  if (!href) return <span className="truncate text-sm">{text}</span>;
  const external = !href.startsWith("/");
  return (
    <a
      href={href}
      className="truncate text-sm text-accent hover:underline"
      onClick={(e) => e.stopPropagation()}
      {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})}
    >
      {text}
    </a>
  );
}
