"use client";

import Link from "next/link";
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import { ReactFlowProvider, useReactFlow } from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import "./canvas.css";
import { CloudUpload, History, Send, Users, Zap } from "lucide-react";
import { toast } from "sonner";
import { saveWorkflowDraftAction } from "@/app/(app)/studio/workflows/actions";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { ConfirmButton } from "@/components/ui/common";
import { Dialog } from "@/components/ui/dialog";
import { SegmentedControl } from "@/components/ui/tabs";
import { useAction } from "@/components/ui/use-action";
import { parseDefinitionJson } from "@/lib/workflow/core/schema";
import type { ActionCatalog, ValidationIssue, WorkflowDefinition } from "@/lib/workflow/core/types";
import { validateDefinition } from "@/lib/workflow/core/validate";
import { WORKFLOW_STATUS } from "@/lib/workflow/definitions-shared";
import { GRID, absoluteRect, indexNodes } from "@/lib/workflow/editor/geometry";
import { autoLayout } from "@/lib/workflow/editor/layout";
import { nodeLabels } from "@/lib/workflow/editor/node-catalog";
import { addNode, addProblem, copyNodes, loopAt, outermost, pasteNodes, removeElements } from "@/lib/workflow/editor/operations";
import { createEditorStore, isDirty } from "@/lib/workflow/editor/store";
import { NodeList } from "../node-list";
import { PublishDialog } from "../publish-dialog";
import { PublishedRunButton } from "../published-run-button";
import { RunProvider, RunToolbar, type NodeStatuses, type RunPanelContext } from "../run-panel";
import { VersionHistoryDrawer } from "../version-history-drawer";
import type { WorkflowEditorProps } from "../workflow-editor";
import { WorkflowMembersDrawer } from "../workflow-members-drawer";
import { WorkflowTriggersDrawer } from "../workflow-triggers-drawer";
import { BottomPanel, type PanelTab } from "./bottom-panel";
import { WorkflowCanvas } from "./canvas";
import { EditorContext, useStoreState, type EditorCommands, type EditorContextValue } from "./context";
import { GenerateDialog } from "./generate-dialog";
import { Inspector } from "./inspector";
import { NodeLibrary } from "./library";
import { FIT_VIEW } from "./toolbar";

/** 剪贴板与没保存的改动放在本标签页里：刷新、切换页面后还在，关掉标签页就清掉 */
const CLIPBOARD_KEY = "oa.workflow-clipboard";
const recoveryKey = (id: string) => `oa.workflow-draft.${id}`;

function readStored(key: string): string | null {
  try {
    return sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function writeStored(key: string, value: string | null) {
  try {
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
  } catch {
    // 存不下（超出配额或被禁用）时只是少了恢复，不影响编辑
  }
}

function readDefinition(text: string | null): WorkflowDefinition | null {
  const parsed = text ? parseDefinitionJson(text) : null;
  return parsed?.ok ? parsed.definition : null;
}

/** 修订号一致才恢复：别人保存过之后，旧内容不能盖上去 */
function readRecovery(id: string, revision: number): WorkflowDefinition | null {
  const stored = readStored(recoveryKey(id));
  const split = stored?.indexOf(":") ?? -1;
  return stored && Number(stored.slice(0, split)) === revision ? readDefinition(stored.slice(split + 1)) : null;
}

const issueKey = (i: ValidationIssue) => [i.code, i.nodeId, i.edgeId, i.field, i.message].join("|");

export default function WorkflowEditorCanvas(props: WorkflowEditorProps) {
  return (
    <ReactFlowProvider>
      <Editor {...props} />
    </ReactFlowProvider>
  );
}

function Editor({ workflow, definition: initial, draftRevision, canEdit, options }: WorkflowEditorProps) {
  const { id: workflowId, name, canPublish, publishedVersion, pendingVersion } = workflow;
  const [{ store, recovered }] = useState(() => {
    const recovered = canEdit ? readRecovery(workflowId, draftRevision) : null;
    return { store: createEditorStore({ definition: initial, revision: draftRevision, recovered }), recovered: !!recovered };
  });
  const definition = useStoreState(store, (s) => s.history.present);
  const selection = useStoreState(store, (s) => s.selection);
  const revision = useStoreState(store, (s) => s.revision);
  const dirty = useStoreState(store, isDirty);
  const { run, pending: saving } = useAction();
  const flow = useReactFlow();
  const root = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<"canvas" | "list">("canvas");
  const [panel, setPanel] = useState<{ tab: PanelTab; open: boolean }>({ tab: "issues", open: false });
  const [conflict, setConflict] = useState(false);
  const [membersOpen, setMembersOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [triggersOpen, setTriggersOpen] = useState(false);
  const [generating, setGenerating] = useState(false);
  /** 正在送审的草稿修订号 */
  const [publishing, setPublishing] = useState<number | null>(null);
  const [statuses, setNodeStatuses] = useState<NodeStatuses | null>(null);
  const [canPaste, setCanPaste] = useState(() => !!readStored(CLIPBOARD_KEY));

  const catalog = useMemo((): ActionCatalog => new Map(options.actions.map((a) => [a.key, { effect: a.effect, inputs: a.params }])), [options]);
  const labels = useMemo(() => nodeLabels(options), [options]);

  // 拖动时每帧都有新定义，校验让位给绘制
  const checked = useDeferredValue(definition);
  const { issues, errors, pendingIssues } = useMemo(() => {
    const issues = validateDefinition(checked, { mode: "draft" }).issues;
    const trialIssues = validateDefinition(checked, { mode: "trial", actions: catalog }).issues;
    const errors = new Map<string, number>();
    for (const id of issues.flatMap((i) => i.nodeId ?? i.edgeId ?? [])) errors.set(id, (errors.get(id) ?? 0) + 1);
    const blocking = new Set(issues.map(issueKey));
    return { issues, errors, pendingIssues: trialIssues.filter((i) => !blocking.has(issueKey(i))) };
  }, [checked, catalog]);

  const commands = useMemo((): EditorCommands => {
    const selected = () => store.getState().selection;
    /** 不在视野里才移动画布 */
    const reveal = (id: string) => {
      const node = store.definition.nodes.find((n) => n.id === id);
      const box = root.current?.querySelector("[data-workflow-canvas]")?.getBoundingClientRect();
      if (!node || !box) return;
      const r = absoluteRect(indexNodes(store.definition), node);
      const [a, b] = [flow.flowToScreenPosition(r), flow.flowToScreenPosition({ x: r.x + r.width, y: r.y + r.height })];
      if (a.x < box.left || a.y < box.top || b.x > box.right || b.y > box.bottom) void flow.setCenter(r.x + r.width / 2, r.y + r.height / 2, { zoom: flow.getZoom() });
    };
    const focusNode = (id: string, field?: string) => {
      store.select([id]);
      // 等右侧面板换成这个节点
      requestAnimationFrame(() => {
        reveal(id);
        if (!field) return;
        const inputs = [...(root.current?.querySelectorAll<HTMLElement>("[data-workflow-inspector] [data-wf-field]") ?? [])];
        // 没有完全对应的输入框时，退到包含它的那一组
        const exact = inputs.find((el) => el.dataset.wfField === field) ?? inputs.filter((el) => field.startsWith(`${el.dataset.wfField}.`)).pop();
        exact?.scrollIntoView({ block: "center" });
        exact?.focus({ preventScroll: true });
      });
    };
    const paste = (clip: WorkflowDefinition, parentId: string | null) => {
      const { def, ids } = pasteNodes(store.definition, clip, GRID * 4, parentId);
      store.commit(def, { select: ids });
      if (ids[0]) reveal(ids[0]);
    };
    /** 选中的节点都在同一个循环里时粘贴到那里 */
    const targetParent = () => {
      const parents = new Set(outermost(store.definition, selected().nodes).map((n) => n.parentId ?? null));
      return parents.size === 1 ? [...parents][0] : null;
    };
    return {
      add(type, at) {
        const def = store.definition;
        const problem = addProblem(def, type);
        if (problem) return void toast.info(problem);
        const chosen = selected().nodes;
        const added = addNode(def, type, at ? { at, parentId: loopAt(def, at) } : { near: chosen.size === 1 ? [...chosen][0] : null });
        store.commit(added.def, { select: [added.id] });
        reveal(added.id);
      },
      copy() {
        const clip = copyNodes(store.definition, selected().nodes);
        if (!clip) return void toast.info("没有可以复制的节点");
        writeStored(CLIPBOARD_KEY, JSON.stringify(clip));
        setCanPaste(true);
      },
      paste() {
        const clip = readDefinition(readStored(CLIPBOARD_KEY));
        if (clip) paste(clip, targetParent());
      },
      duplicate(id) {
        const clip = copyNodes(store.definition, id ? [id] : selected().nodes);
        if (!clip) return void toast.info("没有可以复制的节点");
        const parentId = id ? (store.definition.nodes.find((n) => n.id === id)?.parentId ?? null) : targetParent();
        paste(clip, parentId);
      },
      remove(id) {
        const { nodes, edges } = selected();
        const hadFocus = root.current?.contains(document.activeElement);
        store.commit(id ? removeElements(store.definition, [id]) : removeElements(store.definition, nodes, edges));
        // 被删的元素带走了焦点，收回到编辑器里，键盘用户接着操作
        if (hadFocus) requestAnimationFrame(() => document.activeElement === document.body && root.current?.focus({ preventScroll: true }));
      },
      selectAll: () => store.select(store.definition.nodes.map((n) => n.id), store.definition.edges.map((e) => e.id)),
      layout() {
        store.commit(autoLayout(store.definition));
        // 等画布画完新位置再缩放
        requestAnimationFrame(() => void flow.fitView(FIT_VIEW));
      },
      generate: () => setGenerating(true),
      focusNode,
      focusIssue(issue) {
        if (issue.nodeId) focusNode(issue.nodeId, issue.field);
        else if (issue.edgeId) store.select([], [issue.edgeId]);
      },
    };
  }, [store, flow]);

  const save = useCallback(async (): Promise<number | null> => {
    const { history, revision: baseRevision } = store.getState();
    const current = history.present;
    const found = validateDefinition(current, { mode: "draft" }).issues;
    if (found.length) {
      toast.error(`有 ${found.length} 处问题，草稿没有保存`);
      setPanel({ tab: "issues", open: true });
      commands.focusIssue(found[0]);
      return null;
    }
    const r = await run(() => saveWorkflowDraftAction({ workflowId, definition: current, baseRevision }), { success: "草稿已保存", refresh: false });
    if (r.ok) store.markSaved(current, r.data.draftRevision);
    else if (r.code === "draft_conflict") setConflict(true);
    return r.ok ? r.data.draftRevision : null;
  }, [store, commands, run, workflowId]);

  /** 送审的是服务端草稿：先补齐问题，再把画布上的改动存下来 */
  const openPublish = async () => {
    const issues = validateDefinition(store.definition, { mode: "publish", actions: catalog }).issues;
    if (issues.length) {
      toast.error(`还有 ${issues.length} 处没有填好，补齐后才能提交发布`);
      setPanel({ tab: "issues", open: true });
      return commands.focusIssue(issues[0]);
    }
    setPublishing(isDirty(store.getState()) ? await save() : revision);
  };

  useEffect(() => {
    if (recovered) toast.info("已恢复上次没有保存的改动，不需要的话可以撤销", { id: `workflow-recovered-${workflowId}` });
  }, [recovered, workflowId]);

  // 没保存的改动留一份在本标签页，误关页面或点到别处还能找回来
  useEffect(() => {
    if (!canEdit) return;
    const keep = () => {
      const s = store.getState();
      writeStored(recoveryKey(workflowId), isDirty(s) ? `${s.revision}:${JSON.stringify(s.history.present)}` : null);
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = store.subscribe(() => {
      clearTimeout(timer);
      timer = setTimeout(keep, 400);
    });
    const beforeUnload = (e: BeforeUnloadEvent) => {
      keep();
      if (isDirty(store.getState())) e.preventDefault();
    };
    window.addEventListener("beforeunload", beforeUnload);
    return () => {
      off();
      clearTimeout(timer);
      keep();
      window.removeEventListener("beforeunload", beforeUnload);
    };
  }, [store, canEdit, workflowId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      // 焦点在编辑器外（侧栏、AI 面板、弹窗）时不抢按键；页面空白处算编辑器
      if (e.defaultPrevented || !root.current || !(root.current.contains(target) || target === document.body)) return;
      const mod = e.ctrlKey || e.metaKey;
      const key = e.key.toLowerCase();
      if (mod && !e.altKey && key === "s") {
        e.preventDefault();
        if (canEdit && isDirty(store.getState())) void save();
        return;
      }
      if (target.closest("input, textarea, select, [contenteditable=true]")) return;
      const act = (fn: () => void) => {
        e.preventDefault();
        fn();
      };
      if (mod && !e.altKey && key === "a") return act(commands.selectAll);
      if (key === "escape") return store.select([]);
      if (!canEdit) return;
      if (mod && !e.altKey) {
        if (key === "z") act(e.shiftKey ? store.redo : store.undo);
        else if (key === "y") act(store.redo);
        // 选了一段文字时让浏览器自己复制
        else if (key === "c" && window.getSelection()?.isCollapsed !== false && store.getState().selection.nodes.size) act(commands.copy);
        else if (key === "v") act(commands.paste);
        else if (key === "d") act(() => commands.duplicate());
      } else if (key === "delete" || key === "backspace") act(() => commands.remove());
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [store, commands, canEdit, save]);

  const context = useMemo(
    (): EditorContextValue => ({ workflowId, store, canEdit, options, catalog, labels, issues, errors, statuses, canPaste, commands }),
    [workflowId, store, canEdit, options, catalog, labels, issues, errors, statuses, canPaste, commands],
  );
  const runContext: RunPanelContext = {
    workflowId,
    definition,
    draftRevision: revision,
    dirty,
    canEdit,
    // pendingIssues 会比画布慢一拍，点按钮时按最新内容重新校验
    checkTrial: () => validateDefinition(store.definition, { mode: "trial", actions: catalog }).issues,
    selectedNodeId: selection.nodes.size === 1 ? [...selection.nodes][0] : null,
    save,
    openPanel: () => setPanel({ tab: "run", open: true }),
    showIssue: (issue) => {
      setPanel({ tab: "issues", open: true });
      commands.focusIssue(issue);
    },
    focusNode: commands.focusNode,
    setNodeStatuses,
  };

  return (
    <EditorContext.Provider value={context}>
      <RunProvider context={runContext}>
        <div ref={root} tabIndex={-1} className="flex h-full min-h-0 flex-col focus:outline-none" data-workflow-editor={workflowId}>
          <header className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b border-line-chrome px-4 py-2.5">
            <h1 className="min-w-0 max-w-80 truncate text-[16px] font-semibold tracking-[-0.015em] text-ink" title={name}>
              {name}
            </h1>
            <StatusBadge map={WORKFLOW_STATUS} value={workflow.status} />
            {publishedVersion !== null && <span className="font-mono text-[13px] text-ink-2">v{publishedVersion}</span>}
            {pendingVersion && (
              <Badge color="blue">
                {pendingVersion.approvalId ? (
                  <Link href={`/oa/approvals/${pendingVersion.approvalId}`} className="hover:underline">
                    <span className="font-mono">v{pendingVersion.version}</span> 审批中
                  </Link>
                ) : (
                  <>
                    <span className="font-mono">v{pendingVersion.version}</span> 审批中
                  </>
                )}
              </Badge>
            )}
            <span className="whitespace-nowrap text-[13px] text-ink-3" aria-live="polite" data-save-state={dirty ? "dirty" : "saved"}>
              草稿 <span className="font-mono">{revision}</span> · {!canEdit ? "只读" : dirty ? "有未保存的改动" : "已保存"}
            </span>
            <span className="flex-1" />
            <SegmentedControl
              ariaLabel="视图"
              options={[
                { value: "canvas", label: "画布" },
                { value: "list", label: "节点列表", count: definition.nodes.length },
              ]}
              value={view}
              onChange={setView}
            />
            <Dialog open={membersOpen} onOpenChange={setMembersOpen}>
              <Button onClick={() => setMembersOpen(true)}>
                <Users className="size-3.5" />
                成员
              </Button>
              <WorkflowMembersDrawer workflowId={workflowId} name={name} canManage={workflow.canManageMembers} />
            </Dialog>
            <Dialog open={historyOpen} onOpenChange={setHistoryOpen}>
              <Button onClick={() => setHistoryOpen(true)}>
                <History className="size-3.5" />
                版本
              </Button>
              <VersionHistoryDrawer workflowId={workflowId} name={name} />
            </Dialog>
            <Dialog open={triggersOpen} onOpenChange={setTriggersOpen}>
              <Button onClick={() => setTriggersOpen(true)}>
                <Zap className="size-3.5" />
                触发
              </Button>
              <WorkflowTriggersDrawer workflowId={workflowId} name={name} status={workflow.status} canPublish={canPublish} canToggle={workflow.canToggle} />
            </Dialog>
            {workflow.runFields && publishedVersion !== null && <PublishedRunButton workflowId={workflowId} version={publishedVersion} fields={workflow.runFields} />}
            <RunToolbar />
            {canEdit && (
              <Button variant={canPublish ? "default" : "primary"} loading={saving} disabled={!dirty} title="保存草稿（Ctrl+S）" onClick={() => void save()}>
                {!saving && <CloudUpload className="size-3.5" />}
                保存
              </Button>
            )}
            {canPublish && (
              <Button variant="primary" disabled={!!pendingVersion || saving} title={pendingVersion ? `v${pendingVersion.version} 还在审批中，处理或撤回后才能再次提交` : "提交后由审批人确认，通过才会生效"} onClick={() => void openPublish()}>
                <Send className="size-3.5" />
                提交发布
              </Button>
            )}
            <Dialog open={publishing !== null} onOpenChange={(open) => !open && setPublishing(null)}>
              {publishing !== null && <PublishDialog workflowId={workflowId} name={name} target={{ baseRevision: publishing }} onClose={() => setPublishing(null)} />}
            </Dialog>
            <Dialog open={generating} onOpenChange={setGenerating}>
              {generating && (
                <GenerateDialog
                  workflowId={workflowId}
                  definition={definition}
                  agents={options.agents}
                  labels={labels}
                  onClose={() => setGenerating(false)}
                  onApply={(next, select) => {
                    store.commit(next, { select });
                    setGenerating(false);
                    requestAnimationFrame(() => void flow.fitView(FIT_VIEW));
                    toast.success("已填入画布，检查后再保存");
                  }}
                />
              )}
            </Dialog>
          </header>
          {conflict && (
            <div role="alert" className="flex shrink-0 flex-wrap items-center gap-3 border-b border-line bg-tag-yellow px-4 py-2 text-[13px] text-tag-yellow-ink">
              <span className="min-w-0 flex-1">草稿已被其他人更新，你的改动没有保存。可以先全选并复制节点，载入最新草稿后再粘贴。</span>
              <ConfirmButton
                size="xs"
                danger
                title="载入最新草稿？"
                description="你在这个页面上没有保存的改动会丢失，已复制的节点还在。"
                confirmText="载入"
                onConfirm={() => {
                  // 先当作已保存，离开页面时才不会再拦一次、也不留恢复内容
                  store.markSaved(store.definition, revision);
                  window.location.reload();
                }}
              >
                载入最新草稿
              </ConfirmButton>
            </div>
          )}
          <div className="relative flex min-h-0 flex-1">
            {canEdit && <NodeLibrary />}
            <div className="min-w-0 flex-1">
              {view === "canvas" ? (
                <WorkflowCanvas panelOpen={panel.open} />
              ) : (
                <div className="h-full overflow-y-auto px-4 py-2">
                  <NodeList
                    definition={definition}
                    labels={labels}
                    editing={{
                      selected: selection.nodes,
                      errors,
                      onSelect: (id) => store.select([id]),
                      ...(canEdit ? { onDuplicate: commands.duplicate, onRemove: commands.remove } : {}),
                    }}
                  />
                </div>
              )}
            </div>
            <Inspector />
          </div>
          <BottomPanel tab={panel.tab} open={panel.open} onTab={(tab) => setPanel((p) => ({ ...p, tab }))} onOpen={(open) => setPanel((p) => ({ ...p, open }))} blocking={issues} pending={canEdit ? pendingIssues : []} />
        </div>
      </RunProvider>
    </EditorContext.Provider>
  );
}
