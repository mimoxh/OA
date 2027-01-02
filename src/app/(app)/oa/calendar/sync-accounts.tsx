"use client";

import { useState } from "react";
import { Plus } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { ActionField, Field, Input, Select } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import { useAction } from "@/components/ui/use-action";
import { Switch } from "@/components/oa/switch";
import { PROVIDER_KEYS, PROVIDERS, UPCOMING_PROVIDERS, type AccountItem, type AccountProvider } from "@/lib/calendar/shared";
import { addCalendarAccount, removeCalendarAccount, setAccountMirror, syncAccountNow, testCalendarAccount, updateAccountSecret } from "./sync-actions";

export function SectionTitle({ children, action }: { children: string; action?: React.ReactNode }) {
  return (
    <div className="mb-2 flex min-h-8 items-center justify-between gap-2">
      <h3 className="text-[14px] font-semibold text-ink">{children}</h3>
      {action}
    </div>
  );
}

const Tile = ({ children, muted }: { children: string; muted?: boolean }) => (
  <span aria-hidden className={`flex h-9 min-w-9 shrink-0 items-center px-1 justify-center rounded-[8px] bg-hover text-[11px] font-semibold ${muted ? "text-ink-4" : "text-ink-2"}`}>
    {children}
  </span>
);

export function AccountsPanel({ accounts, reload }: { accounts: AccountItem[]; reload: () => void }) {
  const [adding, setAdding] = useState(false);
  return (
    <div className="space-y-6">
      {(accounts.length > 0 || !adding) && <section>
        <SectionTitle
          action={
            !adding && (
              <Button size="sm" onClick={() => setAdding(true)}>
                <Plus className="size-3.5" />
                添加账户
              </Button>
            )
          }
        >
          已连接
        </SectionTitle>
        {accounts.length ? (
          <ul className="divide-y divide-line border-y border-line">
            {accounts.map((a) => (
              <AccountRow key={a.id} account={a} reload={reload} />
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-ink-3">还没有外部账户。连接 QQ 邮箱或网易邮箱后，那边的日程会显示在日历里，也可以直接修改。</p>
        )}
      </section>}
      {adding && (
        <AddAccountForm
          onClose={() => setAdding(false)}
          onAdded={() => {
            setAdding(false);
            reload();
          }}
        />
      )}
      <section>
        <SectionTitle>即将接入</SectionTitle>
        <ul className="divide-y divide-line border-y border-line">
          {UPCOMING_PROVIDERS.map((name) => (
            <li key={name} className="flex items-center gap-3 py-2.5 text-[13.5px] text-ink-3" data-calendar-upcoming>
              <Tile muted>{name.slice(0, 1)}</Tile>
              <span className="min-w-0 flex-1">{name}</span>
              <span className="text-xs">即将接入</span>
            </li>
          ))}
        </ul>
        <p className="mt-2 text-xs leading-relaxed text-ink-3">这些服务要跳转授权。没有公网域名时，将由 OA 桌面端在本机完成授权，不需要额外配置。</p>
      </section>
    </div>
  );
}

function AccountRow({ account: a, reload }: { account: AccountItem; reload: () => void }) {
  const { run, pending } = useAction();
  const [secret, setSecret] = useState("");
  const [editing, setEditing] = useState(false);
  const info = PROVIDERS[a.provider];
  const reauth = a.status === "REAUTH";
  const status = a.status === "SYNCING" ? { color: "blue" as const, text: "正在同步" } : a.error ? { color: "red" as const, text: a.error } : { color: "green" as const, text: a.lastSyncAt ? "已同步" : "等待首次同步" };
  return (
    <li className="space-y-2.5 py-3" data-calendar-account={a.id}>
      <div className="flex items-start gap-3">
        <Tile>{info.short}</Tile>
        <div className="min-w-0 flex-1">
          <p className="truncate text-[14px] font-medium text-ink">{a.username}</p>
          <div className="mt-1 flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs text-ink-3">
            <Badge color={status.color} className="!whitespace-normal !leading-snug">{status.text}</Badge>
            {a.lastSyncAt && <span className="font-mono">{a.lastSyncAt}</span>}
            {a.calendarName && <span>{a.calendarName}</span>}
            {a.secretHint && (
              <span>
                {info.secretLabel} <span className="font-mono">••••{a.secretHint}</span>
              </span>
            )}
          </div>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2 pl-12 max-md:pl-0">
        <Button size="sm" loading={pending} disabled={reauth} onClick={() => void run(() => syncAccountNow(a.id), { success: "同步完成" }).then(reload)}>
          立即同步
        </Button>
        <Button size="sm" variant="ghost" onClick={() => setEditing(!editing)} aria-expanded={editing || reauth}>
          更新{info.secretLabel}
        </Button>
        <ConfirmButton
          size="sm"
          variant="ghost"
          danger
          title="移除外部账户"
          description={`OA 会停止同步「${a.username}」，并删除从那里导入的日程。${info.label}里的日程不受影响。`}
          confirmText="移除"
          onConfirm={() => run(() => removeCalendarAccount(a.id), { success: "已移除", onSuccess: reload })}
        >
          移除
        </ConfirmButton>
      </div>
      {(editing || reauth) && (
        <form
          className="pl-12 max-md:pl-0"
          onSubmit={(e) => {
            e.preventDefault();
            void run(() => updateAccountSecret(a.id, secret), {
              success: "已更新，恢复同步",
              onSuccess: () => {
                setSecret("");
                setEditing(false);
                reload();
              },
            });
          }}
        >
          <ActionField
            label={`新的${info.secretLabel}`}
            action={
              <Button type="submit" loading={pending} disabled={!secret.trim()}>
                保存
              </Button>
            }
          >
            <Input type="password" autoComplete="new-password" value={secret} onChange={(e) => setSecret(e.target.value)} />
          </ActionField>
        </form>
      )}
      <div className="flex items-center justify-between gap-3 pl-12 text-[13px] text-ink-2 max-md:pl-0">
        <span>
          把 OA 日程也写入该日历
          <span className="block text-xs text-ink-3">关闭后，已写入的 OA 日程会从那边撤回。</span>
        </span>
        <Switch
          label={`把 OA 日程也写入 ${a.username}`}
          checked={a.mirror}
          disabled={pending}
          onChange={(on) => void run(() => setAccountMirror(a.id, on), { success: on ? "已打开，稍后写入" : "已关闭，稍后撤回", onSuccess: reload })}
        />
      </div>
    </li>
  );
}

type Found = { href: string; name: string }[];

function AddAccountForm({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const { run, pending } = useAction();
  const [provider, setProvider] = useState<AccountProvider>("QQ");
  const [server, setServer] = useState("");
  const [username, setUsername] = useState("");
  const [secret, setSecret] = useState("");
  const [found, setFound] = useState<Found | null>(null);
  const [href, setHref] = useState("");
  const [error, setError] = useState<string | null>(null);
  const info = PROVIDERS[provider];
  // 任何一项改动后都要重新测试，不能拿旧结果去保存
  const change = (apply: () => void) => {
    apply();
    setFound(null);
    setError(null);
  };
  const input = { provider, username, secret, serverUrl: server || undefined };

  const test = async () => {
    setError(null);
    const r = await run(() => testCalendarAccount(input), { refresh: false });
    if (!r.ok) return setError(r.error);
    setFound(r.data);
    setHref(r.data[0].href);
  };
  const save = () => run(() => addCalendarAccount({ ...input, calendarHref: href }), { success: "已连接，日程会自动同步", onSuccess: onAdded });

  return (
    <section data-calendar-add>
      <SectionTitle>添加账户</SectionTitle>
      <form
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          void (found ? save() : test());
        }}
      >
        <div className="overflow-x-auto [scrollbar-width:none]">
          <SegmentedControl
            ariaLabel="日历服务"
            value={provider}
            onChange={(v) =>
              change(() => {
                setProvider(v);
                setServer("");
              })
            }
            options={PROVIDER_KEYS.map((k) => ({ value: k, label: PROVIDERS[k].label }))}
          />
        </div>
        <Field label="服务器地址" required={!info.server} hint={info.server ? "一般不用改；连接失败时可填写服务商给出的地址。" : undefined}>
          <Input className="font-mono" inputMode="url" value={server} placeholder={info.server ?? "https://dav.example.com/"} onChange={(e) => change(() => setServer(e.target.value))} />
        </Field>
        <div className="grid grid-cols-2 gap-3 max-md:grid-cols-1">
          <Field label={info.emailSuffix ? "邮箱地址" : "用户名"} required>
            <Input autoComplete="off" value={username} placeholder={info.emailSuffix ? `name${info.emailSuffix}` : undefined} onChange={(e) => change(() => setUsername(e.target.value))} />
          </Field>
          <Field label={info.secretLabel} required>
            <Input type="password" autoComplete="new-password" value={secret} onChange={(e) => change(() => setSecret(e.target.value))} />
          </Field>
        </div>
        <p className="text-xs leading-relaxed text-ink-3">{info.guide}</p>
        {error && (
          <p role="alert">
            <Badge color="red" className="!whitespace-normal !leading-snug">{error}</Badge>
          </p>
        )}
        {found && (
          <div className="space-y-2" role="status">
            <Badge color="green">连接成功，找到 {found.length} 个日历</Badge>
            {found.length > 1 && (
              <Field label="要同步的日历">
                <Select value={href} onChange={(e) => setHref(e.target.value)}>
                  {found.map((c) => (
                    <option key={c.href} value={c.href}>
                      {c.name}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
          </div>
        )}
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose}>
            取消
          </Button>
          <Button loading={pending && !found} disabled={!username.trim() || !secret.trim() || (!info.server && !server.trim())} onClick={() => void test()}>
            测试连接
          </Button>
          <Button type="submit" variant="primary" loading={pending && !!found} disabled={!found}>
            保存并同步
          </Button>
        </div>
      </form>
    </section>
  );
}
