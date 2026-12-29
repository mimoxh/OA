"use client";

/**
 * 顶部搜索栏的范围和关键词：Web 页面顶栏、桌面窗口顶栏、⌘K 面板和页面里的列表共用这一份。
 * 页面登记自己的范围（如「当前项目」）后，关键词交给页面过滤；没有登记、页签不能过滤或本人选了「全局」时是全局搜索。
 */
import { useSyncExternalStore } from "react";

export type SearchScope = {
  /** 页面据此取自己的关键词，如 project:<id> */
  id: string;
  label: string;
  placeholder: string;
  /** 当前页签能不能按关键词过滤；不能时搜索栏回到全局 */
  filterable: boolean;
};
export type SearchState = {
  query: string;
  /** 本人在有页面范围的页面上选了「全局」 */
  global: boolean;
  scope: SearchScope | null;
};

const INITIAL: SearchState = { query: "", global: false, scope: null };
let state = INITIAL;
const subs = new Set<() => void>();

function update(patch: Partial<SearchState>) {
  state = { ...state, ...patch };
  for (const notify of subs) notify();
}
function subscribe(notify: () => void) {
  subs.add(notify);
  return () => {
    subs.delete(notify);
  };
}

export const getSearchState = () => state;
export const setSearchQuery = (query: string) => update({ query });
export const setSearchGlobal = (global: boolean) => update({ global });
/** 换页面时清掉关键词和范围选择；范围由页面自己登记和注销 */
export const resetSearch = () => update({ query: "", global: false });

export function registerSearchScope(scope: SearchScope): () => void {
  update({ scope });
  return () => {
    if (state.scope === scope) update({ scope: null });
  };
}

/** 关键词现在是否用来过滤当前页面 */
export const searchesPage = (s: SearchState) => !!s.scope?.filterable && !s.global;
/** 页面 id 应该用来过滤的关键词；不归它过滤时为空 */
export const scopedQuery = (s: SearchState, id: string) => (searchesPage(s) && s.scope?.id === id ? s.query.trim() : "");

export const useSearchState = () => useSyncExternalStore(subscribe, getSearchState, () => INITIAL);
export const useScopedQuery = (id: string) =>
  useSyncExternalStore(
    subscribe,
    () => scopedQuery(state, id),
    () => "",
  );
