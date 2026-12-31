/** 自动布局：同一层从左到右按执行先后分列，循环体先排好再当作一个整体。也给出列表视图的阅读顺序 */
import type { WorkflowDefinition, WorkflowNode } from "../core/types";
import { GRID, LOOP_ORIGIN, contentSize, nodeSize, type Point } from "./geometry";
import { outletsOf } from "./node-catalog";

const COLUMN_GAP = 72;
const ROW_GAP = 32;
const SWEEPS = 4;

type Link = { source: string; target: string; rank: number };

const groupLinks = (links: readonly Link[], by: "source" | "target") => {
  const out = new Map<string, Link[]>();
  for (const l of links) out.set(l[by], [...(out.get(l[by]) ?? []), l]);
  return out;
};

/** 一层里去掉回边后的列号与连线。草稿允许有环，回边不参与分列 */
function columnsOf(nodes: readonly WorkflowNode[], def: WorkflowDefinition): { columns: WorkflowNode[][]; links: Link[] } {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const outgoing = new Map<string, Link[]>(nodes.map((n) => [n.id, []]));
  for (const e of def.edges) {
    const source = byId.get(e.source);
    if (!source || !byId.has(e.target) || e.source === e.target) continue;
    const outlets = outletsOf(source);
    outgoing.get(e.source)!.push({ source: e.source, target: e.target, rank: Math.max(0, outlets.findIndex((o) => o.id === (e.sourceHandle ?? null))) });
  }
  // 深度优先得到逆拓扑序，所以兄弟节点要倒着走；指向仍在栈上的节点的是回边
  for (const list of outgoing.values()) list.sort((a, b) => a.rank - b.rank).reverse();
  const state = new Map<string, "open" | "done">();
  const order: string[] = [];
  const links: Link[] = [];
  const hasIncoming = new Set([...outgoing.values()].flat().map((l) => l.target));
  const roots = [...nodes.filter((n) => !hasIncoming.has(n.id)).reverse(), ...nodes];
  for (const root of roots) {
    if (state.has(root.id)) continue;
    state.set(root.id, "open");
    const stack = [{ id: root.id, next: 0 }];
    while (stack.length) {
      const top = stack[stack.length - 1];
      const link = outgoing.get(top.id)![top.next++];
      if (!link) {
        state.set(top.id, "done");
        order.push(top.id);
        stack.pop();
      } else if (state.get(link.target) !== "open") {
        links.push(link);
        if (!state.has(link.target)) {
          state.set(link.target, "open");
          stack.push({ id: link.target, next: 0 });
        }
      }
    }
  }
  order.reverse();

  const column = new Map(order.map((id) => [id, 0]));
  const linksFrom = groupLinks(links, "source");
  for (const id of order) for (const l of linksFrom.get(id) ?? []) column.set(l.target, Math.max(column.get(l.target)!, column.get(id)! + 1));
  const columns: WorkflowNode[][] = [];
  for (const id of order) (columns[column.get(id)!] ??= []).push(byId.get(id)!);
  // 环上的节点没有入口，会排到开始节点前面
  columns[0]?.sort((a, b) => Number(b.type === "start") - Number(a.type === "start"));
  return { columns, links };
}

/** 按相邻列的平均位置排序，减少连线交叉 */
function untangle(columns: WorkflowNode[][], links: readonly Link[]) {
  const sweep = (list: WorkflowNode[][], from: "source" | "target", to: "source" | "target") => {
    const at = new Map(columns.flatMap((c) => c.map((n, i) => [n.id, i] as const)));
    const byTo = groupLinks(links, to);
    for (const col of list) {
      const weight = new Map(
        col.map((n) => {
          const near = byTo.get(n.id) ?? [];
          return [n.id, near.length ? near.reduce((s, l) => s + at.get(l[from])! + l.rank / 100, 0) / near.length : at.get(n.id)!];
        }),
      );
      col.sort((a, b) => weight.get(a.id)! - weight.get(b.id)!);
      col.forEach((n, i) => at.set(n.id, i));
    }
  };
  for (let i = 0; i < SWEEPS; i++) {
    sweep(columns.slice(1), "source", "target");
    sweep(columns.slice(0, -1).reverse(), "target", "source");
  }
  sweep(columns.slice(1), "source", "target");
}

const childrenOf = (nodes: readonly WorkflowNode[], parentId: string | null) => {
  const ids = new Set(nodes.map((n) => n.id));
  return nodes.filter((n) => (n.parentId !== undefined && ids.has(n.parentId) ? n.parentId : null) === parentId);
};

export function autoLayout(def: WorkflowDefinition): WorkflowDefinition {
  const placed = new Map<string, WorkflowNode>();
  const layout = (parentId: string | null, origin: Point) => {
    const layer = childrenOf(def.nodes, parentId).map((n) => {
      if (n.type !== "loop") return n;
      layout(n.id, LOOP_ORIGIN);
      return { ...n, size: contentSize(childrenOf(def.nodes, n.id).map((c) => placed.get(c.id)!)) };
    });
    const { columns, links } = columnsOf(layer, def);
    untangle(columns, links);
    const heights = columns.map((c) => c.reduce((h, n) => h + nodeSize(n).height, ROW_GAP * (c.length - 1)));
    const tallest = Math.max(0, ...heights);
    let x = origin.x;
    columns.forEach((c, i) => {
      let y = origin.y + (tallest - heights[i]) / 2;
      for (const n of c) {
        placed.set(n.id, { ...n, position: { x, y: Math.round(y / GRID) * GRID } });
        y += nodeSize(n).height + ROW_GAP;
      }
      x += Math.max(...c.map((n) => nodeSize(n).width)) + COLUMN_GAP;
    });
  };
  layout(null, { x: 0, y: 0 });
  const nodes = def.nodes.map((n) => {
    const next = placed.get(n.id) ?? n;
    const same = next.position.x === n.position.x && next.position.y === n.position.y && next.size?.width === n.size?.width && next.size?.height === n.size?.height;
    return same ? n : next;
  });
  return nodes.some((n, i) => n !== def.nodes[i]) ? { ...def, nodes } : def;
}

/** 列表视图的顺序：同层按执行先后，循环体紧跟在循环后面。depth 为缩进层数 */
export function readingOrder(def: WorkflowDefinition): { node: WorkflowNode; depth: number }[] {
  const out: { node: WorkflowNode; depth: number }[] = [];
  const walk = (parentId: string | null, depth: number) => {
    for (const node of columnsOf(childrenOf(def.nodes, parentId), def).columns.flat()) {
      out.push({ node, depth });
      if (node.type === "loop") walk(node.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}

