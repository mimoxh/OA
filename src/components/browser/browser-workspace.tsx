"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ArrowLeft,
  ArrowRight,
  ChevronLeft,
  ExternalLink,
  Globe,
  Loader2,
  Lock,
  Pin,
  PinOff,
  RotateCw,
  Share2,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import type { BrowserTab } from "@/lib/browser/store-core";
import type { NativeWebviewBounds } from "@/lib/browser/types";
import { buildWebSummaryPrompt, extractHostWithPort, extractHostname } from "@/lib/browser/url";
import {
  nativeBrowserHideAll,
  nativeBrowserOpenTab,
  nativeBrowserShowTab,
  nativeBrowserSyncBounds,
  openInSystemBrowser,
} from "@/lib/desktop-bridge";
import { cn } from "@/lib/utils";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { useBackHandler } from "@/components/mobile/back-stack";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { useBrowser } from "./browser-store";
import { ShareWebDialog } from "./share-web-dialog";
import { WebFallbackCard } from "./web-fallback-card";
import { WebFavicon } from "./web-favicon";

/** 命中任意 HTML 浮层 / 弹窗 / 菜单时暂停显示 Tauri 原生子 WebView，防止原生层遮挡菜单和对话框 */
const NATIVE_OCCLUDING_OVERLAY_SELECTOR = [
  "[data-radix-popper-content-wrapper]",
  "[data-global-context-menu]",
  '[role="dialog"]',
  '[role="alertdialog"]',
  "[cmdk-dialog]",
].join(", ");

function hasBlockingHtmlOverlay(): boolean {
  if (typeof document === "undefined") return false;
  if (document.hidden) return true;
  const nodes = document.querySelectorAll(NATIVE_OCCLUDING_OVERLAY_SELECTOR);
  for (const node of nodes) {
    if (!(node instanceof HTMLElement)) continue;
    if (node.getAttribute("aria-hidden") === "true" || node.hidden) continue;
    if (node.dataset.browserDrawer === "mobile") continue;
    const style = window.getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.opacity === "0") continue;
    const rect = node.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) return true;
  }
  return false;
}

function ToolButton({
  label,
  disabled,
  active,
  onClick,
  dataAttr,
  children,
}: {
  label: string;
  disabled?: boolean;
  active?: boolean;
  onClick: () => void;
  dataAttr?: Record<string, string>;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
      className={cn(
        "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-ink-2 transition-colors hover:bg-hover hover:text-ink disabled:pointer-events-none disabled:opacity-35 [&>svg]:size-4",
        active && "bg-accent-soft text-accent hover:bg-accent-soft",
      )}
      {...dataAttr}
    >
      {children}
    </button>
  );
}

/**
 * 认证主内容区容器：当激活内置网页标签时，桌面端平滑隐藏下方 OA 原生视图并展示内置浏览器工作区；
 * 切回 OA 模块时保持后台最多 6 个网页实例存活在零溢出的保活画布层中。
 */
export function AppContentFrame({ desktop, children }: { desktop: boolean; children: ReactNode }) {
  const browser = useBrowser();
  const active = Boolean(browser?.activeTab);
  return (
    <div
      className={
        desktop
          ? "relative mt-[var(--titlebar-h)] flex h-app min-w-0 flex-1 flex-col overflow-hidden"
          : "relative flex min-w-0 flex-1 flex-col"
      }
    >
      <div
        className={cn(
          desktop ? "min-h-0 flex-1 overflow-y-auto" : "min-w-0 flex-1 max-md:pb-[var(--tabbar-h)]",
          active && "md:hidden",
        )}
      >
        {children}
      </div>
      <BrowserWorkspaceLayer desktopApp={desktop} />
    </div>
  );
}

/**
 * 内置网页浏览器工作区（Keep-Alive 保活画布 + 40px 工具栏 + 双内核自适应渲染 + 手机全屏抽屉）。
 */
export function BrowserWorkspaceLayer({ desktopApp = false }: { desktopApp?: boolean }) {
  const browser = useBrowser();
  const studio = useAiStudio();
  const mobile = useIsMobileLayout();

  const tabs = useMemo(() => browser?.tabs ?? [], [browser?.tabs]);
  const activeTab = browser?.activeTab ?? null;
  const nativeWebview = Boolean(browser?.nativeWebview);
  const awakeTabs = useMemo(() => tabs.filter((t) => !t.sleeping), [tabs]);

  const [editingUrl, setEditingUrl] = useState(false);
  const [urlDraft, setUrlDraft] = useState("");
  const [shareOpen, setShareOpen] = useState(false);
  const [overlayPaused, setOverlayPaused] = useState(false);

  const addressInputRef = useRef<HTMLInputElement>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const openedNativeIdsRef = useRef(new Set<string>());
  const lastBoundsRef = useRef<NativeWebviewBounds | null>(null);

  useBackHandler(mobile && Boolean(activeTab), () => browser?.deactivate());

  // 切换标签时退出地址编辑态
  const activeTabId = activeTab?.id ?? null;
  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setEditingUrl(false);
  }, [activeTabId]);

  // 清理已休眠或已关闭标签对应的原生句柄记录
  useEffect(() => {
    const awakeSet = new Set(awakeTabs.map((t) => t.id));
    for (const id of [...openedNativeIdsRef.current]) {
      if (!awakeSet.has(id)) openedNativeIdsRef.current.delete(id);
    }
  }, [awakeTabs]);

  // Tauri 原生子 WebView 防遮挡监听：检测到浮层 / 弹窗 / 右键菜单 / Cmd+K 时立即 hide，关闭后立即恢复
  useEffect(() => {
    if (!nativeWebview || !activeTabId) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setOverlayPaused(false);
      return;
    }
    let raf = 0;
    const check = () => {
      raf = 0;
      const blocked = hasBlockingHtmlOverlay();
      setOverlayPaused((prev) => (prev === blocked ? prev : blocked));
    };
    const schedule = () => {
      if (!raf) raf = window.requestAnimationFrame(check);
    };
    check();
    const mo = new MutationObserver(schedule);
    mo.observe(document.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["data-state", "open", "hidden", "aria-hidden", "style", "class"],
    });
    document.addEventListener("visibilitychange", schedule);
    return () => {
      mo.disconnect();
      document.removeEventListener("visibilitychange", schedule);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [nativeWebview, activeTabId]);

  const measureViewportBounds = useCallback((): NativeWebviewBounds | null => {
    const el = viewportRef.current;
    if (!el) return null;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return null;
    return {
      x: Math.max(0, Math.round(rect.left)),
      y: Math.max(0, Math.round(rect.top)),
      width: Math.max(1, Math.round(rect.width)),
      height: Math.max(1, Math.round(rect.height)),
    };
  }, []);

  // Tauri 原生子 WebView 生命周期与坐标实时同步（ResizeObserver + 窗口缩放 + 侧栏展开/AI Studio 开合）
  useEffect(() => {
    if (!nativeWebview) return;
    if (!activeTab || overlayPaused) {
      void nativeBrowserHideAll();
      return;
    }

    let raf = 0;
    let alive = true;

    const sync = (isInitial: boolean) => {
      if (!alive) return;
      const bounds = measureViewportBounds();
      if (!bounds) return;
      const prev = lastBoundsRef.current;
      const changed =
        !prev || prev.x !== bounds.x || prev.y !== bounds.y || prev.width !== bounds.width || prev.height !== bounds.height;
      lastBoundsRef.current = bounds;

      if (!openedNativeIdsRef.current.has(activeTab.id)) {
        openedNativeIdsRef.current.add(activeTab.id);
        void nativeBrowserOpenTab(activeTab.id, activeTab.url, bounds);
      } else if (isInitial) {
        void nativeBrowserShowTab(activeTab.id, bounds);
      } else if (changed) {
        void nativeBrowserSyncBounds(activeTab.id, bounds);
      }
    };

    const scheduleSync = () => {
      if (raf) return;
      raf = window.requestAnimationFrame(() => {
        raf = 0;
        sync(false);
      });
    };

    // 首帧同步确保当前激活标签显示并对齐
    sync(true);

    const el = viewportRef.current;
    const ro = el && typeof ResizeObserver !== "undefined" ? new ResizeObserver(scheduleSync) : null;
    if (el && ro) ro.observe(el);
    window.addEventListener("resize", scheduleSync);
    window.addEventListener("scroll", scheduleSync, true);

    return () => {
      alive = false;
      ro?.disconnect();
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("scroll", scheduleSync, true);
      if (raf) window.cancelAnimationFrame(raf);
    };
  }, [nativeWebview, activeTab, overlayPaused, measureViewportBounds]);

  // 组件卸载时确保隐藏原生 WebView
  useEffect(() => {
    if (!nativeWebview) return;
    return () => {
      void nativeBrowserHideAll();
    };
  }, [nativeWebview]);

  if (!browser) return null;
  if (!activeTab && (awakeTabs.length === 0 || nativeWebview)) return null;

  const startEditAddress = () => {
    if (!activeTab) return;
    setUrlDraft(activeTab.url);
    setEditingUrl(true);
    requestAnimationFrame(() => {
      addressInputRef.current?.focus();
      addressInputRef.current?.select();
    });
  };

  const submitAddress = (e: FormEvent) => {
    e.preventDefault();
    if (!activeTab) return;
    const ok = browser.navigate(activeTab.id, urlDraft);
    if (ok) setEditingUrl(false);
  };

  const askAiAboutTab = (tab: BrowserTab) => {
    if (!studio?.enabled) return;
    const prompt = buildWebSummaryPrompt({
      title: tab.title,
      url: tab.url,
      description: tab.probeData?.description,
      textSnippet: tab.probeData?.textSnippet,
    });
    studio.run(prompt);
  };

  const isVisible = Boolean(activeTab);
  const canGoBack = activeTab ? (nativeWebview ? true : activeTab.historyIndex > 0) : false;
  const canGoForward = activeTab ? (nativeWebview ? true : activeTab.historyIndex < activeTab.history.length - 1) : false;
  const isHttps = activeTab?.url.startsWith("https://");
  const isBlocked = Boolean(!nativeWebview && activeTab && activeTab.embeddableInIframe === false && !activeTab.forceIframe);

  // 隐藏态使用零溢出定位保持 6 个保活 iframe 的视口尺寸与滚动/表单状态不被浏览器重置
  const rootClassName = isVisible
    ? mobile
      ? "fixed inset-0 z-40 flex w-full max-w-full flex-col overflow-x-hidden bg-white pt-[var(--sat)] pb-[var(--sab)]"
      : cn("sticky top-0 flex w-full min-w-0 flex-1 flex-col bg-white", desktopApp ? "h-app" : "h-screen")
    : "pointer-events-none invisible fixed left-0 top-0 -z-50 flex h-screen w-[calc(100vw-var(--rail-w,4rem))] max-md:w-full flex-col overflow-hidden opacity-0";

  return (
    <section
      className={rootClassName}
      aria-label="内置网页浏览器"
      aria-hidden={!isVisible}
      data-browser-workspace={isVisible ? (mobile ? "mobile-drawer" : "desktop") : "keep-alive-hidden"}
      data-browser-drawer={mobile && isVisible ? "mobile" : undefined}
    >
      {/* 顶部控制栏：桌面 40px 紧凑工具栏 / 手机全屏抽屉顶栏 */}
      {activeTab && (
        <header
          className={cn(
            "flex shrink-0 items-center gap-1 border-b border-line bg-sidebar/90 px-2 backdrop-blur-sm",
            mobile ? "h-11" : "h-10",
          )}
          data-browser-toolbar
        >
          {mobile ? (
            <button
              type="button"
              onClick={() => browser.deactivate()}
              className="inline-flex h-8 shrink-0 items-center gap-0.5 rounded-md px-1.5 text-[13px] font-medium text-ink hover:bg-hover"
              aria-label="返回"
              data-browser-mobile-back
            >
              <ChevronLeft className="size-4" />
              <span>返回</span>
            </button>
          ) : (
            <div className="flex shrink-0 items-center gap-0.5">
              <ToolButton
                label="后退"
                disabled={!canGoBack}
                onClick={() => browser.goBack(activeTab.id)}
                dataAttr={{ "data-browser-back": "1" }}
              >
                <ArrowLeft />
              </ToolButton>
              <ToolButton
                label="前进"
                disabled={!canGoForward}
                onClick={() => browser.goForward(activeTab.id)}
                dataAttr={{ "data-browser-forward": "1" }}
              >
                <ArrowRight />
              </ToolButton>
              <ToolButton
                label="刷新"
                onClick={() => browser.reloadTab(activeTab.id)}
                dataAttr={{ "data-browser-reload": "1" }}
              >
                <RotateCw className={cn(activeTab.loading && "animate-spin")} />
              </ToolButton>
            </div>
          )}

          {/* 中央可编辑智能地址栏 */}
          <div className="min-w-0 flex-1 px-1">
            {editingUrl ? (
              <form onSubmit={submitAddress} className="flex items-center">
                <input
                  ref={addressInputRef}
                  type="text"
                  value={urlDraft}
                  onChange={(e) => setUrlDraft(e.target.value)}
                  onBlur={() => setEditingUrl(false)}
                  onKeyDown={(e) => {
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setEditingUrl(false);
                    }
                  }}
                  placeholder="输入网址或内网地址，例如 192.168.124.220:3000"
                  className="h-7 w-full min-w-0 rounded-md border border-accent bg-white px-2.5 font-mono text-xs text-ink outline-none"
                  data-browser-address-input
                />
              </form>
            ) : (
              <button
                type="button"
                onClick={startEditAddress}
                title={`点击编辑地址：${activeTab.url}`}
                className="flex h-7 w-full min-w-0 items-center gap-1.5 rounded-md border border-line bg-white px-2.5 text-left text-xs transition-colors hover:border-line-strong"
                data-browser-address-bar
              >
                {activeTab.loading ? (
                  <Loader2 className="size-3.5 shrink-0 animate-spin text-accent" />
                ) : isBlocked ? (
                  <ShieldAlert className="size-3.5 shrink-0 text-amber-600" />
                ) : isHttps ? (
                  <Lock className="size-3 shrink-0 text-emerald-600" />
                ) : (
                  <Globe className="size-3.5 shrink-0 text-ink-3" />
                )}
                <WebFavicon url={activeTab.url} faviconUrl={activeTab.faviconUrl} size={14} className="max-sm:hidden" />
                <span className="min-w-0 flex-1 truncate text-ink">
                  <span className="font-medium">{activeTab.title}</span>
                  <span className="mx-1.5 text-ink-3 max-sm:hidden">·</span>
                  <span className="font-mono text-[11px] text-ink-3 max-sm:hidden">{extractHostWithPort(activeTab.url)}</span>
                </span>
                {nativeWebview && !mobile && (
                  <span className="shrink-0 rounded bg-accent-soft px-1.5 py-0.5 text-[10px] font-medium text-accent">
                    原生内核
                  </span>
                )}
              </button>
            )}
          </div>

          {/* 右侧协同动作组 */}
          {mobile ? (
            <div className="flex shrink-0 items-center gap-0.5">
              <ToolButton
                label="刷新"
                onClick={() => browser.reloadTab(activeTab.id)}
                dataAttr={{ "data-browser-reload": "1" }}
              >
                <RotateCw className={cn(activeTab.loading && "animate-spin")} />
              </ToolButton>
              {studio?.enabled && (
                <ToolButton
                  label="AI 总结此页"
                  onClick={() => askAiAboutTab(activeTab)}
                  dataAttr={{ "data-browser-ai-summarize": "1" }}
                >
                  <Sparkles className="text-accent" />
                </ToolButton>
              )}
              <ToolButton
                label="在系统浏览器打开"
                onClick={() => openInSystemBrowser(activeTab.url)}
                dataAttr={{ "data-browser-open-external": "1" }}
              >
                <ExternalLink />
              </ToolButton>
            </div>
          ) : (
            <div className="flex shrink-0 items-center gap-0.5">
              {studio?.enabled && (
                <button
                  type="button"
                  onClick={() => askAiAboutTab(activeTab)}
                  title="打开 AI Studio 总结或询问此页"
                  className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-accent/30 bg-accent-soft px-2 text-xs font-medium text-accent-hover transition-colors hover:bg-accent-soft/80"
                  data-browser-ai-summarize
                >
                  <Sparkles className="size-3.5 shrink-0" />
                  <span>AI 总结</span>
                </button>
              )}
              <ToolButton
                label="分享到会话"
                onClick={() => setShareOpen(true)}
                dataAttr={{ "data-browser-share": "1" }}
              >
                <Share2 />
              </ToolButton>
              <ToolButton
                label={activeTab.pinned ? "取消固定到左侧栏" : "固定到左侧栏"}
                active={activeTab.pinned}
                onClick={() => void browser.togglePinTab(activeTab.id)}
                dataAttr={{ "data-browser-pin": activeTab.pinned ? "1" : "0" }}
              >
                {activeTab.pinned ? <PinOff /> : <Pin />}
              </ToolButton>
              <ToolButton
                label="在系统浏览器打开"
                onClick={() => openInSystemBrowser(activeTab.url)}
                dataAttr={{ "data-browser-open-external": "1" }}
              >
                <ExternalLink />
              </ToolButton>
              <ToolButton
                label={activeTab.pinned ? "隐藏此网页" : "关闭标签页"}
                onClick={() => (activeTab.pinned ? browser.deactivate() : browser.closeTab(activeTab.id))}
                dataAttr={{ "data-browser-close": "1" }}
              >
                <X />
              </ToolButton>
            </div>
          )}
        </header>
      )}

      {/* 主画布区：桌面原生多 WebView 容器 或 Web 保活 iframe / 防嵌阅读卡 */}
      <div ref={viewportRef} className="relative flex min-h-0 flex-1 flex-col overflow-hidden bg-white" data-browser-viewport>
        {nativeWebview ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 bg-sidebar/40 px-4 text-center text-xs text-ink-3">
            {overlayPaused ? (
              <span>弹层或菜单打开中，关闭后自动恢复原生网页视图…</span>
            ) : (
              <>
                <Loader2 className="size-5 animate-spin text-accent" />
                <span>正在原生浏览器内核中呈现「{activeTab?.title ?? "网页"}」…</span>
              </>
            )}
          </div>
        ) : (
          awakeTabs.map((tab) => {
            const isTabActive = activeTab?.id === tab.id;
            const host = extractHostname(tab.url);
            const alwaysExternal = browser.alwaysExternalDomains.includes(host);
            return (
              <div
                key={tab.id}
                className={cn(
                  isTabActive ? "relative flex min-h-0 flex-1 flex-col" : "pointer-events-none invisible absolute inset-0 flex flex-col",
                )}
                aria-hidden={!isTabActive}
                data-browser-tab-pane={tab.id}
                data-active={isTabActive ? "1" : "0"}
              >
                {tab.embeddableInIframe === null && !tab.forceIframe ? (
                  <div className="flex flex-1 flex-col items-center justify-center gap-2.5 bg-sidebar/40 text-xs text-ink-3" data-browser-probing>
                    <Loader2 className="size-5 animate-spin text-accent" />
                    <span>正在加载网页「{tab.title}」…</span>
                  </div>
                ) : tab.embeddableInIframe === true || tab.forceIframe ? (
                  <iframe
                    key={tab.reloadNonce}
                    src={tab.url}
                    title={tab.title || tab.url}
                    sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-downloads"
                    referrerPolicy="no-referrer-when-downgrade"
                    onLoad={() => browser.setTabLoading(tab.id, false)}
                    className="h-full w-full flex-1 border-0 bg-white"
                    data-browser-iframe={tab.id}
                  />
                ) : (
                  <WebFallbackCard
                    tab={tab}
                    canUseAi={Boolean(studio?.enabled)}
                    alwaysExternal={alwaysExternal}
                    onToggleAlwaysExternal={(checked) => browser.setDomainAlwaysExternal(host, checked)}
                    onAskAi={() => askAiAboutTab(tab)}
                    onForceIframe={() => browser.setTabForceIframe(tab.id, true)}
                  />
                )}
              </div>
            );
          })
        )}
      </div>

      {/* 分享网页到 IM 会话弹窗 */}
      {activeTab && (
        <ShareWebDialog
          open={shareOpen}
          onOpenChange={setShareOpen}
          url={activeTab.url}
          title={activeTab.title}
          faviconUrl={activeTab.faviconUrl}
          onJumpConversation={() => browser.deactivate()}
        />
      )}
    </section>
  );
}
