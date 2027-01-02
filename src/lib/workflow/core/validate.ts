/**
 * 流程定义校验，编辑器与服务端共用。
 * 草稿期只拦引用、表达式与结构错误，允许没填完；试运行与送审再查完整性、图结构、阶段能力与规模。
 */
import { moduleIssues } from "./action-modules";
import { ExpressionError, checkExpression, parseExpression, parseTemplate, type CheckIssue, type ExpressionScope, type RefResult } from "./expression";
import { ANY, BOOLEAN, NUMBER, STRING, arrayOf, isAssignable, nullable, objectOf, typeName, typeOfDecl, type ValueType } from "./expression/value-type";
import { REJECTED_HANDLE, TIMEOUT_HANDLE, canReject, isStatusPattern, isSuccessStatus, otherExits } from "./exits";
import { analyzeGraph, type GraphAnalysis, type GraphEdge } from "./graph";
import { JS_MEMORY_MB, JS_TIMEOUT_MS } from "../js-node-shared";
import { SQL_ROWS, SQL_TIMEOUT_MS } from "../sql-node-shared";
import { delayProblem, isFixedTime } from "./delay";
import { MAX_APPROVAL_TIMEOUT_HOURS, MAX_EDGES, MAX_ISSUES, MAX_LOOP_DEPTH, MAX_NODES, MAX_WHILE_ITERATIONS } from "./limits";
import { ELSE_HANDLE, parseDefinition } from "./schema";
import type { ActionCatalog, IssueCode, ValidateOptions, ValidationIssue, ValidationResult, WorkflowDefinition, WorkflowNode, WorkflowNodeType } from "./types";
import { untrustedSystemIssues } from "./untrusted";

const STAGE_A_TYPES: ReadonlySet<WorkflowNodeType> = new Set(["start", "end", "ai", "condition", "transform", "loop", "action"]);

type NodeOf<T extends WorkflowNodeType> = Extract<WorkflowNode, { type: T }>;
/** 表达式所在位置：某个节点上，或某个循环每轮结束时 */
type Place = { at: "node"; node: WorkflowNode } | { at: "loopEnd"; loop: NodeOf<"loop"> };
/** 循环节点上在每轮结束时求值的字段 */
const LOOP_END_FIELDS: ReadonlySet<string> = new Set(["config.continueWhen", "config.result"]);
type Report = (code: IssueCode, message: string, where?: Omit<ValidationIssue, "code" | "message">) => void;

export function validateDefinition(raw: unknown, options: ValidateOptions): ValidationResult {
  const parsed = parseDefinition(raw);
  if (!parsed.ok) return parsed;
  const { definition } = parsed;
  const issues: ValidationIssue[] = [];
  const report: Report = (code, message, where) => issues.push({ code, message, ...where });

  const model = buildModel(definition, options.actions, report);
  for (const node of definition.nodes) checkFields(model, node, report);
  issues.push(...untrustedSystemIssues(definition, { actions: options.actions }));
  // trial 也用于执行前与执行中的检查：动作目录调整不能让已发布的流程停掉
  if (options.actions && options.mode !== "trial") issues.push(...moduleIssues(definition));
  if (options.mode !== "draft") checkComplete(model, options, report);
  if (!issues.length) return parsed;

  // 整体问题在前，其余按节点在定义中的顺序
  const index = new Map(definition.nodes.map((n, i) => [n.id, i]));
  const rank = (i: ValidationIssue) => (i.nodeId === undefined ? -1 : (index.get(i.nodeId) ?? -1));
  return { ok: false, issues: issues.sort((a, b) => rank(a) - rank(b)).slice(0, MAX_ISSUES) };
}

// ───────────── 结构 ─────────────

type Model = {
  definition: WorkflowDefinition;
  nodes: ReadonlyMap<string, WorkflowNode>;
  /** 所在循环；顶层为 null。父节点不合法的按顶层处理 */
  parentOf: (node: WorkflowNode) => NodeOf<"loop"> | null;
  /** 某一层（循环 id，顶层为 null）的节点与图分析 */
  layers: ReadonlyMap<string | null, { nodes: WorkflowNode[]; edges: GraphEdge[]; graph: GraphAnalysis }>;
  actions: ActionCatalog | undefined;
  /** 循环相关表达式的类型 */
  resultTypes: Map<string, ValueType>;
  outputTypes: Map<WorkflowNode, ValueType>;
};

function buildModel(definition: WorkflowDefinition, actions: ActionCatalog | undefined, report: Report): Model {
  const nodes = new Map<string, WorkflowNode>();
  for (const n of definition.nodes) {
    if (nodes.has(n.id)) report("duplicate_id", `节点 id「${n.id}」重复`, { nodeId: n.id, field: "id" });
    else nodes.set(n.id, n);
  }

  const rawParent = (n: WorkflowNode) => {
    const p = n.parentId === undefined ? undefined : nodes.get(n.parentId);
    return p?.type === "loop" ? p : null;
  };
  const parents = new Map<string, NodeOf<"loop"> | null>();
  for (const n of nodes.values()) {
    const seen = new Set<WorkflowNode>([n]);
    let p = rawParent(n);
    while (p && !seen.has(p)) {
      seen.add(p);
      p = rawParent(p);
    }
    const parent = p ? null : rawParent(n);
    if (n.parentId !== undefined && !parent) report("invalid_parent", p ? "循环之间互相嵌套" : "所在的循环不存在，或不是循环节点", { nodeId: n.id, field: "parentId" });
    parents.set(n.id, parent);
  }

  const layers = new Map<string | null, { nodes: WorkflowNode[]; edges: GraphEdge[] }>([[null, { nodes: [], edges: [] }]]);
  for (const n of nodes.values()) if (n.type === "loop") layers.set(n.id, { nodes: [], edges: [] });
  const layerId = (id: string) => parents.get(id)?.id ?? null;
  for (const n of nodes.values()) layers.get(layerId(n.id))!.nodes.push(n);

  const edgeIds = new Set<string>();
  const seenEdges = new Set<string>();
  for (const e of definition.edges) {
    const source = nodes.get(e.source);
    const target = nodes.get(e.target);
    const handle = e.sourceHandle ?? null;
    const key = `${e.source}:${handle ?? ""}>${e.target}`;
    const problem = edgeIds.has(e.id)
      ? "连线 id 重复"
      : !source || !target
        ? "连线的起点或终点不存在"
        : layerId(source.id) !== layerId(target.id)
          ? "连线不能跨越循环边界"
          : source.type === "end" || target.type === "start"
            ? "不能从结束节点连出，也不能连入开始节点"
            : source.type === "condition"
              ? !handle || !handlesOf(source, actions)!.includes(handle)
                ? "连线没有对应的条件分支"
                : null
              : !handle || handlesOf(source, actions)?.includes(handle)
                ? null
                : handle === REJECTED_HANDLE
                  ? "只有人工审批、OA 写动作、Skill 与子流程有「未通过」出口"
                  : handle === TIMEOUT_HANDLE
                    ? "只有设了到期走「超时」出口的人工审批才有这个出口"
                    : "连线指定的出口不存在";
    const message = problem ?? (seenEdges.has(key) ? "连线重复" : null);
    edgeIds.add(e.id);
    seenEdges.add(key);
    if (message) report("invalid_edge", message, { edgeId: e.id });
    else layers.get(layerId(e.source))!.edges.push({ source: e.source, target: e.target, handle: handle ?? (handlesOf(source!, actions) ? PASSED : null) });
  }

  return {
    definition,
    nodes,
    parentOf: (n) => parents.get(n.id) ?? null,
    layers: new Map([...layers].map(([id, layer]) => [id, { ...layer, graph: analyzeLayer(id, layer, actions) }])),
    actions,
    resultTypes: new Map(),
    outputTypes: new Map(),
  };
}

function analyzeLayer(id: string | null, { nodes, edges }: { nodes: WorkflowNode[]; edges: GraphEdge[] }, actions: ActionCatalog | undefined): GraphAnalysis {
  const targets = new Set(edges.map((e) => e.target));
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return analyzeGraph({
    nodeIds: nodes.map((n) => n.id),
    edges,
    entries: nodes.filter((n) => (id === null ? n.type === "start" : !targets.has(n.id))).map((n) => n.id),
    handlesOf: (nodeId) => handlesOf(byId.get(nodeId)!, actions),
    continuesOnFailure: (nodeId) => byId.get(nodeId)!.onBranchFailure === "continue",
  });
}

/** 图分析里给「通过」「成功」出口的名称：定义中这条连线不带 sourceHandle */
const PASSED = "";

/** 只会走通其中一个的出口；走通全部出边的节点为 null */
function handlesOf(node: WorkflowNode, actions: ActionCatalog | undefined): string[] | null {
  if (node.type === "condition") return [...node.config.branches.map((b) => b.id), ELSE_HANDLE];
  if (node.type === "http" && node.config.statusBranches) return [PASSED, ...node.config.statusBranches.map((b) => b.id), ELSE_HANDLE];
  if (!canReject(node.type) || (node.type === "action" && actions?.get(node.config.actionKey)?.effect === "read")) return null;
  return [PASSED, ...otherExits(node)];
}

/** 由近及远的所在循环 */
function enclosingLoops(model: Model, place: Place): NodeOf<"loop">[] {
  const out: NodeOf<"loop">[] = [];
  for (let l = place.at === "loopEnd" ? place.loop : model.parentOf(place.node); l; l = model.parentOf(l)) out.push(l);
  return out;
}

// ───────────── 变量与类型 ─────────────

function scopeAt(model: Model, place: Place): ExpressionScope {
  const loops = enclosingLoops(model, place);
  return {
    node: (id) => resolveNode(model, place, loops, id),
    loop: (id) => {
      const loop = model.nodes.get(id);
      if (loop?.type !== "loop") return { code: "unknown_node", message: `循环「${id}」不存在` };
      if (!loops.includes(loop)) return { code: "loop_scope", message: `「${id}」的循环变量只能在它的循环体内使用` };
      return { type: loopVariables(model, loop), mayNotRun: false };
    },
  };
}

function resolveNode(model: Model, place: Place, loops: readonly NodeOf<"loop">[], id: string): RefResult {
  const node = model.nodes.get(id);
  if (!node) return { code: "unknown_node", message: `节点「${id}」不存在` };
  const layer = model.parentOf(node);
  // 引用者在 node 那一层里的代表：引用者自己，或包着引用者的那个循环；null 为该层循环的每轮结束时
  let from: WorkflowNode | null;
  if (place.at === "loopEnd" && layer === place.loop) from = null;
  else {
    const chain: WorkflowNode[] = [...(place.at === "node" ? [place.node] : []), ...loops];
    const found = chain.find((n) => model.parentOf(n) === layer);
    if (!found) return { code: "loop_scope", message: `节点「${id}」在循环体内，循环外只能使用循环节点的输出` };
    from = found;
  }
  const { graph } = model.layers.get(layer?.id ?? null)!;
  if (from && (from === node || !graph.isUpstream(id, from.id))) {
    return { code: "not_upstream", message: from !== node ? `节点「${id}」不在上游，此时还没有结果` : place.at === "node" && place.node === node ? "不能引用自己的输出" : "循环体内不能引用所在循环的输出" };
  }
  return { type: cachedOutputType(model, node), mayNotRun: !(from ? graph.alwaysRunsBefore(id, from.id) : graph.alwaysRuns(id)) };
}

/** 编辑器变量选择器的一个候选。needsDefault：可能没有值，须包在 default() 里 */
export type AvailableReference = { path: string; ownerId: string; kind: "node" | "loop"; type: ValueType; needsDefault: boolean };

/** 对象字段最多展开的层数 */
const MAX_REFERENCE_DEPTH = 4;

/** 在节点的某个字段里能引用的全部变量，与校验用同一套规则。definition 须是已解析过的定义 */
export function availableReferences(definition: WorkflowDefinition, nodeId: string, field: string, actions?: ActionCatalog): AvailableReference[] {
  const model = buildModel(definition, actions, () => {});
  const node = model.nodes.get(nodeId);
  if (!node) return [];
  const place: Place = node.type === "loop" && LOOP_END_FIELDS.has(field) ? { at: "loopEnd", loop: node } : { at: "node", node };
  const loops = enclosingLoops(model, place);
  const out: AvailableReference[] = [];
  const expand = (owner: Pick<AvailableReference, "ownerId" | "kind">, path: string, type: ValueType, needsDefault: boolean, depth: number) => {
    const optional = needsDefault || !!type.nullable;
    // 节点本身是固定字段的对象时只列字段；类型未知的节点（如 OA 动作）才整个引用
    if (depth > 0 || type.kind !== "object") out.push({ ...owner, path, type, needsDefault: optional });
    if (type.kind === "object" && depth < MAX_REFERENCE_DEPTH) for (const [key, t] of type.fields) expand(owner, `${path}.${key}`, t, optional, depth + 1);
  };
  for (const loop of loops) expand({ ownerId: loop.id, kind: "loop" }, `loops.${loop.id}`, loopVariables(model, loop), false, 0);
  for (const { id } of model.nodes.values()) {
    const ref = resolveNode(model, place, loops, id);
    if (!("code" in ref)) expand({ ownerId: id, kind: "node" }, `nodes.${id}`, ref.type, ref.mayNotRun, 0);
  }
  return out;
}

function cachedOutputType(model: Model, node: WorkflowNode): ValueType {
  // 循环的类型可能正在推断中，不能缓存
  if (node.type === "loop") return outputType(model, node);
  const type = model.outputTypes.get(node) ?? outputType(model, node);
  model.outputTypes.set(node, type);
  return type;
}

function outputType(model: Model, node: WorkflowNode): ValueType {
  switch (node.type) {
    case "start":
      return objectOf(node.config.fields.map((f) => [f.key, f.required ? typeOfDecl(f.type) : nullable(typeOfDecl(f.type))] as const));
    case "ai":
      return node.config.output.mode === "text" ? objectOf([["text", STRING]]) : objectOf(node.config.output.fields.map((f) => [f.key, typeOfDecl(f.type)] as const));
    case "condition":
      return objectOf([["branch", STRING]]);
    case "transform":
      return objectOf(node.config.fields.map((f) => [f.key, typeOfDecl(f.type)] as const));
    case "loop": {
      const result = loopResultType(model, node);
      return objectOf([["count", NUMBER], node.config.mode === "forEach" ? ["results", arrayOf(result)] : ["last", result]]);
    }
    case "action": {
      const output = model.actions?.get(node.config.actionKey)?.output;
      return output ? typeOfDecl(output) : ANY;
    }
    case "http":
      return objectOf([["status", NUMBER], ["contentType", nullable(STRING)], ["body", ANY]]);
    case "approval":
      return objectOf([["status", STRING], ["approvalId", STRING], ["no", STRING], ["comment", nullable(STRING)]]);
    case "sql":
      return objectOf([["rows", arrayOf(ANY)], ["rowCount", NUMBER], ["truncated", BOOLEAN], ...(node.config.source === "external" ? [["affectedRows", nullable(NUMBER)] as const] : [])]);
    case "delay":
      return objectOf([["until", STRING]]);
    case "subflow":
      return objectOf([["status", STRING], ["runId", STRING], ["output", ANY]]);
    case "end":
      return objectOf([]);
    default:
      return ANY;
  }
}

function loopVariables(model: Model, loop: NodeOf<"loop">): ValueType {
  // previous 的类型取决于 result，而 result 又可能用到 previous，按 any 处理
  if (loop.config.mode === "while") return objectOf([["index", NUMBER], ["previous", nullable(ANY)]]);
  const items = inferType(model, `${loop.id}.items`, loop.config.items, { at: "node", node: loop });
  return objectOf([["index", NUMBER], ["item", items.kind === "array" ? items.item : ANY]]);
}

const loopResultType = (model: Model, loop: NodeOf<"loop">) => inferType(model, `${loop.id}.result`, loop.config.result, { at: "loopEnd", loop });

/** 循环相关表达式的类型；有错误时为 any，错误由 checkFields 报告 */
function inferType(model: Model, key: string, source: string, place: Place): ValueType {
  const cached = model.resultTypes.get(key);
  if (cached) return cached;
  // 先占位，循环体互相引用或嵌套过深时不会无限递归
  model.resultTypes.set(key, ANY);
  if (!source.trim() || enclosingLoops(model, place).length > MAX_LOOP_DEPTH) return ANY;
  let type = ANY;
  try {
    const checked = checkExpression(parseExpression(source), scopeAt(model, place));
    if (!checked.issues.length) type = checked.type;
  } catch (e) {
    if (!(e instanceof ExpressionError)) throw e;
  }
  model.resultTypes.set(key, type);
  return type;
}

// ───────────── 各字段 ─────────────

const fromError = (e: unknown): CheckIssue => {
  if (!(e instanceof ExpressionError)) throw e;
  // 解析阶段只会抛出语法、超限与禁止访问
  return { code: e.code === "limit" ? "expression_limit" : e.code === "forbidden" ? "forbidden" : "syntax", message: e.message, pos: e.pos };
};

/** 检查节点里已填写的表达式、模板与重复键；空字段由 checkComplete 处理 */
function checkFields(model: Model, node: WorkflowNode, report: Report): void {
  const here: Place = { at: "node", node };
  const add = (field: string, list: readonly CheckIssue[]) => list.forEach((i) => report(i.code, i.message, { nodeId: node.id, field, pos: i.pos }));

  const expression = (field: string, source: string, want: ValueType, place: Place = here) => {
    if (!source.trim()) return;
    try {
      const { type, issues } = checkExpression(parseExpression(source), scopeAt(model, place));
      if (issues.length) add(field, issues);
      else if (type.nullable && !want.nullable && want.kind !== "any") add(field, [{ code: "nullable", message: "结果可能为空，请用 default() 给出备用值", pos: 0 }]);
      else if (type.kind !== "null" && !isAssignable(type, want)) add(field, [{ code: "type_mismatch", message: `应为${typeName(want)}，实际为${typeName(type)}`, pos: 0 }]);
    } catch (e) {
      add(field, [fromError(e)]);
    }
  };
  const template = (field: string, source: string) => {
    try {
      const scope = scopeAt(model, here);
      for (const part of parseTemplate(source)) if (part.type === "expr") add(field, checkExpression(part.expr, scope).issues.map((i) => ({ ...i, pos: i.pos + part.offset })));
    } catch (e) {
      add(field, [fromError(e)]);
    }
  };
  const uniqueKeys = (field: string, list: readonly { key?: string; id?: string }[]) => {
    const name = (x: { key?: string; id?: string }) => (x.key ?? x.id)!;
    const seen = new Set<string>();
    list.forEach((x, i) => {
      if (seen.has(name(x))) report("duplicate_key", `「${name(x)}」重复`, { nodeId: node.id, field: `${field}.${i}.${x.key === undefined ? "id" : "key"}` });
      seen.add(name(x));
    });
  };
  const pairs = (field: string, list: readonly { key: string; value: string }[], typeOf: (key: string) => ValueType = () => ANY) => {
    uniqueKeys(field, list);
    list.forEach((a, i) => expression(`${field}.${i}.value`, a.value, typeOf(a.key)));
  };
  const args = (list: readonly { key: string; value: string }[], typeOf?: (key: string) => ValueType) => pairs("config.args", list, typeOf);

  const checkStatusBranches = ({ config: { statusBranches = [], simulation } }: NodeOf<"http">) => {
    uniqueKeys("config.statusBranches", statusBranches.map((b) => ({ id: b.id })));
    const seen = new Set<string>();
    statusBranches.forEach(({ status }, i) => {
      if (!status) return;
      const at = { nodeId: node.id, field: `config.statusBranches.${i}.status` };
      if (!isStatusPattern(status)) report("invalid_schema", "请填写 400–599 的状态码，或 4xx、5xx", at);
      else if (seen.has(status)) report("duplicate_key", `状态码「${status}」重复`, at);
      seen.add(status);
    });
    if (simulation?.status && !isSuccessStatus(simulation.status) && !isStatusPattern(String(simulation.status))) {
      report("invalid_schema", "模拟状态码须为 200–299 或 400–599", { nodeId: node.id, field: "config.simulation.status" });
    }
  };

  switch (node.type) {
    case "start":
      return uniqueKeys("config.fields", node.config.fields);
    case "end":
      uniqueKeys("config.outputs", node.config.outputs);
      return node.config.outputs.forEach((o, i) => expression(`config.outputs.${i}.value`, o.value, ANY));
    case "ai":
      template("config.system", node.config.system ?? "");
      template("config.prompt", node.config.prompt);
      return node.config.output.mode === "fields" ? uniqueKeys("config.output.fields", node.config.output.fields) : undefined;
    case "condition":
      uniqueKeys("config.branches", node.config.branches.map((b) => ({ id: b.id })));
      return node.config.branches.forEach((b, i) => expression(`config.branches.${i}.when`, b.when, BOOLEAN));
    case "transform":
      uniqueKeys("config.fields", node.config.fields);
      return node.config.fields.forEach((f, i) => expression(`config.fields.${i}.value`, f.value, typeOfDecl(f.type)));
    case "loop": {
      const end: Place = { at: "loopEnd", loop: node };
      if (node.config.mode === "forEach") expression("config.items", node.config.items, arrayOf(ANY));
      else expression("config.continueWhen", node.config.continueWhen, BOOLEAN, end);
      return expression("config.result", node.config.result, ANY, end);
    }
    case "action": {
      const inputs = new Map(model.actions?.get(node.config.actionKey)?.inputs.map((i) => [i.key, i.required ? typeOfDecl(i.type) : nullable(typeOfDecl(i.type))]));
      return args(node.config.args, (key) => inputs.get(key) ?? ANY);
    }
    case "http":
      template("config.url", node.config.url);
      node.config.headers.forEach((h, i) => template(`config.headers.${i}.value`, h.value));
      template("config.body", node.config.body);
      return checkStatusBranches(node);
    case "approval":
      template("config.title", node.config.title);
      return args(node.config.args);
    case "mcp":
    case "skill":
    case "subflow":
      return args(node.config.args);
    case "js":
      return pairs("config.inputs", node.config.inputs);
    case "sql":
      return pairs("config.params", node.config.params);
    case "delay":
      if (node.config.mode === "until" && !isFixedTime(node.config.until)) expression("config.until", node.config.until, ANY);
      return;
  }
}

// ───────────── 试运行 / 送审 ─────────────

function checkComplete(model: Model, { stage = "B" }: ValidateOptions, report: Report): void {
  const { definition, layers } = model;
  if (definition.nodes.length > MAX_NODES) report("too_many_nodes", `节点不能超过 ${MAX_NODES} 个`);
  if (definition.edges.length > MAX_EDGES) report("too_many_edges", `连线不能超过 ${MAX_EDGES} 条`);

  const top = layers.get(null)!;
  const starts = top.nodes.filter((n) => n.type === "start").map((n) => n.id);
  const ends = top.nodes.filter((n) => n.type === "end").map((n) => n.id);
  if (!starts.length) report("missing_start", "缺少开始节点");
  if (!ends.length) report("missing_end", "缺少结束节点");
  for (const id of starts.slice(1)) report("multiple_start", "只能有一个开始节点", { nodeId: id });

  // 缺开始或结束时不再逐个节点报告走不通
  const reachable = starts.length ? top.graph.reachableFrom(starts) : null;
  const finishing = ends.length ? top.graph.canReach(ends) : null;
  for (const { id } of top.nodes) {
    if (reachable && !reachable.has(id)) report("unreachable", "从开始节点走不到这里", { nodeId: id });
    else if (finishing && !finishing.has(id)) report("dead_end", "从这里走不到结束节点", { nodeId: id });
  }

  for (const { graph } of layers.values()) {
    if (graph.cycle) report("cycle", `连线形成了环：${[...graph.cycle, graph.cycle[0]].join(" → ")}。需要重复执行请用循环节点`, { nodeId: graph.cycle[0] });
  }
  for (const node of model.nodes.values()) checkNodeComplete(model, node, stage, report);
}

function checkNodeComplete(model: Model, node: WorkflowNode, stage: "A" | "B", report: Report): void {
  const at = (field?: string) => ({ nodeId: node.id, ...(field ? { field } : {}) });
  const required = (field: string, value: string, label: string) => {
    if (!value.trim()) report("required", `请填写${label}`, at(field));
  };
  const requiredList = <T>(field: string, list: readonly T[], valueKey: string, value: (x: T) => string, label: string) => list.forEach((x, i) => required(`${field}.${i}.${valueKey}`, value(x), label));
  const args = (list: readonly { key: string; value: string }[]) => requiredList("config.args", list, "value", (a) => a.value, "参数值");
  const range = (field: string, value: number, { min, max }: { min: number; max: number }, label: string) => {
    if (value < min || value > max) report("out_of_range", `${label}应为 ${min} 到 ${max}`, at(field));
  };

  if (stage === "A" && !STAGE_A_TYPES.has(node.type)) report("node_not_available", "当前版本还不能运行这类节点", at("type"));
  const parent = model.parentOf(node);
  const wiredHandles = () => new Set(model.layers.get(parent?.id ?? null)!.edges.filter((e) => e.source === node.id).map((e) => e.handle));

  switch (node.type) {
    case "start":
      if (parent) report("invalid_parent", "开始节点不能放在循环体内", at("parentId"));
      return;
    case "end":
      if (parent) report("invalid_parent", "结束节点不能放在循环体内", at("parentId"));
      return requiredList("config.outputs", node.config.outputs, "value", (o) => o.value, "输出值");
    case "ai":
      if (node.config.mode === "direct") {
        if (!node.config.providerId?.trim()) report("required", "请选择模型服务", at("config.providerId"));
      } else if (!node.config.agentId?.trim()) report("required", "请选择助手", at("config.agentId"));
      required("config.prompt", node.config.prompt, "提示词");
      if (node.config.output.mode === "fields" && !node.config.output.fields.length) report("required", "请至少添加一个输出字段", at("config.output.fields"));
      return;
    case "condition": {
      if (!node.config.branches.length) report("required", "请至少添加一个分支", at("config.branches"));
      requiredList("config.branches", node.config.branches, "when", (b) => b.when, "分支条件");
      const wired = wiredHandles();
      node.config.branches.forEach((b, i) => {
        if (!wired.has(b.id)) report("branch_unconnected", `分支「${b.label || b.id}」没有连线`, at(`config.branches.${i}`));
      });
      // 循环体没有结束节点，「否则」不连线表示这一轮到此为止
      if (!parent && !wired.has(ELSE_HANDLE)) report("branch_unconnected", "「否则」没有连线", at("config.else"));
      return;
    }
    case "transform":
      if (!node.config.fields.length) report("required", "请至少添加一个字段", at("config.fields"));
      return requiredList("config.fields", node.config.fields, "value", (f) => f.value, "字段的值");
    case "loop":
      if (node.config.mode === "forEach") required("config.items", node.config.items, "要遍历的列表");
      else {
        required("config.continueWhen", node.config.continueWhen, "继续循环的条件");
        if (node.config.maxIterations > MAX_WHILE_ITERATIONS) report("too_many_iterations", `条件循环最多 ${MAX_WHILE_ITERATIONS} 次`, at("config.maxIterations"));
      }
      if (!model.layers.get(node.id)!.nodes.length) report("empty_loop", "循环体内没有节点", at());
      if (enclosingLoops(model, { at: "loopEnd", loop: node }).length > MAX_LOOP_DEPTH) report("loop_too_deep", `循环最多嵌套 ${MAX_LOOP_DEPTH} 层`, at());
      return;
    case "action": {
      const { actionKey } = node.config;
      if (!actionKey.trim()) return report("required", "请选择动作", at("config.actionKey"));
      const spec = model.actions?.get(actionKey);
      if (!spec) return report("unknown_action", `动作「${actionKey}」不存在或不可用`, at("config.actionKey"));
      if (stage === "A" && spec.effect !== "read") report("write_not_allowed", "当前版本只能使用只读动作", at("config.actionKey"));
      args(node.config.args);
      node.config.args.forEach((a, i) => {
        if (!spec.inputs.some((s) => s.key === a.key)) report("unknown_field", `动作没有参数「${a.key}」`, at(`config.args.${i}.key`));
      });
      for (const s of spec.inputs) if (s.required && !node.config.args.some((a) => a.key === s.key)) report("required", `请填写参数「${s.key}」`, at("config.args"));
      return;
    }
    case "http":
      if (!node.config.connectionId?.trim()) report("required", "请选择 HTTP 连接", at("config.connectionId"));
      required("config.url", node.config.url, "请求路径");
      if (node.config.simulation?.status === 0) report("required", "请填写模拟状态码", at("config.simulation.status"));
      if (node.config.statusBranches) {
        const wired = wiredHandles();
        node.config.statusBranches.forEach((b, i) => {
          required(`config.statusBranches.${i}.status`, b.status, "状态码");
          if (!wired.has(b.id)) report("branch_unconnected", `状态码「${b.status || b.id}」没有连线`, at(`config.statusBranches.${i}`));
        });
        // 与条件节点一样，循环体里不连线表示这一轮到此为止
        if (!parent && !wired.has(PASSED)) report("branch_unconnected", "「成功」没有连线", at("config.statusBranches"));
        if (!parent && !wired.has(ELSE_HANDLE)) report("branch_unconnected", "「其他」没有连线", at("config.statusBranches"));
      }
      return;
    case "mcp":
      required("config.serverId", node.config.serverId, "MCP Server");
      required("config.toolName", node.config.toolName, "工具");
      return args(node.config.args);
    case "skill":
      required("config.skillId", node.config.skillId, "Skill");
      return args(node.config.args);
    case "approval":
      required("config.flowKey", node.config.flowKey, "审批流程");
      required("config.title", node.config.title, "审批标题");
      if (node.config.timeoutHours === undefined && node.config.onTimeout) report("required", "请填写等待多久算超时", at("config.timeoutHours"));
      if (node.config.timeoutHours !== undefined && !node.config.onTimeout) report("required", "请选择超时后怎么处理", at("config.onTimeout"));
      if ((node.config.timeoutHours ?? 0) > MAX_APPROVAL_TIMEOUT_HOURS) report("out_of_range", `超时最长 30 天（${MAX_APPROVAL_TIMEOUT_HOURS} 小时）`, at("config.timeoutHours"));
      return args(node.config.args);
    case "js":
      required("config.code", node.config.code, "脚本");
      range("config.timeoutMs", node.config.timeoutMs, JS_TIMEOUT_MS, "超时毫秒数");
      range("config.memoryMb", node.config.memoryMb, JS_MEMORY_MB, "内存 MB 数");
      return requiredList("config.inputs", node.config.inputs, "value", (x) => x.value, "输入的值");
    case "sql":
      if (node.config.source === "external" && !node.config.databaseId?.trim()) report("required", "请选择外部数据库", at("config.databaseId"));
      required("config.statement", node.config.statement, "SQL 语句");
      range("config.maxRows", node.config.maxRows, SQL_ROWS, "行数上限");
      range("config.timeoutMs", node.config.timeoutMs, SQL_TIMEOUT_MS, "超时毫秒数");
      return requiredList("config.params", node.config.params, "value", (x) => x.value, "参数值");
    case "delay": {
      const problem = delayProblem(node.config);
      if (problem) report(node.config.mode === "until" ? "required" : "out_of_range", problem, at(node.config.mode === "until" ? "config.until" : "config.amount"));
      return;
    }
    case "subflow":
      if (!node.config.workflowId?.trim()) report("required", "请选择子流程", at("config.workflowId"));
      return args(node.config.args);
  }
}
