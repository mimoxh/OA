"use client";

import Link from "next/link";
import { useState, type MouseEvent as ReactMouseEvent } from "react";
import { Check, Copy, ExternalLink, Eye, Link2, MoreHorizontal, Undo2, X } from "lucide-react";
import { ActionSheet } from "@/components/mobile/action-sheet";
import { useIsMobileLayout } from "@/components/mobile/use-mobile-layout";
import { ActionDropdownMenu, normalizeActionItems, toSheetActions } from "@/components/ui/action-menu";
import { AvatarStack, UserChip } from "@/components/ui/avatar";
import { Badge, StatusBadge } from "@/components/ui/badge";
import { Button, IconButton } from "@/components/ui/button";
import { openGlobalContextMenu, shouldBypassContextMenu } from "@/components/ui/context-menu";
import { Dialog, DialogContent } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/input";
import { Table, TBody, TD, TH, THead, TR } from "@/components/ui/table";
import { useAction } from "@/components/ui/use-action";
import { copyWithToast } from "@/lib/clipboard";
import { formatDateTime, formatRelative } from "@/lib/format";
import { APPROVAL_STATUS } from "@/lib/labels";
import { decideApproval, withdrawMyApproval } from "./actions";
import { buildApprovalMenuItems, type ApprovalMenuIcons } from "./approval-menu-model";

export type ApprovalListRow = {
  id: string;
  no: string;
  title: string;
  status: keyof typeof APPROVAL_STATUS;
  applicantId: string;
  createdAt: string;
  flow: { name: string; icon: string };
  applicant: { name: string; avatarColor: string };
  pendingStepName: string | null;
  pendingApprovers: { name: string; avatarColor: string }[];
  hasMyPendingTask: boolean;
  myDecision: "APPROVED" | "REJECTED" | null;
};

const APPROVAL_ICONS: ApprovalMenuIcons = {
  open: <Eye />,
  openNewTab: <ExternalLink />,
  copyNo: <Copy />,
  copyLink: <Link2 />,
  approve: <Check className="text-tag-green-ink" />,
  reject: <X className="text-danger" />,
  withdraw: <Undo2 />,
};

export function ApprovalList({
  rows,
  tab,
  meId,
}: {
  rows: ApprovalListRow[];
  tab: "todo" | "done" | "mine" | "all";
  meId: string;
}) {
  const { run, pending } = useAction();
  const mobile = useIsMobileLayout();
  const [decision, setDecision] = useState<{ row: ApprovalListRow; action: "APPROVE" | "REJECT" } | null>(null);
  const [comment, setComment] = useState("");
  const [withdrawTarget, setWithdrawTarget] = useState<ApprovalListRow | null>(null);
  const [sheetRow, setSheetRow] = useState<ApprovalListRow | null>(null);

  const getItems = (r: ApprovalListRow) =>
    buildApprovalMenuItems(
      r,
      meId,
      {
        onCopyNo: (no) => void copyWithToast(no, `已复制审批单号 ${no}`, { label: "审批单号" }),
        onCopyLink: (href) => {
          const url = typeof window !== "undefined" ? `${window.location.origin}${href}` : href;
          void copyWithToast(url, "审批链接已复制", { label: "审批链接" });
        },
        onApprove: () => {
          setComment("");
          setDecision({ row: r, action: "APPROVE" });
        },
        onReject: () => {
          setComment("");
          setDecision({ row: r, action: "REJECT" });
        },
        onWithdraw: () => setWithdrawTarget(r),
      },
      APPROVAL_ICONS,
    );

  const onContextMenuFor = (r: ApprovalListRow) => (e: ReactMouseEvent<HTMLElement>) => {
    if (shouldBypassContextMenu(e)) return;
    const items = normalizeActionItems(getItems(r));
    if (!items.length) return;
    e.preventDefault();
    e.stopPropagation();
    openGlobalContextMenu({
      x: e.clientX,
      y: e.clientY,
      items,
      preventCloseAutoFocus: true,
    });
  };

  const submitDecision = () => {
    if (!decision) return;
    const isReject = decision.action === "REJECT";
    if (isReject && !comment.trim()) return;
    void run(
      () => decideApproval({ instanceId: decision.row.id, action: decision.action, comment: comment.trim() || undefined }),
      {
        success: isReject ? "已驳回" : "已同意",
        onSuccess: () => {
          setDecision(null);
          setComment("");
        },
      },
    );
  };

  const isReject = decision?.action === "REJECT";

  return (
    <>
      <ul className="space-y-2 md:hidden" data-mobile-approval-list>
        {rows.map((r) => (
          <li key={r.id} className="flex items-start gap-1 rounded-lg border border-line bg-canvas pr-1.5">
            <Link href={`/oa/approvals/${r.id}`} className="min-w-0 flex-1 py-3 pl-3.5 pr-1 active:bg-hover">
              <div className="flex items-start gap-2">
                <span className="mt-0.5 shrink-0 text-base leading-none">{r.flow.icon}</span>
                <span className="min-w-0 flex-1 break-words text-[15px] font-medium leading-snug text-ink">{r.title}</span>
                <StatusBadge map={APPROVAL_STATUS} value={r.status} />
              </div>
              <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink-2">
                <UserChip name={r.applicant.name} color={r.applicant.avatarColor} />
                <span>{r.flow.name}</span>
                {r.status === "PENDING" && r.pendingStepName && <span>当前：{r.pendingStepName}</span>}
                {tab === "done" && r.myDecision && (
                  <Badge color={r.myDecision === "APPROVED" ? "green" : "red"}>{r.myDecision === "APPROVED" ? "已同意" : "已驳回"}</Badge>
                )}
                <span className="ml-auto text-xs text-ink-3" title={formatDateTime(r.createdAt)}>
                  {formatRelative(r.createdAt)}
                </span>
              </div>
            </Link>
            {mobile && (
              <button
                type="button"
                aria-label={`审批「${r.title}」更多操作`}
                onClick={() => setSheetRow(r)}
                className="mt-2 flex size-8 shrink-0 items-center justify-center rounded-md text-ink-3 active:bg-hover active:text-ink"
              >
                <MoreHorizontal className="size-4" />
              </button>
            )}
          </li>
        ))}
      </ul>

      <div className="max-md:hidden">
        <Table>
          <THead>
            <TR>
              <TH>标题</TH>
              <TH>流程</TH>
              <TH>申请人</TH>
              <TH>当前节点</TH>
              {tab === "done" && <TH>我的处理</TH>}
              <TH>状态</TH>
              <TH>编号</TH>
              <TH className="text-right">提交时间</TH>
              <TH className="w-8" />
            </TR>
          </THead>
          <TBody>
            {rows.map((r) => (
              <TR key={r.id} data-approval-row={r.id} onContextMenu={onContextMenuFor(r)} className="group">
                <TD className="max-w-[320px]">
                  <Link href={`/oa/approvals/${r.id}`} className="block truncate font-medium hover:underline">
                    {r.title}
                  </Link>
                </TD>
                <TD className="whitespace-nowrap">
                  <span className="mr-1">{r.flow.icon}</span>
                  {r.flow.name}
                </TD>
                <TD>
                  <UserChip name={r.applicant.name} color={r.applicant.avatarColor} />
                </TD>
                <TD className="whitespace-nowrap">
                  {r.status === "PENDING" && r.pendingApprovers.length > 0 ? (
                    <span className="inline-flex items-center gap-1.5">
                      <AvatarStack users={r.pendingApprovers} max={3} />
                      <span className="text-ink-2">{r.pendingStepName}</span>
                    </span>
                  ) : (
                    <span className="text-ink-3">已结束</span>
                  )}
                </TD>
                {tab === "done" && (
                  <TD>
                    {r.myDecision ? (
                      <Badge color={r.myDecision === "APPROVED" ? "green" : "red"}>{r.myDecision === "APPROVED" ? "已同意" : "已驳回"}</Badge>
                    ) : (
                      "—"
                    )}
                  </TD>
                )}
                <TD>
                  <StatusBadge map={APPROVAL_STATUS} value={r.status} />
                </TD>
                <TD className="whitespace-nowrap font-mono text-xs text-ink-2">{r.no}</TD>
                <TD className="whitespace-nowrap text-right text-ink-2" title={formatDateTime(r.createdAt)}>
                  {formatRelative(r.createdAt)}
                </TD>
                <TD className="text-right">
                  <ActionDropdownMenu
                    items={() => getItems(r)}
                    align="end"
                    preventCloseAutoFocus
                    trigger={
                      <IconButton
                        aria-label={`审批「${r.title}」更多操作`}
                        className="opacity-0 group-hover:opacity-100 focus-visible:opacity-100 data-[state=open]:opacity-100"
                      >
                        <MoreHorizontal className="size-3.5" />
                      </IconButton>
                    }
                  />
                </TD>
              </TR>
            ))}
          </TBody>
        </Table>
      </div>

      <Dialog
        open={decision !== null}
        onOpenChange={(open) => {
          if (!open) setDecision(null);
        }}
      >
        <DialogContent
          size="sm"
          title={isReject ? "驳回审批" : "同意审批"}
          description={
            decision
              ? isReject
                ? `驳回「${decision.row.title}」后审批单将结束，申请人会收到通知。`
                : `确认同意「${decision.row.title}」？同意后将流转到下一个审批节点。`
              : undefined
          }
          footer={
            <>
              <Button onClick={() => setDecision(null)}>取消</Button>
              <Button
                variant={isReject ? "danger" : "primary"}
                loading={pending}
                disabled={isReject && !comment.trim()}
                onClick={submitDecision}
              >
                {isReject ? "确认驳回" : "确认同意"}
              </Button>
            </>
          }
        >
          <Textarea
            autoFocus
            rows={4}
            value={comment}
            maxLength={1000}
            onChange={(e) => setComment(e.target.value)}
            placeholder={isReject ? "请填写驳回原因（必填）" : "审批意见（选填）"}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) submitDecision();
            }}
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={withdrawTarget !== null}
        onOpenChange={(open) => {
          if (!open) setWithdrawTarget(null);
        }}
      >
        <DialogContent
          size="sm"
          title="撤回审批"
          description={withdrawTarget ? `确定撤回审批「${withdrawTarget.title}」吗？撤回后流程将终止，可以修改后重新发起。` : undefined}
          footer={
            <>
              <Button onClick={() => setWithdrawTarget(null)}>取消</Button>
              <Button
                variant="danger"
                loading={pending}
                onClick={() => {
                  if (!withdrawTarget) return;
                  void run(() => withdrawMyApproval(withdrawTarget.id), {
                    success: "已撤回",
                    onSuccess: () => setWithdrawTarget(null),
                  });
                }}
              >
                确认撤回
              </Button>
            </>
          }
        />
      </Dialog>

      <ActionSheet
        open={sheetRow !== null}
        onOpenChange={(open) => {
          if (!open) setSheetRow(null);
        }}
        title={sheetRow ? `审批操作：${sheetRow.title}` : "审批操作"}
        actions={sheetRow ? toSheetActions(getItems(sheetRow), () => setSheetRow(null)).actions : []}
      />
    </>
  );
}
