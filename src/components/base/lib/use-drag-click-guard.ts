"use client";

import { useCallback, useRef } from "react";

/** 有的 WebView 在拖拽松手后还会补发一次 click，会误开详情：拖拽结束后的一瞬间不认点击 */
const CLICK_AFTER_DRAG_MS = 250;

export function useDragClickGuard(): { dragged: () => void; blocked: () => boolean } {
  const endedAt = useRef(-Infinity);
  const dragged = useCallback(() => {
    endedAt.current = performance.now();
  }, []);
  const blocked = useCallback(() => performance.now() - endedAt.current < CLICK_AFTER_DRAG_MS, []);
  return { dragged, blocked };
}
