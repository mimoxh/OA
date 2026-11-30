import "server-only";
import type { Prisma } from "@/generated/prisma/client";
import { db } from "@/lib/db";
import type { CurrentUser } from "@/lib/auth/dal";
import { usersWithRoleKeyWhere, SUPER_ADMIN_ROLE_KEY } from "@/lib/auth/access";
import { APPROVER_TYPE_LABELS, type ApprovalStep } from "@/lib/services/approval";
import { canSeeAllApprovals as canSeeAll, canViewApprovalInstance, type ApprovalVisibilityTarget } from "@/lib/oa/visibility";
import type { MemberOption } from "@/lib/oa/types";

/** 业务选人默认不含 Webhook 机器人；IM 选人/建群传 botOwnerId 仅包含该用户本人创建的已启用机器人 */
export async function getMemberOptions(opts: { includeInactive?: boolean; botOwnerId?: string } = {}): Promise<MemberOption[]> {
  const where: Prisma.UserWhereInput = {
    ...(opts.includeInactive ? {} : { active: true }),
    ...(opts.botOwnerId
      ? {
          OR: [
            { isBot: false },
            { isBot: true, webhookConnector: { is: { enabled: true, createdById: opts.botOwnerId } } },
          ],
        }
      : { isBot: false }),
  };
  const users = await db.user.findMany({
    where,
    select: { id: true, name: true, avatarColor: true, title: true, isBot: true, department: { select: { name: true } } },
    orderBy: { createdAt: "asc" },
  });
  return users.map((u) => ({
    id: u.id,
    name: u.name,
    avatarColor: u.avatarColor,
    title: u.isBot ? (u.title ?? "Webhook 机器人") : u.title,
    department: u.department?.name ?? null,
    ...(u.isBot ? { isBot: true } : {}),
  }));
}

export type ApprovalTab = "todo" | "done" | "mine" | "all";

export function approvalTabWhere(tab: ApprovalTab, userId: string): Prisma.ApprovalInstanceWhereInput {
  switch (tab) {
    case "todo":
      return { status: "PENDING", tasks: { some: { approverId: userId, status: "PENDING" } } };
    case "done":
      return { tasks: { some: { approverId: userId, status: { in: ["APPROVED", "REJECTED"] } } } };
    case "mine":
      return { applicantId: userId };
    default:
      return {};
  }
}

/** 拥有「全员审批查看」权限 */
export function canSeeAllApprovals(user: CurrentUser) {
  return canSeeAll(user);
}

/** 「全部」审批标签页：全员审批查看，或 OA 数据范围不是「仅本人」 */
export function canSeeApprovalList(user: CurrentUser) {
  return canSeeAll(user) || user.dataScopes.oa !== "SELF";
}

/** 申请人、审批人、表单中被引用的成员（如知会人）、全员审批查看者与数据范围内的成员可以查看审批单 */
export function canViewApproval(user: CurrentUser, instance: ApprovalVisibilityTarget) {
  return canViewApprovalInstance(db, user, instance);
}

export type StepPreview = {
  name: string;
  typeLabel: string;
  detail: string;
  approvers: { id: string; name: string; avatarColor: string }[];
  fallback: boolean;
};

const userSelect = { id: true, name: true, avatarColor: true } as const;

/** 以某个申请人的视角预览审批节点的实际审批人（逻辑与审批引擎 resolveApprovers 一致） */
export async function previewSteps(steps: ApprovalStep[], applicantId: string): Promise<StepPreview[]> {
  const applicant = await db.user.findUnique({
    where: { id: applicantId },
    include: { department: { include: { parent: true } } },
  });
  const out: StepPreview[] = [];
  for (const step of steps) {
    let approvers: StepPreview["approvers"] = [];
    let detail = APPROVER_TYPE_LABELS[step.approverType] ?? step.approverType;
    if (step.approverType === "user" && step.approverId) {
      const u = await db.user.findFirst({ where: { id: step.approverId, active: true }, select: userSelect });
      if (u) approvers = [u];
      detail = `指定成员：${u?.name ?? "（成员不存在）"}`;
    } else if (step.approverType === "role" && step.roleKey) {
      const role = await db.role.findUnique({ where: { key: step.roleKey } });
      approvers = await db.user.findMany({ where: { active: true, isBot: false, ...usersWithRoleKeyWhere(step.roleKey) }, select: userSelect });
      detail = `角色「${role?.name ?? step.roleKey}」${approvers.length > 1 ? "（或签，任一人处理即可）" : ""}`;
    } else if (step.approverType === "manager") {
      const dept = applicant?.department;
      let managerId = dept?.managerId ?? null;
      if (managerId === applicantId) managerId = dept?.parent?.managerId ?? null;
      if (managerId) {
        const u = await db.user.findUnique({ where: { id: managerId }, select: userSelect });
        if (u) approvers = [u];
      }
      detail = "申请人直属主管";
    } else if (step.approverType === "deptManager" && step.departmentId) {
      const dept = await db.department.findUnique({ where: { id: step.departmentId }, include: { manager: { select: userSelect } } });
      if (dept?.manager) approvers = [dept.manager];
      detail = `「${dept?.name ?? "未知部门"}」负责人`;
    }
    let fallback = false;
    if (!approvers.length) {
      fallback = true;
      approvers = await db.user.findMany({ where: { active: true, isBot: false, ...usersWithRoleKeyWhere(SUPER_ADMIN_ROLE_KEY) }, select: userSelect });
    }
    out.push({ name: step.name, typeLabel: APPROVER_TYPE_LABELS[step.approverType], detail, approvers, fallback });
  }
  return out;
}
