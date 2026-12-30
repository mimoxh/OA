/** 画布几何。节点尺寸由内容算出，画布按它渲染，布局与对齐不依赖浏览器测量。循环体内节点的 position 相对所在循环 */
import type { WorkflowDefinition, WorkflowNode } from "../core/types";

export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
export type Rect = Point & Size;

export const GRID = 8;
export const NODE_WIDTH = 208;
export const NODE_HEIGHT = 56;
/** 条件节点每个出口一行 */
export const BRANCH_ROW = 28;
export const LOOP_HEADER = 44;
export const LOOP_PADDING = 24;
export const LOOP_MIN: Size = { width: 320, height: 136 };

export function nodeSize(node: WorkflowNode): Size {
  if (node.type === "loop") return { width: Math.max(LOOP_MIN.width, node.size?.width ?? 0), height: Math.max(LOOP_MIN.height, node.size?.height ?? 0) };
  if (node.type === "condition") return { width: NODE_WIDTH, height: NODE_HEIGHT + BRANCH_ROW * (node.config.branches.length + 1) };
  return { width: NODE_WIDTH, height: NODE_HEIGHT };
}

export type NodeIndex = ReadonlyMap<string, WorkflowNode>;
export const indexNodes = (def: WorkflowDefinition): NodeIndex => new Map(def.nodes.map((n) => [n.id, n]));

/** 由近及远的所在循环；数据里互相嵌套时在重复处停下 */
export function ancestorsOf(nodes: NodeIndex, id: string): WorkflowNode[] {
  const out: WorkflowNode[] = [];
  for (let n = nodes.get(id); n?.parentId; ) {
    const parent = nodes.get(n.parentId);
    if (parent?.type !== "loop" || parent.id === id || out.includes(parent)) break;
    out.push(parent);
    n = parent;
  }
  return out;
}

export function absolutePosition(nodes: NodeIndex, node: WorkflowNode): Point {
  return ancestorsOf(nodes, node.id).reduce((p, a) => ({ x: p.x + a.position.x, y: p.y + a.position.y }), node.position);
}

export const absoluteRect = (nodes: NodeIndex, node: WorkflowNode): Rect => ({ ...absolutePosition(nodes, node), ...nodeSize(node) });

export const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;

/** 循环体内节点的最小坐标 */
export const LOOP_ORIGIN: Point = { x: LOOP_PADDING, y: LOOP_HEADER + LOOP_PADDING / 2 };

/** 容得下全部子节点的尺寸 */
export function contentSize(children: readonly WorkflowNode[]): Size {
  return children.reduce<Size>((s, c) => {
    const { width, height } = nodeSize(c);
    return { width: Math.max(s.width, c.position.x + width + LOOP_PADDING), height: Math.max(s.height, c.position.y + height + LOOP_PADDING) };
  }, LOOP_MIN);
}
