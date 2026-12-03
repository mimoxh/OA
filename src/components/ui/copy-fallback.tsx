"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";

type FallbackDetail = { text: string; label?: string };

/**
 * 全局手动复制兜底：copyWithToast / showCopyFallback 派发 oa:copy-fallback，
 * 这里弹出只读文本框让用户手动 Ctrl+C（Radix Dialog 可叠在已有弹窗上）。
 */
export function CopyFallbackHost() {
  const [detail, setDetail] = useState<FallbackDetail | null>(null);
  useEffect(() => {
    const on = (e: Event) => setDetail((e as CustomEvent<FallbackDetail>).detail ?? null);
    window.addEventListener("oa:copy-fallback", on);
    return () => window.removeEventListener("oa:copy-fallback", on);
  }, []);
  const text = detail?.text ?? "";
  const rows = Math.min(10, Math.max(3, text.split("\n").length + Math.floor(text.length / 80)));
  return (
    <Dialog
      open={detail !== null}
      onOpenChange={(o) => {
        if (!o) setDetail(null);
      }}
    >
      <DialogContent
        title={`手动复制${detail?.label ? `：${detail.label}` : ""}`}
        description="浏览器没有允许自动写入剪贴板（通过 HTTP 访问时常见）。内容已选中，请按 Ctrl+C / ⌘C 复制。"
        footer={
          <Button variant="primary" onClick={() => setDetail(null)}>
            完成
          </Button>
        }
      >
        <textarea
          data-copy-fallback-dialog
          readOnly
          autoFocus
          value={text}
          rows={rows}
          onFocus={(e) => e.currentTarget.select()}
          className="w-full resize-none break-all rounded-md border border-line bg-hover/60 px-2.5 py-2 font-mono text-xs leading-relaxed text-ink outline-none focus:border-accent"
        />
      </DialogContent>
    </Dialog>
  );
}
