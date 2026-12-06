"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState, useTransition, type ReactNode } from "react";
import { toast } from "sonner";
import {
  BookUser,
  BotMessageSquare,
  CalendarDays,
  ExternalLink,
  FileText,
  Inbox,
  LayoutGrid,
  Link2,
  LogOut,
  MessageCircle,
  PanelLeftClose,
  PanelLeftOpen,
  PinOff,
  X,
  Search,
  Settings,
  Sparkles,
  UserRound,
} from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuLabel, MenuTrigger } from "@/components/ui/menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { copyWithToast } from "@/lib/clipboard";
import { NAV_MODULES } from "@/lib/nav";
import { firstAdminPage, hasPermission, type Permission } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { logout } from "@/app/login/actions";
import { openCommandPalette } from "./command-palette";
import { useUnreadCount } from "./use-unread";
import { resetIm, useTotalUnread } from "@/components/im/store";
import { stopRealtime } from "@/components/realtime/provider";
import { setDesktopUnreadBadge } from "@/lib/desktop-bridge";
import { setMobileSessionUser } from "@/lib/mobile-bridge";
import { setRailOrder, setRailPin } from "@/app/(app)/work/actions";
import { closeRecentDoc } from "@/app/(app)/docs/recent-actions";
import { DOC_META_EVENT, type DocMetaDetail } from "@/components/docs/events";
import type { RailProject, RailRecentDoc } from "@/lib/shell/rail";
import { RECENT_DOC_EVENT } from "./rail-events";
import { MobileTabBar } from "@/components/mobile/mobile-tab-bar";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { useAiPendingCount } from "@/components/ai-studio/pending-count";
import { useBrowser } from "@/components/browser/browser-store";
import { RailWebSection } from "@/components/browser/rail-web-section";

export type ShellUser = {
  id: string;
  name: string;
  email: string;
  avatarColor: string;
  roleName: string;
  permissions: string[];
};

function RailItem({
  href,
  icon,
  label,
  active,
  badge,
  expanded = false,
  onClick,
}: {
  href?: string;
  icon: ReactNode;
  label: string;
  active?: boolean;
  badge?: ReactNode;
  expanded?: boolean;
  onClick?: () => void;
}) {
  const body = expanded ? (
    <>
      <span
        className={cn(
          "relative flex size-7 shrink-0 items-center justify-center rounded-md transition-colors [&>svg]:size-[18px]",
          active ? "text-accent" : "text-ink-2",
        )}
      >
        {icon}
        {badge}
      </span>
      <span className={cn("min-w-0 flex-1 truncate text-[13px]", active ? "font-medium text-ink" : "text-ink-2")}>{label}</span>
    </>
  ) : (
    <>
      <span
        className={cn(
          "relative flex size-9 items-center justify-center rounded-lg transition-colors [&>svg]:size-5",
          active ? "bg-active text-accent" : "text-ink-2 hover:bg-hover",
        )}
      >
        {icon}
        {badge}
      </span>
      <span className={cn("max-w-full truncate px-0.5 text-[11px] leading-tight", active ? "text-ink" : "text-ink-2")}>{label}</span>
    </>
  );
  const cls = expanded
    ? cn("flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition-colors", active ? "bg-active" : "hover:bg-hover")
    : "flex w-full flex-col items-center gap-0.5 py-1";
  return href ? (
    // 由外层容器负责拖拽排序，链接本身不参与原生拖拽
    <Link href={href} className={cls} draggable={false} onClick={onClick}>
      {body}
    </Link>
  ) : (
    <button onClick={onClick} className={cls}>
      {body}
    </button>
  );
}

/** 固定到侧边栏的应用或项目：右键可在新标签页打开或移除 */
function PinnedMenu({ pinKey, href, children }: { pinKey: string; href: string; children: ReactNode }) {
  const [pending, startTransition] = useTransition();
  const unpin = () =>
    startTransition(async () => {
      const r = await setRailPin(pinKey, false);
      if (!r.ok) toast.error(r.error);
    });
  return (
    <ContextMenuArea
      className={cn("w-full", pending && "opacity-50")}
      getItems={() => [
        { key: "open-new-tab", label: "在新标签页打开", icon: <ExternalLink />, href, external: true },
        { kind: "separator", key: "sep" },
        { key: "unpin", label: "从侧边栏移除", icon: <PinOff />, disabled: pending, onSelect: unpin },
      ]}
    >
      {children}
    </ContextMenuArea>
  );
}

type RailEntry = {
  id: string;
  href: string;
  icon: ReactNode;
  label: string;
  title?: string;
  active: boolean;
  badge?: ReactNode;
  pinKey?: string;
};

/** 按用户保存的顺序排列；未出现在顺序里的入口（新固定的、新启用的）保持默认相对顺序排在后面 */
function applyOrder(entries: RailEntry[], order: string[]) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const head = order.flatMap((id) => byId.get(id) ?? []);
  const seen = new Set(head.map((e) => e.id));
  return [...head, ...entries.filter((e) => !seen.has(e.id))];
}

function docIcon(d: RailRecentDoc) {
  return d.icon || (d.kind === "database" ? "🗃️" : d.kind === "whiteboard" ? "🎨" : "📄");
}

function badgeNode(n: number) {
  return n > 0 ? (
    <span className="absolute -right-1 -top-1 flex h-4 min-w-4 items-center justify-center rounded-full bg-danger px-1 text-[10px] font-medium leading-none text-white">
      {n > 99 ? "99+" : n}
    </span>
  ) : undefined;
}
const RAIL_EXPANDED_KEY = "oa.rail.expanded";

export function AppRail({
  user,
  enabledApps,
  railPins,
  railOrder,
  projects,
  recentDocs,
}: {
  user: ShellUser;
  enabledApps: string[];
  railPins: string[];
  railOrder: string[];
  projects: RailProject[];
  recentDocs: RailRecentDoc[];
}) {
  const pathname = usePathname();
  const studio = useAiStudio();
  const browser = useBrowser();
  const browserActive = Boolean(browser?.activeTabId);
  const unread = useUnreadCount();
  const imUnread = useTotalUnread();
  // 「AI 协作」角标：本人待拍板的单步卡 + 复合计划卡（ai.pending / ai.changed 实时刷新）
  const aiPending = useAiPendingCount(!!studio?.enabled);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    try {
      if (localStorage.getItem(RAIL_EXPANDED_KEY) === "1") {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        setExpanded(true);
      }
    } catch {}
  }, []);

  useEffect(() => {
    document.documentElement.style.setProperty("--rail-w", expanded ? "12rem" : "4rem");
  }, [expanded]);

  const toggleExpanded = () => {
    setExpanded((v) => {
      const next = !v;
      try {
        localStorage.setItem(RAIL_EXPANDED_KEY, next ? "1" : "0");
      } catch {}
      return next;
    });
  };
  const leaveBrowser = () => {
    if (browser?.activeTabId) browser.deactivate();
  };
  const canUse = (app: string, p: Permission) => enabledApps.includes(app) && hasPermission(user.permissions, p);
  const settingsHref = firstAdminPage(user.permissions) ?? "/settings/profile";

  // 未读消息数同步到标签页标题与桌面托盘
  useEffect(() => {
    const base = document.title.replace(/^\(\d+\+?\)\s*/, "");
    document.title = imUnread > 0 ? `(${imUnread > 99 ? "99+" : imUnread}) ${base}` : base;
    setDesktopUnreadBadge(imUnread);
  }, [imUnread, pathname]);

  // 服务端数据变化（固定/取消固定、刷新）时同步到本地状态；拖拽与关闭文档先在本地即时生效
  const orderKey = railOrder.join(",");
  const [order, setOrder] = useState(railOrder);
  const [orderSrc, setOrderSrc] = useState(orderKey);
  if (orderSrc !== orderKey) {
    setOrderSrc(orderKey);
    setOrder(railOrder);
  }
  const docsKey = recentDocs.map((d) => `${d.id}:${d.title}:${d.icon}`).join("|");
  const [docs, setDocs] = useState(recentDocs);
  const [docsSrc, setDocsSrc] = useState(docsKey);
  if (docsSrc !== docsKey) {
    setDocsSrc(docsKey);
    setDocs(recentDocs);
  }
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<{ id: string; before: boolean } | null>(null);

  useEffect(() => {
    const onOpen = (e: Event) => {
      const d = (e as CustomEvent<RailRecentDoc>).detail;
      setDocs((list) => (list.some((x) => x.id === d.id) ? list : [...list, d]));
    };
    const onMeta = (e: Event) => {
      const { id, ...patch } = (e as CustomEvent<DocMetaDetail>).detail;
      setDocs((list) =>
        list.map((x) =>
          x.id === id ? { ...x, ...(patch.title !== undefined && { title: patch.title }), ...(patch.icon !== undefined && { icon: patch.icon }) } : x,
        ),
      );
    };
    window.addEventListener(RECENT_DOC_EVENT, onOpen);
    window.addEventListener(DOC_META_EVENT, onMeta);
    return () => {
      window.removeEventListener(RECENT_DOC_EVENT, onOpen);
      window.removeEventListener(DOC_META_EVENT, onMeta);
    };
  }, []);

  const inCalendar = pathname.startsWith("/oa/calendar");
  const inMod = (href: string) => !inCalendar && (pathname === href || pathname.startsWith(href + "/"));
  const pinnedApps = railPins.flatMap((k) => NAV_MODULES.filter((m) => m.key === k && canUse(m.key, m.perm)));
  const projectById = new Map(projects.map((p) => [p.id, p]));
  const pinnedProjects = canUse("pms", "pms:view") ? railPins.flatMap((k) => projectById.get(k.slice("project:".length)) ?? []) : [];
  const inProject = (id: string) => pathname === `/pms/projects/${id}`;
  const pinnedActive = pinnedApps.some((m) => inMod(m.href)) || pinnedProjects.some((p) => inProject(p.id));
  const workActive = pathname === "/work" || pathname.startsWith("/work/") || (!pinnedActive && NAV_MODULES.some((m) => inMod(m.href)));

  const builtins = [
    { id: "@messages", label: "消息", href: "/messages", icon: <MessageCircle />, show: true, active: pathname.startsWith("/messages"), badge: badgeNode(imUnread) },
    { id: "@inbox", label: "收件箱", href: "/inbox", icon: <Inbox />, show: true, active: pathname.startsWith("/inbox"), badge: badgeNode(unread) },
    { id: "@studio", label: "AI 协作", href: "/studio", icon: <BotMessageSquare />, show: !!studio?.enabled, active: pathname.startsWith("/studio"), badge: badgeNode(aiPending) },
    { id: "@docs", label: "云文档", href: "/docs", icon: <FileText />, show: canUse("docs", "docs:view"), active: pathname.startsWith("/docs") },
    { id: "@calendar", label: "日历", href: "/oa/calendar", icon: <CalendarDays />, show: canUse("oa", "oa:view"), active: inCalendar },
    { id: "@work", label: "工作台", href: "/work", icon: <LayoutGrid />, show: true, active: workActive },
    { id: "@contacts", label: "通讯录", href: "/contacts", icon: <BookUser />, show: true, active: pathname.startsWith("/contacts") },
  ];
  const entries = applyOrder(
    [
      ...builtins.filter((b) => b.show).map((b) => ({ id: b.id, label: b.label, href: b.href, icon: b.icon, active: b.active, badge: b.badge })),
      ...pinnedApps.map((m) => {
        const Icon = m.icon;
        return { id: m.key, pinKey: m.key, href: m.href, icon: <Icon />, label: m.shortLabel, title: m.label, active: inMod(m.href) };
      }),
      ...pinnedProjects.map((p) => ({
        id: `project:${p.id}`,
        pinKey: `project:${p.id}`,
        href: `/pms/projects/${p.id}`,
        icon: (
          <span className="flex size-7 items-center justify-center rounded-md text-[17px] leading-none" style={{ backgroundColor: `${p.color}1f` }}>
            {p.icon}
          </span>
        ),
        label: p.name,
        title: `项目：${p.name}`,
        active: inProject(p.id),
      })),
    ],
    order,
  );

  const finishDrag = () => {
    setDragId(null);
    setDrop(null);
  };
  const dropOn = (targetId: string, before: boolean) => {
    const id = dragId;
    finishDrag();
    if (!id || id === targetId) return;
    const ids = entries.map((e) => e.id).filter((x) => x !== id);
    const at = ids.indexOf(targetId) + (before ? 0 : 1);
    ids.splice(at, 0, id);
    // 当前看不到的入口（如停用的应用）保留在原顺序末尾，重新出现时位置不丢
    const next = [...ids, ...order.filter((x) => !ids.includes(x))];
    setOrder(next);
    void setRailOrder(next).then((r) => {
      if (!r.ok) toast.error(r.error);
    });
  };
  const closeDoc = (id: string) => {
    setDocs((list) => list.filter((d) => d.id !== id));
    void closeRecentDoc(id).then((r) => {
      if (!r.ok) toast.error(r.error);
    });
  };
  return (
    <>
    <MobileTabBar imUnread={imUnread} inboxUnread={unread} aiPending={aiPending} />
      <aside
        data-tauri-drag-region
        data-rail-expanded={expanded ? "1" : "0"}
        className={cn(
          "sticky top-0 flex h-screen shrink-0 flex-col border-r border-line bg-sidebar transition-[width] duration-150 max-md:hidden",
          expanded ? "w-48 items-stretch" : "w-16 items-center",
        )}
      >
        <div className={cn("flex pt-2", expanded ? "items-center justify-between px-2.5" : "justify-center")}>
          <Menu>
            <MenuTrigger asChild>
              <button
                className={cn(
                  "flex items-center gap-2 rounded-full hover:ring-2 hover:ring-line-strong",
                  expanded && "min-w-0 flex-1 rounded-lg px-1 py-1 hover:bg-hover hover:ring-0",
                )}
                aria-label="账户"
              >
                <Avatar name={user.name} color={user.avatarColor} size={32} />
                {expanded && <span className="min-w-0 flex-1 truncate text-left text-[13px] font-medium text-ink">{user.name}</span>}
              </button>
            </MenuTrigger>
            <MenuContent className="w-64" side="right" align="start">
              <div className="flex items-center gap-2.5 px-2 py-2">
                <Avatar name={user.name} color={user.avatarColor} size={32} />
                <div className="min-w-0">
                  <div className="truncate text-sm font-medium">{user.name}</div>
                  <div className="truncate text-xs text-ink-3">{user.email}</div>
                </div>
              </div>
              <MenuLabel>{user.roleName}</MenuLabel>
              <MenuSeparator />
              <MenuItem icon={<UserRound />} asChild>
                <Link href="/settings/profile" onClick={leaveBrowser}>个人资料</Link>
              </MenuItem>
              <MenuItem icon={<Settings />} asChild>
                <Link href={settingsHref} onClick={leaveBrowser}>设置</Link>
              </MenuItem>
              <MenuSeparator />
              <MenuItem
                icon={<LogOut />}
                onSelect={() => {
                  void import("@/components/call/store").then((m) => m.resetCallStore());
                  stopRealtime();
                  resetIm();
                  void setMobileSessionUser(null).then(() => logout());
                }}
              >
                退出登录
              </MenuItem>
            </MenuContent>
          </Menu>
          {expanded && (
            <button
              type="button"
              onClick={toggleExpanded}
              title="收起侧边栏"
              aria-label="收起侧边栏"
              className="flex size-7 shrink-0 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
              data-rail-toggle
            >
              <PanelLeftClose className="size-4" />
            </button>
          )}
        </div>

        <nav className="mt-1 flex min-h-0 w-full flex-1 flex-col items-center gap-0.5 overflow-y-auto px-1.5 [scrollbar-width:none]">
          {entries.map((e) => {
            const item = (
              <RailItem
                href={e.href}
                icon={e.icon}
                label={e.label}
                active={!browserActive && e.active}
                badge={e.badge}
                expanded={expanded}
                onClick={leaveBrowser}
              />
            );
            const indicator = drop?.id === e.id && dragId !== e.id;
            return (
              <div
                key={e.id}
                title={e.title}
                draggable
                onDragStart={(ev) => {
                  ev.dataTransfer.setData("text/plain", e.id);
                  ev.dataTransfer.effectAllowed = "move";
                  setDragId(e.id);
                }}
                onDragOver={(ev) => {
                  if (!dragId) return;
                  ev.preventDefault();
                  ev.dataTransfer.dropEffect = "move";
                  const r = ev.currentTarget.getBoundingClientRect();
                  const before = ev.clientY < r.top + r.height / 2;
                  if (drop?.id !== e.id || drop.before !== before) setDrop({ id: e.id, before });
                }}
                onDrop={(ev) => {
                  ev.preventDefault();
                  dropOn(e.id, drop?.id === e.id ? drop.before : true);
                }}
                onDragEnd={finishDrag}
                className={cn("relative w-full", dragId === e.id && "opacity-40")}
              >
                {indicator && <span className={cn("absolute inset-x-2 h-0.5 rounded-full bg-accent", drop.before ? "-top-px" : "-bottom-px")} />}
                {e.pinKey ? <PinnedMenu pinKey={e.pinKey} href={e.href}>{item}</PinnedMenu> : item}
              </div>
            );
          })}
          {docs.length > 0 && <div className={cn("my-1 h-px shrink-0 bg-line", expanded ? "w-full" : "w-8")} />}
          {docs.map((d) => {
            const docHref = `/docs/${d.id}`;
            return (
              <ContextMenuArea
                key={d.id}
                asChild
                getItems={() => [
                  { key: "open", label: "打开", icon: <FileText />, href: docHref, onSelect: leaveBrowser },
                  { key: "open-new-tab", label: "在新标签页打开", icon: <ExternalLink />, href: docHref, external: true },
                  {
                    key: "copy-link",
                    label: "复制链接",
                    icon: <Link2 />,
                    onSelect: () => {
                      const url = typeof window !== "undefined" ? `${window.location.origin}${docHref}` : docHref;
                      void copyWithToast(url, "已复制文档链接", { label: "文档链接" });
                    },
                  },
                  { kind: "separator", key: "sep" },
                  { key: "close", label: "从最近列表移除", icon: <X />, onSelect: () => closeDoc(d.id) },
                ]}
              >
                <div className="group/doc relative w-full" title={d.title || "无标题"} data-rail-recent-doc={d.id}>
                  <RailItem
                    href={docHref}
                    icon={<span className="text-[18px] leading-none">{docIcon(d)}</span>}
                    label={d.title || "无标题"}
                    active={!browserActive && pathname === docHref}
                    expanded={expanded}
                    onClick={leaveBrowser}
                  />
                  <button
                    type="button"
                    aria-label={`关闭「${d.title || "无标题"}」`}
                    title="关闭"
                    onClick={() => closeDoc(d.id)}
                    className={cn(
                      "absolute hidden items-center justify-center rounded-full bg-white text-ink-3 shadow-sm ring-1 ring-line hover:text-ink group-hover/doc:flex [&>svg]:size-3",
                      expanded ? "right-1.5 top-1/2 size-5 -translate-y-1/2" : "right-1 top-0.5 size-4",
                    )}
                  >
                    <X />
                  </button>
                </div>
              </ContextMenuArea>
            );
          })}
          <RailWebSection expanded={expanded} />
        </nav>

        <div className="flex w-full flex-col items-center gap-0.5 px-1.5 pb-2">
          {studio?.enabled && <RailItem icon={<Sparkles />} label="AI" active={studio.open} expanded={expanded} onClick={studio.toggle} />}
          <RailItem icon={<Search />} label="搜索" expanded={expanded} onClick={() => openCommandPalette()} />
          <RailItem
            href={settingsHref}
            icon={<Settings />}
            label="设置"
            active={!browserActive && pathname.startsWith("/settings")}
            expanded={expanded}
            onClick={leaveBrowser}
          />
          {!expanded && (
            <button
              type="button"
              onClick={toggleExpanded}
              title="展开侧边栏"
              aria-label="展开侧边栏"
              className="mt-0.5 flex size-7 items-center justify-center rounded-md text-ink-3 hover:bg-hover hover:text-ink"
              data-rail-toggle
            >
              <PanelLeftOpen className="size-4" />
            </button>
          )}
        </div>
      </aside>
    </>
  );
}
