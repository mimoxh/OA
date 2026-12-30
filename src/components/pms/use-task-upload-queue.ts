"use client";

import { useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import type { TaskAttachmentDTO, TaskAttachmentScope } from "@/lib/pms/task-attachment-types";
import { TaskUploadError, uploadTaskFileWithProgress, type TaskUploadHandle } from "@/lib/pms/task-upload-client";
import { createTaskUploadQueue, type TaskUploadItem } from "@/lib/pms/task-upload-queue";

function readImageDimensions(file: File): Promise<{ width: number; height: number } | null> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const img = new window.Image();
    const finish = (dims: { width: number; height: number } | null) => {
      URL.revokeObjectURL(url);
      resolve(dims);
    };
    img.onload = () => finish({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => finish(null);
    img.src = url;
  });
}

function startUpload(taskId: string, item: TaskUploadItem, onProgress: (percent: number) => void): TaskUploadHandle<TaskAttachmentDTO> {
  let request: TaskUploadHandle<TaskAttachmentDTO> | null = null;
  let aborted = false;
  const send = async () => {
    const dims = item.scope === "INLINE" ? await readImageDimensions(item.file) : null;
    if (aborted) throw new TaskUploadError("canceled", "已取消上传");
    request = uploadTaskFileWithProgress({ mode: "direct", taskId, file: item.file, scope: item.scope, ...dims, onProgress });
    return request.promise;
  };
  return {
    promise: send(),
    abort: () => {
      aborted = true;
      request?.abort();
    },
  };
}

/** 服务端改过名（重名加序号等）时轻提示；连续多个只留最后一条 */
export function notifyRenamedUpload(original: string, saved: string): void {
  if (saved !== original) toast.message(`已自动重命名为「${saved}」`, { id: "task-upload-renamed" });
}

/**
 * 直传到任务的附件队列。传完的文件交给 onUploaded 并从队列移除，由调用方放进附件列表或正文；
 * 组件卸载或切换任务时中断全部上传。
 */
export function useTaskUploadQueue(taskId: string | null | undefined, onUploaded: (attachment: TaskAttachmentDTO, scope: TaskAttachmentScope) => void) {
  const [queue] = useState(() => createTaskUploadQueue<TaskAttachmentDTO>());
  useEffect(() => {
    queue.connect({
      start: (item, onProgress) => startUpload(taskId ?? "", item, onProgress),
      onDone: (item, attachment) => {
        onUploaded(attachment, item.scope);
        notifyRenamedUpload(item.file.name, attachment.fileName);
        queue.dismiss(item.id);
      },
    });
  });
  useEffect(() => () => queue.reset(), [queue, taskId]);

  const items = useSyncExternalStore(queue.subscribe, queue.getSnapshot, queue.getSnapshot);
  return { items, active: items.some((item) => item.status === "queued" || item.status === "uploading"), queue };
}
