"use client";

/** 试运行与调试面板。编辑器通过 RunPanelContext 提供画布内容；运行状态由 RunProvider 持有，工具栏与面板共用 */
import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, ExternalLink, Play, SkipForward, Square, StepForward } from "lucide-react";
import { toast } from "sonner";
import { cancelWorkflowRunAction, listWorkflowRunsAction, startTrialRunAction, stepWorkflowRunAction } from "@/app/(app)/studio/workflows/actions";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Field, Input, Select, Textarea } from "@/components/ui/input";
import { useAction } from "@/components/ui/use-action";
import { formatDateTime } from "@/lib/format";
import type { StatusMeta } from "@/lib/labels";
import type { ValidationIssue, WorkflowDefinition, WorkflowNode } from "@/lib/workflow/core/types";
import { WORKFLOW_NODE_STATUS, WORKFLOW_RUN_MODE, WORKFLOW_RUN_TRIGGER, type RunDetail, type RunListItem } from "@/lib/workflow/definitions-shared";
import { inputControl, parseInputText } from "@/lib/workflow/editor/run-input";
import { RUN_ERROR_LABELS } from "@/lib/workflow/run-errors";
import { RunNodeList, RunNodeView, RunStatus } from "./run-detail";
import { isRunActive, useWorkflowRun } from "./run-live";

/** 画布上每个节点显示的运行状态，键为节点 id */
export type NodeStatuses = Readonly<Record<string, StatusMeta>>;

export type RunPanelContext = {
  workflowId: string;
  /** 画布现在的内容，可能还没保存 */
  definition: WorkflowDefinition;
  /** 服务端草稿的修订号；dirty 为 false 时它就是 definition */
  draftRevision: number;
  dirty: boolean;
  /** 能编辑的人才能试运行（见 server/access.ts 的 trial） */
  canEdit: boolean;
  /** 按 trial 模式校验画布现在的内容，没有问题才能试运行 */
  checkTrial: () => readonly ValidationIssue[];
  /** 画布上选中的唯一节点 */
  selectedNodeId: string | null;
  /** 保存草稿，返回新的修订号；有问题或冲突时提示用户并返回 null */
  save: () => Promise<number | null>;
  /** 展开底部面板的「试运行」页 */
  openPanel: () => void;
  /** 展开「问题」页并定位到这一处 */
  showIssue: (issue: ValidationIssue) => void;
  /** 选中节点并移到视野内；给出 field 时聚焦到该配置项 */
  focusNode: (nodeId: string, field?: string) => void;
  /** 在节点上显示运行状态，传 null 清除 */
  setNodeStatuses: (statuses: NodeStatuses | null) => void;
};

type StartField = Extract<WorkflowNode, { type: "start" }>["config"]["fields"][number];

type TrialRun = {
  context: RunPanelContext;
  run: RunDetail | null;
  error: string | null;
  /** 正在发起、单步或停止 */
  pending: boolean;
  active: boolean;
  start: (step: boolean) => void;
  proceed: (how: "one" | "rest") => void;
  cancel: () => void;
};
const TrialRunContext = createContext<TrialRun | null>(null);
function useTrialRun(): TrialRun {
  const value = useContext(TrialRunContext);
  if (!value) throw new Error("试运行的组件要放在 RunProvider 里");
  return value;
}

/** 循环里的节点取最近开始的一轮 */
function statusesOf(run: RunDetail | null): NodeStatuses | null {
  if (!run?.content) return null;
  return Object.fromEntries(run.content.nodes.map((n) => [n.nodeId, WORKFLOW_NODE_STATUS[n.status] ?? { label: n.status, color: "gray" as const }]));
}

export function RunProvider({ context, children }: { context: RunPanelContext; children: ReactNode }) {
  const { workflowId, definition, canEdit, setNodeStatuses } = context;
  const [runId, setRunId] = useState<string | null>(null);
  const [form, setForm] = useState<{ step: boolean; fields: readonly StartField[] } | null>(null);
  /** 上次填写的输入，再次试运行时带出来 */
  const [texts, setTexts] = useState<Record<string, string>>({});
  const { run, error, refresh } = useWorkflowRun(runId);
  const { run: act, pending } = useAction();
  const active = !!run && isRunActive(run);

  // 刷新页面后接着看自己还没结束的试运行
  useEffect(() => {
    if (!canEdit) return;
    let live = true;
    void listWorkflowRunsAction(workflowId)
      .catch(() => null)
      .then((r) => {
        const mine = live && r?.ok ? r.data.find((x) => x.mine && x.mode === "TRIAL" && isRunActive(x)) : undefined;
        if (mine) setRunId((now) => now ?? mine.id);
      });
    return () => {
      live = false;
    };
  }, [workflowId, canEdit]);

  useEffect(() => setNodeStatuses(statusesOf(run)), [run, setNodeStatuses]);

  const launch = async (step: boolean, input: Record<string, unknown>): Promise<void> => {
    // 运行的是服务端草稿，先把画布上的改动存下来
    const baseRevision = context.dirty ? await context.save() : context.draftRevision;
    if (baseRevision === null) return;
    const r = await act(() => startTrialRunAction({ workflowId, input, baseRevision, step }), { refresh: false });
    if (!r.ok) return;
    setForm(null);
    setRunId(r.data.id);
    context.openPanel();
  };
  const start = (step: boolean) => {
    const issues = context.checkTrial();
    if (issues.length) {
      toast.error(`还有 ${issues.length} 处没有填好，补齐后才能试运行`);
      return context.showIssue(issues[0]);
    }
    const fields = definition.nodes.find((n) => n.type === "start")?.config.fields ?? [];
    if (fields.length) setForm({ step, fields });
    else void launch(step, {});
  };
  const control = useCallback(
    async (fn: Parameters<typeof act>[0]) => {
      await act(fn, { refresh: false });
      await refresh();
    },
    [act, refresh],
  );

  const value: TrialRun = {
    context,
    run,
    error,
    pending,
    // 刚发起、还没读到第一次状态时也算执行中，免得重复发起
    active: active || (!!runId && !run && !error),
    start,
    proceed: (how) => void (run && control(() => stepWorkflowRunAction({ runId: run.id, how }))),
    cancel: () => void (run && control(() => cancelWorkflowRunAction(run.id))),
  };
  return (
    <TrialRunContext.Provider value={value}>
      {children}
      <Dialog open={!!form} onOpenChange={(open) => !open && setForm(null)}>
        {form && <RunInputForm {...form} pending={pending} texts={texts} onTexts={setTexts} onCancel={() => setForm(null)} onSubmit={(input) => void launch(form.step, input)} />}
      </Dialog>
    </TrialRunContext.Provider>
  );
}

function RunInputForm({ step, fields, pending, texts, onTexts, onCancel, onSubmit }: { step: boolean; fields: readonly StartField[]; pending: boolean; texts: Record<string, string>; onTexts: (t: Record<string, string>) => void; onCancel: () => void; onSubmit: (input: Record<string, unknown>) => void }) {
  const [errors, setErrors] = useState<Record<string, string>>({});
  const submit = () => {
    const input: Record<string, unknown> = {};
    const found: Record<string, string> = {};
    for (const f of fields) {
      const r = parseInputText(f.type, texts[f.key] ?? "");
      if ("error" in r) found[f.key] = r.error;
      else if (r.value !== undefined) input[f.key] = r.value;
      else if (f.required) found[f.key] = "必填";
    }
    setErrors(found);
    if (!Object.keys(found).length) onSubmit(input);
  };
  return (
    <DialogContent
      title={step ? "单步执行" : "试运行"}
      description={TRIAL_NOTE}
      footer={
        <>
          <Button onClick={onCancel}>取消</Button>
          <Button variant="primary" type="submit" form="workflow-run-input" loading={pending}>
            开始
          </Button>
        </>
      }
    >
      <form
        id="workflow-run-input"
        className="space-y-3"
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {fields.map((f) => {
          const control = inputControl(f.type);
          const props = { name: f.key, value: texts[f.key] ?? "", "aria-invalid": !!errors[f.key], onChange: (e: { target: { value: string } }) => onTexts({ ...texts, [f.key]: e.target.value }) };
          return (
            <Field key={f.key} label={f.label?.trim() || f.key} required={f.required} hint={errors[f.key] ? <span className="text-tag-red-ink">{errors[f.key]}</span> : control === "lines" ? "每行一项" : control === "json" ? "填写 JSON" : undefined}>
              {control === "boolean" ? (
                <Select {...props}>
                  <option value="">请选择</option>
                  <option value="true">是</option>
                  <option value="false">否</option>
                </Select>
              ) : control === "text" || control === "number" ? (
                <Input {...props} inputMode={control === "number" ? "decimal" : undefined} />
              ) : (
                <Textarea {...props} rows={4} spellCheck={false} className="font-mono text-[13px]" />
              )}
            </Field>
          );
        })}
      </form>
    </DialogContent>
  );
}

const TRIAL_NOTE = "使用当前草稿快照，阶段 A 仅开放 L0 只读动作";

/** 顶部工具栏里的按钮 */
export function RunToolbar() {
  const { context, run, active, pending, start, proceed, cancel } = useTrialRun();
  if (!context.canEdit) return null;
  const paused = !!run?.can.step;
  return (
    <span className="inline-flex items-center gap-2" data-workflow-run-toolbar={active ? (paused ? "paused" : "running") : "idle"}>
      <Button disabled={pending || (active && !paused)} title="一次走一个节点" onClick={() => (paused ? proceed("one") : start(true))}>
        <StepForward className="size-3.5" />
        单步执行
      </Button>
      {active ? (
        <>
          {paused && (
            <Button disabled={pending} title="从这里一直运行到结束" onClick={() => proceed("rest")}>
              <SkipForward className="size-3.5" />
              继续运行
            </Button>
          )}
          <Button variant="danger" disabled={pending || !run?.can.cancel} onClick={cancel}>
            <Square className="size-3" />
            停止
          </Button>
        </>
      ) : (
        <Button disabled={pending} title={TRIAL_NOTE} onClick={() => start(false)}>
          <Play className="size-3.5" />
          试运行
        </Button>
      )}
    </span>
  );
}

/** 底部面板「试运行」页的内容 */
export function RunPanel() {
  const { context, run, error } = useTrialRun();
  const [picked, setPicked] = useState<string | null>(null);
  const nodes = useMemo(() => run?.content?.nodes ?? [], [run]);
  // 画布上选中了节点就看它：点过列表里的某一轮时看那一轮，否则看最近一次；没选时跟着最新执行的节点
  const { selectedNodeId } = context;
  const pickedNode = nodes.find((n) => n.id === picked);
  const shown = selectedNodeId ? (pickedNode?.nodeId === selectedNodeId ? pickedNode : nodes.findLast((n) => n.nodeId === selectedNodeId)) : (pickedNode ?? nodes.findLast((n) => n.startedAt));

  const list = useRef<HTMLDivElement>(null);
  const count = nodes.length;
  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [count]);

  if (!run) {
    return (
      <div className="px-4 py-3 text-[13px] text-ink-3" data-workflow-run-panel={context.workflowId}>
        <p className={error ? "text-tag-red-ink" : undefined}>
          {error ?? (context.canEdit ? "点「试运行」跑完整个流程，或用「单步执行」一次走一个节点。每个节点的输入、输出、变量和耗时都会留在这里。" : "能编辑这个流程的成员才能试运行。")}
        </p>
        {context.canEdit && <p className="mt-1.5">{TRIAL_NOTE}。</p>}
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0" data-workflow-run-panel={context.workflowId} data-run-id={run.id} data-run-status={run.paused ? "PAUSED" : run.status}>
      <div className="flex w-64 shrink-0 flex-col border-r border-line">
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3 text-[12.5px]">
          <RunStatus run={run} />
          <span className="flex-1" />
          <Link href={`/studio/workflows/${run.workflowId}/runs/${run.id}`} target="_blank" className="inline-flex items-center gap-1 text-ink-3 hover:text-ink">
            运行详情
            <ExternalLink className="size-3" />
          </Link>
        </div>
        <div ref={list} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {run.content && nodes.length ? (
            <RunNodeList
              content={run.content}
              selected={shown?.id ?? null}
              onSelect={(n) => {
                setPicked(n.id);
                context.focusNode(n.nodeId);
              }}
            />
          ) : (
            <p className="px-2 py-1.5 text-[13px] text-ink-3">{isRunActive(run) ? "正在等待执行…" : "没有执行任何节点"}</p>
          )}
        </div>
      </div>
      <div className="min-w-0 flex-1 overflow-y-auto px-4 py-2.5">
        <p className="mb-2 text-[12px] text-ink-3" data-trial-note>
          {TRIAL_NOTE}
        </p>
        {run.error && !shown?.error && <p className="mb-2 text-[13px] text-tag-red-ink">{RUN_ERROR_LABELS[run.error]}</p>}
        {run.content && shown ? (
          <RunNodeView key={shown.id} runId={run.id} node={shown} definition={run.content.definition} />
        ) : (
          <p className="text-[13px] text-ink-3">{selectedNodeId && nodes.length ? "选中的节点这次还没有执行。" : "节点执行后，这里显示它的输入、输出和变量。"}</p>
        )}
      </div>
    </div>
  );
}

/** 手机只读页里的入口：最近的运行 */
export function MobileRunEntry({ workflowId, runs }: { workflowId: string; runs: readonly RunListItem[] }) {
  return (
    <section aria-label="最近的运行" className="border-t border-line pt-4" data-workflow-run-panel={workflowId}>
      <h2 className="text-[14px] font-semibold text-ink">最近的运行</h2>
      {runs.length ? (
        <ul className="mt-1 divide-y divide-line">
          {runs.map((r) => (
            <li key={r.id}>
              <Link href={`/studio/workflows/${workflowId}/runs/${r.id}`} className="flex min-h-12 items-center gap-3 py-2 text-[13px]">
                <RunStatus run={r} />
                <span className="min-w-0 flex-1 truncate text-ink-2">
                  {WORKFLOW_RUN_MODE[r.mode] ?? r.mode} · {r.retryOfId ? "重跑" : (WORKFLOW_RUN_TRIGGER[r.triggerKind] ?? r.triggerKind)}
                  {r.startedBy && ` · ${r.startedBy.name}`}
                </span>
                <span className="shrink-0 font-mono text-[12px] text-ink-3">{formatDateTime(r.createdAt)}</span>
                <ChevronRight className="size-4 shrink-0 text-ink-3" />
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="mt-1 text-[13px] text-ink-3">还没有运行过。</p>
      )}
      <p className="mt-2 text-[12.5px] text-ink-3">编辑和试运行请在电脑上打开。</p>
    </section>
  );
}
