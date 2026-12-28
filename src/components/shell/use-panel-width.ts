"use client";

import { useCallback, useSyncExternalStore } from "react";
import { parsePanelWidth, type PanelResize } from "./panel-resize";

// 按 storageKey 分桶的宽度存储：localStorage 只读一次然后走缓存（Map 里有键 = 已读过）；写入先落缓存再尝试 localStorage，不可用时缓存本身就是内存退回；跟着别的标签页的 storage 事件走。
const cache = new Map<string, string | null>();
const listeners = new Map<string, Set<() => void>>();

function readRaw(key: string): string | null {
  if (!cache.has(key)) {
    let value: string | null = null;
    try {
      value = window.localStorage.getItem(key);
    } catch {
      // localStorage 不可用：保持 null，写入会先落缓存
    }
    cache.set(key, value);
  }
  return cache.get(key) ?? null;
}

function emit(key: string) {
  for (const cb of listeners.get(key) ?? []) cb();
}

function writeRaw(key: string, value: string | null) {
  cache.set(key, value);
  try {
    if (value == null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, value);
  } catch {
    // 内存里已生效
  }
  emit(key);
}

if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key == null || !cache.has(event.key)) return;
    cache.set(event.key, event.newValue);
    emit(event.key);
  });
}

/** 面板宽度偏好（像素）。spec 为 undefined（面板没开 resize）时 storedWidth 为 null、set/reset 是空操作 */
export function usePanelWidth(spec: PanelResize | undefined): {
  storedWidth: number | null;
  set: (width: number) => void;
  reset: () => void;
} {
  const key = spec?.storageKey ?? null;
  const subscribe = useCallback(
    (cb: () => void) => {
      if (!key) return () => {};
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(cb);
      return () => set.delete(cb);
    },
    [key],
  );
  const getSnapshot = useCallback(() => (key ? readRaw(key) : null), [key]);
  const raw = useSyncExternalStore(subscribe, getSnapshot, () => null);
  const set = useCallback((width: number) => key && writeRaw(key, String(Math.round(width))), [key]);
  const reset = useCallback(() => key && writeRaw(key, null), [key]);
  return { storedWidth: spec ? parsePanelWidth(raw, spec) : null, set, reset };
}
