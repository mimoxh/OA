/**
 * 审批单可见性（页面、Server Action、IM 引用卡片、全局搜索共用；不依赖 next/*）：
 * 申请人、审批人、表单中被引用的成员（如知会人）始终可见；
 * 拥有「全员审批查看」可见全部；否则按 OA 数据范围可见范围内成员发起的审批。
 */
import type { DbClient } from "@/lib/db";
import { hasPermission } from "@/lib/permissions";
import { scopeUserIds, type ScopeSubject } from "@/lib/auth/data-scope";

export type ApprovalViewer = ScopeSubject & { permissions: readonly string[] };

export type ApprovalVisibilityTarget = {
  applicantId: string;
  formData: string;
  tasks: { approverId: string }[];
  flow: { formSchema: string };
};

export function canSeeAllApprovals(user: Pick<ApprovalViewer, "permissions">) {
  return hasPermission(user.permissions, "oa:approval_all");
}

function referencedInForm(userId: string, inst: ApprovalVisibilityTarget) {
  try {
    const data = JSON.parse(inst.formData) as Record<string, unknown>;
    const fields = JSON.parse(inst.flow.formSchema) as { type?: string; name?: string }[];
    return Array.isArray(fields) && fields.some((f) => f?.type === "user" && typeof f.name === "string" && data?.[f.name] === userId);
  } catch {
    return false;
  }
}

export async function canViewApprovalInstance(client: DbClient, user: ApprovalViewer, inst: ApprovalVisibilityTarget): Promise<boolean> {
  if (canSeeAllApprovals(user)) return true;
  if (inst.applicantId === user.id) return true;
  if (inst.tasks.some((t) => t.approverId === user.id)) return true;
  if (referencedInForm(user.id, inst)) return true;
  const ids = await scopeUserIds(client, user, "oa");
  return ids === null || ids.includes(inst.applicantId);
}
