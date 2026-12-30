/** 节点库：分组、名称、说明与新建时的配置 */
import type { WorkflowNode, WorkflowNodeType, WorkflowStage } from "../core/types";

export type NodeKind = { type: WorkflowNodeType; label: string; hint: string; stage: WorkflowStage };

export const NODE_GROUPS: readonly { label: string; kinds: readonly NodeKind[] }[] = [
  {
    label: "流程",
    kinds: [
      { type: "start", label: "开始", hint: "流程的入口，定义需要填写的输入", stage: "A" },
      { type: "end", label: "结束", hint: "流程的出口，定义输出结果", stage: "A" },
      { type: "condition", label: "条件分支", hint: "从上到下取第一个成立的分支", stage: "A" },
      { type: "loop", label: "循环", hint: "逐项处理列表，或满足条件时重复", stage: "A" },
    ],
  },
  {
    label: "处理",
    kinds: [
      { type: "ai", label: "AI 调用", hint: "用提示词生成文字或结构化字段", stage: "A" },
      { type: "transform", label: "数据转换", hint: "用表达式计算新的字段", stage: "A" },
      { type: "action", label: "OA 动作", hint: "查询 OA 里的数据（当前只读）", stage: "A" },
      { type: "approval", label: "人工审批", hint: "发起审批并等待结果", stage: "B" },
    ],
  },
  {
    label: "能力",
    kinds: [
      { type: "skill", label: "Skill", hint: "调用已登记的 Skill", stage: "B" },
      { type: "mcp", label: "MCP 工具", hint: "调用外部 MCP Server 的工具", stage: "B" },
      { type: "http", label: "HTTP 请求", hint: "请求外部接口", stage: "B" },
    ],
  },
];

const KINDS = new Map(NODE_GROUPS.flatMap((g) => g.kinds).map((k) => [k.type, k]));
export const nodeKind = (type: WorkflowNodeType): NodeKind => KINDS.get(type)!;
export const nodeTitle = (node: WorkflowNode) => node.name.trim() || nodeKind(node.type).label;

/** 当前阶段能新建的节点的初始配置；阶段 B 的节点返回 null */
export function initialConfig(type: WorkflowNodeType): Pick<WorkflowNode, "type" | "config"> | null {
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
      return { type, config: { actionKey: "", args: [] } };
    default:
      return null;
  }
}

/** 节点卡片第二行：最能说明这一步做什么的一句话 */
export function nodeSummary(node: WorkflowNode, actionLabel: (key: string) => string = (key) => key): string {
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
      return node.config.actionKey ? actionLabel(node.config.actionKey) : "还没有选择动作";
    default:
      return "暂未开放";
  }
}
