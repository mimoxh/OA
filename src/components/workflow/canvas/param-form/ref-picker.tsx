"use client";

import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, FileText, FolderKanban, Plus, X } from "lucide-react";
import { describeParamOptionsAction, listParamOptionsAction } from "@/app/(app)/studio/workflows/param-actions";
import { Avatar } from "@/components/ui/avatar";
import { Button, IconButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import type { RefEntity, RefOption } from "@/lib/workflow/editor/param-fields";
import { useEditor } from "../context";

const NOUN: Record<RefEntity, string> = { user: "人员", project: "项目", document: "文档" };
const SEARCH_DELAY_MS = 200;

/** 编号 → 名称。null：已删除或无权查看，两者不区分；没有这一项：还没查到 */
export type RefNames = { get: (id: string) => RefOption | null | undefined; failed: boolean; remember: (option: RefOption) => void };

export function useRefNames(entity: RefEntity | null, ids: readonly string[]): RefNames {
  const { workflowId } = useEditor();
  const [known, setKnown] = useState<ReadonlyMap<string, RefOption | null>>(new Map());
  const [failed, setFailed] = useState(false);
  // 手写的长文本不会是编号
  const wanted = JSON.stringify(ids.filter((id) => !known.has(id) && id.length <= 100));
  useEffect(() => {
    const ids = JSON.parse(wanted) as string[];
    if (!entity || !ids.length) return;
    let stale = false;
    describeParamOptionsAction({ workflowId, entity, ids })
      .then((r) => {
        if (stale) return;
        setFailed(!r.ok);
        if (r.ok) setKnown((prev) => new Map([...prev, ...ids.map((id) => [id, r.data.find((o) => o.id === id) ?? null] as const)]));
      })
      .catch(() => !stale && setFailed(true));
    return () => {
      stale = true;
    };
  }, [workflowId, entity, wanted]);
  return { get: (id) => known.get(id), failed, remember: (option) => setKnown((prev) => new Map(prev).set(option.id, option)) };
}

function RefIcon({ entity, option }: { entity: RefEntity; option: RefOption }) {
  if (entity === "user") return <Avatar name={option.name} color={option.avatarColor} size={18} />;
  const Icon = entity === "project" ? FolderKanban : FileText;
  return <Icon className="size-4 shrink-0 text-ink-3" />;
}

function RefName({ entity, id, names }: { entity: RefEntity; id: string; names: RefNames }) {
  const option = names.get(id);
  if (option)
    return (
      <>
        <RefIcon entity={entity} option={option} />
        <span className="min-w-0 flex-1 truncate text-ink">{option.name}</span>
      </>
    );
  if (option === undefined) return <span className="min-w-0 flex-1 truncate text-ink-3">{names.failed ? "名称读取失败" : "正在读取…"}</span>;
  return (
    <span className="min-w-0 flex-1 truncate text-ink-3" title="已删除，或你无权查看" data-ref-unavailable>
      不可用
    </span>
  );
}

type Loaded = { items: RefOption[]; page: number; hasMore: boolean };

function RefList({ entity, selected, onPick }: { entity: RefEntity; selected: readonly string[]; onPick: (option: RefOption) => void }) {
  const { workflowId } = useEditor();
  const [q, setQ] = useState("");
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  /** 只采用最后一次请求的结果 */
  const latest = useRef(0);
  const load = async (query: string, page: number, before: RefOption[]) => {
    const request = ++latest.current;
    setLoading(true);
    const r = await listParamOptionsAction({ workflowId, entity, q: query, page }).catch(() => ({ ok: false as const, error: "网络错误，请重试" }));
    if (request !== latest.current) return;
    setLoading(false);
    setError(r.ok ? "" : r.error);
    // 翻页之间数据可能变动，去掉重复的
    if (r.ok) setLoaded({ items: [...before, ...r.data.items.filter((o) => !before.some((x) => x.id === o.id))], page, hasMore: r.data.hasMore });
  };
  const first = useRef(load);
  useEffect(() => {
    first.current = load;
  });
  useEffect(() => {
    const timer = setTimeout(() => void first.current(q, 0, []), q ? SEARCH_DELAY_MS : 0);
    return () => clearTimeout(timer);
  }, [q]);
  return (
    <>
      <Input type="search" autoFocus maxLength={100} value={q} placeholder={`搜索${NOUN[entity]}`} aria-label={`搜索${NOUN[entity]}`} onChange={(e) => setQ(e.target.value)} />
      <div className="mt-1 max-h-64 overflow-y-auto" data-ref-list={entity}>
        {loaded?.items.map((o) => (
          <button
            key={o.id}
            type="button"
            aria-pressed={selected.includes(o.id)}
            onClick={() => onPick(o)}
            className="oa-row-hover flex w-full items-center gap-2 rounded-[6px] px-2 py-1.5 text-left focus-visible:outline-2 focus-visible:outline-ink/35"
          >
            <RefIcon entity={entity} option={o} />
            <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{o.name}</span>
            {o.detail && <span className={cn("max-w-[45%] shrink-0 truncate text-[12px] text-ink-3", entity === "project" && "font-mono")}>{o.detail}</span>}
            {selected.includes(o.id) && <Check className="size-3.5 shrink-0 text-ink-2" />}
          </button>
        ))}
        {error ? (
          <p className="px-2 py-3 text-[13px] text-tag-red-ink">{error}</p>
        ) : !loaded ? (
          <p className="px-2 py-3 text-[13px] text-ink-3">正在读取…</p>
        ) : (
          !loaded.items.length && <p className="px-2 py-3 text-[13px] text-ink-3">{q ? `没有匹配的${NOUN[entity]}` : `没有你能查看的${NOUN[entity]}`}</p>
        )}
        {loaded?.hasMore && (
          <Button variant="ghost" size="xs" className="mt-1 w-full" loading={loading} onClick={() => void load(q, loaded.page + 1, loaded.items)}>
            加载更多
          </Button>
        )}
      </div>
    </>
  );
}

type PickerProps = { entity: RefEntity; label: string; names: RefNames; controlProps: Record<string, unknown>; invalid: boolean };

const TRIGGER =
  "flex h-[34px] w-full items-center gap-2 rounded-[7px] border border-line-strong bg-canvas px-2.5 text-left text-sm transition-shadow focus:border-accent focus:outline-none focus:ring-[3px] focus:ring-accent/15 disabled:bg-sidebar";

export function RefSelect({ entity, label, names, controlProps, invalid, value, onChange }: PickerProps & { value: string; onChange: (id: string) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex items-center gap-1">
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button type="button" {...controlProps} className={cn(TRIGGER, "min-w-0 flex-1", invalid && "border-danger")}>
            {value ? <RefName entity={entity} id={value} names={names} /> : <span className="flex-1 text-ink-3">选择{NOUN[entity]}</span>}
            <ChevronDown className="size-3.5 shrink-0 text-ink-3" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-72 p-1.5">
          <RefList
            entity={entity}
            selected={value ? [value] : []}
            onPick={(o) => {
              names.remember(o);
              onChange(o.id);
              setOpen(false);
            }}
          />
        </PopoverContent>
      </Popover>
      {value && (
        <IconButton title="清除" aria-label={`清除「${label}」`} onClick={() => onChange("")}>
          <X className="size-3.5" />
        </IconButton>
      )}
    </div>
  );
}

export function RefMultiSelect({ entity, label, names, controlProps, invalid, value, onChange }: PickerProps & { value: readonly string[]; onChange: (ids: string[]) => void }) {
  return (
    <div>
      {value.length > 0 && (
        <ul className="mb-1 divide-y divide-line border-y border-line text-[13px]" aria-label={`已选的${NOUN[entity]}`}>
          {value.map((id, i) => (
            <li key={`${id}:${i}`} className="flex items-center gap-2 py-1">
              <RefName entity={entity} id={id} names={names} />
              <IconButton title="移除" aria-label={`移除 ${names.get(id)?.name ?? "不可用的一项"}`} onClick={() => onChange(value.filter((_, j) => j !== i))}>
                <X className="size-3.5" />
              </IconButton>
            </li>
          ))}
        </ul>
      )}
      <Popover>
        <PopoverTrigger asChild>
          <Button {...controlProps} aria-label={`为「${label}」添加${NOUN[entity]}`} className={cn(invalid && "border-danger")}>
            <Plus className="size-3.5" />
            添加{NOUN[entity]}
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-72 p-1.5">
          <RefList
            entity={entity}
            selected={value}
            onPick={(o) => {
              names.remember(o);
              onChange(value.includes(o.id) ? value.filter((x) => x !== o.id) : [...value, o.id]);
            }}
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}
