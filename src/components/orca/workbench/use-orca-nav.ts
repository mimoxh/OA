"use client";

import { useCallback } from "react";
import { useSearchParams } from "next/navigation";
import { buildOrcaHref, parseOrcaNav, type OrcaNav } from "@/lib/orca/v3/ui-shared";

/** /orca 六视图导航：pushState 驱动，useSearchParams 读取，支持前进后退与深链。 */
export function useOrcaNav() {
  const sp = useSearchParams();
  const nav = parseOrcaNav(sp);

  const go = useCallback((partial: Partial<OrcaNav>) => {
    const cur = parseOrcaNav(new URLSearchParams(window.location.search));
    const next: OrcaNav = { tab: partial.tab ?? cur.tab };
    // tab 切换时默认清空对象参数，除非显式传入
    const keys = ["project", "bot", "item", "worker", "session", "q"] as const;
    for (const k of keys) {
      if (k in partial) {
        const v = partial[k];
        if (v) next[k] = v;
      } else if (!partial.tab || partial.tab === cur.tab) {
        if (cur[k]) next[k] = cur[k];
      }
    }
    window.history.pushState(null, "", buildOrcaHref(next));
  }, []);

  const href = useCallback((partial: Partial<OrcaNav>) => {
    const cur = parseOrcaNav(new URLSearchParams(typeof window !== "undefined" ? window.location.search : ""));
    const next: OrcaNav = { tab: partial.tab ?? cur.tab };
    const keys = ["project", "bot", "item", "worker", "session", "q"] as const;
    for (const k of keys) {
      if (k in partial) {
        const v = partial[k];
        if (v) next[k] = v;
      }
    }
    return buildOrcaHref(next);
  }, []);

  return { nav, go, href };
}

/** 服务端下发的 /orca?... 深链字符串 → 导航 partial（供跨对象链接统一走 go/href）。 */
export function navFromServerHref(href: string): Partial<OrcaNav> | null {
  if (!href.startsWith("/orca")) return null;
  const qs = href.includes("?") ? href.split("?")[1] : "";
  return parseOrcaNav(new URLSearchParams(qs));
}
