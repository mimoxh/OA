/** 附件上传队列（无 React 依赖，组件经 useTaskUploadQueue 使用）：限制并发，逐个文件管理进度、取消与重试 */
import type { TaskAttachmentScope } from "./task-attachment-types";
import { TaskUploadError, type TaskUploadHandle } from "./task-upload-client";

export const TASK_UPLOAD_CONCURRENCY = 3;

export type TaskUploadStatus = "queued" | "uploading" | "done" | "error" | "canceled";
export type TaskUploadItem = {
  id: string;
  file: File;
  scope: TaskAttachmentScope;
  status: TaskUploadStatus;
  progress: number;
  error: string | null;
};

export type TaskUploadHandlers<T> = {
  start: (item: TaskUploadItem, onProgress: (percent: number) => void) => TaskUploadHandle<T>;
  onDone: (item: TaskUploadItem, result: T) => void;
};

export type TaskUploadQueue<T = unknown> = {
  /** 接上怎么上传、传完交给谁；组件每次渲染后换成最新的 */
  connect: (handlers: TaskUploadHandlers<T>) => void;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => readonly TaskUploadItem[];
  enqueue: (files: readonly File[], scope: TaskAttachmentScope) => string[];
  cancel: (id: string) => void;
  retry: (id: string) => void;
  /** 从列表移除；还在传的先中断 */
  dismiss: (id: string) => void;
  /** 移除已完成和已取消的，失败的留着等重试 */
  clearFinished: () => void;
  /** 中断并清空，之后仍可继续使用 */
  reset: () => void;
};

export function createTaskUploadQueue<T>(): TaskUploadQueue<T> {
  let handlers: TaskUploadHandlers<T> | null = null;
  let items: readonly TaskUploadItem[] = [];
  let nextId = 0;
  /** 正在传的请求。迟到的结果和进度靠它辨认：句柄已不在这里就作废 */
  const running = new Map<string, TaskUploadHandle<T>>();
  const listeners = new Set<() => void>();

  const set = (next: readonly TaskUploadItem[]) => {
    items = next;
    listeners.forEach((listener) => listener());
  };
  const patch = (id: string, change: Partial<TaskUploadItem>) => set(items.map((item) => (item.id === id ? { ...item, ...change } : item)));

  const stop = (id: string) => {
    const handle = running.get(id);
    running.delete(id);
    handle?.abort();
  };

  const run = (item: TaskUploadItem, { start }: TaskUploadHandlers<T>) => {
    const current = () => running.get(item.id) === handle;
    const handle: TaskUploadHandle<T> = start(item, (progress) => {
      if (current()) patch(item.id, { progress });
    });
    running.set(item.id, handle);
    patch(item.id, { status: "uploading", progress: 0, error: null });
    handle.promise.then(
      (result) => {
        if (!current()) return;
        running.delete(item.id);
        // 先交出结果再改状态：等队列空闲的一方（评论的发送按钮）放行时，链接已经插好
        handlers?.onDone(item, result);
        patch(item.id, { status: "done", progress: 100 });
        pump();
      },
      (e: unknown) => {
        if (!current()) return;
        running.delete(item.id);
        const canceled = e instanceof TaskUploadError && e.code === "canceled";
        patch(item.id, canceled ? { status: "canceled" } : { status: "error", error: e instanceof Error ? e.message : "上传失败，请稍后重试" });
        pump();
      },
    );
  };

  const pump = () => {
    for (const item of items) {
      if (!handlers || running.size >= TASK_UPLOAD_CONCURRENCY) return;
      if (item.status === "queued") run(item, handlers);
    }
  };

  return {
    connect: (next) => {
      handlers = next;
    },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getSnapshot: () => items,
    enqueue: (files, scope) => {
      const added = files.map((file): TaskUploadItem => ({ id: `upload-${++nextId}`, file, scope, status: "queued", progress: 0, error: null }));
      set([...items, ...added]);
      pump();
      return added.map((item) => item.id);
    },
    cancel: (id) => {
      const item = items.find((it) => it.id === id);
      if (item?.status !== "queued" && item?.status !== "uploading") return;
      stop(id);
      patch(id, { status: "canceled" });
      pump();
    },
    retry: (id) => {
      const item = items.find((it) => it.id === id);
      if (item?.status !== "error" && item?.status !== "canceled") return;
      patch(id, { status: "queued", progress: 0, error: null });
      pump();
    },
    dismiss: (id) => {
      stop(id);
      set(items.filter((item) => item.id !== id));
      pump();
    },
    clearFinished: () => set(items.filter((item) => item.status !== "done" && item.status !== "canceled")),
    reset: () => {
      const ids = [...running.keys()];
      set([]);
      ids.forEach(stop);
    },
  };
}
