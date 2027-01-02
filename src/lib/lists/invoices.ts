import type { InvoiceType, Prisma } from "@/generated/prisma/client";
import { oneOf, round2, str } from "@/lib/erp/params";
import { INVOICE_STATUS, INVOICE_TYPE } from "@/lib/labels";
import type { ListDef } from "./define";

const include = { customer: true, supplier: true, salesOrder: true, purchaseOrder: true } satisfies Prisma.InvoiceInclude;

export type InvoiceListRow = Prisma.InvoiceGetPayload<{ include: typeof include }> & {
  /** 未结金额，作废单为 null */
  open: number | null;
  /** 逾期天数，没有逾期为 null；刚过期不满一天为 0 */
  overdueDays: number | null;
};
type Filter = { type: InvoiceType; status: string; q: string; now: Date };

/** 页面的合计与列表用同一个条件 */
export function invoiceWhere({ type, status, q, now }: Filter): Prisma.InvoiceWhereInput {
  const exact = oneOf(status, ["UNPAID", "PARTIAL", "PAID", "VOID"] as const);
  const byStatus: Prisma.InvoiceWhereInput =
    status === "open"
      ? { status: { in: ["UNPAID", "PARTIAL"] } }
      : status === "overdue"
        ? { status: { in: ["UNPAID", "PARTIAL"] }, dueDate: { lt: now } }
        : exact
          ? { status: exact }
          : {};
  const search: Prisma.InvoiceWhereInput = q
    ? {
        OR: [
          { no: { contains: q } },
          { memo: { contains: q } },
          { customer: { name: { contains: q } } },
          { supplier: { name: { contains: q } } },
          { salesOrder: { no: { contains: q } } },
          { purchaseOrder: { no: { contains: q } } },
        ],
      }
    : {};
  return { type, ...byStatus, ...search };
}

export const invoiceList: ListDef<InvoiceListRow, Filter> = {
  id: "finance.invoices",
  title: "发票",
  app: "finance",
  columns: [
    { id: "no", name: "发票号", kind: "text", locked: true, value: (i) => i.no },
    { id: "party", name: "客户/供应商", kind: "text", value: (i) => i.customer?.name ?? i.supplier?.name },
    { id: "ref", name: "关联单据", kind: "text", value: (i) => i.salesOrder?.no ?? i.purchaseOrder?.no },
    { id: "amount", name: "金额", kind: "money", value: (i) => i.amount },
    { id: "paid", name: "已收/已付", kind: "money", value: (i) => i.paidAmount },
    { id: "open", name: "未结", kind: "money", value: (i) => i.open },
    { id: "due", name: "到期日", kind: "date", value: (i) => i.dueDate },
    { id: "status", name: "状态", kind: "text", value: (i) => INVOICE_STATUS[i.status].label },
    { id: "type", name: "类型", kind: "text", defaultHidden: true, value: (i) => INVOICE_TYPE[i.type].label },
    { id: "issued", name: "开票日期", kind: "date", defaultHidden: true, value: (i) => i.createdAt },
    { id: "late", name: "逾期天数", kind: "number", defaultHidden: true, value: (i) => i.overdueDays },
    { id: "memo", name: "备注", kind: "text", defaultHidden: true, value: (i) => i.memo },
  ],
  rename: ({ type }) => (type === "PAYABLE" ? { party: "供应商", paid: "已付" } : { party: "客户", paid: "已收" }),
  parse: (sp) => ({ type: oneOf(str(sp.type), ["RECEIVABLE", "PAYABLE"] as const) ?? "RECEIVABLE", status: str(sp.status), q: str(sp.q), now: new Date() }),
  async load(client, _user, filter, take) {
    const rows = await client.invoice.findMany({ where: invoiceWhere(filter), include, orderBy: [{ createdAt: "desc" }], take });
    return rows.map((i) => {
      const unpaid = i.status === "UNPAID" || i.status === "PARTIAL";
      return {
        ...i,
        open: i.status === "VOID" ? null : round2(i.amount - i.paidAmount),
        overdueDays: unpaid && i.dueDate && i.dueDate < filter.now ? Math.floor((filter.now.getTime() - i.dueDate.getTime()) / 864e5) : null,
      };
    });
  },
};
