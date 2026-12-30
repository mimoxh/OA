"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, type ReactNode } from "react";
import { AlertTriangle, Copy, FileText, GitBranch, Lock, Plus, Search, ShieldCheck, Trash2, UserMinus, UserPlus } from "lucide-react";
import { MODULES, PERMISSION_GROUPS, hasPermission, isPluginModule, normalizePermissions, type ModuleKey } from "@/lib/permissions";
import { DATA_SCOPES, DATA_SCOPE_LABELS, SCOPE_MODULES, roleScope, scopeRank, type DataScope, type DataScopeMap } from "@/lib/auth/data-scope";
import { NAV_MODULES } from "@/lib/nav";
import { Avatar, UserChip } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent, DialogTrigger } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import { addRoleMembers, createRole, deleteRole, removeRoleMember, updateRole } from "@/app/(app)/settings/actions";
import { ROLE_TABS, type RoleTab } from "./role-tabs";

export type RoleMember = {
  id: string;
  name: string;
  avatarColor: string;
  title: string | null;
  active: boolean;
  primary: boolean;
  manageable: boolean;
};

export type RoleDetail = {
  id: string;
  key: string;
  name: string;
  description: string | null;
  system: boolean;
  superAdmin: boolean;
  /** 旧版权限格式（保存后升级为细粒度权限） */
  legacy: boolean;
  permissions: string[];
  dataScopes: Partial<DataScopeMap>;
  members: RoleMember[];
};

export type RoleActor = { superAdmin: boolean; permissions: string[]; dataScopes: DataScopeMap };
export type CandidateUser = { id: string; name: string; avatarColor: string; title: string | null };


const APP_GROUPS = PERMISSION_GROUPS.filter((g) => g.app);
const SYSTEM_GROUPS = PERMISSION_GROUPS.filter((g) => !g.app);
const NAV = new Map(NAV_MODULES.map((m) => [m.key, m]));

function sameSet(a: readonly string[], b: readonly string[]) {
  return a.length === b.length && [...a].sort().join() === [...b].sort().join();
}

function DangerBadge() {
  return (
    <Badge color="red" className="gap-0.5">
      <AlertTriangle className="size-3" />
      高危
    </Badge>
  );
}

function Toggle({ checked, disabled, onChange, label }: { checked: boolean; disabled?: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cn(
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors disabled:cursor-not-allowed disabled:opacity-50",
        checked ? "bg-accent" : "bg-line-strong",
      )}
    >
      <span className={cn("inline-block size-4 rounded-full bg-canvas shadow transition-transform", checked ? "translate-x-[18px]" : "translate-x-0.5")} />
    </button>
  );
}

export function RoleEditor({
  role,
  actor,
  candidates,
  disabledApps,
  initialTab,
  roles,
}: {
  role: RoleDetail;
  actor: RoleActor;
  candidates: CandidateUser[];
  disabledApps: string[];
  initialTab: RoleTab;
  roles: { id: string; name: string; superAdmin: boolean }[];
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [tab, setTab] = useState<RoleTab>(initialTab);
  const [name, setName] = useState(role.name);
  const [description, setDescription] = useState(role.description ?? "");
  const [perms, setPerms] = useState<string[]>(role.permissions);
  const [scopes, setScopes] = useState<Partial<DataScopeMap>>(role.dataScopes);
  const locked = role.superAdmin;
  const readOnly = locked || (role.key === "admin" && !actor.superAdmin);
  const effective = useMemo(() => normalizePermissions(perms), [perms]);
  const has = (p: string) => locked || effective.includes(p as never);
  const scopeDirty = SCOPE_MODULES.some((m) => roleScope(scopes, m.key) !== roleScope(role.dataScopes, m.key));
  const dirty = name !== role.name || description !== (role.description ?? "") || !sameSet(effective, role.permissions) || scopeDirty;

  /** 分级管理员只能勾选自己拥有的权限（角色原有的权限可以保留或取消） */
  const grantable = (p: string) => actor.superAdmin || hasPermission(actor.permissions, p as never) || role.permissions.includes(p);
  const scopeAllowed = (m: (typeof SCOPE_MODULES)[number]["key"], s: DataScope) =>
    actor.superAdmin || scopeRank(s) <= scopeRank(actor.dataScopes[m]) || scopeRank(s) <= scopeRank(roleScope(role.dataScopes, m));

  const setPerm = (p: string, on: boolean) => {
    const set = new Set(effective as string[]);
    if (on) set.add(p);
    else {
      set.delete(p);
      // 取消模块查看权限时，同时取消该模块的全部动作
      const [mod, action] = p.split(":");
      if (action === "view") for (const x of [...set]) if (x.startsWith(`${mod}:`)) set.delete(x);
    }
    setPerms([...set]);
  };

  const switchTab = (t: RoleTab) => {
    setTab(t);
    const url = new URL(window.location.href);
    url.searchParams.set("tab", t);
    window.history.replaceState(null, "", url);
  };

  const save = () =>
    run(() => updateRole({ id: role.id, name, description, permissions: effective, dataScopes: scopes as Record<string, string> }), {
      success: "角色已保存，成员刷新页面后生效",
    });

  return (
    <div className="min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h2 className="text-xl font-semibold text-ink">{role.name}</h2>
            {role.superAdmin && (
              <Badge color="purple">
                <ShieldCheck className="mr-1 size-3" />
                超级管理员
              </Badge>
            )}
            {role.system && (
              <Badge color="gray">
                <Lock className="mr-1 size-3" />
                系统内置
              </Badge>
            )}
            {role.legacy && !locked && <Badge color="yellow">旧版权限 · 保存后升级</Badge>}
          </div>
          <div className="mt-0.5 font-mono text-xs text-ink-3">{role.key}</div>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {!locked && <NewRoleButton roles={roles} copyFrom={role} />}
          <ConfirmButton
            danger
            variant="ghost"
            title={`删除角色「${role.name}」`}
            description={
              role.system ? "系统内置角色不能删除。" : role.members.length ? `该角色下还有 ${role.members.length} 名成员，请先移出成员。` : "删除后不可恢复。"
            }
            confirmText="删除"
            disabled={role.system || role.members.length > 0}
            onConfirm={() => run(() => deleteRole(role.id), { success: "角色已删除", refresh: false, onSuccess: () => router.replace("/settings/roles") })}
          >
            <Trash2 className="size-3.5" />
            删除
          </ConfirmButton>
          <Button variant="primary" loading={pending} disabled={!dirty || (role.key === "admin" && !actor.superAdmin)} onClick={save}>
            保存
          </Button>
        </div>
      </div>

      <div className="mt-4 grid max-w-xl grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="角色名称" required>
          <Input value={name} maxLength={30} disabled={role.key === "admin" && !actor.superAdmin} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="描述">
          <Input value={description} maxLength={100} disabled={role.key === "admin" && !actor.superAdmin} onChange={(e) => setDescription(e.target.value)} placeholder="可选" />
        </Field>
      </div>

      <div className="mt-6 flex gap-1 overflow-x-auto border-b border-line" role="tablist">
        {ROLE_TABS.map((t) => (
          <button
            key={t.key}
            type="button"
            role="tab"
            aria-selected={tab === t.key}
            onClick={() => switchTab(t.key)}
            className={cn(
              "-mb-px shrink-0 whitespace-nowrap border-b-2 px-3 py-2 text-sm transition-colors",
              tab === t.key ? "border-ink font-medium text-ink" : "border-transparent text-ink-2 hover:text-ink",
            )}
          >
            {t.label}
            {t.key === "members" && <span className="ml-1 text-xs tabular-nums text-ink-3">{role.members.length}</span>}
          </button>
        ))}
      </div>

      {locked && tab !== "members" && (
        <p className="mt-4 rounded-md bg-tag-purple/50 px-3 py-2 text-[13px] text-ink-2">
          超级管理员角色固定拥有全部应用、全部功能动作与全部数据，系统内置且不可修改；系统至少保留 1 位在职超级管理员。
        </p>
      )}

      <div className="mt-4">
        {tab === "apps" && <AppsTab has={has} setPerm={setPerm} grantable={grantable} readOnly={readOnly} disabledApps={disabledApps} />}
        {tab === "actions" && <ActionsTab has={has} setPerm={setPerm} grantable={grantable} readOnly={readOnly} disabledApps={disabledApps} />}
        {tab === "scope" && (
          <ScopeTab
            scopes={scopes}
            setScope={(m, s) => setScopes({ ...scopes, [m]: s })}
            has={has}
            allowed={scopeAllowed}
            readOnly={readOnly}
            superAdmin={locked}
          />
        )}
        {tab === "members" && <MembersTab role={role} candidates={candidates} />}
      </div>
    </div>
  );
}

type PermTabProps = {
  has: (p: string) => boolean;
  setPerm: (p: string, on: boolean) => void;
  grantable: (p: string) => boolean;
  readOnly: boolean;
  disabledApps: string[];
};

function AppsTab({ has, setPerm, grantable, readOnly, disabledApps }: PermTabProps) {
  return (
    <div className="space-y-6">
      <div className="overflow-hidden rounded-lg border border-line">
        <div className="border-b border-line bg-sidebar px-4 py-2 text-xs text-ink-2">开启后该角色可在工作台、导航栏与手机端看到应用入口；具体可执行的操作在「功能动作」中配置。</div>
        {MODULES.map((m) => {
          const view = `${m.key}:view`;
          const nav = NAV.get(m.key);
          const Icon = m.key === "orca" ? GitBranch : (nav?.icon ?? FileText);
          const disabled = disabledApps.includes(m.key);
          const on = has(view);
          const plugin = isPluginModule(m.key);
          return (
            <div key={m.key} className="flex items-start gap-3 border-b border-line px-4 py-3 last:border-0">
              <span className="mt-0.5 flex size-8 shrink-0 items-center justify-center rounded-lg bg-sidebar">
                <Icon className="size-4" style={{ color: m.key === "orca" ? "var(--brand)" : (nav?.color ?? "var(--ink-3)") }} />
              </span>
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-ink">
                  {m.name}
                  {plugin && <span className="rounded border border-line bg-panel-soft px-1.5 py-0.5 font-mono text-[10.5px] font-normal text-ink-3">扩展插件</span>}
                  {disabled && <Badge>{plugin ? "插件未启用" : "应用已停用"}</Badge>}
                </div>
                <div className="text-xs text-ink-3">{m.description}</div>
                {nav && (
                  <div className="mt-1.5 flex flex-wrap gap-1">
                    {nav.items.map((i) => {
                      const visible = on && (!i.perm || has(i.perm));
                      return (
                        <span
                          key={i.href}
                          className={cn("rounded border px-1.5 py-0.5 text-[11px]", visible ? "border-line text-ink-2" : "border-dashed border-line text-ink-3 line-through")}
                          title={i.perm ? `需要权限：${i.perm}` : undefined}
                        >
                          {i.label}
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>
              <Toggle label={`${m.name} 访问`} checked={on} disabled={readOnly || (!on && !grantable(view))} onChange={(v) => setPerm(view, v)} />
            </div>
          );
        })}
      </div>
      {SYSTEM_GROUPS.map((g) => (
        <div key={g.key} className="overflow-hidden rounded-lg border border-line">
          <div className="border-b border-line bg-sidebar px-4 py-2">
            <div className="text-sm font-medium text-ink">{g.key === "settings" ? "系统后台菜单" : g.label}</div>
            <div className="text-xs text-ink-3">{g.description}</div>
          </div>
          {g.items.map((i) => (
            <PermRow key={i.key} item={i} has={has} setPerm={setPerm} grantable={grantable} readOnly={readOnly} />
          ))}
        </div>
      ))}
    </div>
  );
}

function PermRow({
  item,
  has,
  setPerm,
  grantable,
  readOnly,
  dim,
}: {
  item: { key: string; label: string; description: string; danger?: boolean };
  dim?: boolean;
} & Omit<PermTabProps, "disabledApps">) {
  const on = has(item.key);
  const blocked = !on && !grantable(item.key);
  return (
    <label className={cn("flex cursor-pointer items-start gap-3 border-b border-line px-4 py-2.5 last:border-0", (readOnly || blocked) && "cursor-not-allowed", dim && "opacity-60")}>
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-accent"
        aria-label={item.label}
        checked={on}
        disabled={readOnly || blocked}
        onChange={(e) => setPerm(item.key, e.target.checked)}
      />
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-1.5 text-sm text-ink">
          {item.label}
          {item.danger && <DangerBadge />}
          {blocked && <span className="text-[11px] text-ink-3">（你没有该权限，不能授予）</span>}
        </span>
        <span className="block text-xs text-ink-3">{item.description}</span>
      </span>
      <code className="hidden shrink-0 text-[11px] text-ink-3 sm:block">{item.key}</code>
    </label>
  );
}

function ActionsTab({ has, setPerm, grantable, readOnly, disabledApps }: PermTabProps) {
  return (
    <div className="space-y-4">
      {APP_GROUPS.map((g) => {
        const app = g.app as ModuleKey;
        const viewOn = has(`${app}:view`);
        const actions = g.items.filter((i) => i.key !== `${app}:view`);
        const view = g.items.find((i) => i.key === `${app}:view`);
        return (
          <div key={g.key} className="overflow-hidden rounded-lg border border-line">
            <div className="flex flex-wrap items-center gap-2 border-b border-line bg-sidebar px-4 py-2">
              <span className="text-sm font-medium text-ink">{g.label}</span>
              {disabledApps.includes(app) && <Badge>应用已停用</Badge>}
              {!viewOn && <span className="text-xs text-ink-3">未开启访问，勾选任一动作会自动开启</span>}
              <span className="ml-auto text-xs text-ink-3">{g.description}</span>
            </div>
            {view && <PermRow item={view} has={has} setPerm={setPerm} grantable={grantable} readOnly={readOnly} />}
            {actions.map((i) => (
              <PermRow key={i.key} item={i} has={has} setPerm={setPerm} grantable={grantable} readOnly={readOnly} dim={!viewOn} />
            ))}
          </div>
        );
      })}
    </div>
  );
}

function ScopeTab({
  scopes,
  setScope,
  has,
  allowed,
  readOnly,
  superAdmin,
}: {
  scopes: Partial<DataScopeMap>;
  setScope: (m: string, s: DataScope) => void;
  has: (p: string) => boolean;
  allowed: (m: (typeof SCOPE_MODULES)[number]["key"], s: DataScope) => boolean;
  readOnly: boolean;
  superAdmin: boolean;
}) {
  return (
    <div className="space-y-3">
      <p className="text-xs text-ink-3">一人多角色时，同一模块取各角色中最宽的数据范围；只有授予了该模块访问权限的角色参与计算。</p>
      {SCOPE_MODULES.map((m) => {
        const current: DataScope = superAdmin ? "ALL" : roleScope(scopes, m.key);
        const active = has(`${m.key}:view`);
        return (
          <div key={m.key} className={cn("rounded-lg border border-line p-3", !active && "opacity-60")}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-sm font-medium text-ink">{m.label}</span>
              {!active && <Badge>未开启访问，不生效</Badge>}
            </div>
            <div className="mt-0.5 text-xs text-ink-3">{m.basis}</div>
            <div className="mt-2 grid grid-cols-2 gap-1.5 sm:grid-cols-4" role="radiogroup" aria-label={`${m.label} 数据范围`}>
              {DATA_SCOPES.map((s) => {
                const ok = allowed(m.key, s);
                return (
                  <button
                    key={s}
                    type="button"
                    role="radio"
                    aria-checked={current === s}
                    disabled={readOnly || !ok}
                    title={!ok ? "不能放宽到超出你自己的数据范围" : DATA_SCOPE_LABELS[s].description}
                    onClick={() => setScope(m.key, s)}
                    className={cn(
                      "rounded-md border px-2 py-1.5 text-left text-[13px] transition-colors duration-instant disabled:cursor-not-allowed",
                      current === s ? "border-accent bg-accent-soft font-medium text-accent" : "border-line text-ink-2 hover:bg-hover",
                      !ok && current !== s && "opacity-40",
                    )}
                  >
                    {DATA_SCOPE_LABELS[s].label}
                  </button>
                );
              })}
            </div>
            <div className="mt-1.5 text-[11px] text-ink-3">建议：{m.suggest}</div>
          </div>
        );
      })}
    </div>
  );
}

function MembersTab({ role, candidates }: { role: RoleDetail; candidates: CandidateUser[] }) {
  const { run } = useAction();
  return (
    <div>
      <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-ink-3">
          {role.members.length ? `共 ${role.members.length} 名成员` : "暂无成员"}；在这里加入的角色作为附加角色，不改变成员的主角色。
        </p>
        <AddMembersButton roleId={role.id} candidates={candidates} />
      </div>
      {role.members.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-line">
          {role.members.map((u) => (
            <div key={u.id} className={cn("flex items-center gap-3 border-b border-line px-3 py-2 last:border-0", !u.active && "opacity-60")}>
              <Avatar name={u.name} color={u.avatarColor} size={28} />
              <div className="min-w-0 flex-1">
                <Link href={`/settings/members?user=${u.id}`} className="flex flex-wrap items-center gap-1.5 text-sm font-medium text-ink hover:underline">
                  {u.name}
                  <Badge color={u.primary ? "blue" : "gray"}>{u.primary ? "主角色" : "附加角色"}</Badge>
                  {!u.active && <Badge color="red">已停用</Badge>}
                </Link>
                <div className="truncate text-xs text-ink-3">{u.title ?? "—"}</div>
              </div>
              {u.manageable && (
                <ConfirmButton
                  size="sm"
                  variant="ghost"
                  danger
                  title={`把「${u.name}」移出角色「${role.name}」？`}
                  description={u.primary ? "这是该成员的主角色，移出后其下一个角色会成为主角色。" : "移出后该成员不再拥有此角色的权限。"}
                  confirmText="移出"
                  onConfirm={() => run(() => removeRoleMember(role.id, u.id), { success: "已移出角色" })}
                >
                  <UserMinus className="size-3.5" />
                  <span className="max-sm:hidden">移出</span>
                </ConfirmButton>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function AddMembersButton({ roleId, candidates }: { roleId: string; candidates: CandidateUser[] }) {
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  const [picked, setPicked] = useState<string[]>([]);
  const list = candidates.filter((u) => !q || u.name.includes(q) || (u.title ?? "").includes(q));
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) {
          setQ("");
          setPicked([]);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" disabled={!candidates.length}>
          <UserPlus className="size-3.5" />
          添加成员
        </Button>
      </DialogTrigger>
      <DialogContent
        size="sm"
        title="添加角色成员"
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              disabled={!picked.length}
              onClick={() => run(() => addRoleMembers(roleId, picked), { success: `已添加 ${picked.length} 名成员`, onSuccess: () => setOpen(false) })}
            >
              添加{picked.length ? `（${picked.length}）` : ""}
            </Button>
          </>
        }
      >
        <label className="relative mb-2 block">
          <Search className="pointer-events-none absolute left-2 top-1/2 size-3.5 -translate-y-1/2 text-ink-3" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索姓名或职位" className="pl-7" data-form-ignore />
        </label>
        <div className="max-h-72 overflow-y-auto pb-2" data-form-value={picked.join()}>
          {list.length === 0 && <p className="py-6 text-center text-xs text-ink-3">没有可添加的成员</p>}
          {list.map((u) => {
            const on = picked.includes(u.id);
            return (
              <label key={u.id} className="flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 hover:bg-hover">
                <input type="checkbox" className="size-4 accent-accent" checked={on} onChange={() => setPicked(on ? picked.filter((x) => x !== u.id) : [...picked, u.id])} />
                <UserChip name={u.name} color={u.avatarColor} />
                <span className="truncate text-xs text-ink-3">{u.title}</span>
              </label>
            );
          })}
        </div>
      </DialogContent>
    </Dialog>
  );
}

export function NewRoleButton({
  roles,
  copyFrom,
  trigger,
}: {
  roles: { id: string; name: string; superAdmin: boolean }[];
  copyFrom?: { id: string; name: string };
  trigger?: ReactNode;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const blank = { key: "", name: copyFrom ? `${copyFrom.name}（副本）` : "", description: "", copyFrom: copyFrom?.id ?? "" };
  const [form, setForm] = useState(blank);
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setForm(blank);
      }}
    >
      <DialogTrigger asChild>
        {trigger ??
          (copyFrom ? (
            <Button variant="ghost">
              <Copy className="size-3.5" />
              复制
            </Button>
          ) : (
            <Button variant="primary">
              <Plus className="size-3.5" />
              新建角色
            </Button>
          ))}
      </DialogTrigger>
      <DialogContent
        size="sm"
        title={copyFrom ? `复制角色「${copyFrom.name}」` : "新建角色"}
        footer={
          <>
            <Button onClick={() => setOpen(false)}>取消</Button>
            <Button
              variant="primary"
              loading={pending}
              onClick={() =>
                run(
                  () =>
                    createRole({
                      key: form.key,
                      name: form.name,
                      description: form.description,
                      permissions: ["oa:view", "docs:view", "webhook:use", "ai:use"],
                      copyFromId: form.copyFrom || null,
                    }),
                  {
                    success: "角色已创建",
                    onSuccess: (d) => {
                      setOpen(false);
                      router.push(`/settings/roles?role=${d.id}`);
                    },
                  },
                )
              }
            >
              创建
            </Button>
          </>
        }
      >
        <div className="space-y-3 pb-2">
          <Field label="角色名称" required>
            <Input autoFocus value={form.name} maxLength={30} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="例如：客服" />
          </Field>
          <Field label="角色标识" required hint="小写字母开头，可包含数字和下划线，用于审批流程中的「指定角色」">
            <Input value={form.key} maxLength={30} onChange={(e) => setForm({ ...form, key: e.target.value.toLowerCase() })} className="font-mono" placeholder="service" />
          </Field>
          <Field label="描述">
            <Input value={form.description} maxLength={100} onChange={(e) => setForm({ ...form, description: e.target.value })} />
          </Field>
          <Field label="复制权限与数据范围自" hint="不选择时默认仅有文档、OA 查看与个人机器人权限">
            <Select value={form.copyFrom} onChange={(e) => setForm({ ...form, copyFrom: e.target.value })}>
              <option value="">不复制</option>
              {roles
                .filter((r) => !r.superAdmin)
                .map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
            </Select>
          </Field>
        </div>
      </DialogContent>
    </Dialog>
  );
}
