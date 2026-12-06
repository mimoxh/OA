import type { ReactNode } from "react";
import type { ActionMenuItem } from "@/components/ui/action-menu";

export type ApprovalMenuTarget = {
  id: string;
  no: string;
  title: string;
  status: string;
  applicantId: string;
  hasMyPendingTask: boolean;
};

export type ApprovalMenuHandlers = {
  onCopyNo: (no: string) => void;
  onCopyLink: (href: string) => void;
  onApprove: () => void;
  onReject: () => void;
  onWithdraw: () => void;
};

export type ApprovalMenuIcons = {
  open?: ReactNode;
  openNewTab?: ReactNode;
  copyNo?: ReactNode;
  copyLink?: ReactNode;
  approve?: ReactNode;
  reject?: ReactNode;
  withdraw?: ReactNode;
};

export function approvalDetailPath(id: string): string {
  return `/oa/approvals/${id}`;
}

export function buildApprovalMenuItems(
  row: ApprovalMenuTarget,
  meId: string,
  handlers: ApprovalMenuHandlers,
  icons: ApprovalMenuIcons = {},
): ActionMenuItem[] {
  const href = approvalDetailPath(row.id);
  const canDecide = row.status === "PENDING" && row.hasMyPendingTask;
  const canWithdraw = row.status === "PENDING" && row.applicantId === meId;

  const items: ActionMenuItem[] = [
    {
      key: "open",
      label: "查看详情",
      icon: icons.open,
      href,
    },
    {
      key: "open-new-tab",
      label: "在新标签页打开",
      icon: icons.openNewTab,
      href,
      external: true,
      sheetVisible: false,
    },
    { kind: "separator", key: "sep-copy" },
    {
      key: "copy-no",
      label: `复制审批单号 (${row.no})`,
      icon: icons.copyNo,
      onSelect: () => handlers.onCopyNo(row.no),
    },
    {
      key: "copy-link",
      label: "复制链接",
      icon: icons.copyLink,
      onSelect: () => handlers.onCopyLink(href),
    },
  ];

  if (canDecide) {
    items.push(
      { kind: "separator", key: "sep-decide" },
      {
        key: "approve",
        label: "同意审批",
        icon: icons.approve,
        onSelect: handlers.onApprove,
      },
      {
        key: "reject",
        label: "驳回审批",
        icon: icons.reject,
        danger: true,
        onSelect: handlers.onReject,
      },
    );
  }

  if (canWithdraw) {
    items.push(
      { kind: "separator", key: "sep-withdraw" },
      {
        key: "withdraw",
        label: "撤回审批",
        icon: icons.withdraw,
        danger: true,
        onSelect: handlers.onWithdraw,
      },
    );
  }

  return items;
}
