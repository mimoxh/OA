import Link from "next/link";
import { Lock, ShieldCheck } from "lucide-react";
import { db } from "@/lib/db";
import { getEnabledApps, requirePermission } from "@/lib/auth/dal";
import { MODULES } from "@/lib/permissions";
import { ROLE_RECORD_SELECT, USER_ACCESS_INCLUDE, rolePermissions, roleIsSuperAdmin, userAccessOf } from "@/lib/auth/access";
import { SYSTEM_BOT_ROLE_KEYS } from "@/lib/auth/admin-guard";
import { parseDataScopes } from "@/lib/auth/data-scope";
import { Card, Page, PageHeader, TopBar } from "@/components/ui/page";
import { NewRoleButton, RoleEditor } from "@/components/settings/role-editor";
import { ROLE_TABS, type RoleTab } from "@/components/settings/role-tabs";
import { cn } from "@/lib/utils";

const str = (v: string | string[] | undefined) => (typeof v === "string" ? v : "");

function summary(perms: string[], superAdmin: boolean) {
  if (superAdmin) return "全部权限 · 全部数据";
  const apps = MODULES.filter((m) => perms.includes(`${m.key}:view`)).length;
  const actions = perms.filter((p) => !p.endsWith(":view")).length;
  return `${apps} 个应用 · ${actions} 个功能动作`;
}

export default async function RolesPage({ searchParams }: PageProps<"/settings/roles">) {
  const me = await requirePermission("settings:roles");
  const sp = await searchParams;
  const enabled = await getEnabledApps();
  const disabledApps = MODULES.filter((m) => !enabled.has(m.key)).map((m) => m.key);
  const [roles, users] = await Promise.all([
    db.role.findMany({ where: { key: { notIn: [...SYSTEM_BOT_ROLE_KEYS] } }, orderBy: { createdAt: "asc" }, select: { ...ROLE_RECORD_SELECT, description: true } }),
    db.user.findMany({
      where: { isBot: false },
      orderBy: [{ active: "desc" }, { createdAt: "asc" }],
      select: { id: true, name: true, avatarColor: true, title: true, active: true, roleId: true, ...USER_ACCESS_INCLUDE },
    }),
  ]);
  const membersOf = (roleId: string) => users.filter((u) => u.roleId === roleId || u.userRoles.some((r) => r.role.id === roleId));
  const view = roles.map((r) => ({ ...r, superAdmin: roleIsSuperAdmin(r), perms: rolePermissions(r), count: membersOf(r.id).length }));
  const selected = view.find((r) => r.id === str(sp.role)) ?? view[0];
  const tab: RoleTab = ROLE_TABS.some((t) => t.key === sp.tab) ? (sp.tab as RoleTab) : "apps";
  const groups = [
    { label: "超级管理员", items: view.filter((r) => r.superAdmin) },
    { label: "系统角色", items: view.filter((r) => !r.superAdmin && r.system) },
    { label: "自定义角色", items: view.filter((r) => !r.superAdmin && !r.system) },
  ].filter((g) => g.items.length);
  const roleOptions = view.map((r) => ({ id: r.id, name: r.name, superAdmin: r.superAdmin }));

  const selectedMembers = selected ? membersOf(selected.id) : [];
  const memberIds = new Set(selectedMembers.map((u) => u.id));

  return (
    <>
      <TopBar crumbs={[{ label: "设置", href: "/settings" }, { label: "角色权限" }]} actions={<NewRoleButton roles={roleOptions} />} />
      <Page wide>
        <PageHeader
          icon="🔐"
          title="角色权限"
          description="按「应用与菜单 → 功能动作 → 数据范围」配置角色，一名成员可拥有多个角色（权限取并集、数据范围取最宽）"
        />
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-[280px_1fr]">
          <Card className="h-fit p-1.5">
            {groups.map((g) => (
              <div key={g.label} className="mb-1 last:mb-0">
                <div className="px-2.5 pb-1 pt-2 text-[11px] font-medium text-ink-3">
                  {g.label} · {g.items.length}
                </div>
                {g.items.map((r) => (
                  <Link
                    key={r.id}
                    href={`/settings/roles?role=${r.id}&tab=${tab}`}
                    scroll={false}
                    className={cn("block rounded-md px-2.5 py-2 transition-colors duration-instant hover:bg-hover", selected?.id === r.id && "bg-active/70")}
                  >
                    <span className="flex items-center gap-1.5 text-sm font-medium text-ink">
                      {r.superAdmin && <ShieldCheck className="size-3.5 text-dot-violet" />}
                      <span className="truncate">{r.name}</span>
                      {r.system && <Lock className="size-3 shrink-0 text-ink-3" />}
                      <span className="ml-auto shrink-0 text-xs font-normal tabular-nums text-ink-3">{r.count} 人</span>
                    </span>
                    <span className="block truncate text-xs text-ink-3">
                      <span className="font-mono">{r.key}</span> · {summary(r.perms, r.superAdmin)}
                    </span>
                  </Link>
                ))}
              </div>
            ))}
          </Card>
          {selected && (
            <RoleEditor
              key={selected.id + selected.permissions + selected.dataScopes + selected.name + (selected.description ?? "")}
              disabledApps={disabledApps}
              initialTab={tab}
              roles={roleOptions}
              actor={{ superAdmin: me.superAdmin, permissions: me.permissions, dataScopes: me.dataScopes }}
              role={{
                id: selected.id,
                key: selected.key,
                name: selected.name,
                description: selected.description,
                system: selected.system,
                superAdmin: selected.superAdmin,
                legacy: selected.permVersion < 2,
                permissions: selected.perms,
                dataScopes: parseDataScopes(selected.dataScopes),
                members: selectedMembers.map((u) => ({
                  id: u.id,
                  name: u.name,
                  avatarColor: u.avatarColor,
                  title: u.title,
                  active: u.active,
                  primary: u.roleId === selected.id,
                  manageable: me.superAdmin || !userAccessOf(u).superAdmin,
                })),
              }}
              candidates={users
                .filter((u) => u.active && !memberIds.has(u.id) && (me.superAdmin || !userAccessOf(u).superAdmin))
                .map((u) => ({ id: u.id, name: u.name, avatarColor: u.avatarColor, title: u.title }))}
            />
          )}
        </div>
      </Page>
    </>
  );
}
