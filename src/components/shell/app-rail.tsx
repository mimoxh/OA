"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState, useTransition, type ComponentProps, type DragEvent, type KeyboardEvent, type ReactNode } from "react";
import { toast } from "sonner";
import {
  ArrowDown,
  ArrowUp,
  BookUser,
  BotMessageSquare,
  CalendarDays,
  Ellipsis,
  ExternalLink,
  FileText,
  GitBranch,
  Inbox,
  LayoutGrid,
  Link2,
  LogOut,
  MessageCircle,
  Palette,
  PanelLeftClose,
  PanelLeftOpen,
  PanelTopClose,
  PanelTopOpen,
  PinOff,
  X,
  Search,
  Settings,
  Sparkles,
  Table2,
  UserRound,
  Workflow,
} from "lucide-react";
import { Avatar } from "@/components/ui/avatar";
import { Dot } from "@/components/ui/badge";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuLabel, MenuTrigger } from "@/components/ui/menu";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { copyWithToast } from "@/lib/clipboard";
import { NAV_MODULES } from "@/lib/nav";
import { firstAdminPage, hasPermission, type Permission } from "@/lib/permissions";
import { RAIL_MORE_ID, isRailFixed, moveRailItem, resolveRailLayout, stepRailItem, type RailLayout } from "@/lib/rail-layout";
import { cn } from "@/lib/utils";
import { workflowHref } from "@/lib/workflow/href";
import { logout } from "@/app/login/actions";
import { openCommandPalette } from "./command-palette";
import { RailMore } from "./rail-more";
import { useUnreadCount } from "./use-unread";
import { resetIm, useTotalUnread } from "@/components/im/store";
import { stopRealtime } from "@/components/realtime/provider";
import { setDesktopUnreadBadge } from "@/lib/desktop-bridge";
import { setMobileSessionUser } from "@/lib/mobile-bridge";
import { saveRailLayout, setRailPin } from "@/app/(app)/work/actions";
import { closeRecentDoc } from "@/app/(app)/docs/recent-actions";
import { DOC_META_EVENT, type DocMetaDetail } from "@/components/docs/events";
import type { RailProject, RailRecentDoc } from "@/lib/shell/rail";
import { RECENT_DOC_EVENT } from "./rail-events";
import { MobileTabBar } from "@/components/mobile/mobile-tab-bar";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { useAiPendingCount } from "@/components/ai-studio/pending-count";
import { useOrcaPendingCount } from "@/components/orca/orca-pending-count";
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
  ...button
}: {
  href?: string;
  icon: ReactNode;
  label: string;
  active?: boolean;
  badge?: ReactNode;
  expanded?: boolean;
  onClick?: () => void;
} & Omit<ComponentProps<"button">, "onClick">) {
  const body = expanded ? (
    <>
      <span
        className={cn(
          "relative flex size-8 shrink-0 items-center justify-center rounded-[8px] transition-colors duration-instant [&>svg]:size-[20px]",
          active ? "text-ink" : "text-ink-3",
        )}
      >
        {icon}
        {badge}
      </span>
      <span className={cn("min-w-0 flex-1 truncate text-[15px] leading-snug", active ? "font-semibold text-ink" : "font-normal text-ink-2")}>
        {label}
      </span>
    </>
  ) : (
    <>
      <span
        className={cn(
          "relative flex h-[34px] w-[42px] items-center justify-center rounded-[9px] transition-[background-color,color,box-shadow] duration-instant [&>svg]:size-[21px]",
          active
            ? "border border-transparent oa-nav-selected text-ink"
            : "text-ink-3 hover:bg-hover hover:text-ink",
        )}
      >
        {icon}
        {badge}
      </span>
      <span
        className={cn(
          "max-w-full truncate px-0.5 text-[12px] leading-tight",
          active ? "font-semibold text-ink" : "font-medium text-ink-3",
        )}
      >
        {label}
      </span>
    </>
  );
  const cls = expanded
    ? cn(
        "flex w-full items-center gap-2.5 rounded-[9px] px-2.5 py-2 text-left transition-[background-color,box-shadow] duration-instant",
        active ? "border border-transparent oa-nav-selected" : "border border-transparent hover:bg-hover",
      )
    : "flex w-full flex-col items-center gap-1 py-1";
  return href ? (
    // 由外层容器负责拖拽排序，链接本身不参与原生拖拽
    <Link href={href} className={cls} draggable={false} onClick={onClick}>
      {body}
    </Link>
  ) : (
    <button type="button" {...button} onClick={onClick} className={cls}>
      {body}
    </button>
  );
}

/** 导航入口的右键菜单：排序、收进或移出「更多」；固定的应用与项目还可以从侧边栏移除 */
function EntryMenu({ entry, inMore, onStep, onToggle, children }: { entry: RailEntry; inMore: boolean; onStep: (by: 1 | -1) => void; onToggle: () => void; children: ReactNode }) {
  const [pending, startTransition] = useTransition();
  const { href, pinKey } = entry;
  const unpin = () =>
    startTransition(async () => {
      const r = await setRailPin(pinKey!, false);
      if (!r.ok) toast.error(r.error);
    });
  return (
    <ContextMenuArea
      className={cn("w-full", pending && "opacity-50")}
      getItems={() => [
        { key: "open-new-tab", label: "在新标签页打开", icon: <ExternalLink />, href, external: true, hidden: !href },
        { kind: "separator", key: "sep" },
        { key: "up", label: "上移", icon: <ArrowUp />, shortcut: "Alt+↑", onSelect: () => onStep(-1) },
        { key: "down", label: "下移", icon: <ArrowDown />, shortcut: "Alt+↓", onSelect: () => onStep(1) },
        { key: "more", label: inMore ? "移到主栏" : "收进「更多」", icon: inMore ? <PanelTopOpen /> : <PanelTopClose />, shortcut: "Alt+M", hidden: isRailFixed(entry.id), onSelect: onToggle },
        { kind: "separator", key: "sep-pin" },
        { key: "unpin", label: "从侧边栏移除", icon: <PinOff />, disabled: pending, hidden: !pinKey, onSelect: unpin },
      ]}
    >
      {children}
    </ContextMenuArea>
  );
}

type RailEntry = {
  id: string;
  /** 「更多」是按钮，没有地址 */
  href?: string;
  icon: ReactNode;
  label: string;
  title?: string;
  active: boolean;
  /** 角标上的数量 */
  count?: number;
  pinKey?: string;
};

/** 松手后放到哪里；into 为收进「更多」 */
type RailDrop = { id: string; at: "before" | "after" | "into" };
/** 拖到「更多」上停这么久就打开面板，可以接着选位置 */
const MORE_OPEN_DELAY_MS = 500;

function docIcon(d: RailRecentDoc) {
  if (d.icon) return <span className="text-[17px] leading-none">{d.icon}</span>;
  if (d.kind === "database") return <Table2 className="size-[18px]" />;
  if (d.kind === "whiteboard") return <Palette className="size-[18px]" />;
  return <FileText className="size-[18px]" />;
}

function badgeNode(n: number) {
  return n > 0 ? (
    <span className="oa-obsidian-badge absolute -right-1.5 -top-1 flex h-[18px] min-w-[18px] items-center justify-center rounded-full px-1 text-[10.5px] font-semibold leading-none">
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
  railMore,
  projects,
  recentDocs,
  showOrca = false,
  updateAvailable = false,
}: {
  user: ShellUser;
  enabledApps: string[];
  railPins: string[];
  railOrder: string[];
  railMore: string[] | null;
  projects: RailProject[];
  recentDocs: RailRecentDoc[];
  showOrca?: boolean;
  /** 有新版本且本人能管理更新 */
  updateAvailable?: boolean;
}) {
  const pathname = usePathname();
  const studio = useAiStudio();
  const browser = useBrowser();
  const browserActive = Boolean(browser?.activeTabId);
  const unread = useUnreadCount();
  const imUnread = useTotalUnread();
  // 「AI 协作」角标：本人待拍板的单步卡 + 复合计划卡（ai.pending / ai.changed 实时刷新）
  const aiPending = useAiPendingCount(!!studio?.enabled);
  const orcaPending = useOrcaPendingCount(showOrca);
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
    document.documentElement.style.setProperty("--rail-w", expanded ? "252px" : "72px");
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
  const layoutKey = JSON.stringify([railOrder, railMore]);
  const [layout, setLayout] = useState<RailLayout>({ order: railOrder, more: railMore });
  const [layoutSrc, setLayoutSrc] = useState(layoutKey);
  if (layoutSrc !== layoutKey) {
    setLayoutSrc(layoutKey);
    setLayout({ order: railOrder, more: railMore });
  }
  const saveSeq = useRef(0);
  const docsKey = recentDocs.map((d) => `${d.id}:${d.title}:${d.icon}`).join("|");
  const [docs, setDocs] = useState(recentDocs);
  const [docsSrc, setDocsSrc] = useState(docsKey);
  if (docsSrc !== docsKey) {
    setDocsSrc(docsKey);
    setDocs(recentDocs);
  }
  const [dragId, setDragId] = useState<string | null>(null);
  const [drop, setDrop] = useState<RailDrop | null>(null);
  const [moreOpen, setMoreOpen] = useState(false);
  const moreTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [announcement, setAnnouncement] = useState("");
  // 键盘或菜单移动后焦点跟着入口走；它收进了没打开的「更多」时落在「更多」按钮上
  const refocus = useRef<string | null>(null);
  useEffect(() => {
    const id = refocus.current;
    refocus.current = null;
    if (!id) return;
    // 正在收起的面板还留在页面上，焦点放进去会随它一起消失
    const find = (x: string) =>
      [...document.querySelectorAll<HTMLElement>(`[data-rail-item="${CSS.escape(x)}"] :is(a, button)`)].find((el) => !el.closest('[data-rail-more-panel][data-state="closed"]'));
    (find(id) ?? find(RAIL_MORE_ID))?.focus();
  }, [layout]);
  useEffect(() => () => clearTimeout(moreTimer.current ?? undefined), []);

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
    { id: "@messages", label: "消息", href: "/messages", icon: <MessageCircle />, show: true, active: pathname.startsWith("/messages"), count: imUnread },
    { id: "@inbox", label: "收件箱", href: "/inbox", icon: <Inbox />, show: true, active: pathname.startsWith("/inbox"), count: unread },
    { id: "@studio", label: "AI 协作", href: "/studio", icon: <BotMessageSquare />, show: hasPermission(user.permissions, "ai:use"), active: pathname.startsWith("/studio"), count: aiPending },
    { id: "@workflows", label: "工作流", href: workflowHref(), icon: <Workflow />, show: hasPermission(user.permissions, "workflow:view"), active: inMod(workflowHref()) },
    { id: "@docs", label: "云文档", href: "/docs", icon: <FileText />, show: canUse("docs", "docs:view"), active: pathname.startsWith("/docs") },
    { id: "@calendar", label: "日历", href: "/oa/calendar", icon: <CalendarDays />, show: canUse("oa", "oa:view"), active: inCalendar },
    { id: "@work", label: "工作台", href: "/work", icon: <LayoutGrid />, show: true, active: workActive },
    { id: "@orca", label: "Orca 研发", href: "/orca", icon: <GitBranch />, show: showOrca, active: pathname.startsWith("/orca"), count: orcaPending },
    { id: "@contacts", label: "通讯录", href: "/contacts", icon: <BookUser />, show: true, active: pathname.startsWith("/contacts") },
  ];
  const items: RailEntry[] = [
      ...builtins.filter((b) => b.show),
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
    { id: RAIL_MORE_ID, label: "更多", icon: <Ellipsis />, active: false },
  ];
  const placed = resolveRailLayout({ items, ...layout });
  const inMore = (id: string) => placed.more.some((e) => e.id === id);

  const save = (next: RailLayout) => {
    const prev = layout;
    const seq = ++saveSeq.current;
    setLayout(next);
    void saveRailLayout(next).then((r) => {
      if (r.ok) return;
      toast.error(r.error);
      // 之后又改过的话，以最后一次保存的结果为准
      if (seq === saveSeq.current) setLayout(prev);
    });
  };
  const refuse = (id: string) => toast.info(`「${id === RAIL_MORE_ID ? "更多" : "消息"}」固定在主栏，不能收进「更多」`);
  const step = (e: RailEntry, by: 1 | -1) => {
    const next = stepRailItem({ items, ...layout }, e.id, by);
    if (!next) return;
    refocus.current = e.id;
    save(next);
    setAnnouncement(`「${e.label}」已${by < 0 ? "上移" : "下移"}`);
  };
  const toggleMore = (e: RailEntry) => {
    if (isRailFixed(e.id)) return void refuse(e.id);
    const out = inMore(e.id);
    const next = moveRailItem({ items, ...layout }, e.id, { zone: out ? "main" : "more" });
    if (!next) return;
    refocus.current = e.id;
    save(next);
    setAnnouncement(out ? `「${e.label}」已移到主栏` : `「${e.label}」已收进「更多」`);
  };
  const onEntryKeyDown = (ev: KeyboardEvent, e: RailEntry) => {
    if (!ev.altKey || ev.ctrlKey || ev.metaKey || ev.shiftKey) return;
    if (ev.code === "ArrowUp" || ev.code === "ArrowDown") step(e, ev.code === "ArrowUp" ? -1 : 1);
    else if (ev.code === "KeyM") toggleMore(e);
    else return;
    ev.preventDefault();
    ev.stopPropagation();
  };

  const stopMoreTimer = () => {
    clearTimeout(moreTimer.current ?? undefined);
    moreTimer.current = null;
  };
  const finishDrag = () => {
    stopMoreTimer();
    setDragId(null);
    setDrop(null);
  };
  const hover = (ev: DragEvent, next: RailDrop) => {
    if (!dragId) return;
    ev.preventDefault();
    ev.stopPropagation();
    ev.dataTransfer.dropEffect = "move";
    if (next.at !== "into" || moreOpen) stopMoreTimer();
    else moreTimer.current ??= setTimeout(() => setMoreOpen(true), MORE_OPEN_DELAY_MS);
    if (drop?.id !== next.id || drop.at !== next.at) setDrop(next);
  };
  const hoverEntry = (ev: DragEvent, id: string) => {
    const r = ev.currentTarget.getBoundingClientRect();
    const y = (ev.clientY - r.top) / r.height;
    // 「更多」按钮的中间是收进去，上下边缘是排在它前后
    hover(ev, { id, at: id === RAIL_MORE_ID && y > 0.25 && y < 0.75 ? "into" : y < 0.5 ? "before" : "after" });
  };
  const dropOn = (ev: DragEvent, { id: target, at }: RailDrop) => {
    ev.preventDefault();
    ev.stopPropagation();
    const id = dragId;
    finishDrag();
    if (!id || id === target) return;
    const zone = at === "into" || inMore(target) ? "more" : "main";
    if (zone === "more" && isRailFixed(id)) return void refuse(id);
    const next = moveRailItem({ items, ...layout }, id, at === "into" ? { zone } : { zone, target, before: at === "before" });
    if (next) save(next);
  };
  const INTO_MORE: RailDrop = { id: RAIL_MORE_ID, at: "into" };
  const closeDoc = (id: string) => {
    setDocs((list) => list.filter((d) => d.id !== id));
    void closeRecentDoc(id).then((r) => {
      if (!r.ok) toast.error(r.error);
    });
  };
  const renderEntry = (e: RailEntry, collapsed: boolean) => {
    const wide = expanded || collapsed;
    const item = (
      <RailItem
        href={e.href}
        icon={e.icon}
        label={e.label}
        active={!browserActive && e.active}
        badge={badgeNode(e.count ?? 0)}
        expanded={wide}
        onClick={() => {
          setMoreOpen(false);
          leaveBrowser();
        }}
      />
    );
    return (
      <div
        key={e.id}
        title={e.title}
        data-rail-item={e.id}
        draggable
        onKeyDown={(ev) => onEntryKeyDown(ev, e)}
        onDragStart={(ev) => {
          // 面板里的入口在组件树上属于「更多」这一项，不能冒泡上去变成拖动「更多」
          ev.stopPropagation();
          ev.dataTransfer.setData("text/plain", e.id);
          ev.dataTransfer.effectAllowed = "move";
          setDragId(e.id);
        }}
        onDragOver={(ev) => hoverEntry(ev, e.id)}
        onDragLeave={stopMoreTimer}
        onDrop={(ev) => dropOn(ev, drop?.id === e.id ? drop : { id: e.id, at: "before" })}
        onDragEnd={finishDrag}
        className={cn("relative w-full", dragId === e.id && "opacity-40")}
      >
        {drop?.id === e.id && dragId !== e.id && drop.at !== "into" && (
          <span className={cn("absolute inset-x-2 h-0.5 rounded-full bg-ink-2", drop.at === "before" ? "-top-px" : "-bottom-px")} />
        )}
        <EntryMenu entry={e} inMore={collapsed} onStep={(by) => step(e, by)} onToggle={() => toggleMore(e)}>
          {e.id === RAIL_MORE_ID ? renderMore(e) : item}
        </EntryMenu>
      </div>
    );
  };
  const renderMore = (e: RailEntry) => {
    const dropping = drop?.at === "into" && !!dragId;
    return (
      <RailMore
        open={moreOpen}
        onOpenChange={setMoreOpen}
        trigger={
          <RailItem
            icon={e.icon}
            label={e.label}
            // 当前页面收在里面时，由「更多」表示所在位置
            active={dropping || (!browserActive && placed.more.some((x) => x.active))}
            badge={badgeNode(placed.more.reduce((n, x) => n + (x.count ?? 0), 0))}
            expanded={expanded}
          />
        }
        dragging={!!dragId}
        dropping={dropping}
        onDragOver={(ev) => hover(ev, INTO_MORE)}
        onDrop={(ev) => dropOn(ev, INTO_MORE)}
        onReset={() => save({ order: [], more: null })}
        isDefault={!layout.order.length && layout.more === null}
        empty={!placed.more.length}
      >
        {placed.more.map((x) => renderEntry(x, true))}
      </RailMore>
    );
  };
  return (
    <>
    <span className="sr-only" role="status">{announcement}</span>
    <MobileTabBar imUnread={imUnread} inboxUnread={unread} aiPending={aiPending} />
      <aside
        data-tauri-drag-region
        data-rail-expanded={expanded ? "1" : "0"}
        className={cn(
          "oa-rail oa-floating-rail flex min-h-0 shrink-0 flex-col overflow-hidden border transition-[width] duration-medium ease-move max-md:hidden",
          expanded ? "w-[252px] items-stretch" : "w-[72px] items-center",
        )}
      >
        <div className={cn("flex pt-3 pb-1.5", expanded ? "items-center justify-between px-3" : "justify-center")}>
          <Menu>
            <MenuTrigger asChild>
              <button
                className={cn(
                  "flex items-center gap-2.5 rounded-full transition-[background-color,box-shadow] duration-instant hover:ring-2 hover:ring-line-strong",
                  expanded && "min-w-0 flex-1 rounded-[9px] px-1.5 py-1 hover:bg-hover hover:ring-0",
                )}
                aria-label="账户"
              >
                <Avatar name={user.name} color={user.avatarColor} size={36} />
                {expanded && <span className="min-w-0 flex-1 truncate text-left text-[15px] font-semibold text-ink">{user.name}</span>}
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
          {placed.main.map((e) => renderEntry(e, false))}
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
                    icon={docIcon(d)}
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
                      "absolute hidden items-center justify-center rounded-full oa-btn-keycap text-ink-3 shadow-sm ring-1 ring-line hover:text-ink group-hover/doc:flex [&>svg]:size-3",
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

        <div className="flex w-full flex-col items-center gap-0.5 px-2 pb-3 pt-1">
          {studio?.enabled && <RailItem icon={<Sparkles />} label="AI" active={studio.open} expanded={expanded} onClick={studio.toggle} />}
          <RailItem icon={<Search />} label="搜索" expanded={expanded} onClick={() => openCommandPalette()} />
          <RailItem
            href={settingsHref}
            icon={<Settings />}
            label="设置"
            badge={
              updateAvailable && (
                <span className="absolute right-0.5 top-0.5 flex" role="img" aria-label="OA 有新版本" title="OA 有新版本" data-update-dot>
                  <Dot color="blue" />
                </span>
              )
            }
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
              className="mt-1 flex size-8 items-center justify-center rounded-[8px] text-ink-3 transition-colors duration-instant hover:bg-hover hover:text-ink"
              data-rail-toggle
            >
              <PanelLeftOpen className="size-4.5" />
            </button>
          )}
        </div>
      </aside>
    </>
  );
}
