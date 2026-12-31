"use client";

import type { ReactNode } from "react";
import { Badge } from "@/components/ui/badge";
import type { DefinitionDiff } from "@/lib/workflow/core/patch";
import type { WorkflowDefinition, WorkflowEdge, WorkflowNode } from "@/lib/workflow/core/types";
import { nodeKind, nodeSummary, nodeTitle, outletsOf, type NodeLabels } from "@/lib/workflow/editor/node-catalog";

const KIND = { added: { label: "新增", color: "green" }, updated: { label: "修改", color: "yellow" }, removed: { label: "删除", color: "red" } } as const;

const show = (value: unknown) => (value === undefined || value === "" ? "（空）" : typeof value === "string" ? value : JSON.stringify(value, null, 1));

function Row({ kind, children }: { kind: keyof typeof KIND; children: ReactNode }) {
  return (
    <li className="flex items-baseline gap-3 py-2 text-[13px]" data-patch-row={kind}>
      <Badge color={KIND[kind].color} className="shrink-0">
        {KIND[kind].label}
      </Badge>
      <div className="min-w-0 flex-1 text-ink-2 [overflow-wrap:anywhere]">{children}</div>
    </li>
  );
}

function NodeName({ node }: { node: WorkflowNode }) {
  const [title, kind] = [nodeTitle(node), nodeKind(node.type).label];
  return (
    <span className="flex flex-wrap items-baseline gap-x-2">
      <span className="font-medium text-ink">{title}</span>
      {title !== kind && <span className="text-[12.5px] text-ink-3">{kind}</span>}
      <span className="font-mono text-[12px] text-ink-3">{node.id}</span>
    </span>
  );
}

/** 补丁的差异：新增、修改、删除的节点与连线。修改的节点逐个字段列出前后内容 */
export function PatchPreview({ before, after, diff, labels }: { before: WorkflowDefinition; after: WorkflowDefinition; diff: DefinitionDiff; labels: NodeLabels }) {
  const edge = (def: WorkflowDefinition, e: WorkflowEdge) => {
    const [source, target] = [e.source, e.target].map((id) => def.nodes.find((n) => n.id === id));
    const exit = source && outletsOf(source).find((o) => o.id === (e.sourceHandle ?? null))?.label;
    return `连线 ${source ? nodeTitle(source) : e.source}${exit ? `（${exit}）` : ""} → ${target ? nodeTitle(target) : e.target}`;
  };
  return (
    <section aria-label="修改预览" data-generate-result="patch">
      <p className="border-b border-line pb-2 text-[13px] text-ink-2">
        其余 <span className="font-mono">{diff.unchanged}</span> 个节点保持不变。确认后才会改动画布，可以撤销。
      </p>
      <ul className="divide-y divide-line">
        {diff.added.map((n) => (
          <Row key={n.id} kind="added">
            <NodeName node={n} />
            <span className="line-clamp-3">{nodeSummary(n, labels)}</span>
          </Row>
        ))}
        {diff.updated.map(({ after: n, fields }) => (
          <Row key={n.id} kind="updated">
            <NodeName node={n} />
            {fields.map((f) => (
              <dl key={f.field} className="mt-1.5 grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-0.5" data-patch-field={f.field}>
                <dt className="col-span-2 font-mono text-[12px] text-ink-3">{f.field}</dt>
                <dt className="text-ink-3">原来</dt>
                <dd className="max-h-32 overflow-y-auto whitespace-pre-wrap text-ink-3">{show(f.before)}</dd>
                <dt className="text-ink-3">改为</dt>
                <dd className="max-h-32 overflow-y-auto whitespace-pre-wrap text-ink">{show(f.after)}</dd>
              </dl>
            ))}
          </Row>
        ))}
        {diff.removed.map((n) => (
          <Row key={n.id} kind="removed">
            <NodeName node={n} />
          </Row>
        ))}
        {diff.addedEdges.map((e) => (
          <Row key={`+${e.id}`} kind="added">
            {edge(after, e)}
          </Row>
        ))}
        {diff.removedEdges.map((e) => (
          <Row key={`-${e.id}`} kind="removed">
            {edge(before, e)}
          </Row>
        ))}
      </ul>
    </section>
  );
}
