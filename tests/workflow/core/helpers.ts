import type { ActionCatalog, IssueCode, ValidateOptions, ValidationIssue } from "@/lib/workflow/core/types";
import { validateDefinition } from "@/lib/workflow/core/validate";

export type RawNode = { id: string; type: string; name: string; parentId?: string; onBranchFailure?: string; position: { x: number; y: number }; config: Record<string, unknown> };
export type RawEdge = { id: string; source: string; target: string; sourceHandle?: string };

const node = (id: string, type: string, config: Record<string, unknown>, parentId?: string): RawNode => ({ id, type, name: id, position: { x: 0, y: 0 }, config, ...(parentId ? { parentId } : {}) });

export const str = { type: "string" };
export const num = { type: "number" };

export const start = (fields: { key: string; type: unknown; required?: boolean }[] = [{ key: "topic", type: str }, { key: "count", type: num }], id = "start") =>
  node(id, "start", { fields: fields.map((f) => ({ required: true, ...f })) });
export const end = (value = "", id = "end") => node(id, "end", { outputs: value ? [{ key: "out", value }] : [] });
export const ai = (id: string, prompt = "写一段话", parentId?: string) => node(id, "ai", { agentId: "helper", prompt, output: { mode: "text" } }, parentId);
/** 单字段 v 的取值节点 */
export const set = (id: string, value = "1", type: unknown = num, parentId?: string) => node(id, "transform", { fields: [{ key: "v", type, value }] }, parentId);
export const cond = (id: string, when = "true", parentId?: string) => node(id, "condition", { branches: [{ id: "yes", label: "是", when }] }, parentId);
export const each = (id: string, items: string, result = "", parentId?: string) => node(id, "loop", { mode: "forEach", items, result }, parentId);
export const until = (id: string, continueWhen: string, maxIterations = 5, result = "", parentId?: string) => node(id, "loop", { mode: "while", continueWhen, maxIterations, result }, parentId);
export const action = (id: string, actionKey: string, args: { key: string; value: string }[] = []) => node(id, "action", { actionKey, args });
export const raw = node;

/** "a>b"，条件分支写 "c:yes>b" */
export const def = (nodes: RawNode[], edges: string[]) => ({
  schemaVersion: 1,
  nodes,
  edges: edges.map((e, i): RawEdge => {
    const [from, target] = e.split(">");
    const [source, sourceHandle] = from.split(":");
    return { id: `e${i}`, source, target, ...(sourceHandle ? { sourceHandle } : {}) };
  }),
});

export const catalog: ActionCatalog = new Map([
  ["task.list", { effect: "read", inputs: [{ key: "keyword", type: { type: "string" }, required: true }, { key: "limit", type: { type: "number" }, required: false }], output: { type: "object", fields: [{ key: "total", type: { type: "number" } }] } }],
  ["task.create", { effect: "write", inputs: [] }],
]);

export const issuesOf = (d: unknown, options: Partial<ValidateOptions> = {}): ValidationIssue[] => validateDefinition(d, { mode: "draft", actions: catalog, ...options }).issues;
/** 便于断言的 "nodeId|field|code" */
export const brief = (d: unknown, options: Partial<ValidateOptions> = {}) => issuesOf(d, options).map((i) => `${i.nodeId ?? ""}|${i.field ?? ""}|${i.code satisfies IssueCode}`);
