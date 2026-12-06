"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { usePathname } from "next/navigation";
import { ExternalLink, Globe, Link2, Pin, PinOff } from "lucide-react";
import { toast } from "sonner";
import { copyWithToast } from "@/lib/clipboard";
import {
  getNativeBrowserCapabilities,
  isDesktopApp,
  nativeBrowserCloseTab,
  nativeBrowserGoBack,
  nativeBrowserGoForward,
  nativeBrowserHideAll,
  nativeBrowserNavigate,
  nativeBrowserReload,
  openInSystemBrowser,
  subscribeNativeBrowserState,
} from "@/lib/desktop-bridge";
import {
  activateTab,
  applyProbeResult,
  BROWSER_KEEP_ALIVE_LIMIT,
  closeAllTemporaryTabs,
  closeOtherTabs,
  closeTab,
  deactivateBrowser,
  hydrateBrowserState,
  navigateTab,
  openOrActivateTab,
  patchTabMeta,
  reloadTabState,
  serializeTabsForStorage,
  setAlwaysExternalDomain,
  setTabPinnedState,
  stepTabHistory,
  syncServerPinsIntoState,
  type BrowserState,
  type BrowserTab,
  type PersistedBrowserTab,
} from "@/lib/browser/store-core";
import type { WebProbeResult } from "@/lib/browser/types";
import {
  canonicalizeTabUrl,
  classifyLinkClick,
  extractHostname,
  extractPinnedWebBookmarks,
  fallbackTitleFromUrl,
  normalizeUserUrlInput,
  parseHttpUrl,
  resolveExternalWebHref,
} from "@/lib/browser/url";
import { setRailWebPin } from "@/app/(app)/work/actions";
import {
  openGlobalContextMenu,
  registerExternalLinkContextMenu,
  shouldBypassContextMenu,
} from "@/components/ui/context-menu";
import type { ActionMenuItem } from "@/components/ui/action-menu";

const storageKey = (userId: string) => `oa.browser.state.v1.${userId}`;

type StoredPayload = {
  tabs?: PersistedBrowserTab[];
  alwaysExternalDomains?: string[];
};

function readLocalBrowserState(userId: string): StoredPayload {
  if (typeof window === "undefined") return {};
  try {
    const raw = window.localStorage.getItem(storageKey(userId));
    if (!raw) return {};
    const parsed = JSON.parse(raw) as StoredPayload;
    return {
      tabs: Array.isArray(parsed.tabs) ? parsed.tabs : [],
      alwaysExternalDomains: Array.isArray(parsed.alwaysExternalDomains) ? parsed.alwaysExternalDomains : [],
    };
  } catch {
    return {};
  }
}

function writeLocalBrowserState(userId: string, state: BrowserState): void {
  if (typeof window === "undefined") return;
  try {
    const payload: StoredPayload = {
      tabs: serializeTabsForStorage(state.tabs),
      alwaysExternalDomains: state.alwaysExternalDomains,
    };
    window.localStorage.setItem(storageKey(userId), JSON.stringify(payload));
  } catch {
    // 忽略隐私模式或配额限制
  }
}

function cleanAnchorTitle(anchor: HTMLAnchorElement | null): string | undefined {
  if (!anchor) return undefined;
  const text = (anchor.getAttribute("title") || anchor.textContent || "").replace(/\s+/g, " ").trim();
  if (!text || text.length > 80) return undefined;
  // 若锚文本本身就是完整 URL，则留给探针抓取页面 <title>
  if (/^https?:\/\//i.test(text)) return undefined;
  return text;
}

export type BrowserContextValue = {
  tabs: BrowserTab[];
  activeTabId: string | null;
  activeTab: BrowserTab | null;
  alwaysExternalDomains: string[];
  nativeWebview: boolean;
  keepAliveLimit: number;
  openUrl: (rawUrl: string, opts?: { title?: string; faviconUrl?: string | null; forceNew?: boolean }) => BrowserTab | null;
  activateTab: (tabId: string) => void;
  deactivate: () => void;
  navigate: (tabId: string, rawUrl: string) => boolean;
  goBack: (tabId: string) => void;
  goForward: (tabId: string) => void;
  reloadTab: (tabId: string) => void;
  closeTab: (tabId: string) => void;
  closeOtherTabs: (tabId: string) => void;
  closeAllTemporaryTabs: () => void;
  togglePinTab: (tabId: string) => Promise<void>;
  pinUrl: (rawUrl: string, title?: string | null) => Promise<void>;
  setDomainAlwaysExternal: (hostOrUrl: string, enabled: boolean) => void;
  setTabLoading: (tabId: string, loading: boolean) => void;
  setTabForceIframe: (tabId: string, force: boolean) => void;
};

const BrowserContext = createContext<BrowserContextValue | null>(null);

export function useBrowser(): BrowserContextValue | null {
  return useContext(BrowserContext);
}

export function BrowserProvider({
  userId,
  railPins,
  children,
}: {
  userId: string;
  railPins: string[];
  children: ReactNode;
}) {
  const pathname = usePathname();
  const serverPins = useMemo(() => extractPinnedWebBookmarks(railPins), [railPins]);
  const serverPinsKey = useMemo(() => serverPins.map((p) => p.key).join("|"), [serverPins]);

  const [state, setState] = useState<BrowserState>(() =>
    hydrateBrowserState({ serverPins, persistedTabs: [], alwaysExternalDomains: [] }),
  );
  const [hydrated, setHydrated] = useState(false);
  const [nativeWebview, setNativeWebview] = useState(false);
  const [keepAliveLimit, setKeepAliveLimit] = useState(BROWSER_KEEP_ALIVE_LIMIT);

  const stateRef = useRef(state);
  const nativeRef = useRef(nativeWebview);
  const keepAliveRef = useRef(keepAliveLimit);
  const inFlightProbes = useRef(new Set<string>());
  const lastPathnameRef = useRef(pathname);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);
  useEffect(() => {
    nativeRef.current = nativeWebview;
  }, [nativeWebview]);
  useEffect(() => {
    keepAliveRef.current = keepAliveLimit;
  }, [keepAliveLimit]);

  // 首帧水合后从按 userId 隔离的 localStorage 恢复临时标签与外链域名偏好（全部懒加载 sleeping: true）
  useEffect(() => {
    const stored = readLocalBrowserState(userId);
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState(
      hydrateBrowserState({
        serverPins,
        persistedTabs: stored.tabs ?? [],
        alwaysExternalDomains: stored.alwaysExternalDomains ?? [],
      }),
    );
    setHydrated(true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [userId]);

  // 服务端固定书签变化时增量同步
  useEffect(() => {
    if (!hydrated) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setState((cur) => syncServerPinsIntoState(cur, serverPins));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [serverPinsKey, hydrated]);

  // 持久化到当前用户的 localStorage
  useEffect(() => {
    if (!hydrated) return;
    writeLocalBrowserState(userId, state);
  }, [hydrated, userId, state]);

  // 探测 Tauri 桌面客户端是否支持原生多 WebView 真浏览器内核
  useEffect(() => {
    if (!isDesktopApp()) return;
    let alive = true;
    void getNativeBrowserCapabilities().then((caps) => {
      if (!alive || !caps?.nativeWebview) return;
      setNativeWebview(true);
      if (caps.maxKeepAlive >= 2 && caps.maxKeepAlive <= 12) {
        setKeepAliveLimit(caps.maxKeepAlive);
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  // 订阅 Tauri 原生子 WebView 的导航 / 标题 / 加载事件
  useEffect(() => {
    if (!nativeWebview) return;
    return subscribeNativeBrowserState((ev) => {
      setState((cur) => {
        const target = cur.tabs.find((t) => t.id === ev.tabId);
        if (!target) return cur;
        const patch: Partial<BrowserTab> = {};
        if (typeof ev.loading === "boolean") patch.loading = ev.loading;
        if (typeof ev.title === "string" && ev.title.trim()) patch.title = ev.title.trim().slice(0, 120);
        if (typeof ev.url === "string" && parseHttpUrl(ev.url)) {
          const parsed = parseHttpUrl(ev.url)!;
          patch.url = parsed.toString();
          patch.canonicalUrl = canonicalizeTabUrl(parsed.toString());
          if (!patch.title && !target.title) patch.title = fallbackTitleFromUrl(parsed.toString());
          patch.faviconUrl = `${parsed.origin}/favicon.ico`;
        }
        return patchTabMeta(cur, ev.tabId, patch);
      });
    });
  }, [nativeWebview]);

  // 路由切换（用户切回消息 / 云文档 / 项目 / 日历等 OA 原生模块）时自动隐藏浏览器层，后台保活不销毁
  useEffect(() => {
    if (lastPathnameRef.current !== pathname) {
      lastPathnameRef.current = pathname;
      setState((cur) => deactivateBrowser(cur));
      if (nativeRef.current) void nativeBrowserHideAll();
    }
  }, [pathname]);

  const cleanupNativeIds = useCallback((ids: readonly string[]) => {
    if (!nativeRef.current || ids.length === 0) return;
    for (const id of ids) void nativeBrowserCloseTab(id);
  }, []);

  const probeTab = useCallback(async (tabId: string, url: string, opts: { refresh?: boolean } = {}) => {
    const key = `${tabId}|${canonicalizeTabUrl(url)}`;
    if (!opts.refresh && inFlightProbes.current.has(key)) return;
    inFlightProbes.current.add(key);
    try {
      const qs = new URLSearchParams({ url });
      if (opts.refresh) qs.set("refresh", "1");
      const res = await fetch(`/api/browser/probe?${qs.toString()}`, { cache: "no-store" });
      if (res.ok) {
        const data = (await res.json()) as WebProbeResult;
        setState((cur) => applyProbeResult(cur, tabId, data));
      } else {
        const errBody = (await res.json().catch(() => ({}))) as { error?: string; code?: string };
        const fallbackProbe: WebProbeResult = {
          ok: false,
          url: canonicalizeTabUrl(url),
          finalUrl: url,
          hostname: extractHostname(url),
          title: fallbackTitleFromUrl(url),
          faviconUrl: `${new URL(url).origin}/favicon.ico`,
          description: null,
          textSnippet: null,
          contentType: null,
          resourceKind: "other",
          status: res.status,
          embeddableInIframe: false,
          blockReason: errBody.code || `http-${res.status}`,
          blockDetail: errBody.error || "该网页受安全策略限制，无法在页内嵌入预览。",
          probedAt: Date.now(),
        };
        setState((cur) => applyProbeResult(cur, tabId, fallbackProbe));
      }
    } catch {
      const fallbackProbe: WebProbeResult = {
        ok: false,
        url: canonicalizeTabUrl(url),
        finalUrl: url,
        hostname: extractHostname(url),
        title: fallbackTitleFromUrl(url),
        faviconUrl: null,
        description: null,
        textSnippet: null,
        contentType: null,
        resourceKind: "other",
        status: null,
        embeddableInIframe: false,
        blockReason: "unreachable",
        blockDetail: "暂时无法探测该网页，你可以尝试直接嵌入或在系统浏览器打开。",
        probedAt: Date.now(),
      };
      setState((cur) => applyProbeResult(cur, tabId, fallbackProbe));
    } finally {
      inFlightProbes.current.delete(key);
    }
  }, []);

  const openUrl = useCallback(
    (rawUrl: string, opts: { title?: string; faviconUrl?: string | null } = {}): BrowserTab | null => {
      const normalized = normalizeUserUrlInput(rawUrl);
      if (!normalized) {
        toast.error("请输入有效的网页地址（支持域名、IP:端口或 http(s)://）");
        return null;
      }
      const res = openOrActivateTab(stateRef.current, {
        url: normalized,
        title: opts.title,
        faviconUrl: opts.faviconUrl,
        keepAliveLimit: keepAliveRef.current,
      });
      stateRef.current = res.state;
      setState(res.state);
      cleanupNativeIds(res.evictedIds);
      if (res.tab.embeddableInIframe === null) {
        void probeTab(res.tab.id, res.tab.url);
      }
      return res.tab;
    },
    [cleanupNativeIds, probeTab],
  );

  const handleActivateTab = useCallback(
    (tabId: string) => {
      const res = activateTab(stateRef.current, tabId, Date.now(), keepAliveRef.current);
      stateRef.current = res.state;
      setState(res.state);
      cleanupNativeIds(res.evictedIds);
      const tab = res.state.tabs.find((t) => t.id === tabId);
      if (tab && tab.embeddableInIframe === null) {
        void probeTab(tab.id, tab.url);
      }
    },
    [cleanupNativeIds, probeTab],
  );

  const deactivate = useCallback(() => {
    setState((cur) => {
      const next = deactivateBrowser(cur);
      stateRef.current = next;
      return next;
    });
    if (nativeRef.current) void nativeBrowserHideAll();
  }, []);

  const navigate = useCallback(
    (tabId: string, rawUrl: string): boolean => {
      const normalized = normalizeUserUrlInput(rawUrl);
      if (!normalized) {
        toast.error("请输入有效的网页地址");
        return false;
      }
      const res = navigateTab(stateRef.current, tabId, normalized);
      if (!res.url) return false;
      stateRef.current = res.state;
      setState(res.state);
      if (nativeRef.current) {
        void nativeBrowserNavigate(tabId, res.url);
      }
      void probeTab(tabId, res.url);
      return true;
    },
    [probeTab],
  );

  const goBack = useCallback(
    (tabId: string) => {
      if (nativeRef.current) {
        void nativeBrowserGoBack(tabId);
        return;
      }
      const res = stepTabHistory(stateRef.current, tabId, -1);
      if (!res.url) return;
      stateRef.current = res.state;
      setState(res.state);
      void probeTab(tabId, res.url);
    },
    [probeTab],
  );

  const goForward = useCallback(
    (tabId: string) => {
      if (nativeRef.current) {
        void nativeBrowserGoForward(tabId);
        return;
      }
      const res = stepTabHistory(stateRef.current, tabId, 1);
      if (!res.url) return;
      stateRef.current = res.state;
      setState(res.state);
      void probeTab(tabId, res.url);
    },
    [probeTab],
  );

  const reloadTab = useCallback(
    (tabId: string) => {
      const target = stateRef.current.tabs.find((t) => t.id === tabId);
      if (!target) return;
      const next = reloadTabState(stateRef.current, tabId);
      stateRef.current = next;
      setState(next);
      if (nativeRef.current) {
        void nativeBrowserReload(tabId);
      }
      void probeTab(tabId, target.url, { refresh: true });
    },
    [probeTab],
  );

  const handleCloseTab = useCallback(
    (tabId: string) => {
      const res = closeTab(stateRef.current, tabId);
      stateRef.current = res.state;
      setState(res.state);
      cleanupNativeIds(res.closedIds);
      if (res.state.activeTabId === null && nativeRef.current) {
        void nativeBrowserHideAll();
      }
    },
    [cleanupNativeIds],
  );

  const handleCloseOtherTabs = useCallback(
    (tabId: string) => {
      const res = closeOtherTabs(stateRef.current, tabId);
      stateRef.current = res.state;
      setState(res.state);
      cleanupNativeIds(res.closedIds);
    },
    [cleanupNativeIds],
  );

  const handleCloseAllTemp = useCallback(() => {
    const res = closeAllTemporaryTabs(stateRef.current);
    stateRef.current = res.state;
    setState(res.state);
    cleanupNativeIds(res.closedIds);
    if (res.state.activeTabId === null && nativeRef.current) {
      void nativeBrowserHideAll();
    }
  }, [cleanupNativeIds]);

  const togglePinTab = useCallback(async (tabId: string) => {
    const target = stateRef.current.tabs.find((t) => t.id === tabId);
    if (!target) return;
    const nextPinned = !target.pinned;
    // 乐观更新，失败时回滚
    const prev = stateRef.current;
    const optimistic = setTabPinnedState(prev, tabId, nextPinned, target.pinKey);
    stateRef.current = optimistic;
    setState(optimistic);

    const r = await setRailWebPin({
      url: target.url,
      title: target.title,
      faviconUrl: target.faviconUrl,
      pinned: nextPinned,
    });
    if (!r.ok) {
      stateRef.current = prev;
      setState(prev);
      toast.error(r.error);
      return;
    }
    setState((cur) => {
      const updated = setTabPinnedState(cur, tabId, r.data.pinned, r.data.pinKey);
      stateRef.current = updated;
      return updated;
    });
    toast.success(nextPinned ? "已固定到左侧栏" : "已取消固定");
  }, []);

  const pinUrl = useCallback(async (rawUrl: string, title?: string | null) => {
    const normalized = normalizeUserUrlInput(rawUrl);
    if (!normalized) {
      toast.error("无效的网页地址");
      return;
    }
    const canonical = canonicalizeTabUrl(normalized);
    const existing = stateRef.current.tabs.find((t) => t.canonicalUrl === canonical);
    if (existing?.pinned) {
      await togglePinTab(existing.id);
      return;
    }
    const r = await setRailWebPin({
      url: normalized,
      title: title || existing?.title || fallbackTitleFromUrl(normalized),
      faviconUrl: existing?.faviconUrl ?? `${new URL(normalized).origin}/favicon.ico`,
      pinned: true,
    });
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    const res = openOrActivateTab(stateRef.current, {
      url: normalized,
      title: title || existing?.title,
      pinned: true,
      pinKey: r.data.pinKey,
      activate: false,
      keepAliveLimit: keepAliveRef.current,
    });
    stateRef.current = res.state;
    setState(res.state);
    toast.success("已固定网页到左侧栏");
  }, [togglePinTab]);

  const setDomainExternal = useCallback((hostOrUrl: string, enabled: boolean) => {
    setState((cur) => {
      const next = setAlwaysExternalDomain(cur, hostOrUrl, enabled);
      stateRef.current = next;
      return next;
    });
    const host = hostOrUrl.includes("://") ? extractHostname(hostOrUrl) : hostOrUrl.trim().toLowerCase();
    toast.success(enabled ? `以后点击 ${host} 将直接在系统浏览器打开` : `已恢复在 OA 内置浏览器打开 ${host}`);
  }, []);

  const setTabLoading = useCallback((tabId: string, loading: boolean) => {
    setState((cur) => {
      const next = patchTabMeta(cur, tabId, { loading });
      stateRef.current = next;
      return next;
    });
  }, []);

  const setTabForceIframe = useCallback((tabId: string, force: boolean) => {
    setState((cur) => {
      const next = patchTabMeta(cur, tabId, { forceIframe: force, loading: force });
      stateRef.current = next;
      return next;
    });
  }, []);

  const buildExternalLinkMenuItems = useCallback(
    (externalUrl: string, title?: string): ActionMenuItem[] => {
      const canonical = canonicalizeTabUrl(externalUrl);
      const existing = stateRef.current.tabs.find((t) => t.canonicalUrl === canonical);
      const pinned = Boolean(existing?.pinned);
      const host = extractHostname(externalUrl);
      return [
        { kind: "label", key: "__ext_link_host", label: `链接 · ${host}` },
        {
          key: "__ext_link_open_oa",
          label: "在 OA 标签页中打开",
          icon: <Globe />,
          onSelect: () => {
            openUrl(externalUrl, { title });
          },
        },
        {
          key: "__ext_link_open_sys",
          label: "在系统浏览器打开",
          icon: <ExternalLink />,
          onSelect: () => openInSystemBrowser(externalUrl),
        },
        {
          key: "__ext_link_pin",
          label: pinned ? "取消固定到左侧栏" : "固定网页到左侧栏",
          icon: pinned ? <PinOff /> : <Pin />,
          onSelect: () => {
            void pinUrl(externalUrl, title);
          },
        },
        {
          key: "__ext_link_copy",
          label: "复制链接地址",
          icon: <Link2 />,
          onSelect: () => {
            void copyWithToast(externalUrl, "已复制链接地址", { label: "链接地址" });
          },
        },
      ];
    },
    [openUrl, pinUrl],
  );

  // 全站捕获阶段外部 <a> 点击接管（兼容带 stopPropagation 的多维表格 URL 单元格、IM 气泡、云文档与 AI 回复）
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      const target = e.target as Element | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      const decision = classifyLinkClick({
        href: anchor.getAttribute("href"),
        currentOrigin: window.location.origin,
        alwaysExternalDomains: stateRef.current.alwaysExternalDomains,
        button: e.button,
        metaKey: e.metaKey,
        ctrlKey: e.ctrlKey,
        shiftKey: e.shiftKey,
        altKey: e.altKey,
        defaultPrevented: e.defaultPrevented,
        download: anchor.hasAttribute("download"),
        externalOnly: Boolean(anchor.closest("[data-external-only]")),
      });
      if (decision.action === "passthrough") return;
      e.preventDefault();
      e.stopPropagation();
      if (decision.action === "open-external") {
        openInSystemBrowser(decision.url);
        return;
      }
      openUrl(decision.url, { title: cleanAnchorTitle(anchor) });
    };

    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [openUrl]);

  // 注入既有右键菜单的外部链接分组 + 为无自定义右键菜单区域的外部链接提供全局兜底右键菜单
  useEffect(() => {
    const unregister = registerExternalLinkContextMenu((rawHref, target) => {
      if (typeof window === "undefined") return [];
      const resolved = resolveExternalWebHref(rawHref, window.location.origin);
      if (!resolved) return [];
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      return buildExternalLinkMenuItems(resolved, cleanAnchorTitle(anchor));
    });

    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      if (shouldBypassContextMenu({ shiftKey: e.shiftKey, button: e.button, target: e.target, currentTarget: document.body, nativeEvent: e })) {
        return;
      }
      const target = e.target as Element | null;
      const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      const resolved = resolveExternalWebHref(anchor.getAttribute("href"), window.location.origin);
      if (!resolved) return;
      const opened = openGlobalContextMenu({
        x: e.clientX,
        y: e.clientY,
        items: buildExternalLinkMenuItems(resolved, cleanAnchorTitle(anchor)),
      });
      if (opened) {
        e.preventDefault();
      }
    };

    document.addEventListener("contextmenu", onContextMenu, false);
    return () => {
      unregister();
      document.removeEventListener("contextmenu", onContextMenu, false);
    };
  }, [buildExternalLinkMenuItems]);

  const activeTab = useMemo(
    () => (state.activeTabId ? state.tabs.find((t) => t.id === state.activeTabId) ?? null : null),
    [state.activeTabId, state.tabs],
  );

  const value = useMemo<BrowserContextValue>(
    () => ({
      tabs: state.tabs,
      activeTabId: state.activeTabId,
      activeTab,
      alwaysExternalDomains: state.alwaysExternalDomains,
      nativeWebview,
      keepAliveLimit,
      openUrl,
      activateTab: handleActivateTab,
      deactivate,
      navigate,
      goBack,
      goForward,
      reloadTab,
      closeTab: handleCloseTab,
      closeOtherTabs: handleCloseOtherTabs,
      closeAllTemporaryTabs: handleCloseAllTemp,
      togglePinTab,
      pinUrl,
      setDomainAlwaysExternal: setDomainExternal,
      setTabLoading,
      setTabForceIframe,
    }),
    [
      state.tabs,
      state.activeTabId,
      activeTab,
      state.alwaysExternalDomains,
      nativeWebview,
      keepAliveLimit,
      openUrl,
      handleActivateTab,
      deactivate,
      navigate,
      goBack,
      goForward,
      reloadTab,
      handleCloseTab,
      handleCloseOtherTabs,
      handleCloseAllTemp,
      togglePinTab,
      pinUrl,
      setDomainExternal,
      setTabLoading,
      setTabForceIframe,
    ],
  );

  return <BrowserContext.Provider value={value}>{children}</BrowserContext.Provider>;
}
