import Link from "next/link";
import { FileText, GitBranch, Puzzle } from "lucide-react";
import { db } from "@/lib/db";
import { can, getEnabledApps, requirePermission } from "@/lib/auth/dal";
import { ROLE_RECORD_SELECT, rolePermissions, roleIsSuperAdmin } from "@/lib/auth/access";
import { SYSTEM_BOT_ROLE_KEYS } from "@/lib/auth/admin-guard";
import { CORE_MODULES, MODULES, PLUGIN_MODULES, isPluginModule, type ModuleKey } from "@/lib/permissions";
import { NAV_MODULES } from "@/lib/nav";
import { APP_REQUIRES, appName } from "@/lib/apps";
import { Card, Page, PageHeader, Section, TopBar } from "@/components/ui/page";
import { Badge } from "@/components/ui/badge";
import { AppToggle } from "@/components/settings/app-toggle";
import { OrcaNodeAccessDialog } from "@/components/settings/orca-node-access-dialog";
import { cn } from "@/lib/utils";

export default async function AppsPage() {
  const user = await requirePermission("settings:apps");
  const canRoles = can(user, "settings:roles");
  const isOrcaAdmin = can(user, "orca:admin");
  const enabled = await getEnabledApps();
  const roles = (
    await db.role.findMany({ where: { key: { notIn: [...SYSTEM_BOT_ROLE_KEYS] } }, orderBy: { createdAt: "asc" }, select: ROLE_RECORD_SELECT })
  ).map((r) => ({
    id: r.id,
    name: r.name,
    superAdmin: roleIsSuperAdmin(r),
    perms: rolePermissions(r),
  }));
  const rolesOf = (key: ModuleKey) => roles.filter((r) => r.superAdmin || r.perms.includes(`${key}:view` as never));
  const nav = new Map(NAV_MODULES.map((m) => [m.key, m]));
  const dependentsOf = (key: ModuleKey) => MODULES.filter((m) => APP_REQUIRES[m.key].includes(key)).map((m) => m.name);

  const renderModuleCard = (m: (typeof MODULES)[number]) => {
    const navModule = nav.get(m.key);
    const isOrca = m.key === "orca";
    const Icon = isOrca ? GitBranch : (navModule?.icon ?? FileText);
    const color = isOrca ? "var(--brand)" : (navModule?.color ?? "var(--ink-3)");
    const on = enabled.has(m.key);
    const requires = APP_REQUIRES[m.key].map(appName);
    const dependents = dependentsOf(m.key);
    const appRoles = rolesOf(m.key);
    const plugin = isPluginModule(m.key);

    return (
      <Card key={m.key} className={cn("flex items-center gap-4 p-4 max-sm:items-start", !on && "opacity-75")} data-app-card={m.key}>
        <span className="flex size-9 shrink-0 items-center justify-center rounded-[8px] border border-line bg-panel-soft">
          <Icon className="size-[18px]" style={{ color }} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-2 text-sm font-medium text-ink">
            {m.name}
            {plugin && (
              <span className="rounded-[5px] border border-line bg-panel-soft px-1.5 py-0.5 font-mono text-[11px] font-normal text-ink-3">
                plugin:{m.key}
              </span>
            )}
            <Badge color={on ? "green" : "gray"}>{on ? "已启用" : "已停用"}</Badge>
          </span>
          <span className="mt-0.5 block text-xs leading-relaxed text-ink-3">
            {m.description}
            {requires.length > 0 && ` · 依赖：${requires.join("、")}`}
            {dependents.length > 0 && ` · 被依赖：${dependents.join("、")}`}
          </span>
          {plugin && (
            <span className="mt-1 block text-[11.5px] text-ink-4">
              默认关闭；停用后入口与接口完全隐藏，已同步的数据完整保留，重新启用后无损恢复。
            </span>
          )}
          <span className="mt-1.5 flex flex-wrap items-center gap-1 text-xs text-ink-3">
            可访问角色 <span className="font-mono tabular-nums">{appRoles.length}</span>：
            {appRoles.map((r) =>
              canRoles ? (
                <Link
                  key={r.id}
                  href={`/settings/roles?role=${r.id}&tab=apps`}
                  className={cn(
                    "rounded border border-line px-1.5 py-0.5 transition-colors duration-instant hover:bg-hover hover:text-ink",
                    r.superAdmin && "border-[var(--dot-violet)]/40 text-ink",
                  )}
                >
                  {r.name}
                </Link>
              ) : (
                <span key={r.id} className="rounded border border-line px-1.5 py-0.5">
                  {r.name}
                </span>
              ),
            )}
          </span>
        </span>
        <div className="flex shrink-0 items-center gap-2.5">
          {isOrca && on && isOrcaAdmin && <OrcaNodeAccessDialog />}
          <AppToggle appKey={m.key} enabled={on} name={m.name} />
        </div>
      </Card>
    );
  };

  return (
    <>
      <TopBar crumbs={[{ label: "设置", href: "/settings" }, { label: "应用管理" }]} />
      <Page>
        <PageHeader
          icon={<Puzzle strokeWidth={1.75} />}
          title="应用与扩展插件管理"
          description="全局启停业务应用与可选扩展插件（优先于角色权限）；被其他应用依赖的核心模块不可直接停用，扩展插件默认关闭并支持按需启用。"
        />
        <Section title="核心业务应用" className="mt-2">
          <div className="space-y-2.5">{CORE_MODULES.map(renderModuleCard)}</div>
        </Section>
        <Section title="可选扩展插件（默认关闭）">
          <div className="space-y-2.5">{PLUGIN_MODULES.map(renderModuleCard)}</div>
        </Section>
      </Page>
    </>
  );
}
