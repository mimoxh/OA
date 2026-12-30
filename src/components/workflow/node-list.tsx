"use client";

import type { KeyboardEvent } from "react";
import { Copy, Trash2 } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { WorkflowDefinition } from "@/lib/workflow/core/types";
import { readingOrder } from "@/lib/workflow/editor/layout";
import { nodeKind, nodeSummary, nodeTitle } from "@/lib/workflow/editor/node-catalog";
import { nextSteps } from "@/lib/workflow/editor/operations";
import { NodeIcon } from "./node-icon";

type Editing = {
  selected: ReadonlySet<string>;
  /** 每个节点拦截保存的问题数 */
  errors: ReadonlyMap<string, number>;
  onSelect: (id: string) => void;
  /** 只读时不传 */
  onDuplicate?: (id: string) => void;
  onRemove?: (id: string) => void;
};

/** 上下方向键在各行之间移动焦点 */
function moveFocus(e: KeyboardEvent<HTMLOListElement>) {
  const step = e.key === "ArrowDown" ? 1 : e.key === "ArrowUp" ? -1 : 0;
  if (!step) return;
  const rows = [...e.currentTarget.querySelectorAll<HTMLElement>("[data-node-row]")];
  const current = rows.findIndex((r) => r.parentElement!.contains(document.activeElement));
  e.preventDefault();
  rows[Math.min(rows.length - 1, Math.max(0, current + step))]?.focus();
}

/** 与画布等价的节点列表：按执行先后排列，循环体缩进。手机上只读，编辑器里可以选中、复制、删除 */
export function NodeList({ definition, actionLabel, editing }: { definition: WorkflowDefinition; actionLabel: (key: string) => string; editing?: Editing }) {
  const names = new Map(definition.nodes.map((n) => [n.id, nodeTitle(n)]));
  return (
    <ol className="divide-y divide-line" aria-label="节点列表" data-workflow-node-list onKeyDown={editing && moveFocus}>
      {readingOrder(definition).map(({ node, depth }) => {
        const title = nodeTitle(node);
        const errors = editing?.errors.get(node.id) ?? 0;
        const selected = !!editing?.selected.has(node.id);
        const steps = nextSteps(definition, node).filter((s) => s.edges.length);
        const body = (
          <>
            <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-[7px] border border-line bg-panel-soft text-ink-2">
              <NodeIcon type={node.type} className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1">
              <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
                <span className="min-w-0 break-words text-[14px] font-medium text-ink">{title}</span>
                {title !== nodeKind(node.type).label && <span className="text-[12.5px] text-ink-3">{nodeKind(node.type).label}</span>}
                <span className="min-w-0 break-all font-mono text-[12px] text-ink-3">{node.id}</span>
                {errors > 0 && (
                  <span className="inline-flex items-center gap-1.5 text-[12.5px] text-tag-red-ink">
                    <Dot color="red" />
                    <span className="font-mono">{errors}</span> 处问题
                  </span>
                )}
              </span>
              <span className="mt-0.5 line-clamp-2 break-words text-[13px] text-ink-2">{nodeSummary(node, actionLabel)}</span>
              {steps.map((s) => (
                <span key={s.outlet ?? ""} className="mt-0.5 block break-words text-[12.5px] text-ink-3">
                  {s.label ? `${s.label} → ` : "下一步 → "}
                  {s.edges.map((e) => names.get(e.target) ?? e.target).join("、")}
                </span>
              ))}
            </span>
          </>
        );
        return (
          <li key={node.id} className="flex items-start gap-1" style={{ paddingLeft: depth * 20 }}>
            {editing ? (
              <button
                type="button"
                data-node-row={node.id}
                aria-pressed={selected}
                onClick={() => editing.onSelect(node.id)}
                className={cn("oa-row-hover flex min-w-0 flex-1 items-start gap-3 rounded-[7px] px-2.5 py-2.5 text-left focus-visible:outline-2 focus-visible:outline-ink/35", selected && "bg-active")}
              >
                {body}
              </button>
            ) : (
              <div className="flex min-w-0 flex-1 items-start gap-3 py-2.5">{body}</div>
            )}
            {editing?.onDuplicate && node.type !== "start" && (
              <IconButton className="mt-2.5" title={`复制 ${title}`} aria-label={`复制 ${title}`} onClick={() => editing.onDuplicate!(node.id)}>
                <Copy className="size-3.5" />
              </IconButton>
            )}
            {editing?.onRemove && (
              <IconButton className="mt-2.5" title={`删除 ${title}`} aria-label={`删除 ${title}`} onClick={() => editing.onRemove!(node.id)}>
                <Trash2 className="size-3.5" />
              </IconButton>
            )}
          </li>
        );
      })}
    </ol>
  );
}
