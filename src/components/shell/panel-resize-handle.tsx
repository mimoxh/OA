"use client";

import { useRef, useState, type KeyboardEvent, type PointerEvent, type RefObject } from "react";
import { cn } from "@/lib/utils";
import { fitPanelWidth, panelWidthForKey, type PanelResize } from "./panel-resize";

/**
 * 面板右缘的宽度分隔条：骑在边框上的 9px 命中区，常驻一条小握把，悬停 / 聚焦 / 拖动时亮出整条 2px 线。
 * 拖动过程只更新 draft（由父级落到 --panel-w），pointerup 才写存储；键盘立即写。
 */
export function PanelResizeHandle({
  spec,
  width,
  range,
  asideId,
  asideRef,
  onDraft,
  onCommit,
  onReset,
}: {
  spec: PanelResize;
  /** 当前生效宽度（含 draft），ContextPanel 已按 range 夹紧 */
  width: number;
  range: { min: number; max: number };
  asideId: string;
  asideRef: RefObject<HTMLElement | null>;
  onDraft: (width: number | null) => void;
  onCommit: (width: number) => void;
  onReset: () => void;
}) {
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ pointerId: number; startX: number; startWidth: number; moved: boolean } | null>(null);

  const onPointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { pointerId: e.pointerId, startX: e.clientX, startWidth: asideRef.current?.getBoundingClientRect().width ?? width, moved: false };
    setDragging(true);
  };

  const onPointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    if (e.clientX !== d.startX) d.moved = true;
    onDraft(fitPanelWidth(d.startWidth + (e.clientX - d.startX), range));
  };

  const endDrag = (e: PointerEvent<HTMLDivElement>, commit: boolean) => {
    const d = drag.current;
    if (!d || d.pointerId !== e.pointerId) return;
    drag.current = null;
    setDragging(false);
    if (commit && d.moved) onCommit(fitPanelWidth(d.startWidth + (e.clientX - d.startX), range));
    onDraft(null);
  };

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const next = panelWidthForKey(e.key, e.shiftKey, width, range);
    if (next == null) return;
    e.preventDefault();
    onCommit(next);
  };

  return (
    <div
      role="separator"
      data-panel-resize={spec.storageKey}
      aria-orientation="vertical"
      aria-label={spec.label}
      aria-valuenow={width}
      aria-valuemin={range.min}
      aria-valuemax={range.max}
      aria-controls={asideId}
      tabIndex={0}
      title="拖动调整宽度，双击恢复默认"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={(e) => endDrag(e, true)}
      onPointerCancel={(e) => endDrag(e, false)}
      onDoubleClick={onReset}
      onKeyDown={onKeyDown}
      className="group/resize absolute inset-y-0 -right-[4px] z-10 w-[9px] cursor-col-resize touch-none outline-none max-md:hidden"
    >
      <span
        aria-hidden
        className={cn(
          "absolute inset-y-0 left-[4px] w-[2px] rounded-full opacity-0 transition-opacity duration-instant group-hover/resize:opacity-100 group-focus-visible/resize:opacity-100",
          dragging ? "bg-ink-3 opacity-100" : "bg-ink/25 group-focus-visible/resize:bg-accent",
        )}
      />
      <span aria-hidden className="absolute left-[3.5px] top-1/2 h-7 w-[3px] -translate-y-1/2 rounded-full bg-line-strong" />
    </div>
  );
}
