"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CalendarClock, LockKeyhole, Paperclip, Play, CheckCircle2, UserRound } from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { updateSpotlightCoords } from "@/components/ui/spotlight";
import { useAction } from "@/components/ui/use-action";
import { FormatBadge } from "@/components/docs/upload-dialog";
import { DocKindIcon } from "@/components/docs/doc-peek-panel";
import { subscribeRealtime } from "@/components/realtime/provider";
import { REF_LABEL } from "@/lib/im/biz-meta";
import type { RefPreview, RefType } from "@/lib/im/types";
import type { UploadFamily } from "@/lib/docs/upload-formats";
import { isOverdue } from "@/lib/pms/utils";
import { isBaseChangedEvent, isRefChangedEvent } from "@/lib/realtime/events";
import { cn } from "@/lib/utils";
import { setTaskStatusFromCardAction } from "@/app/(app)/messages/task-actions";
import { cardWidth } from "./card-width";

// 引用预览缓存 + 批量请求（~50ms 聚合，单次最多 20 条）
const cache = new Map<string, RefPreview | "loading">();
const queue = new Map<string, { type: RefType; id: string }>();
const waiters = new Map<string, Set<() => void>>();
let timer: ReturnType<typeof setTimeout> | null = null;

function key(r: { type: RefType; id: string }) {
  return `${r.type}:${r.id}`;
}

function notify(k: string) {
  for (const w of waiters.get(k) ?? []) w();
}

function flush() {
  timer = null;
  const batch = [...queue.values()].slice(0, 20);
  for (const k of [...queue.keys()].slice(0, 20)) queue.delete(k);
  if (!batch.length) return;
  void fetch("/api/im/refs", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refs: batch }),
  })
    .then((r) => (r.ok ? r.json() : Promise.reject()))
    .then((d: { previews: RefPreview[] }) => {
      const byKey = new Map(d.previews.map((p) => [key(p), p]));
      for (const ref of batch) {
        cache.set(key(ref), byKey.get(key(ref)) ?? ({ ...ref, ok: false, reason: "not_found" } as RefPreview));
      }
    })
    .catch(() => {
      for (const ref of batch) cache.delete(key(ref));
    })
    .finally(() => {
      for (const ref of batch) {
        notify(key(ref));
        waiters.delete(key(ref));
      }
      if (queue.size) timer = setTimeout(flush, 50);
    });
}

/** 被引用对象变化（ref.changed / 任务行 base.changed）：正在显示的卡片保留旧内容并重新解析，未显示的直接丢弃缓存 */
export function refetchRefPreview(ref: { type: RefType; id: string }) {
  const k = key(ref);
  if (!cache.has(k)) return;
  if (!waiters.get(k)?.size) {
    cache.delete(k);
    return;
  }
  queue.set(k, ref);
  if (!timer) timer = setTimeout(flush, 50);
}

/** 操作结果已带最新卡片数据时直接写入缓存（实时事件到达前先刷新） */
export function setRefPreview(preview: RefPreview) {
  const k = key(preview);
  cache.set(k, preview);
  notify(k);
}

let realtimeInstalled = false;
function installRealtime() {
  if (realtimeInstalled || typeof window === "undefined") return;
  realtimeInstalled = true;
  subscribeRealtime((e) => {
    if (isRefChangedEvent(e)) {
      const type = (e.ref.type === "doc" ? "document" : e.ref.type) as RefType;
      refetchRefPreview({ type, id: e.ref.id });
    } else if (isBaseChangedEvent(e) && e.tableKind === "base" && e.tableRef === "pms.task") {
      for (const id of e.rowIds) refetchRefPreview({ type: "task", id });
    }
  });
}

export function useRefPreview(r: { type: RefType; id: string }): RefPreview | null | undefined {
  const k = key(r);
  const [, bump] = useState(0);
  useEffect(() => {
    installRealtime();
    if (!cache.has(k)) {
      cache.set(k, "loading");
      queue.set(k, r);
      if (!timer) timer = setTimeout(flush, 50);
    }
    // 无论是否新入队都要挂 waiter：StrictMode 下首轮 cleanup 会清掉首次注册的回调
    const fn = () => bump((n) => n + 1);
    let w = waiters.get(k);
    if (!w) {
      w = new Set();
      waiters.set(k, w);
    }
    w.add(fn);
    return () => {
      w!.delete(fn);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [k]);
  const v = cache.get(k);
  return v === "loading" ? undefined : (v ?? null);
}

const STATUS_DOT: Record<string, string> = {
  blue: "bg-[var(--dot-blue)]",
  green: "bg-[var(--dot-teal)]",
  red: "bg-[var(--dot-red)]",
  orange: "bg-[var(--dot-amber)]",
  purple: "bg-[var(--dot-violet)]",
  gray: "bg-[var(--dot-gray)]",
};

function Forbidden({ text = "无权限查看该内容", fluid }: { text?: string; fluid?: boolean }) {
  return (
    <div className={cn("mt-1 flex items-center gap-1.5 rounded-md border border-line bg-sidebar px-2.5 py-2 text-xs text-ink-3", cardWidth(fluid))}>
      <LockKeyhole className="size-3.5" />
      {text}
    </div>
  );
}

/**
 * 交互式任务卡片：编号徽标、标题、状态胶囊、负责人、截止日、最新交付物徽标；有编辑权的成员可直接「开始处理 / 标记完成」，
 * 改完后服务端广播 ref.changed，会话里所有人的卡片按各自权限即时刷新。看不到任务的人只看到无权限提示，不泄露标题。
 */
export function TaskRefCard({ taskId, fluid = false }: { taskId: string; fluid?: boolean }) {
  const p = useRefPreview({ type: "task", id: taskId });
  const router = useRouter();
  const { run, pending } = useAction();
  const width = cardWidth(fluid);
  if (p === undefined) return <div className={cn("mt-1 h-24 animate-pulse rounded-lg bg-hover", width)} />;
  if (!p || !p.ok) {
    if (p?.reason === "forbidden") return <Forbidden text="无权限查看该任务" fluid={fluid} />;
    return <div className={cn("mt-1 rounded-md border border-dashed border-line px-2.5 py-2 text-xs text-ink-3", width)}>任务已删除或不存在</div>;
  }
  const t = p.task;
  const act = (status: "IN_PROGRESS" | "DONE") =>
    run(() => setTaskStatusFromCardAction({ taskId, status }), {
      refresh: false,
      success: status === "DONE" ? "已标记完成" : "已开始处理",
      onSuccess: (d) => {
        if (d.preview) setRefPreview(d.preview);
      },
    });
  const open = () => router.push(p.href);
  const overdue = t ? isOverdue(t.dueDate, t.status) : false;

  return (
    <div
      role="link"
      tabIndex={0}
      data-task-card={taskId}
      onPointerMove={updateSpotlightCoords}
      onClick={open}
      onKeyDown={(e) => {
        if (e.key === "Enter") open();
      }}
      className={cn(
        "oa-spotlight mt-1 block cursor-pointer overflow-hidden rounded-[10px] border border-line bg-canvas text-left shadow-card",
        width,
      )}
    >
      <div className="p-3">
        <div className="flex items-center gap-2">
          <span className="shrink-0 font-mono text-[11.5px] font-medium tabular-nums text-ink-3" data-task-card-code>
            {t?.code ?? REF_LABEL.task}
          </span>
          <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-4">{t?.projectName ?? "独立任务"}</span>
          {p.status && (
            <span className="inline-flex shrink-0 items-center gap-1.5 text-[11.5px] font-medium text-ink-2">
              <span className={cn("size-[7px] rounded-full", STATUS_DOT[p.status.color] ?? STATUS_DOT.gray)} aria-hidden />
              {p.status.label}
            </span>
          )}
        </div>
        <div className={cn("mt-1.5 line-clamp-2 break-words text-[14.5px] font-semibold leading-snug text-ink", t?.status === "DONE" && "text-ink-3 line-through decoration-ink-4")}>{p.title}</div>
        {t && (
          <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12px] text-ink-2">
            <span className="inline-flex min-w-0 items-center gap-1.5">
              {t.assignee ? (
                <>
                  <Avatar name={t.assignee.name} color={t.assignee.avatarColor} size={17} />
                  <span className="truncate">{t.assignee.name}</span>
                </>
              ) : (
                <>
                  <UserRound className="size-3.5 text-ink-4" />
                  <span className="text-ink-4">未指派</span>
                </>
              )}
            </span>
            {t.dueDate && (
              <span className={cn("inline-flex items-center gap-1 font-mono tabular-nums", overdue ? "font-medium text-danger" : "text-ink-3")}>
                <CalendarClock className="size-3.5" />
                {t.dueDate}
              </span>
            )}
            {t.deliverable && (
              <span className="inline-flex min-w-0 items-center gap-1 font-mono text-ink-3" title={`${t.deliverable.fileName}（共 ${t.deliverable.totalVersions} 版）`} data-task-card-deliverable>
                <Paperclip className="size-3.5 shrink-0 text-ink-4" />
                <span className="shrink-0 tabular-nums">{t.deliverable.versionLabel}</span>
              </span>
            )}
          </div>
        )}
        {t?.canEdit && t.status !== "DONE" && (
          <div className="mt-2.5 flex items-center gap-2 border-t border-line pt-2.5" onClick={(e) => e.stopPropagation()}>
            {t.status === "TODO" && (
              <button
                type="button"
                disabled={pending}
                onClick={() => act("IN_PROGRESS")}
                className="oa-btn-keycap inline-flex h-[30px] flex-1 items-center justify-center gap-1 rounded-[7px] px-2.5 text-[12.5px] font-medium text-ink disabled:opacity-50 pointer-coarse:h-10 pointer-coarse:text-sm"
              >
                <Play className="size-3.5" />
                开始处理
              </button>
            )}
            <button
              type="button"
              disabled={pending}
              onClick={() => act("DONE")}
              className="oa-btn-frosted inline-flex h-[30px] flex-1 items-center justify-center gap-1 rounded-[7px] px-2.5 text-[12.5px] font-medium disabled:opacity-50 pointer-coarse:h-10 pointer-coarse:text-sm"
            >
              <CheckCircle2 className="size-3.5" />
              标记完成
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

/** 单条业务引用卡片：ok → 可点击预览；forbidden → 灰条；not_found → 不渲染；任务引用渲染为交互式任务卡片 */
export function RefPreviewCard({ r, mine }: { r: { type: RefType; id: string }; mine?: boolean }) {
  const p = useRefPreview(r);
  if (r.type === "task") return <TaskRefCard taskId={r.id} />;
  if (p === undefined) {
    return <div className={cn("mt-1 h-10 animate-pulse rounded-md", cardWidth(), mine ? "bg-canvas/40" : "bg-hover")} />;
  }
  if (!p || !p.ok) {
    if (p?.reason === "forbidden") return <Forbidden />;
    return null;
  }
  const docIcon =
    p.type === "document" && p.docKind ? (
      <DocKindIcon
        doc={{
          kind: p.docKind,
          icon: p.icon ?? null,
          fileMeta: p.file ? { fileName: p.file.fileName, mimeType: p.file.mimeType, size: 0, fileExt: p.file.ext, previewUrl: "", downloadUrl: "" } : undefined,
        }}
        className="mt-0.5"
      />
    ) : null;
  return (
    <Link
      href={p.href}
      onPointerMove={updateSpotlightCoords}
      className={cn("oa-spotlight mt-1 block rounded-[9px] border border-line bg-canvas p-2.5 shadow-card", cardWidth())}
    >
      <div className="flex items-start gap-2">
        {docIcon ?? (p.icon && <span className="mt-0.5 text-base leading-none">{p.icon}</span>)}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="min-w-0 flex-1 truncate text-[13.5px] font-medium text-ink">{p.title}</span>
            {p.file ? (
              <FormatBadge family={p.file.family as UploadFamily} label={p.file.badge} />
            ) : p.status ? (
              <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium text-ink-2">
                <span className={cn("size-[7px] rounded-full", STATUS_DOT[p.status.color] ?? STATUS_DOT.gray)} aria-hidden />
                {p.status.label}
              </span>
            ) : (
              <span className="shrink-0 rounded-[4px] border border-line bg-panel-soft px-1.5 py-0.5 text-[10.5px] text-ink-3">
                {p.docKind === "database" ? "多维表格" : p.docKind === "whiteboard" ? "白板" : REF_LABEL[p.type]}
              </span>
            )}
          </div>
          {p.subtitle && <div className="mt-0.5 truncate text-xs text-ink-2">{p.subtitle}</div>}
          {!!p.fields?.length && (
            <div className="mt-1.5 grid grid-cols-2 gap-x-3 gap-y-0.5">
              {p.fields.slice(0, 3).map((f, i) => (
                <div key={i} className="truncate text-xs text-ink-2">
                  <span className="text-ink-3">{f.label}：</span>
                  {f.value}
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </Link>
  );
}
