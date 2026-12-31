"use client";

import Link from "next/link";
import { useState } from "react";
import { Square } from "lucide-react";
import { cancelWorkflowRunAction } from "@/app/(app)/workflows/actions";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { Avatar } from "@/components/ui/avatar";
import { StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useAction } from "@/components/ui/use-action";
import { formatDateTime } from "@/lib/format";
import { WORKFLOW_RUN_MODE, WORKFLOW_RUN_STATUS, WORKFLOW_RUN_TRIGGER, type RunDetail } from "@/lib/workflow/definitions-shared";
import { workflowHref } from "@/lib/workflow/href";
import { RUN_ERROR_LABELS } from "@/lib/workflow/run-errors";
import { RunAudits } from "./run-audits";
import { RunNodeList, RunNodeView, RunStatus, formatDuration } from "./run-detail";
import { useWorkflowRun } from "./run-live";
import { RerunButtons, UnknownNodes } from "./run-recovery";

/** 运行详情：重跑、处置「结果不明」的节点、操作记录。桌面左列表右内容；手机单栏，点节点就地展开 */
export function WorkflowRunPage({ initial }: { initial: RunDetail }) {
  const { run, error, refresh } = useWorkflowRun(initial.id, initial);
  const { run: act, pending } = useAction();
  const mobile = useIsMobileLayout();
  const [picked, setPicked] = useState<string | null>(null);
  if (!run) return <p className="py-6 text-[13.5px] text-tag-red-ink">{error}</p>;

  const { content } = run;
  const shown = content?.nodes.find((n) => n.id === picked) ?? (mobile ? undefined : (content?.nodes.find((n) => n.error) ?? content?.nodes[0]));
  const facts: [string, React.ReactNode][] = [
    ["类型", WORKFLOW_RUN_MODE[run.mode] ?? run.mode],
    ["触发方式", run.retryOfId ? "重跑" : (WORKFLOW_RUN_TRIGGER[run.triggerKind] ?? run.triggerKind)],
    [
      "发起人",
      run.startedBy ? (
        <span className="inline-flex min-w-0 items-center gap-1.5">
          <Avatar name={run.startedBy.name} color={run.startedBy.avatarColor} size={18} />
          <span className="truncate">{run.startedBy.name}</span>
        </span>
      ) : (
        "—"
      ),
    ],
    ["创建时间", <span key="t" className="font-mono">{formatDateTime(run.createdAt)}</span>],
    ["用时", <span key="d" className="font-mono">{run.startedAt && run.finishedAt ? formatDuration(run.finishedAt.getTime() - run.startedAt.getTime()) : "—"}</span>],
    ["执行节点", <span key="n" className="font-mono">{run.nodeExecCount}</span>],
    ["AI 调用", <span key="a" className="font-mono">{run.aiCallCount}</span>],
  ];
  return (
    <div data-workflow-run={run.id} data-run-status={run.paused ? "PAUSED" : run.status}>
      <header className="flex flex-wrap items-center gap-x-3 gap-y-2 pb-4 pt-6 max-md:pt-4">
        <h1 className="min-w-0 break-words text-[20px] font-semibold tracking-[-0.015em] text-ink max-md:text-[17px]">{run.workflowName}</h1>
        <RunStatus run={run} />
        <span className="flex-1" />
        <RerunButtons run={run} />
        {run.can.cancel && (
          <Button
            variant="danger"
            className="max-md:hidden"
            loading={pending}
            onClick={async () => {
              await act(() => cancelWorkflowRunAction(run.id), { refresh: false });
              await refresh();
            }}
          >
            {!pending && <Square className="size-3" />}
            停止运行
          </Button>
        )}
      </header>
      <dl className="grid grid-cols-2 gap-x-6 gap-y-3 border-y border-line py-3 text-[13px] sm:grid-cols-3 lg:grid-cols-7">
        {facts.map(([label, value]) => (
          <div key={label} className="min-w-0">
            <dt className="text-[12px] text-ink-3">{label}</dt>
            <dd className="mt-0.5 min-w-0 text-ink">{value}</dd>
          </div>
        ))}
      </dl>
      <RelatedRuns run={run} />
      {error && <p className="pt-3 text-[13px] text-tag-red-ink">{error}</p>}
      {run.error && (
        <p role="alert" className="pt-3 text-[13.5px] text-tag-red-ink" data-run-error={run.error}>
          {RUN_ERROR_LABELS[run.error]}
        </p>
      )}
      <UnknownNodes run={run} onResolved={refresh} />
      {!content ? (
        <p className="py-6 text-[13.5px] text-ink-3" data-run-content-hidden>
          只有运行的发起人和运行身份本人可以查看节点的输入和输出。
        </p>
      ) : content.nodes.length === 0 ? (
        <p className="py-6 text-[13.5px] text-ink-3">还没有执行任何节点。</p>
      ) : mobile ? (
        <div className="py-2">
          <RunNodeList content={content} selected={shown?.id ?? null} onSelect={(n) => setPicked(picked === n.id ? null : n.id)} renderSelected={(n) => <RunNodeView runId={run.id} node={n} definition={content.definition} className="border-l border-line py-2 pl-3 ml-3" />} />
        </div>
      ) : (
        <div className="flex">
          <div className="w-72 shrink-0 border-r border-line py-3 pr-3">
            <RunNodeList content={content} selected={shown?.id ?? null} onSelect={(n) => setPicked(n.id)} />
          </div>
          {shown && <RunNodeView key={shown.id} runId={run.id} node={shown} definition={content.definition} className="flex-1 py-4 pl-5" />}
        </div>
      )}
      {run.canReadAudits && <RunAudits key={`${run.status}:${run.recover.unknown.length}:${run.reruns.length}`} runId={run.id} />}
    </div>
  );
}

/** 重跑的来源与由它重跑出来的运行 */
function RelatedRuns({ run }: { run: RunDetail }) {
  if (!run.retryOfId && !run.reruns.length) return null;
  const href = (id: string) => workflowHref(run.workflowId, id);
  const link = "inline-flex items-center gap-2 text-ink-2 underline-offset-2 hover:text-ink hover:underline max-md:min-h-11";
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-1.5 border-b border-line py-2.5 text-[13px]" data-related-runs>
      {run.retryOfId && (
        <Link href={href(run.retryOfId)} className={link} data-retry-of={run.retryOfId}>
          原运行 <span className="font-mono">{run.retryOfId.slice(-8)}</span>
        </Link>
      )}
      {run.reruns.map((r) => (
        <Link key={r.id} href={href(r.id)} className={link} data-rerun={r.id}>
          重跑于 <span className="font-mono">{formatDateTime(r.createdAt)}</span>
          <StatusBadge map={WORKFLOW_RUN_STATUS} value={r.status} />
        </Link>
      ))}
    </div>
  );
}
