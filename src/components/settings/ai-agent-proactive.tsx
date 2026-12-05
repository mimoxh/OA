"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { BellRing, CalendarClock, MessageSquare, Pencil, Play, Plus, Send, Star, Trash2, Users } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/oa/switch";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import {
  formatZoned,
  PROACTIVE_CONTENT_MAX,
  PROACTIVE_MAX_RATE_PER_HOUR,
  PROACTIVE_MAX_RATE_PER_MINUTE,
  PROACTIVE_MAX_TARGETS,
  PROACTIVE_MIN_INTERVAL_MINUTES,
  PROACTIVE_MODE_LABELS,
  PROACTIVE_NAME_MAX,
  PROACTIVE_NO_PUSH,
  PROACTIVE_PROMPT_MAX,
  PROACTIVE_SCHEDULE_KINDS,
  PROACTIVE_SCHEDULE_LABELS,
  PROACTIVE_STATUS_META,
  PROACTIVE_TITLE_MAX,
  proactiveTargetDisplay,
  toZonedInputValue,
  WEEKDAY_LABELS,
  type ProactiveConfigView,
  type ProactiveScheduleKind,
  type ProactiveSummary,
  type ProactiveTargetKind,
  type ProactiveTargetView,
  type ProactiveTaskMode,
  type ProactiveTaskView,
} from "@/lib/ai/agent-proactive-shared";
import {
  createProactiveTaskAction,
  deleteProactiveTaskAction,
  getProactiveViewAction,
  runProactiveTaskNowAction,
  saveProactiveConfigAction,
  sendProactiveMessageAction,
  setProactiveTaskEnabledAction,
  updateProactiveTaskAction,
} from "@/app/(app)/settings/ai/proactive-actions";

// ── Agent 卡片徽标 ──

/** 「主动推送已开启 · N 个定时任务」；未开启且没有任务时不显示 */
export function ProactiveBadge({ summary }: { summary?: ProactiveSummary | null }) {
  if (!summary || (!summary.enabled && !summary.taskCount)) return null;
  const tasks = summary.taskCount ? `${summary.taskCount} 个定时任务` : "";
  return (
    <Badge color={summary.enabled ? "purple" : "blue"} className="max-w-full truncate">
      <span className="truncate" data-proactive-status>
        {summary.enabled ? `主动推送已开启${tasks ? ` · ${tasks}` : ""}` : tasks}
      </span>
    </Badge>
  );
}

// ── 白名单 ──

type DraftTarget = { kind: ProactiveTargetKind; refId: string; name: string; isSelf: boolean; view: ProactiveTargetView | null };
type ConfigDraft = { enabled: boolean; allowPersonalReminders: boolean; ratePerMinute: number; ratePerHour: number; targets: DraftTarget[]; defaultKey: string | null };

const keyOf = (t: { kind: ProactiveTargetKind; refId: string }) => `${t.kind}:${t.refId}`;

function configDraftOf(v: ProactiveConfigView): ConfigDraft {
  const targets = v.targets.map((t): DraftTarget => ({ kind: t.kind, refId: t.refId, name: t.name, isSelf: t.isSelf, view: t }));
  const def = v.targets.find((t) => t.isDefault);
  return {
    enabled: v.enabled,
    allowPersonalReminders: v.allowPersonalReminders,
    ratePerMinute: v.ratePerMinute,
    ratePerHour: v.ratePerHour,
    targets,
    defaultKey: def ? keyOf(def) : targets[0] ? keyOf(targets[0]) : null,
  };
}

function TargetRow({ t, isDefault, onDefault, onRemove }: { t: DraftTarget; isDefault: boolean; onDefault: () => void; onRemove: () => void }) {
  const label = proactiveTargetDisplay(t);
  return (
    <li className="flex min-w-0 items-start gap-2 rounded-md border border-line px-2.5 py-2" data-proactive-target={label} data-proactive-target-kind={t.kind}>
      <span className="mt-0.5 shrink-0 text-ink-3">{t.kind === "dm" ? <MessageSquare className="size-4" /> : <Users className="size-4" />}</span>
      <div className="min-w-0 flex-1">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <span className="min-w-0 break-words text-sm text-ink">{label}</span>
          <Badge color={t.kind === "dm" ? "blue" : "green"}>{t.kind === "dm" ? "私聊" : "群聊"}</Badge>
          {isDefault && <Badge color="orange">默认目标</Badge>}
        </div>
        {t.view?.problem && <div className="mt-0.5 text-xs text-danger">{t.view.problem}</div>}
        {t.view?.note && <div className="mt-0.5 text-xs text-ink-3">{t.view.note}</div>}
        {!t.view && <div className="mt-0.5 text-xs text-ink-3">保存后生效{t.kind === "group" ? "，会自动把助手加入该群" : "，没有私聊时会自动创建"}</div>}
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

function SettingsPanel({ view, onSaved, refresh }: { view: ProactiveConfigView; onSaved: (v: ProactiveConfigView) => void; refresh: boolean }) {
  const { run, pending: saving } = useAction();
  const [draft, setDraft] = useState<ConfigDraft>(() => configDraftOf(view));
  const [pickUser, setPickUser] = useState("");
  const keys = useMemo(() => new Set(draft.targets.map(keyOf)), [draft]);
  const set = (patch: Partial<ConfigDraft>) => setDraft((d) => ({ ...d, ...patch }));
  const full = draft.targets.length >= PROACTIVE_MAX_TARGETS;

  const addTarget = (t: Omit<DraftTarget, "view">) => {
    if (keys.has(keyOf(t)) || full) return;
    set({ targets: [...draft.targets, { ...t, view: null }], defaultKey: draft.defaultKey ?? keyOf(t) });
  };
  const removeTarget = (k: string) => {
    const targets = draft.targets.filter((t) => keyOf(t) !== k);
    set({ targets, defaultKey: draft.defaultKey === k ? (targets[0] ? keyOf(targets[0]) : null) : draft.defaultKey });
  };

  const save = () => {
    const def = draft.targets.find((t) => keyOf(t) === draft.defaultKey) ?? null;
    void run(
      () =>
        saveProactiveConfigAction(view.agentId, {
          enabled: draft.enabled,
          allowPersonalReminders: draft.allowPersonalReminders,
          ratePerMinute: draft.ratePerMinute,
          ratePerHour: draft.ratePerHour,
          targets: draft.targets.map((t) => ({ kind: t.kind, refId: t.refId })),
          defaultTarget: def ? { kind: def.kind, refId: def.refId } : null,
        }),
      {
        refresh,
        onSuccess: (data) => {
          onSaved(data.view);
          setDraft(configDraftOf(data.view));
          toast.success(data.view.enabled ? "已保存，主动推送已开启" : "已保存，主动推送未开启");
          if (data.joinedGroups.length) toast.success(`已把助手加入：${data.joinedGroups.join("、")}`);
          for (const w of data.warnings) toast.warning(w);
        },
      },
    );
  };

  const self = view.userOptions.find((u) => u.isSelf) ?? null;
  const otherUsers = view.userOptions.filter((u) => !u.isSelf && !keys.has(`dm:${u.id}`));

  return (
    <div className="min-w-0 space-y-4" data-proactive-settings>
      <div className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2.5">
        <div className="min-w-0">
          <div className="text-sm font-medium text-ink">开启主动推送</div>
          <div className="text-xs text-ink-3">默认关闭。开启后助手可免确认发到下面的白名单目标；不在白名单的目标只会生成待确认卡片。</div>
        </div>
        <Switch checked={draft.enabled} onChange={(v) => set({ enabled: v })} label="开启主动推送" />
      </div>

      <div className="min-w-0">
        <div className="mb-1 text-xs font-medium text-ink-2">
          白名单目标（{draft.targets.length}/{PROACTIVE_MAX_TARGETS}）
        </div>
        {draft.targets.length ? (
          <ul className="space-y-1.5" data-proactive-targets>
            {draft.targets.map((t) => (
              <TargetRow key={keyOf(t)} t={t} isDefault={draft.defaultKey === keyOf(t)} onDefault={() => set({ defaultKey: keyOf(t) })} onRemove={() => removeTarget(keyOf(t))} />
            ))}
          </ul>
        ) : (
          <div className="rounded-md border border-dashed border-line px-3 py-3 text-center text-xs text-ink-3">还没有目标。至少添加一个；未指定目标时发到「默认目标」。</div>
        )}
        <div className="mt-2 space-y-2">
          {self && (
            <Button disabled={keys.has(`dm:${self.id}`) || full} onClick={() => addTarget({ kind: "dm", refId: self.id, name: self.name, isSelf: true })} data-proactive-add-self>
              <Plus className="size-3.5" />
              {keys.has(`dm:${self.id}`) ? "已添加「与我的私聊」" : "添加「与我的私聊」"}
            </Button>
          )}
          {!view.selfOnlyDm && (
            <div className="flex min-w-0 gap-2">
              <Select className="min-w-0 flex-1" value={pickUser} onChange={(e) => setPickUser(e.target.value)} aria-label="选择同事" data-proactive-pick-user>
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
                  const u = view.userOptions.find((x) => x.id === pickUser);
                  if (u) addTarget({ kind: "dm", refId: u.id, name: u.name, isSelf: false });
                  setPickUser("");
                }}
              >
                <Plus className="size-3.5" />
                添加
              </Button>
            </div>
          )}
          {view.selfOnlyDm && <p className="text-xs text-ink-3">私有助手只能发给你本人，或你所在的群聊。</p>}
          <div className="min-w-0">
            <div className="mb-1 text-xs text-ink-3">勾选你所在的群聊（保存时自动把助手拉进群）：</div>
            {view.groupOptions.length ? (
              <div className="max-h-44 overflow-y-auto rounded-md border border-line" data-proactive-groups>
                {view.groupOptions.map((g) => {
                  const k = `group:${g.id}`;
                  const on = keys.has(k);
                  return (
                    <label key={g.id} className={cn("flex min-w-0 cursor-pointer items-center gap-2 border-b border-line px-2.5 py-1.5 text-sm last:border-b-0 hover:bg-hover", on && "bg-hover")}>
                      <input
                        type="checkbox"
                        className="size-3.5 shrink-0 accent-accent"
                        checked={on}
                        disabled={!on && full}
                        onChange={() => (on ? removeTarget(k) : addTarget({ kind: "group", refId: g.id, name: g.name, isSelf: false }))}
                        data-proactive-group={g.name}
                      />
                      <span className="min-w-0 flex-1 truncate text-ink">{g.name}</span>
                      <span className="shrink-0 text-xs text-ink-3">{g.memberCount} 人</span>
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

      {view.visibility !== "PRIVATE" && (
        <div className="flex items-center justify-between gap-3 rounded-md border border-line px-3 py-2.5">
          <div className="min-w-0">
            <div className="text-sm font-medium text-ink">允许成员设置个人提醒</div>
            <div className="text-xs text-ink-3">能使用该助手的成员可以让它定时发到「与自己的私聊」（每人最多 {view.personalTaskLimit} 个启用中的提醒，仅本人可见）。</div>
          </div>
          <Switch checked={draft.allowPersonalReminders} onChange={(v) => set({ allowPersonalReminders: v })} label="允许成员设置个人提醒" />
        </div>
      )}

      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="每分钟最多" hint={`1~${PROACTIVE_MAX_RATE_PER_MINUTE} 条，默认 20`}>
          <Input
            type="number"
            min={1}
            max={PROACTIVE_MAX_RATE_PER_MINUTE}
            value={draft.ratePerMinute}
            onChange={(e) => set({ ratePerMinute: Math.max(1, Math.min(PROACTIVE_MAX_RATE_PER_MINUTE, Number(e.target.value) || 1)) })}
            data-proactive-rate-minute
          />
        </Field>
        <Field label="每小时最多" hint={`1~${PROACTIVE_MAX_RATE_PER_HOUR} 条，默认 120`}>
          <Input
            type="number"
            min={1}
            max={PROACTIVE_MAX_RATE_PER_HOUR}
            value={draft.ratePerHour}
            onChange={(e) => set({ ratePerHour: Math.max(1, Math.min(PROACTIVE_MAX_RATE_PER_HOUR, Number(e.target.value) || 1)) })}
            data-proactive-rate-hour
          />
        </Field>
      </div>
      <p className="-mt-1 text-xs leading-relaxed text-ink-3">
        按助手统计（个人提醒按各自私聊单独统计），超出上限直接拒绝；同一目标的同一 dedupKey 24 小时内只发送一次。主动消息不会触发 AI 自动回复或 Webhook。
      </p>
      <div className="flex justify-end">
        <Button variant="primary" loading={saving} onClick={save} data-proactive-save>
          保存推送设置
        </Button>
      </div>

      <SendPanel view={view} />
    </div>
  );
}

function SendPanel({ view }: { view: ProactiveConfigView }) {
  const { run, pending } = useAction();
  const def = view.targets.find((t) => t.isDefault) ?? view.targets[0] ?? null;
  const [targetId, setTargetId] = useState(def?.targetId ?? "");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const usable = view.enabled && view.targets.length > 0;
  return (
    <div className="space-y-2 rounded-md border border-line bg-sidebar/60 p-3" data-proactive-send>
      <div className="text-sm font-medium text-ink">发送测试 / 自定义消息</div>
      {!usable ? (
        <p className="text-xs text-ink-3">开启主动推送并保存白名单后，可以在这里以助手身份直接发一条消息。</p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Select value={targetId} onChange={(e) => setTargetId(e.target.value)} aria-label="发送目标" data-proactive-send-target>
              {view.targets.map((t) => (
                <option key={t.targetId} value={t.targetId}>
                  {proactiveTargetDisplay(t)}
                  {t.isDefault ? "（默认）" : ""}
                </option>
              ))}
            </Select>
            <Input value={title} maxLength={PROACTIVE_TITLE_MAX} onChange={(e) => setTitle(e.target.value)} placeholder="标题（可选）" aria-label="标题" />
          </div>
          <Textarea
            rows={3}
            value={content}
            maxLength={PROACTIVE_CONTENT_MAX}
            onChange={(e) => setContent(e.target.value)}
            placeholder="消息内容，支持 Markdown"
            aria-label="消息内容"
            data-proactive-send-content
          />
          <div className="flex justify-end">
            <Button
              loading={pending}
              disabled={!content.trim()}
              onClick={() =>
                void run(() => sendProactiveMessageAction(view.agentId, { targetId: targetId || null, title: title.trim() || null, content }), {
                  refresh: false,
                  onSuccess: (r) => {
                    toast.success(r.deduplicated ? "相同内容已发送过" : `已发送到${r.targetLabel.replace(/^(私聊|群聊)：/, "「")}」`);
                    setContent("");
                  },
                })
              }
              data-proactive-send-submit
            >
              <Send className="size-3.5" />
              发送
            </Button>
          </div>
        </>
      )}
    </div>
  );
}

// ── 任务 ──

type TaskDraft = {
  name: string;
  enabled: boolean;
  scheduleKind: ProactiveScheduleKind;
  runAt: string;
  timeOfDay: string;
  weekdays: number[];
  intervalMinutes: string;
  target: string;
  mode: ProactiveTaskMode;
  prompt: string;
  title: string;
  skipIfEmpty: boolean;
};

function newTaskDraft(): TaskDraft {
  const inHour = new Date(Math.ceil((Date.now() + 3_600_000) / 300_000) * 300_000);
  return {
    name: "",
    enabled: true,
    scheduleKind: "DAILY",
    runAt: toZonedInputValue(inHour),
    timeOfDay: "09:00",
    weekdays: [1, 2, 3, 4, 5],
    intervalMinutes: "60",
    target: "SELF",
    mode: "PROMPT",
    prompt: "",
    title: "",
    skipIfEmpty: false,
  };
}

function taskDraftOf(t: ProactiveTaskView): TaskDraft {
  return {
    name: t.name,
    enabled: t.enabled,
    scheduleKind: t.scheduleKind,
    runAt: toZonedInputValue(t.runAt, t.timezone),
    timeOfDay: t.timeOfDay ?? "09:00",
    weekdays: t.weekdays.length ? t.weekdays : [1, 2, 3, 4, 5],
    intervalMinutes: String(t.intervalMinutes ?? 60),
    target: t.targetKind === "SELF" ? "SELF" : `${t.targetKind}:${t.targetRefId ?? ""}`,
    mode: t.mode,
    prompt: t.prompt,
    title: t.title ?? "",
    skipIfEmpty: t.skipIfEmpty,
  };
}

function TaskForm({ view, task, onDone, onCancel, refresh }: { view: ProactiveConfigView; task: ProactiveTaskView | null; onDone: () => void; onCancel: () => void; refresh: boolean }) {
  const { run, pending } = useAction();
  const [d, setD] = useState<TaskDraft>(() => (task ? taskDraftOf(task) : newTaskDraft()));
  const set = (patch: Partial<TaskDraft>) => setD((x) => ({ ...x, ...patch }));
  const targetOptions = [
    { value: "SELF", label: "与我的私聊（个人提醒）" },
    ...(view.manageable ? view.targets.map((t) => ({ value: `${t.kind === "dm" ? "DM" : "GROUP"}:${t.refId}`, label: `${proactiveTargetDisplay(t)}（白名单）` })) : []),
  ];
  if (!targetOptions.some((o) => o.value === d.target) && task) {
    targetOptions.push({ value: d.target, label: `${task.targetLabel}（${task.ownerConfirmed ? "经确认授权" : "已不在白名单"}）` });
  }

  const submit = () => {
    const [kind, refId] = d.target === "SELF" ? ["SELF", null] : d.target.split(":");
    const input = {
      name: d.name,
      enabled: d.enabled,
      scheduleKind: d.scheduleKind,
      runAt: d.scheduleKind === "ONCE" ? d.runAt.replace("T", " ") : null,
      timeOfDay: d.scheduleKind === "DAILY" || d.scheduleKind === "WEEKLY" ? d.timeOfDay : null,
      weekdays: d.scheduleKind === "WEEKLY" ? d.weekdays : [],
      intervalMinutes: d.scheduleKind === "INTERVAL" ? Number(d.intervalMinutes) || null : null,
      targetKind: kind as "SELF" | "DM" | "GROUP",
      targetRefId: refId ?? null,
      mode: d.mode,
      prompt: d.prompt,
      title: d.title.trim() || null,
      skipIfEmpty: d.mode === "PROMPT" && d.skipIfEmpty,
    };
    void run(() => (task ? updateProactiveTaskAction(task.id, input) : createProactiveTaskAction(view.agentId, input)), {
      refresh,
      success: task ? "已保存任务" : "已创建任务",
      onSuccess: onDone,
    });
  };

  return (
    <div className="min-w-0 space-y-3" data-proactive-task-form>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="任务名称" required>
          <Input value={d.name} maxLength={PROACTIVE_NAME_MAX} onChange={(e) => set({ name: e.target.value })} placeholder="如：每日待办提醒" data-proactive-task-name />
        </Field>
        <Field label="发送到" hint={view.manageable ? "发到群聊或他人需先加入白名单" : "普通成员只能提醒自己"}>
          <Select value={d.target} onChange={(e) => set({ target: e.target.value })} data-proactive-task-target>
            {targetOptions.map((o) => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="min-w-0">
        <div className="mb-1 text-xs font-medium text-ink-2">频率（北京时间）</div>
        <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="频率">
          {PROACTIVE_SCHEDULE_KINDS.map((k) => (
            <button
              key={k}
              type="button"
              role="radio"
              aria-checked={d.scheduleKind === k}
              onClick={() => set({ scheduleKind: k })}
              className={cn(
                "h-7 rounded-md border px-3 text-[13px]",
                d.scheduleKind === k ? "border-accent bg-accent/10 text-accent" : "border-line-strong text-ink-2 hover:bg-hover",
              )}
              data-proactive-kind={k}
            >
              {PROACTIVE_SCHEDULE_LABELS[k]}
            </button>
          ))}
        </div>
        <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
          {d.scheduleKind === "ONCE" && (
            <Input type="datetime-local" className="w-56 max-w-full" value={d.runAt} onChange={(e) => set({ runAt: e.target.value })} aria-label="触发时间" data-proactive-run-at />
          )}
          {(d.scheduleKind === "DAILY" || d.scheduleKind === "WEEKLY") && (
            <Input type="time" className="w-32" value={d.timeOfDay} onChange={(e) => set({ timeOfDay: e.target.value })} aria-label="发送时间" data-proactive-time />
          )}
          {d.scheduleKind === "WEEKLY" && (
            <div className="flex flex-wrap gap-1" aria-label="星期">
              {WEEKDAY_LABELS.map((w, i) => {
                const day = i + 1;
                const on = d.weekdays.includes(day);
                return (
                  <button
                    key={w}
                    type="button"
                    aria-pressed={on}
                    onClick={() => set({ weekdays: on ? d.weekdays.filter((x) => x !== day) : [...d.weekdays, day].sort((a, b) => a - b) })}
                    className={cn("size-7 rounded-md border text-xs", on ? "border-accent bg-accent text-white" : "border-line-strong text-ink-2 hover:bg-hover")}
                  >
                    {w}
                  </button>
                );
              })}
            </div>
          )}
          {d.scheduleKind === "INTERVAL" && (
            <label className="flex items-center gap-2 text-sm text-ink-2">
              每
              <Input
                type="number"
                className="w-24"
                min={PROACTIVE_MIN_INTERVAL_MINUTES}
                value={d.intervalMinutes}
                onChange={(e) => set({ intervalMinutes: e.target.value })}
                aria-label="间隔分钟"
                data-proactive-interval
              />
              分钟（至少 {PROACTIVE_MIN_INTERVAL_MINUTES}）
            </label>
          )}
        </div>
      </div>

      <Field label="内容">
        <div className="mb-1.5 flex flex-wrap gap-1">
          {(["PROMPT", "TEXT"] as const).map((m) => (
            <button
              key={m}
              type="button"
              aria-pressed={d.mode === m}
              onClick={() => set({ mode: m })}
              className={cn("h-7 rounded-md border px-3 text-[13px]", d.mode === m ? "border-accent bg-accent/10 text-accent" : "border-line-strong text-ink-2 hover:bg-hover")}
              data-proactive-mode={m}
            >
              {PROACTIVE_MODE_LABELS[m]}
            </button>
          ))}
        </div>
        <Textarea
          rows={4}
          value={d.prompt}
          maxLength={PROACTIVE_PROMPT_MAX}
          onChange={(e) => set({ prompt: e.target.value })}
          placeholder={d.mode === "PROMPT" ? "到点时让助手做什么，如：汇总我今天到期的任务和日程，列成清单" : "到点直接发送的消息，支持 Markdown"}
          data-proactive-task-prompt
        />
      </Field>
      {d.mode === "PROMPT" && (
        <p className="-mt-1 text-xs leading-relaxed text-ink-3">
          以你的权限运行助手：可调用只读查询工具；助手启用的写动作只生成待拍板卡片（发到与你的私聊并汇聚到「AI 协作中心」），确认后才执行；确有需要时最多创建 1 条一次性跟进提醒，最长 60 秒。
        </p>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="消息标题" hint="可选，以三级标题显示在正文前">
          <Input value={d.title} maxLength={PROACTIVE_TITLE_MAX} onChange={(e) => set({ title: e.target.value })} data-proactive-task-title />
        </Field>
        <div className="flex flex-col justify-center gap-1.5 pt-1 sm:pt-5">
          {d.mode === "PROMPT" && (
            <Checkbox checked={d.skipIfEmpty} onChange={() => set({ skipIfEmpty: !d.skipIfEmpty })} label={`没有内容时跳过（助手回复 ${PROACTIVE_NO_PUSH}）`} />
          )}
          <Checkbox checked={d.enabled} onChange={() => set({ enabled: !d.enabled })} label="启用" />
        </div>
      </div>
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>取消</Button>
        <Button variant="primary" loading={pending} onClick={submit} data-proactive-task-save>
          {task ? "保存任务" : "创建任务"}
        </Button>
      </div>
    </div>
  );
}

function TaskRow({
  task,
  canDelete,
  onChanged,
  onEdit,
  refresh,
}: {
  task: ProactiveTaskView;
  canDelete: boolean;
  onChanged: () => void;
  onEdit: () => void;
  refresh: boolean;
}) {
  const { run, pending } = useAction();
  const { run: runToggle } = useAction();
  const status = task.lastStatus ? PROACTIVE_STATUS_META[task.lastStatus] : null;
  return (
    <li className="min-w-0 rounded-md border border-line px-3 py-2.5" data-proactive-task={task.name}>
      <div className="flex min-w-0 items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="min-w-0 break-words text-sm font-medium text-ink">{task.name}</span>
            <Badge color={task.personal ? "blue" : task.ownerConfirmed ? "green" : "purple"}>
              {task.personal ? "个人提醒" : task.ownerConfirmed ? "确认授权" : "共享任务"}
            </Badge>
            {task.followUp && <Badge color="orange">跟进提醒</Badge>}
            {!task.enabled && <Badge color="gray">已停用</Badge>}
          </div>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-2">
            <span className="inline-flex items-center gap-1">
              <CalendarClock className="size-3.5 shrink-0 text-ink-3" />
              {task.scheduleText}
            </span>
            <span className="min-w-0 break-words">→ {task.targetLabel}</span>
            <span className="text-ink-3">{PROACTIVE_MODE_LABELS[task.mode]}</span>
            {!task.mine && <span className="text-ink-3">执行人：{task.ownerName}</span>}
          </div>
          <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink-3">
            <span data-proactive-next>下次：{task.nextRunAt ? formatZoned(task.nextRunAt, task.timezone) : "—"}</span>
            <span className="inline-flex items-center gap-1" data-proactive-last>
              上次：
              {status ? (
                <>
                  <Badge color={status.color}>{status.label}</Badge>
                  {formatZoned(task.lastRunAt, task.timezone)}
                </>
              ) : (
                "尚未执行"
              )}
            </span>
            {task.lastConversationId && (
              <Link href={`/messages/${task.lastConversationId}`} className="text-accent hover:underline">
                查看会话
              </Link>
            )}
          </div>
          {task.lastError && task.lastStatus !== "SENT" && <div className="mt-0.5 break-words text-xs text-danger" data-proactive-error>{task.lastError}</div>}
        </div>
        {task.editable && (
          <Switch
            checked={task.enabled}
            onChange={(v) => void runToggle(() => setProactiveTaskEnabledAction(task.id, v), { refresh, success: v ? "已启用" : "已停用", onSuccess: onChanged })}
            label={task.enabled ? "停用任务" : "启用任务"}
          />
        )}
      </div>
      {(task.editable || canDelete) && (
        <div className="mt-2 flex flex-wrap items-center gap-1 border-t border-line pt-2">
          {task.editable && (
            <>
              <Button
                variant="ghost"
                size="xs"
                loading={pending}
                onClick={() =>
                  void run(() => runProactiveTaskNowAction(task.id), {
                    refresh,
                    onSuccess: (r) => {
                      if (r.status === "SENT") toast.success(r.deduplicated ? "相同内容已发送过" : "已执行并发送");
                      else if (r.status === "SKIPPED") toast.info(`助手回复 ${PROACTIVE_NO_PUSH}，本次未发送`);
                      else toast.error(r.error ?? "执行失败");
                      onChanged();
                    },
                  })
                }
                data-proactive-run-now
              >
                <Play className="size-3" />
                立即执行一次
              </Button>
              <Button variant="ghost" size="xs" onClick={onEdit} data-proactive-edit>
                <Pencil className="size-3" />
                编辑
              </Button>
            </>
          )}
          {canDelete && (
            <ConfirmButton
              variant="ghost"
              size="xs"
              danger
              title={`删除任务「${task.name}」`}
              description="删除后不再发送，此操作不可撤销。"
              confirmText="删除"
              onConfirm={() => run(() => deleteProactiveTaskAction(task.id), { refresh, success: "已删除", onSuccess: onChanged })}
            >
              <Trash2 className="size-3" />
              删除
            </ConfirmButton>
          )}
        </div>
      )}
    </li>
  );
}

function TasksPanel({ view, reload, refresh }: { view: ProactiveConfigView; reload: () => void; refresh: boolean }) {
  const [editing, setEditing] = useState<ProactiveTaskView | "new" | null>(null);
  if (editing) {
    return (
      <TaskForm
        view={view}
        task={editing === "new" ? null : editing}
        refresh={refresh}
        onCancel={() => setEditing(null)}
        onDone={() => {
          setEditing(null);
          reload();
        }}
      />
    );
  }
  const canCreate = view.manageable || view.canUseReminders;
  return (
    <div className="min-w-0 space-y-2" data-proactive-tasks>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0 text-xs text-ink-3">
          {view.manageable ? "个人提醒仅本人可见；共享任务对该助手的所有管理员可见。" : "提醒只发到你与助手的私聊，仅你本人可见。"}
          个人提醒已启用 {view.myActivePersonalTasks}/{view.personalTaskLimit}。
        </div>
        {canCreate && (
          <Button variant="primary" disabled={!view.agentEnabled} onClick={() => setEditing("new")} data-proactive-task-new>
            <Plus className="size-3.5" />
            新建任务
          </Button>
        )}
      </div>
      {!canCreate && <div className="rounded-md border border-line px-3 py-2 text-xs text-ink-3">该助手未开放个人提醒。</div>}
      {view.tasks.length ? (
        <ul className="space-y-2">
          {view.tasks.map((t) => (
            <TaskRow
              key={t.id}
              task={t}
              canDelete={t.editable || (view.manageable && !t.personal)}
              refresh={refresh}
              onChanged={reload}
              onEdit={() => setEditing(t)}
            />
          ))}
        </ul>
      ) : (
        <div className="rounded-md border border-dashed border-line px-3 py-6 text-center text-xs text-ink-3">
          还没有定时任务。也可以直接在聊天里对助手说「每天 9 点提醒我看日报」或「每周五 17 点帮我汇总进展发到群里」。
        </div>
      )}
    </div>
  );
}

// ── 对话框 ──

type Tab = "settings" | "tasks";

export function ProactiveDialog({
  agentId,
  agentName,
  open,
  onOpenChange,
  initialTab,
  refresh = true,
}: {
  agentId: string;
  agentName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialTab?: Tab;
  /** 操作成功后 router.refresh()（设置页需要刷新卡片徽标，聊天页不需要） */
  refresh?: boolean;
}) {
  const [view, setView] = useState<ProactiveConfigView | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab | null>(initialTab ?? null);

  const load = useCallback(() => {
    getProactiveViewAction(agentId)
      .then((r) => {
        if (!r.ok) return setLoadError(r.error);
        setLoadError(null);
        setView(r.data);
      })
      .catch(() => setLoadError("读取失败，请刷新页面后重试"));
  }, [agentId]);

  useEffect(() => {
    if (open) load();
  }, [open, load]);

  const active: Tab = view && !view.manageable ? "tasks" : (tab ?? "settings");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        size="lg"
        title={`主动推送 · ${agentName}`}
        description="让助手按白名单主动发消息，或按计划定时提醒。消息以助手身份发送，不会触发 AI 自动回复。"
        footer={<Button onClick={() => onOpenChange(false)}>关闭</Button>}
      >
        {loadError ? (
          <div className="py-6 text-center text-sm text-danger">{loadError}</div>
        ) : !view ? (
          <div className="py-6 text-center text-sm text-ink-3">加载中…</div>
        ) : (
          <div className="min-w-0 space-y-3 pb-2" data-proactive-dialog={agentName}>
            {!view.agentEnabled && (
              <div className="rounded-md border border-tag-orange bg-tag-orange/40 px-3 py-2 text-xs leading-relaxed text-ink-2">
                该助手或其模型服务已停用：启用前所有主动发送与定时任务都会被拒绝。
              </div>
            )}
            {view.manageable && (
              <div className="flex gap-1 border-b border-line" role="tablist">
                {(
                  [
                    ["settings", "推送设置"],
                    ["tasks", `定时任务（${view.tasks.length}）`],
                  ] as const
                ).map(([k, label]) => (
                  <button
                    key={k}
                    type="button"
                    role="tab"
                    aria-selected={active === k}
                    onClick={() => setTab(k)}
                    className={cn("-mb-px border-b-2 px-3 py-1.5 text-[13px]", active === k ? "border-accent font-medium text-ink" : "border-transparent text-ink-2 hover:text-ink")}
                    data-proactive-tab={k}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}
            {active === "settings" ? (
              <SettingsPanel key={view.updatedAt ?? "new"} view={view} refresh={refresh} onSaved={setView} />
            ) : (
              <TasksPanel view={view} refresh={refresh} reload={load} />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

/** Agent 卡片上的「主动推送」入口（仅 OpenAI 兼容 / Anthropic / Gemini 助手） */
export function AgentProactiveButton({ agentId, agentName }: { agentId: string; agentName: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="ghost" onClick={() => setOpen(true)} data-proactive-open={agentName}>
        <BellRing className="size-3.5" />
        主动推送
      </Button>
      {open && <ProactiveDialog agentId={agentId} agentName={agentName} open onOpenChange={setOpen} />}
    </>
  );
}
