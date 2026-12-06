"use client";

/**
 * useVirtualRows：围绕 virtual-window 纯函数的 React  hook。
 * 监听滚动（rAF 节流）与容器高度（ResizeObserver，减去吸顶表头与吸底汇总栏）。
 */
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import {
  computeVirtualWindow,
  VIRTUAL_OVERSCAN,
  VIRTUAL_ROW_HEIGHT,
  type VirtualWindow,
} from "./virtual-window";

export interface UseVirtualRowsOptions {
  count: number;
  enabled: boolean;
  rowHeight?: number;
  overscan?: number;
  /** 需要从可视高度里减去的吸顶表头 / 吸底汇总栏高度（px） */
  chromeHeight?: number;
}

export interface UseVirtualRowsResult {
  containerRef: RefObject<HTMLDivElement | null>;
  onScroll: () => void;
  window: VirtualWindow;
}

export function useVirtualRows({
  count,
  enabled,
  rowHeight = VIRTUAL_ROW_HEIGHT,
  overscan = VIRTUAL_OVERSCAN,
  chromeHeight = 0,
}: UseVirtualRowsOptions): UseVirtualRowsResult {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewport, setViewport] = useState(0);
  const rafRef = useRef(0);

  const measure = useCallback(() => {
    const el = containerRef.current;
    if (!el) return;
    setViewport(Math.max(0, el.clientHeight - chromeHeight));
  }, [chromeHeight]);

  useEffect(() => {
    if (!enabled) return;
    const el = containerRef.current;
    if (!el) return;
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [enabled, measure]);

  useEffect(() => () => cancelAnimationFrame(rafRef.current), []);

  // 行数变化（筛选 / 加载更多）后滚动位置可能失效，重新测量一次
  useEffect(() => {
    if (enabled) measure();
  }, [enabled, count, measure]);

  const onScroll = useCallback(() => {
    if (rafRef.current) return;
    rafRef.current = requestAnimationFrame(() => {
      rafRef.current = 0;
      const el = containerRef.current;
      if (el) setScrollTop(el.scrollTop);
    });
  }, []);

  const win = useMemo(
    () =>
      computeVirtualWindow({
        count,
        rowHeight,
        scrollTop: enabled ? scrollTop : 0,
        viewportHeight: viewport,
        overscan,
      }),
    [count, rowHeight, scrollTop, viewport, overscan, enabled],
  );

  return { containerRef, onScroll, window: win };
}
