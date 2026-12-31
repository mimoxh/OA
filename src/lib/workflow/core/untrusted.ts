/**
 * 防提示注入：外部 MCP 返回的内容不能进入 AI 的系统提示词，经其他节点转手的也不行。
 *
 * 沿引用把「沾上 MCP 内容」的值标出来，直到不再变化。引用了就算，不看表达式怎么用它。
 * HTTP 响应与 OA 只读数据来自别的系统，不因为请求里带了 MCP 内容而算沾上。
 * 开启了状态码分支的 HTTP 节点例外：对方的报错正文会交给后续节点，它的 body 与 contentType 按外部内容处理。没开启的不变，已发布的流程不受影响。
 */
import { ExpressionError, parseExpression, parseTemplate } from "./expression";
import type { Expr } from "./expression/ast";
import type { ActionCatalog, ValidationIssue, WorkflowDefinition, WorkflowNode } from "./types";

export type UntrustedOptions = {
  actions?: ActionCatalog;
  /** 封装了 MCP 工具的 Skill 节点 id */
  sources?: ReadonlySet<string>;
  /** Skill 节点 id → 会进入系统提示词的参数名 */
  systemArgs?: ReadonlyMap<string, ReadonlySet<string>>;
};

/** true 为整个输出，否则为沾上的字段 */
type Taint = true | ReadonlySet<string>;
type Taints = { nodes: Map<string, Taint>; loops: Map<string, Taint> };

function touches(e: Expr, taints: Taints): boolean {
  const path: string[] = [];
  let root = e;
  for (; root.type === "member"; root = root.object) path.unshift(root.key);
  if (root.type === "ident") {
    const owners = root.name === "nodes" ? taints.nodes : root.name === "loops" ? taints.loops : undefined;
    if (!owners) return false;
    // 整个引用 nodes 时按沾上处理
    if (!path.length) return owners.size > 0;
    const taint = owners.get(path[0]);
    return taint === true || (!!taint && (path.length === 1 ? taint.size > 0 : taint.has(path[1])));
  }
  switch (root.type) {
    case "index":
      return touches(root.object, taints) || touches(root.index, taints);
    case "call":
      return root.args.some((a) => touches(a, taints));
    case "unary":
      return touches(root.arg, taints);
    case "binary":
      return touches(root.left, taints) || touches(root.right, taints);
    case "ternary":
      return [root.test, root.then, root.else].some((x) => touches(x, taints));
    default:
      return false;
  }
}

/** 语法不对的由字段检查报错 */
function safely(check: () => boolean): boolean {
  try {
    return check();
  } catch (e) {
    if (e instanceof ExpressionError) return false;
    throw e;
  }
}

/** 模板引用了节点 nodeId 的 keys 里的哪些字段 */
export function fieldsInTemplate(source: string, nodeId: string, keys: readonly string[]): Set<string> {
  const uses = (key: string) => safely(() => parseTemplate(source).some((p) => p.type === "expr" && touches(p.expr, { nodes: new Map([[nodeId, new Set([key])]]), loops: new Map() })));
  return new Set(keys.filter(uses));
}

export function untrustedSystemIssues(definition: WorkflowDefinition, { actions, sources, systemArgs }: UntrustedOptions = {}): ValidationIssue[] {
  if (!sources?.size && !definition.nodes.some((n) => n.type === "mcp" || (n.type === "http" && n.config.statusBranches))) return [];
  const taints: Taints = { nodes: new Map(), loops: new Map() };
  const expression = (source: string) => !!source.trim() && safely(() => touches(parseExpression(source), taints));
  const template = (source: string) => safely(() => parseTemplate(source).some((p) => p.type === "expr" && touches(p.expr, taints)));
  const keysOf = (list: readonly { key: string; value: string }[]) => new Set(list.filter((x) => expression(x.value)).map((x) => x.key));

  const outputOf = (node: WorkflowNode): Taint => {
    switch (node.type) {
      case "mcp":
        return true;
      case "http":
        return new Set(node.config.statusBranches ? ["body", "contentType"] : []);
      case "transform":
        return keysOf(node.config.fields);
      case "ai":
        return template(node.config.prompt) || template(node.config.system ?? "") || new Set();
      case "skill":
        return sources?.has(node.id) || keysOf(node.config.args).size > 0 || new Set();
      case "action":
        // 写动作会回显标题等参数
        return (actions?.get(node.config.actionKey)?.effect !== "read" && keysOf(node.config.args).size > 0) || new Set();
      case "loop":
        return new Set(expression(node.config.result) ? ["results", "last"] : []);
      default:
        return new Set();
    }
  };
  const sizeOf = (t: Taint | undefined) => (t === true ? Infinity : (t?.size ?? 0));
  for (let changed = true; changed; ) {
    changed = false;
    const put = (to: Map<string, Taint>, id: string, taint: Taint) => {
      if (sizeOf(taint) <= sizeOf(to.get(id))) return;
      to.set(id, taint);
      changed = true;
    };
    for (const node of definition.nodes) {
      put(taints.nodes, node.id, outputOf(node));
      if (node.type !== "loop") continue;
      const { config } = node;
      put(taints.loops, node.id, new Set(config.mode === "forEach" ? (expression(config.items) ? ["item"] : []) : expression(config.result) ? ["previous"] : []));
    }
  }

  const issue = (nodeId: string, field: string): ValidationIssue => ({ code: "untrusted_system", nodeId, field, message: "系统提示词不能引用 MCP 或开启了状态码分支的 HTTP 节点返回的内容（包括经其他节点转手的），外部内容可能夹带指令。请改放到提示词里" });
  return definition.nodes.flatMap((node) => {
    if (node.type === "ai" && template(node.config.system ?? "")) return [issue(node.id, "config.system")];
    const guarded = node.type === "skill" ? systemArgs?.get(node.id) : undefined;
    return guarded && node.type === "skill" ? node.config.args.flatMap((a, i) => (guarded.has(a.key) && expression(a.value) ? [issue(node.id, `config.args.${i}.value`)] : [])) : [];
  });
}
