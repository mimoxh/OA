"use client";

import type { DeliverableSummary } from "@/lib/base/core/types";
import type { BaseCellProps } from "./types";

export type DeliverableCellValue = DeliverableSummary | null;
export type DeliverableCellProps = BaseCellProps<DeliverableCellValue>;

/** 交付物单元格的占位实现：只展示最新版本的文件名与版本号 */
export function DeliverableCell({ value }: DeliverableCellProps) {
  if (!value) return null;
  return (
    <span className="inline-flex max-w-full items-center gap-1.5 text-sm" title={value.fileName}>
      <span className="truncate">{value.fileName}</span>
      <span className="shrink-0 rounded border border-line px-1 text-xs text-ink-2">{value.versionLabel}</span>
    </span>
  );
}
