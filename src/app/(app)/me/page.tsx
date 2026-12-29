import Link from "next/link";
import { Bot, ChevronRight, PackageCheck, Settings, Sparkles, UserRound } from "lucide-react";
import type { ReactNode } from "react";
import { requireUser } from "@/lib/auth/dal";
import { canOpenBotSettings } from "@/lib/bots/settings";
import { db } from "@/lib/db";
import { hasUpdateFor } from "@/lib/update/service";
import { Avatar } from "@/components/ui/avatar";
import { Dot } from "@/components/ui/badge";
import { MeAppSection, MeLogout } from "./me-client";
import { meLinks } from "./me-links";

const ICONS = { profile: <UserRound />, bots: <Bot />, ai: <Sparkles />, admin: <Settings />, update: <PackageCheck /> };

export const metadata = { title: "我的" };

function Row({ href, icon, label, dot }: { href: string; icon: ReactNode; label: string; dot?: boolean }) {
  return (
    <Link href={href} className="flex items-center gap-3 px-4 py-3 active:bg-hover md:hover:bg-hover">
      <span className="text-ink-2 [&>svg]:size-5">{icon}</span>
      <span className="flex-1 text-[15px] text-ink">{label}</span>
      {dot && <Dot color="blue" />}
      <ChevronRight className="size-4 text-ink-3" />
    </Link>
  );
}

/** 手机端「我的」：账户信息、设置入口、App 壳层信息（服务器、通知、版本）与退出登录 */
export default async function MePage() {
  const user = await requireUser();
  const [bots, updateAvailable] = await Promise.all([canOpenBotSettings(db, user), hasUpdateFor(user.permissions)]);
  return (
    <div className="min-h-app bg-sidebar pb-8">
      <div className="mx-auto max-w-xl px-3 pt-4">
        <div className="flex items-center gap-3 rounded-xl bg-canvas p-4">
          <Avatar name={user.name} color={user.avatarColor} size={56} />
          <div className="min-w-0">
            <div className="truncate text-lg font-semibold text-ink">{user.name}</div>
            <div className="truncate text-[13px] text-ink-3">{user.email}</div>
            <div className="mt-0.5 truncate text-xs text-ink-3">{[user.departmentName, user.roles.map((r) => r.name).join("、")].filter(Boolean).join(" · ")}</div>
          </div>
        </div>

        <div className="mt-3 divide-y divide-line overflow-hidden rounded-xl bg-canvas">
          {meLinks({ permissions: user.permissions, bots, updateAvailable }).map((l) => (
            <Row key={l.href} href={l.href} icon={ICONS[l.icon]} label={l.label} dot={l.icon === "update"} />
          ))}
        </div>

        <MeAppSection />
        <MeLogout />
      </div>
    </div>
  );
}
