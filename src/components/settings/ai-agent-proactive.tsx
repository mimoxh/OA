"use client";

import { useState } from "react";
import Link from "next/link";
import { toast } from "sonner";
import { CalendarClock, Pencil, Play, Plus, Send, Trash2 } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/input";
import { Switch } from "@/components/oa/switch";
import { useAction } from "@/components/ui/use-action";
import { cn } from "@/lib/utils";
import {
  formatZoned,
  PROACTIVE_MIN_INTERVAL_MINUTES,
  PROACTIVE_MODE_LABELS,
  PROACTIVE_NAME_MAX,
  PROACTIVE_NO_PUSH,
  PROACTIVE_PROMPT_MAX,
  PROACTIVE_SCHEDULE_KINDS,
  PROACTIVE_SCHEDULE_LABELS,
  PROACTIVE_STATUS_META,
  toZonedInputValue,
  WEEKDAY_LABELS,
  type ProactiveConfigView,
  type ProactiveScheduleKind,
  type ProactiveSummary,
  type ProactiveTaskMode,
  type ProactiveTaskView,
} from "@/lib/ai/agent-proactive-shared";
import { INSPECTION_TEMPLATES, type InspectionTemplate } from "@/lib/ai/studio/center-shared";
import { aiActionMeta } from "@/lib/ai/actions/catalog";
import { WORKFLOW_TODO_HREF } from "@/lib/inbox/shared";
import { PUSH_CONTENT_MAX, PUSH_TITLE_MAX, pushTargetDisplay } from "@/lib/bots/push-shared";
import {
  applyInspectionTemplateAction,
  createProactiveTaskAction,
  deleteProactiveTaskAction,
  runProactiveTaskNowAction,
  sendProactiveMessageAction,
  setProactiveTaskEnabledAction,
  updateProactiveTaskAction,
} from "@/app/(app)/settings/ai/proactive-actions";

// ── 状态徽标 ──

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

// ── 立即发送 ──

export function SendPanel({ view }: { view: ProactiveConfigView }) {
  const { run, pending } = useAction();
  const def = view.targets.find((t) => t.isDefault) ?? view.targets[0] ?? null;
  const [targetId, setTargetId] = useState(def?.targetId ?? "");
  const [title, setTitle] = useState("");
  const [content, setContent] = useState("");
  const usable = view.enabled && view.targets.length > 0;
  return (
    <div className="space-y-2 rounded-md border border-line bg-sidebar/60 p-3" data-proactive-send data-form-ignore>
      <div className="text-sm font-medium text-ink">发送测试 / 自定义消息</div>
      {!usable ? (
        <p className="text-xs text-ink-3">开启主动推送并保存白名单后，可以在这里以助手身份直接发一条消息。</p>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <Select value={targetId} onChange={(e) => setTargetId(e.target.value)} aria-label="发送目标" data-proactive-send-target>
              {view.targets.map((t) => (
                <option key={t.targetId} value={t.targetId}>
                  {pushTargetDisplay(t)}
                  {t.isDefault ? "（默认）" : ""}
                </option>
              ))}
            </Select>
            <Input value={title} maxLength={PUSH_TITLE_MAX} onChange={(e) => setTitle(e.target.value)} placeholder="标题（可选）" aria-label="标题" />
          </div>
          <Textarea
            rows={3}
            value={content}
            maxLength={PUSH_CONTENT_MAX}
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
    ...(view.manageable ? view.targets.map((t) => ({ value: `${t.kind === "dm" ? "DM" : "GROUP"}:${t.refId}`, label: `${pushTargetDisplay(t)}（白名单）` })) : []),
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
          以你的权限运行助手：可调用只读查询工具；助手启用的写动作只生成待拍板卡片（发到与你的私聊并列在收件箱「待我处理」），确认后才执行；确有需要时最多创建 1 条一次性跟进提醒，最长 60 秒。
        </p>
      )}
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="消息标题" hint="可选，以三级标题显示在正文前">
          <Input value={d.title} maxLength={PUSH_TITLE_MAX} onChange={(e) => set({ title: e.target.value })} data-proactive-task-title />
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
  pendingCards,
  canDelete,
  onChanged,
  onEdit,
  refresh,
}: {
  task: ProactiveTaskView;
  pendingCards: number;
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
            {pendingCards > 0 && (
              <Link href={`${WORKFLOW_TODO_HREF}&source=schedule`} className="text-ink underline decoration-line-strong underline-offset-2" data-proactive-pending>
                <span className="font-mono">{pendingCards}</span> 张卡片待你处理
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
                      if (r.produced) toast.success(`已执行，生成 ${r.produced} 张卡片待你处理`);
                      else if (r.status === "SENT") toast.success(r.deduplicated ? "相同内容已发送过" : "已执行并发送");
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

/** 巡检模板：一键建好每日 / 每周的定时任务，之后可以编辑 */
function Templates({ view, reload, refresh }: { view: ProactiveConfigView; reload: () => void; refresh: boolean }) {
  const { run, pending } = useAction();
  const missing = (t: InspectionTemplate) => t.tools.filter((n) => !view.tools.includes(n)).map((n) => aiActionMeta(n)?.label ?? n);
  const added = new Set(view.tasks.filter((t) => t.mine).map((t) => t.name));
  return (
    <section className="min-w-0 pt-4" data-inspection-templates>
      <h3 className="text-[13px] font-medium text-ink">巡检模板</h3>
      <p className="mt-0.5 text-xs leading-relaxed text-ink-3">按你的权限定时检查并汇报。需要修改数据时只生成卡片，你在收件箱「待我处理」里确认后才执行。</p>
      <ul className="mt-2 border-t border-line">
        {INSPECTION_TEMPLATES.map((t) => {
          const lacks = missing(t);
          return (
            <li key={t.key} className="flex min-w-0 items-start gap-3 border-b border-line py-2.5" data-inspection-template={t.key}>
              <div className="min-w-0 flex-1">
                <div className="text-[13px] font-medium text-ink">{t.name}</div>
                <div className="mt-0.5 text-xs leading-relaxed text-ink-3">{t.description}</div>
                {lacks.length > 0 && <div className="mt-0.5 text-xs text-ink-2">助手没有启用{lacks.join("、")}，只能汇报相关内容</div>}
              </div>
              <Button
                size="sm"
                disabled={pending || !view.agentEnabled || added.has(t.name)}
                onClick={() => void run(() => applyInspectionTemplateAction(view.agentId, t.key), { refresh, success: `已添加「${t.name}」`, onSuccess: reload })}
                data-template-apply
              >
                {added.has(t.name) ? "已添加" : "添加"}
              </Button>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

export function TasksPanel({ view, reload, refresh }: { view: ProactiveConfigView; reload: () => void; refresh: boolean }) {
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
              pendingCards={view.pendingCards[t.id] ?? 0}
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
      {canCreate && <Templates view={view} reload={reload} refresh={refresh} />}
    </div>
  );
}
