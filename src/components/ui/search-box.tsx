"use client";

import { useRef, type KeyboardEvent } from "react";
import { Search, X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * 常驻搜索框：搜索图标 + 输入框 + 有值时的清空按钮。高度由根节点的 className 决定（输入框 h-full），手机端默认 h-9。
 * Esc 在有值时清空（输入法组词中不拦截），Enter 触发 onSubmit。
 */
export function SearchBox({
  value,
  onChange,
  onSubmit,
  placeholder,
  className,
}: {
  value: string;
  onChange: (value: string) => void;
  onSubmit?: () => void;
  placeholder: string;
  className?: string;
}) {
  const inputRef = useRef<HTMLInputElement>(null);

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      if (!value || e.nativeEvent.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      onChange("");
    } else if (e.key === "Enter") {
      if (e.nativeEvent.isComposing) return;
      e.preventDefault();
      onSubmit?.();
    }
  };

  return (
    <div data-search-box className={cn("relative max-md:h-9", className)}>
      <Search className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ink-4" />
      <input
        ref={inputRef}
        type="text"
        role="searchbox"
        aria-label={placeholder}
        enterKeyHint="search"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        className="h-full w-full rounded-[7px] border border-line-strong bg-canvas pl-8 pr-7 text-[13.5px] text-ink placeholder:text-ink-4 transition-[border-color,box-shadow] duration-fast focus:border-ink focus:outline-none focus:ring-[3px] focus:ring-ink/8"
      />
      {value !== "" && (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={() => {
            onChange("");
            inputRef.current?.focus();
          }}
          className="oa-btn-ghost absolute right-1 top-1/2 flex size-6 -translate-y-1/2 items-center justify-center rounded-[5px] text-ink-3 transition-colors duration-instant hover:text-ink pointer-coarse:size-7"
        >
          <X className="size-3.5" />
        </button>
      )}
    </div>
  );
}
