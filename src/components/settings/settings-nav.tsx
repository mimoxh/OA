"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { Bot, Building, Building2, KeyRound, LayoutGrid, PackageCheck, ScrollText, Sparkles, UserRound, Users, Workflow } from "lucide-react";
import type { ReactNode } from "react";
import { AI_SERVICES_LABEL, AI_SERVICES_URL, BOT_SETTINGS_LABEL, BOT_SETTINGS_PATH, canOpenAiSettings } from "@/lib/bots/settings-shared";
import { hasPermission, SETTINGS_ADMIN_PAGES } from "@/lib/permissions";
import { UPDATE_PAGE } from "@/lib/update/shared";
import { cn } from "@/lib/utils";
import { Badge } from "@/components/ui/badge";

const ICONS: Record<string, ReactNode> = {
  "/settings/members": <Users />,
  "/settings/departments": <Building />,
  "/settings/roles": <KeyRound />,
  "/settings/apps": <LayoutGrid />,
  "/settings/company": <Building2 />,
  [UPDATE_PAGE]: <PackageCheck />,
  "/settings/audit": <ScrollText />,
};

type NavItem = { href: string; label: string; icon: ReactNode; group: string };

/** bots：能否打开「我的机器人」（含只有 Orca Bot 的成员）；workflow：能否管理工作流连接；updateAvailable：有新版本且本人能管理更新。都由服务端判断 */
export function SettingsNav({ permissions, bots, workflow, updateAvailable }: { permissions: string[]; bots: boolean; workflow: boolean; updateAvailable: boolean }) {
  const pathname = usePathname();
  const items: NavItem[] = [
    { href: "/settings/profile", label: "个人资料", icon: <UserRound />, group: "账号" },
    ...(bots ? [{ href: BOT_SETTINGS_PATH, label: BOT_SETTINGS_LABEL, icon: <Bot />, group: "账号" }] : []),
    ...(canOpenAiSettings(permissions) ? [{ href: AI_SERVICES_URL, label: AI_SERVICES_LABEL, icon: <Sparkles />, group: "账号" }] : []),
    ...SETTINGS_ADMIN_PAGES.filter((p) => hasPermission(permissions, p.perm)).map((p) => ({ href: p.href, label: p.label, icon: ICONS[p.href], group: p.group })),
    ...(workflow ? [{ href: "/settings/workflow", label: "工作流设置", icon: <Workflow />, group: "系统" }] : []),
  ];
  const groups = [...new Set(items.map((i) => i.group))];
  return (
    <nav className="oa-context sticky top-0 hidden h-app w-[200px] shrink-0 border-r border-line px-2 pt-4 md:block">
      <div className="mb-3 px-2 text-sm font-semibold text-ink">设置</div>
      {groups.map((g) => (
        <div key={g} className="mb-4">
          <div className="mb-1 px-2 text-xs text-ink-3">{g}</div>
          {items
            .filter((i) => i.group === g)
            .map((i) => {
              const path = i.href.split("?")[0];
              const active = pathname === path || pathname.startsWith(path + "/");
              return (
                <Link
                  key={i.href}
                  href={i.href}
                  className={cn(
                    "flex h-[30px] items-center gap-2 rounded-md px-2 text-sm text-ink-2 transition-colors duration-instant hover:bg-hover [&>svg]:size-4",
                    active && "oa-nav-selected font-medium text-ink",
                  )}
                >
                  {i.icon}
                  {i.label}
                  {updateAvailable && i.href === UPDATE_PAGE && (
                    <Badge color="blue" className="ml-auto text-xs font-normal">
                      有新版本
                    </Badge>
                  )}
                </Link>
              );
            })}
        </div>
      ))}
    </nav>
  );
}
