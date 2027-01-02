"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Command } from "cmdk";
import { Dialog as D } from "radix-ui";
import { BookUser, CornerDownLeft, FileText, GitBranch, Globe, Inbox, LayoutGrid, Loader2, MessageCircle, Search, ShieldCheck, Sparkles, Workflow } from "lucide-react";
import { NAV_MODULES, workflowEntry } from "@/lib/nav";
import { hasPermission } from "@/lib/permissions";
import { looksLikeInstruction } from "@/lib/ai/studio/shared";
import { looksLikeWebUrlInput } from "@/lib/browser/url";
import { TRUST_SETTINGS_HREF, WORKFLOW_TODO_HREF } from "@/lib/inbox/shared";
import { cn } from "@/lib/utils";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { useBrowser } from "@/components/browser/browser-store";
import { getSearchState } from "./topbar-search-store";

/** badge：标题前的短徽标，如任务编号「TSK-12」、交付物版本「第三版」 */
export type SearchHit = { type: string; group: string; id: string; title: string; subtitle?: string; badge?: string; href: string; icon?: string };

const OPEN_EVENT = "command-palette:open";
export function openCommandPalette() {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

export function CommandPalette({ permissions, enabledApps, showOrca = false }: { permissions: string[]; enabledApps: string[]; showOrca?: boolean }) {
  const router = useRouter();
  const studio = useAiStudio();
  const browser = useBrowser();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [loading, setLoading] = useState(false);
  const openRef = useRef(open);
  useEffect(() => {
    openRef.current = open;
  }, [open]);

  useEffect(() => {
    // 顶部搜索栏里有关键词就带进来；上次带进来的词在搜索栏清空后不再留着
    let carried = "";
    const onOpen = () => {
      const keyword = getSearchState().query.trim();
      const last = carried;
      setQ((v) => keyword || (v === last ? "" : v));
      carried = keyword;
      setOpen(true);
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        if (openRef.current) setOpen(false);
        else onOpen();
      }
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (!q.trim()) return;
    const ctrl = new AbortController();
    const t = setTimeout(() => {
      setLoading(true);
      fetch(`/api/search?q=${encodeURIComponent(q.trim())}`, { signal: ctrl.signal })
        .then((r) => r.json())
        .then((d) => setHits(d.results ?? []))
        .catch(() => {})
        .finally(() => setLoading(false));
    }, 180);
    return () => {
      clearTimeout(t);
      ctrl.abort();
    };
  }, [q]);

  const go = (href: string) => {
    setOpen(false);
    setQ("");
    browser?.deactivate();
    router.push(href);
  };

  const webUrl = looksLikeWebUrlInput(q);
  const openWeb = () => {
    if (!webUrl || !browser) return;
    setOpen(false);
    setQ("");
    browser.openUrl(webUrl);
  };
  const webItem =
    webUrl && browser ? (
      <Command.Group heading="内置浏览器">
        <Command.Item
          value="__open_web_url__"
          onSelect={openWeb}
          className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm data-[selected=true]:bg-active"
          data-cmdk-open-web
        >
          <Globe className="size-4 shrink-0 text-ink-2" />
          <span className="min-w-0 flex-1 truncate text-ink">
            在内置浏览器中打开：<span className="font-mono font-medium">{webUrl}</span>
          </span>
          <CornerDownLeft className="size-3.5 shrink-0 text-ink-3" />
        </Command.Item>
      </Command.Group>
    ) : null;

  // 自然语言指令交给 AI Studio：打开右侧侧栏、携带当前页面情境并立即发送
  const askAi = () => {
    const text = q.trim();
    if (!text || !studio?.enabled) return;
    setOpen(false);
    setQ("");
    studio.run(text);
  };
  const aiItem =
    studio?.enabled && q.trim() ? (
      <Command.Group heading="AI Studio">
        <Command.Item
          value="__ai_studio__"
          onSelect={askAi}
          className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm data-[selected=true]:bg-active"
          data-cmdk-ai-studio
        >
          <Sparkles className="size-4 shrink-0 text-ink-2" />
          <span className="min-w-0 flex-1 truncate text-ink">
            让 AI Studio 执行：<span className="font-medium">{q.trim()}</span>
          </span>
          <kbd className="shrink-0 rounded border border-line px-1 font-mono text-[10px] text-ink-3">⌘↵</kbd>
        </Command.Item>
      </Command.Group>
    ) : null;
  const aiFirst = !!aiItem && looksLikeInstruction(q);

  const groups = (q.trim() ? hits : []).reduce<Record<string, SearchHit[]>>((acc, h) => {
    (acc[h.group] ??= []).push(h);
    return acc;
  }, {});

  const workflows = workflowEntry(permissions);
  const pages = [
    { href: "/messages", label: "消息", module: "导航", color: "var(--dot-blue)", Icon: MessageCircle },
    { href: WORKFLOW_TODO_HREF, label: "待我处理", module: "收件箱", color: "var(--ink-3)", Icon: Inbox },
    { href: "/inbox", label: "收件箱通知", module: "收件箱", color: "var(--ink-3)", Icon: Inbox },
    ...(hasPermission(permissions, "ai:use") ? [{ href: TRUST_SETTINGS_HREF, label: "AI 权限与免确认", module: "设置", color: "var(--ink-3)", Icon: ShieldCheck }] : []),
    ...(workflows ? [{ href: workflows, label: "工作流", module: "导航", color: "var(--dot-violet)", Icon: Workflow }] : []),
    { href: "/work", label: "工作台", module: "导航", color: "var(--ink-3)", Icon: LayoutGrid },
    ...(showOrca ? [{ href: "/orca", label: "Orca 研发", module: "扩展插件", color: "var(--brand)", Icon: GitBranch }] : []),
    { href: "/contacts", label: "通讯录", module: "导航", color: "var(--ink-3)", Icon: BookUser },
    ...NAV_MODULES.filter((m) => enabledApps.includes(m.key) && hasPermission(permissions, m.perm)).flatMap((m) =>
      m.items
        .filter((i) => !i.perm || hasPermission(permissions, i.perm))
        .map((i) => ({ ...i, module: m.label, color: m.color, Icon: m.icon })),
    ),
  ];

  return (
    <D.Root open={open} onOpenChange={setOpen}>
      <D.Portal>
        <D.Overlay className="oa-overlay fixed inset-0 z-50 bg-ink/28" />
        <D.Content aria-modal="true" className="oa-pop-panel fixed left-1/2 top-[13vh] z-50 w-[calc(100vw-2rem)] max-w-[640px] -translate-x-1/2 overflow-hidden rounded-[12px] border border-line shadow-pop focus:outline-none">
          <D.Title className="sr-only">全局搜索</D.Title>
          <D.Description className="sr-only">搜索文档、客户、订单、项目等</D.Description>
          <Command
            shouldFilter={false}
            loop
            className="flex flex-col"
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && aiItem) {
                e.preventDefault();
                askAi();
              }
            }}
          >
            <div className="oa-input flex items-center gap-2 border-b border-line px-4">
              {loading ? <Loader2 className="size-4 animate-spin text-ink-3" /> : <Search className="size-4 text-ink-3" />}
              <Command.Input
                value={q}
                onValueChange={setQ}
                placeholder={
                  studio?.enabled
                    ? "搜索文档、客户、项目…，输入网址打开网页，或输入指令交给 AI Studio"
                    : "搜索聊天消息、文档、客户、项目…，或直接输入网址打开网页"
                }
                className="h-12 flex-1 bg-transparent text-[15px] outline-none placeholder:text-ink-3"
              />
            </div>
            <Command.List className="max-h-[420px] overflow-y-auto p-1.5 [&_[cmdk-group-heading]]:px-2 [&_[cmdk-group-heading]]:py-1.5 [&_[cmdk-group-heading]]:text-xs [&_[cmdk-group-heading]]:text-ink-3">
              {webItem}
              {aiFirst && aiItem}
              {q.trim() && !loading && Object.keys(groups).length === 0 && !aiItem && !webItem && (
                <Command.Empty className="py-10 text-center text-sm text-ink-3">没有找到「{q}」相关结果</Command.Empty>
              )}
              {Object.entries(groups).map(([group, items]) => (
                <Command.Group key={group} heading={group}>
                  {items.map((h) => (
                    <Command.Item
                      key={h.type + h.id}
                      value={h.type + h.id}
                      onSelect={() => go(h.href)}
                      className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm data-[selected=true]:bg-hover"
                    >
                      <span className="flex size-5 items-center justify-center text-base">
                        {h.icon ?? <FileText className="size-4 text-ink-3" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="flex min-w-0 items-center gap-1.5">
                          {h.badge && (
                            <span
                              data-search-badge={h.type}
                              className={cn(
                                "shrink-0 rounded-[5px] px-1.5 font-mono text-[11px] font-medium leading-[18px] tabular-nums",
                                h.type === "deliverable" ? "bg-active text-ink" : "bg-hover text-ink-3",
                              )}
                            >
                              {h.badge}
                            </span>
                          )}
                          <span className="truncate text-ink">{h.title || "无标题"}</span>
                        </span>
                        {h.subtitle && <span className="block truncate text-xs text-ink-3">{h.subtitle}</span>}
                      </span>
                      <CornerDownLeft className="size-3.5 text-ink-3 opacity-0 [[data-selected=true]_&]:opacity-100" />
                    </Command.Item>
                  ))}
                </Command.Group>
              ))}
              {!aiFirst && aiItem}
              {!q.trim() && (
                <Command.Group heading="跳转到">
                  {pages.map((p) => (
                    <Command.Item
                      key={p.href}
                      value={p.href}
                      onSelect={() => go(p.href)}
                      className="flex cursor-pointer items-center gap-2.5 rounded-md px-2 py-1.5 text-sm data-[selected=true]:bg-hover"
                    >
                      <p.Icon className="size-4 text-ink-2" />
                      <span className="text-ink">{p.label}</span>
                      <span className="text-xs text-ink-3">{p.module}</span>
                    </Command.Item>
                  ))}
                </Command.Group>
              )}
            </Command.List>
          </Command>
        </D.Content>
      </D.Portal>
    </D.Root>
  );
}
