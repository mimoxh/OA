"use client";

/** 试运行与调试面板。编辑器通过 RunPanelContext 提供画布内容；运行状态由 RunProvider 持有，工具栏与面板共用 */
import Link from "next/link";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ChevronRight, ExternalLink, Play, SkipForward, Square, StepForward } from "lucide-react";
import { toast } from "sonner";
import { cancelWorkflowRunAction, listWorkflowRunsAction, startTrialRunAction, stepWorkflowRunAction } from "@/app/(app)/workflows/actions";
import { Button } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { useAction } from "@/components/ui/use-action";
import { formatDateTime } from "@/lib/format";
import type { StatusMeta } from "@/lib/labels";
import type { ValidationIssue, WorkflowDefinition } from "@/lib/workflow/core/types";
import { WORKFLOW_NODE_STATUS, WORKFLOW_RUN_MODE, WORKFLOW_RUN_TRIGGER, type RunDetail, type RunListItem, type RunPage } from "@/lib/workflow/definitions-shared";
import { workflowHref, workflowRunsHref } from "@/lib/workflow/href";
import type { RunFilterParams } from "@/lib/workflow/run-filter";
import { RUN_ERROR_LABELS } from "@/lib/workflow/run-errors";
import { RunNodeList, RunNodeView, RunStatus } from "./run-detail";
import { RunInputForm, type StartField } from "./run-input-form";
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
    void listWorkflowRunsAction({ workflowId })
      .catch(() => null)
      .then((r) => {
        const mine = live && r?.ok ? r.data.items.find((x) => x.mine && x.mode === "TRIAL" && isRunActive(x)) : undefined;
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
        {form && <RunInputForm title={form.step ? "单步执行" : "试运行"} description={TRIAL_NOTE} fields={form.fields} pending={pending} texts={texts} onTexts={setTexts} onCancel={() => setForm(null)} onSubmit={(input) => void launch(form.step, input)} />}
      </Dialog>
    </TrialRunContext.Provider>
  );
}

const TRIAL_NOTE = "使用当前草稿快照，以你的身份运行。有副作用的步骤只模拟，不会真正执行；查询和标为只读的 MCP 工具会真实调用";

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

const RunsLink = ({ workflowId }: { workflowId: string }) => (
  <Link href={workflowRunsHref(workflowId)} target="_blank" className="inline-flex items-center gap-1 text-ink-3 hover:text-ink">
    运行记录
    <ExternalLink className="size-3" />
  </Link>
);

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
        <p className="mt-1.5">
          <RunsLink workflowId={context.workflowId} />
        </p>
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0" data-workflow-run-panel={context.workflowId} data-run-id={run.id} data-run-status={run.paused ? "PAUSED" : run.status}>
      <div className="flex w-64 shrink-0 flex-col border-r border-line">
        <div className="flex h-9 shrink-0 items-center gap-2 border-b border-line px-3 text-[12.5px]">
          <RunStatus run={run} />
          <span className="flex-1" />
          <RunsLink workflowId={run.workflowId} />
          <Link href={workflowHref(run.workflowId, run.id)} target="_blank" className="inline-flex items-center gap-1 text-ink-3 hover:text-ink">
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

/** 触发方式一栏的文字：试运行还是正式运行、怎么触发的、谁发起的 */
const runOrigin = (r: RunListItem) => `${WORKFLOW_RUN_MODE[r.mode] ?? r.mode} · ${r.retryOfId ? "重跑" : (WORKFLOW_RUN_TRIGGER[r.triggerKind] ?? r.triggerKind)}${r.startedBy ? ` · ${r.startedBy.name}` : ""}`;

function RunRows({ workflowId, runs }: { workflowId: string; runs: readonly RunListItem[] }) {
  return (
    <ul className="mt-1 divide-y divide-line">
      {runs.map((r) => (
        <li key={r.id} data-workflow-run={r.id}>
          <Link href={workflowHref(workflowId, r.id)} className="flex min-h-12 items-center gap-3 py-2 text-[13px] hover:bg-hover md:px-2">
            <span className="shrink-0 md:w-24">
              <RunStatus run={r} />
            </span>
            <span className="min-w-0 flex-1 truncate text-ink-2">{runOrigin(r)}</span>
            <span className="shrink-0 font-mono text-[12px] text-ink-3">{formatDateTime(r.createdAt)}</span>
            <ChevronRight className="size-4 shrink-0 text-ink-3" />
          </Link>
        </li>
      ))}
    </ul>
  );
}

/** 运行记录页的列表：第一页由服务端给出，其余点「加载更多」。筛选变了要换 key 重新开始 */
export function RunHistory({ workflowId, filter, initial }: { workflowId: string; filter: RunFilterParams; initial: RunPage }) {
  const [{ items, nextCursor }, setLoaded] = useState(initial);
  const { run: act, pending } = useAction();
  const more = async () => {
    const r = await act(() => listWorkflowRunsAction({ workflowId, filter, cursor: nextCursor }), { refresh: false });
    if (r.ok) setLoaded({ items: [...items, ...r.data.items], nextCursor: r.data.nextCursor });
  };
  return (
    <div data-workflow-run-history={workflowId}>
      <RunRows workflowId={workflowId} runs={items} />
      {nextCursor !== null && (
        <div className="mt-3 flex justify-center">
          <Button loading={pending} onClick={() => void more()} className="max-md:h-11 max-md:w-full">
            加载更多
          </Button>
        </div>
      )}
    </div>
  );
}

/** 手机只读页里的入口：最近的运行 */
export function MobileRunEntry({ workflowId, runs, action }: { workflowId: string; runs: readonly RunListItem[]; action?: ReactNode }) {
  return (
    <section aria-label="最近的运行" className="border-t border-line pt-4" data-workflow-run-panel={workflowId}>
      <div className="flex min-h-8 items-center justify-between gap-3">
        <h2 className="text-[14px] font-semibold text-ink">最近的运行</h2>
        {action}
      </div>
      {runs.length ? (
        <>
          <RunRows workflowId={workflowId} runs={runs} />
          <Link href={workflowRunsHref(workflowId)} className="flex min-h-11 items-center text-[13px] text-ink-2">
            查看全部运行记录
          </Link>
        </>
      ) : (
        <p className="mt-1 text-[13px] text-ink-3">还没有运行过。</p>
      )}
      <p className="mt-2 text-[12.5px] text-ink-3">编辑和试运行请在电脑上打开。</p>
    </section>
  );
}
