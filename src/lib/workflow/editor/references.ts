/** 表达式文本的处理：复制节点时改写引用，变量选择器生成插入内容 */
import { findClose } from "../core/expression/template";
import type { AvailableReference } from "../core/validate";
import type { WorkflowNode } from "../core/types";

const STRING = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'`;
/** nodes.<id>、nodes["<id>"]，loops 同理；先匹配它们，再整段跳过字符串 */
const REFERENCE = new RegExp(String.raw`(^|[^\p{L}\p{N}_."'])((?:nodes|loops)\s*)(?:(\.\s*)([\p{L}_][\p{L}\p{N}_]*)|(\[\s*["'])([^"'\\]*)(["']))|${STRING}`, "gu");

export type IdMap = ReadonlyMap<string, string>;

export const renameInExpression = (source: string, ids: IdMap): string =>
  source.replace(REFERENCE, (all, before?: string, root?: string, dot?: string, id?: string, open?: string, quoted?: string, close?: string) => {
    if (root === undefined) return all;
    return id !== undefined ? `${before}${root}${dot}${ids.get(id) ?? id}` : `${before}${root}${open}${ids.get(quoted!) ?? quoted}${close}`;
  });

/** 没有结束的 {{ 之后原样保留 */
export function renameInTemplate(source: string, ids: IdMap): string {
  let out = "";
  let at = 0;
  for (;;) {
    const open = source.indexOf("{{", at);
    const close = open === -1 ? -1 : findClose(source, open + 2);
    if (close === -1) return out + source.slice(at);
    out += source.slice(at, open + 2) + renameInExpression(source.slice(open + 2, close), ids);
    at = close;
  }
}

/** 改写节点配置里的全部引用 */
export function renameReferences<N extends WorkflowNode>(node: N, ids: IdMap): N;
export function renameReferences(node: WorkflowNode, ids: IdMap): WorkflowNode {
  const expr = (s: string) => renameInExpression(s, ids);
  const text = (s: string) => renameInTemplate(s, ids);
  const values = <T extends { value: string }>(list: readonly T[]) => list.map((x) => ({ ...x, value: expr(x.value) }));
  switch (node.type) {
    case "start":
      return node;
    case "end":
      return { ...node, config: { outputs: values(node.config.outputs) } };
    case "ai":
      return { ...node, config: { ...node.config, ...(node.config.system === undefined ? {} : { system: text(node.config.system) }), prompt: text(node.config.prompt) } };
    case "condition":
      return { ...node, config: { branches: node.config.branches.map((b) => ({ ...b, when: expr(b.when) })) } };
    case "transform":
      return { ...node, config: { fields: values(node.config.fields) } };
    case "loop":
      return node.config.mode === "forEach"
        ? { ...node, config: { ...node.config, items: expr(node.config.items), result: expr(node.config.result) } }
        : { ...node, config: { ...node.config, continueWhen: expr(node.config.continueWhen), result: expr(node.config.result) } };
    case "action":
      return { ...node, config: { ...node.config, args: values(node.config.args) } };
    case "mcp":
      return { ...node, config: { ...node.config, args: values(node.config.args) } };
    case "skill":
      return { ...node, config: { ...node.config, args: values(node.config.args) } };
    case "subflow":
      return { ...node, config: { ...node.config, args: values(node.config.args) } };
    case "js":
      return { ...node, config: { ...node.config, inputs: values(node.config.inputs) } };
    case "sql":
      return node.config.source === "oa" ? { ...node, config: { ...node.config, params: values(node.config.params) } } : { ...node, config: { ...node.config, params: values(node.config.params) } };
    case "delay":
      return node.config.mode === "until" ? { ...node, config: { ...node.config, until: expr(node.config.until) } } : node;
    case "approval":
      return { ...node, config: { ...node.config, title: text(node.config.title), args: values(node.config.args) } };
    case "http":
      return { ...node, config: { ...node.config, url: text(node.config.url), body: text(node.config.body), headers: node.config.headers.map((h) => ({ ...h, value: text(h.value) })) } };
  }
}

/** 选中变量后插入的文字；可能没有值的带上备用值，备用值按类型给 */
export function referenceText(ref: Pick<AvailableReference, "path" | "type" | "needsDefault">, template: boolean): string {
  const fallback = ref.type.kind === "number" ? "0" : ref.type.kind === "boolean" ? "false" : '""';
  const expression = ref.needsDefault ? `default(${ref.path}, ${fallback})` : ref.path;
  return template ? `{{ ${expression} }}` : expression;
}
