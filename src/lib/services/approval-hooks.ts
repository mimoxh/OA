import type { Tx } from "@/lib/db";
import type { ApprovalInstance } from "@/generated/prisma/client";
import { ACCOUNT, postJournal } from "@/lib/services/ledger";
import { onPurchaseApproved } from "@/lib/services/flows";
import { APPROVAL_BIZ_TYPE, APPROVAL_WAIT, wakeWaitingNodes } from "@/lib/workflow/server/wait";
import { onWorkflowVersionApproved, onWorkflowVersionRejected, onWorkflowVersionWithdrawn } from "@/lib/workflow/server/publish-approval";

type Hook = (tx: Tx, instance: ApprovalInstance, userId: string) => Promise<unknown>;

/** 工作流的人工审批节点：只唤醒，节点恢复时自己读取审批结果 */
const wakeApprovalNode: Hook = (tx, inst) => wakeWaitingNodes(tx, APPROVAL_WAIT, inst.id);

/**
 * 审批结束后的业务回调。键为 instance.bizType，没有 bizType 时为流程 key。
 * 在审批事务内执行，会占住 SQLite 写锁：只改状态，不发网络请求。抛错则整个审批操作回滚。
 */
export const approvalHooks: Record<string, { onApproved?: Hook; onRejected?: Hook; onWithdrawn?: Hook }> = {
  purchase_order: {
    onApproved: (tx, inst, userId) => onPurchaseApproved(tx, inst.bizId!, userId),
    onRejected: (tx, inst) =>
      tx.purchaseOrder.update({ where: { id: inst.bizId! }, data: { status: "REJECTED" } }),
    onWithdrawn: (tx, inst) =>
      tx.purchaseOrder.update({ where: { id: inst.bizId! }, data: { status: "DRAFT" } }),
  },
  expense: {
    // 报销审批通过：借 管理费用，贷 银行存款
    onApproved: async (tx, inst) => {
      const form = JSON.parse(inst.formData || "{}") as { amount?: number | string; reason?: string };
      const amount = Number(form.amount ?? 0);
      if (!(amount > 0)) return;
      await postJournal(tx, {
        memo: `费用报销：${inst.title}`,
        sourceType: "expense",
        sourceId: inst.id,
        userId: inst.applicantId,
        lines: [
          { account: ACCOUNT.ADMIN_EXPENSE, debit: amount },
          { account: ACCOUNT.BANK, credit: amount },
        ],
      });
    },
  },
  workflow_version: {
    onApproved: onWorkflowVersionApproved,
    onRejected: onWorkflowVersionRejected,
    onWithdrawn: onWorkflowVersionWithdrawn,
  },
  [APPROVAL_BIZ_TYPE]: { onApproved: wakeApprovalNode, onRejected: wakeApprovalNode, onWithdrawn: wakeApprovalNode },
};
