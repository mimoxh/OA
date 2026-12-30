"use client";

import { ChevronDown, ChevronUp } from "lucide-react";
import { Dot } from "@/components/ui/badge";
import { IconButton } from "@/components/ui/button";
import { SegmentedControl } from "@/components/ui/tabs";
import type { ValidationIssue } from "@/lib/workflow/core/types";
import { nodeTitle } from "@/lib/workflow/editor/node-catalog";
import { RunPanel, type RunPanelContext } from "../run-panel";
import { useDefinition, useEditor } from "./context";

export type PanelTab = "run" | "issues";

/** 底部面板：试运行（A7 对接）与问题列表 */
export function BottomPanel({ tab, open, onTab, onOpen, blocking, pending, run }: { tab: PanelTab; open: boolean; onTab: (t: PanelTab) => void; onOpen: (open: boolean) => void; blocking: readonly ValidationIssue[]; pending: readonly ValidationIssue[]; run: RunPanelContext }) {
  return (
    <section aria-label="试运行与问题" className="flex shrink-0 flex-col border-t border-line-chrome bg-canvas" data-workflow-bottom-panel>
      <div className="flex h-11 shrink-0 items-center gap-2 px-3">
        <SegmentedControl<PanelTab>
          ariaLabel="底部面板"
          options={[
            { value: "run", label: "试运行" },
            { value: "issues", label: "问题", count: blocking.length + pending.length },
          ]}
          value={tab}
          onChange={(t) => {
            onTab(t);
            onOpen(true);
          }}
        />
        <span className="flex-1" />
        <IconButton title={open ? "收起" : "展开"} aria-label={open ? "收起底部面板" : "展开底部面板"} aria-expanded={open} onClick={() => onOpen(!open)}>
          {open ? <ChevronDown className="size-4" /> : <ChevronUp className="size-4" />}
        </IconButton>
      </div>
      {open && <div className="h-52 overflow-y-auto border-t border-line">{tab === "run" ? <RunPanel context={run} /> : <Issues blocking={blocking} pending={pending} />}</div>}
    </section>
  );
}

function Issues({ blocking, pending }: { blocking: readonly ValidationIssue[]; pending: readonly ValidationIssue[] }) {
  const { commands } = useEditor();
  const definition = useDefinition();
  const nodes = new Map(definition.nodes.map((n) => [n.id, n]));
  const where = (i: ValidationIssue) => {
    const node = i.nodeId ? nodes.get(i.nodeId) : undefined;
    return node ? nodeTitle(node) : i.edgeId ? "连线" : "整个流程";
  };
  if (!blocking.length && !pending.length) return <p className="px-4 py-3 text-[13px] text-ink-3">没有问题。</p>;
  return (
    <ul className="px-2 py-1.5">
      {[...blocking.map((issue) => ({ issue, stops: true })), ...pending.map((issue) => ({ issue, stops: false }))].map(({ issue, stops }, n) => (
        <li key={n}>
          <button
            type="button"
            data-issue={`${issue.nodeId ?? issue.edgeId ?? ""}|${issue.field ?? ""}|${issue.code}`}
            onClick={() => commands.focusIssue(issue)}
            className="oa-row-hover flex w-full items-baseline gap-2.5 rounded-[7px] px-2 py-1.5 text-left text-[13px] focus-visible:outline-2 focus-visible:outline-ink/35"
          >
            <Dot color={stops ? "red" : "yellow"} />
            <span className="shrink-0 font-medium text-ink">{where(issue)}</span>
            <span className="min-w-0 flex-1 break-words text-ink-2">{issue.message}</span>
            <span className="shrink-0 text-[12.5px] text-ink-3">{stops ? "修正后才能保存" : "试运行前补齐"}</span>
          </button>
        </li>
      ))}
    </ul>
  );
}
