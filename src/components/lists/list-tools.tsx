"use client";

import { useState, type DragEvent } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { ArrowDown, ArrowUp, Columns3, Download, GripVertical, RotateCcw } from "lucide-react";
import { toast } from "sonner";
import { createPrefsQueue } from "@/components/base/lib/prefs-queue";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { cloneColumnPrefs, columnPrefsOf, type ColumnPrefs } from "@/lib/lists/column-prefs";
import type { ColumnState, ListId } from "@/lib/lists/define";
import { cn } from "@/lib/utils";

const failure = async (res: Response, fallback: string) => {
  const body = (await res.json().catch(() => null)) as { error?: string } | null;
  return new Error(body?.error ?? fallback);
};

/** 列表右上角的「列设置」与「导出 CSV」。columns 是服务端按本人权限与设置排好的列，导出的就是其中正在显示的 */
export function ListTools({ listId, columns, canExport }: { listId: ListId; columns: ColumnState[]; canExport: boolean }) {
  return (
    <div className="flex shrink-0 items-center gap-2">
      <ColumnSettings listId={listId} columns={columns} />
      {canExport && <ExportButton listId={listId} columns={columns} />}
    </div>
  );
}

const moveButton = "oa-btn-ghost inline-flex size-7 shrink-0 items-center justify-center rounded-[7px] text-ink-3 disabled:opacity-35 pointer-coarse:size-10";

function ColumnSettings({ listId, columns }: { listId: ListId; columns: ColumnState[] }) {
  const router = useRouter();
  // 本地改动先生效，服务端确认并刷新后换回 columns
  const [draft, setDraft] = useState<ColumnState[] | null>(null);
  const [seen, setSeen] = useState(columns);
  const [saving, setSaving] = useState(false);
  const [dragging, setDragging] = useState<string | null>(null);
  const [over, setOver] = useState<string | null>(null);
  if (seen !== columns) {
    setSeen(columns);
    if (!saving) setDraft(null);
  }
  const [queue] = useState(() =>
    createPrefsQueue<ColumnPrefs>({
      empty: () => ({ order: [], hidden: [] }),
      clone: cloneColumnPrefs,
      writer: async ({ prefs, reset }) => {
        const url = `/api/lists/${listId}/prefs`;
        const res = await fetch(url, reset ? { method: "DELETE" } : { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(prefs) });
        if (!res.ok) throw await failure(res, "保存列设置失败");
        return prefs;
      },
      onConfirmed: (_saved, { final }) => {
        if (!final) return;
        setSaving(false);
        router.refresh();
      },
      onFailure: (error) => {
        setSaving(false);
        setDraft(null);
        toast.error(error instanceof Error ? error.message : "保存列设置失败");
        router.refresh();
      },
    }),
  );

  const list = draft ?? columns;
  const save = (next: ColumnState[]) => {
    setDraft(next);
    setSaving(true);
    queue.enqueue({ prefs: columnPrefsOf(next) });
  };
  const move = (id: string, to: number) => {
    const from = list.findIndex((c) => c.id === id);
    if (from < 0 || to < 0 || to >= list.length || from === to) return;
    const next = [...list];
    next.splice(to, 0, ...next.splice(from, 1));
    save(next);
  };
  const reset = () => {
    setSaving(true);
    queue.enqueue({ prefs: { order: [], hidden: [] }, reset: true });
  };
  const drop = (e: DragEvent, to: number) => {
    e.preventDefault();
    if (dragging) move(dragging, to);
    setDragging(null);
    setOver(null);
  };

  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button className="max-md:hidden">
          <Columns3 className="size-3.5" />
          列设置
        </Button>
      </PopoverTrigger>
      <PopoverContent align="end" sideOffset={8} collisionPadding={16} aria-label="列设置" className="w-[320px] overflow-hidden p-0">
        <div className="border-b border-line px-3 py-2.5">
          <div className="text-[13px] font-medium text-ink">列设置</div>
          <div className="text-xs text-ink-3">只影响自己，导出也按这里的列和顺序</div>
        </div>
        <ul className="max-h-[min(52vh,440px)] overflow-y-auto p-1.5">
          {list.map((c, i) => (
            <li
              key={c.id}
              data-column={c.id}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.effectAllowed = "move";
                e.dataTransfer.setData("text/plain", c.id);
                setDragging(c.id);
              }}
              onDragOver={(e) => {
                if (!dragging) return;
                e.preventDefault();
                setOver(c.id);
              }}
              onDrop={(e) => drop(e, i)}
              onDragEnd={() => {
                setDragging(null);
                setOver(null);
              }}
              className={cn(
                "flex items-center gap-1.5 rounded-[7px] border border-transparent pl-1 pr-0.5 hover:bg-hover",
                dragging === c.id && "opacity-40",
                over === c.id && dragging !== c.id && "border-line-strong bg-hover",
              )}
            >
              <GripVertical className="size-3.5 shrink-0 cursor-grab text-ink-4" aria-hidden />
              <label className="flex min-w-0 flex-1 items-center gap-2 py-1.5">
                <input
                  type="checkbox"
                  checked={c.visible}
                  disabled={c.locked}
                  onChange={(e) => save(list.map((x) => (x.id === c.id ? { ...x, visible: e.target.checked } : x)))}
                  className="size-3.5 shrink-0 accent-accent"
                />
                <span className="truncate text-[13px] text-ink">{c.name}</span>
                {c.locked && <span className="shrink-0 text-xs text-ink-3">固定显示</span>}
              </label>
              {/* 到头的按钮只标 aria-disabled：用键盘连续移动时焦点不会丢 */}
              <button type="button" aria-label={`上移「${c.name}」`} aria-disabled={i === 0} onClick={() => move(c.id, i - 1)} className={cn(moveButton, i === 0 && "opacity-35")}>
                <ArrowUp className="size-3.5" />
              </button>
              <button
                type="button"
                aria-label={`下移「${c.name}」`}
                aria-disabled={i === list.length - 1}
                onClick={() => move(c.id, i + 1)}
                className={cn(moveButton, i === list.length - 1 && "opacity-35")}
              >
                <ArrowDown className="size-3.5" />
              </button>
            </li>
          ))}
        </ul>
        <div className="flex items-center justify-between border-t border-line py-1.5 pl-3 pr-1.5 text-xs text-ink-3">
          <span aria-live="polite">
            显示 <span className="font-mono">{list.filter((c) => c.visible).length}/{list.length}</span> 列
          </span>
          <Button variant="ghost" onClick={reset}>
            <RotateCcw className="size-3.5" />
            恢复默认
          </Button>
        </div>
      </PopoverContent>
    </Popover>
  );
}

function ExportButton({ listId, columns }: { listId: ListId; columns: ColumnState[] }) {
  const filters = useSearchParams();
  const [pending, setPending] = useState(false);

  // 先检查再下载：下载走真实地址（安卓客户端不能下载页面里生成的文件），而真实地址出错时浏览器只会报下载失败
  const download = async () => {
    setPending(true);
    try {
      const params = new URLSearchParams(filters.toString());
      params.set("cols", columns.filter((c) => c.visible).map((c) => c.id).join(","));
      const url = `/api/lists/${listId}/export`;
      const res = await fetch(`${url}?${params}&check=1`);
      if (!res.ok) throw await failure(res, "导出失败");
      const a = document.createElement("a");
      a.href = `${url}?${params}`;
      a.download = "";
      document.body.appendChild(a);
      a.click();
      a.remove();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "导出失败");
    } finally {
      setPending(false);
    }
  };

  return (
    <Button loading={pending} onClick={download}>
      {!pending && <Download className="size-3.5" />}
      导出 CSV
    </Button>
  );
}
