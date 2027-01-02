import { PrintFields, PrintNote, PrintSheet, PrintSignatures, PrintTable, type PrintField } from "@/components/print/print-sheet";
import type { ApprovalTaskStatus } from "@/generated/prisma/client";
import { formatDateTime } from "@/lib/format";
import { APPROVAL_TASK_STATUS } from "@/lib/labels";

export type PrintNode = {
  name: string;
  waiting: boolean;
  tasks: { status: ApprovalTaskStatus; actedAt: Date | null; comment: string | null; approver: { name: string } }[];
  /** 还没走到的节点，按当前流程推算的审批人 */
  expected: string[];
};

/** fields 已按查看人的权限去掉金额；hidesCost 为真时注明 */
export function ApprovalPrint({
  company,
  no,
  title,
  fields,
  applicant,
  submittedAt,
  nodes,
  hidesCost,
}: {
  company: string | null;
  no: string;
  title: string;
  fields: PrintField[];
  applicant: string;
  submittedAt: Date;
  nodes: PrintNode[];
  hidesCost: boolean;
}) {
  const rows = nodes.flatMap((n) =>
    n.tasks.length
      ? n.tasks.map((t) => [n.name, t.approver.name, APPROVAL_TASK_STATUS[t.status].label, t.actedAt ? formatDateTime(t.actedAt) : "", t.comment ?? "", ""])
      : [[n.name, n.expected.join("、") || "—", n.waiting ? "待审批" : "未执行", "", "", ""]],
  );
  return (
    <PrintSheet company={company} title="审批单" subtitle={title} no={no}>
      <PrintFields items={fields} />
      {hidesCost && <PrintNote>本打印件不含单价与金额。</PrintNote>}
      <PrintTable
        columns={[{ name: "节点" }, { name: "审批人" }, { name: "结果", width: "w-16" }, { name: "处理时间", mono: true, width: "w-34" }, { name: "审批意见", width: "w-44" }, { name: "签字", width: "w-20" }]}
        rows={[["发起申请", applicant, "已提交", formatDateTime(submittedAt), "", ""], ...rows]}
      />
      <PrintSignatures names={["申请人", ...nodes.map((n) => n.name)]} />
    </PrintSheet>
  );
}
