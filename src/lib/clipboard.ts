"use client";

import { toast } from "sonner";
import { copyTextNative, isMobileApp } from "./mobile-bridge";

const FOCUS_LAYER = '[role="dialog"],[role="alertdialog"],[data-radix-popper-content-wrapper]';

function execCommandCopy(text: string): boolean {
  if (typeof document === "undefined") return false;
  const active = document.activeElement as HTMLElement | null;
  // 焦点在 Radix Dialog/Popover 里时，FocusScope 会把挂到 body 的 textarea 的焦点抢回去（复制变空）；
  // 把隐藏 textarea 挂进当前持有焦点的层里再复制
  const host = active?.closest<HTMLElement>(FOCUS_LAYER) ?? document.body;
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.position = "fixed";
  ta.style.top = "-1000px";
  ta.style.opacity = "0";
  host.appendChild(ta);
  // execCommand 返回 true 不代表剪贴板真的写入了（弹窗内焦点被抢时就是它）：
  // 挂上一次性 copy 监听，由事件里的 clipboardData 确认写入并兜底 setData
  let written = false;
  const onCopy = (e: Event) => {
    const data = (e as ClipboardEvent).clipboardData;
    if (!data) return;
    data.setData("text/plain", text);
    e.preventDefault();
    written = true;
  };
  document.addEventListener("copy", onCopy, true);
  let ok = false;
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length);
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  } finally {
    document.removeEventListener("copy", onCopy, true);
    ta.remove();
    active?.focus?.({ preventScroll: true });
  }
  return ok && written;
}

/**
 * 复制文本：navigator.clipboard 只在安全上下文（HTTPS / localhost）可用，
 * 局域网 HTTP 下依次退回手机 App 原生剪贴板、document.execCommand("copy")。
 */
export async function copyText(text: string): Promise<boolean> {
  if (isMobileApp() && (await copyTextNative(text))) return true;
  if (typeof navigator !== "undefined" && navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {}
  }
  return execCommandCopy(text);
}

/** 复制彻底失败时弹出「手动复制」对话框（全局 CopyFallbackHost 挂载在根布局监听这个事件） */
export function showCopyFallback(text: string, label?: string) {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent("oa:copy-fallback", { detail: { text, label } }));
}

/** 复制并提示结果；失败时说明原因并（默认）弹出手动复制兜底框 */
export async function copyWithToast(
  text: string,
  success = "已复制",
  opts?: { fallback?: boolean; label?: string },
): Promise<boolean> {
  const ok = await copyText(text);
  if (ok) toast.success(success);
  else {
    toast.error(
      typeof window !== "undefined" && !window.isSecureContext
        ? "当前通过 HTTP 访问，浏览器不允许写入剪贴板，请手动选择文字复制"
        : "复制失败，请手动选择文字复制",
    );
    if (opts?.fallback !== false) showCopyFallback(text, opts?.label);
  }
  return ok;
}
