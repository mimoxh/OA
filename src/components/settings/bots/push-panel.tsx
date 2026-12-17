"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { Copy, MessageSquare, Plus, Star, Trash2, Users } from "lucide-react";
import { getHermesPushConfigAction, saveHermesPushConfigAction } from "@/app/(app)/settings/ai/actions";
import { getProactiveViewAction, saveProactiveConfigAction } from "@/app/(app)/settings/ai/proactive-actions";
import { Switch } from "@/components/oa/switch";
import { SendPanel, TasksPanel } from "@/components/settings/ai-agent-proactive";
import { Badge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import type { ActionResult } from "@/lib/action";
import type { ProactiveConfigView } from "@/lib/ai/agent-proactive-shared";
import { PUSH_HERMES_EXAMPLE, type PushConfigView } from "@/lib/ai/hermes-push-shared";
import {
  PUSH_MAX_RATE_PER_HOUR,
  PUSH_MAX_RATE_PER_MINUTE,
  PUSH_MAX_TARGETS,
  pushKindLabel,
  pushTargetDisplay,
  pushTargetKey,
  type PushTargetRef,
  type PushTargetView,
} from "@/lib/bots/push-shared";
import { copyWithToast } from "@/lib/clipboard";
import { cn } from "@/lib/utils";

/** 配置归谁：内置助手一个助手一份；Hermes 一个 profile 一份，agentId 是从哪只助手打开的 */
export type PushPanelSource = { runtime: "builtin"; agentId: string } | { runtime: "hermes"; profileId: string; agentId?: string };

export type PushPanelView = ({ runtime: "builtin" } & ProactiveConfigView) | ({ runtime: "hermes" } & PushConfigView);

const TEXT = {
  builtin: {
    bot: "助手",
    enableHint: "默认关闭。开启后助手可免确认发到下面的白名单目标；不在白名单的目标只会生成待确认卡片。",
    defaultHint: "未指定目标时发到「默认目标」。",
    selfOnly: "私有助手只能发给你本人，或你所在的群聊。",
    rateHint: "按助手统计（个人提醒按各自私聊单独统计）",
  },
  hermes: {
    bot: "发言助手",
    enableHint: "默认关闭。关闭后 send_message 一律拒绝，list_push_targets 仍会返回开启指引。",
    defaultHint: "省略 target 时推送到「默认目标」。",
    selfOnly: "个人连接只能推送给你本人，或你所在的群聊。",
    rateHint: "按 profile 统计",
  },
} as const;

// ── 草稿 ──

type DraftTarget = PushTargetRef & { name: string; isSelf: boolean; view: PushTargetView | null };
type Draft = {
  enabled: boolean;
  ratePerMinute: number;
  ratePerHour: number;
  targets: DraftTarget[];
  defaultKey: string | null;
  /** 只用于内置助手 */
  allowPersonalReminders: boolean;
  /** 只用于 Hermes */
  pushAgentId: string;
};

function speakerOf(view: PushPanelView, openedFrom?: string): string {
  if (view.runtime !== "hermes") return "";
  return view.pushAgentId ?? view.agentOptions.find((a) => a.id === openedFrom)?.id ?? "";
}

function draftOf(view: PushPanelView, openedFrom?: string): Draft {
  const fallback = view.targets.find((t) => t.isDefault) ?? view.targets[0];
  return {
    enabled: view.enabled,
    ratePerMinute: view.ratePerMinute,
    ratePerHour: view.ratePerHour,
    targets: view.targets.map((t) => ({ kind: t.kind, refId: t.refId, name: t.name, isSelf: t.isSelf, view: t })),
    defaultKey: fallback ? pushTargetKey(fallback) : null,
    allowPersonalReminders: view.runtime === "builtin" && view.allowPersonalReminders,
    pushAgentId: speakerOf(view, openedFrom),
  };
}

// ── 读取与保存：两种运行时各用自己的 Server Action，权限规则不同 ──

type Saved = { view: PushPanelView; joinedGroups: string[]; warnings: string[] };

async function loadView(runtime: PushPanelView["runtime"], id: string): Promise<ActionResult<PushPanelView>> {
  if (runtime === "builtin") {
    const r = await getProactiveViewAction(id);
    return r.ok ? { ok: true, data: { runtime, ...r.data } } : r;
  }
  const r = await getHermesPushConfigAction(id);
  return r.ok ? { ok: true, data: { runtime, ...r.data } } : r;
}

async function saveDraft(view: PushPanelView, draft: Draft): Promise<ActionResult<Saved>> {
  const ref = ({ kind, refId }: DraftTarget) => ({ kind, refId });
  const def = draft.targets.find((t) => pushTargetKey(t) === draft.defaultKey);
  const common = {
    enabled: draft.enabled,
    ratePerMinute: draft.ratePerMinute,
    ratePerHour: draft.ratePerHour,
    targets: draft.targets.map(ref),
    defaultTarget: def ? ref(def) : null,
  };
  if (view.runtime === "builtin") {
    const r = await saveProactiveConfigAction(view.agentId, { ...common, allowPersonalReminders: draft.allowPersonalReminders });
    return r.ok ? { ok: true, data: { ...r.data, view: { runtime: "builtin", ...r.data.view } } } : r;
  }
  const r = await saveHermesPushConfigAction(view.profileId, { ...common, pushAgentId: draft.pushAgentId || null });
  return r.ok ? { ok: true, data: { ...r.data, view: { runtime: "hermes", ...r.data.view } } } : r;
}

// ── 表单 ──

function SwitchRow({ title, hint, checked, onChange }: { title: string; hint: ReactNode; checked: boolean; onChange: (v: boolean) => void }) {
  return (
    <div className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2.5">
      <div className="min-w-0">
        <div className="text-sm font-medium text-ink">{title}</div>
        <div className="text-xs text-ink-3">{hint}</div>
      </div>
      <Switch checked={checked} onChange={onChange} label={title} />
    </div>
  );
}

function TargetRow({ t, bot, isDefault, onDefault, onRemove }: { t: DraftTarget; bot: string; isDefault: boolean; onDefault: () => void; onRemove: () => void }) {
  const label = pushTargetDisplay(t);
  return (
    <li className="flex min-w-0 items-start gap-2 rounded-md border border-line px-2.5 py-2" data-push-target={label} data-push-target-kind={t.kind}>
      <span className="mt-0.5 shrink-0 text-ink-3">{t.kind === "dm" ? <MessageSquare className="size-4" /> : <Users className="size-4" />}</span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1">
          <span className="min-w-0 break-words text-sm text-ink">{label}</span>
          <span className="text-xs text-ink-3">{pushKindLabel(t.kind)}</span>
          {isDefault && <Badge color="orange">默认目标</Badge>}
        </div>
        {t.view?.problem && <div className="mt-0.5 text-xs text-danger">{t.view.problem}</div>}
        {t.view?.note && <div className="mt-0.5 text-xs text-ink-3">{t.view.note}</div>}
        {!t.view && <div className="mt-0.5 text-xs text-ink-3">保存后生效，{t.kind === "group" ? `会自动把${bot}加入该群` : "没有私聊时会自动创建"}</div>}
      </div>
      <div className="flex shrink-0 items-center gap-0.5">
        {!isDefault && (
          <Button variant="ghost" size="xs" onClick={onDefault} aria-label={`设为默认：${label}`}>
            <Star className="size-3" />
            <span className="max-sm:hidden">设为默认</span>
          </Button>
        )}
        <IconButton onClick={onRemove} aria-label={`移除：${label}`} title="移除">
          <Trash2 className="size-3.5" />
        </IconButton>
      </div>
    </li>
  );
}

function RateField({ label, max, initial, value, onChange }: { label: string; max: number; initial: number; value: number; onChange: (v: number) => void }) {
  return (
    <Field label={label} hint={`1~${max} 条，默认 ${initial}`}>
      <Input type="number" min={1} max={max} value={value} onChange={(e) => onChange(Math.max(1, Math.min(max, Number(e.target.value) || 1)))} />
    </Field>
  );
}

function SpeakerField({ view, value, onChange }: { view: PushConfigView; value: string; onChange: (id: string) => void }) {
  const speaker = view.agentOptions.find((a) => a.id === value);
  return (
    <>
      <Field
        label="发言助手"
        required
        hint={
          view.agentOptions.length
            ? "推送消息以该助手的头像和名称显示（收件人设置的备注昵称同样生效）。"
            : "该 profile 下还没有你可用的助手：先在「Hermes 连接」中点击「建助手并开聊」。"
        }
      >
        <Select value={value} onChange={(e) => onChange(e.target.value)} data-push-agent>
          <option value="">请选择</option>
          {view.agentOptions.map((a) => (
            <option key={a.id} value={a.id}>
              {a.name}
              {a.enabled ? "" : "（已停用）"}
              {a.visibility === "PRIVATE" ? " · 私有" : ""}
            </option>
          ))}
        </Select>
      </Field>
      {speaker?.visibility === "PRIVATE" && <p className="-mt-2 text-xs text-ink-3">私有助手只能推送给其创建者本人，或创建者所在的群聊。</p>}
    </>
  );
}

/** 推送设置表单：开关、白名单、限流两种运行时相同；Hermes 多「发言助手」，共享的内置助手多「允许成员设置个人提醒」 */
export function PushSettingsForm({ view, openedFrom, onSaved, refresh }: { view: PushPanelView; openedFrom?: string; onSaved: (v: PushPanelView) => void; refresh: boolean }) {
  const { run, pending: saving } = useAction();
  const [draft, setDraft] = useState<Draft>(() => draftOf(view, openedFrom));
  const [pickUser, setPickUser] = useState("");
  const text = TEXT[view.runtime];
  const keys = useMemo(() => new Set(draft.targets.map(pushTargetKey)), [draft.targets]);
  const full = draft.targets.length >= PUSH_MAX_TARGETS;
  const set = (patch: Partial<Draft>) => setDraft((d) => ({ ...d, ...patch }));

  const addTarget = (t: Omit<DraftTarget, "view">) => {
    if (keys.has(pushTargetKey(t)) || full) return;
    set({ targets: [...draft.targets, { ...t, view: null }], defaultKey: draft.defaultKey ?? pushTargetKey(t) });
  };
  const removeTarget = (key: string) => {
    const targets = draft.targets.filter((t) => pushTargetKey(t) !== key);
    set({ targets, defaultKey: draft.defaultKey === key ? (targets[0] ? pushTargetKey(targets[0]) : null) : draft.defaultKey });
  };

  const save = () =>
    void run(() => saveDraft(view, draft), {
      refresh,
      onSuccess: (saved) => {
        onSaved(saved.view);
        toast.success(saved.view.enabled ? "已保存，主动推送已开启" : "已保存，主动推送未开启");
        if (saved.joinedGroups.length) toast.success(`已把${text.bot}加入：${saved.joinedGroups.join("、")}`);
        for (const w of saved.warnings) toast.warning(w);
      },
    });

  const self = view.userOptions.find((u) => u.isSelf);
  const selfAdded = !!self && keys.has(`dm:${self.id}`);
  const otherUsers = view.userOptions.filter((u) => !u.isSelf && !keys.has(`dm:${u.id}`));

  return (
    <div className="min-w-0 space-y-4" data-push-settings={view.runtime}>
      <SwitchRow title="开启主动推送" hint={text.enableHint} checked={draft.enabled} onChange={(v) => set({ enabled: v })} />

      {view.runtime === "hermes" && <SpeakerField view={view} value={draft.pushAgentId} onChange={(id) => set({ pushAgentId: id })} />}

      <div className="min-w-0">
        <div className="mb-1 text-xs font-medium text-ink-2">
          白名单目标（
          <span className="font-mono tabular-nums">
            {draft.targets.length}/{PUSH_MAX_TARGETS}
          </span>
          ）
        </div>
        {draft.targets.length ? (
          <ul className="space-y-1.5" data-push-targets>
            {draft.targets.map((t) => {
              const key = pushTargetKey(t);
              return <TargetRow key={key} t={t} bot={text.bot} isDefault={draft.defaultKey === key} onDefault={() => set({ defaultKey: key })} onRemove={() => removeTarget(key)} />;
            })}
          </ul>
        ) : (
          <div className="rounded-md border border-dashed border-line px-3 py-3 text-center text-xs text-ink-3">还没有目标。至少添加一个；{text.defaultHint}</div>
        )}
        <div className="mt-2 space-y-2">
          {self && (
            <Button disabled={selfAdded || full} onClick={() => addTarget({ kind: "dm", refId: self.id, name: self.name, isSelf: true })} data-push-add-self>
              <Plus className="size-3.5" />
              {selfAdded ? "已添加「与我的私聊」" : "添加「与我的私聊」"}
            </Button>
          )}
          {view.selfOnlyDm ? (
            <p className="text-xs text-ink-3">{text.selfOnly}</p>
          ) : (
            <div className="flex min-w-0 gap-2">
              <Select className="min-w-0 flex-1" value={pickUser} onChange={(e) => setPickUser(e.target.value)} aria-label="选择同事" data-push-pick-user>
                <option value="">选择同事的私聊…</option>
                {otherUsers.map((u) => (
                  <option key={u.id} value={u.id}>
                    {u.name}
                  </option>
                ))}
              </Select>
              <Button
                disabled={!pickUser || full}
                onClick={() => {
                  const user = otherUsers.find((u) => u.id === pickUser);
                  if (user) addTarget({ kind: "dm", refId: user.id, name: user.name, isSelf: false });
                  setPickUser("");
                }}
              >
                <Plus className="size-3.5" />
                添加
              </Button>
            </div>
          )}
          <div className="min-w-0">
            <div className="mb-1 text-xs text-ink-3">勾选你所在的群聊（保存时自动把{text.bot}拉进群）：</div>
            {view.groupOptions.length ? (
              <div className="max-h-44 overflow-y-auto rounded-md border border-line" data-push-groups>
                {view.groupOptions.map((g) => {
                  const key = `group:${g.id}`;
                  const on = keys.has(key);
                  return (
                    <label key={g.id} className={cn("flex min-w-0 cursor-pointer items-center gap-2 border-b border-line px-2.5 py-1.5 text-sm last:border-b-0 hover:bg-hover", on && "bg-hover")}>
                      <input
                        type="checkbox"
                        className="size-3.5 shrink-0 accent-accent"
                        checked={on}
                        disabled={!on && full}
                        onChange={() => (on ? removeTarget(key) : addTarget({ kind: "group", refId: g.id, name: g.name, isSelf: false }))}
                        data-push-group={g.name}
                      />
                      <span className="min-w-0 flex-1 truncate text-ink">{g.name}</span>
                      <span className="shrink-0 font-mono text-xs tabular-nums text-ink-3">{g.memberCount} 人</span>
                    </label>
                  );
                })}
              </div>
            ) : (
              <div className="text-xs text-ink-3">你还没有加入任何群聊。</div>
            )}
          </div>
        </div>
      </div>

      {view.runtime === "builtin" && view.visibility !== "PRIVATE" && (
        <SwitchRow
          title="允许成员设置个人提醒"
          hint={`能使用该助手的成员可以让它定时发到「与自己的私聊」（每人最多 ${view.personalTaskLimit} 个启用中的提醒，仅本人可见）。`}
          checked={draft.allowPersonalReminders}
          onChange={(v) => set({ allowPersonalReminders: v })}
        />
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <RateField label="每分钟最多" max={PUSH_MAX_RATE_PER_MINUTE} initial={20} value={draft.ratePerMinute} onChange={(v) => set({ ratePerMinute: v })} />
        <RateField label="每小时最多" max={PUSH_MAX_RATE_PER_HOUR} initial={120} value={draft.ratePerHour} onChange={(v) => set({ ratePerHour: v })} />
      </div>
      <p className="-mt-1 text-xs leading-relaxed text-ink-3">
        {text.rateHint}，超出上限直接拒绝；同一目标的同一 dedupKey 24 小时内只发送一次。推送消息不会触发 AI 自动回复或 Webhook。
      </p>
      <div className="flex justify-end">
        <Button variant="primary" loading={saving} onClick={save} data-push-save>
          保存推送设置
        </Button>
      </div>
    </div>
  );
}

// ── Hermes 专有的说明 ──

/** 保存了也推不出去的原因；能正常推送时为 null */
function blockedReason(view: PushPanelView): string | null {
  if (view.runtime === "builtin") return view.agentEnabled ? null : "该助手或其模型服务已停用：启用前所有主动发送与定时任务都会被拒绝。";
  if (!view.mcpConfigured) return "该 profile 还没有生成 MCP 连接密钥：先在「AI 模型服务 → Hermes 接入」中生成连接密钥并写入 Hermes，推送才能被调用。";
  if (!view.mcpEnabled) return "该 profile 的 MCP 已停用：启用前所有推送请求都会被拒绝。";
  if (!view.connectionEnabled) return "Hermes 连接已停用：启用前推送会被拒绝。";
  return view.profileEnabled ? null : "该 profile 已停用：启用前推送会被拒绝。";
}

function HermesGuide() {
  const label = "测试指令（发给 Hermes）";
  return (
    <div className="space-y-2 rounded-md border border-line bg-sidebar/60 p-3 text-xs leading-relaxed text-ink-2" data-push-hermes-guide>
      <div className="font-medium text-ink">Hermes 侧</div>
      <p>
        升级 OA 后，在 Hermes 会话中执行一次 <code>/reload mcp</code>，即可发现 <code>mcp_oa_send_message</code> 与 <code>mcp_oa_list_push_targets</code>。之后在这里开关或增改白名单立即生效，无需重启 Hermes。
      </p>
      <div className="mb-1 flex items-center justify-between gap-2 text-ink-3">
        <span className="min-w-0 truncate">{label}</span>
        <button type="button" className="inline-flex shrink-0 items-center gap-1 text-accent hover:underline" onClick={() => void copyWithToast(PUSH_HERMES_EXAMPLE, `已复制${label}`)}>
          <Copy className="size-3" />
          复制
        </button>
      </div>
      <pre className="whitespace-pre-wrap break-all rounded-md border border-line bg-sidebar px-2.5 py-1.5 font-mono text-xs leading-relaxed text-ink">{PUSH_HERMES_EXAMPLE}</pre>
    </div>
  );
}

// ── 面板 ──

type Tab = "settings" | "tasks";

/**
 * 「主动消息」：机器人详情抽屉、聊天页弹窗与「Hermes 接入」的 profile 卡片共用。
 * 内置助手在 OA 里排定时任务，所以多一个「定时任务」页签；Hermes 的定时任务在 Hermes 里，这里只有推送设置。
 */
export function BotPushPanel({ source, initialTab = "settings", refresh = true }: { source: PushPanelSource; initialTab?: Tab; /** 操作成功后 router.refresh()：设置页要刷新列表，聊天页不用 */ refresh?: boolean }) {
  const { runtime } = source;
  const id = source.runtime === "builtin" ? source.agentId : source.profileId;
  const [view, setView] = useState<PushPanelView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>(initialTab);

  const load = useCallback(() => {
    loadView(runtime, id)
      .then((r) => {
        if (!r.ok) return setLoadError(r.error);
        setLoadError(null);
        setView(r.data);
      })
      .catch(() => setLoadError("读取失败，请刷新页面后重试"));
  }, [runtime, id]);
  useEffect(load, [load]);

  if (loadError) return <div className="py-6 text-center text-sm text-danger">{loadError}</div>;
  if (!view) return <div className="py-6 text-center text-sm text-ink-3">加载中…</div>;

  const blocked = blockedReason(view);
  const form = <PushSettingsForm key={`form:${view.updatedAt}`} view={view} openedFrom={source.agentId} refresh={refresh} onSaved={setView} />;
  return (
    <div className="min-w-0 space-y-3 pb-2" data-push-panel={view.runtime}>
      {blocked && <div className="rounded-md border border-tag-orange bg-tag-orange/40 px-3 py-2 text-xs leading-relaxed text-ink-2">{blocked}</div>}
      {view.runtime === "hermes" ? (
        <>
          <p className="text-xs leading-relaxed text-ink-3">
            Hermes 的定时任务凭 profile「{view.profileName}」的 MCP 连接密钥推送消息。这份设置属于该 profile，绑定它的助手共用。
          </p>
          {form}
          <HermesGuide />
        </>
      ) : !view.manageable ? (
        <TasksPanel view={view} refresh={refresh} reload={load} />
      ) : (
        <>
          <div className="flex gap-1 border-b border-line" role="tablist">
            {(
              [
                ["settings", "推送设置"],
                ["tasks", `定时任务（${view.tasks.length}）`],
              ] as const
            ).map(([key, label]) => (
              <button
                key={key}
                type="button"
                role="tab"
                aria-selected={tab === key}
                onClick={() => setTab(key)}
                className={cn("-mb-px border-b-2 px-3 py-1.5 text-[13px]", tab === key ? "border-accent font-medium text-ink" : "border-transparent text-ink-2 hover:text-ink")}
                data-push-tab={key}
              >
                {label}
              </button>
            ))}
          </div>
          {tab === "settings" ? (
            <div className="space-y-4">
              {form}
              <SendPanel key={`send:${view.updatedAt}`} view={view} />
            </div>
          ) : (
            <TasksPanel view={view} refresh={refresh} reload={load} />
          )}
        </>
      )}
    </div>
  );
}

const DIALOG_DESCRIPTION: Record<PushPanelSource["runtime"], string> = {
  builtin: "让助手按白名单主动发消息，或按计划定时提醒。消息以助手身份发送，不会触发 AI 自动回复。",
  hermes: "允许 Hermes 的定时任务以发言助手的身份，向白名单内的私聊或群聊推送消息。",
};

export function BotPushDialog({ name, onClose, ...panel }: { name: string; onClose: () => void } & Parameters<typeof BotPushPanel>[0]) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent size="lg" title={`主动推送 · ${name}`} description={DIALOG_DESCRIPTION[panel.source.runtime]} footer={<Button onClick={onClose}>关闭</Button>}>
        <BotPushPanel {...panel} />
      </DialogContent>
    </Dialog>
  );
}
