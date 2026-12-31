/** 当前版本可用的节点。没列出的类型（approval）不能运行 */
import "server-only";
import type { NodeAdapters } from "../engine";
import { aiNode } from "./ai";
import { conditionNode } from "./condition";
import { endNode } from "./end";
import { httpNode } from "./http";
import { mcpNode } from "./mcp";
import { oaReadNode } from "./oa-read";
import { skillNode } from "./skill";
import { startNode } from "./start";
import { transformNode } from "./transform";

export { AI_META_KEY, listWorkflowAgents, type AiNodeMeta } from "./ai";
export { workflowActionCatalog, workflowActionOptions } from "./oa-read";
export { readRunInput } from "./start";

export const NODE_ADAPTERS: NodeAdapters = { start: startNode, end: endNode, ai: aiNode, condition: conditionNode, transform: transformNode, action: oaReadNode, http: httpNode, mcp: mcpNode, skill: skillNode };
