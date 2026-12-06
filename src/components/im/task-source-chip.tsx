"use client";

/**
 * 任务的「来源对话」胶囊：会话成员看到「💬 会话名 · 发送人」并可一键回跳到原消息（话题消息带 thread 参数）；
 * 不在会话里的人只看到「来自你不在其中的对话」，原消息撤回时提示「原消息已撤回」。
 * 任务表格里按需批量解析（约 50ms 聚合一次，单次最多 100 个任务），任务详情由服务端直接给出解析结果。
 */
import { useEffect, useState } from "react";
import Link from "next/link";
import { LockKeyhole, MessageSquareText, Undo2 } from "lucide-react";
import { cn } from "@/lib/utils";
import type { TaskSourceInfo } from "@/lib/im/types";
import { resolveTaskSourcesAction } from "@/app/(app)/messages/task-actions";

const cache = new Map<string, TaskSourceInfo | "loading">();
const queue = new Set<string>();
const waiters = new Map<string, Set<() => void>>();
let timer: ReturnType<typeof setTimeout> | null = null;

function notify(ids: Iterable<string>) {
  for (const id of ids) {
    for (const w of waiters.get(id) ?? []) w();
  }
}

function flush() {
  timer = null;
  const batch = [...queue].slice(0, 100);
  for (const id of batch) queue.delete(id);
  if (!batch.length) return;
  void resolveTaskSourcesAction(batch)
    .then((r) => {
      for (const id of batch) {
        const info = r.ok ? r.data[id] : undefined;
        if (info) cache.set(id, info);
        else cache.delete(id);
      }
    })
    .catch(() => {
      for (const id of batch) cache.delete(id);
    })
    .finally(() => {
      notify(batch);
      if (queue.size) timer = setTimeout(flush, 50);
    });
}

/** 让某个任务的来源信息下次重新解析（来源消息撤回、可见性变化等） */
export function invalidateTaskSource(taskId: string) {
  if (!cache.has(taskId)) return;
  cache.delete(taskId);
  notify([taskId]);
}

export function useTaskSource(taskId: string): TaskSourceInfo | null | undefined {
  const [, bump] = useState(0);
  useEffect(() => {
    if (!cache.has(taskId)) {
      cache.set(taskId, "loading");
      queue.add(taskId);
      if (!timer) timer = setTimeout(flush, 50);
    }
    const fn = () => bump((n) => n + 1);
    let set = waiters.get(taskId);
    if (!set) {
      set = new Set();
      waiters.set(taskId, set);
    }
    set.add(fn);
    return () => {
      set!.delete(fn);
    };
  }, [taskId]);
  const v = cache.get(taskId);
  if (v === undefined) return null;
  return v === "loading" ? undefined : v;
}

const CHIP = "inline-flex max-w-full min-w-0 items-center gap-1 rounded border px-1.5 py-0.5 text-xs leading-5";

/** 按解析结果渲染来源胶囊（不发请求） */
export function TaskSourceView({ info, className }: { info: TaskSourceInfo; className?: string }) {
  switch (info.state) {
    case "none":
      return null;
    case "outsider":
      return (
        <span className={cn(CHIP, "cursor-default border-line bg-hover/60 text-ink-3", className)} data-task-source="outsider" title="任务来自一个你不在其中的会话">
          <LockKeyhole className="size-3 shrink-0" />
          <span className="truncate">来自你不在其中的对话</span>
        </span>
      );
    case "recalled":
      return (
        <Link
          href={info.href}
          onClick={(e) => e.stopPropagation()}
          className={cn(CHIP, "border-line text-ink-3 hover:border-accent hover:text-accent", className)}
          data-task-source="recalled"
          title={`回到「${info.conversationName}」`}
        >
          <Undo2 className="size-3 shrink-0" />
          <span className="truncate">原消息已撤回</span>
        </Link>
      );
    case "ok":
      return (
        <Link
          href={info.href}
          onClick={(e) => e.stopPropagation()}
          className={cn(CHIP, "border-line text-ink-2 hover:border-accent hover:text-accent", className)}
          data-task-source="ok"
          title="回到来源对话中的原消息"
        >
          <MessageSquareText className="size-3 shrink-0" />
          <span className="truncate">
            {info.conversationName}
            {info.senderName ? ` · ${info.senderName}` : ""}
          </span>
        </Link>
      );
  }
}

/** 任务表格「消息来源」列：按查看者批量解析后渲染 */
export function TaskSourceChip({ taskId, className }: { taskId: string; className?: string }) {
  const info = useTaskSource(taskId);
  if (info === undefined) return <span className={cn("inline-block h-5 w-24 animate-pulse rounded bg-hover", className)} />;
  if (!info) return null;
  return <TaskSourceView info={info} className={className} />;
}
