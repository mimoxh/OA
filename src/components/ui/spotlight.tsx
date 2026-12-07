"use client";

import type { HTMLAttributes, PointerEvent } from "react";
import { cn } from "@/lib/utils";

/**
 * 轻量零重排光标追光处理器：通过 CSS 变量 --mx / --my 驱动 GPU 合成边界微光，不触发 React 重渲染。
 */
export function updateSpotlightCoords(e: PointerEvent<HTMLElement>) {
  const el = e.currentTarget;
  const rect = el.getBoundingClientRect();
  el.style.setProperty("--mx", `${e.clientX - rect.left}px`);
  el.style.setProperty("--my", `${e.clientY - rect.top}px`);
}

export function SpotlightSurface({
  className,
  onPointerMove,
  children,
  ...rest
}: HTMLAttributes<HTMLDivElement>) {
  return (
    <div
      className={cn("oa-spotlight", className)}
      onPointerMove={(e) => {
        updateSpotlightCoords(e);
        onPointerMove?.(e);
      }}
      {...rest}
    >
      {children}
    </div>
  );
}
