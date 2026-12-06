"use client";

import { useSyncExternalStore } from "react";
import type { NativeBrowserCapabilities, NativeBrowserStateEvent, NativeWebviewBounds } from "@/lib/browser/types";

type TauriGlobal = {
  __TAURI__?: {
    core?: {
      invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
    };
    event?: {
      listen?: <T = unknown>(
        event: string,
        handler: (ev: { payload: T }) => void,
      ) => Promise<() => void>;
    };
  };
  __TAURI_INTERNALS__?: {
    invoke?: <T = unknown>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
  };
};

function getInvoker() {
  if (typeof window === "undefined") return null;
  const g = window as unknown as TauriGlobal;
  return g.__TAURI__?.core?.invoke ?? g.__TAURI_INTERNALS__?.invoke ?? null;
}

export function isDesktopApp(): boolean {
  return getInvoker() !== null;
}

export async function invokeDesktop<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T | null> {
  const invoker = getInvoker();
  if (!invoker) return null;
  try {
    return await invoker<T>(cmd, args);
  } catch {
    return null;
  }
}

export function setDesktopUnreadBadge(count: number) {
  if (!isDesktopApp()) return;
  void invokeDesktop("set_unread_badge", { count: Math.max(0, Math.floor(count)) });
}

export async function showDesktopAppNotification(title: string, body: string): Promise<boolean> {
  if (!isDesktopApp()) return false;
  const res = await invokeDesktop("show_native_notification", {
    title,
    body: body.slice(0, 140),
  });
  return res !== null;
}

export function focusDesktopWindow() {
  if (!isDesktopApp()) return;
  void invokeDesktop("focus_main_window");
}

export type DesktopServerInfo = {
  status: "stopped" | "starting" | "running" | "error";
  port: number;
  lan: boolean;
  addresses: { name: string; url: string }[];
  error: string | null;
};

export type DesktopContext = {
  mode: "server" | "client" | null;
  serverUrl: string | null;
  server: DesktopServerInfo | null;
  version: string;
};

const noopSubscribe = () => () => {};

/** 是否运行在桌面客户端内（服务端渲染与首帧为 false，避免水合不一致） */
export function useIsDesktop(): boolean {
  return useSyncExternalStore(noopSubscribe, isDesktopApp, () => false);
}

export function getDesktopContext() {
  return invokeDesktop<DesktopContext>("desktop_context");
}

export function windowAction(action: "minimize" | "toggle_maximize" | "close") {
  void invokeDesktop("window_action", { action });
}

export async function isWindowMaximized(): Promise<boolean> {
  return (await invokeDesktop<boolean>("window_is_maximized")) ?? false;
}

/** 回到桌面端内置的启动页：home 选择工作空间，settings 本机服务器设置 */
export function openLauncher(view: "home" | "settings") {
  void invokeDesktop("open_launcher", { view });
}

export function openDataDir() {
  void invokeDesktop("open_data_dir");
}

// ── Tauri 原生多 WebView 内置浏览器桥接 ──

export async function getNativeBrowserCapabilities(): Promise<NativeBrowserCapabilities | null> {
  if (!isDesktopApp()) return null;
  return invokeDesktop<NativeBrowserCapabilities>("browser_capabilities");
}

export async function nativeBrowserOpenTab(tabId: string, url: string, bounds: NativeWebviewBounds): Promise<boolean> {
  const res = await invokeDesktop("browser_open_tab", { tabId, url, bounds });
  return res !== null;
}

export async function nativeBrowserShowTab(tabId: string, bounds: NativeWebviewBounds): Promise<boolean> {
  const res = await invokeDesktop("browser_show_tab", { tabId, bounds });
  return res !== null;
}

export async function nativeBrowserHideAll(): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeDesktop("browser_hide_all");
}

export async function nativeBrowserSyncBounds(tabId: string, bounds: NativeWebviewBounds): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeDesktop("browser_sync_bounds", { tabId, bounds });
}

export async function nativeBrowserNavigate(tabId: string, url: string): Promise<boolean> {
  const res = await invokeDesktop("browser_navigate", { tabId, url });
  return res !== null;
}

export async function nativeBrowserReload(tabId: string): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeDesktop("browser_reload", { tabId });
}

export async function nativeBrowserGoBack(tabId: string): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeDesktop("browser_go_back", { tabId });
}

export async function nativeBrowserGoForward(tabId: string): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeDesktop("browser_go_forward", { tabId });
}

export async function nativeBrowserCloseTab(tabId: string): Promise<void> {
  if (!isDesktopApp()) return;
  await invokeDesktop("browser_close_tab", { tabId });
}

/** 订阅原生子 WebView 的导航 / 标题 / 加载状态同步事件 */
export function subscribeNativeBrowserState(handler: (ev: NativeBrowserStateEvent) => void): () => void {
  if (typeof window === "undefined") return () => {};
  const g = window as unknown as TauriGlobal;
  const listen = g.__TAURI__?.event?.listen;
  if (!listen) return () => {};
  let disposed = false;
  let unlisten: (() => void) | null = null;
  void listen<NativeBrowserStateEvent>("oa-browser-state", (event) => {
    if (!disposed && event?.payload) handler(event.payload);
  })
    .then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    })
    .catch(() => {});
  return () => {
    disposed = true;
    unlisten?.();
  };
}

/** 在系统默认浏览器打开外部网址（桌面端走原生命令，Web 端走新标签页） */
export function openInSystemBrowser(url: string) {
  if (isDesktopApp()) {
    void invokeDesktop("open_external_url", { url }).then((ok) => {
      if (ok === null && typeof window !== "undefined") {
        window.open(url, "_blank", "noopener,noreferrer");
      }
    });
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}
