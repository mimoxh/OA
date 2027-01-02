/** 编辑器「问题」面板的内容：拦截保存的问题，与送审前要补齐的 */
import { moduleIssues } from "../core/action-modules";
import type { ActionCatalog, ValidationIssue, WorkflowDefinition } from "../core/types";
import { validateDefinition } from "../core/validate";

const issueKey = (i: ValidationIssue) => [i.code, i.nodeId, i.edgeId, i.field, i.message].join("|");

export function checkDraft(definition: WorkflowDefinition, actions: ActionCatalog): { blocking: ValidationIssue[]; pending: ValidationIssue[] } {
  const blocking = validateDefinition(definition, { mode: "draft" }).issues;
  const known = new Set(blocking.map(issueKey));
  // trial 也是运行时的检查，不含动作与模块对不上，单独加上
  const pending = [...validateDefinition(definition, { mode: "trial", actions }).issues, ...moduleIssues(definition)];
  return { blocking, pending: pending.filter((i) => !known.has(issueKey(i))) };
}
