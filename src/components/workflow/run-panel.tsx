"use client";

/**
 * 试运行与调试面板的对接位（工单 A7）。编辑器只通过 RunPanelContext 与这里交换数据，
 * A7 替换三个组件的内容即可，不用改编辑器。
 */
import { Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { StatusMeta } from "@/lib/labels";
import type { ValidationIssue, WorkflowDefinition } from "@/lib/workflow/core/types";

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
  /** 按 trial 模式校验出的全部问题，为空才能试运行 */
  issues: readonly ValidationIssue[];
  /** 保存草稿；有问题或冲突时提示用户并返回 false */
  save: () => Promise<boolean>;
  /** 展开底部面板的「试运行」页 */
  openPanel: () => void;
  /** 选中节点并移到视野内；给出 field 时聚焦到该配置项 */
  focusNode: (nodeId: string, field?: string) => void;
  /** 在节点上显示运行状态，传 null 清除 */
  setNodeStatuses: (statuses: NodeStatuses | null) => void;
};

const COMING = "试运行即将开放";

/** 顶部工具栏里的按钮 */
export function RunToolbar({ context }: { context: RunPanelContext }) {
  return context.canEdit ? (
    <span title={COMING}>
      <Button disabled>
        <Play className="size-3.5" />
        试运行
      </Button>
    </span>
  ) : null;
}

/** 底部面板「试运行」页的内容 */
export function RunPanel({ context }: { context: RunPanelContext }) {
  return (
    <p className="px-4 py-3 text-[13px] text-ink-3" data-workflow-run-panel={context.workflowId}>
      {COMING}。开放后，这里会显示每个节点的输入、输出和耗时。
    </p>
  );
}

/** 手机只读页里的入口 */
export function MobileRunEntry({ workflowId }: { workflowId: string }) {
  return (
    <p className="border-t border-line py-3 text-[13px] text-ink-3" data-workflow-run-panel={workflowId}>
      {COMING}。编辑流程请在电脑上打开。
    </p>
  );
}
