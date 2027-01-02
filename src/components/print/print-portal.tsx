"use client";

import { useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";

// 打印内容直接挂在 body 下，其余元素不参与排版，所以不会多出空白页，也不受外壳固定高度限制
const CSS = `
[data-print-sheet] { display: none; }
@media print {
  @page { size: A4; margin: 14mm; @bottom-right { content: counter(page) " / " counter(pages); font-size: 9pt; } }
  html, body { height: auto !important; min-height: 0 !important; overflow: visible !important; background: none !important; }
  body:has(> [data-print-sheet]) > *:not([data-print-sheet]) { display: none !important; }
  body > [data-print-sheet] { display: block !important; }
  [data-print-sheet] thead { display: table-header-group; }
  [data-print-sheet] tr, [data-print-sheet] [data-print-keep] { break-inside: avoid; }
}
`;

const noop = () => () => {};

/** 服务端与首次渲染时内容留在原处且隐藏，之后移到 body 下 */
export function PrintPortal({ children }: { children: ReactNode }) {
  const mounted = useSyncExternalStore(noop, () => true, () => false);
  const sheet = (
    <div data-print-sheet hidden={!mounted} className="text-[12px] leading-normal text-black">
      {mounted && <style>{CSS}</style>}
      {children}
    </div>
  );
  return mounted ? createPortal(sheet, document.body) : sheet;
}

export function PrintButton({ label = "打印", className }: { label?: string; className?: string }) {
  return (
    <Button className={className} onClick={() => window.print()}>
      <Printer className="size-3.5" />
      {label}
    </Button>
  );
}
