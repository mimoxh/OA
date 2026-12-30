"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Globe, Link2, Search, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { controlRowClass } from "@/components/ui/input";
import { DocKindIcon, useDocSummary } from "@/components/docs/doc-peek-panel";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/menu";
import { docHref, normalizeLinkInput, parseLinkValue } from "@/lib/base/core/doc-link";
import { cn } from "@/lib/utils";

type Hit = { id: string; title: string; icon: string; space: string };

const INPUT = "h-[34px] w-full rounded-[7px] border border-line-strong bg-canvas px-2 text-sm outline-none focus:border-accent focus:ring-[3px] focus:ring-accent/15";

/** 搜索结果的一行：格式图标按查看者权限水合（与单元格里的胶囊共用缓存），加载完成前先用搜索接口给的图标 */
function HitRow({ hit, active, onHover, onPick }: { hit: Hit; active: boolean; onHover: () => void; onPick: () => void }) {
  const summary = useDocSummary(hit.id);
  return (
    <button
      type="button"
      role="option"
      aria-selected={active}
      data-doc-picker-hit={hit.id}
      onMouseEnter={onHover}
      onClick={onPick}
      className={cn("flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left", active && "bg-hover")}
    >
      <span className="flex size-5 shrink-0 items-center justify-center">
        {summary.status === "ok" ? <DocKindIcon doc={summary} /> : <span className="text-[15px] leading-none">{hit.icon}</span>}
      </span>
      <span className="min-w-0 flex-1 truncate text-sm text-ink">{summary.status === "ok" ? summary.title : hit.title}</span>
      <span className="max-w-[45%] shrink-0 truncate text-xs text-ink-3">{hit.space}</span>
    </button>
  );
}

/**
 * 链接字段的二合一选择器：上半部分搜索并点选有权访问的云文档 / 上传文件（默认列出最近更新的），
 * 下半部分手填或粘贴任意网址。粘贴本站的文档地址会自动变成云文档智能链接（/docs/<id>）。
 */
export function DocPicker({ value, onChange, onClose }: { value?: string | null; onChange: (value: string) => void; onClose?: () => void }) {
  const current = parseLinkValue(value);
  const [q, setQ] = useState("");
  const [url, setUrl] = useState(current.kind === "url" ? current.href : current.kind === "text" ? current.text : "");
  const [urlError, setUrlError] = useState("");
  const [hits, setHits] = useState<Hit[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [index, setIndex] = useState(0);

  // 在搜索框里粘贴了网址：直接当链接用，不去搜索
  const pasted = /^(?:https?:\/\/|\/docs\/)/i.test(q.trim()) ? normalizeLinkInput(q) : null;

  useEffect(() => {
    if (pasted) return;
    const ctrl = new AbortController();
    const t = setTimeout(
      () => {
        fetch(`/api/docs/search?${new URLSearchParams({ q: q.trim() })}`, { signal: ctrl.signal })
          .then(async (r) => {
            const d = (await r.json().catch(() => null)) as { results?: Hit[] } | null;
            setHits(d?.results ?? []);
            setFailed(!r.ok);
            setIndex(0);
          })
          .catch((e: unknown) => {
            if (e instanceof DOMException && e.name === "AbortError") return;
            setHits([]);
            setFailed(true);
          });
      },
      q.trim() ? 200 : 0,
    );
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [q, pasted]);

  const commit = (next: string) => {
    onChange(next);
    onClose?.();
  };
  const pick = (hit: Hit) => commit(docHref(hit.id));
  const submitUrl = () => {
    const next = normalizeLinkInput(url);
    if (next === null || next === "") {
      setUrlError(next === null ? "请输入有效的网址，例如 https://example.com" : "请先填写网址");
      return;
    }
    commit(next);
  };

  const list = pasted ? [] : (hits ?? []);
  return (
    <div className="flex w-full flex-col" data-doc-picker>
      <div className="p-2 pb-1">
        <label className="relative block">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-4 -translate-y-1/2 text-ink-3" />
          <input
            autoFocus
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setIndex((i) => Math.min(i + 1, list.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setIndex((i) => Math.max(i - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                if (pasted) commit(pasted);
                else if (list[index]) pick(list[index]);
              }
            }}
            placeholder="搜索云文档、上传的文件、多维表格…"
            aria-label="搜索云文档"
            className={cn(INPUT, "pl-8")}
            data-doc-picker-search
          />
        </label>
      </div>
      <div className="max-h-[260px] min-h-[72px] overflow-y-auto px-2" role="listbox" aria-label="云文档">
        {pasted ? (
          <button type="button" onClick={() => commit(pasted)} className="flex w-full items-center gap-2 rounded-md bg-hover px-2 py-1.5 text-left" data-doc-picker-pasted>
            <Link2 className="size-4 shrink-0 text-accent" />
            <span className="min-w-0 flex-1 truncate text-sm text-ink">{parseLinkValue(pasted).kind === "doc" ? "使用这篇云文档" : "使用这个网址"}</span>
            <span className="max-w-[55%] shrink-0 truncate text-xs text-ink-3">{pasted}</span>
          </button>
        ) : (
          <>
            {!q.trim() && list.length > 0 && <div className="px-2 pb-1 pt-0.5 text-xs text-ink-3">最近更新</div>}
            {hits === null && <div className="py-5 text-center text-sm text-ink-3">加载中…</div>}
            {hits?.length === 0 && <div className="py-5 text-center text-sm text-ink-3">{failed ? "无法搜索云文档（没有文档权限或网络异常）" : q.trim() ? "没有找到文档" : "还没有可以访问的文档"}</div>}
            {list.map((h, i) => (
              <HitRow key={h.id} hit={h} active={i === index} onHover={() => setIndex(i)} onPick={() => pick(h)} />
            ))}
          </>
        )}
      </div>
      <form
        className="mt-1 border-t border-line p-2"
        onSubmit={(e) => {
          e.preventDefault();
          e.stopPropagation();
          submitUrl();
        }}
      >
        <div className="mb-1 flex items-center gap-1 text-xs text-ink-3">
          <Globe className="size-3.5" />
          或填写 / 粘贴网址
        </div>
        <div className={controlRowClass}>
          <input
            value={url}
            onChange={(e) => {
              setUrl(e.target.value);
              setUrlError("");
            }}
            placeholder="https://..."
            aria-label="网址"
            aria-invalid={!!urlError}
            inputMode="url"
            className={cn(INPUT, urlError && "border-danger focus:border-danger focus:ring-danger/15")}
            data-doc-picker-url
          />
          <Button type="submit" variant="primary" data-doc-picker-submit>
            确定
          </Button>
        </div>
        {urlError && <div className="mt-1 text-xs text-danger">{urlError}</div>}
        {current.kind !== "empty" && (
          <button type="button" onClick={() => commit("")} className="mt-2 inline-flex items-center gap-1 rounded px-1 py-0.5 text-xs text-ink-3 hover:bg-hover hover:text-danger" data-doc-picker-clear>
            <Trash2 className="size-3.5" />
            清除当前链接
          </button>
        )}
      </form>
    </div>
  );
}

/** 把选择器挂在某个元素（单元格内容）旁边的弹层 */
export function DocPickerPopover({
  open,
  onOpenChange,
  value,
  onChange,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  value?: string | null;
  onChange: (value: string) => void;
  children: ReactNode;
}) {
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor asChild>{children}</PopoverAnchor>
      {open && (
        <PopoverContent className="w-[min(360px,calc(100vw-16px))] p-0" collisionPadding={8} onClick={(e) => e.stopPropagation()} onDoubleClick={(e) => e.stopPropagation()}>
          <DocPicker value={value} onChange={onChange} onClose={() => onOpenChange(false)} />
        </PopoverContent>
      )}
    </Popover>
  );
}
