"use client";

import { useEffect, useRef } from "react";

/**
 * 拖拽结束的兜底。源元素在拖动中被卸载（窗口化列表滚出去、实时刷新移除）时收不到 dragend；
 * 拖动期间浏览器不派发 pointermove，所以收到它就说明拖拽已经结束。
 */
export function useDragEndFallback(active: boolean, onEnd: () => void): void {
  const latest = useRef(onEnd);
  useEffect(() => {
    latest.current = onEnd;
  });
  useEffect(() => {
    if (!active) return;
    const end = () => latest.current();
    window.addEventListener("pointermove", end);
    window.addEventListener("dragend", end);
    return () => {
      window.removeEventListener("pointermove", end);
      window.removeEventListener("dragend", end);
    };
  }, [active]);
}
