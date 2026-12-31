"use client";

import { useMemo, useRef, useState, type DragEvent } from "react";
import { toast } from "sonner";
import { Background, BackgroundVariant, MarkerType, ReactFlow, useReactFlow, type AriaLabelConfig, type Edge, type OnEdgesChange, type OnNodesChange } from "@xyflow/react";
import type { StatusMeta } from "@/lib/labels";
import type { WorkflowDefinition, WorkflowNode, WorkflowNodeType } from "@/lib/workflow/core/types";
import { GRID, absoluteRect, ancestorsOf, indexNodes, nodeSize, type Point } from "@/lib/workflow/editor/geometry";
import { nodeKind, nodeSummary, nodeTitle } from "@/lib/workflow/editor/node-catalog";
import { connect, connectProblem, loopAt, moveNodes, outermost, placeProblem, resizeLoop, setParent, withDescendants } from "@/lib/workflow/editor/operations";
import { useDefinition, useEditor, useSelection } from "./context";
import { NODE_DRAG_TYPE } from "./library";
import { nodeTypes, type FlowNode } from "./nodes";
import { CanvasMiniMap } from "./minimap";
import { CanvasToolbar, FIT_VIEW } from "./toolbar";

const DIRECTIONS: Record<string, string> = { up: "上", down: "下", left: "左", right: "右" };
const ARIA: Partial<AriaLabelConfig> = {
  "node.a11yDescription.default": "按回车或空格选中节点，选中后用方向键移动，按 Delete 删除，按 Esc 取消选中。",
  "node.a11yDescription.keyboardDisabled": "按回车或空格选中节点，按 Esc 取消选中。",
  "node.a11yDescription.ariaLiveMessage": ({ direction, x, y }) => `节点已向${DIRECTIONS[direction] ?? direction}移动，位置 ${x}，${y}`,
  "edge.a11yDescription.default": "按回车或空格选中连线，选中后按 Delete 删除，按 Esc 取消选中。",
  "minimap.ariaLabel": "缩略图",
  "handle.ariaLabel": "连接点",
};

/** 节点对象不可变，没有变化的节点复用同一个画布节点，拖动时只重绘被拖的那几个 */
const cache = new WeakMap<WorkflowNode, { key: string; flow: FlowNode }>();

function flowNode(node: WorkflowNode, p: { selected: boolean; errors: number; status: StatusMeta | null; summary: string; canEdit: boolean; nested: boolean }): FlowNode {
  const key = JSON.stringify(p);
  const hit = cache.get(node);
  if (hit?.key === key) return hit.flow;
  const size = nodeSize(node);
  const flow: FlowNode = {
    id: node.id,
    type: node.type === "loop" ? "loop" : "step",
    position: node.position,
    ...size,
    // 尺寸由内容算出（editor/geometry.ts），不等浏览器测量
    measured: size,
    selected: p.selected,
    ...(p.nested ? { parentId: node.parentId, extent: "parent" as const } : {}),
    ariaLabel: `${nodeKind(node.type).label}：${nodeTitle(node)}${p.errors ? `，${p.errors} 处问题` : ""}`,
    data: { node, summary: p.summary, errors: p.errors, status: p.status, canEdit: p.canEdit },
  };
  cache.set(node, { key, flow });
  return flow;
}

export function WorkflowCanvas({ panelOpen }: { panelOpen: boolean }) {
  const { store, canEdit, errors, statuses, labels, commands } = useEditor();
  const definition = useDefinition();
  const selection = useSelection();
  const flow = useReactFlow();
  const [boxSelect, setBoxSelect] = useState(false);
  /** 一次拖动的合并键，整个过程只算一步撤销 */
  const drag = useRef({ count: 0, key: "" });

  const nodes = useMemo(() => {
    const index = indexNodes(definition);
    // 画布要求循环排在循环体前面
    const depth = new Map(definition.nodes.map((n) => [n.id, ancestorsOf(index, n.id).length]));
    return [...definition.nodes]
      .sort((a, b) => depth.get(a.id)! - depth.get(b.id)!)
      .map((n) =>
        flowNode(n, {
          selected: selection.nodes.has(n.id),
          errors: errors.get(n.id) ?? 0,
          status: statuses?.[n.id] ?? null,
          summary: nodeSummary(n, labels),
          canEdit,
          nested: depth.get(n.id)! > 0,
        }),
      );
  }, [definition, selection, errors, statuses, labels, canEdit]);

  const edges = useMemo(() => {
    const names = new Map(definition.nodes.map((n) => [n.id, nodeTitle(n)]));
    return definition.edges
      .filter((e) => names.has(e.source) && names.has(e.target))
      .map(
        (e): Edge => ({
          id: e.id,
          source: e.source,
          target: e.target,
          sourceHandle: e.sourceHandle,
          selected: selection.edges.has(e.id),
          className: errors.has(e.id) ? "oa-wf-edge-invalid" : undefined,
          markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
          // 循环体内的连线默认会被循环盖住
          zIndex: 1,
          ariaLabel: `从 ${names.get(e.source)} 到 ${names.get(e.target)} 的连线`,
        }),
      );
  }, [definition, selection, errors]);

  const onNodesChange: OnNodesChange<FlowNode> = (changes) => {
    const selected = new Set(store.getState().selection.nodes);
    const positions = new Map<string, Point>();
    let next: WorkflowDefinition = store.definition;
    for (const c of changes) {
      if (c.type === "select") {
        if (c.selected) selected.add(c.id);
        else selected.delete(c.id);
      } else if (c.type === "position" && c.position) positions.set(c.id, c.position);
      else if (c.type === "dimensions" && c.dimensions && c.resizing !== undefined) next = resizeLoop(next, c.id, c.dimensions);
    }
    store.select(selected, store.getState().selection.edges);
    if (!canEdit) return;
    // 循环体跟着循环走，坐标是相对的，不用改
    const roots = new Set(outermost(next, positions.keys()).map((n) => n.id));
    next = moveNodes(next, new Map([...positions].filter(([id]) => roots.has(id))));
    store.commit(next, { key: drag.current.key || (positions.size ? `move:${[...positions.keys()].join()}` : `resize:${[...selected].join()}`) });
  };

  const onEdgesChange: OnEdgesChange = (changes) => {
    const selected = new Set(store.getState().selection.edges);
    for (const c of changes) {
      if (c.type !== "select") continue;
      if (c.selected) selected.add(c.id);
      else selected.delete(c.id);
    }
    store.select(store.getState().selection.nodes, selected);
  };

  const startDrag = () => {
    drag.current = { count: drag.current.count + 1, key: `drag:${drag.current.count + 1}` };
  };
  /** 顶层节点松手时落在循环里就移进去；移出用右侧的「所在循环」 */
  const stopDrag = (dragged: readonly { id: string }[]) => {
    const { key } = drag.current;
    drag.current.key = "";
    const def = store.definition;
    const index = indexNodes(def);
    const moved = outermost(def, dragged.map((n) => n.id)).filter((n) => !n.parentId);
    if (!moved.length) return;
    const r = absoluteRect(index, moved[0]);
    const loop = loopAt(def, { x: r.x + r.width / 2, y: r.y + r.height / 2 }, withDescendants(def, moved.map((n) => n.id)));
    if (!loop) return;
    const problem = moved.map((n) => placeProblem(def, n, loop)).find(Boolean);
    if (problem) return void toast.info(problem);
    const { def: next, cut } = setParent(def, moved.map((n) => n.id), loop);
    store.commit(next, { key });
    toast.info(`已移入「${nodeTitle(index.get(loop)!)}」${cut ? `，断开了 ${cut} 条跨循环的连线` : ""}`);
  };

  const onDrop = (e: DragEvent) => {
    const type = e.dataTransfer.getData(NODE_DRAG_TYPE) as WorkflowNodeType | "";
    if (!type) return;
    e.preventDefault();
    // 让鼠标落在节点标题栏的中间
    const at = flow.screenToFlowPosition({ x: e.clientX, y: e.clientY });
    commands.add(type, { x: at.x - 104, y: at.y - 28 });
  };

  return (
    <div className="oa-wf relative h-full min-w-0" data-workflow-canvas>
      <ReactFlow<FlowNode>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeDragStart={startDrag}
        onNodeDragStop={(_, node, all) => stopDrag(all.length ? all : [node])}
        onSelectionDragStart={startDrag}
        onSelectionDragStop={(_, all) => stopDrag(all)}
        onConnect={(c) => store.commit(connect(store.definition, c))}
        isValidConnection={(c) => !connectProblem(store.definition, c)}
        onConnectEnd={(_, c) => {
          if (c.isValid !== false || !c.fromHandle || !c.toHandle) return;
          const [from, to] = c.fromHandle.type === "source" ? [c.fromHandle, c.toHandle] : [c.toHandle, c.fromHandle];
          const problem = connectProblem(store.definition, { source: from.nodeId, sourceHandle: from.id, target: to.nodeId });
          if (problem) toast.info(problem);
        }}
        onDragOver={(e) => {
          if (!canEdit || !e.dataTransfer.types.includes(NODE_DRAG_TYPE)) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
        }}
        onDrop={canEdit ? onDrop : undefined}
        nodesDraggable={canEdit}
        nodesConnectable={canEdit}
        // 删除走编辑器自己的快捷键，要连同循环体一起删，并记入撤销
        deleteKeyCode={null}
        multiSelectionKeyCode={["Control", "Meta"]}
        selectionOnDrag={boxSelect}
        panOnDrag={boxSelect ? [1, 2] : true}
        snapToGrid
        snapGrid={[GRID, GRID]}
        minZoom={0.2}
        maxZoom={2}
        fitView
        fitViewOptions={FIT_VIEW}
        forceColorMode="light"
        defaultMarkerColor={null}
        ariaLabelConfig={ARIA}
      >
        <Background variant={BackgroundVariant.Dots} gap={GRID * 2} size={1} />
        <CanvasMiniMap avoid={panelOpen} />
        <CanvasToolbar boxSelect={boxSelect} onBoxSelect={setBoxSelect} />
      </ReactFlow>
    </div>
  );
}
