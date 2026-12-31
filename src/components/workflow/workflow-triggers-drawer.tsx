"use client";

import { useEffect, useState } from "react";
import { Loader2, Plus } from "lucide-react";
import { deleteWorkflowTriggerAction, listWorkflowTriggersAction, saveWorkflowTriggerAction, setWorkflowTriggerEnabledAction } from "@/app/(app)/studio/workflows/actions";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { DrawerContent } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Label, Select } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import type { ActionResult } from "@/lib/action";
import { PROACTIVE_DEFAULT_TIMEZONE, PROACTIVE_MIN_INTERVAL_MINUTES, PROACTIVE_SCHEDULE_KINDS, PROACTIVE_SCHEDULE_LABELS, WEEKDAY_LABELS, describeSchedule, formatZoned, toZonedInputValue } from "@/lib/ai/agent-proactive-shared";
import { TRIGGER_KIND_LABELS, TRIGGER_STATUS, WORKFLOW_EVENT_LABELS, type WorkflowEventType, type WorkflowSchedule, type WorkflowStatus, type WorkflowTriggerItem } from "@/lib/workflow/definitions-shared";

type Loaded = Awaited<ReturnType<typeof listWorkflowTriggersAction>>;
type Props = { workflowId: string; name: string; status: WorkflowStatus; canPublish: boolean; canToggle: boolean };

/** 触发抽屉：能看流程的人都能看，能发布的人可以增删改。挂载即加载，放在 Dialog 里打开时才挂载 */
export function WorkflowTriggersDrawer(props: Props) {
  return (
    <DrawerContent
      title={`「${props.name}」的触发`}
      description="查看与管理定时和事件触发"
      header={
        <>
          <div className="truncate text-[17px] font-semibold tracking-[-0.015em] text-ink">{props.name}</div>
          <p className="mt-1 text-[13px] text-ink-3">
            {props.status === "enabled" ? "触发时运行当前生效的版本，使用提交发布的人的权限。" : props.status === "draft" ? "流程还没有发布，发布并启用后才会触发。" : "流程已停用，启用后才会触发。"}
          </p>
        </>
      }
    >
      <Triggers {...props} />
    </DrawerContent>
  );
}

function describe(t: WorkflowTriggerItem): string {
  if (!t.config) return "配置无法识别，请重新设置";
  if (t.kind === "EVENT") return WORKFLOW_EVENT_LABELS[t.config.event];
  const { schedule, ...c } = { timeOfDay: null, weekdays: [], intervalMinutes: null, runAt: null, ...t.config };
  return describeSchedule({ ...c, scheduleKind: schedule });
}

function Triggers({ workflowId, canPublish, canToggle }: Props) {
  const { run, pending } = useAction();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [version, setVersion] = useState(0);
  /** 正在编辑的触发器；new 为新建 */
  const [editing, setEditing] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    listWorkflowTriggersAction(workflowId)
      .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
      .then((r) => live && setLoaded(r));
    return () => {
      live = false;
    };
  }, [workflowId, version]);
  const reload = () => setVersion((v) => v + 1);
  const change = async (fn: () => Promise<ActionResult<void>>, success: string) => {
    const r = await run(fn, { success, refresh: false });
    if (r.ok) setEditing(null);
    reload();
  };

  if (!loaded) return <Loader2 className="size-4 animate-spin text-ink-3" aria-label="加载中" />;
  if (!loaded.ok)
    return (
      <div className="flex items-center gap-3 text-[13.5px] text-ink-2" role="alert">
        {loaded.error}
        <Button size="xs" onClick={reload}>
          重试
        </Button>
      </div>
    );
  const form = (trigger: WorkflowTriggerItem | null) => (
    <TriggerForm trigger={trigger} pending={pending} onCancel={() => setEditing(null)} onSubmit={(input) => void change(() => saveWorkflowTriggerAction({ workflowId, triggerId: trigger?.id ?? null, ...input }), trigger ? "触发已更新" : "触发已添加")} />
  );
  return (
    <div data-workflow-triggers={loaded.data.length}>
      {loaded.data.length > 0 ? (
        <ul className="divide-y divide-line">
          {loaded.data.map((t) => (
            <li key={t.id} className="py-3 first:pt-0" data-trigger={t.id}>
              {editing === t.id ? (
                form(t)
              ) : (
                <div className="flex flex-wrap items-start gap-x-3 gap-y-2">
                  <div className="min-w-48 flex-1">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="text-[14px] font-medium text-ink [overflow-wrap:anywhere]">{describe(t)}</span>
                      <Badge color={t.enabled ? "green" : "gray"}>{t.enabled ? "已启用" : "已停用"}</Badge>
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1 text-[12.5px] text-ink-3">
                      <span>{TRIGGER_KIND_LABELS[t.kind]}</span>
                      {t.nextRunAt && (
                        <span>
                          下次 <span className="font-mono">{formatZoned(t.nextRunAt, t.kind === "SCHEDULE" ? t.config?.timezone : undefined)}</span>
                        </span>
                      )}
                      {t.lastStatus && (
                        <span className="inline-flex items-center gap-1.5">
                          上次 <StatusBadge map={TRIGGER_STATUS} value={t.lastStatus} />
                        </span>
                      )}
                    </div>
                    {t.lastError && <p className="mt-1 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">{t.lastError}</p>}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    {canToggle && (
                      <Button size="xs" className="max-md:h-11" disabled={pending} onClick={() => void change(() => setWorkflowTriggerEnabledAction({ workflowId, triggerId: t.id, enabled: !t.enabled }), t.enabled ? "触发已停用" : "触发已启用")}>
                        {t.enabled ? "停用" : "启用"}
                      </Button>
                    )}
                    {canPublish && (
                      <>
                        <Button size="xs" className="max-md:h-11" disabled={pending} onClick={() => setEditing(t.id)}>
                          编辑
                        </Button>
                        <ConfirmButton
                          size="xs"
                          className="max-md:h-11"
                          danger
                          disabled={pending}
                          title="删除这个触发？"
                          description={`「${describe(t)}」不再触发，已经开始的运行不受影响。`}
                          confirmText="删除"
                          onConfirm={() => change(() => deleteWorkflowTriggerAction({ workflowId, triggerId: t.id }), "触发已删除")}
                        >
                          删除
                        </ConfirmButton>
                      </>
                    )}
                  </div>
                </div>
              )}
            </li>
          ))}
        </ul>
      ) : (
        editing !== "new" && <p className="text-[13.5px] text-ink-3">还没有触发。没有触发的流程只能手动运行。</p>
      )}
      {canPublish && (
        <div className="mt-3 border-t border-line pt-4">
          {editing === "new" ? (
            form(null)
          ) : (
            <Button className="max-md:h-11" onClick={() => setEditing("new")}>
              <Plus className="size-3.5" />
              添加触发
            </Button>
          )}
        </div>
      )}
      <p className="mt-4 text-[12.5px] text-ink-3">自动执行因多次撤销或失败被暂停时，停用再启用触发即可恢复。</p>
    </div>
  );
}

const EVENTS = Object.entries(WORKFLOW_EVENT_LABELS) as [WorkflowEventType, string][];
type TriggerFormInput = { kind: "SCHEDULE" | "EVENT"; config: Record<string, unknown> };

function TriggerForm({ trigger, pending, onCancel, onSubmit }: { trigger: WorkflowTriggerItem | null; pending: boolean; onCancel: () => void; onSubmit: (input: TriggerFormInput) => void }) {
  const [d, setD] = useState(() => {
    const saved = trigger?.kind === "SCHEDULE" ? trigger.config : null;
    const timezone = saved?.timezone ?? PROACTIVE_DEFAULT_TIMEZONE;
    return {
      kind: trigger?.kind ?? ("SCHEDULE" as const),
      event: (trigger?.kind === "EVENT" && trigger.config?.event) || EVENTS[0][0],
      schedule: saved?.schedule ?? ("DAILY" as WorkflowSchedule["schedule"]),
      timezone,
      runAt: saved?.schedule === "ONCE" ? toZonedInputValue(saved.runAt, timezone) : "",
      timeOfDay: saved && "timeOfDay" in saved ? saved.timeOfDay : "09:00",
      weekdays: saved?.schedule === "WEEKLY" ? saved.weekdays : [1, 2, 3, 4, 5],
      intervalMinutes: saved?.schedule === "INTERVAL" ? String(saved.intervalMinutes) : "60",
    };
  });
  const set = (patch: Partial<typeof d>) => setD({ ...d, ...patch });
  const scheduleConfig = () => {
    const { schedule, timezone } = d;
    switch (schedule) {
      case "ONCE":
        return { schedule, timezone, runAt: d.runAt.replace("T", " ") };
      case "DAILY":
        return { schedule, timezone, timeOfDay: d.timeOfDay };
      case "WEEKLY":
        return { schedule, timezone, timeOfDay: d.timeOfDay, weekdays: d.weekdays };
      case "INTERVAL":
        return { schedule, timezone, intervalMinutes: Number(d.intervalMinutes) || 0 };
    }
  };
  const zone = d.timezone === PROACTIVE_DEFAULT_TIMEZONE ? "北京时间" : d.timezone;
  return (
    <form
      className="space-y-3"
      data-trigger-form={trigger?.id ?? "new"}
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit(d.kind === "EVENT" ? { kind: "EVENT", config: { event: d.event } } : { kind: "SCHEDULE", config: scheduleConfig() });
      }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="触发方式">
          <Select name="kind" value={d.kind} onChange={(e) => set({ kind: e.target.value as typeof d.kind })}>
            {Object.entries(TRIGGER_KIND_LABELS).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </Select>
        </Field>
        {d.kind === "EVENT" ? (
          <Field label="事件" hint="只在提交发布的人能看到这个任务时触发">
            <Select name="event" value={d.event} onChange={(e) => set({ event: e.target.value as WorkflowEventType })}>
              {EVENTS.map(([value, label]) => (
                <option key={value} value={value}>
                  {label}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <Field label="频率" hint={zone}>
            <Select name="schedule" value={d.schedule} onChange={(e) => set({ schedule: e.target.value as typeof d.schedule })}>
              {PROACTIVE_SCHEDULE_KINDS.map((k) => (
                <option key={k} value={k}>
                  {PROACTIVE_SCHEDULE_LABELS[k]}
                </option>
              ))}
            </Select>
          </Field>
        )}
        {d.kind === "SCHEDULE" && d.schedule === "ONCE" && (
          <Field label="执行时间" required>
            <Input name="runAt" type="datetime-local" required className="font-mono" value={d.runAt} onChange={(e) => set({ runAt: e.target.value })} />
          </Field>
        )}
        {d.kind === "SCHEDULE" && (d.schedule === "DAILY" || d.schedule === "WEEKLY") && (
          <Field label="时间" required>
            <Input name="timeOfDay" type="time" required className="font-mono" value={d.timeOfDay} onChange={(e) => set({ timeOfDay: e.target.value })} />
          </Field>
        )}
        {d.kind === "SCHEDULE" && d.schedule === "INTERVAL" && (
          <Field label="间隔（分钟）" required hint={`至少 ${PROACTIVE_MIN_INTERVAL_MINUTES} 分钟`}>
            <Input name="intervalMinutes" type="number" required min={PROACTIVE_MIN_INTERVAL_MINUTES} className="font-mono" value={d.intervalMinutes} onChange={(e) => set({ intervalMinutes: e.target.value })} />
          </Field>
        )}
      </div>
      {d.kind === "SCHEDULE" && d.schedule === "WEEKLY" && (
        <div role="group" aria-label="星期">
          <Label>星期</Label>
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {WEEKDAY_LABELS.map((w, i) => (
              <Checkbox key={w} label={`周${w}`} checked={d.weekdays.includes(i + 1)} onChange={(e) => set({ weekdays: e.target.checked ? [...d.weekdays, i + 1].sort() : d.weekdays.filter((x) => x !== i + 1) })} />
            ))}
          </div>
        </div>
      )}
      <p className="text-[12.5px] text-ink-3">
        触发时传入 <span className="font-mono">{d.kind === "SCHEDULE" ? "scheduledAt" : d.event === "task.created" ? "event、taskId" : "event、taskId、from、to"}</span>。开始节点另有必填输入时，运行会失败。
      </p>
      <div className="flex gap-2">
        <Button className="max-md:h-11" onClick={onCancel}>
          取消
        </Button>
        <Button className="max-md:h-11" type="submit" variant="primary" loading={pending}>
          保存
        </Button>
      </div>
    </form>
  );
}
