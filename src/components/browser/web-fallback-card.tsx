"use client";

import { ExternalLink, Globe, Monitor, ShieldAlert, Sparkles } from "lucide-react";
import type { BrowserTab } from "@/lib/browser/store-core";
import { extractHostWithPort, extractHostname } from "@/lib/browser/url";
import { openInSystemBrowser } from "@/lib/desktop-bridge";
import { WebFavicon } from "./web-favicon";

function reasonBadge(blockReason: string | null): string {
  if (!blockReason) return "站点禁止页内嵌入";
  if (blockReason.startsWith("x-frame-options")) return `防嵌入策略（${blockReason}）`;
  if (blockReason.startsWith("csp:")) return "CSP frame-ancestors 限制";
  if (blockReason === "mixed-content") return "HTTPS 安全限制（混合内容）";
  if (blockReason === "content-disposition: attachment") return "附件下载资源";
  if (blockReason === "ssrf_blocked" || blockReason === "private_lan_blocked") return "服务端探测已拦截";
  if (blockReason === "unreachable") return "服务端暂无法直连";
  return blockReason;
}

/**
 * Web 端防嵌降级「网页概览与智能阅读卡」：
 * 目标站点禁止 iframe 嵌入时绝不展示浏览器报错灰框，直接呈现图标、标题、摘要预览与 AI 总结 / 系统浏览器打开入口。
 */
export function WebFallbackCard({
  tab,
  canUseAi,
  alwaysExternal,
  onToggleAlwaysExternal,
  onAskAi,
  onForceIframe,
}: {
  tab: BrowserTab;
  canUseAi: boolean;
  alwaysExternal: boolean;
  onToggleAlwaysExternal: (checked: boolean) => void;
  onAskAi: () => void;
  onForceIframe?: () => void;
}) {
  const probe = tab.probeData;
  const hostname = extractHostname(tab.url);
  const hostPort = extractHostWithPort(tab.url);
  const canTryDirectEmbed = probe?.blockReason === "unreachable" || probe?.blockReason === "private_lan_blocked";

  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-start overflow-y-auto bg-sidebar/60 px-4 py-8 sm:px-6 sm:py-12"
      data-browser-fallback-card
    >
      <div className="w-full max-w-2xl overflow-hidden rounded-2xl border border-line bg-white shadow-card">
        {/* 站点头 */}
        <div className="border-b border-line bg-sidebar/50 px-5 py-5 sm:px-6">
          <div className="flex items-start gap-3.5">
            <div className="flex size-11 shrink-0 items-center justify-center rounded-xl border border-line bg-white shadow-card">
              <WebFavicon url={tab.url} faviconUrl={tab.faviconUrl} size={28} />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="break-words text-[17px] font-semibold leading-snug text-ink">{tab.title}</h2>
              <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-ink-3">
                <span className="inline-flex max-w-full items-center gap-1 truncate font-mono text-ink-2">
                  <Globe className="size-3.5 shrink-0" />
                  <span className="truncate">{hostPort}</span>
                </span>
                <span className="inline-flex items-center gap-1 rounded-full bg-tag-yellow px-2 py-0.5 text-[11px] font-medium text-tag-yellow-ink">
                  <ShieldAlert className="size-3 shrink-0" />
                  {reasonBadge(probe?.blockReason ?? null)}
                </span>
              </div>
            </div>
          </div>
          {probe?.blockDetail && (
            <p className="mt-3 text-xs leading-relaxed text-ink-2">{probe.blockDetail}</p>
          )}
        </div>

        {/* 摘要与正文预览 */}
        <div className="space-y-4 px-5 py-5 sm:px-6">
          {probe?.description && (
            <div>
              <div className="mb-1 text-[11px] font-medium uppercase tracking-wide text-ink-3">网页简介</div>
              <p className="text-[13.5px] leading-relaxed text-ink">{probe.description}</p>
            </div>
          )}

          {probe?.textSnippet ? (
            <div>
              <div className="mb-1.5 text-[11px] font-medium uppercase tracking-wide text-ink-3">正文节选预览</div>
              <div className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-line bg-sidebar/50 px-3.5 py-3 text-[13px] leading-6 text-ink-2">
                {probe.textSnippet}
              </div>
            </div>
          ) : (
            <div className="rounded-lg border border-dashed border-line-strong bg-sidebar/40 px-4 py-3 text-xs leading-relaxed text-ink-3">
              该网页需要登录态或由前端动态渲染，未能提取静态正文摘录；你可以直接在系统浏览器中打开完整页面。
            </div>
          )}

          {/* 主操作按钮组 */}
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              onClick={() => openInSystemBrowser(tab.url)}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-accent px-4 text-[13px] font-medium text-white shadow-card transition-colors hover:bg-accent-hover"
              data-browser-card-open-external
            >
              <ExternalLink className="size-4" />
              在系统浏览器新标签页打开
            </button>

            {canUseAi && (
              <button
                type="button"
                onClick={onAskAi}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-accent/35 bg-accent-soft px-3.5 text-[13px] font-medium text-accent-hover transition-colors hover:bg-accent-soft/80"
                data-browser-card-ai-summarize
              >
                <Sparkles className="size-4" />
                让 AI 总结此页
              </button>
            )}

            {canTryDirectEmbed && onForceIframe && (
              <button
                type="button"
                onClick={onForceIframe}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg border border-line-strong bg-white px-3 text-[13px] text-ink-2 transition-colors hover:bg-hover hover:text-ink"
              >
                尝试页内加载
              </button>
            )}
          </div>

          {/* 记住域名偏好 */}
          <label className="flex cursor-pointer items-center gap-2 rounded-lg border border-line bg-sidebar/40 px-3 py-2 text-xs text-ink-2 hover:bg-hover/60">
            <input
              type="checkbox"
              checked={alwaysExternal}
              onChange={(e) => onToggleAlwaysExternal(e.target.checked)}
              className="size-3.5 rounded border-line-strong accent-accent"
              data-browser-remember-external
            />
            <span className="min-w-0 break-all">
              记住 <span className="font-mono font-medium text-ink">{hostname}</span>，以后点击直接在系统浏览器打开
            </span>
          </label>
        </div>

        {/* 桌面客户端原生多 WebView 提示 */}
        <div className="flex items-center gap-2 border-t border-line bg-sidebar/40 px-5 py-2.5 text-[11.5px] text-ink-3 sm:px-6">
          <Monitor className="size-3.5 shrink-0" />
          <span>使用 OA 桌面客户端可启用原生多 WebView 浏览器内核，在软件内直接打开任意网站，不受站点嵌入限制。</span>
        </div>
      </div>
    </div>
  );
}
