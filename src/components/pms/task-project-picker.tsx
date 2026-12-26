"use client";

/**
 * 「所属项目」选择器：默认「不关联项目（独立任务）」，可下拉搜索当前用户能在其中建任务的项目。
 * 项目列表按需加载（listTaskProjectsAction）并在本页内缓存；转任务对话框、新建独立任务、任务详情的移入 / 移出项目共用。
 */
import { useEffect, useMemo, useState } from "react";
import { Check, ChevronDown, FolderKanban, Loader2, Search, UserRoundCheck } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import { listTaskProjectsAction } from "@/app/(app)/messages/task-actions";

export type TaskProjectOption = { id: string; name: string; code: string; icon: string; canManage?: boolean };

/** 所选项目的负责人指派 / 成员管理权（canManage）：随项目列表异步水合；null 表示独立任务或尚未加载 */
export function useTaskProjectCanManage(projectId: string | null, hint?: boolean): boolean | null {
  const [loaded, setLoaded] = useState<{ projectId: string | null; canManage: boolean | null }>({ projectId: null, canManage: null });
  useEffect(() => {
    if (!projectId || hint !== undefined) return;
    let alive = true;
    loadTaskProjects()
      .then((list) => {
        if (!alive) return;
        const found = list.find((p) => p.id === projectId);
        setLoaded({ projectId, canManage: found ? found.canManage !== false : null });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [projectId, hint]);
  if (!projectId) return null;
  if (hint !== undefined) return hint;
  return loaded.projectId === projectId ? loaded.canManage : null;
}

let cache: Promise<TaskProjectOption[]> | null = null;

/** 可写项目列表（页面内缓存一次；失败后下次重试） */
export function loadTaskProjects(): Promise<TaskProjectOption[]> {
  cache ??= listTaskProjectsAction().then((r) => {
    if (!r.ok) {
      cache = null;
      throw new Error(r.error);
    }
    return r.data;
  });
  return cache;
}

export const STANDALONE_OPTION_LABEL = "不关联项目（独立任务）";

export function TaskProjectSelect({
  value,
  onChange,
  disabled,
  current,
  className,
}: {
  /** 选中的项目 id；null 为独立任务 */
  value: string | null;
  onChange: (projectId: string | null, project: TaskProjectOption | null) => void;
  disabled?: boolean;
  /** 列表还没加载时用来显示当前项目名 */
  current?: TaskProjectOption | null;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [projects, setProjects] = useState<TaskProjectOption[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");

  useEffect(() => {
    if (!open || projects) return;
    let alive = true;
    loadTaskProjects()
      .then((list) => alive && setProjects(list))
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : "加载项目失败"));
    return () => {
      alive = false;
    };
  }, [open, projects]);

  const selected = value ? (projects?.find((p) => p.id === value) ?? (current?.id === value ? current : null)) : null;
  const filtered = useMemo(() => {
    const k = q.trim().toLowerCase();
    const list = projects ?? [];
    return k ? list.filter((p) => p.name.toLowerCase().includes(k) || p.code.toLowerCase().includes(k)) : list;
  }, [projects, q]);

  const pick = (p: TaskProjectOption | null) => {
    setOpen(false);
    setQ("");
    if ((p?.id ?? null) !== value) onChange(p?.id ?? null, p);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          data-task-project-select={value ?? "standalone"}
          className={cn(
            "flex h-8 w-full min-w-0 items-center gap-1.5 rounded-md border border-line-strong bg-canvas px-2.5 text-left text-sm text-ink transition-shadow focus:border-accent focus:outline-none focus:ring-[3px] focus:ring-accent/15 disabled:bg-sidebar disabled:text-ink-2 pointer-coarse:h-10",
            className,
          )}
        >
          {selected ? (
            <>
              <span className="shrink-0">{selected.icon}</span>
              <span className="truncate">{selected.name}</span>
              <span className="shrink-0 font-mono text-xs text-ink-3">{selected.code}</span>
            </>
          ) : value ? (
            <span className="truncate text-ink-2">已选项目</span>
          ) : (
            <>
              <UserRoundCheck className="size-3.5 shrink-0 text-ink-3" />
              <span className="truncate">{STANDALONE_OPTION_LABEL}</span>
            </>
          )}
          <ChevronDown className="ml-auto size-3.5 shrink-0 text-ink-3" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-72 max-w-[calc(100vw-2rem)] p-1.5">
        <div className="relative mb-1">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            placeholder="搜索项目名称或编号…"
            className="h-8 w-full rounded border border-line-strong pl-7 pr-2 text-[13px] placeholder:text-ink-3 focus:border-accent focus:outline-none"
          />
        </div>
        <div className="max-h-64 overflow-y-auto">
          <button
            type="button"
            onClick={() => pick(null)}
            className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] hover:bg-hover pointer-coarse:py-2.5"
          >
            <UserRoundCheck className="size-4 shrink-0 text-ink-3" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-ink">{STANDALONE_OPTION_LABEL}</span>
              <span className="block truncate text-[11px] text-ink-3">编号为 TSK-*，默认仅参与人可见</span>
            </span>
            {!value && <Check className="size-3.5 shrink-0 text-accent" />}
          </button>
          <div className="my-1 border-t border-line" />
          {error ? (
            <div className="py-3 text-center text-xs text-danger">{error}</div>
          ) : !projects ? (
            <div className="flex items-center justify-center gap-1.5 py-3 text-xs text-ink-3">
              <Loader2 className="size-3.5 animate-spin" />
              加载项目…
            </div>
          ) : filtered.length === 0 ? (
            <div className="py-3 text-center text-xs text-ink-3">{projects.length ? "没有匹配的项目" : "你还不是任何项目的成员"}</div>
          ) : (
            filtered.map((p) => (
              <button
                key={p.id}
                type="button"
                onClick={() => pick(p)}
                className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-left text-[13px] hover:bg-hover pointer-coarse:py-2.5"
              >
                <span className="shrink-0">{p.icon || <FolderKanban className="size-4 text-ink-3" />}</span>
                <span className="min-w-0 flex-1 truncate text-ink">{p.name}</span>
                <span className="shrink-0 font-mono text-[11px] text-ink-3">{p.code}</span>
                {p.id === value && <Check className="size-3.5 shrink-0 text-accent" />}
              </button>
            ))
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}
