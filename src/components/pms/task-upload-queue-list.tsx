"use client";

/** 正在上传和没传成的文件：进度、取消、重试、移除。传完的由调用方移进附件列表或正文，不在这里停留 */
import { RotateCcw, X } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import type { TagColor } from "@/lib/labels";
import { formatBytes } from "@/lib/file-preview/kinds";
import type { TaskUploadItem, TaskUploadQueue, TaskUploadStatus } from "@/lib/pms/task-upload-queue";
import { cn } from "@/lib/utils";

const STATUS: Record<TaskUploadStatus, { label: string; color: TagColor }> = {
  queued: { label: "等待上传", color: "gray" },
  uploading: { label: "上传中", color: "blue" },
  done: { label: "已完成", color: "green" },
  error: { label: "上传失败", color: "red" },
  canceled: { label: "已取消", color: "gray" },
};

export function TaskUploadProgress({ percent, label }: { percent: number; label: string }) {
  return (
    <div role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent} className="h-1 overflow-hidden rounded-full bg-sunken">
      <div className="h-full rounded-full bg-dot-blue transition-[width] duration-fast ease-standard motion-reduce:transition-none" style={{ width: `${percent}%` }} />
    </div>
  );
}

export function TaskUploadQueueList({ items, queue, className }: { items: readonly TaskUploadItem[]; queue: Pick<TaskUploadQueue, "cancel" | "retry" | "dismiss" | "clearFinished">; className?: string }) {
  if (!items.length) return null;
  const canceled = items.filter((item) => item.status === "canceled").length;
  return (
    <div className={cn("min-w-0", className)} data-task-upload-queue>
      <ul className="divide-y divide-line">
        {items.map((item) => {
          const { label, color } = STATUS[item.status];
          const { name } = item.file;
          const pending = item.status === "queued" || item.status === "uploading";
          return (
            <li key={item.id} data-task-upload-item={item.status} className="flex min-w-0 items-center gap-2 px-2.5 py-1.5">
              <div className="min-w-0 flex-1">
                <div className="flex min-w-0 items-center gap-2 text-xs">
                  <Dot color={color} />
                  <span className="min-w-0 flex-1 truncate text-ink" title={name}>
                    {name}
                  </span>
                  <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-3">{formatBytes(item.file.size)}</span>
                  <span className="shrink-0 text-[11px] text-ink-2">
                    {item.status !== "uploading" ? label : item.progress >= 100 ? "处理中" : <span className="font-mono tabular-nums">{item.progress}%</span>}
                  </span>
                </div>
                {item.status === "uploading" && (
                  <div className="mt-1.5">
                    <TaskUploadProgress percent={item.progress} label={`${name} 上传进度`} />
                  </div>
                )}
                {item.error && (
                  <div role="alert" className="mt-0.5 break-words pl-[15px] text-[11px] text-danger">
                    {item.error}
                  </div>
                )}
              </div>
              {pending ? (
                <IconButton aria-label={`取消上传 ${name}`} title="取消上传" onClick={() => queue.cancel(item.id)}>
                  <X className="size-3.5" />
                </IconButton>
              ) : (
                <div className="flex shrink-0 items-center">
                  <IconButton aria-label={`重新上传 ${name}`} title="重新上传" onClick={() => queue.retry(item.id)}>
                    <RotateCcw className="size-3.5" />
                  </IconButton>
                  <IconButton aria-label={`从列表移除 ${name}`} title="移除" onClick={() => queue.dismiss(item.id)}>
                    <X className="size-3.5" />
                  </IconButton>
                </div>
              )}
            </li>
          );
        })}
      </ul>
      {canceled > 1 && (
        <div className="flex justify-end border-t border-line px-2.5 py-1">
          <Button size="xs" variant="ghost" onClick={queue.clearFinished}>
            清除已取消
          </Button>
        </div>
      )}
    </div>
  );
}
