/**
 * 画布操作：输入一份定义，返回新的定义；没有变化时返回原对象，没动到的节点保持原引用。
 * 有子节点的操作都经 settle() 收尾：子节点不越过循环的标题和左边距，循环随内容撑大。
 */
import { ACTION_MODULE_META, moduleOfAction } from "../core/action-modules";
import { MAX_LOOP_DEPTH } from "../core/limits";
import type { WorkflowDefinition, WorkflowEdge, WorkflowNode, WorkflowNodeType } from "../core/types";
import { GRID, LOOP_ORIGIN, absolutePosition, absoluteRect, ancestorsOf, contentSize, indexNodes, nodeSize, overlaps, type NodeIndex, type Point, type Rect, type Size } from "./geometry";
import { initialConfig, nodeKind, nodeKindOf, outletsOf, type NodeKind, type NodeKindKey, type Outlet } from "./node-catalog";
import { renameReferences } from "./references";

type Def = WorkflowDefinition;
const samePoint = (a: Point, b: Point) => a.x === b.x && a.y === b.y;
const snap = (v: number) => Math.round(v / GRID) * GRID;
const NODE_GAP: Size = { width: 72, height: 32 };

const hasOutlet = (node: WorkflowNode, handle: string | null | undefined) => outletsOf(node).some((o) => o.id === (handle ?? null));

const depthOf = (nodes: NodeIndex, id: string) => ancestorsOf(nodes, id).length;

/** 自己和（各层）循环体内的全部节点 */
export function withDescendants(def: Def, ids: Iterable<string>): Set<string> {
  const nodes = indexNodes(def);
  const wanted = new Set(ids);
  return new Set(def.nodes.filter((n) => wanted.has(n.id) || ancestorsOf(nodes, n.id).some((a) => wanted.has(a.id))).map((n) => n.id));
}

/** 只留最外层：所在循环也在其中的节点跟着循环走，不单独处理 */
export function outermost(def: Def, ids: Iterable<string>): WorkflowNode[] {
  const nodes = indexNodes(def);
  const wanted = new Set(ids);
  return def.nodes.filter((n) => wanted.has(n.id) && !ancestorsOf(nodes, n.id).some((a) => wanted.has(a.id)));
}

function replaceNodes(def: Def, changed: ReadonlyMap<string, WorkflowNode>): Def {
  return changed.size ? { ...def, nodes: def.nodes.map((n) => changed.get(n.id) ?? n) } : def;
}

function settle(def: Def): Def {
  const nodes = new Map(indexNodes(def));
  const changed = new Map<string, WorkflowNode>();
  const set = (n: WorkflowNode) => (nodes.set(n.id, n), changed.set(n.id, n));
  // 先内后外：外层要按内层撑大之后的尺寸算
  const loops = def.nodes.filter((n) => n.type === "loop").sort((a, b) => depthOf(nodes, b.id) - depthOf(nodes, a.id));
  for (const { id } of loops) {
    const children = def.nodes.filter((n) => n.parentId === id).map((n) => nodes.get(n.id)!);
    for (const c of children) {
      const position = { x: Math.max(LOOP_ORIGIN.x, c.position.x), y: Math.max(LOOP_ORIGIN.y, c.position.y) };
      if (!samePoint(position, c.position)) set({ ...c, position });
    }
    const loop = nodes.get(id)!;
    const need = contentSize(children.map((c) => nodes.get(c.id)!));
    const now = nodeSize(loop);
    if (need.width > now.width || need.height > now.height) set({ ...loop, size: { width: Math.max(need.width, now.width), height: Math.max(need.height, now.height) } });
  }
  return replaceNodes(def, changed);
}

// ───────────── 增删改 ─────────────

/** 没用过的节点 id，如 ai_1；引用写成 nodes.ai_1.text。业务模块的节点用模块名，如 crm_1 */
function newNodeId(taken: ReadonlySet<string>, { type, module }: NodeKind): string {
  if ((type === "start" || type === "end") && !taken.has(type)) return type;
  const prefix = module ?? type;
  for (let i = 1; ; i++) if (!taken.has(`${prefix}_${i}`)) return `${prefix}_${i}`;
}

function newEdgeId(taken: ReadonlySet<string>): string {
  for (let i = 1; ; i++) if (!taken.has(`edge_${i}`)) return `edge_${i}`;
}

/** 不能新建时的原因，可以则为 null */
export function addProblem(def: Def, key: NodeKindKey): string | null {
  return key === "start" && def.nodes.some((n) => n.type === "start") ? "一个流程只能有一个开始节点" : null;
}

/** 节点能否放进这个循环（null 为顶层）；不能时返回原因 */
export function placeProblem(def: Def, node: { id?: string; type: WorkflowNodeType }, parentId: string | null): string | null {
  if (!parentId) return null;
  if (node.type === "start" || node.type === "end") return "开始和结束节点不能放进循环";
  const nodes = indexNodes(def);
  const chain = [parentId, ...ancestorsOf(nodes, parentId).map((a) => a.id)];
  if (nodes.get(parentId)?.type !== "loop" || (node.id && chain.includes(node.id))) return "不能放进这个循环";
  if (node.type !== "loop") return null;
  // 被移动的循环自己可能还套着循环
  const inside = node.id ? [...withDescendants(def, [node.id])].filter((id) => nodes.get(id)!.type === "loop").map((id) => depthOf(nodes, id) - depthOf(nodes, node.id!)) : [0];
  return chain.length + 1 + Math.max(...inside) > MAX_LOOP_DEPTH ? `循环最多嵌套 ${MAX_LOOP_DEPTH} 层` : null;
}

/** 画布坐标处最内层的循环 */
export function loopAt(def: Def, point: Point, exclude: ReadonlySet<string> = new Set()): string | null {
  const nodes = indexNodes(def);
  const hits = def.nodes.filter((n) => {
    if (n.type !== "loop" || exclude.has(n.id)) return false;
    const r = absoluteRect(nodes, n);
    return point.x >= r.x && point.x <= r.x + r.width && point.y >= r.y && point.y <= r.y + r.height;
  });
  return hits.sort((a, b) => depthOf(nodes, b.id) - depthOf(nodes, a.id))[0]?.id ?? null;
}

/** 从 at 往下找一个不压住同层节点的位置 */
function freeSpot(def: Def, parentId: string | null, at: Point, size: Size): Point {
  const taken = def.nodes.filter((n) => (n.parentId ?? null) === parentId).map((n): Rect => ({ ...n.position, ...nodeSize(n) }));
  const spot = { ...at };
  for (let hit; (hit = taken.find((r) => overlaps(r, { ...spot, ...size }))); ) spot.y = snap(hit.y + hit.height + NODE_GAP.height);
  return spot;
}

/** 在画布坐标处新建；at 省略时放在 near 的右边（near 是循环则放进循环体），没有 near 则放在最右边 */
export function addNode(def: Def, key: NodeKindKey, where: { at: Point; parentId: string | null } | { near: string | null }): { def: Def; id: string } {
  const nodes = indexNodes(def);
  const kind = nodeKind(key);
  const { type } = kind;
  const id = newNodeId(new Set(nodes.keys()), kind);
  const base = { id, name: kind.label, position: { x: 0, y: 0 }, ...initialConfig(key) } as WorkflowNode;
  const size = nodeSize(base);
  let parentId: string | null;
  let position: Point;
  if ("at" in where) {
    parentId = placeProblem(def, { type }, where.parentId) ? null : where.parentId;
    const origin = parentId ? absolutePosition(nodes, nodes.get(parentId)!) : { x: 0, y: 0 };
    position = { x: snap(where.at.x - origin.x), y: snap(where.at.y - origin.y) };
  } else {
    const near = where.near ? nodes.get(where.near) : undefined;
    const inside = near?.type === "loop" && !placeProblem(def, { type }, near.id);
    parentId = inside ? near.id : near && !placeProblem(def, { type }, near.parentId ?? null) ? (near.parentId ?? null) : null;
    const siblings = def.nodes.filter((n) => (n.parentId ?? null) === parentId);
    const beside = near && !inside && siblings.includes(near) ? near : siblings.reduce<WorkflowNode | null>((a, b) => (a && a.position.x + nodeSize(a).width >= b.position.x + nodeSize(b).width ? a : b), null);
    const wanted = beside ? { x: beside.position.x + nodeSize(beside).width + NODE_GAP.width, y: beside.position.y } : parentId ? LOOP_ORIGIN : { x: 0, y: 0 };
    position = freeSpot(def, parentId, { x: snap(wanted.x), y: snap(wanted.y) }, size);
  }
  const node = { ...base, position, ...(parentId ? { parentId } : {}) } as WorkflowNode;
  return { def: settle({ ...def, nodes: [...def.nodes, node] }), id };
}

/**
 * 给批量新增的节点安排位置，供 core/patch.ts 使用。unplaced 中的节点依次放在上游节点右边的空处，没有上游则放在最右边。
 * 已有节点不动；只有直接放入新节点的循环会在放不下时撑大，它外面的循环不动，所以不用 settle()。
 */
export function placeNew(def: Def, added: ReadonlySet<string>, unplaced: ReadonlySet<string>): Def {
  const nodes = indexNodes(def);
  const changed = new Map<string, WorkflowNode>();
  const layerDepth = (id: string | null) => (id ? depthOf(nodes, id) + 1 : 0);
  // 先内后外：外层要按内层撑大之后的尺寸算
  const layers = [...new Set(def.nodes.filter((n) => added.has(n.id)).map((n) => n.parentId ?? null))].sort((a, b) => layerDepth(b) - layerDepth(a));
  for (const parentId of layers) {
    const layer = def.nodes.filter((n) => (n.parentId ?? null) === parentId).map((n) => changed.get(n.id) ?? n);
    const placed = layer.filter((n) => !unplaced.has(n.id));
    const waiting = layer.filter((n) => unplaced.has(n.id));
    while (waiting.length) {
      const sourceOf = (n: WorkflowNode) => placed.find((p) => def.edges.some((e) => e.source === p.id && e.target === n.id));
      const next = waiting.find(sourceOf) ?? waiting[0];
      waiting.splice(waiting.indexOf(next), 1);
      const beside = sourceOf(next) ?? placed.reduce<WorkflowNode | null>((a, b) => (a && a.position.x + nodeSize(a).width >= b.position.x + nodeSize(b).width ? a : b), null);
      const wanted = beside ? { x: beside.position.x + nodeSize(beside).width + NODE_GAP.width, y: beside.position.y } : parentId ? LOOP_ORIGIN : { x: 0, y: 0 };
      const position = freeSpot({ ...def, nodes: placed }, parentId, { x: snap(wanted.x), y: snap(wanted.y) }, nodeSize(next));
      const node = { ...next, position };
      changed.set(node.id, node);
      placed.push(node);
    }
    const loop = parentId ? nodes.get(parentId) : undefined;
    if (!loop) continue;
    const [need, now] = [contentSize(placed), nodeSize(loop)];
    if (need.width > now.width || need.height > now.height) changed.set(loop.id, { ...loop, size: { width: Math.max(need.width, now.width), height: Math.max(need.height, now.height) } } as WorkflowNode);
  }
  return replaceNodes(def, changed);
}

/** 删除节点（连同循环体）、指定的连线，以及因此悬空的连线 */
export function removeElements(def: Def, nodeIds: Iterable<string>, edgeIds: Iterable<string> = []): Def {
  const gone = withDescendants(def, nodeIds);
  const cut = new Set(edgeIds);
  const edges = def.edges.filter((e) => !cut.has(e.id) && !gone.has(e.source) && !gone.has(e.target));
  if (!gone.size && edges.length === def.edges.length) return def;
  return { ...def, nodes: gone.size ? def.nodes.filter((n) => !gone.has(n.id)) : def.nodes, edges };
}

/** 替换一个节点；不再有的出口连同它的连线一起去掉 */
export function updateNode(def: Def, node: WorkflowNode): Def {
  const edges = def.edges.filter((e) => e.source !== node.id || hasOutlet(node, e.sourceHandle));
  return settle({ ...def, nodes: def.nodes.map((n) => (n.id === node.id ? node : n)), edges: edges.length === def.edges.length ? def.edges : edges });
}

/** 旧版「OA 动作」节点升级为它的动作所属的业务节点：只多写 module，名称仍是默认的才跟着改。不能升级时原样返回 */
export function upgradeActionNode(def: Def, id: string): Def {
  const node = def.nodes.find((n) => n.id === id);
  if (node?.type !== "action" || node.config.module) return def;
  const actionModule = moduleOfAction(node.config.actionKey);
  if (!actionModule) return def;
  const name = node.name === nodeKind("action").label ? ACTION_MODULE_META[actionModule].label : node.name;
  return replaceNodes(def, new Map([[id, { ...node, name, config: { module: actionModule, ...node.config } }]]));
}

/** 设置节点位置（相对所在循环） */
export function moveNodes(def: Def, positions: ReadonlyMap<string, Point>): Def {
  const changed = new Map<string, WorkflowNode>();
  for (const n of def.nodes) {
    const p = positions.get(n.id);
    if (p && !samePoint(p, n.position)) changed.set(n.id, { ...n, position: { x: p.x, y: p.y } });
  }
  return changed.size ? settle(replaceNodes(def, changed)) : def;
}

/** 移动节点（ids 中最外层的那些） */
export function nudge(def: Def, ids: Iterable<string>, by: Point): Def {
  return moveNodes(def, new Map(outermost(def, ids).map((n) => [n.id, { x: n.position.x + by.x, y: n.position.y + by.y }])));
}

export function resizeLoop(def: Def, id: string, size: Size): Def {
  const loop = def.nodes.find((n) => n.id === id);
  if (loop?.type !== "loop" || (loop.size?.width === size.width && loop.size.height === size.height)) return def;
  return settle(replaceNodes(def, new Map([[id, { ...loop, size: { width: Math.round(size.width), height: Math.round(size.height) } }]])));
}

/** 移入循环或移回顶层（parentId 为 null），画面位置不变；跨循环边界的连线会断开，cut 为断开的条数 */
export function setParent(def: Def, ids: Iterable<string>, parentId: string | null): { def: Def; cut: number } {
  const nodes = indexNodes(def);
  const moving = outermost(def, ids).filter((n) => (n.parentId ?? null) !== parentId && !placeProblem(def, n, parentId));
  if (!moving.length) return { def, cut: 0 };
  const origin = parentId ? absolutePosition(nodes, nodes.get(parentId)!) : { x: 0, y: 0 };
  const changed = new Map(
    moving.map((n) => {
      const rest = { ...n };
      delete rest.parentId;
      const at = absolutePosition(nodes, n);
      return [n.id, { ...rest, position: { x: at.x - origin.x, y: at.y - origin.y }, ...(parentId ? { parentId } : {}) } as WorkflowNode];
    }),
  );
  const layer = (id: string) => (changed.get(id) ?? nodes.get(id))?.parentId ?? null;
  const edges = def.edges.filter((e) => (!changed.has(e.source) && !changed.has(e.target)) || layer(e.source) === layer(e.target));
  return { def: settle({ ...replaceNodes(def, changed), edges }), cut: def.edges.length - edges.length };
}

// ───────────── 连线 ─────────────

export type Connection = { source: string; target: string; sourceHandle?: string | null };

/** 不能连线时的原因，可以则为 null */
export function connectProblem(def: Def, { source, target, sourceHandle }: Connection): string | null {
  const nodes = indexNodes(def);
  const from = nodes.get(source);
  const to = nodes.get(target);
  if (!from || !to) return "连线的起点或终点不存在";
  if (source === target) return "不能连到自己";
  if ((from.parentId ?? null) !== (to.parentId ?? null)) return "连线不能跨越循环边界";
  if (from.type === "end") return "不能从结束节点连出";
  if (to.type === "start") return "不能连入开始节点";
  if (!hasOutlet(from, sourceHandle)) return "请从某个分支的出口连线";
  if (def.edges.some((e) => e.source === source && e.target === target && (e.sourceHandle ?? null) === (sourceHandle ?? null))) return "已经连过了";
  const reached = new Set([target]);
  for (const id of reached) for (const e of def.edges) if (e.source === id) reached.add(e.target);
  return reached.has(source) ? "这样会形成环，需要重复执行请用循环节点" : null;
}

/** 连线；不允许的连线原样返回 */
export function connect(def: Def, connection: Connection): Def {
  if (connectProblem(def, connection)) return def;
  const edge: WorkflowEdge = {
    id: newEdgeId(new Set(def.edges.map((e) => e.id))),
    source: connection.source,
    target: connection.target,
    ...(connection.sourceHandle ? { sourceHandle: connection.sourceHandle } : {}),
  };
  return { ...def, edges: [...def.edges, edge] };
}

// ───────────── 复制粘贴 ─────────────

/** 选中的节点、它们的循环体与彼此之间的连线；最外层节点换成画布坐标。开始节点只能有一个，不复制 */
export function copyNodes(def: Def, ids: Iterable<string>): Def | null {
  const nodes = indexNodes(def);
  const picked = [...ids].filter((id) => nodes.get(id)?.type !== "start");
  const roots = new Set(outermost(def, picked).map((n) => n.id));
  if (!roots.size) return null;
  const all = withDescendants(def, roots);
  return {
    ...def,
    nodes: def.nodes
      .filter((n) => all.has(n.id))
      .map((n) => {
        if (!roots.has(n.id)) return n;
        const rest = { ...n };
        delete rest.parentId;
        return { ...rest, position: absolutePosition(nodes, n) } as WorkflowNode;
      }),
    edges: def.edges.filter((e) => all.has(e.source) && all.has(e.target)),
  };
}

/** 粘贴 copyNodes 的结果：换新 id，彼此的引用跟着改，指向其他节点的引用保留。offset 为错开的距离 */
export function pasteNodes(def: Def, clip: Def, offset: number, parentId: string | null = null): { def: Def; ids: string[] } {
  const nodes = indexNodes(def);
  const taken = new Set(nodes.keys());
  const ids = new Map<string, string>();
  for (const n of clip.nodes) {
    const id = newNodeId(taken, nodeKindOf(n));
    taken.add(id);
    ids.set(n.id, id);
  }
  const roots = clip.nodes.filter((n) => !n.parentId);
  const target = parentId && nodes.has(parentId) && roots.every((n) => !placeProblem(def, { type: n.type }, parentId)) ? parentId : null;
  const origin = target ? absolutePosition(nodes, nodes.get(target)!) : { x: 0, y: 0 };
  const added = clip.nodes.map((n) => {
    const parent = n.parentId ? ids.get(n.parentId)! : target;
    const position = n.parentId ? n.position : { x: snap(n.position.x - origin.x + offset), y: snap(n.position.y - origin.y + offset) };
    return { ...renameReferences(n, ids), id: ids.get(n.id)!, position, ...(parent ? { parentId: parent } : {}) } as WorkflowNode;
  });
  const edgeIds = new Set(def.edges.map((e) => e.id));
  const edges = clip.edges.map((e) => {
    const id = newEdgeId(edgeIds);
    edgeIds.add(id);
    return { ...e, id, source: ids.get(e.source)!, target: ids.get(e.target)! };
  });
  return { def: settle({ ...def, nodes: [...def.nodes, ...added], edges: [...def.edges, ...edges] }), ids: roots.map((n) => ids.get(n.id)!) };
}

// ───────────── 对齐与分布 ─────────────

export type AlignMode = "left" | "center" | "right" | "top" | "middle" | "bottom";

export function alignNodes(def: Def, ids: Iterable<string>, mode: AlignMode): Def {
  const nodes = indexNodes(def);
  const items = outermost(def, ids).map((n) => ({ n, r: absoluteRect(nodes, n) }));
  if (items.length < 2) return def;
  const left = Math.min(...items.map(({ r }) => r.x));
  const right = Math.max(...items.map(({ r }) => r.x + r.width));
  const top = Math.min(...items.map(({ r }) => r.y));
  const bottom = Math.max(...items.map(({ r }) => r.y + r.height));
  const target = (r: Rect): Point => {
    switch (mode) {
      case "left":
        return { x: left, y: r.y };
      case "center":
        return { x: (left + right - r.width) / 2, y: r.y };
      case "right":
        return { x: right - r.width, y: r.y };
      case "top":
        return { x: r.x, y: top };
      case "middle":
        return { x: r.x, y: (top + bottom - r.height) / 2 };
      case "bottom":
        return { x: r.x, y: bottom - r.height };
    }
  };
  return moveNodes(def, new Map(items.map(({ n, r }) => [n.id, { x: n.position.x + target(r).x - r.x, y: n.position.y + target(r).y - r.y }])));
}

/** 等距分布：首尾不动，中间的节点之间留相同的空隙 */
export function distributeNodes(def: Def, ids: Iterable<string>, axis: "horizontal" | "vertical"): Def {
  const nodes = indexNodes(def);
  const [at, length] = axis === "horizontal" ? (["x", "width"] as const) : (["y", "height"] as const);
  const items = outermost(def, ids)
    .map((n) => ({ n, r: absoluteRect(nodes, n) }))
    .sort((a, b) => a.r[at] - b.r[at]);
  if (items.length < 3) return def;
  const first = items[0].r;
  const last = items[items.length - 1].r;
  const gap = (last[at] + last[length] - first[at] - items.reduce((sum, { r }) => sum + r[length], 0)) / (items.length - 1);
  const positions = new Map<string, Point>();
  let cursor = first[at];
  for (const { n, r } of items) {
    // 首尾保持原位，避免浮点误差让它们挪动
    if (r !== first && r !== last) positions.set(n.id, { ...n.position, [at]: n.position[at] + cursor - r[at] });
    cursor += r[length] + gap;
  }
  return moveNodes(def, positions);
}

// ───────────── 展示 ─────────────

/** 节点的每个出口连到了哪些节点 */
export function nextSteps(def: Def, node: WorkflowNode): (Outlet & { edges: WorkflowEdge[] })[] {
  const from = def.edges.filter((e) => e.source === node.id);
  return outletsOf(node).map((o) => ({ ...o, edges: from.filter((e) => (e.sourceHandle ?? null) === o.id) }));
}
