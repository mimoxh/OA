"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Bot, CalendarDays, Check, Clock, Layers, MessageCircle, PanelRightOpen, Pause, Play, Plus, Power, Send, Trash2, X } from "lucide-react";
import type { InspectionView, StudioAgentCard } from "@/lib/ai/studio/center";
import type { InspectionTemplate } from "@/lib/ai/studio/center-shared";
import {
  formatZoned,
  PROACTIVE_MIN_INTERVAL_MINUTES,
  PROACTIVE_NAME_MAX,
  PROACTIVE_NO_PUSH,
  PROACTIVE_PROMPT_MAX,
  PROACTIVE_SCHEDULE_KINDS,
  PROACTIVE_SCHEDULE_LABELS,
  PROACTIVE_STATUS_META,
  toZonedInputValue,
  WEEKDAY_LABELS,
  type ProactiveScheduleKind,
} from "@/lib/ai/agent-proactive-shared";
import { aiActionMeta } from "@/lib/ai/actions/catalog";
import { Avatar } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { ContextMenuArea } from "@/components/ui/context-menu";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Checkbox, Field, Input, Select, Textarea } from "@/components/ui/input";
import { updateSpotlightCoords } from "@/components/ui/spotlight";
import { Switch } from "@/components/oa/switch";
import { useAction } from "@/components/ui/use-action";
import { useAiStudio } from "@/components/ai-studio/studio-provider";
import { refreshAiPendingCount } from "@/components/ai-studio/pending-count";
import { openDirect } from "@/app/(app)/messages/actions";
import {
  applyInspectionTemplateAction,
  createInspectionAction,
  deleteInspectionAction,
  runInspectionNowAction,
  setInspectionEnabledAction,
} from "@/app/(app)/studio/actions";
import { cn } from "@/lib/utils";

const STATUS_COLOR = { green: "green", gray: "gray", red: "red", orange: "orange" } as const;

function AgentCard({ a }: { a: StudioAgentCard }) {
  const studio = useAiStudio();
  const router = useRouter();
  const { run, pending } = useAction();
  const chat = () => run(() => openDirect(a.botUserId), { refresh: false, onSuccess: (d) => router.push(`/messages/${d.conversationId}`) });
  return (
    <div
      onPointerMove={updateSpotlightCoords}
      className="oa-spotlight flex min-w-0 flex-col rounded-[10px] border border-line bg-canvas/40 p-3.5"
      data-studio-agent={a.id}
      data-agent-kind={a.kind}
    >
      <div className="flex min-w-0 items-start gap-2.5">
        <Avatar name={a.name} color={a.avatarColor} size={36} />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="min-w-0 truncate text-[14.5px] font-semibold text-ink">{a.name}</span>
            <Badge color={a.kind === "hermes" ? "purple" : "blue"}>{a.kind === "hermes" ? "Hermes" : "内置 AI"}</Badge>
          </div>
          <div className="mt-0.5 truncate font-mono text-[11.5px] text-ink-3">{a.model ? a.model : "使用模型服务默认模型"}</div>
        </div>
      </div>
      <div className="mt-2.5 flex min-w-0 flex-wrap gap-1.5" data-agent-capabilities>
        {a.capabilities.length === 0 && <span className="text-xs text-ink-4">尚未启用业务工具</span>}
        {a.capabilities.map((c) => (
          <span key={c.key} className="rounded-[5px] border border-line bg-hover px-1.5 py-0.5 text-[11px] text-ink-2">
            {c.label}
          </span>
        ))}
        {a.planEnabled && (
          <span className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-hover px-1.5 py-0.5 text-[11px] text-ink-2">
            <Layers className="size-3 text-[var(--dot-blue)]" />
            复合计划
          </span>
        )}
        {a.canInspect && (
          <span className="inline-flex items-center gap-1 rounded-[5px] border border-line bg-hover px-1.5 py-0.5 text-[11px] text-ink-2">
            <Clock className="size-3 text-[var(--dot-amber)]" />
            定时巡检
          </span>
        )}
      </div>
      <div className="mt-2 font-mono text-[11.5px] tabular-nums text-ink-4">
        只读查询 {a.readCount} 项 · 写动作 {a.writeCount} 项
      </div>
      <div className="mt-3 flex flex-wrap gap-2 border-t border-line pt-2.5">
        {studio?.enabled && (
          <Button size="sm" variant="primary" onClick={() => studio.openAgent(a.id)} data-agent-open-studio>
            <PanelRightOpen className="size-3.5" />
            在右侧 Studio 唤起
          </Button>
        )}
        <Button size="sm" loading={pending} onClick={chat} data-agent-open-chat>
          <MessageCircle className="size-3.5" />
          进入私聊
        </Button>
      </div>
    </div>
  );
}

function InspectionRow({ t }: { t: InspectionView }) {
  const { run, pending } = useAction();
  const [busy, setBusy] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const meta = t.lastStatus ? PROACTIVE_STATUS_META[t.lastStatus] : null;
  const runNow = () => {
    setBusy(true);
    void run(() => runInspectionNowAction({ taskId: t.id }), {
      onSuccess: (r) => {
        refreshAiPendingCount();
        const n = r.produced.drafts + r.produced.plans;
        if (r.status === "SENT" || r.status === "SKIPPED") toast.success(n ? `试跑完成：生成 ${n} 张待拍板卡（未修改任何业务数据），请到「待我拍板」处理` : "试跑完成：本次没有生成待拍板建议");
        else toast.error(`试跑未完成：${r.error ?? PROACTIVE_STATUS_META[r.status].label}`);
      },
    }).finally(() => setBusy(false));
  };
  const toggleEnabled = (next: boolean) =>
    void run(() => setInspectionEnabledAction({ taskId: t.id, enabled: next }), { success: next ? "已启用" : "已停用" });

  return (
    <>
      <ContextMenuArea
        asChild
        getItems={() => [
          {
            key: "run-now",
            label: "立即试跑一次",
            icon: <Play />,
            disabled: !t.editable || busy,
            onSelect: runNow,
          },
          {
            key: "toggle-enabled",
            label: t.enabled ? "停用巡检" : "启用巡检",
            icon: t.enabled ? <Pause /> : <Power />,
            disabled: !t.editable || pending,
            onSelect: () => toggleEnabled(!t.enabled),
          },
          { kind: "separator", key: "sep" },
          {
            key: "delete",
            label: "删除巡检",
            icon: <Trash2 />,
            danger: true,
            onSelect: () => setConfirmDelete(true),
          },
        ]}
      >
        <div className="oa-row-hover flex min-w-0 flex-col gap-2 rounded-[10px] border border-line bg-canvas/40 p-3.5 @3xl:flex-row @3xl:items-center" data-inspection={t.id} data-inspection-enabled={t.enabled ? "1" : "0"}>
          <div className="min-w-0 flex-1">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <span className="min-w-0 break-words text-[14.5px] font-medium text-ink">{t.name}</span>
              {t.pending > 0 && (
                <a href="/studio?source=schedule" className="oa-obsidian-badge shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium" data-inspection-pending>
                  {t.pending} 张待拍板
                </a>
              )}
              {meta && <Badge color={STATUS_COLOR[meta.color]}>{meta.label}</Badge>}
              {t.followUp && <Badge color="gray">跟进提醒</Badge>}
            </div>
            <div className="mt-1 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5 text-[12px] text-ink-3">
              <span className="inline-flex items-center gap-1"><Bot className="size-3 text-ink-4" />{t.agentName}</span>
              <span className="inline-flex items-center gap-1"><CalendarDays className="size-3 text-ink-4" />{t.scheduleText}</span>
              <span className="inline-flex items-center gap-1"><Send className="size-3 text-ink-4" />{t.targetLabel}</span>
              <span className="font-mono tabular-nums text-ink-4" suppressHydrationWarning>{t.enabled && t.nextRunAt ? `下次 ${formatZoned(t.nextRunAt, t.timezone)}` : "已停用"}</span>
              <span className="font-mono tabular-nums text-ink-4">已运行 {t.runCount} 次 · 产出 {t.produced} 张卡</span>
            </div>
            {t.lastError && <div className="mt-0.5 break-words text-xs text-danger">上次：{t.lastError}</div>}
          </div>
          <div className="flex shrink-0 flex-wrap items-center gap-2">
            <label className="flex items-center gap-1.5 text-xs text-ink-2">
              <Switch checked={t.enabled} disabled={pending || !t.editable} onChange={toggleEnabled} label="启用" />
              {t.enabled ? "启用中" : "已停用"}
            </label>
            <Button size="sm" loading={busy} disabled={!t.editable} onClick={runNow} data-inspection-run>
              <Play className="size-3.5" />
              立即试跑一次
            </Button>
            <ConfirmButton size="sm" variant="ghost" danger title="删除巡检任务" description={`确定删除「${t.name}」吗？已生成的待拍板卡片会保留。`} confirmText="删除" onConfirm={() => run(() => deleteInspectionAction({ taskId: t.id }), { success: "已删除" })} aria-label="删除">
              <Trash2 className="size-3.5" />
            </ConfirmButton>
          </div>
        </div>
      </ContextMenuArea>

      <Dialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <DialogContent
          size="sm"
          title="删除巡检任务"
          description={`确定删除「${t.name}」吗？已生成的待拍板卡片会保留。`}
          footer={
            <>
              <Button onClick={() => setConfirmDelete(false)}>取消</Button>
              <Button
                variant="danger"
                loading={pending}
                onClick={() =>
                  void run(() => deleteInspectionAction({ taskId: t.id }), {
                    success: "已删除",
                    onSuccess: () => setConfirmDelete(false),
                  })
                }
              >
                删除
              </Button>
            </>
          }
        />
      </Dialog>
    </>
  );
}

function TemplateCard({ t, agent, onApply, pending }: { t: InspectionTemplate; agent: StudioAgentCard | null; onApply: () => void; pending: boolean }) {
  const missing = agent ? t.tools.filter((n) => !agent.tools.includes(n)) : t.tools;
  return (
    <div className="flex min-w-0 flex-col rounded-xl border border-line bg-canvas/40 p-3" data-inspection-template={t.key}>
      <div className="flex min-w-0 items-start gap-2">
        <span className="text-[22px] leading-none" aria-hidden>
          {t.emoji}
        </span>
        <div className="min-w-0">
          <div className="break-words text-sm font-semibold text-ink">{t.name}</div>
          <div className="mt-0.5 text-xs leading-relaxed text-ink-2">{t.description}</div>
        </div>
      </div>
      <div className="mt-2 flex min-w-0 flex-wrap gap-1">
        {t.tools.map((n) => {
          const ok = !missing.includes(n);
          return (
            <span key={n} className={cn("inline-flex items-center gap-0.5 rounded px-1.5 py-0.5 text-[11px]", ok ? "bg-hover text-ink-2" : "bg-hover text-ink-3")}>
              {ok ? <Check className="size-3" /> : <X className="size-3" />}
              {aiActionMeta(n)?.label ?? n}
            </span>
          );
        })}
      </div>
      {agent && missing.length > 0 && <div className="mt-1.5 text-[11px] text-tag-orange-ink">该助手未启用部分动作：巡检只能汇报，无法生成对应的待拍板建议</div>}
      <div className="mt-auto pt-2.5">
        <Button size="sm" variant="primary" disabled={!agent} loading={pending} onClick={onApply} data-template-apply>
          <Plus className="size-3.5" />
          一键套用
        </Button>
      </div>
    </div>
  );
}

type Draft = { agentId: string; name: string; scheduleKind: ProactiveScheduleKind; runAt: string; timeOfDay: string; weekdays: number[]; intervalMinutes: string; prompt: string; skipIfEmpty: boolean };

function NewInspectionDialog({ agents, open, onOpenChange }: { agents: StudioAgentCard[]; open: boolean; onOpenChange: (v: boolean) => void }) {
  const { run, pending } = useAction();
  const [d, setD] = useState<Draft>(() => ({
    agentId: agents[0]?.id ?? "",
    name: "",
    scheduleKind: "DAILY",
    runAt: "",
    timeOfDay: "09:00",
    weekdays: [1, 2, 3, 4, 5],
    intervalMinutes: "60",
    prompt: "",
    skipIfEmpty: false,
  }));
  useEffect(() => {
    if (!open) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setD((cur) =>
      cur.runAt
        ? cur
        : { ...cur, runAt: toZonedInputValue(new Date(Math.ceil((Date.now() + 3_600_000) / 300_000) * 300_000)) },
    );
  }, [open]);
  const set = (p: Partial<Draft>) => setD((x) => ({ ...x, ...p }));
  const submit = () =>
    run(
      () =>
        createInspectionAction({
          agentId: d.agentId,
          name: d.name,
          scheduleKind: d.scheduleKind,
          runAt: d.scheduleKind === "ONCE" ? d.runAt.replace("T", " ") : null,
          timeOfDay: d.timeOfDay,
          weekdays: d.weekdays,
          intervalMinutes: d.scheduleKind === "INTERVAL" ? Number(d.intervalMinutes) || null : null,
          prompt: d.prompt,
          skipIfEmpty: d.skipIfEmpty,
        }),
      { success: "已创建巡检任务", onSuccess: () => onOpenChange(false) },
    );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        title="新建定时巡检"
        description="以你的权限定时运行内置助手：可查询数据；写操作只生成待拍板卡片（发到与你的私聊并汇聚到这里），确认后才执行。"
        footer={
          <>
            <Button onClick={() => onOpenChange(false)}>取消</Button>
            <Button variant="primary" loading={pending} disabled={!d.agentId || !d.name.trim() || !d.prompt.trim()} onClick={submit} data-inspection-save>
              创建
            </Button>
          </>
        }
      >
        <div className="min-w-0 space-y-3" data-inspection-form>
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <Field label="巡检助手" required>
              <Select value={d.agentId} onChange={(e) => set({ agentId: e.target.value })}>
                {agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="任务名称" required>
              <Input value={d.name} maxLength={PROACTIVE_NAME_MAX} onChange={(e) => set({ name: e.target.value })} placeholder="如：每周项目风险巡检" />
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
                  className={cn("h-7 rounded-md border px-3 text-[13px]", d.scheduleKind === k ? "border-ink bg-active text-ink" : "border-line-strong text-ink-2 hover:bg-hover")}
                >
                  {PROACTIVE_SCHEDULE_LABELS[k]}
                </button>
              ))}
            </div>
            <div className="mt-2 flex min-w-0 flex-wrap items-center gap-2">
              {d.scheduleKind === "ONCE" && <Input type="datetime-local" className="w-56 max-w-full" value={d.runAt} onChange={(e) => set({ runAt: e.target.value })} aria-label="触发时间" />}
              {(d.scheduleKind === "DAILY" || d.scheduleKind === "WEEKLY") && <Input type="time" className="w-32" value={d.timeOfDay} onChange={(e) => set({ timeOfDay: e.target.value })} aria-label="运行时间" />}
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
                        className={cn("size-7 rounded-md border text-xs", on ? "border-ink bg-active text-ink" : "border-line-strong text-ink-2 hover:bg-hover")}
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
                  <Input type="number" className="w-24" min={PROACTIVE_MIN_INTERVAL_MINUTES} value={d.intervalMinutes} onChange={(e) => set({ intervalMinutes: e.target.value })} aria-label="间隔分钟" />
                  分钟
                </label>
              )}
            </div>
          </div>
          <Field label="巡检要做什么" required>
            <Textarea rows={4} value={d.prompt} maxLength={PROACTIVE_PROMPT_MAX} onChange={(e) => set({ prompt: e.target.value })} placeholder="如：检查我负责的项目中本周到期的任务，对有风险的任务提出调整建议" />
          </Field>
          <Checkbox checked={d.skipIfEmpty} onChange={() => set({ skipIfEmpty: !d.skipIfEmpty })} label={`没有内容时跳过（助手回复 ${PROACTIVE_NO_PUSH}）`} />
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** 多智能体与自动化巡检：可用 AI 助手卡片 + 本人的定时巡检 / 提醒（新建、启停、删除、立即试跑）+ 一键套用的巡检模板 */
export function AgentsPanel({ agents, inspections, templates }: { agents: StudioAgentCard[]; inspections: InspectionView[]; templates: InspectionTemplate[] }) {
  const inspectors = agents.filter((a) => a.canInspect);
  const [agentId, setAgentId] = useState(() => inspectors.find((a) => a.writeCount > 0)?.id ?? inspectors[0]?.id ?? "");
  const [creating, setCreating] = useState(false);
  const { run, pending } = useAction();
  const [applying, setApplying] = useState<string | null>(null);
  const agent = inspectors.find((a) => a.id === agentId) ?? null;
  const apply = (t: InspectionTemplate) => {
    setApplying(t.key);
    void run(() => applyInspectionTemplateAction({ agentId, template: t.key }), { success: `已套用「${t.name}」，可点击「立即试跑一次」验证` }).finally(() => setApplying(null));
  };
  return (
    <div className="@container min-w-0 space-y-6" data-studio-agents>
      <section>
        <h2 className="mb-2 text-[15px] font-semibold text-ink">AI 助手（{agents.length}）</h2>
        {agents.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line-strong p-6 text-center text-sm text-ink-2">还没有可用的 AI 助手，请先在「设置 → 我的机器人」中添加</div>
        ) : (
          <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2 @5xl:grid-cols-3">
            {agents.map((a) => (
              <AgentCard key={a.id} a={a} />
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h2 className="text-[15px] font-semibold text-ink">我的定时巡检与提醒（{inspections.length}）</h2>
          <Button size="sm" disabled={!inspectors.length} onClick={() => setCreating(true)} data-inspection-new>
            <Plus className="size-3.5" />
            新建巡检
          </Button>
        </div>
        <p className="mb-2 text-xs leading-relaxed text-ink-3">
          无人值守铁律：后台巡检以你的身份只读查询；任何写操作（包括 L1 与你已开启免确认的 L2 动作）都只生成来源为「定时巡检」的待拍板卡片，绝不在后台静默修改业务数据。AI 工作流的规则不同：定时或事件触发时会自动执行可撤销的 L1 动作并发回执卡，L2 与 L3 仍待你拍板。
        </p>
        {inspections.length === 0 ? (
          <div className="rounded-lg border border-dashed border-line-strong p-6 text-center text-sm text-ink-2">还没有定时巡检，可以从下方模板一键套用</div>
        ) : (
          <div className="space-y-2" data-inspection-list>
            {inspections.map((t) => (
              <InspectionRow key={t.id} t={t} />
            ))}
          </div>
        )}
      </section>

      <section>
        <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-2">
          <h2 className="text-[15px] font-semibold text-ink">一键套用巡检模板</h2>
          {inspectors.length > 0 && (
            <label className="flex min-w-0 items-center gap-2 text-xs text-ink-2">
              巡检助手
              <Select className="h-7 w-44 max-w-full text-xs" value={agentId} onChange={(e) => setAgentId(e.target.value)} data-template-agent>
                {inspectors.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </Select>
            </label>
          )}
        </div>
        {!inspectors.length && <div className="mb-2 text-xs text-ink-3">定时巡检需要内置 AI 助手（Hermes 的定时任务请在 Hermes 侧配置）</div>}
        <div className="grid grid-cols-1 gap-3 @2xl:grid-cols-2 @5xl:grid-cols-4">
          {templates.map((t) => (
            <TemplateCard key={t.key} t={t} agent={agent} pending={pending && applying === t.key} onApply={() => apply(t)} />
          ))}
        </div>
      </section>
      {creating && <NewInspectionDialog agents={inspectors} open={creating} onOpenChange={setCreating} />}
    </div>
  );
}
