"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { Loader2, Plus, X } from "lucide-react";
import {
  deleteWorkflowTriggerAction,
  listTriggerHistoryAction,
  listWorkflowTriggersAction,
  previewTriggerScheduleAction,
  saveWorkflowTriggerAction,
  setWorkflowTriggerEnabledAction,
  triggerFormOptionsAction,
} from "@/app/(app)/workflows/actions";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { DrawerContent } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Label, Select, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { WorkflowWebhooksSection } from "@/components/workflow/workflow-webhooks-section";
import type { ActionResult } from "@/lib/action";
import { PROACTIVE_DEFAULT_TIMEZONE, PROACTIVE_MIN_INTERVAL_MINUTES, WEEKDAY_LABELS, formatZoned, toZonedInputValue } from "@/lib/ai/agent-proactive-shared";
import {
  CONDITION_ENUMS,
  CONDITION_OPS,
  CONDITION_VALUE_MAX,
  MAX_CONDITIONS,
  OPS_OF_KIND,
  SCHEDULE_LABELS,
  TRIGGER_FORM_KINDS,
  TRIGGER_KIND_LABELS,
  TRIGGER_STATUS,
  WORKFLOW_EVENT_LABELS,
  conditionFields,
  describeTriggerSchedule,
  opNeedsValue,
  systemInputKeys,
  type ConditionField,
  type ConditionOp,
  type TriggerCondition,
  type TriggerFormOptions,
  type TriggerHistoryItem,
  type WorkflowEventType,
  type WorkflowSchedule,
  type WorkflowStatus,
  type WorkflowTriggerItem,
} from "@/lib/workflow/definitions-shared";
import { workflowHref } from "@/lib/workflow/href";

type Loaded = Awaited<ReturnType<typeof listWorkflowTriggersAction>>;
type Props = { workflowId: string; name: string; status: WorkflowStatus; canPublish: boolean; canToggle: boolean };

/** 触发抽屉：能看流程的人都能看，能发布的人可以增删改。挂载即加载，放在 Dialog 里打开时才挂载 */
export function WorkflowTriggersDrawer(props: Props) {
  return (
    <DrawerContent
      title={`「${props.name}」的触发`}
      description="查看与管理定时、事件和 Webhook 触发"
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
  return t.kind === "EVENT" ? WORKFLOW_EVENT_LABELS[t.config.event] : describeTriggerSchedule(t.config);
}

/** 条件的一个可选值；取值固定的字段用标签，项目与成员用名称 */
function valueOptions(kind: ReturnType<typeof conditionFields>[number]["kind"], options: TriggerFormOptions | null): { value: string; label: string }[] {
  const fixed = CONDITION_ENUMS[kind];
  if (fixed) return Object.entries(fixed).map(([value, { label }]) => ({ value, label }));
  const rows = kind === "project" ? options?.projects : kind === "member" ? options?.members : undefined;
  return (rows ?? []).map((r) => ({ value: r.id, label: r.name }));
}

function describeCondition(event: WorkflowEventType, c: TriggerCondition, options: TriggerFormOptions | null): string {
  const field = conditionFields(event).find((f) => f.key === c.field);
  if (!field) return "";
  const head = `${field.label}${CONDITION_OPS[c.op]}`;
  if (!opNeedsValue(c.op)) return head;
  const name = field.kind === "text" ? c.value : valueOptions(field.kind, options).find((o) => o.value === c.value)?.label;
  return `${head}「${name ?? (options ? "已停用或无权查看" : "…")}」`;
}

function Triggers({ workflowId, canPublish, canToggle }: Props) {
  const { run, pending } = useAction();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [options, setOptions] = useState<TriggerFormOptions | null>(null);
  const [version, setVersion] = useState(0);
  /** 正在编辑的触发器；new 为新建 */
  const [editing, setEditing] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    listWorkflowTriggersAction(workflowId)
      .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
      .then((r) => live && setLoaded(r));
    triggerFormOptionsAction(workflowId)
      .then((r) => live && r.ok && setOptions(r.data))
      .catch(() => {});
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
    <TriggerForm trigger={trigger} options={options} pending={pending} onCancel={() => setEditing(null)} onSubmit={(input) => void change(() => saveWorkflowTriggerAction({ workflowId, triggerId: trigger?.id ?? null, ...input }), trigger ? "触发已更新" : "触发已添加")} />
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
                    {t.kind === "EVENT" && t.config && t.conditions.length > 0 && (
                      <p className="mt-1 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">条件：{t.conditions.map((c) => describeCondition(t.config!.event, c, options)).join("，且")}</p>
                    )}
                    {t.fixedInput && (
                      <p className="mt-1 text-[12.5px] text-ink-2 [overflow-wrap:anywhere]">
                        固定输入：<span className="font-mono">{Object.keys(t.fixedInput).join("、")}</span>
                      </p>
                    )}
                    {t.inputProblems.length > 0 && (
                      <p className="mt-1 text-[12.5px] text-tag-red-ink [overflow-wrap:anywhere]" role="alert" data-trigger-input-problems>
                        运行输入不满足流程当前的开始节点，触发后运行会失败：{t.inputProblems.join("；")}。请编辑固定输入。
                      </p>
                    )}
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
        editing !== "new" && <p className="text-[13.5px] text-ink-3">还没有定时或事件触发。</p>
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
      <WorkflowWebhooksSection workflowId={workflowId} canPublish={canPublish} canToggle={canToggle} fields={options?.fields ?? []} />
      <TriggerHistory key={version} workflowId={workflowId} />
    </div>
  );
}

/** 触发历史，新的在前 */
function TriggerHistory({ workflowId }: { workflowId: string }) {
  const [items, setItems] = useState<TriggerHistoryItem[] | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const fetchPage = (after: string | null) => listTriggerHistoryAction({ workflowId, cursor: after }).catch(() => ({ ok: false as const, error: "加载失败，请重试" }));

  useEffect(() => {
    let live = true;
    listTriggerHistoryAction({ workflowId, cursor: null })
      .catch(() => ({ ok: false as const, error: "加载失败，请重试" }))
      .then((r) => {
        if (!live) return;
        if (!r.ok) return setError(r.error);
        setItems(r.data.items);
        setCursor(r.data.nextCursor);
      });
    return () => {
      live = false;
    };
  }, [workflowId]);
  const more = async () => {
    setLoading(true);
    const r = await fetchPage(cursor);
    setLoading(false);
    if (!r.ok) return setError(r.error);
    setError(null);
    setItems([...(items ?? []), ...r.data.items]);
    setCursor(r.data.nextCursor);
  };

  return (
    <section className="mt-6 border-t border-line pt-4" aria-label="触发历史" data-trigger-history={items?.length ?? ""}>
      <h3 className="text-[14px] font-medium text-ink">触发历史</h3>
      <p className="mt-1 text-[12.5px] text-ink-3">
        保留 <span className="font-mono">90</span> 天，条件不成立的保留 <span className="font-mono">7</span> 天。
      </p>
      {items === null && !error && <Loader2 className="mt-3 size-4 animate-spin text-ink-3" aria-label="加载中" />}
      {items?.length === 0 && <p className="mt-3 text-[13px] text-ink-3">还没有触发过。</p>}
      {!!items?.length && (
        <ul className="mt-2 divide-y divide-line">
          {items.map((h) => (
            <li key={h.id} className="py-2 text-[12.5px]" data-history-status={h.status}>
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="font-mono text-ink-2">{formatZoned(h.createdAt)}</span>
                <StatusBadge map={TRIGGER_STATUS} value={h.status} />
                <span className="text-ink-3">{h.eventType ? (WORKFLOW_EVENT_LABELS[h.eventType as WorkflowEventType] ?? h.eventType) : TRIGGER_KIND_LABELS[h.kind]}</span>
                {h.runId && (
                  <Link href={workflowHref(workflowId, h.runId)} target="_blank" className="ml-auto inline-flex items-center text-link hover:underline max-md:min-h-11">
                    查看运行
                  </Link>
                )}
              </div>
              {h.detail && <p className="mt-1 text-ink-2 [overflow-wrap:anywhere]">{h.detail}</p>}
            </li>
          ))}
        </ul>
      )}
      {error && (
        <p className="mt-3 text-[12.5px] text-tag-red-ink" role="alert">
          {error}
        </p>
      )}
      {cursor && (
        <Button size="xs" className="mt-2 max-md:h-11" loading={loading} onClick={() => void more()}>
          加载更多
        </Button>
      )}
    </section>
  );
}

const EVENTS = Object.entries(WORKFLOW_EVENT_LABELS) as [WorkflowEventType, string][];
type TriggerFormInput = { kind: "SCHEDULE" | "EVENT"; config: Record<string, unknown>; conditions?: TriggerCondition[]; fixedInput: Record<string, unknown> | null };

/** 固定输入的文本：没填为 null，不是 JSON 对象时返回 undefined */
function parseFixedInput(text: string): Record<string, unknown> | null | undefined {
  if (!text.trim()) return null;
  try {
    const v: unknown = JSON.parse(text);
    return typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** 接下来几次的时间，由服务端按与触发相同的算法计算 */
function SchedulePreview({ config }: { config: Record<string, unknown> }) {
  const key = JSON.stringify(config);
  const [shown, setShown] = useState<{ key: string; times: Date[]; problem: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    // 输入停顿后再算
    const timer = setTimeout(() => {
      previewTriggerScheduleAction(JSON.parse(key))
        .then((r) => live && setShown(r.ok ? { key, ...r.data } : { key, times: [], problem: r.error }))
        .catch(() => live && setShown({ key, times: [], problem: "暂时算不出执行时间" }));
    }, 300);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [key]);
  const tz = String(config.timezone);
  return (
    <div data-schedule-preview={shown?.key === key ? "ready" : "loading"} aria-live="polite">
      <Label>接下来 {shown?.times.length || 5} 次</Label>
      {!shown ? (
        <p className="text-[12.5px] text-ink-3">正在计算…</p>
      ) : shown.problem || !shown.times.length ? (
        <p className="text-[12.5px] text-tag-red-ink">{shown.problem ?? "不会再执行"}</p>
      ) : (
        <ol className="flex flex-wrap gap-x-4 gap-y-1 font-mono text-[12.5px] text-ink-2">
          {shown.times.map((t) => (
            <li key={t.getTime()}>{formatZoned(t, tz)}</li>
          ))}
        </ol>
      )}
    </div>
  );
}

/** 「字段、关系、值」的条件列表，全部成立才触发 */
function Conditions({ event, value, options, onChange }: { event: WorkflowEventType; value: TriggerCondition[]; options: TriggerFormOptions | null; onChange: (v: TriggerCondition[]) => void }) {
  const fields = conditionFields(event);
  const blank = (field: ConditionField): TriggerCondition => {
    const { kind } = fields.find((f) => f.key === field)!;
    return { field, op: OPS_OF_KIND[kind][0], value: "" };
  };
  const update = (i: number, c: TriggerCondition) => onChange(value.map((x, n) => (n === i ? c : x)));
  return (
    <div role="group" aria-label="条件" data-trigger-conditions={value.length}>
      <Label>条件</Label>
      <p className="mb-2 text-[12.5px] text-ink-3">{value.length ? "全部成立才触发。除变更前后外，按处理事件时任务的内容判断。" : "没有条件，每次发生都触发。"}</p>
      <ul className="space-y-2">
        {value.map((c, i) => {
          const { kind } = fields.find((f) => f.key === c.field)!;
          const choices = valueOptions(kind, options);
          const known = !c.value || choices.some((o) => o.value === c.value);
          return (
            <li key={i} className="grid grid-cols-[1fr_1fr_auto] gap-2 sm:grid-cols-[1fr_7rem_1.4fr_auto]">
              <Select name={`condition-${i}-field`} aria-label={`条件 ${i + 1} 的字段`} value={c.field} onChange={(e) => update(i, blank(e.target.value as ConditionField))}>
                {fields.map((f) => (
                  <option key={f.key} value={f.key}>
                    {f.label}
                  </option>
                ))}
              </Select>
              <Select name={`condition-${i}-op`} aria-label={`条件 ${i + 1} 的关系`} value={c.op} onChange={(e) => update(i, { ...c, op: e.target.value as ConditionOp })}>
                {OPS_OF_KIND[kind].map((op) => (
                  <option key={op} value={op}>
                    {CONDITION_OPS[op]}
                  </option>
                ))}
              </Select>
              <div className="max-sm:order-last max-sm:col-span-3">
                {!opNeedsValue(c.op) ? null : kind === "text" ? (
                  <Input name={`condition-${i}-value`} aria-label={`条件 ${i + 1} 的值`} required maxLength={CONDITION_VALUE_MAX} value={c.value ?? ""} onChange={(e) => update(i, { ...c, value: e.target.value })} />
                ) : (
                  <Select name={`condition-${i}-value`} aria-label={`条件 ${i + 1} 的值`} required value={c.value ?? ""} onChange={(e) => update(i, { ...c, value: e.target.value })}>
                    <option value="">请选择</option>
                    {!known && <option value={c.value}>已停用或无权查看</option>}
                    {choices.map((o) => (
                      <option key={o.value} value={o.value}>
                        {o.label}
                      </option>
                    ))}
                  </Select>
                )}
              </div>
              <Button className="max-md:size-11" aria-label={`删除条件 ${i + 1}`} onClick={() => onChange(value.filter((_, n) => n !== i))}>
                <X className="size-3.5" />
              </Button>
            </li>
          );
        })}
      </ul>
      {value.length < MAX_CONDITIONS && (
        <Button size="xs" className="mt-2 max-md:h-11" onClick={() => onChange([...value, blank(fields[0].key)])}>
          <Plus className="size-3.5" />
          添加条件
        </Button>
      )}
    </div>
  );
}

function TriggerForm({ trigger, options, pending, onCancel, onSubmit }: { trigger: WorkflowTriggerItem | null; options: TriggerFormOptions | null; pending: boolean; onCancel: () => void; onSubmit: (input: TriggerFormInput) => void }) {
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
      day: saved?.schedule === "MONTHLY" ? String(saved.day) : "1",
      expression: saved?.schedule === "CRON" ? saved.expression : "0 9 * * 1-5",
      conditions: trigger?.kind === "EVENT" ? trigger.conditions : [],
      fixedInput: trigger?.fixedInput ? JSON.stringify(trigger.fixedInput, null, 2) : "",
    };
  });
  const fixedInput = parseFixedInput(d.fixedInput);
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
      case "MONTHLY":
        return { schedule, timezone, timeOfDay: d.timeOfDay, day: d.day === "last" ? "last" : Number(d.day) };
      case "CRON":
        return { schedule, timezone, expression: d.expression };
      case "INTERVAL":
        return { schedule, timezone, intervalMinutes: Number(d.intervalMinutes) || 0 };
    }
  };
  const systemKeys = systemInputKeys(d.kind, d.event);
  const inputs = (options?.fields ?? []).filter((f) => !systemKeys.includes(f.key));
  const zone = d.timezone === PROACTIVE_DEFAULT_TIMEZONE ? "北京时间" : d.timezone;
  return (
    <form
      className="space-y-3"
      data-trigger-form={trigger?.id ?? "new"}
      onSubmit={(e) => {
        e.preventDefault();
        if (fixedInput === undefined) return;
        onSubmit(d.kind === "EVENT" ? { kind: "EVENT", config: { event: d.event }, conditions: d.conditions, fixedInput } : { kind: "SCHEDULE", config: scheduleConfig(), fixedInput });
      }}
    >
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Field label="触发方式">
          <Select name="kind" value={d.kind} onChange={(e) => set({ kind: e.target.value as typeof d.kind })}>
            {TRIGGER_FORM_KINDS.map((value) => (
              <option key={value} value={value}>
                {TRIGGER_KIND_LABELS[value]}
              </option>
            ))}
          </Select>
        </Field>
        {d.kind === "EVENT" ? (
          <Field label="事件" hint="只在提交发布的人能看到这个任务时触发">
            <Select name="event" value={d.event} onChange={(e) => {
                const event = e.target.value as WorkflowEventType;
                // 变更前后的含义随事件不同，不沿用；其余保留新事件也有的字段
                const keys = conditionFields(event).map((f) => f.key);
                set({ event, conditions: d.conditions.filter((c) => c.field !== "from" && c.field !== "to" && keys.includes(c.field)) });
              }}>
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
              {Object.entries(SCHEDULE_LABELS).map(([k, label]) => (
                <option key={k} value={k}>
                  {label}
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
        {d.kind === "SCHEDULE" && d.schedule === "MONTHLY" && (
          <Field label="日期" required hint={Number(d.day) > 28 ? "没有这一天的月份跳过" : undefined}>
            <Select name="day" value={d.day} onChange={(e) => set({ day: e.target.value })}>
              {Array.from({ length: 31 }, (_, i) => (
                <option key={i} value={i + 1}>
                  {i + 1} 日
                </option>
              ))}
              <option value="last">最后一天</option>
            </Select>
          </Field>
        )}
        {d.kind === "SCHEDULE" && d.schedule === "CRON" && (
          <Field label="cron 表达式" required hint={`分 时 日 月 周，间隔至少 ${PROACTIVE_MIN_INTERVAL_MINUTES} 分钟`}>
            <Input name="expression" required maxLength={200} spellCheck={false} autoComplete="off" className="font-mono" value={d.expression} onChange={(e) => set({ expression: e.target.value })} />
          </Field>
        )}
        {d.kind === "SCHEDULE" && (d.schedule === "DAILY" || d.schedule === "WEEKLY" || d.schedule === "MONTHLY") && (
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
      {d.kind === "SCHEDULE" ? <SchedulePreview config={scheduleConfig()} /> : <Conditions event={d.event} value={d.conditions} options={options} onChange={(conditions) => set({ conditions })} />}
      <Field label="固定输入" hint={fixedInput === undefined ? <span className="text-tag-red-ink">应为 JSON 对象，如 {'{"topic": "周报"}'}</span> : "选填，JSON 对象，每次触发都传入"}>
        <Textarea name="fixedInput" rows={3} spellCheck={false} className="font-mono text-[13px]" aria-invalid={fixedInput === undefined} value={d.fixedInput} onChange={(e) => set({ fixedInput: e.target.value })} />
      </Field>
      <p className="text-[12.5px] text-ink-3 [overflow-wrap:anywhere]">
        触发时由系统传入 <span className="font-mono">{systemKeys.join("、")}</span>，固定输入不能使用这些名称。
        {inputs.length > 0 && (
          <>
            开始节点的其他输入：
            {inputs.map((f, i) => (
              <span key={f.key}>
                {i > 0 && "、"}
                {f.label && `${f.label} `}
                <span className="font-mono">{f.key}</span>（{f.type}
                {f.required && "，必填"}）
              </span>
            ))}
            。
          </>
        )}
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
