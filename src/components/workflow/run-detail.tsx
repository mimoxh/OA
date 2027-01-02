"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Loader2 } from "lucide-react";
import { loadWorkflowRunNodeAction } from "@/app/(app)/workflows/actions";
import { Dot, StatusBadge } from "@/components/ui/badge";
import { cn } from "@/lib/utils";
import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import { RUN_PAUSED, WORKFLOW_NODE_STATUS, WORKFLOW_RUN_STATUS, type RunDetail, type RunNodeDetail, type RunNodeItem } from "@/lib/workflow/definitions-shared";
import { nodeKindOf, nodeTitle } from "@/lib/workflow/editor/node-catalog";
import { RUN_ERROR_LABELS } from "@/lib/workflow/run-errors";
import { NodeIcon } from "./node-icon";

export const formatDuration = (ms: number) => (ms < 1000 ? `${ms} ms` : ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`);

export function RunStatus({ run }: { run: Pick<RunDetail, "status" | "paused"> }) {
  return run.paused ? <StatusBadge map={{ WAITING: RUN_PAUSED }} value="WAITING" /> : <StatusBadge map={WORKFLOW_RUN_STATUS} value={run.status} />;
}

/** "0.2" → 第 1.3 轮 */
export const roundOf = (iterationKey: string) =>
  iterationKey
    .split(".")
    .map((i) => Number(i) + 1)
    .join(".");

const titleOf = (definition: WorkflowDefinition | null, nodeId: string) => {
  const node = definition?.nodes.find((n) => n.id === nodeId);
  return node ? nodeTitle(node) : nodeId;
};

/** 按执行先后列出节点；renderSelected 在选中的一行下面展开内容（手机） */
export function RunNodeList({ content, selected, onSelect, renderSelected }: { content: NonNullable<RunDetail["content"]>; selected: string | null; onSelect: (node: RunNodeItem) => void; renderSelected?: (node: RunNodeItem) => ReactNode }) {
  return (
    <ol aria-label="节点执行" data-workflow-run-nodes>
      {content.nodes.map((n) => {
        const status = WORKFLOW_NODE_STATUS[n.status] ?? { label: n.status, color: "gray" };
        const active = selected === n.id;
        const node = content.definition?.nodes.find((x) => x.id === n.nodeId);
        return (
          <li key={n.id}>
            <button
              type="button"
              data-run-node={`${n.nodeId}${n.iterationKey && `@${n.iterationKey}`}`}
              data-status={n.status}
              aria-pressed={active}
              onClick={() => onSelect(n)}
              style={{ paddingLeft: 10 + (n.iterationKey ? n.iterationKey.split(".").length * 14 : 0) }}
              className={cn("oa-row-hover flex w-full items-center gap-2 rounded-[7px] py-1.5 pr-2.5 text-left text-[13px] focus-visible:outline-2 focus-visible:outline-ink/35 max-md:min-h-11", active && "bg-active")}
            >
              <Dot color={status.color} />
              {node && <NodeIcon kind={nodeKindOf(node)} className="size-3.5 shrink-0 text-ink-3" />}
              <span className="min-w-0 flex-1 truncate text-ink">
                {node ? nodeTitle(node) : n.nodeId}
                {n.iterationKey && (
                  <span className="ml-1.5 text-[12px] text-ink-3">
                    第 <span className="font-mono">{roundOf(n.iterationKey)}</span> 轮
                  </span>
                )}
              </span>
              {n.carried && <span className="shrink-0 text-[12px] text-ink-3">沿用</span>}
              <span className={cn("shrink-0 text-[12px] text-ink-3", n.status === "SUCCEEDED" && n.durationMs !== null && "font-mono")}>{n.status === "SUCCEEDED" && n.durationMs !== null ? formatDuration(n.durationMs) : status.label}</span>
            </button>
            {active && renderSelected?.(n)}
          </li>
        );
      })}
    </ol>
  );
}

/** 一个节点的输入、输出与变量快照。节点状态变化后重新读取 */
export function RunNodeView({ runId, node, definition, className }: { runId: string; node: RunNodeItem; definition: WorkflowDefinition | null; className?: string }) {
  const key = `${node.id}:${node.status}`;
  const [loaded, setLoaded] = useState<{ key: string; data: RunNodeDetail | null; error: string | null } | null>(null);
  useEffect(() => {
    let live = true;
    void loadWorkflowRunNodeAction({ runId, nodeRunId: node.id })
      .catch(() => ({ ok: false as const, error: "网络错误，请重新选择节点" }))
      .then((r) => live && setLoaded({ key, data: r.ok ? r.data : null, error: r.ok ? null : r.error }));
    return () => {
      live = false;
    };
  }, [runId, node.id, key]);
  // 同一节点状态变化时先留着旧内容，免得闪一下
  const data = loaded?.data?.id === node.id ? loaded.data : null;
  const error = loaded?.key === key ? loaded.error : null;

  return (
    <div className={cn("min-w-0", className)} data-run-node-view={node.nodeId}>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px]">
        <h3 className="min-w-0 break-words font-medium text-ink">{titleOf(definition, node.nodeId)}</h3>
        <StatusBadge map={WORKFLOW_NODE_STATUS} value={node.status} />
        {node.durationMs !== null && <span className="font-mono text-[12.5px] text-ink-3">{formatDuration(node.durationMs)}</span>}
        {node.attempt > 1 && (
          <span className="text-[12.5px] text-ink-3">
            第 <span className="font-mono">{node.attempt}</span> 次执行
          </span>
        )}
        {node.carried && <span className="text-[12.5px] text-ink-3">沿用原运行的结果，这次没有执行</span>}
        {data?.ai && <AiUsageLine ai={data.ai} />}
      </div>
      {node.error && (
        <p role="alert" className="mt-1.5 break-words text-[13px] text-tag-red-ink" data-run-node-error={node.error.code}>
          {RUN_ERROR_LABELS[node.error.code]}
          {node.error.message !== RUN_ERROR_LABELS[node.error.code] && `：${node.error.message}`}
        </p>
      )}
      {error ? (
        <p className="mt-2 text-[13px] text-tag-red-ink">{error}</p>
      ) : !data ? (
        <Loader2 className="mt-3 size-4 animate-spin text-ink-3" aria-label="正在读取" />
      ) : data.expired ? (
        <p className="mt-2 text-[13px] text-ink-3">输入和输出已超过保留期。</p>
      ) : (
        <div className="mt-2 grid gap-x-5 gap-y-3 md:grid-cols-3">
          <Column title="输入">{node.startedAt ? <Json value={data.input} /> : <None />}</Column>
          <Column title="输出">{node.status === "SUCCEEDED" || node.status === "REJECTED" ? <Json value={data.output} /> : <None />}</Column>
          <Column title="变量快照">
            {data.variables.length ? (
              <dl className="space-y-2">
                {data.variables.map((v) => (
                  <div key={v.name}>
                    <dt className="break-all font-mono text-[12px] text-ink-3">{v.name}</dt>
                    <dd>
                      <Json value={v.value} />
                    </dd>
                  </div>
                ))}
              </dl>
            ) : (
              <None />
            )}
          </Column>
        </div>
      )}
    </div>
  );
}

function AiUsageLine({ ai }: { ai: NonNullable<RunNodeDetail["ai"]> }) {
  const count = (n: number | null | undefined) => (n === null || n === undefined ? "未知" : <span className="font-mono">{n}</span>);
  return (
    <span className="min-w-0 break-words text-[12.5px] text-ink-3" data-run-node-ai>
      {ai.agent ?? `模型服务 ${ai.provider}`} · <span className="break-all font-mono">{ai.model}</span> · 调用 <span className="font-mono">{ai.calls}</span> 次 · 用量{" "}
      {ai.usage ? (
        <>
          输入 {count(ai.usage.inputTokens)}、输出 {count(ai.usage.outputTokens)}
        </>
      ) : (
        "未知"
      )}
    </span>
  );
}

const None = () => <p className="text-[13px] text-ink-3">没有内容</p>;

function Column({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="min-w-0">
      <h4 className="mb-1 text-[12px] font-medium text-ink-3">{title}</h4>
      {children}
    </section>
  );
}

/** 长文本按原样换行显示，不撑宽页面 */
const Json = ({ value }: { value: unknown }) => <pre className="whitespace-pre-wrap break-all font-mono text-[12.5px] leading-relaxed text-ink-2">{JSON.stringify(value, null, 2)}</pre>;
