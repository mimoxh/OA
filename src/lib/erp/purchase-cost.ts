/**
 * 采购单价与金额的可见规则。没有权限时由服务端返回 null 或整项省略，不把数值交给页面再隐藏。
 *
 * - 单价、金额、按采购单汇总的数字：需要 erp:cost_view（「查看成本价」）。
 * - 应付发票与付款：有 erp:cost_view 或 finance:view 即可，财务在「应收应付」里本来就能看到同一批发票。
 * - 审批单：除 erp:cost_view 外，该单的审批人也能看到金额，否则无法审批；只在审批单内放开。
 */
import { hasPermission } from "@/lib/permissions";

type Viewer = { permissions: readonly string[] };

export const PURCHASE_BIZ_TYPE = "purchase_order";

export function canViewPurchaseCost(user: Viewer): boolean {
  return hasPermission(user.permissions, "erp:cost_view");
}

export function canViewPayables(user: Viewer): boolean {
  return canViewPurchaseCost(user) || hasPermission(user.permissions, "finance:view");
}

type ApprovalTarget = { bizType: string | null; tasks: readonly { approverId: string }[] };

/** 审批单里的采购金额；不是采购单的审批不受此限制 */
export function canViewApprovalCost(user: Viewer & { id: string }, inst: ApprovalTarget): boolean {
  return inst.bizType !== PURCHASE_BIZ_TYPE || canViewPurchaseCost(user) || inst.tasks.some((t) => t.approverId === user.id);
}

/** 采购审批表单里由系统写入的金额（键名见 ./purchase-write 的 submitPurchase）：去掉「金额」，明细只留产品与数量；明细仍有金额时整项去掉 */
export function maskPurchaseApprovalForm(data: Record<string, unknown>): Record<string, unknown> {
  const out = { ...data };
  delete out["金额"];
  const lines = typeof data["明细"] === "string" ? data["明细"].replace(/ @ ¥-?[\d,.]+/g, "") : "¥";
  if (/[¥￥]/.test(lines)) delete out["明细"];
  else out["明细"] = lines;
  return out;
}

/** 当前成员能看到的审批表单内容：展示或交给模型之前都要经过这里 */
export function approvalFormFor(user: Viewer & { id: string }, inst: ApprovalTarget, data: Record<string, unknown>): Record<string, unknown> {
  return canViewApprovalCost(user, inst) ? data : maskPurchaseApprovalForm(data);
}
