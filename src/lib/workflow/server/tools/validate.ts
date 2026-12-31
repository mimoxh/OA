import "server-only";
import type { DbClient } from "@/lib/db";
import type { ValidationIssue } from "../../core/types";
import { validateDefinition } from "../../core/validate";
import { nodeProblem, workflowActionCatalog } from "../nodes";
import { labelOf, loadDraft } from "./draft";
import { redactText } from "./redact";

export type WorkflowValidation = {
  workflowId: string;
  draftRevision: number;
  ok: boolean;
  /** label 是节点名称；没有 nodeId 与 edgeId 的是整个流程的问题 */
  issues: (ValidationIssue & { label?: string })[];
};

/**
 * 草稿离可以送审还差什么。只查定义本身：完整性、连线、表达式，以及各类节点自己的规则。
 * 助手、连接、审批流程等此刻能不能用，送审预览（publish.ts）才按提交人检查。
 */
export async function validateWorkflowTool(client: DbClient, userId: string, workflowId: string): Promise<WorkflowValidation> {
  const { draft, draftRevision } = await loadDraft(client, userId, workflowId);
  const { issues: found } = validateDefinition(draft, { mode: "publish", actions: workflowActionCatalog() });
  const issues: ValidationIssue[] = [...found];
  for (const node of draft.nodes) {
    const problem = nodeProblem(node);
    // 没填的字段上面已经报过
    if (problem && !found.some((i) => i.nodeId === node.id && i.field === problem.field)) issues.push({ code: "node_not_available", nodeId: node.id, field: problem.field, message: problem.message });
  }
  const labels = new Map(draft.nodes.map((n) => [n.id, labelOf(n)]));
  return {
    workflowId,
    draftRevision,
    ok: !issues.length,
    issues: issues.map((i) => ({ ...i, message: redactText(i.message), ...(i.nodeId && labels.has(i.nodeId) ? { label: labels.get(i.nodeId) } : {}) })),
  };
}
