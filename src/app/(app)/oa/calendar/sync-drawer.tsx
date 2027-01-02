"use client";

import { useState } from "react";
import { Copy, KeyRound, Smartphone } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent, DrawerContent } from "@/components/ui/dialog";
import { ActionField, Input } from "@/components/ui/input";
import { SegmentedControl } from "@/components/ui/tabs";
import { useAction } from "@/components/ui/use-action";
import { Switch } from "@/components/oa/switch";
import { copyWithToast } from "@/lib/clipboard";
import { DEVICE_LABEL_MAX, type DeviceItem, type SyncLogItem, type SyncOverview } from "@/lib/calendar/shared";
import { AccountsPanel, SectionTitle } from "./sync-accounts";
import { createDevicePassword, createFeedToken, loadSyncLogs, loadSyncOverview, revokeDevice, rotateDevicePassword, saveSyncPreference } from "./sync-actions";

type Tab = "phone" | "accounts" | "privacy" | "logs";
const TABS: { value: Tab; label: string }[] = [
  { value: "phone", label: "手机日历" },
  { value: "accounts", label: "外部账户" },
  { value: "privacy", label: "隐私" },
  { value: "logs", label: "同步记录" },
];

type Secret = { title: string; description: string; value: string; label: string };

/** 读取与打开由同一次点击触发，不放在 effect 里 */
export function useSyncDrawer() {
  const { run } = useAction();
  const [open, setOpen] = useState(false);
  const [overview, setOverview] = useState<SyncOverview | null>(null);
  const [logs, setLogs] = useState<SyncLogItem[] | null>(null);
  const reload = () => {
    void run(() => loadSyncOverview(), { refresh: false, onSuccess: setOverview });
    void run(() => loadSyncLogs(), { refresh: false, onSuccess: setLogs });
  };
  return {
    show: () => {
      setOpen(true);
      reload();
    },
    props: { open, onOpenChange: setOpen, overview, logs, reload },
  };
}

export function SyncDrawer({ open, onOpenChange, overview, logs, reload }: ReturnType<typeof useSyncDrawer>["props"]) {
  const [tab, setTab] = useState<Tab>("phone");
  const [secret, setSecret] = useState<Secret | null>(null);
  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DrawerContent
          title="日历联动与同步"
          description="连接手机日历和外部账户，设置对外同步的内容"
          header={<h2 className="text-[16px] font-semibold tracking-[-0.015em] text-ink">日历联动与同步</h2>}
          toolbar={<SegmentedControl ariaLabel="日历联动与同步" options={TABS} value={tab} onChange={setTab} />}
        >
          <div data-calendar-sync={tab}>
            {!overview || !logs ? (
              <p className="text-[13px] text-ink-3">正在读取…</p>
            ) : tab === "phone" ? (
              <PhonePanel overview={overview} reload={reload} onSecret={setSecret} />
            ) : tab === "accounts" ? (
              <AccountsPanel accounts={overview.accounts} reload={reload} />
            ) : tab === "privacy" ? (
              <PrivacyPanel overview={overview} reload={reload} />
            ) : (
              <LogsPanel logs={logs} />
            )}
          </div>
        </DrawerContent>
      </Dialog>
      {/* 明文只放在这里：关闭时整个状态清空，不写入其他地方 */}
      <Dialog open={!!secret} onOpenChange={(o) => !o && setSecret(null)}>
        {secret && <SecretContent secret={secret} onClose={() => setSecret(null)} />}
      </Dialog>
    </>
  );
}

function SecretContent({ secret, onClose }: { secret: Secret; onClose: () => void }) {
  return (
    <DialogContent
      size="sm"
      title={secret.title}
      description={secret.description}
      unsaved="acknowledge"
      footer={
        <Button variant="primary" onClick={onClose}>
          我已保存
        </Button>
      }
    >
      <div className="flex items-center gap-2 pb-2">
        <p data-calendar-secret className="min-w-0 flex-1 select-all rounded-[8px] bg-sunken px-3 py-2 text-center font-mono text-[15px] text-ink [overflow-wrap:anywhere]">
          {secret.value}
        </p>
        <Button onClick={() => void copyWithToast(secret.value, "已复制", { label: secret.label })}>
          <Copy className="size-3.5" />
          复制
        </Button>
      </div>
    </DialogContent>
  );
}

// ───────────── 手机日历 ─────────────

type Device = "iphone" | "mac" | "android";
const DEVICES: { value: Device; label: string; name: string; steps: string[] }[] = [
  { value: "iphone", label: "iPhone / iPad", name: "我的 iPhone", steps: ["打开「设置 → 日历 → 日历账户 → 添加账户 → 其他」", "选择「添加 CalDAV 账户」", "填入上面的服务器、用户名和同步密码，然后存储"] },
  { value: "mac", label: "Mac", name: "我的 Mac", steps: ["打开「系统设置 → 互联网账户 → 添加账户」", "选择「添加其他账户 → CalDAV 账户」，类型选「手动」", "填入上面的服务器、用户名和同步密码，然后登录"] },
  { value: "android", label: "Android", name: "我的 Android", steps: ["安装 DAVx⁵，点「+」添加账户", "选择「使用 URL 和用户名登录」，填入上面三项", "勾选「OA 日程」，再到系统日历里打开它"] },
];

function CopyRow({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <ActionField
      label={label}
      hint={hint}
      action={
        <Button onClick={() => void copyWithToast(value, `${label}已复制`, { label })}>
          <Copy className="size-3.5" />
          复制
        </Button>
      }
    >
      <Input readOnly value={value} className="font-mono" />
    </ActionField>
  );
}

function PhonePanel({ overview, reload, onSecret }: { overview: SyncOverview; reload: () => void; onSecret: (s: Secret) => void }) {
  const { run, pending } = useAction();
  const [device, setDevice] = useState<Device>("iphone");
  const [name, setName] = useState(DEVICES[0].name);
  const origin = window.location.origin;
  const guide = DEVICES.find((d) => d.value === device)!;
  const phones = overview.devices.filter((d) => d.kind === "CALDAV");
  const feed = overview.devices.find((d) => d.kind === "ICS");

  const showPassword = (label: string) => (r: { secret: string }) => {
    onSecret({ title: "同步密码", description: `用于「${label}」。只显示这一次，请现在填到设备里。`, value: r.secret, label: "同步密码" });
    reload();
  };
  const makeFeed = () =>
    run(() => createFeedToken(), {
      refresh: false,
      onSuccess: (r) => {
        onSecret({ title: "订阅链接", description: "只显示这一次。拿到链接的人都能看到你的日程，不要转发；泄露后请重置。", value: `${origin}/api/calendar/feed/${r.secret}.ics`, label: "订阅链接" });
        reload();
      },
    });

  return (
    <div className="space-y-6">
      <section className="space-y-3">
        <SegmentedControl
          ariaLabel="设备"
          options={DEVICES}
          value={device}
          onChange={(v) => {
            setDevice(v);
            setName(DEVICES.find((d) => d.value === v)!.name);
          }}
        />
        <CopyRow label="服务器" value={origin} hint={origin.startsWith("http:") ? "当前是 http 地址，密码和日程会明文传输，部分手机会拒绝连接。建议改用 https 地址。" : undefined} />
        <CopyRow label="用户名" value={overview.username} />
        <form
          onSubmit={(e) => {
            e.preventDefault();
            const label = name.trim();
            void run(() => createDevicePassword(label), { refresh: false, onSuccess: showPassword(label) });
          }}
        >
          <ActionField
            label="设备名称"
            hint="每台设备用单独的同步密码，只能用来同步日历。不要在手机里填写 OA 登录密码。"
            action={
              <Button type="submit" variant="primary" loading={pending} disabled={!name.trim()}>
                <KeyRound className="size-3.5" />
                生成同步密码
              </Button>
            }
          >
            <Input value={name} maxLength={DEVICE_LABEL_MAX} onChange={(e) => setName(e.target.value)} />
          </ActionField>
        </form>
        <ol className="space-y-1.5 text-[13px] leading-relaxed text-ink-2">
          {guide.steps.map((s, i) => (
            <li key={s} className="flex gap-2">
              <span className="font-mono text-ink-3">{i + 1}.</span>
              <span className="min-w-0">{s}</span>
            </li>
          ))}
        </ol>
      </section>

      <section>
        <SectionTitle>已连接的设备</SectionTitle>
        {phones.length ? (
          <ul className="divide-y divide-line border-y border-line">
            {phones.map((d) => (
              <DeviceRow key={d.id} device={d} reload={reload} onRotated={showPassword(d.label)} />
            ))}
          </ul>
        ) : (
          <p className="text-[13px] text-ink-3">还没有设备。</p>
        )}
      </section>

      <section data-calendar-feed>
        <SectionTitle>只读订阅链接</SectionTitle>
        <p className="text-[13px] leading-relaxed text-ink-3">适合只支持 .ics 订阅的日历。只能查看，不能在那边修改，多久刷新由对方决定。</p>
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <span className="mr-auto text-[13px] text-ink-2">{feed ? <>已生成，末 4 位 <span className="font-mono">{feed.hint}</span></> : "还没有生成"}</span>
          {feed ? (
            <>
              <ConfirmButton size="sm" title="重置订阅链接" description="旧链接会立即失效，已经订阅的日历要换成新链接。" confirmText="重置" onConfirm={makeFeed}>
                重置链接
              </ConfirmButton>
              <ConfirmButton size="sm" variant="ghost" danger title="停用订阅链接" description="链接会立即失效，已订阅的日历不再更新。" confirmText="停用" onConfirm={() => run(() => revokeDevice(feed.id), { success: "已停用", refresh: false, onSuccess: reload })}>
                停用
              </ConfirmButton>
            </>
          ) : (
            <Button size="sm" loading={pending} onClick={() => void makeFeed()}>
              生成链接
            </Button>
          )}
        </div>
      </section>
    </div>
  );
}

function DeviceRow({ device: d, reload, onRotated }: { device: DeviceItem; reload: () => void; onRotated: (r: { secret: string }) => void }) {
  const { run } = useAction();
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 py-3" data-calendar-device={d.id}>
      <span aria-hidden className="flex size-9 shrink-0 items-center justify-center rounded-[8px] bg-hover text-ink-2">
        <Smartphone className="size-4" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="truncate text-[14px] font-medium text-ink">{d.label}</p>
        <p className="mt-0.5 truncate text-xs text-ink-3">
          密码 <span className="font-mono">••••{d.hint}</span> · {d.lastUsedAt ? <>最近同步 <span className="font-mono">{d.lastUsedAt}</span></> : "还没有使用"}
        </p>
        {d.lastClient && <p className="truncate text-xs text-ink-3">{d.lastClient}</p>}
      </div>
      <div className="flex gap-1">
        <ConfirmButton size="sm" variant="ghost" title="重置同步密码" description={`「${d.label}」的旧密码会立即失效，要在设备上换成新密码。`} confirmText="重置" onConfirm={() => run(() => rotateDevicePassword(d.id), { refresh: false, onSuccess: onRotated })}>
          重置密码
        </ConfirmButton>
        <ConfirmButton size="sm" variant="ghost" danger title="撤销设备" description={`「${d.label}」会立即停止同步。已经下载到设备上的日程不会被收回。`} confirmText="撤销" onConfirm={() => run(() => revokeDevice(d.id), { success: "已撤销", refresh: false, onSuccess: reload })}>
          撤销
        </ConfirmButton>
      </div>
    </li>
  );
}

// ───────────── 隐私 ─────────────

function PrivacyPanel({ overview, reload }: { overview: SyncOverview; reload: () => void }) {
  const { run, pending } = useAction();
  const { preference: p, sample } = overview;
  const save = (patch: Partial<typeof p>) => void run(() => saveSyncPreference({ ...p, ...patch }), { success: "已保存", refresh: false, onSuccess: reload });
  const rows = [
    { key: "shareAttendees" as const, title: "对外带出参会人详情", text: "打开后，参会人的姓名、邮箱和回复会写进手机和外部日历。" },
    { key: "onlyMineOrAccepted" as const, title: "仅同步我创建或已接受的日程", text: "关闭后，待回复和待定的邀请也会带出。已拒绝的始终不带出。" },
  ];
  return (
    <div className="space-y-6">
      <ul className="divide-y divide-line border-y border-line">
        {rows.map((r) => (
          <li key={r.key} className="flex items-center justify-between gap-4 py-3">
            <span className="min-w-0">
              <span className="block text-[14px] font-medium text-ink">{r.title}</span>
              <span className="mt-0.5 block text-xs leading-relaxed text-ink-3">{r.text}</span>
            </span>
            <Switch label={r.title} checked={p[r.key]} disabled={pending} onChange={(v) => save({ [r.key]: v })} />
          </li>
        ))}
      </ul>
      <section data-calendar-preview>
        <SectionTitle action={<span className="text-xs text-ink-3"><span className="font-mono">{overview.exposedCount}</span> 条未结束的日程</span>}>对方日历里会看到</SectionTitle>
        {sample ? (
          <div className="space-y-1 border-l-2 border-line-strong pl-3 text-[13px] text-ink-2">
            <p className="font-medium text-ink [overflow-wrap:anywhere]">{sample.title}</p>
            <p className="font-mono">{sample.when}</p>
            {sample.location && <p className="[overflow-wrap:anywhere]">{sample.location}</p>}
            {p.shareAttendees && sample.attendees.length > 0 && <p>参会人：{sample.attendees.join("、")}</p>}
          </div>
        ) : (
          <p className="text-[13px] text-ink-3">目前没有会带出的日程。</p>
        )}
      </section>
    </div>
  );
}

// ───────────── 同步记录 ─────────────

function LogsPanel({ logs }: { logs: SyncLogItem[] }) {
  const [only, setOnly] = useState<"all" | "conflict">("all");
  const list = only === "all" ? logs : logs.filter((l) => l.kind === "CONFLICT");
  return (
    <div className="space-y-3">
      <SegmentedControl ariaLabel="记录类型" value={only} onChange={setOnly} options={[{ value: "all", label: "全部" }, { value: "conflict", label: "只看冲突" }]} />
      <p className="text-xs text-ink-3">两边都改过同一条日程时，保留最后修改的一边。记录保留 <span className="font-mono">90</span> 天。</p>
      {list.length ? (
        <ul className="divide-y divide-line border-y border-line">
          {list.map((l) => (
            <li key={l.id} className="flex items-start gap-2.5 py-2.5" data-calendar-log={l.kind}>
              <Dot className="mt-1.5" color={l.kind === "CONFLICT" ? "orange" : l.result === "OK" ? "green" : "red"} />
              <div className="min-w-0 flex-1">
                <p className="text-[13.5px] text-ink [overflow-wrap:anywhere]">{l.kind === "CONFLICT" ? `冲突：${l.title}` : l.source}</p>
                <p className="mt-0.5 text-xs leading-relaxed text-ink-3 [overflow-wrap:anywhere]">{l.kind === "CONFLICT" ? `${l.source}；${l.text}` : l.text}</p>
              </div>
              <span className="shrink-0 font-mono text-xs text-ink-3">{l.at}</span>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-[13px] text-ink-3">{only === "all" ? "还没有同步记录。" : "没有冲突。"}</p>
      )}
    </div>
  );
}
