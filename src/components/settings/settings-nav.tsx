"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bot, Building, KeyRound, LayoutGrid, ScrollText, Sparkles, UserRound, Users } from "lucide-react";
import type { ReactNode } from "react";
import { hasPermission, SETTINGS_ADMIN_PAGES, type Permission } from "@/lib/permissions";
import { cn } from "@/lib/utils";

const ICONS: Record<string, ReactNode> = {
  "/settings/members": <Users />,
  "/settings/departments": <Building />,
  "/settings/roles": <KeyRound />,
  "/settings/apps": <LayoutGrid />,
  "/settings/audit": <ScrollText />,
};

const ITEMS: { href: string; label: string; icon: ReactNode; perm?: Permission; group: string }[] = [
  { href: "/settings/profile", label: "个人资料", icon: <UserRound />, group: "账号" },
  { href: "/settings/webhooks", label: "我的 Webhook 机器人", icon: <Bot />, perm: "webhook:use", group: "账号" },
  { href: "/settings/ai", label: "AI 助手", icon: <Sparkles />, perm: "ai:use", group: "账号" },
  ...SETTINGS_ADMIN_PAGES.map((p) => ({ href: p.href, label: p.label, icon: ICONS[p.href], perm: p.perm, group: p.group })),
];

export function SettingsNav({ permissions }: { permissions: string[] }) {
  const pathname = usePathname();
  const items = ITEMS.filter((i) => !i.perm || hasPermission(permissions, i.perm));
  const groups = [...new Set(items.map((i) => i.group))];
  return (
    <nav className="sticky top-0 hidden h-app w-[200px] shrink-0 border-r border-line px-2 pt-4 md:block">
      <div className="mb-3 px-2 text-sm font-semibold text-ink">设置</div>
      {groups.map((g) => (
        <div key={g} className="mb-4">
          <div className="mb-1 px-2 text-xs text-ink-3">{g}</div>
          {items
            .filter((i) => i.group === g)
            .map((i) => {
              const active = pathname === i.href || pathname.startsWith(i.href + "/");
              return (
                <Link
                  key={i.href}
                  href={i.href}
                  className={cn(
                    "flex h-[30px] items-center gap-2 rounded-md px-2 text-sm text-ink-2 transition-colors hover:bg-hover [&>svg]:size-4",
                    active && "bg-active/70 font-medium text-ink",
                  )}
                >
                  {i.icon}
                  {i.label}
                </Link>
              );
            })}
        </div>
      ))}
    </nav>
  );
}
