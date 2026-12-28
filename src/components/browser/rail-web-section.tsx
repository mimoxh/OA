"use client";

import { ExternalLink, Link2, RotateCw, Trash2, X } from "lucide-react";
import { copyWithToast } from "@/lib/clipboard";
import type { BrowserTab } from "@/lib/browser/store-core";
import { extractHostWithPort } from "@/lib/browser/url";
import { openInSystemBrowser } from "@/lib/desktop-bridge";
import { cn } from "@/lib/utils";
import type { ActionMenuItem } from "@/components/ui/action-menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { useBrowser, type BrowserContextValue } from "./browser-store";
import { WebFavicon } from "./web-favicon";

/** 构造左侧栏临时网页标签的右键菜单项（无固定书签项，支持单关 / 关闭其他 / 关闭全部） */
export function buildRailWebTabMenuItems(
  browser: Pick<BrowserContextValue, "activateTab" | "reloadTab" | "closeTab" | "closeOtherTabs" | "closeAllTabs">,
  tab: BrowserTab,
  totalTabs: number,
): ActionMenuItem[] {
  return [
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
      onSelect: () => browser.closeTab(tab.id),
    },
    {
      key: "close-others",
      label: "关闭其他网页标签",
      icon: <X />,
      disabled: totalTabs <= 1,
      onSelect: () => browser.closeOtherTabs(tab.id),
    },
    {
      key: "close-all",
      label: "关闭全部网页标签",
      icon: <Trash2 />,
      danger: true,
      disabled: totalTabs === 0,
      onSelect: () => browser.closeAllTabs(),
    },
  ];
}

/** 左侧主导航栏「网页」分区：仅在存在临时打开网页标签时渲染，无打开网页时完全隐身零残留 */
export function RailWebSection({ expanded = false }: { expanded?: boolean }) {
  const browser = useBrowser();
  const tabs = browser?.tabs ?? [];

  if (!browser || tabs.length === 0) return null;

  const renderTab = (tab: BrowserTab) => {
    const active = browser.activeTabId === tab.id;
    const host = extractHostWithPort(tab.url);

    return (
      <ContextMenuArea
        key={tab.id}
        asChild
        getItems={() => buildRailWebTabMenuItems(browser, tab, tabs.length)}
      >
        <div
          className="group/web relative w-full"
          title={`${tab.title} · ${host}`}
          data-rail-web-tab={tab.id}
          data-web-url={tab.url}
          data-web-active={active ? "1" : "0"}
        >
          {/* 激活态左侧高亮指示条 */}
          {active && (
            <span
              aria-hidden
              className="absolute left-0 top-1/2 h-5 w-[3px] -translate-y-1/2 rounded-r-full bg-ink-2"
            />
          )}

          {expanded ? (
            <button
              type="button"
              onClick={() => browser.activateTab(tab.id)}
              className={cn(
                "flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-left transition-colors duration-instant",
                active ? "border border-line bg-active font-semibold text-ink shadow-[var(--keycap-rim),var(--keycap-shadow)]" : "border border-transparent text-ink-2 hover:bg-hover hover:text-ink",
                tab.sleeping && !active && "opacity-75",
              )}
            >
              <span className="relative flex size-5 shrink-0 items-center justify-center">
                <WebFavicon url={tab.url} faviconUrl={tab.faviconUrl} size={18} />
                {tab.loading && (
                  <span className="absolute -inset-0.5 rounded border border-ink/40 animate-pulse" aria-hidden />
                )}
              </span>
              <span className="min-w-0 flex-1 truncate text-[14.5px]">{tab.title}</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => browser.activateTab(tab.id)}
              className="flex w-full flex-col items-center gap-1 py-1"
            >
              <span
                className={cn(
                  "relative flex h-[34px] w-[42px] items-center justify-center rounded-[9px] transition-colors duration-instant",
                  active ? "border border-line bg-active shadow-[var(--keycap-rim),var(--keycap-shadow)]" : "hover:bg-hover",
                  tab.sleeping && !active && "opacity-75",
                )}
              >
                <WebFavicon url={tab.url} faviconUrl={tab.faviconUrl} size={20} />
                {tab.loading && (
                  <span
                    className="absolute inset-0 rounded-[9px] ring-2 ring-ink/30 animate-pulse"
                    aria-hidden
                  />
                )}
              </span>
              <span
                className={cn(
                  "max-w-full truncate px-0.5 text-[12px] leading-tight",
                  active ? "font-semibold text-ink" : "font-medium text-ink-3",
                )}
              >
                {tab.title}
              </span>
            </button>
          )}

          <button
            type="button"
            aria-label={`关闭网页「${tab.title}」`}
            title="关闭标签页"
            onClick={(e) => {
              e.stopPropagation();
              browser.closeTab(tab.id);
            }}
            className={cn(
              "absolute hidden items-center justify-center rounded-full oa-btn-keycap text-ink-3 shadow-sm ring-1 ring-line hover:text-ink group-hover/web:flex focus-visible:flex [&>svg]:size-3",
              expanded ? "right-1.5 top-1/2 size-5 -translate-y-1/2" : "right-1 top-0.5 size-4",
            )}
            data-rail-web-close={tab.id}
          >
            <X />
          </button>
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

      <div className="flex w-full flex-col items-center gap-0.5">{tabs.map(renderTab)}</div>
    </div>
  );
}
