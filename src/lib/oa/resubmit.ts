/** 由工作流发起的审批单：驳回后要回到流程编辑器或运行详情处理，不能从审批详情重新发起。人工审批节点可以引用非系统流程，所以不能只看 flow.system */
const WORKFLOW_BIZ_TYPES: ReadonlySet<string> = new Set(["workflow_version", "workflow_node"]);

/** 审批详情页是否给申请人显示「重新发起」 */
export function canResubmitApproval(inst: { applicantId: string; status: string; bizType: string | null; flow: { system: boolean; enabled: boolean } }, userId: string): boolean {
  if (inst.applicantId !== userId || inst.flow.system || !inst.flow.enabled) return false;
  if (inst.bizType && WORKFLOW_BIZ_TYPES.has(inst.bizType)) return false;
  return inst.status === "REJECTED" || inst.status === "WITHDRAWN";
}
