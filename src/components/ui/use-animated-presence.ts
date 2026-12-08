"use client";

import { useEffect, useState, type AnimationEvent } from "react";

const DEFAULT_EXIT_MS = 155;

function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * 轻量化浮层/侧栏退场生命周期：
 * - SSR 与首帧渲染只依赖 `open`，不访问 `window.matchMedia`，保证 0 Hydration Mismatch；
 * - 关闭时先将 `data-state` 切换为 `"closed"` 播放 `155ms --ease-exit` 退场动画，待 `animationend` 或兜底定时器到期后卸载；
 * - `prefers-reduced-motion: reduce` 下关闭后立即卸载。
 */
export function useAnimatedPresence(open: boolean, exitMs = DEFAULT_EXIT_MS) {
  const [rendered, setRendered] = useState(open);

  if (open && !rendered) {
    setRendered(true);
  }

  useEffect(() => {
    if (open || !rendered) return;
    if (prefersReducedMotion()) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setRendered(false);
      return;
    }
    const timer = window.setTimeout(() => setRendered(false), exitMs + 25);
    return () => window.clearTimeout(timer);
  }, [open, rendered, exitMs]);

  const onAnimationEnd = (e: AnimationEvent<HTMLElement>) => {
    if (!open && e.target === e.currentTarget) {
      setRendered(false);
    }
  };

  return {
    mounted: open || rendered,
    state: (open ? "open" : "closed") as "open" | "closed",
    onAnimationEnd,
  };
}
