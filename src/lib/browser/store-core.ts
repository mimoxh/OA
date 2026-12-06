/**
 * 内置网页浏览器标签状态机与 Keep-Alive 保活池（纯函数，无 React / DOM 依赖，可直接由单元测试验证）。
 */
import type { WebProbeResult } from "./types";
import { canonicalizeTabUrl, extractHostname, fallbackTitleFromUrl, parseHttpUrl, type RailWebPin } from "./url";

export const BROWSER_KEEP_ALIVE_LIMIT = 6;
export const BROWSER_MAX_TABS = 40;

export type BrowserTab = {
  id: string;
  url: string;
  canonicalUrl: string;
  title: string;
  faviconUrl: string | null;
  pinned: boolean;
  pinKey: string | null;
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
    pinned?: boolean;
    pinKey?: string | null;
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
      pinned: input.pinned ? true : existing.pinned,
      pinKey: input.pinKey ?? existing.pinKey,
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
    pinned: Boolean(input.pinned),
    pinKey: input.pinKey ?? null,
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
  // 限制总标签数量：优先淘汰最旧的非固定且非激活临时标签
  while (nextTabs.length > BROWSER_MAX_TABS) {
    const removable = nextTabs
      .filter((t) => !t.pinned && t.id !== newTab.id && t.id !== state.activeTabId)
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

export function setTabPinnedState(state: BrowserState, tabId: string, pinned: boolean, pinKey: string | null): BrowserState {
  const target = state.tabs.find((t) => t.id === tabId);
  if (!target) return state;
  // 若取消固定的是未激活且已休眠的书签，顺带从侧边栏移除以保持整洁
  if (!pinned && target.sleeping && state.activeTabId !== tabId) {
    return {
      ...state,
      tabs: state.tabs.filter((t) => t.id !== tabId),
    };
  }
  return {
    ...state,
    tabs: state.tabs.map((t) => (t.id === tabId ? { ...t, pinned, pinKey } : t)),
  };
}

export function closeTab(state: BrowserState, tabId: string): { state: BrowserState; closedIds: string[] } {
  const target = state.tabs.find((t) => t.id === tabId);
  if (!target) return { state, closedIds: [] };
  const tabs = state.tabs.filter((t) => t.id !== tabId);
  const activeTabId = state.activeTabId === tabId ? null : state.activeTabId;
  return { state: { ...state, tabs, activeTabId }, closedIds: [tabId] };
}

/** 关闭其他非固定网页标签（保留目标标签及所有已固定书签） */
export function closeOtherTabs(state: BrowserState, keepTabId: string): { state: BrowserState; closedIds: string[] } {
  const closedIds: string[] = [];
  const tabs = state.tabs.filter((t) => {
    if (t.id === keepTabId || t.pinned) return true;
    closedIds.push(t.id);
    return false;
  });
  const activeTabId = state.activeTabId && tabs.some((t) => t.id === state.activeTabId) ? state.activeTabId : null;
  return { state: { ...state, tabs, activeTabId }, closedIds };
}

/** 关闭全部临时（未固定）网页标签 */
export function closeAllTemporaryTabs(state: BrowserState): { state: BrowserState; closedIds: string[] } {
  const closedIds: string[] = [];
  const tabs = state.tabs.filter((t) => {
    if (t.pinned) return true;
    closedIds.push(t.id);
    return false;
  });
  const activeTabId = state.activeTabId && tabs.some((t) => t.id === state.activeTabId) ? state.activeTabId : null;
  return { state: { ...state, tabs, activeTabId }, closedIds };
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
 * 合并服务端固定书签 + 本地持久化临时标签与域名偏好：
 * 所有恢复的标签初始均为 sleeping: true、activeTabId: null，绝不在首屏自动挂载加载。
 */
export function hydrateBrowserState(params: {
  serverPins: readonly RailWebPin[];
  persistedTabs: readonly PersistedBrowserTab[];
  alwaysExternalDomains: readonly string[];
}): BrowserState {
  const byCanonical = new Map<string, BrowserTab>();

  // 1. 先载入服务端固定书签（跨设备同步源）
  for (let i = 0; i < params.serverPins.length; i++) {
    const pin = params.serverPins[i];
    const parsed = parseHttpUrl(pin.url);
    if (!parsed) continue;
    const url = parsed.toString();
    const canonicalUrl = canonicalizeTabUrl(url);
    if (byCanonical.has(canonicalUrl)) continue;
    byCanonical.set(canonicalUrl, {
      id: `pin_${i}_${canonicalUrl.length}`,
      url,
      canonicalUrl,
      title: pin.title || fallbackTitleFromUrl(url),
      faviconUrl: pin.faviconUrl ?? `${parsed.origin}/favicon.ico`,
      pinned: true,
      pinKey: pin.key,
      loading: false,
      embeddableInIframe: null,
      forceIframe: false,
      probeData: null,
      lastActiveAt: 0,
      sleeping: true,
      reloadNonce: 0,
      history: [url],
      historyIndex: 0,
    });
  }

  // 2. 合并本地持久化标签（恢复临时打开的标签与原有 id/title，统一保持 sleeping: true 懒加载）
  for (const item of params.persistedTabs) {
    const parsed = parseHttpUrl(item.url);
    if (!parsed) continue;
    const url = parsed.toString();
    const canonicalUrl = canonicalizeTabUrl(url);
    const existing = byCanonical.get(canonicalUrl);
    if (existing) {
      // 保留服务端固定状态，补充更完整的标题/图标/时间
      byCanonical.set(canonicalUrl, {
        ...existing,
        id: item.id || existing.id,
        title: existing.title || item.title || fallbackTitleFromUrl(url),
        faviconUrl: existing.faviconUrl ?? item.faviconUrl ?? `${parsed.origin}/favicon.ico`,
        lastActiveAt: Number.isFinite(item.lastActiveAt) ? item.lastActiveAt : 0,
      });
      continue;
    }
    // 若本地记录标为 pinned 但服务端已取消固定，尊重服务端（仍可丢弃或降级为非固定；这里只恢复非固定临时标签）
    if (item.pinned) continue;
    byCanonical.set(canonicalUrl, {
      id: item.id || createTabId(item.lastActiveAt || Date.now()),
      url,
      canonicalUrl,
      title: item.title?.trim() || fallbackTitleFromUrl(url),
      faviconUrl: item.faviconUrl ?? `${parsed.origin}/favicon.ico`,
      pinned: false,
      pinKey: null,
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

/** 服务端 railPins 变化时（如多标签页同步或 revalidatePath）平滑合并固定书签而不打断当前已打开页面 */
export function syncServerPinsIntoState(state: BrowserState, serverPins: readonly RailWebPin[]): BrowserState {
  const pinMap = new Map(serverPins.map((p) => [p.canonicalUrl, p]));
  const updatedTabs: BrowserTab[] = [];
  const seen = new Set<string>();

  for (const tab of state.tabs) {
    seen.add(tab.canonicalUrl);
    const serverPin = pinMap.get(tab.canonicalUrl);
    if (serverPin) {
      updatedTabs.push({
        ...tab,
        pinned: true,
        pinKey: serverPin.key,
        title: tab.title || serverPin.title,
        faviconUrl: tab.faviconUrl ?? serverPin.faviconUrl,
      });
    } else if (tab.pinned) {
      // 服务端已取消固定：若休眠且未激活则移除，否则降级为普通标签
      if (!tab.sleeping || state.activeTabId === tab.id) {
        updatedTabs.push({ ...tab, pinned: false, pinKey: null });
      }
    } else {
      updatedTabs.push(tab);
    }
  }

  // 补充服务端新增的固定书签（默认懒加载休眠）
  for (let i = 0; i < serverPins.length; i++) {
    const pin = serverPins[i];
    if (seen.has(pin.canonicalUrl)) continue;
    const parsed = parseHttpUrl(pin.url);
    if (!parsed) continue;
    updatedTabs.push({
      id: createTabId(Date.now() + i),
      url: parsed.toString(),
      canonicalUrl: pin.canonicalUrl,
      title: pin.title || fallbackTitleFromUrl(pin.url),
      faviconUrl: pin.faviconUrl ?? `${parsed.origin}/favicon.ico`,
      pinned: true,
      pinKey: pin.key,
      loading: false,
      embeddableInIframe: null,
      forceIframe: false,
      probeData: null,
      lastActiveAt: 0,
      sleeping: true,
      reloadNonce: 0,
      history: [parsed.toString()],
      historyIndex: 0,
    });
  }

  return { ...state, tabs: updatedTabs.slice(0, BROWSER_MAX_TABS) };
}

export function serializeTabsForStorage(tabs: readonly BrowserTab[]): PersistedBrowserTab[] {
  return tabs.slice(0, BROWSER_MAX_TABS).map((t) => ({
    id: t.id,
    url: t.url,
    title: t.title,
    faviconUrl: t.faviconUrl,
    pinned: t.pinned,
    lastActiveAt: t.lastActiveAt,
  }));
}
