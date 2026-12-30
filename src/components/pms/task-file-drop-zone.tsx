"use client";

/**
 * 接收拖入文件的区域。用进出深度计数判断是否还在区域内：指针经过子元素时浏览器也会派发 dragleave，直接隐藏遮罩会闪烁。
 * 弹窗不要放在里面：React 事件会从 Portal 冒泡上来，弹窗里的拖放和粘贴会被这里再处理一遍。
 */
import { useRef, useState, type DragEvent, type HTMLAttributes } from "react";
import { Upload } from "lucide-react";
import { draggedFileCount, hasDraggedFiles } from "@/lib/pms/task-file-drag";
import { cn } from "@/lib/utils";

export function TaskFileDropZone({
  onFiles,
  disabled = false,
  className,
  children,
  ...props
}: Omit<HTMLAttributes<HTMLDivElement>, "onDragEnter" | "onDragOver" | "onDragLeave" | "onDrop"> & {
  onFiles: (files: File[]) => void;
  /** 只读：不拦截拖拽，也没有遮罩 */
  disabled?: boolean;
}) {
  const depth = useRef(0);
  const [drag, setDrag] = useState<{ count: number | null } | null>(null);

  const end = () => {
    depth.current = 0;
    setDrag(null);
  };
  const handlers = disabled
    ? {}
    : {
        onDragEnter: (e: DragEvent) => {
          if (!hasDraggedFiles(e.dataTransfer)) return;
          e.preventDefault();
          depth.current += 1;
          if (depth.current === 1) setDrag({ count: draggedFileCount(e.dataTransfer) });
        },
        onDragOver: (e: DragEvent) => {
          if (!hasDraggedFiles(e.dataTransfer)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        },
        onDragLeave: (e: DragEvent) => {
          if (!hasDraggedFiles(e.dataTransfer)) return;
          // 拖拽途中子元素被移除时不会有对应的 dragleave：指针确实到了区域外就直接归零
          const to = e.relatedTarget;
          depth.current = to instanceof Node && !e.currentTarget.contains(to) ? 0 : depth.current - 1;
          if (depth.current <= 0) end();
        },
        onDrop: (e: DragEvent) => {
          if (!hasDraggedFiles(e.dataTransfer)) return;
          e.preventDefault();
          e.stopPropagation();
          end();
          const files = Array.from(e.dataTransfer.files);
          if (files.length) onFiles(files);
        },
      };

  return (
    <div {...props} {...handlers} className={cn("relative min-w-0", className)}>
      {children}
      {drag && !disabled && (
        <div
          data-task-drop-overlay
          className="pointer-events-none absolute inset-0 z-20 flex items-center justify-center gap-1.5 rounded-lg border border-dashed border-accent bg-canvas/95 px-3 text-center text-xs font-medium text-ink"
        >
          <Upload className="size-3.5 shrink-0 text-ink-2" />
          {drag.count ? (
            <span>
              松开以上传 <span className="font-mono tabular-nums">{drag.count}</span> 个文件
            </span>
          ) : (
            "松开以上传拖入的文件"
          )}
        </div>
      )}
    </div>
  );
}
