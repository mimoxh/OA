/** 全部节点的适配器；循环由执行器处理 */
import "server-only";
import type { WorkflowNode, WorkflowNodeType } from "../../core/types";
import type { NodeAdapter, NodeAdapters, NodeProblem } from "../engine";
import { actionNode } from "./action";
import { aiConfigProblem, aiNode } from "./ai";
import { approvalNode } from "./approval";
import { conditionNode } from "./condition";
import { delayNode } from "./delay";
import { endNode } from "./end";
import { httpConfigProblem, httpNode } from "./http";
import { jsNode } from "./js";
import { mcpNode } from "./mcp";
import { skillNode } from "./skill";
import { sqlNode } from "./sql-node";
import { startNode } from "./start";
import { subflowNode } from "./subflow";
import { transformNode } from "./transform";

export { AI_META_KEY, listWorkflowAgents, loadAgent, parseJsonObject, pickModel, type AiNodeMeta } from "./ai";
export { httpScopeProblem } from "./http";
export { mcpArgsProblem } from "./mcp";
export { workflowActionCatalog, workflowActionOptions } from "./oa-read";
export { readRunInput } from "./start";

/** 少登记一种节点时类型检查会报错 */
export const NODE_ADAPTERS: NodeAdapters = {
  start: startNode,
  end: endNode,
  ai: aiNode,
  condition: conditionNode,
  transform: transformNode,
  action: actionNode,
  http: httpNode,
  mcp: mcpNode,
  skill: skillNode,
  approval: approvalNode,
  js: jsNode,
  sql: sqlNode,
  delay: delayNode,
  subflow: subflowNode,
} satisfies Record<Exclude<WorkflowNodeType, "loop">, unknown>;

/** 适配器只说明原因的节点，问题都出在这个字段 */
const MAIN_FIELD: Partial<Record<WorkflowNodeType, string>> = { action: "config.actionKey", skill: "config.skillId", js: "config.code", sql: "config.statement", subflow: "config.workflowId" };

function mainField(node: WorkflowNode): string {
  if (node.type === "sql" && node.config.source === "external" && !node.config.databaseId) return "config.databaseId";
  if (node.type === "delay") return node.config.mode === "until" ? "config.until" : "config.amount";
  return MAIN_FIELD[node.type] ?? "config";
}

/** 送审前按适配器自己的规则检查配置，与运行前的检查相同，另给出字段。循环没有适配器 */
export function nodeProblem(node: WorkflowNode): NodeProblem | null {
  if (node.type === "loop") return null;
  if (node.type === "http") return httpConfigProblem(node);
  if (node.type === "ai") return aiConfigProblem(node);
  const message = (NODE_ADAPTERS[node.type] as NodeAdapter).validate(node);
  return message ? { field: mainField(node), message } : null;
}
