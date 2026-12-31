/**
 * 用一组操作修改流程定义。画布「修改现有流程」与服务端共用。
 *
 * - 原子纯函数：任何一步不成立就整份作废并说明是哪一步；传入的定义与 ops 都不会被改动。
 * - 没提到的节点与连线保持原引用（逐字节不变，含坐标）。唯一会连带改动的是新节点所在的那个循环：放不下时撑大。
 * - 这里只保证操作本身成立、节点形状正确。引用、表达式与连线规则由调用方对结果跑 validateDefinition。
 */
import { z } from "zod";
import { placeNew } from "../editor/operations";
import { SCHEMA_VERSION, parseDefinition } from "./schema";
import type { ValidationIssue, WorkflowDefinition, WorkflowEdge, WorkflowNode } from "./types";

const patchOp = z.discriminatedUnion("op", [
  /** node 与定义里的节点相同；不给 position 时自动找空位 */
  z.strictObject({ op: z.literal("add_node"), node: z.looseObject({ id: z.string() }) }),
  /** 只换写到的字段。config 按顶层字段合并，写 null 为去掉该字段。编号、类型、所在循环与坐标不能改 */
  z.strictObject({
    op: z.literal("update_node"),
    id: z.string(),
    set: z.strictObject({ name: z.string().optional(), onBranchFailure: z.enum(["stop", "continue"]).nullish(), config: z.record(z.string(), z.unknown()).optional() }),
  }),
  /** 须先删掉它的连线与循环体 */
  z.strictObject({ op: z.literal("remove_node"), id: z.string() }),
  /** id 不给时自动编号 */
  z.strictObject({ op: z.literal("add_edge"), id: z.string().min(1).max(200).optional(), source: z.string(), target: z.string(), sourceHandle: z.string().max(200).nullish() }),
  z.strictObject({ op: z.literal("remove_edge"), id: z.string() }),
]);
export type PatchOp = z.infer<typeof patchOp>;

/** op 为出错的是第几步，从 0 起；ops 整体不合法时为 null */
export type PatchResult = { ok: true; definition: WorkflowDefinition } | { ok: false; op: number | null; issues: ValidationIssue[] };

class PatchError extends Error {
  constructor(readonly issues: ValidationIssue[]) {
    super(issues[0]?.message);
  }
}
const stop = (issue: ValidationIssue): never => {
  throw new PatchError([issue]);
};

const without = <T extends object>(o: T, drop: (value: unknown) => boolean): T => Object.fromEntries(Object.entries(o).filter(([, v]) => !drop(v))) as T;
/** 同一个出口连到同一个节点就是同一条连线，与编号无关 */
const edgeKey = (e: Pick<WorkflowEdge, "source" | "target" | "sourceHandle">) => JSON.stringify([e.source, e.sourceHandle || null, e.target]);

/** 按节点的结构检查，返回的仍是传入的对象，不重排字段 */
function checkShape(node: Record<string, unknown>): WorkflowNode {
  const parsed = parseDefinition({ schemaVersion: SCHEMA_VERSION, nodes: [node], edges: [] });
  if (!parsed.ok) throw new PatchError(parsed.issues);
  return node as WorkflowNode;
}

export function applyPatch(definition: WorkflowDefinition, ops: unknown): PatchResult {
  const parsed = z.array(patchOp, "修改步骤必须是列表").safeParse(ops, {
    error: (i) => (i.code === "unrecognized_keys" ? `包含无法识别的字段：${i.keys.join("、")}` : i.code === "invalid_union" ? "未知的操作" : "缺少该字段，或类型、取值不正确"),
  });
  if (!parsed.success) {
    const at = parsed.error.issues[0].path[0];
    const op = typeof at === "number" ? at : null;
    return { ok: false, op, issues: parsed.error.issues.filter((i) => i.path[0] === at).map((i) => ({ code: "invalid_schema", message: i.message, field: i.path.slice(1).map(String).join(".") || undefined })) };
  }
  if (!parsed.data.length) return { ok: true, definition };

  let { nodes, edges } = definition;
  const added = new Set<string>();
  const unplaced = new Set<string>();
  const nodeOf = (id: string, field: string) => nodes.find((n) => n.id === id) ?? stop({ code: "unknown_node", field, message: `节点「${id}」不存在` });

  const step = (op: PatchOp) => {
    switch (op.op) {
      case "add_node": {
        const node = checkShape({ name: "", ...op.node, position: op.node.position ?? { x: 0, y: 0 } });
        const { id, parentId } = node;
        if (nodes.some((n) => n.id === id)) stop({ code: "duplicate_id", nodeId: id, field: "id", message: `节点编号「${id}」已存在` });
        if (parentId !== undefined && !nodes.some((n) => n.id === parentId && n.type === "loop")) stop({ code: "invalid_parent", nodeId: id, field: "parentId", message: `循环「${parentId}」不存在` });
        nodes = [...nodes, node];
        added.add(id);
        if (op.node.position === undefined) unplaced.add(id);
        return;
      }
      case "update_node": {
        const node = nodeOf(op.id, "id");
        const { name, onBranchFailure, config } = op.set;
        const next = checkShape({
          ...without({ ...node, onBranchFailure: onBranchFailure === undefined ? node.onBranchFailure : onBranchFailure }, (v) => v == null),
          ...(name === undefined ? {} : { name }),
          ...(config ? { config: without({ ...node.config, ...config }, (v) => v === null) } : {}),
        });
        nodes = nodes.map((n) => (n === node ? next : n));
        return;
      }
      case "remove_node": {
        const node = nodeOf(op.id, "id");
        const wired = edges.filter((e) => e.source === node.id || e.target === node.id);
        if (wired.length) stop({ code: "invalid_edge", nodeId: node.id, message: `仍有连线（${wired.map((e) => e.id).join("、")}）连着这个节点，请先删除连线` });
        const inside = nodes.filter((n) => n.parentId === node.id);
        if (inside.length) stop({ code: "invalid_parent", nodeId: node.id, message: `循环体内还有节点（${inside.map((n) => n.id).join("、")}），请先删除它们` });
        nodes = nodes.filter((n) => n !== node);
        added.delete(node.id);
        unplaced.delete(node.id);
        return;
      }
      case "add_edge": {
        nodeOf(op.source, "source");
        nodeOf(op.target, "target");
        const used = new Set(edges.map((e) => e.id));
        if (op.id !== undefined && used.has(op.id)) stop({ code: "duplicate_id", field: "id", message: `连线编号「${op.id}」已存在` });
        if (edges.some((e) => edgeKey(e) === edgeKey(op))) stop({ code: "invalid_edge", message: `「${op.source}」到「${op.target}」已经有这条连线` });
        let id = op.id;
        for (let i = 1; id === undefined; i++) if (!used.has(`edge_${i}`)) id = `edge_${i}`;
        edges = [...edges, { id, source: op.source, target: op.target, ...(op.sourceHandle ? { sourceHandle: op.sourceHandle } : {}) }];
        return;
      }
      case "remove_edge": {
        if (!edges.some((e) => e.id === op.id)) stop({ code: "invalid_edge", field: "id", message: `连线「${op.id}」不存在` });
        edges = edges.filter((e) => e.id !== op.id);
        return;
      }
    }
  };

  // 结果不与 ops 共用对象，调用方之后改 ops 不影响结果
  for (const [i, op] of structuredClone(parsed.data).entries()) {
    try {
      step(op);
    } catch (e) {
      if (!(e instanceof PatchError)) throw e;
      return { ok: false, op: i, issues: e.issues };
    }
  }
  return { ok: true, definition: placeNew({ ...definition, nodes, edges }, added, unplaced) };
}

// ───────────── 差异 ─────────────

export type FieldChange = { field: string; before: unknown; after: unknown };
export type DefinitionDiff = {
  added: WorkflowNode[];
  removed: WorkflowNode[];
  updated: { before: WorkflowNode; after: WorkflowNode; fields: FieldChange[] }[];
  addedEdges: WorkflowEdge[];
  removedEdges: WorkflowEdge[];
  /** 内容不变的节点数 */
  unchanged: number;
  empty: boolean;
};

/** 两份定义的内容差异。坐标与尺寸不算内容 */
export function diffDefinitions(before: WorkflowDefinition, after: WorkflowDefinition): DefinitionDiff {
  const old = new Map(before.nodes.map((n) => [n.id, n]));
  const kept = new Set(after.nodes.map((n) => n.id));
  const added = after.nodes.filter((n) => !old.has(n.id));
  const removed = before.nodes.filter((n) => !kept.has(n.id));
  const updated = after.nodes.flatMap((n) => {
    const was = old.get(n.id);
    const fields = was && was !== n ? changedFields(was, n) : [];
    return was && fields.length ? [{ before: was, after: n, fields }] : [];
  });
  const [oldEdges, newEdges] = [new Set(before.edges.map(edgeKey)), new Set(after.edges.map(edgeKey))];
  const addedEdges = after.edges.filter((e) => !oldEdges.has(edgeKey(e)));
  const removedEdges = before.edges.filter((e) => !newEdges.has(edgeKey(e)));
  return { added, removed, updated, addedEdges, removedEdges, unchanged: after.nodes.length - added.length - updated.length, empty: ![added, removed, updated, addedEdges, removedEdges].some((l) => l.length) };
}

function changedFields(before: WorkflowNode, after: WorkflowNode): FieldChange[] {
  const flat = (n: WorkflowNode) => new Map<string, unknown>([["name", n.name], ["type", n.type], ["parentId", n.parentId], ["onBranchFailure", n.onBranchFailure], ...Object.entries(n.config).map(([k, v]) => [`config.${k}`, v] as [string, unknown])]);
  const [a, b] = [flat(before), flat(after)];
  return [...new Set([...a.keys(), ...b.keys()])].filter((k) => JSON.stringify(a.get(k)) !== JSON.stringify(b.get(k))).map((field) => ({ field, before: a.get(field), after: b.get(field) }));
}
