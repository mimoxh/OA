/** 节点库：分组、名称、说明与新建时的配置 */
import { actionsOfDomain, aiActionMeta } from "@/lib/ai/actions/catalog";
import { ACTION_MODULES, ACTION_MODULE_META, type ActionModule } from "../core/action-modules";
import { delayRule } from "../core/delay";
import { TIMEOUT_HANDLE, otherExits } from "../core/exits";
import { ELSE_HANDLE } from "../core/schema";
import type { WorkflowNode, WorkflowNodeType } from "../core/types";
import type { EditorOptions } from "../definitions-shared";
import { DEFAULT_JS_CODE, JS_MEMORY_MB, JS_TIMEOUT_MS } from "../js-node-shared";
import { SQL_ROWS, SQL_TIMEOUT_MS } from "../sql-node-shared";

/** 节点库条目。OA 动作按业务模块分成多个条目，type 都是 action；hidden 的不在节点库列出，只用来显示旧节点 */
export type NodeKind = { type: WorkflowNodeType; module?: ActionModule; label: string; hint: string; hidden?: boolean };
/** 条目的键：拖放数据、新建节点与图标都用它，不能只用 type */
export type NodeKindKey = WorkflowNodeType | `action:${ActionModule}`;

export const NODE_GROUPS: readonly { label: string; kinds: readonly NodeKind[] }[] = [
  {
    label: "OA 业务",
    kinds: ACTION_MODULES.map((module) => ({ type: "action", module, ...ACTION_MODULE_META[module] })),
  },
  {
    label: "流程",
    kinds: [
      { type: "start", label: "开始", hint: "流程的入口，定义需要填写的输入" },
      { type: "end", label: "结束", hint: "流程的出口，定义输出结果" },
      { type: "condition", label: "条件分支", hint: "从上到下取第一个成立的分支" },
      { type: "loop", label: "循环", hint: "逐项处理列表，或满足条件时重复" },
      { type: "delay", label: "等待", hint: "等一段时间，或等到某个时刻" },
      { type: "subflow", label: "子流程", hint: "运行另一个已发布的流程，等它结束后取回结果" },
    ],
  },
  {
    label: "处理",
    kinds: [
      { type: "ai", label: "AI 调用", hint: "用提示词生成文字或结构化字段" },
      { type: "transform", label: "数据转换", hint: "用表达式计算新的字段" },
      { type: "js", label: "JS 脚本", hint: "用一段 JavaScript 处理数据，不能访问网络和文件" },
      { type: "action", label: "OA 动作", hint: "查询或修改 OA 里的数据", hidden: true },
      { type: "approval", label: "人工审批", hint: "发起审批并等待结果，不触发业务记账" },
    ],
  },
  {
    label: "能力",
    kinds: [
      { type: "skill", label: "Skill", hint: "调用已登记的 Skill" },
      { type: "mcp", label: "MCP 工具", hint: "调用外部 MCP Server 的工具" },
      { type: "http", label: "HTTP 请求", hint: "请求外部接口" },
      { type: "sql", label: "SQL 查询", hint: "查询 OA 数据，或读写登记的外部数据库" },
    ],
  },
];

export const kindKey = (kind: Pick<NodeKind, "type" | "module">): NodeKindKey => (kind.module ? `action:${kind.module}` : kind.type);

const KINDS = new Map<string, NodeKind>(NODE_GROUPS.flatMap((g) => g.kinds).map((k) => [kindKey(k), k]));
export const nodeKind = (key: NodeKindKey): NodeKind => KINDS.get(key)!;
/** 外来的文字（拖放数据）是不是条目的键 */
export const parseKindKey = (text: string): NodeKindKey | null => (KINDS.has(text) ? (text as NodeKindKey) : null);
/** 节点对应的条目。没有 module 的 OA 动作节点是旧写法，对应通用的「OA 动作」 */
export const nodeKindOf = (node: WorkflowNode): NodeKind => nodeKind(node.type === "action" ? kindKey({ type: "action", module: node.config.module }) : node.type);
export const nodeTitle = (node: WorkflowNode) => node.name.trim() || nodeKindOf(node).label;

/** 节点库里的一项；actions 是因搜索命中的动作名，节点名本身命中或没有搜索时为空 */
export type LibraryItem = { kind: NodeKind; actions: string[] };

/** 节点库显示的内容：按节点名、说明、动作名、动作 ID 与动作说明筛选，不含隐藏的条目与空的分组 */
export function searchLibrary(query: string): { label: string; items: LibraryItem[] }[] {
  const q = query.trim().toLowerCase();
  const hit = (...texts: string[]) => texts.some((t) => t.toLowerCase().includes(q));
  return NODE_GROUPS.flatMap(({ label, kinds }) => {
    const items = kinds.flatMap((kind): LibraryItem[] => {
      if (kind.hidden) return [];
      if (!q || hit(kind.label)) return [{ kind, actions: [] }];
      const actions = kind.module ? actionsOfDomain(kind.module).filter((a) => hit(a.label, a.name, a.description)).map((a) => a.label) : [];
      return actions.length || hit(kind.hint) ? [{ kind, actions }] : [];
    });
    return items.length ? [{ label, items }] : [];
  });
}

/** 新建节点的初始配置 */
export function initialConfig(key: NodeKindKey): Pick<WorkflowNode, "type" | "config"> {
  const { type, module } = nodeKind(key);
  switch (type) {
    case "start":
      return { type, config: { fields: [] } };
    case "end":
      return { type, config: { outputs: [] } };
    case "ai":
      return { type, config: { prompt: "", output: { mode: "text" } } };
    case "condition":
      return { type, config: { branches: [{ id: "branch_1", label: "满足", when: "" }] } };
    case "transform":
      return { type, config: { fields: [{ key: "field_1", type: { type: "string" }, value: "" }] } };
    case "loop":
      return { type, config: { mode: "forEach", items: "", result: "" } };
    case "action":
      return { type, config: { ...(module && { module }), actionKey: "", args: [] } };
    case "http":
      return { type, config: { method: "GET", url: "", headers: [], body: "" } };
    case "mcp":
      return { type, config: { serverId: "", toolName: "", args: [] } };
    case "skill":
      return { type, config: { skillId: "", args: [] } };
    case "approval":
      return { type, config: { flowKey: "", title: "", args: [] } };
    case "js":
      return { type, config: { code: DEFAULT_JS_CODE, inputs: [], timeoutMs: JS_TIMEOUT_MS.default, memoryMb: JS_MEMORY_MB.default } };
    case "sql":
      return { type, config: { source: "oa", statement: "", params: [], maxRows: SQL_ROWS.default, timeoutMs: SQL_TIMEOUT_MS.default } };
    case "delay":
      return { type, config: { mode: "duration", amount: 1, unit: "hour" } };
    case "subflow":
      return { type, config: { args: [] } };
  }
}

/** label 只有多个出口时才有；id 为 null 的出口，连线不带 sourceHandle */
export type Outlet = { id: string | null; label: string | null };

/** 节点的全部出口，按显示顺序 */
export function outletsOf(node: WorkflowNode): Outlet[] {
  if (node.type === "condition") return [...node.config.branches.map((b) => ({ id: b.id, label: b.label.trim() || b.id })), { id: ELSE_HANDLE, label: "否则" }];
  if (node.type === "http" && node.config.statusBranches) return [{ id: null, label: "成功" }, ...node.config.statusBranches.map((b) => ({ id: b.id, label: b.status || "未填状态码" })), { id: ELSE_HANDLE, label: "其他" }];
  const rejectable = node.type === "approval" || node.type === "skill" || node.type === "subflow" || (node.type === "action" && aiActionMeta(node.config.actionKey)?.access === "write");
  return rejectable ? [{ id: null, label: "通过" }, ...otherExits(node).map((id) => ({ id, label: id === TIMEOUT_HANDLE ? "超时" : "未通过" }))] : [{ id: null, label: null }];
}

/** 配置里存的是 id，显示时换成名称 */
export type NodeLabels = (type: "action" | "http" | "skill" | "approval" | "database" | "subflow", key: string) => string;

export function nodeLabels(o: Pick<EditorOptions, "actions" | "connections" | "skills" | "approvalFlows" | "databases" | "subflows">): NodeLabels {
  const names = {
    action: new Map(o.actions.map((a) => [a.key, a.label])),
    http: new Map(o.connections.map((c) => [c.id, c.name])),
    skill: new Map(o.skills.map((s) => [s.id, s.name])),
    approval: new Map(o.approvalFlows.map((f) => [f.key, f.name])),
    database: new Map(o.databases.map((d) => [d.id, d.name])),
    subflow: new Map(o.subflows.map((s) => [s.id, s.name])),
  };
  return (type, key) => names[type].get(key) ?? key;
}

/** 节点卡片第二行：最能说明这一步做什么的一句话 */
export function nodeSummary(node: WorkflowNode, labels: NodeLabels = (_, key) => key): string {
  switch (node.type) {
    case "start":
      return node.config.fields.length ? `${node.config.fields.length} 个输入` : "没有输入";
    case "end":
      return node.config.outputs.length ? `${node.config.outputs.length} 个输出` : "没有输出";
    case "ai":
      return node.config.prompt.trim().replace(/\s+/g, " ") || "还没有写提示词";
    case "condition":
      return `${node.config.branches.length} 个条件，否则走最后一个出口`;
    case "transform":
      return node.config.fields.map((f) => f.key).join("、") || "还没有字段";
    case "loop":
      return node.config.mode === "forEach" ? `逐项处理 ${node.config.items.trim() || "（未选择列表）"}` : `重复执行，最多 ${node.config.maxIterations} 次`;
    case "action":
      return node.config.actionKey ? labels("action", node.config.actionKey) : "还没有选择动作";
    case "http":
      return node.config.connectionId ? `${labels("http", node.config.connectionId)} · ${node.config.method} ${node.config.url}` : "还没有选择连接";
    case "mcp":
      return node.config.toolName || "还没有选择工具";
    case "skill":
      return node.config.skillId ? labels("skill", node.config.skillId) : "还没有选择 Skill";
    case "approval":
      return node.config.flowKey ? `${labels("approval", node.config.flowKey)} · ${node.config.title}` : "还没有选择审批流程";
    case "js":
      return node.config.code.trim() ? `${node.config.code.trim().split("\n").length} 行脚本，${node.config.inputs.length} 个输入` : "还没有写脚本";
    case "sql": {
      const { config } = node;
      const from = config.source === "oa" ? "OA 数据" : config.databaseId ? labels("database", config.databaseId) : null;
      return from ? `${from} · ${config.statement.trim().replace(/\s+/g, " ") || "还没有写语句"}` : "还没有选择外部数据库";
    }
    case "delay":
      return delayRule(node.config);
    case "subflow":
      return node.config.workflowId ? labels("subflow", node.config.workflowId) : "还没有选择子流程";
  }
}
