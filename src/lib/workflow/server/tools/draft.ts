/** 各工具共用：读取草稿，以及节点的名称 */
import "server-only";
import type { DbClient } from "@/lib/db";
import type { ActionModule } from "../../core/action-modules";
import type { WorkflowDefinition, WorkflowNode } from "../../core/types";
import { nodeTitle } from "../../editor/node-catalog";
import { WorkflowDefinitionError, getWorkflow, type WorkflowDetail } from "../definitions";
import { redactText } from "./redact";

/** module：OA 动作节点所属的业务模块，只有固定的几个值，不含用户内容；旧节点没有 */
export type NodeBrief = { id: string; type: WorkflowNode["type"]; module?: ActionModule; label: string };

export const labelOf = (node: WorkflowNode) => redactText(nodeTitle(node));
export const briefOf = (node: WorkflowNode): NodeBrief => ({ id: node.id, type: node.type, ...(node.type === "action" && node.config.module ? { module: node.config.module } : {}), label: labelOf(node) });

/** 能看流程内容的人才能读；草稿无法识别时抛错 */
export async function loadDraft(client: DbClient, userId: string, workflowId: string): Promise<WorkflowDetail & { draft: WorkflowDefinition }> {
  const workflow = await getWorkflow(client, userId, workflowId);
  if (!workflow.draft) throw new WorkflowDefinitionError("invalid_definition", "草稿无法识别，可能由更新的版本保存");
  return { ...workflow, draft: workflow.draft };
}
