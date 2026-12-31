/** 全部节点的适配器；循环由执行器处理 */
import "server-only";
import type { NodeAdapters } from "../engine";
import { actionNode } from "./action";
import { aiNode } from "./ai";
import { approvalNode } from "./approval";
import { conditionNode } from "./condition";
import { endNode } from "./end";
import { httpNode } from "./http";
import { mcpNode } from "./mcp";
import { skillNode } from "./skill";
import { startNode } from "./start";
import { transformNode } from "./transform";

export { AI_META_KEY, completeText, listWorkflowAgents, loadAgent, parseJsonObject, pickModel, type AiNodeMeta } from "./ai";
export { workflowActionCatalog, workflowActionOptions } from "./oa-read";
export { readRunInput } from "./start";

export const NODE_ADAPTERS: NodeAdapters = { start: startNode, end: endNode, ai: aiNode, condition: conditionNode, transform: transformNode, action: actionNode, http: httpNode, mcp: mcpNode, skill: skillNode, approval: approvalNode };
