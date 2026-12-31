"use client";

import { createContext, useContext, useSyncExternalStore } from "react";
import type { ActionCatalog, ValidationIssue, WorkflowNodeType } from "@/lib/workflow/core/types";
import type { Point } from "@/lib/workflow/editor/geometry";
import type { EditorState, EditorStore } from "@/lib/workflow/editor/store";
import type { NodeLabels } from "@/lib/workflow/editor/node-catalog";
import type { EditorOptions } from "@/lib/workflow/definitions-shared";
import type { NodeStatuses } from "../run-panel";

export type EditorCommands = {
  /** 从节点库新建；at 为画布坐标，省略时放在选中节点旁边 */
  add: (type: WorkflowNodeType, at?: Point) => void;
  copy: () => void;
  paste: () => void;
  duplicate: (id?: string) => void;
  remove: (id?: string) => void;
  selectAll: () => void;
  layout: () => void;
  /** 打开「AI 生成」 */
  generate: () => void;
  /** 选中节点并移到视野内；给出 field 时聚焦到该配置项 */
  focusNode: (id: string, field?: string) => void;
  focusIssue: (issue: ValidationIssue) => void;
};

export type EditorContextValue = {
  workflowId: string;
  store: EditorStore;
  canEdit: boolean;
  options: EditorOptions;
  /** 由 options.actions 得到，供校验与变量推断 */
  catalog: ActionCatalog;
  labels: NodeLabels;
  /** 拦截保存的问题 */
  issues: readonly ValidationIssue[];
  /** 每个节点、连线拦截保存的问题数，键为 id */
  errors: ReadonlyMap<string, number>;
  statuses: NodeStatuses | null;
  canPaste: boolean;
  commands: EditorCommands;
};

export const EditorContext = createContext<EditorContextValue | null>(null);

export function useEditor(): EditorContextValue {
  const value = useContext(EditorContext);
  if (!value) throw new Error("useEditor 只能在工作流编辑器内使用");
  return value;
}

/** 订阅编辑器状态的一部分；selector 要返回状态里现成的值，不要每次新建对象 */
export function useStoreState<T>(store: EditorStore, selector: (s: EditorState) => T): T {
  const snapshot = () => selector(store.getState());
  return useSyncExternalStore(store.subscribe, snapshot, snapshot);
}
export const useEditorState = <T,>(selector: (s: EditorState) => T): T => useStoreState(useEditor().store, selector);
export const useDefinition = () => useEditorState((s) => s.history.present);
export const useSelection = () => useEditorState((s) => s.selection);
