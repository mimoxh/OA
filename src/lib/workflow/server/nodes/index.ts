/** 全部节点的适配器；循环由执行器处理 */
import "server-only";
import type { WorkflowNode, WorkflowNodeType } from "../../core/types";
import type { NodeAdapter, NodeAdapters, NodeProblem } from "../engine";
import { actionNode } from "./action";
import { aiConfigProblem, aiNode } from "./ai";
import { approvalNode } from "./approval";
import { conditionNode } from "./condition";
import { endNode } from "./end";
import { httpConfigProblem, httpNode } from "./http";
import { mcpNode } from "./mcp";
import { skillNode } from "./skill";
import { startNode } from "./start";
import { transformNode } from "./transform";

export { AI_META_KEY, listWorkflowAgents, loadAgent, parseJsonObject, pickModel, type AiNodeMeta } from "./ai";
export { httpScopeProblem } from "./http";
export { mcpArgsProblem } from "./mcp";
export { workflowActionCatalog, workflowActionOptions } from "./oa-read";
export { readRunInput } from "./start";

export const NODE_ADAPTERS: NodeAdapters = { start: startNode, end: endNode, ai: aiNode, condition: conditionNode, transform: transformNode, action: actionNode, http: httpNode, mcp: mcpNode, skill: skillNode, approval: approvalNode };

/** 适配器只说明原因的节点，问题都出在这个字段 */
const MAIN_FIELD: Partial<Record<WorkflowNodeType, string>> = { action: "config.actionKey", skill: "config.skillId" };

/** 送审前按适配器自己的规则检查配置，与运行前的检查相同，另给出字段。循环没有适配器 */
export function nodeProblem(node: WorkflowNode): NodeProblem | null {
  if (node.type === "loop") return null;
  if (node.type === "http") return httpConfigProblem(node);
  if (node.type === "ai") return aiConfigProblem(node);
  const message = (NODE_ADAPTERS[node.type] as NodeAdapter | undefined)?.validate(node);
  return message ? { field: MAIN_FIELD[node.type] ?? "config", message } : null;
}
