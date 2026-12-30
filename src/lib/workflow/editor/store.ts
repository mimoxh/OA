/** 编辑器状态：定义的撤销栈、选中项、已保存的版本。不依赖 React，组件用 useSyncExternalStore 订阅 */
import type { WorkflowDefinition } from "../core/types";
import { commit, createHistory, redo, undo, type History } from "./history";

export type Selection = { nodes: ReadonlySet<string>; edges: ReadonlySet<string> };
export type EditorState = {
  history: History<WorkflowDefinition>;
  selection: Selection;
  /** 服务端现有的草稿；与 history.present 不是同一个对象就是有未保存的改动 */
  saved: WorkflowDefinition;
  revision: number;
};

const NOTHING: Selection = { nodes: new Set(), edges: new Set() };
const sameSet = (a: ReadonlySet<string>, b: ReadonlySet<string>) => a.size === b.size && [...a].every((x) => b.has(x));

export type EditorStore = ReturnType<typeof createEditorStore>;

/** recovered：上次没保存就离开时留下的内容，作为一步可撤销的修改恢复 */
export function createEditorStore({ definition, revision, recovered }: { definition: WorkflowDefinition; revision: number; recovered?: WorkflowDefinition | null }) {
  let state: EditorState = {
    history: recovered ? createHistory(recovered, [definition]) : createHistory(definition),
    selection: NOTHING,
    saved: definition,
    revision,
  };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<EditorState>) => {
    state = { ...state, ...patch };
    listeners.forEach((l) => l());
  };
  /** 去掉已经不存在的选中项 */
  const alive = (selection: Selection, def: WorkflowDefinition): Selection => {
    const nodes = new Set(def.nodes.filter((n) => selection.nodes.has(n.id)).map((n) => n.id));
    const edges = new Set(def.edges.filter((e) => selection.edges.has(e.id)).map((e) => e.id));
    return nodes.size === selection.nodes.size && edges.size === selection.edges.size ? selection : { nodes, edges };
  };
  const apply = (history: History<WorkflowDefinition>, selection = state.selection) => {
    if (history !== state.history || selection !== state.selection) set({ history, selection: alive(selection, history.present) });
  };
  return {
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    get definition() {
      return state.history.present;
    },
    /** 提交一步修改；key 相同的连续修改并为一步，见 history.ts。select 为修改后选中的节点 */
    commit(next: WorkflowDefinition, { key, select }: { key?: string; select?: Iterable<string> } = {}) {
      apply(commit(state.history, next, Date.now(), key), select ? { nodes: new Set(select), edges: new Set() } : undefined);
    },
    undo: () => apply(undo(state.history)),
    redo: () => apply(redo(state.history)),
    select(nodes: Iterable<string>, edges: Iterable<string> = []) {
      const next = alive({ nodes: new Set(nodes), edges: new Set(edges) }, state.history.present);
      if (!sameSet(next.nodes, state.selection.nodes) || !sameSet(next.edges, state.selection.edges)) set({ selection: next });
    },
    markSaved: (saved: WorkflowDefinition, revision: number) => set({ saved, revision }),
  };
}

export const isDirty = (s: EditorState) => s.history.present !== s.saved;
