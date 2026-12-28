"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useLayoutEffect, type ReactNode } from "react";
import { BookUser, LayoutGrid, MessageCircle, UserRound } from "lucide-react";
import { cn } from "@/lib/utils";
import { useBrowser } from "@/components/browser/browser-store";
import { isTabRoot } from "./use-mobile-layout";

function count(n: number) {
  return n > 99 ? "99+" : String(n);
}

function Tab({ href, icon, label, active, badge, onClick }: { href: string; icon: ReactNode; label: string; active: boolean; badge?: number; onClick?: () => void }) {
  return (
    <Link
      href={href}
      replace
      onClick={onClick}
      className={cn("relative flex flex-1 flex-col items-center justify-center gap-0.5 pt-1.5 pb-1 text-[11px]", active ? "bg-active font-semibold text-ink" : "text-ink-3")}
      aria-current={active ? "page" : undefined}
    >
      <span className="relative [&>svg]:size-6">
        {icon}
        {!!badge && badge > 0 && (
          <span className="oa-obsidian-badge absolute -right-2.5 -top-1 flex h-[17px] min-w-[17px] items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none">
            {count(badge)}
          </span>
        )}
      </span>
      <span>{label}</span>
    </Link>
  );
}

/** 手机布局（< md）的底部标签栏：只在四个一级页面显示，进入二级页面后隐藏；「工作」角标 = 收件箱未读 + AI 待拍板 */
export function MobileTabBar({ imUnread, inboxUnread, aiPending = 0 }: { imUnread: number; inboxUnread: number; aiPending?: number }) {
  const pathname = usePathname();
  const browser = useBrowser();
  const visible = isTabRoot(pathname);
  const leaveBrowser = () => {
    if (browser?.activeTabId) browser.deactivate();
  };

  useLayoutEffect(() => {
    const el = document.documentElement;
    if (visible) el.dataset.tabbar = "";
    else delete el.dataset.tabbar;
  }, [visible]);

  if (!visible) return null;
  return (
    <nav
      className="fixed inset-x-0 bottom-0 z-30 flex border-t border-line oa-rail pb-[var(--sab)] md:hidden"
      aria-label="主导航"
    >
      <Tab href="/messages" icon={<MessageCircle />} label="消息" active={pathname === "/messages"} badge={imUnread} onClick={leaveBrowser} />
      <Tab href="/contacts" icon={<BookUser />} label="通讯录" active={pathname === "/contacts"} onClick={leaveBrowser} />
      <Tab href="/work" icon={<LayoutGrid />} label="工作" active={pathname === "/work"} badge={inboxUnread + aiPending} onClick={leaveBrowser} />
      <Tab href="/me" icon={<UserRound />} label="我的" active={pathname === "/me"} onClick={leaveBrowser} />
    </nav>
  );
}
