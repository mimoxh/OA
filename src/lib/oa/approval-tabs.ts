import type { Prisma } from "@/generated/prisma/client";

export type ApprovalTab = "todo" | "done" | "mine" | "all";

/** 审批列表各页签的查询条件。不依赖 next/*，收件箱的待办汇总也用它 */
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
