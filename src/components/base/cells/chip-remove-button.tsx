"use client";

import { X } from "lucide-react";

/** 弹出层里已选芯片的 ×：点一下立即移除；点击区比图标大，触屏上再放大一档 */
export function ChipRemoveButton({ label, onRemove }: { label: string; onRemove: () => void }) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={(e) => {
        e.stopPropagation();
        onRemove();
      }}
      className="-my-0.5 -mr-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded text-ink-3 transition-colors duration-instant hover:bg-hover hover:text-danger pointer-coarse:size-8"
    >
      <X className="size-3" />
    </button>
  );
}
