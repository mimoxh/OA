"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV_MODULES } from "@/lib/nav";
import { hasPermission } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { ContextPanel } from "./context-panel";
import { modulePanel } from "./panel-specs";

/** 业务模块二级导航（OA / CRM / ERP / 财务 / WMS / TMS / PMS） */
export function ModuleNav({
  moduleKey,
  permissions,
  hideOn,
}: {
  moduleKey: string;
  permissions: string[];
  hideOn?: string[];
}) {
  const pathname = usePathname();
  if (hideOn?.some((h) => pathname === h || pathname.startsWith(h + "/"))) return null;
  const mod = NAV_MODULES.find((m) => m.key === moduleKey);
  if (!mod) return null;
  const Icon = mod.icon;

  return (
    <ContextPanel
      resize={modulePanel(mod.key, mod.label)}
      title={
        <Link href={mod.href} className="flex min-w-0 items-center gap-1.5">
          <Icon className="size-4 shrink-0" style={{ color: mod.color }} />
          <span className="truncate">{mod.label}</span>
        </Link>
      }
    >
      <nav className="space-y-0.5 pt-0.5">
        {mod.items
          .filter((i) => !i.perm || hasPermission(permissions, i.perm))
          .map((i) => {
            const active = pathname === i.href || (i.href !== mod.href && pathname.startsWith(i.href + "/"));
            return (
              <Link
                key={i.href}
                href={i.href}
                className={cn(
                  "flex h-[34px] items-center rounded-[7px] px-2.5 text-[14px] transition-colors duration-instant max-md:h-11 max-md:px-3 max-md:text-[15px] max-md:text-ink",
                  active
                    ? "border border-line bg-canvas font-medium text-ink shadow-[var(--keycap-rim),var(--keycap-shadow)]"
                    : "border border-transparent text-ink-2 hover:bg-hover hover:text-ink",
                  // 手机上模块首页就是这份列表，指向首页自身的“概览”入口没有意义
                  i.href === mod.href && "max-md:hidden",
                )}
              >
                <span className="truncate">{i.label}</span>
              </Link>
            );
          })}
      </nav>
    </ContextPanel>
  );
}
