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

const IMAGE_EXT: Record<string, string> = { "image/jpeg": "jpg", "image/svg+xml": "svg" };
/** 浏览器给截图起的名字，不是用户的文件名 */
const DEFAULT_IMAGE_NAME = /^(?:(?:image|blob)(?:\.\w+)?)?$/i;

/** 截图-YYYYMMDD-HHmmss.ext */
export function clipboardImageName(mimeType: string, now = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `截图-${date}-${time}.${IMAGE_EXT[mimeType] ?? (mimeType.split("/")[1] || "png")}`;
}

/**
 * 粘贴事件里的全部文件。同一个文件会同时出现在 files 和 items 里，只取一份；
 * 截图没有自己的名字，换成 clipboardImageName，从资源管理器复制的文件保留原名。
 */
export function extractClipboardFiles(data: DataTransfer | null | undefined, now = new Date()): File[] {
  const files = Array.from(data?.files ?? []);
  const key = (f: File) => `${f.name}\n${f.size}\n${f.type}`;
  const seen = files.map(key);
  for (const item of Array.from(data?.items ?? [])) {
    const f = item.kind === "file" ? item.getAsFile() : null;
    if (!f) continue;
    const at = seen.indexOf(key(f));
    if (at >= 0) seen.splice(at, 1);
    else files.push(f);
  }
  return files.map((f) => (f.type.startsWith("image/") && DEFAULT_IMAGE_NAME.test(f.name) ? new File([f], clipboardImageName(f.type, now), { type: f.type, lastModified: f.lastModified }) : f));
}

export type ClipboardFilesResult = { status: "ok"; files: File[] } | { status: "empty" | "unsupported" | "denied" | "error" };

/**
 * 主动读剪贴板里的图片（须在点击事件里调用，浏览器可能弹出授权）。
 * 浏览器不让网页这样读取资源管理器里复制的文件，那种情况返回 empty，要靠用户按 Ctrl/Cmd+V 触发粘贴事件。
 */
export async function readClipboardFiles(): Promise<ClipboardFilesResult> {
  const clipboard = typeof navigator === "undefined" ? undefined : navigator.clipboard;
  if (typeof clipboard?.read !== "function") return { status: "unsupported" };
  try {
    const now = new Date();
    const files: File[] = [];
    for (const item of await clipboard.read()) {
      const type = item.types.find((t) => t === "image/png") ?? item.types.find((t) => t.startsWith("image/"));
      if (type) files.push(new File([await item.getType(type)], clipboardImageName(type, now), { type }));
    }
    return files.length ? { status: "ok", files } : { status: "empty" };
  } catch (e) {
    return { status: e instanceof Error && e.name === "NotAllowedError" ? "denied" : "error" };
  }
}
