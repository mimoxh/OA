"use client";

import { cn } from "@/lib/utils";

/** 液态拉伸开关：按住时滑球横向微拉伸（Stretchy Knob），切换时过冲弹簧回弹 */
export function Switch({
  checked,
  onChange,
  disabled,
  label,
  className,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  label?: string;
  className?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "oa-switch disabled:opacity-45 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink/35",
        className,
      )}
    >
      <span className="oa-switch-knob" />
    </button>
  );
}
