"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { usePathname } from "next/navigation";
import { Check, ChevronDown, Search, X } from "lucide-react";
import { openCommandPalette } from "@/components/shell/command-palette";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "@/components/ui/menu";
import { cn } from "@/lib/utils";
import { registerSearchScope, resetSearch, searchesPage, setSearchGlobal, setSearchQuery, useSearchState, type SearchScope } from "./topbar-search-store";
import { trackSearchWidth } from "./topbar-search-width";

const DesktopShellContext = createContext(false);

/** 应用外壳：桌面客户端的窗口顶栏已有搜索框，页面顶栏据此不再放第二条；换页面时清掉关键词 */
export function DesktopShell({ desktop, children }: { desktop: boolean; children: ReactNode }) {
  const pathname = usePathname();
  useEffect(() => resetSearch, [pathname]);
  return <DesktopShellContext value={desktop}>{children}</DesktopShellContext>;
}

/**
 * 常驻搜索框。有页面范围时左侧显示范围胶囊，输入即过滤当前页面；全局范围下回车打开 ⌘K 面板并带入关键词。
 * scope：页面直接给出的范围（服务端渲染就能显示）；窗口顶栏不传，用页面登记的那个。
 */
export function SearchField({ scope: given, shortcut, placeholder, className }: { scope?: SearchScope; shortcut: string; placeholder: string; className?: string }) {
  const state = useSearchState();
  const scope = given ?? state.scope;
  const inPage = searchesPage({ ...state, scope });
  const inputRef = useRef<HTMLInputElement>(null);
  const toPalette = useRef(false);
  const hint = inPage && scope ? scope.placeholder : placeholder;

  const onKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter") {
      e.preventDefault();
      openCommandPalette();
    } else if (e.key === "Escape" && state.query) {
      e.preventDefault();
      e.stopPropagation();
      setSearchQuery("");
    }
  };
  const chooseGlobal = () => {
    setSearchGlobal(true);
    toPalette.current = state.query.trim() !== "";
  };

  return (
    <div
      className={cn(
        "oa-input flex min-w-0 items-center gap-2 border border-line pl-3 pr-1.5 text-[13px] text-ink-3 transition-[border-color,box-shadow] duration-fast focus-within:border-ink focus-within:ring-[3px] focus-within:ring-ink/8",
        className,
      )}
    >
      <Search className="size-3.5 shrink-0" />
      {scope && (
        <Menu>
          <MenuTrigger asChild>
            <button
              type="button"
              aria-label={`搜索范围：${inPage ? scope.label : "全局"}`}
              className="-ml-1 inline-flex h-6 shrink-0 items-center gap-0.5 rounded-full border border-line bg-hover pl-2 pr-1.5 text-xs font-medium text-ink-2 transition-colors duration-instant hover:bg-active hover:text-ink data-[state=open]:bg-active"
              data-search-scope={inPage ? "page" : "global"}
            >
              {inPage ? scope.label : "全局"}
              <ChevronDown className="size-3" />
            </button>
          </MenuTrigger>
          <MenuContent
            className="min-w-44"
            onCloseAutoFocus={(e) => {
              // 选完范围接着输入；带关键词切到全局时直接看全局结果
              e.preventDefault();
              if (toPalette.current) openCommandPalette();
              else inputRef.current?.focus();
              toPalette.current = false;
            }}
          >
            <MenuItem disabled={!scope.filterable} onSelect={() => setSearchGlobal(false)}>
              <span className="flex-1">{scope.label}</span>
              {!scope.filterable && <span className="text-xs text-ink-3">此页签不支持</span>}
              {inPage && <Check className="size-3.5" />}
            </MenuItem>
            <MenuItem onSelect={chooseGlobal}>
              <span className="flex-1">全局</span>
              {!inPage && <Check className="size-3.5" />}
            </MenuItem>
          </MenuContent>
        </Menu>
      )}
      <input
        ref={inputRef}
        type="text"
        role="searchbox"
        aria-label={hint}
        enterKeyHint="search"
        autoComplete="off"
        value={state.query}
        onChange={(e) => setSearchQuery(e.target.value)}
        onKeyDown={onKeyDown}
        placeholder={hint}
        className="h-full min-w-0 flex-1 truncate bg-transparent text-ink outline-none placeholder:text-ink-3"
      />
      {state.query !== "" && (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={() => {
            setSearchQuery("");
            inputRef.current?.focus();
          }}
          className="inline-flex size-6 shrink-0 items-center justify-center rounded-full text-ink-3 transition-colors duration-instant hover:bg-hover hover:text-ink"
        >
          <X className="size-3.5" />
        </button>
      )}
      <button
        type="button"
        onClick={() => openCommandPalette()}
        aria-label="打开全局搜索面板"
        title={`全局搜索（${shortcut}）`}
        className="shrink-0 rounded-full border border-line px-1.5 font-mono text-[10.5px] leading-[18px] tabular-nums text-ink-3 transition-colors duration-instant hover:bg-hover hover:text-ink"
      >
        {shortcut}
      </button>
    </div>
  );
}

/**
 * 页面顶栏里的搜索栏，始终在顶栏正中；两侧变挤时对称收窄，再放不下就收成一个图标，点开后占满顶栏、离开时收回。手机上不显示。
 * 桌面客户端里只登记页面范围，由窗口顶栏的搜索框显示。
 */
export function TopBarSearch({ scope }: { scope?: SearchScope }) {
  const desktop = useContext(DesktopShellContext);
  const [expanded, setExpanded] = useState(false);
  const slotRef = useRef<HTMLDivElement>(null);
  const filtering = useSearchState().query !== "";
  const { id, label, placeholder, filterable } = scope ?? {};
  useLayoutEffect(() => {
    if (id === undefined || label === undefined || placeholder === undefined || filterable === undefined) return;
    return registerSearchScope({ id, label, placeholder, filterable });
  }, [id, label, placeholder, filterable]);
  useEffect(() => {
    if (expanded) slotRef.current?.querySelector("input")?.focus();
  }, [expanded]);
  // 每次渲染都重新量：标题和按钮随页面内容变化
  useLayoutEffect(() => (slotRef.current ? trackSearchWidth(slotRef.current) : undefined));
  if (desktop) return null;
  const onBlur = (e: FocusEvent) => {
    const to = e.relatedTarget;
    if (to instanceof Element && (slotRef.current?.contains(to) || to.closest("[role=menu]"))) return;
    setExpanded(false);
  };
  return (
    <div
      ref={slotRef}
      onBlur={onBlur}
      className="@container flex w-[var(--search-w,34cqi)] max-w-[400px] justify-center max-md:hidden @max-2xl/topbar:w-[var(--search-w,34px)] data-search-expanded:col-span-full data-search-expanded:w-full data-search-expanded:justify-self-center"
      data-topbar-search
      data-search-expanded={expanded ? "" : undefined}
    >
      <SearchField scope={scope} shortcut="⌘K" placeholder="搜索消息、文档、联系人、应用" className="h-[34px] w-full rounded-full @max-[180px]:hidden" />
      <button
        type="button"
        onClick={() => setExpanded(true)}
        aria-label="展开搜索栏"
        aria-pressed={filtering}
        className={cn("oa-btn-keycap hidden size-[34px] shrink-0 items-center justify-center rounded-[8px] @max-[180px]:inline-flex", filtering ? "text-ink" : "text-ink-3")}
      >
        <Search className="size-3.5" />
        {filtering && <span aria-hidden className="ml-0.5 size-[7px] rounded-full bg-dot-blue" />}
      </button>
    </div>
  );
}
