"use client";

import { memo, useEffect } from "react";
import { CircleAlert, MoveDiagonal2 } from "lucide-react";
import { Handle, NodeResizeControl, Position, useUpdateNodeInternals, type Node, type NodeProps } from "@xyflow/react";
import { Badge } from "@/components/ui/badge";
import type { StatusMeta } from "@/lib/labels";
import type { WorkflowNode } from "@/lib/workflow/core/types";
import { BRANCH_ROW, LOOP_HEADER, LOOP_MIN, NODE_HEIGHT } from "@/lib/workflow/editor/geometry";
import { nodeTitle } from "@/lib/workflow/editor/node-catalog";
import { nextSteps } from "@/lib/workflow/editor/operations";
import { NodeIcon } from "../node-icon";

export type FlowNode = Node<{ node: WorkflowNode; summary: string; errors: number; status: StatusMeta | null; canEdit: boolean }, "step" | "loop">;

const EMPTY = { schemaVersion: 1 as const, nodes: [], edges: [] };

function Status({ errors, status }: Pick<FlowNode["data"], "errors" | "status">) {
  if (!errors && !status) return null;
  return (
    <span className="absolute -top-2.5 right-2 flex items-center gap-2 rounded-full border border-line bg-canvas px-2 py-1">
      {status && (
        <Badge color={status.color} className="text-[11px]">
          {status.label}
        </Badge>
      )}
      {errors > 0 && (
        <span className="flex items-center gap-1 text-[11px] font-medium leading-none text-tag-red-ink">
          <CircleAlert className="size-3" aria-hidden />
          <span>
            <span className="font-mono">{errors}</span> 处问题
          </span>
        </span>
      )}
    </span>
  );
}

/** 出入口的位置或个数变了要通知画布，否则连线停在旧位置 */
function useHandlesChanged(id: string, key: string) {
  const update = useUpdateNodeInternals();
  useEffect(() => update(id), [id, key, update]);
}

const StepNode = memo(function StepNode({ id, data }: NodeProps<FlowNode>) {
  const { node, summary, errors, status, canEdit } = data;
  const outlets = node.type === "condition" ? nextSteps(EMPTY, node) : [];
  useHandlesChanged(id, outlets.map((o) => o.outlet).join());
  return (
    <div className="oa-wf-node" data-kind={node.type} data-invalid={errors ? "" : undefined}>
      {node.type !== "start" && <Handle type="target" position={Position.Left} isConnectable={canEdit} style={{ top: NODE_HEIGHT / 2 }} />}
      <div className="flex items-center gap-2.5 px-3" style={{ height: NODE_HEIGHT - 2 }}>
        <span className="flex size-7 shrink-0 items-center justify-center rounded-[7px] bg-sunken text-ink-2">
          <NodeIcon type={node.type} className="size-3.5" />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[13px] font-medium leading-tight">{nodeTitle(node)}</span>
          <span className="mt-0.5 block truncate text-[11.5px] leading-tight text-ink-3">{summary}</span>
        </span>
      </div>
      {outlets.map(({ outlet, label }, i) => (
        <div key={outlet} className="relative flex items-center justify-end border-t border-line px-3 text-[12px] text-ink-2" style={{ height: BRANCH_ROW }}>
          <span className="truncate">{label}</span>
          <Handle id={outlet!} type="source" position={Position.Right} isConnectable={canEdit} aria-label={`分支 ${label} 的出口`} data-outlet={i} />
        </div>
      ))}
      {!outlets.length && node.type !== "end" && <Handle type="source" position={Position.Right} isConnectable={canEdit} />}
      <Status errors={errors} status={status} />
    </div>
  );
});

const LoopNode = memo(function LoopNode({ id, data, selected, width, height }: NodeProps<FlowNode>) {
  const { node, summary, errors, status, canEdit } = data;
  useHandlesChanged(id, `${width}x${height}`);
  return (
    <div className="oa-wf-node" data-kind="loop" data-invalid={errors ? "" : undefined}>
      <Handle type="target" position={Position.Left} isConnectable={canEdit} />
      <div className="flex items-center gap-2 px-3.5" style={{ height: LOOP_HEADER }}>
        <NodeIcon type="loop" className="size-3.5 shrink-0 text-ink-2" />
        <span className="shrink-0 text-[13px] font-medium">{nodeTitle(node)}</span>
        <span className="truncate text-[11.5px] text-ink-3">{summary}</span>
      </div>
      <Handle type="source" position={Position.Right} isConnectable={canEdit} />
      <Status errors={errors} status={status} />
      {canEdit && selected && (
        <NodeResizeControl position="bottom-right" minWidth={LOOP_MIN.width} minHeight={LOOP_MIN.height}>
          <MoveDiagonal2 className="size-3.5" aria-hidden />
        </NodeResizeControl>
      )}
    </div>
  );
});

export const nodeTypes = { step: StepNode, loop: LoopNode };
