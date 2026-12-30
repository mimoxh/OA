"use client";

/**
 * `#任务` 选择器与文本内任务号实时预览（调用 GET /api/orca/task-picker，仅返回当前用户可见的 OA 任务）。
 */
import { useEffect, useRef, useState } from "react";
import { Check, Hash, Loader2, Search, X } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export type PickedTaskItem = {
  id: string;
  code: string;
  title: string;
  status: string;
  priority?: string;
  projectId: string | null;
  projectCode?: string | null;
  assigneeName: string | null;
  href?: string;
};

const TASK_STATUS_DOT: Record<string, "gray" | "blue" | "purple" | "green"> = {
  TODO: "gray",
  IN_PROGRESS: "blue",
  REVIEW: "purple",
  DONE: "green",
};

const TASK_CODE_EXTRACT_RE = /(?<![A-Za-z0-9-])([A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)*-\d{1,9})(?![A-Za-z0-9-])/g;

/** 监听正文输入，实时识别粘贴/键入的 OA 任务号并通过 task-picker?codes= 验权预览。 */
export function useDetectedTaskMentions(
  text: string,
  projectId: string | null | undefined,
  excludedIds: readonly string[],
): PickedTaskItem[] {
  const [detectedState, setDetectedState] = useState<{ key: string; items: PickedTaskItem[] }>({
    key: "",
    items: [],
  });
  const lastQueryRef = useRef("");

  const codes: string[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(TASK_CODE_EXTRACT_RE)) {
    const c = m[1].toUpperCase();
    if (!seen.has(c)) {
      seen.add(c);
      codes.push(c);
      if (codes.length >= 10) break;
    }
  }
  const codesJoined = codes.join(",");
  const queryKey = codesJoined ? `${projectId ?? ""}|${codesJoined}` : "";

  useEffect(() => {
    if (!queryKey) {
      lastQueryRef.current = "";
      return;
    }
    if (queryKey === lastQueryRef.current) return;

    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      try {
        const sp = new URLSearchParams();
        sp.set("codes", codesJoined);
        if (projectId) sp.set("projectId", projectId);
        const r = await fetch(`/api/orca/task-picker?${sp.toString()}`, {
          cache: "no-store",
          signal: ctrl.signal,
        });
        if (!r.ok) return;
        const d = (await r.json()) as { tasks?: PickedTaskItem[] };
        if (ctrl.signal.aborted) return;
        lastQueryRef.current = queryKey;
        setDetectedState({ key: queryKey, items: Array.isArray(d.tasks) ? d.tasks : [] });
      } catch {
        // ignore abort / network error
      }
    }, 300);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [queryKey, codesJoined, projectId]);

  if (!queryKey || detectedState.key !== queryKey) return [];
  const exSet = new Set(excludedIds);
  return detectedState.items.filter((t) => !exSet.has(t.id));
}

export function TaskPickerPopover({
  open,
  onClose,
  projectId,
  selected,
  onToggle,
  max = 5,
}: {
  open: boolean;
  onClose: () => void;
  projectId?: string | null;
  selected: PickedTaskItem[];
  onToggle: (task: PickedTaskItem) => void;
  max?: number;
}) {
  const [q, setQ] = useState("");
  const [items, setItems] = useState<PickedTaskItem[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    const timer = setTimeout(async () => {
      setLoading(true);
      try {
        const sp = new URLSearchParams();
        if (projectId) sp.set("projectId", projectId);
        if (q.trim()) sp.set("q", q.trim());
        sp.set("limit", "20");
        const r = await fetch(`/api/orca/task-picker?${sp.toString()}`, {
          cache: "no-store",
          signal: ctrl.signal,
        });
        if (!r.ok) return;
        const d = (await r.json()) as { tasks?: PickedTaskItem[] };
        if (!ctrl.signal.aborted) setItems(Array.isArray(d.tasks) ? d.tasks : []);
      } catch {
        // ignore
      } finally {
        if (!ctrl.signal.aborted) setLoading(false);
      }
    }, 180);

    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [open, projectId, q]);

  if (!open) return null;

  const selectedIds = new Set(selected.map((s) => s.id));
  const atLimit = selected.length >= max;

  return (
    <div
      className="rounded-[9px] border border-line-strong bg-canvas shadow-pop"
      data-orca-task-picker
    >
      <div className="flex items-center gap-2 border-b border-line px-2.5 py-2">
        <Search className="size-3.5 shrink-0 text-ink-4" />
        <Input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索任务编号或标题…"
          data-form-ignore
          className="h-7 border-0 bg-transparent px-0 text-[12.5px] shadow-none focus-visible:ring-0"
          autoFocus
          data-orca-task-picker-input
        />
        <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-4">
          {selected.length}/{max}
        </span>
        <button
          type="button"
          onClick={onClose}
          className="oa-row-hover rounded p-0.5 text-ink-3 hover:text-ink"
          aria-label="关闭任务选择器"
        >
          <X className="size-3.5" />
        </button>
      </div>

      <div className="max-h-52 divide-y divide-line overflow-y-auto">
        {loading && items.length === 0 && (
          <div className="flex items-center gap-2 px-3 py-4 text-[12px] text-ink-4">
            <Loader2 className="size-3.5 animate-spin" />
            正在检索可见 OA 任务…
          </div>
        )}
        {!loading && items.length === 0 && (
          <div className="px-3 py-5 text-center text-[12px] text-ink-4">
            没有匹配的可见任务
          </div>
        )}
        {items.map((t) => {
          const picked = selectedIds.has(t.id);
          const disabled = !picked && atLimit;
          return (
            <button
              key={t.id}
              type="button"
              disabled={disabled}
              onClick={() => onToggle(t)}
              data-orca-task-picker-option={t.code}
              className={cn(
                "oa-row-hover flex w-full items-center gap-2 px-3 py-2 text-left text-[12.5px]",
                picked && "bg-active",
                disabled && "cursor-not-allowed opacity-50",
              )}
            >
              <Dot color={TASK_STATUS_DOT[t.status] ?? "gray"} />
              <span className="shrink-0 font-mono text-[11.5px] tabular-nums text-ink-3">{t.code}</span>
              <span className="min-w-0 flex-1 truncate text-ink">{t.title}</span>
              {t.assigneeName && (
                <span className="hidden shrink-0 text-[11.5px] text-ink-4 sm:inline">{t.assigneeName}</span>
              )}
              {picked && <Check className="size-3.5 shrink-0 text-ink" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}

export function TaskChip({
  task,
  detected = false,
  onRemove,
}: {
  task: PickedTaskItem;
  detected?: boolean;
  onRemove: () => void;
}) {
  return (
    <span
      className={cn(
        "inline-flex max-w-full items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[11.5px]",
        detected
          ? "border-dashed border-line-strong bg-panel-soft text-ink-2"
          : "border-line bg-panel-soft text-ink",
      )}
      title={detected ? `自动识别：${task.code} ${task.title}` : `${task.code} ${task.title}`}
      data-orca-task-chip={task.code}
    >
      <Hash className="size-3 shrink-0 text-ink-4" />
      <span className="shrink-0 font-mono tabular-nums">{task.code}</span>
      <span className="max-w-[140px] truncate text-ink-3">{task.title}</span>
      <button
        type="button"
        onClick={onRemove}
        className="ml-0.5 rounded p-0.5 text-ink-4 hover:text-ink"
        aria-label={`移除 ${task.code}`}
      >
        <X className="size-2.5" />
      </button>
    </span>
  );
}
