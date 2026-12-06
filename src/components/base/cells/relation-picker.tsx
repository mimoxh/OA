"use client";

/**
 * Base 表关联字段的下拉选择器：目标行不随表结构下发，输入关键字后按需搜索（client.searchRelationTargets）。
 * 单值关联（如任务的「所属项目」）点选即替换、可一键清空；多值关联逐个勾选 / 取消。
 */
import { useEffect, useState } from "react";
import { Check, Loader2, Plus, Search, X } from "lucide-react";
import { cn } from "@/lib/utils";
import type { FieldDefinition } from "@/lib/base/core/types";
import type { RelationTarget } from "../lib/table-client";
import { relationClear, relationToggle, type RelationChange } from "../lib/relation-picker";

export function ServerRelationPicker({
  field,
  linked,
  search,
  emptyLabel,
  onChange,
}: {
  field: FieldDefinition;
  linked: { id: string; title: string; icon: string | null }[];
  search: (q: string) => Promise<RelationTarget[]>;
  /** 清空按钮的文字（如「不关联项目（独立任务）」） */
  emptyLabel?: string | null;
  onChange: (change: RelationChange, close: boolean) => void;
}) {
  const [q, setQ] = useState("");
  const [result, setResult] = useState<{ q: string; items: RelationTarget[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const single = field.relation?.limit === "one";
  const linkedIds = linked.map((x) => x.id);
  const needle = q.trim();

  useEffect(() => {
    let alive = true;
    const timer = setTimeout(
      () => {
        search(needle)
          .then((items) => {
            if (!alive) return;
            setResult({ q: needle, items });
            setError(null);
          })
          .catch((e: unknown) => {
            if (alive) setError(e instanceof Error ? e.message : "加载失败");
          });
      },
      needle ? 200 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [needle, search]);

  const loading = !error && result?.q !== needle;
  const items = result?.items ?? [];

  return (
    <div className="w-72 max-w-[calc(100vw-2rem)] p-2" data-relation-picker={field.id}>
      <div className="mb-1.5 flex items-center justify-between gap-2 text-[11px] text-ink-3">
        <span className="truncate">选择{field.name}</span>
        {!single && <span className="shrink-0">{linked.length} 已选</span>}
      </div>
      {linked.length > 0 && (
        <div className="mb-1.5 flex flex-wrap gap-1 border-b border-line pb-1.5">
          {linked.map((item) => (
            <span key={item.id} className="inline-flex max-w-full items-center gap-1 rounded bg-accent-soft/70 px-1.5 py-0.5 text-xs text-accent">
              {item.icon && <span className="shrink-0">{item.icon}</span>}
              <span className="truncate">{item.title || "无标题"}</span>
              <button
                type="button"
                aria-label={`移除 ${item.title}`}
                onClick={() => onChange({ add: [], remove: [item.id] }, single)}
                className="shrink-0 rounded text-accent/70 hover:text-rose-600"
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
        </div>
      )}
      <div className="relative mb-1.5">
        <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
        <input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索名称或编号…"
          className="h-8 w-full rounded border border-line pl-7 pr-2 text-xs outline-none focus:border-accent pointer-coarse:h-10 pointer-coarse:text-sm"
        />
      </div>
      <div className="max-h-56 space-y-0.5 overflow-y-auto">
        {error ? (
          <div className="py-3 text-center text-xs text-danger">{error}</div>
        ) : loading && !items.length ? (
          <div className="flex items-center justify-center gap-1.5 py-3 text-xs text-ink-3">
            <Loader2 className="size-3.5 animate-spin" />
            加载中…
          </div>
        ) : items.length === 0 ? (
          <div className="py-3 text-center text-xs text-ink-3">没有匹配的记录</div>
        ) : (
          items.map((t) => {
            const active = linkedIds.includes(t.id);
            return (
              <button
                key={t.id}
                type="button"
                data-relation-option={t.id}
                onClick={() => onChange(relationToggle(field, linkedIds, t.id), single)}
                className={cn(
                  "flex w-full items-center gap-1.5 rounded px-2 py-1.5 text-left text-xs hover:bg-hover pointer-coarse:py-2.5 pointer-coarse:text-sm",
                  active && "bg-accent-soft/40",
                )}
              >
                <span className="shrink-0">{t.icon || "📄"}</span>
                <span className="min-w-0 flex-1 truncate text-ink">{t.title || "无标题"}</span>
                {active ? <Check className="size-3.5 shrink-0 text-accent" /> : !single && <Plus className="size-3 shrink-0 text-ink-3" />}
              </button>
            );
          })
        )}
      </div>
      {linked.length > 0 && (
        <button
          type="button"
          onClick={() => onChange(relationClear(linkedIds), true)}
          className="mt-1 w-full rounded border-t border-line px-2 py-1.5 text-left text-xs text-ink-3 hover:bg-hover hover:text-ink"
        >
          {emptyLabel ? `清空（${emptyLabel}）` : "清空关联"}
        </button>
      )}
    </div>
  );
}
