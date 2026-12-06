"use client";

import { useMemo, useRef, useState, type FormEvent } from "react";
import { ExternalLink, Globe, Link2, Pin, PinOff, Plus, RotateCw, Trash2, X } from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import type { BrowserTab } from "@/lib/browser/store-core";
import { extractHostWithPort, normalizeUserUrlInput } from "@/lib/browser/url";
import { openInSystemBrowser } from "@/lib/desktop-bridge";
import { cn } from "@/lib/utils";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/menu";
import { useBrowser } from "./browser-store";
import { WebFavicon } from "./web-favicon";

/** 左侧主导航栏「网页」分区：固定网页书签 + 动态打开网页标签 + `+` 新建网址浮层 */
export function RailWebSection({ expanded = false }: { expanded?: boolean }) {
  const browser = useBrowser();
  const [addOpen, setAddOpen] = useState(false);
  const [urlInput, setUrlInput] = useState("");
  const [inputErr, setInputErr] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const orderedTabs = useMemo(() => {
    const list = browser?.tabs ?? [];
    const pinned = list.filter((t) => t.pinned);
    const temp = list.filter((t) => !t.pinned);
    return [...pinned, ...temp];
  }, [browser?.tabs]);

  if (!browser) return null;

  const tempTabsCount = orderedTabs.filter((t) => !t.pinned).length;

  const submitNewUrl = (e: FormEvent) => {
    e.preventDefault();
    const normalized = normalizeUserUrlInput(urlInput);
    if (!normalized) {
      setInputErr("请输入有效网址，例如 github.com 或 192.168.124.220:3000");
      return;
    }
    setInputErr(null);
    setUrlInput("");
    setAddOpen(false);
    browser.openUrl(normalized);
  };

  const renderTab = (tab: BrowserTab) => {
    const active = browser.activeTabId === tab.id;
    const host = extractHostWithPort(tab.url);
    const otherTempCount = orderedTabs.filter((t) => !t.pinned && t.id !== tab.id).length;

    return (
      <ContextMenuArea
        key={tab.id}
        asChild
        getItems={() => [
          {
            key: "reload",
            label: "刷新此网页",
            icon: <RotateCw />,
            onSelect: () => {
              browser.activateTab(tab.id);
              browser.reloadTab(tab.id);
            },
          },
          {
            key: "pin",
            label: tab.pinned ? "取消固定" : "固定到侧边栏",
            icon: tab.pinned ? <PinOff /> : <Pin />,
            onSelect: () => void browser.togglePinTab(tab.id),
          },
          {
            key: "copy-url",
            label: "复制网址",
            icon: <Link2 />,
            onSelect: () => void copyWithToast(tab.url, "已复制网址", { label: "网页网址" }),
          },
          {
            key: "open-external",
            label: "在系统浏览器打开",
            icon: <ExternalLink />,
            onSelect: () => openInSystemBrowser(tab.url),
          },
          { kind: "separator", key: "sep-close" },
          {
            key: "close",
            label: "关闭标签页",
            icon: <X />,
            hidden: tab.pinned,
            onSelect: () => browser.closeTab(tab.id),
          },
          {
            key: "close-others",
            label: "关闭其他网页标签",
            icon: <X />,
            disabled: otherTempCount === 0,
            onSelect: () => browser.closeOtherTabs(tab.id),
          },
          {
            key: "close-all-temp",
            label: "关闭全部临时网页标签",
            icon: <Trash2 />,
            danger: true,
            disabled: tempTabsCount === 0,
            onSelect: () => browser.closeAllTemporaryTabs(),
          },
        ]}
      >
        <div
          className="group/web relative w-full"
          title={`${tab.title} · ${host}${tab.pinned ? "（已固定）" : ""}`}
          data-rail-web-tab={tab.id}
          data-web-url={tab.url}
          data-web-pinned={tab.pinned ? "1" : "0"}
          data-web-active={active ? "1" : "0"}
        >
          {/* 激活态左侧高亮指示条 */}
          {active && (
            <span
              aria-hidden
              className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-accent"
            />
          )}

          {expanded ? (
            <button
              type="button"
              onClick={() => browser.activateTab(tab.id)}
              className={cn(
                "flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors",
                active ? "bg-active text-ink font-medium" : "text-ink-2 hover:bg-hover hover:text-ink",
                tab.sleeping && !active && "opacity-75",
              )}
            >
              <span className="relative flex size-5 shrink-0 items-center justify-center">
                <WebFavicon url={tab.url} faviconUrl={tab.faviconUrl} size={18} />
                {tab.loading && (
                  <span className="absolute -inset-0.5 rounded border border-accent/60 animate-pulse" aria-hidden />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate text-[12.5px]">{tab.title}</span>
              {tab.pinned && <Pin className="size-3 shrink-0 text-ink-3" aria-label="已固定" />}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => browser.activateTab(tab.id)}
              className="flex w-full flex-col items-center gap-0.5 py-1"
            >
              <span
                className={cn(
                  "relative flex size-9 items-center justify-center rounded-lg transition-colors",
                  active ? "bg-active ring-1 ring-accent/30" : "hover:bg-hover",
                  tab.sleeping && !active && "opacity-75",
                )}
              >
                <WebFavicon url={tab.url} faviconUrl={tab.faviconUrl} size={20} />
                {tab.loading && (
                  <span
                    className="absolute inset-0 rounded-lg ring-2 ring-accent/50 animate-pulse"
                    aria-hidden
                  />
                )}
                {tab.pinned && (
                  <span
                    className="absolute -bottom-0.5 -right-0.5 flex size-3.5 items-center justify-center rounded-full bg-white text-accent ring-1 ring-line"
                    aria-label="已固定"
                  >
                    <Pin className="size-2" />
                  </span>
                )}
              </span>
              <span
                className={cn(
                  "max-w-full truncate px-0.5 text-[11px] leading-tight",
                  active ? "font-medium text-ink" : "text-ink-2",
                )}
              >
                {tab.title}
              </span>
            </button>
          )}

          {/* 固定书签不显示临时悬浮关闭 ×，通过右键取消固定 */}
          {!tab.pinned && (
            <button
              type="button"
              aria-label={`关闭网页「${tab.title}」`}
              title="关闭标签页"
              onClick={(e) => {
                e.stopPropagation();
                browser.closeTab(tab.id);
              }}
              className={cn(
                "absolute hidden items-center justify-center rounded-full bg-white text-ink-3 shadow-sm ring-1 ring-line hover:text-ink group-hover/web:flex [&>svg]:size-3",
                expanded ? "right-1.5 top-1/2 size-5 -translate-y-1/2" : "right-1 top-0.5 size-4",
              )}
              data-rail-web-close={tab.id}
            >
              <X />
            </button>
          )}
        </div>
      </ContextMenuArea>
    );
  };

  return (
    <div className="w-full" data-rail-web-section>
      <div className={cn("my-1.5 flex items-center", expanded ? "justify-between px-2" : "flex-col gap-1")}>
        {expanded ? (
          <span className="text-[11px] font-medium text-ink-3">打开的网页</span>
        ) : (
          <div className="h-px w-8 bg-line" />
        )}
      </div>

      <div className="flex w-full flex-col items-center gap-0.5">{orderedTabs.map(renderTab)}</div>

      {/* `+` 打开网页浮层按钮 */}
      <Popover
        open={addOpen}
        onOpenChange={(v) => {
          setAddOpen(v);
          setInputErr(null);
          if (v) {
            requestAnimationFrame(() => inputRef.current?.focus());
          }
        }}
      >
        <PopoverTrigger asChild>
          {expanded ? (
            <button
              type="button"
              className="mt-0.5 flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-[12.5px] text-ink-3 transition-colors hover:bg-hover hover:text-ink"
              title="在内置浏览器中打开新网址"
              aria-label="打开新网页"
              data-rail-web-add
            >
              <span className="flex size-5 items-center justify-center rounded border border-dashed border-line-strong">
                <Plus className="size-3.5" />
              </span>
              <span className="truncate">打开网页…</span>
            </button>
          ) : (
            <button
              type="button"
              className="mt-0.5 flex w-full flex-col items-center gap-0.5 py-1 text-ink-3 transition-colors hover:text-ink"
              title="打开新网页（输入网址或内网地址）"
              aria-label="打开新网页"
              data-rail-web-add
            >
              <span className="flex size-8 items-center justify-center rounded-lg border border-dashed border-line-strong hover:border-accent/50 hover:bg-hover">
                <Plus className="size-4" />
              </span>
              <span className="text-[10px] leading-tight">网页</span>
            </button>
          )}
        </PopoverTrigger>
        <PopoverContent side="right" align="end" sideOffset={8} className="w-80 p-3">
          <form onSubmit={submitNewUrl} className="space-y-2" data-rail-web-add-form>
            <div className="flex items-center gap-1.5 text-xs font-medium text-ink">
              <Globe className="size-3.5 text-accent" />
              <span>在 OA 内置浏览器中打开网页</span>
            </div>
            <div className="flex items-center gap-1.5">
              <input
                ref={inputRef}
                type="text"
                value={urlInput}
                onChange={(e) => {
                  setUrlInput(e.target.value);
                  if (inputErr) setInputErr(null);
                }}
                placeholder="如 github.com 或 192.168.124.220:3000"
                className="h-8 min-w-0 flex-1 rounded-md border border-line-strong bg-white px-2.5 text-xs text-ink outline-none placeholder:text-ink-3 focus:border-accent"
                data-rail-web-add-input
              />
              <button
                type="submit"
                className="h-8 shrink-0 rounded-md bg-accent px-3 text-xs font-medium text-white hover:bg-accent-hover"
                data-rail-web-add-submit
              >
                打开
              </button>
            </div>
            {inputErr ? (
              <p className="text-[11px] text-danger">{inputErr}</p>
            ) : (
              <p className="text-[11px] text-ink-3">支持直接输入域名或内网 IP:端口，自动补全 http(s)://。</p>
            )}
          </form>
        </PopoverContent>
      </Popover>
    </div>
  );
}
