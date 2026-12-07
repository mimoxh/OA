/**
 * 内置网页浏览器标签状态机与 Keep-Alive 保活池（纯函数，无 React / DOM 依赖，可直接由单元测试验证）。
 */
import type { WebProbeResult } from "./types";
import { canonicalizeTabUrl, extractHostname, fallbackTitleFromUrl, parseHttpUrl } from "./url";

export const BROWSER_KEEP_ALIVE_LIMIT = 6;
export const BROWSER_MAX_TABS = 40;

export type BrowserTab = {
  id: string;
  url: string;
  canonicalUrl: string;
  title: string;
  faviconUrl: string | null;
  loading: boolean;
  embeddableInIframe: boolean | null;
  forceIframe: boolean;
  probeData: WebProbeResult | null;
  lastActiveAt: number;
  /** true 表示未挂载 DOM / 原生 WebView（刷新后懒加载或超出 6 标签保活池 LRU 休眠） */
  sleeping: boolean;
  reloadNonce: number;
  history: string[];
  historyIndex: number;
};

export type PersistedBrowserTab = {
  id: string;
  url: string;
  title: string;
  faviconUrl: string | null;
  /** 历史版本遗留字段：已移除常驻网页书签能力，水合时遇到 pinned: true 的旧缓存直接忽略 */
  pinned?: boolean;
  lastActiveAt: number;
};

export type BrowserState = {
  tabs: BrowserTab[];
  activeTabId: string | null;
  alwaysExternalDomains: string[];
};

export function createInitialBrowserState(): BrowserState {
  return {
    tabs: [],
    activeTabId: null,
    alwaysExternalDomains: [],
  };
}

let idCounter = 0;

export function createTabId(now = Date.now()): string {
  idCounter = (idCounter + 1) % 100_000;
  return `web_${now.toString(36)}_${idCounter.toString(36)}`;
}

/** 强制维护保活池上限：超出 limit（默认 6）时按 lastActiveAt LRU 将最久未活跃的后台标签置为 sleeping */
export function enforceKeepAliveLimit(
  tabs: BrowserTab[],
  activeTabId: string | null,
  limit = BROWSER_KEEP_ALIVE_LIMIT,
): { tabs: BrowserTab[]; evictedIds: string[] } {
  const awake = tabs.filter((t) => !t.sleeping);
  if (awake.length <= limit) return { tabs, evictedIds: [] };

  const candidates = awake
    .filter((t) => t.id !== activeTabId)
    .sort((a, b) => a.lastActiveAt - b.lastActiveAt);

  const toSleep = new Set<string>();
  const excess = awake.length - limit;
  for (let i = 0; i < excess && i < candidates.length; i++) {
    toSleep.add(candidates[i].id);
  }
  if (toSleep.size === 0) return { tabs, evictedIds: [] };

  return {
    tabs: tabs.map((t) => (toSleep.has(t.id) ? { ...t, sleeping: true, loading: false } : t)),
    evictedIds: [...toSleep],
  };
}

/**
 * 打开或激活网页标签：
 * - 同归一化 URL 智能去重：命中已有标签直接激活并唤醒，不重复新建
 * - 否则新建标签，更新活跃时间并执行 6 标签 LRU 保活池限制
 */
export function openOrActivateTab(
  state: BrowserState,
  input: {
    url: string;
    title?: string | null;
    faviconUrl?: string | null;
    activate?: boolean;
    now?: number;
    id?: string;
    keepAliveLimit?: number;
  },
): { state: BrowserState; tab: BrowserTab; created: boolean; evictedIds: string[] } {
  const parsed = parseHttpUrl(input.url);
  if (!parsed) {
    throw new Error("无效的网页地址");
  }
  const url = parsed.toString();
  const canonicalUrl = canonicalizeTabUrl(url);
  const now = input.now ?? Date.now();
  const shouldActivate = input.activate !== false;
  const limit = input.keepAliveLimit ?? BROWSER_KEEP_ALIVE_LIMIT;

  const existing = state.tabs.find((t) => t.canonicalUrl === canonicalUrl);
  if (existing) {
    const nextTab: BrowserTab = {
      ...existing,
      title: existing.title || input.title?.trim() || fallbackTitleFromUrl(url),
      faviconUrl: existing.faviconUrl ?? input.faviconUrl ?? `${parsed.origin}/favicon.ico`,
      lastActiveAt: shouldActivate ? now : existing.lastActiveAt,
      sleeping: shouldActivate ? false : existing.sleeping,
      loading: shouldActivate && existing.sleeping ? true : existing.loading,
    };
    const nextTabs = state.tabs.map((t) => (t.id === existing.id ? nextTab : t));
    const nextActiveId = shouldActivate ? existing.id : state.activeTabId;
    const { tabs, evictedIds } = enforceKeepAliveLimit(nextTabs, nextActiveId, limit);
    return {
      state: { ...state, tabs, activeTabId: nextActiveId },
      tab: tabs.find((t) => t.id === existing.id) ?? nextTab,
      created: false,
      evictedIds,
    };
  }

  const newTab: BrowserTab = {
    id: input.id ?? createTabId(now),
    url,
    canonicalUrl,
    title: input.title?.trim() || fallbackTitleFromUrl(url),
    faviconUrl: input.faviconUrl ?? `${parsed.origin}/favicon.ico`,
    loading: shouldActivate,
    embeddableInIframe: null,
    forceIframe: false,
    probeData: null,
    lastActiveAt: now,
    sleeping: !shouldActivate,
    reloadNonce: 0,
    history: [url],
    historyIndex: 0,
  };

  let nextTabs = [...state.tabs, newTab];
  // 限制总标签数量：优先淘汰最旧的非激活临时标签
  while (nextTabs.length > BROWSER_MAX_TABS) {
    const removable = nextTabs
      .filter((t) => t.id !== newTab.id && t.id !== state.activeTabId)
      .sort((a, b) => a.lastActiveAt - b.lastActiveAt)[0];
    if (!removable) break;
    nextTabs = nextTabs.filter((t) => t.id !== removable.id);
  }

  const nextActiveId = shouldActivate ? newTab.id : state.activeTabId;
  const { tabs, evictedIds } = enforceKeepAliveLimit(nextTabs, nextActiveId, limit);
  return {
    state: { ...state, tabs, activeTabId: nextActiveId },
    tab: tabs.find((t) => t.id === newTab.id) ?? newTab,
    created: true,
    evictedIds,
  };
}

/** 激活指定标签并唤醒（若超出保活上限则 LRU 休眠最久未用后台标签） */
export function activateTab(
  state: BrowserState,
  tabId: string,
  now = Date.now(),
  keepAliveLimit = BROWSER_KEEP_ALIVE_LIMIT,
): { state: BrowserState; woken: boolean; evictedIds: string[] } {
  const target = state.tabs.find((t) => t.id === tabId);
  if (!target) return { state, woken: false, evictedIds: [] };
  const woken = target.sleeping;
  const nextTabs = state.tabs.map((t) =>
    t.id === tabId
      ? {
          ...t,
          sleeping: false,
          lastActiveAt: now,
          loading: woken ? true : t.loading,
        }
      : t,
  );
  const { tabs, evictedIds } = enforceKeepAliveLimit(nextTabs, tabId, keepAliveLimit);
  return {
    state: { ...state, tabs, activeTabId: tabId },
    woken,
    evictedIds,
  };
}

/** 切回 OA 原生模块：隐藏内置浏览器画布，但保持后台活跃标签继续保活不销毁 */
export function deactivateBrowser(state: BrowserState): BrowserState {
  if (state.activeTabId === null) return state;
  return { ...state, activeTabId: null };
}

/** 在当前标签内导航到新地址（地址栏回车或链接跳转） */
export function navigateTab(
  state: BrowserState,
  tabId: string,
  rawUrl: string,
  now = Date.now(),
): { state: BrowserState; url: string | null } {
  const parsed = parseHttpUrl(rawUrl);
  if (!parsed) return { state, url: null };
  const url = parsed.toString();
  const canonicalUrl = canonicalizeTabUrl(url);
  const exists = state.tabs.some((t) => t.id === tabId);
  if (!exists) return { state, url: null };

  const tabs = state.tabs.map((t) => {
    if (t.id !== tabId) return t;
    const baseHistory = t.history.slice(0, t.historyIndex + 1);
    const sameCurrent = baseHistory[baseHistory.length - 1] === url;
    const nextHistory = sameCurrent ? baseHistory : [...baseHistory, url].slice(-50);
    return {
      ...t,
      url,
      canonicalUrl,
      title: fallbackTitleFromUrl(url),
      faviconUrl: `${parsed.origin}/favicon.ico`,
      loading: true,
      embeddableInIframe: null,
      forceIframe: false,
      probeData: null,
      lastActiveAt: now,
      sleeping: false,
      reloadNonce: t.reloadNonce + 1,
      history: nextHistory,
      historyIndex: nextHistory.length - 1,
    };
  });
  return { state: { ...state, tabs }, url };
}

/** 在标签内按历史栈后退 / 前进（Web iframe 模式兜底，Tauri 原生模式亦可同步） */
export function stepTabHistory(
  state: BrowserState,
  tabId: string,
  delta: -1 | 1,
  now = Date.now(),
): { state: BrowserState; url: string | null } {
  const tab = state.tabs.find((t) => t.id === tabId);
  if (!tab) return { state, url: null };
  const nextIndex = tab.historyIndex + delta;
  if (nextIndex < 0 || nextIndex >= tab.history.length) return { state, url: null };
  const url = tab.history[nextIndex];
  const parsed = parseHttpUrl(url);
  if (!parsed) return { state, url: null };

  const tabs = state.tabs.map((t) =>
    t.id === tabId
      ? {
          ...t,
          url,
          canonicalUrl: canonicalizeTabUrl(url),
          loading: true,
          embeddableInIframe: null,
          forceIframe: false,
          probeData: null,
          lastActiveAt: now,
          sleeping: false,
          reloadNonce: t.reloadNonce + 1,
          historyIndex: nextIndex,
        }
      : t,
  );
  return { state: { ...state, tabs }, url };
}

export function applyProbeResult(state: BrowserState, tabId: string, probe: WebProbeResult): BrowserState {
  return {
    ...state,
    tabs: state.tabs.map((t) => {
      if (t.id !== tabId) return t;
      // 忽略已跳转其他地址的过期探针结果
      if (canonicalizeTabUrl(t.url) !== canonicalizeTabUrl(probe.url)) return t;
      return {
        ...t,
        title: probe.title || t.title,
        faviconUrl: probe.faviconUrl ?? t.faviconUrl,
        embeddableInIframe: probe.embeddableInIframe,
        probeData: probe,
        loading: probe.embeddableInIframe ? t.loading : false,
      };
    }),
  };
}

export function patchTabMeta(
  state: BrowserState,
  tabId: string,
  patch: Partial<Pick<BrowserTab, "title" | "faviconUrl" | "loading" | "forceIframe" | "url" | "canonicalUrl" | "reloadNonce">>,
): BrowserState {
  return {
    ...state,
    tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, ...patch } : t)),
  };
}

export function reloadTabState(state: BrowserState, tabId: string, now = Date.now()): BrowserState {
  return {
    ...state,
    tabs: state.tabs.map((t) =>
      t.id === tabId
        ? {
            ...t,
            loading: true,
            sleeping: false,
            lastActiveAt: now,
            reloadNonce: t.reloadNonce + 1,
          }
        : t,
    ),
  };
}

export function closeTab(state: BrowserState, tabId: string): { state: BrowserState; closedIds: string[] } {
  const target = state.tabs.find((t) => t.id === tabId);
  if (!target) return { state, closedIds: [] };
  const tabs = state.tabs.filter((t) => t.id !== tabId);
  const activeTabId = state.activeTabId === tabId ? null : state.activeTabId;
  return { state: { ...state, tabs, activeTabId }, closedIds: [tabId] };
}

/** 关闭除目标标签外的其他全部网页标签 */
export function closeOtherTabs(state: BrowserState, keepTabId: string): { state: BrowserState; closedIds: string[] } {
  const closedIds: string[] = [];
  const tabs = state.tabs.filter((t) => {
    if (t.id === keepTabId) return true;
    closedIds.push(t.id);
    return false;
  });
  const activeTabId = state.activeTabId && tabs.some((t) => t.id === state.activeTabId) ? state.activeTabId : null;
  return { state: { ...state, tabs, activeTabId }, closedIds };
}

/** 关闭全部网页标签 */
export function closeAllTabs(state: BrowserState): { state: BrowserState; closedIds: string[] } {
  if (state.tabs.length === 0) return { state, closedIds: [] };
  const closedIds = state.tabs.map((t) => t.id);
  return { state: { ...state, tabs: [], activeTabId: null }, closedIds };
}

export function setAlwaysExternalDomain(state: BrowserState, rawHostOrUrl: string, enabled: boolean): BrowserState {
  const host = rawHostOrUrl.includes("://") ? extractHostname(rawHostOrUrl) : rawHostOrUrl.trim().toLowerCase();
  if (!host) return state;
  const set = new Set(state.alwaysExternalDomains.map((d) => d.toLowerCase()));
  if (enabled) set.add(host);
  else set.delete(host);
  return { ...state, alwaysExternalDomains: [...set] };
}

/**
 * 从本地持久化恢复临时打开的网页标签与域名偏好：
 * - 所有恢复的标签初始均为 sleeping: true、activeTabId: null，绝不在首屏自动挂载加载；
 * - 已移除左侧栏常驻网页书签能力，历史 User.railPins 中的 web:v1:... 与旧缓存中 pinned: true 条目一律忽略。
 */
export function hydrateBrowserState(params: {
  persistedTabs: readonly PersistedBrowserTab[];
  alwaysExternalDomains: readonly string[];
  /** 兼容历史数据传入：不再从 User.railPins 水合常驻网页书签 */
  railPins?: readonly string[];
}): BrowserState {
  const byCanonical = new Map<string, BrowserTab>();

  for (const item of params.persistedTabs) {
    if (item.pinned) continue;
    const parsed = parseHttpUrl(item.url);
    if (!parsed) continue;
    const url = parsed.toString();
    const canonicalUrl = canonicalizeTabUrl(url);
    if (byCanonical.has(canonicalUrl)) continue;
    byCanonical.set(canonicalUrl, {
      id: item.id || createTabId(item.lastActiveAt || Date.now()),
      url,
      canonicalUrl,
      title: item.title?.trim() || fallbackTitleFromUrl(url),
      faviconUrl: item.faviconUrl ?? `${parsed.origin}/favicon.ico`,
      loading: false,
      embeddableInIframe: null,
      forceIframe: false,
      probeData: null,
      lastActiveAt: Number.isFinite(item.lastActiveAt) ? item.lastActiveAt : 0,
      sleeping: true,
      reloadNonce: 0,
      history: [url],
      historyIndex: 0,
    });
  }

  const alwaysExternalDomains = [
    ...new Set(params.alwaysExternalDomains.map((d) => d.trim().toLowerCase()).filter(Boolean)),
  ];

  return {
    tabs: [...byCanonical.values()].slice(0, BROWSER_MAX_TABS),
    activeTabId: null,
    alwaysExternalDomains,
  };
}

export function serializeTabsForStorage(tabs: readonly BrowserTab[]): PersistedBrowserTab[] {
  return tabs.slice(0, BROWSER_MAX_TABS).map((t) => ({
    id: t.id,
    url: t.url,
    title: t.title,
    faviconUrl: t.faviconUrl,
    lastActiveAt: t.lastActiveAt,
  }));
}
